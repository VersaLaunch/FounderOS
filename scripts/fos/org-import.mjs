#!/usr/bin/env node
// org-import: builds a company's departments, agents and skills in FounderOS
// from one JSON file (format founderos-org/1, documented in
// docs/founderos/SETUP.md, "Import an org map"). It is a client of routes
// that already exist; it adds nothing to the server.
//
//   node scripts/fos/org-import.mjs <file> --validate     check the file, no server
//   node scripts/fos/org-import.mjs <file>                sign in, print the plan, change nothing
//   node scripts/fos/org-import.mjs <file> --apply        make the plan's changes
//
// Flags: --url <address> (default http://127.0.0.1:8801), --workspace <id,
// slug or name>, --sign-in auto|local|password, --pace-ms <n> (the least
// time between two requests, default 60). A password sign-in reads
// FOS_EMAIL, FOS_PASSWORD and FOS_MFA_CODE from the environment.
//
// What it does, and what it never does:
//   - It matches by the key the API treats as unique: a department's slug,
//     a skill's slug, an agent's slug. What exists is updated to match the
//     file; nothing is ever made twice, and a second run on an unchanged
//     file plans zero changes.
//   - Skills are created as drafts with a starter SKILL.md that says the
//     playbook is still to be written and where its content comes from. A
//     skill's body is written only while it is still the empty draft, so a
//     playbook written in FounderOS is never overwritten.
//   - Agents get the API's default tools. Web search (agents_web_search) is
//     added only for agents the file marks with "web_search": true. Nothing
//     is ever removed: grants, skill links and schedules made in FounderOS
//     stay, and the plan names the ones the file does not list.
//   - A schedule is made only from an explicit cron and time zone. The "when"
//     text goes into the agent's instructions, never into a schedule.
//   - Built-in agents (the Conductor) and archived agents or skills are left
//     alone.
//   - It stops at the first request that fails and says what was done, what
//     failed and what was not tried. Running it again finishes the job.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApiError, DEFAULT_URL, FosClient, NetworkError, UsageError } from './lib/fos-client.mjs';

export const FORMAT = 'founderos-org/1';
export const WEB_SEARCH = 'agents_web_search';

// Every limit, from the contract and the Go handlers named beside it.
export const LIMITS = {
  organization: 80, // used as the default skill Domain; Domain itself is 60
  departments: 24, // settings/types.go MaxDepartments
  departmentName: 80, // settings validDeptName
  tagline: 200, // settings validTagline
  agentName: 80, // agents applyInput
  role: 120,
  agentSlug: 60, // agents slugPattern, AgentInput.slug maxLength
  charter: 2000,
  instructions: 20000,
  skillSlug: 60, // skills parse.go MaxSlug
  skillDescription: 1024, // MaxDescription
  placement: 60, // MaxPart, a Domain or a Group
  skillBodyBytes: 200 * 1024, // MaxBodyBytes
  skillName: 120, // the starter playbook's heading (not an API field)
  skillsPerAgent: 50, // skills runtime.go PromptMaxSkills: an agent's prompt lists 50
  promptIndexChars: 8000, // PromptMaxChars
  when: 200,
  schedulePrompt: 4000, // agents validSchedule
};

const COLOURS = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'];
const TIERS = ['lead', 'specialist', 'worker'];
const MODEL_ROLE = { deep: 'deep', standard: 'agent', light: 'cheap' };
const REACH = ['today', 'mac', 'window'];
const SOURCES = {
  brain: 'In your brain (a note you already have)',
  portal: "In the Portal (it lives in the Portal's code today)",
  new: 'To write (nobody has written it yet)',
};
const RESERVED_AGENT_SLUGS = new Set(['conductor']);

// ---- slugs, as the server makes them ----

/** agents.Slugify plus the create path's 60-character clip. */
export function agentSlug(name) {
  const s = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 60).replace(/^-+|-+$/g, '');
}

const FOLD = {};
for (const [base, set] of Object.entries({ a: 'àáâãäåā', c: 'çćč', e: 'èéêëēėę', i: 'ìíîïī', n: 'ñń', o: 'òóôõöøō', u: 'ùúûüū', y: 'ýÿ', s: 'śš', z: 'źżž' })) {
  for (const ch of set) FOLD[ch] = base;
}
/** settings.Slugify: accents folded, other scripts dropped, at most 64. */
export function departmentSlug(name) {
  let b = '';
  for (const ch of String(name).toLowerCase()) b += FOLD[ch] ?? ch;
  let s = b.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s.length > 64) s = s.slice(0, 64).replace(/-+$/, '');
  return s;
}

/** skills.ToKebabCase. */
export function skillKebab(s) {
  return String(s)
    .normalize('NFKD')
    .replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
}

// ---- SKILL.md, as skills/parse.go writes it ----

/** Go's json.Encoder with SetEscapeHTML(false), for one string (skills quote()). */
export function goQuote(s) {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20) out += '\\u' + c.toString(16).padStart(4, '0');
    else if (c === 0x2028 || c === 0x2029) out += '\\u' + c.toString(16);
    else out += ch;
  }
  return out + '"';
}

/** The builder's draft SKILL.md (skills DraftSkill): what POST /skills writes. */
export function draftSkill(slug, description) {
  return `---\nname: ${slug}\ndescription: ${goQuote(description)}\n---\n\n${description}\n\nDraft: flesh this out before first use.\n`;
}

/** The starter SKILL.md this importer writes over the draft. */
export function starterSkill(skill, family, description = skill.description) {
  return [
    '---',
    `name: ${skill.slug}`,
    `description: ${goQuote(description)}`,
    '---',
    '',
    `# ${skill.name}`,
    '',
    description,
    '',
    `Family: ${family.name}.`,
    `Where its content comes from: ${SOURCES[skill.source]}.`,
    '',
    'This playbook is still to be written. Until it is, work from the line above, and say plainly when a question needs the full playbook.',
    '',
  ].join('\n');
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** skills.VersionSHA over {path: content}. */
export function versionSha(files) {
  const h = crypto.createHash('sha256');
  for (const p of Object.keys(files).sort()) {
    h.update(p);
    h.update('\u0000');
    h.update(sha256(files[p]));
    h.update('\n');
  }
  return h.digest('hex');
}
const groupLine = (domain, group) => `${domain}/${group}\n`;

// ---- the file ----

const runes = (s) => [...s].length;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const q = (s) => JSON.stringify(s);

function checkKeys(obj, allowed, where, p) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) p(`${where}: unknown field ${q(k)} (allowed: ${allowed.join(', ')}).`);
}

function text(v, where, { max, min = 1, oneLine = true, optional = false, control = false } = {}, p) {
  if (v === undefined || v === null) {
    if (!optional) p(`${where} is missing.`);
    return undefined;
  }
  if (typeof v !== 'string') {
    p(`${where} must be text.`);
    return undefined;
  }
  const t = v.trim();
  if (runes(t) < min) {
    if (!optional || min > 0) p(`${where} is empty.`);
    return undefined;
  }
  if (max !== undefined && runes(t) > max) p(`${where} is ${runes(t)} characters; FounderOS takes at most ${max}.`);
  if (!t.isWellFormed()) p(`${where} holds a broken character.`);
  if (oneLine && /[\r\n]/.test(t)) p(`${where} must be one line.`);
  if (!control && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(t)) p(`${where} holds a control character.`);
  return t;
}

function placement(v, where, p) {
  const t = text(v, where, { max: LIMITS.placement }, p);
  if (t !== undefined && t.includes('/')) p(`${where} can't contain /.`);
  return t;
}

function validCron(cron) {
  return String(cron).trim().split(/\s+/).length === 5;
}
function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const tierRole = (tier, dept) => (tier === 'lead' ? `Lead of ${dept}` : tier === 'specialist' ? `Specialist in ${dept}` : `Worker in ${dept}`);

/** The agent's instructions, written from its job, needs, schedule text and approval rule. */
export function writeInstructions(a, ctx) {
  const end = (s) => (/[.!?]$/.test(s) ? s : `${s}.`);
  const out = [`You are ${ctx.organization}'s ${a.name}, in the ${ctx.department} department.`, '', 'Your job', end(a.job), '', 'When you run'];
  out.push(
    a.schedule
      ? `${end(a.when)} A FounderOS schedule starts you (${a.schedule.cron}, ${a.schedule.timezone}).`
      : `${end(a.when)} No FounderOS schedule starts you yet, so you work when someone asks.`,
  );
  out.push('', 'What you need');
  if (a.reach === 'today') {
    out.push('You can do this work today with what FounderOS gives you: the brain, tasks and the tools on your sheet.');
    if (a.needs) out.push(`You also need ${end(a.needs)}`);
  } else if (a.reach === 'mac') {
    out.push(`You need this Mac: Claude Code working in ${end(a.needs)} Until that is set up for you, say what you would do and stop there.`);
  } else {
    out.push(`You need a read connection FounderOS does not have yet: ${end(a.needs)} Until it exists, say plainly that you cannot see it, and never guess at what it holds.`);
  }
  out.push('', 'Who sees your work');
  out.push(
    a.needsYes
      ? "What you make goes to a client or the public, so it waits for the owner's yes. Keep it a draft: never send, post or publish it yourself."
      : 'What you make stays inside the team. Say what you checked and what you did not.',
  );
  out.push('', 'Who you report to');
  const lead = a.tier === 'lead' ? `You lead the ${ctx.department} department. ` : '';
  out.push(`${lead}${ctx.reportsToName ? `You report to the ${ctx.reportsToName}.` : 'You report to the owner.'}`);
  out.push('', 'Your skills');
  out.push(
    `Load a skill with skills_load before you rely on it. Yours: ${a.skills.join(', ')}. A skill still marked draft has no playbook yet: say so rather than make one up.`,
  );
  return out.join('\n');
}

/**
 * Checks an org file and returns it in the form the planner uses.
 * @returns {{org?: object, problems: string[], warnings: string[]}}
 */
export function validateOrg(raw) {
  const problems = [];
  const warnings = [];
  const p = (m) => problems.push(m);
  if (!isObj(raw)) return { problems: ['The file must hold one JSON object.'], warnings };
  checkKeys(raw, ['format', 'organization', 'families', 'skills', 'every_agent_skills', 'departments'], 'The file', p);
  if (raw.format !== FORMAT) p(`format must be ${q(FORMAT)}, not ${q(raw.format)}.`);
  const organization = text(raw.organization, 'organization', { max: LIMITS.organization }, p) ?? '';

  const families = new Map();
  if (!Array.isArray(raw.families)) p('families must be a list.');
  for (const [i, f] of (Array.isArray(raw.families) ? raw.families : []).entries()) {
    const where = `families[${i}]`;
    if (!isObj(f)) {
      p(`${where} must be an object.`);
      continue;
    }
    checkKeys(f, ['id', 'name', 'description', 'domain', 'group'], where, p);
    const id = text(f.id, `${where}.id`, { max: 40 }, p);
    if (id !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(id)) p(`${where}.id must be lowercase letters, digits and dashes.`);
    const label = id ? `Family ${q(id)}` : where;
    const name = text(f.name, `${label}: name`, { max: LIMITS.placement }, p);
    const description = text(f.description, `${label}: description`, { max: 1024, optional: true, min: 0 }, p) ?? '';
    const domain = placement(f.domain ?? organization, `${label}: domain${f.domain === undefined ? ' (the organization by default)' : ''}`, p);
    const group = placement(f.group ?? name, `${label}: group${f.group === undefined ? ' (its name by default)' : ''}`, p);
    if (id !== undefined) {
      if (families.has(id)) p(`Family ${q(id)} is listed twice.`);
      families.set(id, { id, name, description, domain, group });
    }
  }

  const skills = new Map();
  if (!Array.isArray(raw.skills)) p('skills must be a list.');
  for (const [i, s] of (Array.isArray(raw.skills) ? raw.skills : []).entries()) {
    const where = `skills[${i}]`;
    if (!isObj(s)) {
      p(`${where} must be an object.`);
      continue;
    }
    checkKeys(s, ['id', 'name', 'description', 'family', 'source'], where, p);
    const id = text(s.id, `${where}.id`, { max: LIMITS.skillSlug }, p);
    if (id !== undefined && (skillKebab(id) !== id || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id))) {
      p(`Skill ${q(id)}: the id is the skill's slug, so it must be lowercase letters and digits joined by single dashes.`);
    }
    const label = id ? `Skill ${q(id)}` : where;
    const name = text(s.name, `${label}: name`, { max: LIMITS.skillName }, p);
    const description = text(s.description, `${label}: description`, { max: LIMITS.skillDescription }, p);
    const fam = typeof s.family === 'string' ? families.get(s.family) : undefined;
    if (!fam) p(`${label}: family ${q(s.family)} is not one of the families.`);
    if (!Object.hasOwn(SOURCES, s.source)) p(`${label}: source must be brain, portal or new, not ${q(s.source)}.`);
    if (id !== undefined) {
      if (skills.has(id)) p(`Skill ${q(id)} is listed twice.`);
      const skill = { id, slug: id, name, description, family: s.family, source: s.source, domain: fam?.domain, group: fam?.group };
      skills.set(id, skill);
      if (fam && name && description && Object.hasOwn(SOURCES, s.source) && Buffer.byteLength(starterSkill(skill, fam)) > LIMITS.skillBodyBytes) {
        p(`${label}: its starter SKILL.md would be over 200 KB.`);
      }
    }
  }

  const everyAgent = [];
  if (raw.every_agent_skills !== undefined && !Array.isArray(raw.every_agent_skills)) p('every_agent_skills must be a list of skill ids.');
  for (const id of Array.isArray(raw.every_agent_skills) ? raw.every_agent_skills : []) {
    if (!skills.has(id)) p(`every_agent_skills: ${q(id)} is not one of the skills.`);
    else if (everyAgent.includes(id)) p(`every_agent_skills: ${q(id)} is listed twice.`);
    else everyAgent.push(id);
  }

  const departments = [];
  const deptKeys = new Set();
  const deptSlugs = new Map();
  const agents = [];
  const agentBySlug = new Map();
  const agentByName = new Map();
  if (!Array.isArray(raw.departments) || raw.departments.length === 0) p('departments must be a list with at least one department.');
  else if (raw.departments.length > LIMITS.departments) p(`There are ${raw.departments.length} departments; a workspace holds at most ${LIMITS.departments}.`);
  for (const [i, d] of (Array.isArray(raw.departments) ? raw.departments : []).entries()) {
    const where = `departments[${i}]`;
    if (!isObj(d)) {
      p(`${where} must be an object.`);
      continue;
    }
    checkKeys(d, ['id', 'name', 'slug', 'tagline', 'colour', 'agents'], where, p);
    const key = text(d.id, `${where}.id`, { max: 40 }, p);
    if (key !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(key)) p(`${where}.id must be lowercase letters, digits and dashes.`);
    if (key !== undefined && deptKeys.has(key)) p(`Department id ${q(key)} is listed twice.`);
    if (key !== undefined) deptKeys.add(key);
    const name = text(d.name, `${where}.name`, { max: LIMITS.departmentName }, p);
    const label = name ? `Department ${q(name)}` : where;
    let slug;
    if (d.slug !== undefined) {
      slug = text(d.slug, `${label}: slug`, { max: 64 }, p);
      if (slug !== undefined && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) p(`${label}: slug must be lowercase letters and digits joined by single dashes.`);
    } else if (name) {
      slug = departmentSlug(name);
      if (!slug) p(`${label}: the name needs at least one letter or digit.`);
    }
    if (slug) {
      if (deptSlugs.has(slug)) p(`${label} and department ${q(deptSlugs.get(slug))} would both be ${q(slug)}; names must differ in their letters and digits.`);
      deptSlugs.set(slug, name);
    }
    const tagline = text(d.tagline, `${label}: tagline`, { max: LIMITS.tagline, optional: true, min: 0 }, p) || null;
    if (d.colour !== undefined && !COLOURS.includes(d.colour)) p(`${label}: colour must be one of ${COLOURS.join(', ')}.`);
    const dept = { key, name, slug, tagline, colour: d.colour ?? null, index: i, agents: [] };
    departments.push(dept);
    if (!Array.isArray(d.agents)) {
      p(`${label}: agents must be a list.`);
      continue;
    }
    for (const [j, a] of d.agents.entries()) {
      const aw = `${label}, agents[${j}]`;
      if (!isObj(a)) {
        p(`${aw} must be an object.`);
        continue;
      }
      checkKeys(a, ['name', 'slug', 'role', 'tier', 'model', 'reach', 'needs', 'when', 'job', 'needs_yes', 'skills', 'web_search', 'reports_to', 'schedule'], aw, p);
      const aname = text(a.name, `${aw}.name`, { max: LIMITS.agentName }, p);
      const al = aname ? `Agent ${q(aname)} in ${name ?? where}` : aw;
      let aslug;
      if (a.slug !== undefined) aslug = text(a.slug, `${al}: slug`, { max: LIMITS.agentSlug }, p);
      else if (aname) aslug = agentSlug(aname);
      if (aslug !== undefined) {
        if (!aslug) p(`${al}: the name needs at least one letter or digit.`);
        else if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(aslug)) p(`${al}: slug must be lowercase letters and digits joined by single dashes.`);
        if (RESERVED_AGENT_SLUGS.has(aslug)) p(`${al}: ${q(aslug)} is the built-in Conductor's slug; give this agent another name or slug.`);
      }
      if (!TIERS.includes(a.tier)) p(`${al}: tier must be lead, specialist or worker, not ${q(a.tier)}.`);
      if (!Object.hasOwn(MODEL_ROLE, a.model)) p(`${al}: model must be deep, standard or light, not ${q(a.model)}.`);
      if (!REACH.includes(a.reach)) p(`${al}: reach must be today, mac or window, not ${q(a.reach)}.`);
      const needs = text(a.needs, `${al}: needs`, { max: 500, optional: true, min: 0 }, p) ?? '';
      if ((a.reach === 'mac' || a.reach === 'window') && !needs) p(`${al}: reach ${a.reach} needs "needs" to say which ${a.reach === 'mac' ? 'repo' : 'connection'}.`);
      const when = text(a.when, `${al}: when`, { max: LIMITS.when }, p);
      const job = text(a.job, `${al}: job (its charter)`, { max: LIMITS.charter, oneLine: false }, p);
      if (typeof a.needs_yes !== 'boolean') p(`${al}: needs_yes must be true or false.`);
      if (a.web_search !== undefined && typeof a.web_search !== 'boolean') p(`${al}: web_search must be true or false.`);
      const role = a.role !== undefined ? text(a.role, `${al}: role`, { max: LIMITS.role }, p) : name ? tierRole(a.tier, name) : undefined;
      if (role !== undefined && runes(role) > LIMITS.role && a.role === undefined) p(`${al}: its default role ${q(role)} is over ${LIMITS.role} characters; give a role.`);
      const own = [];
      if (!Array.isArray(a.skills)) p(`${al}: skills must be a list of skill ids.`);
      for (const sid of Array.isArray(a.skills) ? a.skills : []) {
        if (!skills.has(sid)) p(`${al}: skill ${q(sid)} is not one of the skills.`);
        else if (own.includes(sid)) p(`${al}: skill ${q(sid)} is listed twice.`);
        else own.push(sid);
      }
      const all = [...own, ...everyAgent.filter((s) => !own.includes(s))];
      if (all.length > LIMITS.skillsPerAgent) p(`${al}: has ${all.length} skills with the ones every agent carries; an agent's prompt lists at most ${LIMITS.skillsPerAgent}.`);
      let schedule = null;
      if (a.schedule !== undefined && a.schedule !== null) {
        if (!isObj(a.schedule)) p(`${al}: schedule must be an object with cron, timezone and prompt.`);
        else {
          checkKeys(a.schedule, ['cron', 'timezone', 'prompt', 'enabled'], `${al}: schedule`, p);
          const cron = text(a.schedule.cron, `${al}: schedule.cron`, { max: 200 }, p);
          if (cron !== undefined && !validCron(cron)) p(`${al}: schedule.cron must have 5 fields (minute hour day month weekday), not ${q(cron)}.`);
          const timezone = text(a.schedule.timezone, `${al}: schedule.timezone`, { max: 64 }, p);
          if (timezone !== undefined && !validTimezone(timezone)) p(`${al}: schedule.timezone ${q(timezone)} is not an IANA time zone like America/Chicago.`);
          const prompt = text(a.schedule.prompt, `${al}: schedule.prompt`, { max: LIMITS.schedulePrompt, oneLine: false }, p);
          if (a.schedule.enabled !== undefined && typeof a.schedule.enabled !== 'boolean') p(`${al}: schedule.enabled must be true or false.`);
          schedule = { cron: cron?.split(/\s+/).join(' '), timezone, prompt, enabled: a.schedule.enabled ?? true };
        }
      }
      if (a.reports_to !== undefined && typeof a.reports_to !== 'string') p(`${al}: reports_to must name another agent in the file.`);
      const agent = {
        key: aslug,
        slug: aslug,
        name: aname,
        role,
        departmentKey: key,
        department: name,
        tier: a.tier,
        model: a.model,
        modelRole: MODEL_ROLE[a.model],
        reach: a.reach,
        needs,
        when,
        job,
        needsYes: a.needs_yes === true,
        ownSkills: own,
        skills: all,
        webSearch: a.web_search === true,
        reportsToRaw: a.reports_to,
        schedule,
      };
      if (aslug) {
        if (agentBySlug.has(aslug)) p(`${al} and agent ${q(agentBySlug.get(aslug).name)} would both be ${q(aslug)}; agent names must differ in their letters and digits.`);
        agentBySlug.set(aslug, agent);
      }
      if (aname) agentByName.set(aname.toLowerCase(), agent);
      dept.agents.push(agent);
      agents.push(agent);
    }
    const leads = dept.agents.filter((a) => a.tier === 'lead');
    if (leads.length > 1) p(`${label} has ${leads.length} leads (${leads.map((a) => a.name).join(', ')}); its agents report to its one lead, so keep one.`);
    if (leads.length === 0 && dept.agents.length) warnings.push(`${label} has no lead, so its agents' reports-to is left as it is.`);
    dept.lead = leads.length === 1 ? leads[0] : null;
  }

  // reports_to: an explicit name or slug, else the department's lead.
  for (const a of agents) {
    const dept = departments.find((d) => d.key === a.departmentKey);
    if (typeof a.reportsToRaw === 'string') {
      const t = agentBySlug.get(a.reportsToRaw) || agentByName.get(a.reportsToRaw.toLowerCase());
      if (!t) p(`Agent ${q(a.name)}: reports_to ${q(a.reportsToRaw)} is not an agent in the file.`);
      else if (t === a) p(`Agent ${q(a.name)} can't report to itself.`);
      else a.reportsTo = t.slug;
    } else if (a.tier !== 'lead' && dept?.lead) {
      a.reportsTo = dept.lead.slug;
    } else {
      a.reportsTo = undefined; // not managed: left as it is in FounderOS
    }
    delete a.reportsToRaw;
  }
  // Creation order: whoever an agent reports to comes first; a loop is refused.
  const order = [];
  const state = new Map();
  const visit = (a, trail) => {
    if (state.get(a) === 'done') return;
    if (state.get(a) === 'open') {
      p(`reports_to goes round in a loop: ${[...trail, a].map((x) => x.name).join(' -> ')}.`);
      return;
    }
    state.set(a, 'open');
    const t = a.reportsTo ? agentBySlug.get(a.reportsTo) : undefined;
    if (t) visit(t, [...trail, a]);
    state.set(a, 'done');
    order.push(a);
  };
  for (const a of agents) visit(a, []);

  if (problems.length) return { problems, warnings };

  for (const a of agents) {
    const dept = departments.find((d) => d.key === a.departmentKey);
    const boss = a.reportsTo ? agentBySlug.get(a.reportsTo) : undefined;
    a.instructions = writeInstructions(a, { organization, department: dept.name, reportsToName: boss?.name });
    a.charter = a.job;
    if (runes(a.instructions) > LIMITS.instructions) p(`Agent ${q(a.name)}: its instructions would be ${runes(a.instructions)} characters; FounderOS takes at most ${LIMITS.instructions}.`);
    const index = a.skills.reduce((n, s) => n + `- ${s}: ${skills.get(s).description.split(/\s+/).join(' ')} (draft)\n`.length, 0);
    if (index > LIMITS.promptIndexChars) warnings.push(`Agent ${q(a.name)}: its skills list is ${index} characters; the agent's prompt shows the first ${LIMITS.promptIndexChars}.`);
  }
  if (problems.length) return { problems, warnings };
  return { org: { organization, families, skills: [...skills.values()], everyAgent, departments, agents: order }, problems, warnings };
}

/** Reads and checks an org file from disk. */
export function readOrgFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { problems: [e.code ? `can't read ${file}: ${e.code}` : `${file} isn't valid JSON: ${e.message}`], warnings: [] };
  }
  return validateOrg(raw);
}

// ---- what the server holds ----

const SKILLS_PATH = '/api/v1/fos/skills';
const AGENTS_PATH = '/api/v1/fos/agents';
const DEPTS_PATH = '/api/v1/fos/settings/departments';
const enc = encodeURIComponent;

/** Reads what the plan compares against. Only GETs. */
export async function readLive(client, org) {
  const departments = (await client.get(DEPTS_PATH)).json?.items ?? [];
  const skills = await client.listAll(SKILLS_PATH, { status: 'all' });
  const agents = await client.listAll(AGENTS_PATH);
  const tools = (await client.get(`${AGENTS_PATH}/tools`)).json?.items ?? [];
  const agentDetails = new Map();
  const bySlug = new Map(agents.map((a) => [a.slug, a]));
  for (const a of org.agents) {
    const cur = bySlug.get(a.slug);
    if (cur && !cur.builtin) agentDetails.set(cur.id, (await client.get(`${AGENTS_PATH}/${enc(cur.id)}`)).json);
  }
  // A skill's body is read only when its version is neither the plain draft
  // nor this importer's starter, to tell "still the empty draft" apart.
  const skillBody = new Map();
  const liveSkills = new Map(skills.map((s) => [s.slug, s]));
  for (const s of org.skills) {
    const cur = liveSkills.get(s.slug);
    if (!cur || cur.status === 'archived') continue;
    const fam = org.families.get(s.family);
    const draft = versionSha({ 'SKILL.md': draftSkill(s.slug, cur.description), GROUP: groupLine(cur.domain, cur.group) }).slice(0, 12);
    const starter = versionSha({ 'SKILL.md': starterSkill(s, fam, cur.description), GROUP: groupLine(cur.domain, cur.group) }).slice(0, 12);
    if (cur.version === draft) skillBody.set(s.slug, 'draft');
    else if (cur.version === starter) skillBody.set(s.slug, 'starter');
    else {
      const full = (await client.get(`${SKILLS_PATH}/${enc(s.slug)}`)).json;
      skillBody.set(s.slug, full?.body === draftSkill(s.slug, cur.description) ? 'draft' : full?.body === starterSkill(s, fam, cur.description) ? 'starter' : 'edited');
    }
  }
  const schedules = org.agents.some((a) => a.schedule) ? (await client.get(`${AGENTS_PATH}/schedules`)).json?.items ?? [] : [];
  return { departments, skills, agents, tools, agentDetails, skillBody, schedules };
}

// ---- the plan ----

const GROUPS = ['departments', 'skills', 'agents', 'web search', 'skill links', 'schedules'];

/**
 * What to create, what to update and what is already right. Pure: it reads
 * only org and live. Steps run in order: departments, skills, agents (whoever
 * an agent reports to first), web search grants, skill links, schedules.
 */
export function planImport(org, live) {
  const problems = [];
  const notes = [];
  const right = Object.fromEntries(GROUPS.map((g) => [g, 0]));
  const counts = Object.fromEntries(GROUPS.map((g) => [g, { create: 0, update: 0 }]));
  const phases = { departments: [], skills: [], agents: [], tools: [], links: [], schedules: [] };
  const known = { dept: new Map(), agent: new Map() };
  const count = (group, verb) => counts[group][verb]++;

  // Departments, by slug.
  const deptBySlug = new Map(live.departments.map((d) => [d.slug, d]));
  const adding = org.departments.filter((d) => !deptBySlug.has(d.slug)).length;
  if (live.departments.length + adding > LIMITS.departments) {
    problems.push(`The workspace has ${live.departments.length} departments and the file adds ${adding}; a workspace holds at most ${LIMITS.departments}.`);
  }
  for (const d of org.departments) {
    const cur = deptBySlug.get(d.slug);
    if (!cur && d.slug !== departmentSlug(d.name)) {
      problems.push(`Department ${q(d.name)}: its slug ${q(d.slug)} matches no department here, and a new department's slug comes from its name (${q(departmentSlug(d.name))}). Drop the slug to create it, or fix it to match the department you mean.`);
      continue;
    }
    if (!cur) {
      phases.departments.push({ kind: 'department.create', key: d.key, group: 'departments', label: `create department ${d.name}`, body: { name: d.name, tagline: d.tagline, colour_token: d.colour ?? COLOURS[d.index % COLOURS.length] } });
      count('departments', 'create');
      continue;
    }
    known.dept.set(d.key, cur.id);
    const body = {};
    const changes = [];
    if (cur.name !== d.name) {
      body.name = d.name;
      changes.push(`name ${q(cur.name)} to ${q(d.name)}`);
    }
    if ((cur.tagline ?? null) !== d.tagline) {
      body.tagline = d.tagline;
      changes.push(`tagline ${q(cur.tagline ?? '')} to ${q(d.tagline ?? '')}`);
    }
    if (d.colour && cur.colour_token !== d.colour) {
      body.colour_token = d.colour;
      changes.push(`colour ${cur.colour_token} to ${d.colour}`);
    }
    if (changes.length) {
      phases.departments.push({ kind: 'department.update', key: d.key, id: cur.id, group: 'departments', label: `update department ${d.name}`, body, changes });
      count('departments', 'update');
    } else right.departments++;
  }

  // Skills, by slug.
  const skillBySlug = new Map(live.skills.map((s) => [s.slug, s]));
  const archivedSkills = new Set();
  for (const s of org.skills) {
    const fam = org.families.get(s.family);
    const cur = skillBySlug.get(s.slug);
    if (!cur) {
      phases.skills.push({ kind: 'skill.create', slug: s.slug, group: 'skills', label: `create skill ${s.slug} (${fam.group}, ${SOURCES[s.source].split(' (')[0]})`, body: { name: s.slug, description: s.description, domain: s.domain, group: s.group } });
      phases.skills.push({ kind: 'skill.body', slug: s.slug, group: 'skills', quiet: true, label: `write the starter playbook of skill ${s.slug}`, body: { body: starterSkill(s, fam) } });
      count('skills', 'create');
      continue;
    }
    if (cur.status === 'archived') {
      archivedSkills.add(s.slug);
      notes.push(`Skill ${s.slug} is archived in FounderOS: left alone, and not linked to agents. Restore it there to use it.`);
      continue;
    }
    const changes = [];
    const draft = live.skillBody.get(s.slug) === 'draft';
    if (draft) {
      phases.skills.push({ kind: 'skill.body', slug: s.slug, group: 'skills', label: `write the starter playbook of skill ${s.slug}`, body: { body: starterSkill(s, fam) }, changes: ['its SKILL.md is still the empty draft'] });
      changes.push('body');
    }
    const patch = {};
    const pchanges = [];
    if (!draft && cur.description !== s.description) {
      patch.description = s.description;
      pchanges.push(`description ${q(cur.description)} to ${q(s.description)}`);
    }
    if (cur.domain !== s.domain) {
      patch.domain = s.domain;
      pchanges.push(`domain ${q(cur.domain)} to ${q(s.domain)}`);
    }
    if (cur.group !== s.group) {
      patch.group = s.group;
      pchanges.push(`group ${q(cur.group)} to ${q(s.group)}`);
    }
    if (pchanges.length) phases.skills.push({ kind: 'skill.update', slug: s.slug, group: 'skills', label: `update skill ${s.slug}`, body: patch, changes: pchanges });
    if (changes.length || pchanges.length) count('skills', 'update');
    else right.skills++;
  }

  // Agents, by slug.
  const agentBySlug = new Map(live.agents.map((a) => [a.slug, a]));
  const skipped = new Set();
  for (const a of org.agents) {
    const cur = agentBySlug.get(a.slug);
    if (cur?.builtin) {
      skipped.add(a.slug);
      notes.push(`Agent ${a.name} has the slug of FounderOS's built-in ${cur.name} (${a.slug}), so the built-in is left alone and this agent is not made. Give it another name or a slug.`);
      continue;
    }
    const detail = cur ? live.agentDetails.get(cur.id) : undefined;
    if (cur && detail?.state === 'archived') {
      skipped.add(a.slug);
      known.agent.set(a.slug, cur.id);
      notes.push(`Agent ${a.name} is archived in FounderOS: left alone. Restore it there to manage it here.`);
      continue;
    }
    if (cur) known.agent.set(a.slug, cur.id);
    const desired = {
      name: a.name,
      role: a.role,
      department_id: { $dept: a.departmentKey },
      tier: a.tier,
      charter: a.charter,
      instructions: a.instructions,
      model_role: a.modelRole,
    };
    if (a.reportsTo !== undefined) desired.reports_to = a.reportsTo === null ? null : { $agent: a.reportsTo };
    if (a.reportsTo && skipped.has(a.reportsTo) && !known.agent.has(a.reportsTo)) {
      delete desired.reports_to;
      notes.push(`Agent ${a.name} reports to ${a.reportsTo} in the file, which is not made (see above), so its reports-to is left as it is.`);
    }
    if (!cur) {
      phases.agents.push({ kind: 'agent.create', key: a.slug, group: 'agents', label: `create agent ${a.name} (${a.tier}, ${a.department})`, body: { slug: a.slug, ...desired } });
      count('agents', 'create');
    } else {
      const body = {};
      const changes = [];
      for (const [k, want] of Object.entries(desired)) {
        const have = detail?.[k] ?? null;
        let same;
        if (want && typeof want === 'object' && '$dept' in want) same = known.dept.has(want.$dept) && known.dept.get(want.$dept) === have;
        else if (want && typeof want === 'object' && '$agent' in want) same = known.agent.has(want.$agent) && !phases.agents.some((s) => s.kind === 'agent.create' && s.key === want.$agent) && known.agent.get(want.$agent) === have;
        else same = (typeof want === 'string' && k !== 'instructions' ? want.trim() : want) === have;
        if (!same) {
          body[k] = want;
          changes.push(k === 'department_id' ? 'department' : k === 'reports_to' ? 'reports to' : k === 'model_role' ? `model ${have} to ${want}` : ['charter', 'instructions'].includes(k) ? k : `${k} ${q(have ?? '')} to ${q(want)}`);
        }
      }
      if (changes.length) {
        phases.agents.push({ kind: 'agent.update', key: a.slug, id: cur.id, group: 'agents', label: `update agent ${a.name}`, body, changes });
        count('agents', 'update');
      } else right.agents++;
    }
    // Web search: added for a marked agent; never removed.
    const hasSearch = !!detail?.tools?.some((t) => t.tool_name === WEB_SEARCH);
    if (a.webSearch) {
      if (hasSearch) right['web search']++;
      else {
        phases.tools.push({ kind: 'agent.tools', key: a.slug, group: 'web search', label: `grant web search (${WEB_SEARCH}) to ${a.name}` });
        count('web search', 'create');
      }
    } else if (hasSearch) {
      notes.push(`Agent ${a.name} has web search though the file does not mark it: left as it is.`);
    }
    // Skill links: added; never removed.
    const have = new Set((detail?.skills ?? []).map((s) => s.slug));
    const missing = [];
    for (const slug of a.skills) {
      if (archivedSkills.has(slug)) continue;
      if (have.has(slug)) right['skill links']++;
      else missing.push(slug);
    }
    if (missing.length) {
      phases.links.push({ kind: 'link', key: a.slug, group: 'skill links', label: `link ${missing.length} skill${missing.length === 1 ? '' : 's'} to ${a.name}: ${missing.join(', ')}`, slugs: missing });
      counts['skill links'].create += missing.length;
    }
    const extra = [...have].filter((s) => !a.skills.includes(s));
    if (extra.length) notes.push(`Agent ${a.name} keeps ${extra.length} skill${extra.length === 1 ? '' : 's'} linked in FounderOS that the file does not list: ${extra.join(', ')}.`);
    // Schedules: only from an explicit cron and time zone.
    if (a.schedule) {
      const match = cur && live.schedules.some((s) => s.agent_id === cur.id && String(s.cron).trim().split(/\s+/).join(' ') === a.schedule.cron && s.timezone === a.schedule.timezone && String(s.prompt).trim() === a.schedule.prompt);
      if (match) right.schedules++;
      else {
        phases.schedules.push({ kind: 'schedule.create', key: a.slug, group: 'schedules', label: `schedule ${a.name}: ${a.schedule.cron} (${a.schedule.timezone})`, body: { cron: a.schedule.cron, timezone: a.schedule.timezone, prompt: a.schedule.prompt, enabled: a.schedule.enabled } });
        count('schedules', 'create');
      }
    }
  }
  if (org.agents.some((a) => a.webSearch)) {
    const tool = live.tools.find((t) => t.name === WEB_SEARCH);
    if (!tool) problems.push(`This FounderOS has no ${WEB_SEARCH} tool, so the agents marked for web search can't get it. Update FounderOS, or take web_search out of the file.`);
    else if (!tool.configured) notes.push(`Web search reads Not set up on this install (it needs the Anthropic model provider). The agents that have it show Needs setup until then.`);
  }

  const steps = [...phases.departments, ...phases.skills, ...phases.agents, ...phases.tools, ...phases.links, ...phases.schedules];
  const changes = GROUPS.reduce((n, g) => n + counts[g].create + counts[g].update, 0);
  return { steps, counts, right, notes, problems, known, changes };
}

/** The plan as lines a person reads. */
export function formatPlan(plan, { header } = {}) {
  const lines = [];
  if (header) lines.push(header, '');
  lines.push('                 create   update   already right');
  for (const g of GROUPS) {
    const c = plan.counts[g];
    const upd = g === 'web search' || g === 'skill links' || g === 'schedules' ? '-' : String(c.update);
    lines.push(`  ${g.padEnd(13)} ${String(c.create).padStart(6)}   ${upd.padStart(6)}   ${String(plan.right[g]).padStart(13)}`);
  }
  const shown = plan.steps.filter((s) => !s.quiet);
  if (shown.length) {
    lines.push('', 'Changes:');
    for (const s of shown) lines.push(`  ${s.label}${s.changes?.length ? `: ${s.changes.join('; ')}` : ''}`);
  }
  if (plan.notes.length) {
    lines.push('', 'Notes:');
    for (const n of plan.notes) lines.push(`  ${n}`);
  }
  if (plan.problems.length) {
    lines.push('', 'Problems (nothing can be applied until they are fixed):');
    for (const pr of plan.problems) lines.push(`  ${pr}`);
  }
  return lines;
}

// ---- applying ----

function resolveRefs(body, ids) {
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (v && typeof v === 'object' && '$dept' in v) {
      if (!ids.dept.has(v.$dept)) throw new Error(`department ${v.$dept} has no id yet`);
      out[k] = ids.dept.get(v.$dept);
    } else if (v && typeof v === 'object' && '$agent' in v) {
      if (!ids.agent.has(v.$agent)) throw new Error(`agent ${v.$agent} has no id yet`);
      out[k] = ids.agent.get(v.$agent);
    } else out[k] = v;
  }
  return out;
}

async function runStep(client, s, ids, shas, say) {
  const key = () => crypto.randomUUID();
  switch (s.kind) {
    case 'department.create': {
      const r = await client.post(DEPTS_PATH, s.body, { idempotencyKey: key() });
      ids.dept.set(s.key, r.json.id);
      return;
    }
    case 'department.update':
      await client.patch(`${DEPTS_PATH}/${enc(s.id)}`, s.body);
      return;
    case 'skill.create': {
      const r = await client.post(SKILLS_PATH, s.body, { idempotencyKey: key() });
      shas.set(s.slug, r.json.current_sha);
      return;
    }
    case 'skill.body': {
      let cur = shas.get(s.slug);
      if (!cur) cur = (await client.get(`${SKILLS_PATH}/${enc(s.slug)}`)).json.current_sha;
      const r = await client.put(`${SKILLS_PATH}/${enc(s.slug)}/body`, s.body, { headers: { 'If-Match': `"${cur}"` } });
      shas.set(s.slug, r.json.current_sha);
      return;
    }
    case 'skill.update':
      await client.patch(`${SKILLS_PATH}/${enc(s.slug)}`, s.body);
      return;
    case 'agent.create': {
      const r = await client.post(AGENTS_PATH, resolveRefs(s.body, ids), { idempotencyKey: key() });
      ids.agent.set(s.key, r.json.id);
      return;
    }
    case 'agent.update':
      await client.patch(`${AGENTS_PATH}/${enc(s.id)}`, resolveRefs(s.body, ids));
      return;
    case 'agent.tools': {
      const id = ids.agent.get(s.key);
      const a = (await client.get(`${AGENTS_PATH}/${enc(id)}`)).json;
      if (a.tools.some((t) => t.tool_name === WEB_SEARCH)) return;
      const keep = a.tools.filter((t) => t.known !== false);
      if (keep.length < a.tools.length) say(`  (dropped ${a.tools.length - keep.length} grant(s) of tools this FounderOS no longer has, which it refuses to keep)`);
      const grants = [...keep.map((t) => ({ tool_name: t.tool_name, auto_approve: !!t.auto_approve })), { tool_name: WEB_SEARCH, auto_approve: false }];
      await client.put(`${AGENTS_PATH}/${enc(id)}/tools`, { grants });
      return;
    }
    case 'link': {
      const id = ids.agent.get(s.key);
      for (const slug of s.slugs) {
        try {
          await client.post(`${SKILLS_PATH}/${enc(slug)}/agents`, { agent_id: id, pinned_sha: null }, { idempotencyKey: key() });
        } catch (e) {
          if (!(e instanceof ApiError && e.code === 'already_linked')) {
            e.partial = `${s.slugs.indexOf(slug)} of ${s.slugs.length} linked`;
            throw e;
          }
        }
      }
      return;
    }
    case 'schedule.create':
      await client.post(`${AGENTS_PATH}/schedules`, { agent_id: ids.agent.get(s.key), ...s.body }, { idempotencyKey: key() });
      return;
    default:
      throw new Error(`unknown step ${s.kind}`);
  }
}

/** Runs the plan's steps in order, stopping at the first failure. */
export async function applyPlan(client, plan, say = () => {}) {
  const ids = { dept: new Map(plan.known.dept), agent: new Map(plan.known.agent) };
  const shas = new Map();
  const done = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const s = plan.steps[i];
    try {
      await runStep(client, s, ids, shas, say);
    } catch (error) {
      return { ok: false, done, failed: { step: s, error }, notTried: plan.steps.slice(i + 1) };
    }
    done.push(s);
    say(`done  ${s.label}`);
  }
  return { ok: true, done, notTried: [] };
}

// ---- the command ----

const USAGE = `usage: node scripts/fos/org-import.mjs <org file> [--validate] [--apply]
         [--url <address>] [--workspace <id, slug or name>] [--sign-in auto|local|password] [--pace-ms <n>]
  --validate  check the file only (no server)
  (no flag)   sign in and print the plan; nothing is changed
  --apply     make the plan's changes
  --pace-ms   the least time between two requests (default 60, about 16 a second; the server allows 20)
A password sign-in reads FOS_EMAIL, FOS_PASSWORD and FOS_MFA_CODE from the environment.`;

export function parseArgs(argv) {
  const o = { file: undefined, apply: false, validate: false, url: undefined, workspace: undefined, signIn: 'auto', paceMs: 60 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value.\n${USAGE}`);
      return v;
    };
    if (a === '--apply') o.apply = true;
    else if (a === '--validate') o.validate = true;
    else if (a === '--url') o.url = val();
    else if (a === '--workspace') o.workspace = val();
    else if (a === '--sign-in') o.signIn = val();
    else if (a === '--pace-ms') {
      const v = val();
      if (!/^\d+$/.test(v)) throw new UsageError(`--pace-ms takes a whole number of milliseconds, not ${v}.`);
      o.paceMs = Number(v);
    } else if (a === '--help' || a === '-h') throw new UsageError(USAGE);
    else if (a.startsWith('--')) throw new UsageError(`unknown flag ${a}.\n${USAGE}`);
    else if (o.file) throw new UsageError(`one org file at a time.\n${USAGE}`);
    else o.file = a;
  }
  if (!o.file) throw new UsageError(USAGE);
  if (o.apply && o.validate) throw new UsageError('--validate and --apply do opposite things; pick one.');
  return o;
}

/**
 * The command. io: {env, out, err, fetch, sleep}. Returns the exit code:
 * 0 done, 1 a failure (or problems in the plan), 2 a usage or file problem.
 */
export async function main(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(`${s}\n`));
  const err = io.err || ((s) => process.stderr.write(`${s}\n`));
  const env = io.env || process.env;
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    err(e.message);
    return 2;
  }
  const { org, problems, warnings } = readOrgFile(o.file);
  for (const w of warnings) err(`warning: ${w}`);
  if (problems.length) {
    err(`org-import: ${o.file} has ${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
    for (const pr of problems) err(`  ${pr}`);
    return 2;
  }
  const nLinks = org.agents.reduce((n, a) => n + a.skills.length, 0);
  out(`org-import: ${o.file} is valid: ${org.departments.length} departments, ${org.agents.length} agents, ${org.skills.length} skills, ${nLinks} skill links, ${org.agents.filter((a) => a.webSearch).length} with web search, ${plural(org.agents.filter((a) => a.schedule).length, 'schedule')}.`);
  if (o.validate) return 0;

  let client;
  try {
    client = new FosClient({ baseUrl: o.url || env.FOS_URL || DEFAULT_URL, fetch: io.fetch, sleep: io.sleep, minIntervalMs: o.paceMs });
    const who = await client.signIn({ method: o.signIn, env });
    const ws = await client.useWorkspace(o.workspace);
    out(`Signed in to ${client.base} (${who.method === 'local' ? 'this machine, no password' : 'with a password'}); workspace ${ws.name} (slug ${ws.slug}).`);
    const live = await readLive(client, org);
    const plan = planImport(org, live);
    for (const l of formatPlan(plan)) out(l);
    if (plan.problems.length) return 1;
    if (!o.apply) {
      out('');
      out(plan.changes ? 'Nothing was changed. Run again with --apply to make these changes.' : 'Nothing to change: FounderOS already matches the file.');
      return 0;
    }
    if (!plan.changes) {
      out('');
      out('Nothing to change: FounderOS already matches the file.');
      return 0;
    }
    out('');
    out(`Applying ${plan.steps.length} steps...`);
    const r = await applyPlan(client, plan, out);
    out('');
    if (r.ok) {
      out(`Done: all ${r.done.length} steps. Run the plan again to check: it should show nothing to change.`);
      return 0;
    }
    err(`Stopped: ${r.failed.step.label} failed${r.failed.error.partial ? ` (${r.failed.error.partial})` : ''}: ${r.failed.error.message}`);
    err(`Done before it: ${r.done.length} step${r.done.length === 1 ? '' : 's'}. Not tried: ${r.notTried.length}${r.notTried.length ? ` (${r.notTried.slice(0, 5).map((s) => s.label).join('; ')}${r.notTried.length > 5 ? '; ...' : ''})` : ''}.`);
    err('Fix the cause and run the same command again: what is done is matched and not made twice, and the rest is finished.');
    return 1;
  } catch (e) {
    if (e instanceof UsageError) {
      err(`org-import: ${e.message}`);
      return 2;
    }
    if (e instanceof ApiError || e instanceof NetworkError) {
      err(`org-import: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
