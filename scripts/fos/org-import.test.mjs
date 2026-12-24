// node --test scripts/fos/org-import.test.mjs: the org importer and the org
// map converter. The plan and the apply run against the fake API
// (testdata/import-tools/fake-api.mjs), which keeps its own copy of the
// server's rules, as if from this machine with no sign-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FosClient } from './lib/fos-client.mjs';
import { LIMITS, WEB_SEARCH, agentSlug, departmentSlug, draftSkill, goQuote, main, planImport, readLive, readOrgFile, starterSkill, validateOrg, versionSha } from './org-import.mjs';
import { convertOrgMap, loadOrgMap } from './org-map-to-json.mjs';
import * as fake from './testdata/import-tools/fake-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSA = path.join(here, 'org', 'versa-launch.org.json');
const EXAMPLE = path.join(here, 'org', 'example.org.json');
const URL_ = 'http://127.0.0.1:8801';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fos-org-import-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const example = () => JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
let n = 0;
function writeDoc(doc) {
  const f = path.join(tmp, `org-${++n}.json`);
  fs.writeFileSync(f, JSON.stringify(doc));
  return f;
}
async function run(args, api, io = {}) {
  const out = [];
  const err = [];
  const code = await main(args, { env: {}, out: (s) => out.push(s), err: (s) => err.push(s), fetch: fake.fetchFor(api, { remoteAddress: '127.0.0.1' }), sleep: async () => {}, ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const writesOf = (api) => api.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/v1/fos/'));
const problemsOf = (doc) => validateOrg(doc).problems;

// ---- the file ----

test('the Versa Launch file is valid and carries the whole map', () => {
  const { org, problems } = readOrgFile(VERSA);
  assert.deepEqual(problems, []);
  assert.equal(org.departments.length, 14);
  assert.equal(org.agents.length, 84);
  assert.equal(org.skills.length, 143);
  assert.equal(org.families.size, 14);
  assert.deepEqual(org.everyAgent, ['house-writing', 'never-tabletop']);
  assert.deepEqual(org.agents.filter((a) => a.webSearch).map((a) => a.slug).sort(), ['deal-desk', 'market-scout', 'prospector']);
  assert.equal(org.agents.filter((a) => a.schedule).length, 0, 'the Versa file gives no cron, so no schedule');
  assert.equal(org.agents.reduce((s, a) => s + a.skills.length, 0), 427);
  for (const a of org.agents) {
    for (const s of org.everyAgent) assert.ok(a.skills.includes(s), `${a.name} carries ${s}`);
    assert.ok(a.instructions.includes(a.when), `${a.name}'s when text is in its instructions`);
    if (a.needs) assert.ok(a.instructions.includes(a.needs), `${a.name}'s needs are in its instructions`);
    assert.equal(a.instructions.includes("waits for the owner's yes"), a.needsYes, `${a.name}'s approval rule`);
    assert.equal(a.charter, a.job);
  }
  const by = (slug) => org.agents.find((a) => a.slug === slug);
  assert.deepEqual([by('chief-of-staff').tier, by('chief-of-staff').modelRole, by('chief-of-staff').reach], ['lead', 'deep', 'today']);
  assert.deepEqual([by('demo-builder').reach, by('demo-builder').needs], ['mac', 'a demo repo']);
  assert.deepEqual([by('lead-qualifier').tier, by('lead-qualifier').modelRole, by('lead-qualifier').reach, by('lead-qualifier').needsYes], ['worker', 'cheap', 'window', true]);
  assert.equal(by('prospector').reportsTo, 'sales-lead');
  assert.equal(by('sales-lead').reportsTo, undefined, "a lead's reports-to is left as it is");
  const skill = org.skills.find((s) => s.slug === 'buying-signals');
  assert.deepEqual([skill.family, skill.source, skill.domain, skill.group], ['sales', 'portal', 'Versa Launch', 'Sales']);
  // The file is the converter's output for the map, nothing edited by hand.
  const roles = org.agents.filter((a) => a.role.length > LIMITS.role);
  assert.deepEqual(roles, []);
});

test('the converter carries every column of an org map over', () => {
  const src = `window.ORG = {
    families: [["house", "House rules", "Given to every agent."], ["sales", "Sales", "Finding and closing."]],
    skills: [["house-writing", "House writing", "Plain and blunt.", "house", "brain"], ["call-script", "Call script", "The hook.", "sales", "portal"]],
    everyAgent: ["house-writing"],
    departments: [{ id: "sales", name: "Sales", tagline: "Closing.", agents: [
      ["Sales Lead", "L", "D", "W", "Weekday mornings", "Owns the pipeline. Each morning: who to call.", "the Portal's leads", 0, ["call-script"]],
      ["Prospector", "S", "L", "M", "Daily", "Builds a call sheet.", "a repo", 1, []]
    ]}]
  };`;
  const doc = convertOrgMap(loadOrgMap(src), { organization: 'Example Co', webSearch: ['prospector'] });
  const [lead, pro] = doc.departments[0].agents;
  assert.deepEqual(lead, { name: 'Sales Lead', role: 'Owns the pipeline.', tier: 'lead', model: 'deep', reach: 'window', needs: "the Portal's leads", when: 'Weekday mornings', job: 'Owns the pipeline. Each morning: who to call.', needs_yes: false, skills: ['call-script'], web_search: false });
  assert.deepEqual([pro.tier, pro.model, pro.reach, pro.needs_yes, pro.web_search], ['specialist', 'light', 'mac', true, true]);
  assert.deepEqual(doc.skills[1], { id: 'call-script', name: 'Call script', description: 'The hook.', family: 'sales', source: 'portal' });
  assert.deepEqual(doc.families[0], { id: 'house', name: 'House rules', description: 'Given to every agent.', domain: 'Example Co', group: 'House rules' });
  assert.deepEqual(validateOrg(doc).problems, []);
  assert.throws(() => convertOrgMap(loadOrgMap(src), { organization: 'Example Co', webSearch: ['Nobody'] }), /does not have: nobody/);
});

test('slugs and the draft SKILL.md are made the way the server makes them', () => {
  assert.equal(agentSlug('Reviews and Referrals'), 'reviews-and-referrals');
  assert.equal(agentSlug('  QA Tester! '), 'qa-tester');
  assert.equal(departmentSlug('Café Ops'), 'cafe-ops');
  assert.equal(goQuote('say "hi" \\ now'), '"say \\"hi\\" \\\\ now"');
  // skills/parse.go DraftSkill, character for character.
  assert.equal(draftSkill('call-script', 'The hook.'), '---\nname: call-script\ndescription: "The hook."\n---\n\nThe hook.\n\nDraft: flesh this out before first use.\n');
  // skills/parse.go VersionSHA: sha256 over "<path>\0<hex sha256 of content>\n", paths sorted.
  const files = { 'SKILL.md': 'body', GROUP: 'A/B\n' };
  const h = (s) => crypto.createHash('sha256').update(s).digest('hex');
  assert.equal(versionSha(files), h(`GROUP\u0000${h('A/B\n')}\nSKILL.md\u0000${h('body')}\n`));
  assert.equal(versionSha(files), fake.versionSha(files));
  assert.equal(draftSkill('x', 'He said "go"'), fake.draftSkill('x', 'He said "go"'));
});

const long = (k) => 'x'.repeat(k);
const CASES = [
  ['an unknown skill on an agent', (d) => d.departments[0].agents[0].skills.push('nope'), /skill "nope" is not one of the skills/],
  ['two agents with one slug', (d) => (d.departments[1].agents[1].name = 'Sales  Lead'), /would both be "sales-lead"/],
  ['a skill listed twice', (d) => d.skills.push({ ...d.skills[0] }), /Skill "house-writing" is listed twice/],
  ['a skill twice on one agent', (d) => d.departments[0].agents[0].skills.push('call-script'), /skill "call-script" is listed twice/],
  ['two departments with one slug', (d) => (d.departments[1].name = 'SALES'), /would both be "sales"/],
  ['an unknown family', (d) => (d.skills[0].family = 'x'), /family "x" is not one of the families/],
  ['an unknown source', (d) => (d.skills[0].source = 'wiki'), /source must be brain, portal or new/],
  ['an unknown tier', (d) => (d.departments[0].agents[1].tier = 'boss'), /tier must be lead, specialist or worker/],
  ['an unknown model', (d) => (d.departments[0].agents[1].model = 'huge'), /model must be deep, standard or light/],
  ['an unknown reach', (d) => (d.departments[0].agents[1].reach = 'cloud'), /reach must be today, mac or window/],
  ['a Mac agent that names no repo', (d) => (d.departments[1].agents[1].needs = ''), /reach mac needs "needs"/],
  ['two leads in one department', (d) => (d.departments[0].agents[1].tier = 'lead'), /has 2 leads/],
  ['a misspelt field', (d) => (d.departments[0].agents[1]['web-search'] = true), /unknown field "web-search"/],
  ['needs_yes left out', (d) => delete d.departments[0].agents[1].needs_yes, /needs_yes must be true or false/],
  ['an agent name over 80', (d) => (d.departments[0].agents[1].name = long(81)), /is 81 characters; FounderOS takes at most 80/],
  ['a role over 120', (d) => (d.departments[0].agents[1].role = long(121)), /role is 121 characters; FounderOS takes at most 120/],
  ['a job over 2000', (d) => (d.departments[0].agents[1].job = long(2001)), /is 2001 characters; FounderOS takes at most 2000/],
  ['a description over 1024', (d) => (d.skills[0].description = long(1025)), /is 1025 characters; FounderOS takes at most 1024/],
  ['a group over 60', (d) => (d.families[0].group = long(61)), /group is 61 characters; FounderOS takes at most 60/],
  ['a group with a /', (d) => (d.families[0].group = 'A/B'), /can't contain \//],
  ['a tagline over 200', (d) => (d.departments[0].tagline = long(201)), /tagline is 201 characters; FounderOS takes at most 200/],
  ['a department name over 80', (d) => (d.departments[0].name = long(81)), /is 81 characters; FounderOS takes at most 80/],
  ['an agent slug over 60', (d) => (d.departments[0].agents[1].slug = long(61)), /slug is 61 characters; FounderOS takes at most 60/],
  ['a schedule prompt over 4000', (d) => (d.departments[0].agents[1].schedule.prompt = long(4001)), /prompt is 4001 characters; FounderOS takes at most 4000/],
  ['a cron of 4 fields', (d) => (d.departments[0].agents[1].schedule.cron = '0 8 * *'), /must have 5 fields/],
  ['a time zone that is not one', (d) => (d.departments[0].agents[1].schedule.timezone = 'Mars/Olympus'), /not an IANA time zone/],
  ['reports_to an unknown agent', (d) => (d.departments[0].agents[1].reports_to = 'Nobody'), /reports_to "Nobody" is not an agent in the file/],
  ['reports_to itself', (d) => (d.departments[0].agents[1].reports_to = 'Prospector'), /can't report to itself/],
  ['reports_to in a loop', (d) => ((d.departments[0].agents[0].reports_to = 'Prospector'), (d.departments[0].agents[1].reports_to = 'Sales Lead')), /goes round in a loop/],
  ["the Conductor's slug", (d) => (d.departments[0].agents[1].name = 'Conductor'), /built-in Conductor's slug/],
  ['a skill id that is not a slug', (d) => (d.skills[0].id = 'House_Writing'), /must be lowercase letters and digits joined by single dashes/],
  ['a control character in a description', (d) => (d.skills[0].description = 'a\u0007b'), /holds a control character/],
  ['an unknown every-agent skill', (d) => d.every_agent_skills.push('nope'), /every_agent_skills: "nope" is not one of the skills/],
  ['the wrong format', (d) => (d.format = 'org/2'), /format must be "founderos-org\/1"/],
  ['no organization', (d) => delete d.organization, /organization is missing/],
  ['an unknown colour', (d) => (d.departments[1].colour = 'red'), /colour must be one of chart-1/],
  ['25 departments', (d) => { for (let i = 0; i < 23; i++) d.departments.push({ id: `d${i}`, name: `Dept ${i}`, agents: [] }); }, /25 departments; a workspace holds at most 24/],
  ['51 skills on one agent', (d) => {
    for (let i = 0; i < 50; i++) d.skills.push({ id: `s-${i}`, name: `S ${i}`, description: 'd', family: 'house', source: 'new' });
    d.departments[1].agents[0].skills = d.skills.slice(4).map((s) => s.id);
  }, /has 51 skills with the ones every agent carries; an agent's prompt lists at most 50/],
];
for (const [what, change, expect] of CASES) {
  test(`validation refuses ${what}`, () => {
    const d = example();
    change(d);
    const problems = problemsOf(d);
    assert.ok(problems.some((p) => expect.test(p)), `expected ${expect}, got:\n${problems.join('\n')}`);
  });
}

test('every limit takes a value exactly at it', () => {
  const d = example();
  const pro = d.departments[0].agents[1];
  pro.name = `P${long(79)}`;
  pro.role = long(120);
  pro.job = long(2000);
  pro.slug = `p${long(59)}`;
  pro.schedule.prompt = long(4000);
  d.skills[0].description = long(1024);
  d.families[0].group = long(60);
  d.departments[0].tagline = long(200);
  d.departments[1].name = `S${long(79)}`;
  for (let i = 0; i < 49; i++) d.skills.push({ id: `s-${i}`, name: `S ${i}`, description: 'd', family: 'house', source: 'new' });
  d.departments[1].agents[0].skills = d.skills.slice(4).map((s) => s.id);
  assert.deepEqual(problemsOf(d), []);
  assert.equal(validateOrg(d).org.agents.find((a) => a.slug === pro.slug).skills.length <= LIMITS.skillsPerAgent, true);
});

// ---- the plan and the apply, against the fake ----

test('on an empty install the plan lists every create and changes nothing', async () => {
  const api = fake.createFakeApi();
  const r = await run([EXAMPLE, '--url', URL_], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(writesOf(api).length, 0, 'a plan writes nothing');
  assert.equal(api.writes, 0);
  assert.match(r.out, /departments\s+2\s+0\s+0/);
  assert.match(r.out, /skills\s+4\s+0\s+0/);
  assert.match(r.out, /agents\s+5\s+0\s+0/);
  assert.match(r.out, /web search\s+1\s+-\s+0/);
  assert.match(r.out, /skill links\s+10\s+-\s+0/);
  assert.match(r.out, /schedules\s+1\s+-\s+0/);
  assert.match(r.out, /create agent Prospector \(specialist, Sales\)/);
  assert.match(r.out, /Nothing was changed\. Run again with --apply/);
});

test('apply builds the org, and a second run plans nothing', async () => {
  const api = fake.createFakeApi();
  const conductor = api.agentBySlug('conductor');
  const before = JSON.stringify(conductor);
  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  const { org } = readOrgFile(EXAMPLE);
  // Departments, with a colour each; Support keeps the one the file gives.
  assert.deepEqual(api.departments.map((d) => [d.slug, d.tagline, d.colour_token]), [['sales', 'Finding and closing local businesses.', 'chart-1'], ['support', 'Tickets answered in time.', 'chart-4']]);
  // Skills: drafts with the starter playbook, in the family's Domain/Group.
  const cs = api.skills.get('call-script');
  assert.equal(cs.status, 'draft');
  assert.deepEqual([cs.domain, cs.group, cs.description], ['Example Co', 'Sales', 'The opening, the hook, and the ask for a meeting.']);
  assert.match(cs.body, /^---\nname: call-script\n/);
  assert.match(cs.body, /# Call script/);
  assert.match(cs.body, /Where its content comes from: In the Portal/);
  assert.match(cs.body, /This playbook is still to be written/);
  assert.match(api.skills.get('first-reply').body, /description: "Answer within the hour with \\"one\\" question\."/);
  // Agents: every field from the file; reports-to is the department's lead.
  const by = (slug) => api.agentBySlug(slug);
  const sales = api.departments.find((d) => d.slug === 'sales');
  assert.equal(api.agents.length, 6);
  for (const a of org.agents) {
    const row = by(a.slug);
    assert.deepEqual([row.name, row.role, row.tier, row.model_role, row.charter, row.instructions], [a.name, a.role, a.tier, a.modelRole, a.charter, a.instructions], a.slug);
  }
  assert.equal(by('prospector').department_id, sales.id);
  assert.equal(by('prospector').reports_to, by('sales-lead').id);
  assert.equal(by('lead-qualifier').reports_to, by('sales-lead').id);
  assert.equal(by('site-fixer').reports_to, by('support-lead').id);
  assert.equal(by('sales-lead').reports_to, null);
  assert.equal(by('support-lead').model_role, 'deep');
  assert.equal(by('lead-qualifier').model_role, 'cheap');
  // Web search for the marked agent only, on top of the API's default tools.
  const grants = (slug) => api.grantsOf.get(by(slug).id).map((g) => g.tool_name).sort();
  assert.deepEqual(grants('prospector'), ['agents_list', 'agents_web_search', 'brain_search', 'skills_load']);
  for (const s of ['sales-lead', 'lead-qualifier', 'support-lead', 'site-fixer']) assert.ok(!grants(s).includes(WEB_SEARCH), s);
  // Skill links: each agent's own skills plus the ones every agent carries.
  const links = (slug) => api.links.filter((l) => l.agent_id === by(slug).id).map((l) => [...api.skills.values()].find((s) => s.id === l.skill_id).slug).sort();
  assert.deepEqual(links('lead-qualifier'), ['first-reply', 'house-writing', 'ideal-client']);
  assert.deepEqual(links('support-lead'), ['house-writing']);
  // The one explicit schedule; none from the "when" text.
  assert.deepEqual(api.schedules.map((s) => [s.agent_id, s.cron, s.timezone, s.prompt, s.enabled]), [[by('prospector').id, '0 8 * * 1-5', 'America/Chicago', "Build today's call sheet.", true]]);
  // The Conductor: never touched.
  assert.equal(JSON.stringify(conductor), before);
  assert.ok(!api.requests.some((x) => x.method !== 'GET' && x.path.includes(conductor.id)));
  // Every write carried the CSRF token and the workspace; every create an Idempotency-Key.
  for (const w of writesOf(api)) {
    assert.ok(w.headers['x-csrf-token'], `${w.method} ${w.path}`);
    assert.equal(w.headers['x-workspace-id'], api.workspaceId(), `${w.method} ${w.path}`);
    if (w.method === 'POST') assert.ok(w.headers['idempotency-key'], `${w.method} ${w.path}`);
  }
  const keys = writesOf(api).filter((w) => w.method === 'POST').map((w) => w.headers['idempotency-key']);
  assert.equal(new Set(keys).size, keys.length, 'one key per create');

  const writes = api.writes;
  const again = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /Nothing to change: FounderOS already matches the file/);
  assert.match(again.out, /departments\s+0\s+0\s+2/);
  assert.match(again.out, /skills\s+0\s+0\s+4/);
  assert.match(again.out, /agents\s+0\s+0\s+5/);
  assert.match(again.out, /skill links\s+0\s+-\s+10/);
  assert.match(again.out, /schedules\s+0\s+-\s+1/);
  assert.equal(api.writes, writes, 'the second run wrote nothing');
});

test('a partly filled install: what differs is updated, what is right is left, nothing is made twice', async () => {
  const api = fake.createFakeApi();
  const sales = api.addDepartment({ name: 'Sales', tagline: 'Old tagline', colour_token: 'chart-3' });
  const marketing = api.addDepartment({ name: 'Marketing', tagline: 'Not in the file' });
  const custom = '---\nname: call-script\ndescription: "Old"\n---\n\nThe real playbook, written in FounderOS.\n';
  api.addSkill({ slug: 'call-script', description: 'Old', domain: 'Example Co', group: 'Sales', body: custom, status: 'live' });
  api.addSkill({ slug: 'ideal-client', description: 'Who is worth a call, and who to skip.', domain: 'Example Co', group: 'Sales' });
  api.addSkill({ slug: 'first-reply', description: 'Answer within the hour with "one" question.', domain: 'Example Co', group: 'Sales', status: 'archived' });
  const lead = api.addAgent({ slug: 'sales-lead', name: 'Sales Lead', role: 'Old role', tier: 'lead' });
  const helper = api.addAgent({ slug: 'manual-helper', name: 'Manual Helper', role: 'Made by hand' });
  api.addAgent({ slug: 'prospector', name: 'Prospector', state: 'archived', department_id: sales.id });
  const plan = await run([EXAMPLE, '--url', URL_], api);
  assert.equal(plan.code, 0, plan.err);
  assert.equal(api.writes, 0);
  assert.match(plan.out, /update department Sales: tagline "Old tagline" to "Finding and closing local businesses\."/);
  assert.doesNotMatch(plan.out, /colour chart-3/, 'a colour the file does not give is left alone');
  assert.match(plan.out, /update skill call-script: description "Old" to "The opening, the hook, and the ask for a meeting\."/);
  assert.match(plan.out, /write the starter playbook of skill ideal-client: its SKILL\.md is still the empty draft/);
  assert.match(plan.out, /Skill first-reply is archived in FounderOS: left alone, and not linked to agents/);
  assert.match(plan.out, /update agent Sales Lead: role "Old role" to "Lead of Sales"; department; charter; instructions/);
  assert.match(plan.out, /Agent Prospector is archived in FounderOS: left alone/);
  assert.match(plan.out, /create department Support/);

  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(api.skills.get('call-script').body.includes('The real playbook, written in FounderOS.'), true, 'a written playbook is never overwritten');
  assert.equal(api.skills.get('call-script').description, 'The opening, the hook, and the ask for a meeting.');
  assert.match(api.skills.get('ideal-client').body, /This playbook is still to be written/);
  assert.equal(api.skills.get('first-reply').status, 'archived');
  assert.equal(api.departments.find((d) => d.id === marketing.id).tagline, 'Not in the file');
  assert.equal(api.departments.find((d) => d.id === sales.id).colour_token, 'chart-3');
  assert.equal(api.agents.filter((a) => a.slug === 'sales-lead').length, 1);
  assert.equal(api.agentBySlug('sales-lead').id, lead.id);
  assert.equal(api.agentBySlug('sales-lead').role, 'Lead of Sales');
  assert.equal(api.agentBySlug('sales-lead').department_id, sales.id);
  assert.equal(JSON.stringify(api.agentBySlug('manual-helper')), JSON.stringify(helper));
  const prospector = api.agentBySlug('prospector');
  assert.ok(!api.requests.some((x) => x.method !== 'GET' && x.path.includes(prospector.id)), 'the archived agent is not touched');
  assert.equal(api.schedules.length, 0, "the archived agent's schedule is not made");
  const firstReply = api.skills.get('first-reply');
  assert.ok(!api.links.some((l) => l.skill_id === firstReply.id), 'an archived skill is not linked');
  assert.equal(api.departments.length, 3);

  const again = await run([EXAMPLE, '--url', URL_], api);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /Nothing to change: FounderOS already matches the file/);
});

test("an agent with a built-in's slug leaves the built-in alone and says so", async () => {
  const api = fake.createFakeApi();
  const lab = api.addAgent({ slug: 'content-lab', name: 'Content Lab', role: 'Content intelligence', tier: 'lead', builtin_key: 'contentlab' });
  const before = JSON.stringify(lab);
  const d = example();
  d.departments[1].agents[1].name = 'Content Lab';
  const r = await run([writeDoc(d), '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Agent Content Lab has the slug of FounderOS's built-in Content Lab \(content-lab\), so the built-in is left alone and this agent is not made/);
  assert.equal(JSON.stringify(api.agentBySlug('content-lab')), before);
  assert.ok(!api.requests.some((x) => x.method !== 'GET' && x.path.includes(lab.id)));
  assert.ok(!api.links.some((l) => l.agent_id === lab.id), 'no skill is linked to the built-in');
  assert.equal(api.agents.length, 1 + 1 + 4);
  // A lead that collides: whoever reports to it is still made, with reports-to left alone.
  const api2 = fake.createFakeApi();
  api2.addAgent({ slug: 'studio', name: 'Studio', role: 'Video studio', tier: 'lead', builtin_key: 'studio' });
  const d2 = example();
  d2.departments[1].agents[0].name = 'Studio';
  const r2 = await run([writeDoc(d2), '--url', URL_, '--apply'], api2);
  assert.equal(r2.code, 0, r2.err);
  assert.match(r2.out, /Agent Site Fixer reports to studio in the file, which is not made \(see above\), so its reports-to is left as it is/);
  assert.equal(api2.agentBySlug('site-fixer').reports_to, null);
  assert.match((await run([writeDoc(d2), '--url', URL_], api2)).out, /Nothing to change/);
});

test('a request that fails in the middle: what was done is said, and a re-run finishes the job', async () => {
  const api = fake.createFakeApi();
  let agentCreates = 0;
  api.fail({ match: (x) => x.method === 'POST' && x.path === '/api/v1/fos/agents' && ++agentCreates === 3, status: 500 });
  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 1);
  assert.match(r.err, /Stopped: create agent .+ failed: POST \/api\/v1\/fos\/agents answered 500 internal: Something went wrong on our side\./);
  // 2 departments, 4 skills and their 4 starter playbooks, 2 agents.
  assert.match(r.err, /Done before it: 12 steps\. Not tried: 9 \(create agent Support Lead/);
  assert.match(r.err, /run the same command again/);
  assert.equal(api.agents.length, 1 + 2, 'two agents were made before the failure');
  const second = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /agents\s+3\s+0\s+2/, 'only the three that were missing are made');
  assert.equal(api.agents.length, 1 + 5);
  assert.equal(new Set(api.agents.map((a) => a.slug)).size, api.agents.length, 'no agent twice');
  const third = await run([EXAMPLE, '--url', URL_], api);
  assert.match(third.out, /Nothing to change/);
});

test('a skill create whose answer is lost is sent again with its key and not made twice', async () => {
  const api = fake.createFakeApi();
  api.fail({ match: (x) => x.method === 'POST' && x.path === '/api/v1/fos/skills' && x.body?.name === 'ideal-client', network: 'after' });
  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  const posts = api.requests.filter((x) => x.method === 'POST' && x.path === '/api/v1/fos/skills' && x.body?.name === 'ideal-client');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].headers['idempotency-key'], posts[1].headers['idempotency-key']);
  assert.equal(api.skills.size, 4);
  assert.match(api.skills.get('ideal-client').body, /still to be written/);
});

test('a starter playbook left unwritten by a stopped run is written by the next one', async () => {
  const api = fake.createFakeApi();
  api.fail({ match: (x) => x.method === 'PUT' && x.path === '/api/v1/fos/skills/call-script/body', status: 500 });
  assert.equal((await run([EXAMPLE, '--url', URL_, '--apply'], api)).code, 1);
  assert.equal(api.skills.get('call-script').body, draftSkill('call-script', 'The opening, the hook, and the ask for a meeting.'));
  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /write the starter playbook of skill call-script: its SKILL\.md is still the empty draft/);
  assert.match(api.skills.get('call-script').body, /still to be written/);
});

test('a FounderOS without the web search tool: the plan says so and nothing is applied', async () => {
  const api = fake.createFakeApi({ webSearchTool: false });
  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 1);
  assert.match(r.out, /has no agents_web_search tool/);
  assert.equal(api.writes, 0);
});

test('a workspace that would pass 24 departments is refused before anything is made', async () => {
  const api = fake.createFakeApi();
  for (let i = 0; i < 23; i++) api.addDepartment({ name: `Dept ${i}` });
  const r = await run([EXAMPLE, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 1);
  assert.match(r.out, /has 23 departments and the file adds 2; a workspace holds at most 24/);
  assert.equal(api.writes, 0);
});

test('values exactly at the limits are taken by the server too', async () => {
  const d = example();
  const pro = d.departments[0].agents[1];
  pro.name = `P${long(79)}`;
  pro.role = long(120);
  pro.job = long(2000);
  d.skills[0].description = long(1024);
  d.families[1].group = long(60);
  d.departments[0].tagline = long(200);
  const api = fake.createFakeApi();
  const r = await run([writeDoc(d), '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(api.agents.find((a) => a.name === pro.name).charter.length, 2000);
  assert.equal(api.skills.get('house-writing').description.length, 1024);
  assert.equal((await run([writeDoc(d), '--url', URL_], api)).out.includes('Nothing to change'), true);
});

test('the whole Versa Launch map applies, and a second run plans nothing', async () => {
  const api = fake.createFakeApi();
  const r = await run([VERSA, '--url', URL_, '--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(api.departments.length, 14);
  assert.equal(api.skills.size, 143);
  assert.equal(api.agents.length, 85);
  assert.equal(api.links.length, 427);
  assert.equal(api.schedules.length, 0);
  const withSearch = api.agents.filter((a) => api.grantsOf.get(a.id).some((g) => g.tool_name === WEB_SEARCH)).map((a) => a.slug).sort();
  assert.deepEqual(withSearch, ['deal-desk', 'market-scout', 'prospector']);
  for (const s of api.skills.values()) assert.match(s.body, /This playbook is still to be written/, s.slug);
  const again = await run([VERSA, '--url', URL_], api);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /Nothing to change: FounderOS already matches the file/);
  assert.match(again.out, /agents\s+0\s+0\s+84/);
});

test('readLive only reads, and planImport is the same plan main prints', async () => {
  const api = fake.createFakeApi();
  const c = new FosClient({ baseUrl: URL_, fetch: fake.fetchFor(api, { remoteAddress: '127.0.0.1' }) });
  await c.signIn({ env: {} });
  await c.useWorkspace();
  const { org } = readOrgFile(EXAMPLE);
  const plan = planImport(org, await readLive(c, org));
  assert.ok(api.requests.filter((x) => x.path.startsWith('/api/v1/fos/')).every((x) => x.method === 'GET'));
  assert.deepEqual(plan.counts.agents, { create: 5, update: 0 });
  assert.deepEqual(plan.steps.map((s) => s.kind).filter((k, i, a) => a.indexOf(k) === i), ['department.create', 'skill.create', 'skill.body', 'agent.create', 'agent.tools', 'link', 'schedule.create']);
  const creates = plan.steps.filter((s) => s.kind === 'agent.create').map((s) => s.key);
  assert.ok(creates.indexOf('sales-lead') < creates.indexOf('prospector'), 'a lead is made before who reports to it');
  assert.equal(starterSkill(org.skills[0], org.families.get('house')).startsWith('---\nname: house-writing\n'), true);
});

test('the command: --validate needs no server; plain http elsewhere is refused; bad files exit 2', async () => {
  let called = 0;
  const spy = async () => {
    called++;
    throw new Error('no');
  };
  const v = await run([VERSA, '--validate'], fake.createFakeApi(), { fetch: spy });
  assert.equal(v.code, 0);
  assert.match(v.out, /is valid: 14 departments, 84 agents, 143 skills, 427 skill links, 3 with web search, 0 schedules/);
  const http = await run([EXAMPLE, '--url', 'http://192.168.1.20:8801'], fake.createFakeApi(), { fetch: spy });
  assert.equal(http.code, 2);
  assert.match(http.err, /Plain http is allowed only to this machine/);
  const bad = example();
  bad.skills[0].family = 'nope';
  const b = await run([writeDoc(bad), '--apply'], fake.createFakeApi(), { fetch: spy });
  assert.equal(b.code, 2);
  assert.match(b.err, /has 1 problem/);
  assert.equal(called, 0);
  assert.equal((await run([EXAMPLE, '--apply', '--validate'], fake.createFakeApi(), { fetch: spy })).code, 2);
});

test('end to end over HTTP on loopback: real fetch, cookies and headers', async (t) => {
  const api = fake.createFakeApi();
  const srv = await fake.startServer(api);
  t.after(srv.close);
  const r = await run([EXAMPLE, '--url', srv.url, '--apply', '--pace-ms', '0'], api, { fetch: globalThis.fetch });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Signed in to http:\/\/127\.0\.0\.1:\d+ \(this machine, no password\); workspace Versa Launch/);
  assert.equal(api.agents.length, 6);
  assert.equal(api.links.length, 10);
  const again = await run([EXAMPLE, '--url', srv.url], api, { fetch: globalThis.fetch });
  assert.match(again.out, /Nothing to change/);
});
