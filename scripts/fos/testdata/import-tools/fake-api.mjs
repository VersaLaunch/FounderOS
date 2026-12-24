// A fake FounderOS API for the import tools' tests (fos-client, org-import,
// brain-sync). It plays the routes those tools call with the shapes in
// docs/founderos/openapi and the rules read from the Go handlers: the CSRF
// double-submit check before anything else, the session cookie, the
// workspace header, Idempotency-Key replay, the paging shape, the error
// bodies and each route's limits. It keeps its own copy of the skills
// version sha and draft body, written from skills/parse.go, so the importer's
// copy is checked against a second one, not against itself. Behind the text
// ingest route it keeps the brain's entries the way the engine does (one per
// source id, replaced when the same one comes again; api.brainDocs), with its
// own copy of the source_id rule from brain/ingest.go.
//
// Use it two ways: startServer(api) serves it on a loopback port (the real
// fetch, real cookies and headers), or fetchFor(api, {remoteAddress}) is a
// fetch that calls it directly, as if from another machine.
import crypto from 'node:crypto';
import http from 'node:http';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const runes = (s) => [...String(s)].length;
const LOOP = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;

// ---- brain/ingest.go checkSourceID, rewritten here on purpose ----
// Go reads a lone surrogate in JSON as U+FFFD, which the rule refuses, and
// strings.TrimSpace trims what unicode.IsSpace calls space (not U+FEFF).
const GO_SPACE = '\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
function sourceIdOk(s) {
  const chars = [...s];
  if (chars.length > 1024 || GO_SPACE.includes(chars[0]) || GO_SPACE.includes(chars[chars.length - 1])) return false;
  for (const ch of chars) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0xfffd || (c >= 0xd800 && c <= 0xdfff)) return false;
  }
  return true;
}

// ---- skills/parse.go, rewritten here on purpose ----
function goQuote(s) {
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
export function draftSkill(slug, description) {
  return `---\nname: ${slug}\ndescription: ${goQuote(description)}\n---\n\n${description}\n\nDraft: flesh this out before first use.\n`;
}
export function versionSha(files) {
  const lines = Object.keys(files)
    .sort()
    .map((p) => `${p}\u0000${sha(files[p])}\n`)
    .join('');
  return sha(lines);
}
function kebab(s) {
  return String(s)
    .normalize('NFKD')
    .replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
}
function frontmatter(body) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(body);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith('"')) v = JSON.parse(v);
    out[kv[1]] = v;
  }
  return out;
}

const cursorOf = (slug) => Buffer.from(JSON.stringify({ s: slug })).toString('base64url');
const afterOf = (c) => (c ? JSON.parse(Buffer.from(c, 'base64url').toString()).s : '');

const TOOLS = [
  { name: 'agents_list', module: 'agents', class: 'read' },
  { name: 'brain_search', module: 'brain', class: 'read' },
  { name: 'skills_load', module: 'skills', class: 'read' },
  { name: 'agents_tasks_create', module: 'agents', class: 'write' },
  { name: 'agents_web_search', module: 'agents', class: 'read', optIn: true },
];

/**
 * @param {object} o
 * @param {boolean} [o.signInRequired] FOS_SIGN_IN=1
 * @param {Array} [o.users] [{email, password, name, mfa}]
 * @param {Array} [o.workspaces] [{name, slug}]
 * @param {number} [o.pageSize] caps every list page (to test paging)
 * @param {string} [o.brainState] live, snapshot, down or none
 */
export function createFakeApi(o = {}) {
  const api = {
    signInRequired: !!o.signInRequired,
    users: (o.users || []).map((u, i) => ({ id: `user-${i + 1}`, name: u.name || u.email, ...u })),
    workspaces: (o.workspaces || [{ name: 'Versa Launch', slug: 'versa-launch' }]).map((w) => ({ id: w.id || crypto.randomUUID(), owner_id: 'user-1', ...w })),
    pageSize: o.pageSize || 200,
    brainState: o.brainState || 'live',
    webSearchConfigured: o.webSearchConfigured ?? true,
    tools: TOOLS.filter((t) => o.webSearchTool !== false || t.name !== 'agents_web_search'),
    sessions: new Map(),
    csrfIssued: new Set(),
    departments: [],
    skills: new Map(),
    agents: [],
    links: [],
    schedules: [],
    ingests: [],
    brain: new Map(), // workspace id -> Map(engine id -> {id, title, text, node, source_id})
    mapping: [],
    nodes: [],
    idem: new Map(),
    requests: [],
    faults: [],
    writes: 0,
  };
  if (o.conductor !== false) {
    api.agents.push(newAgent(api, { slug: 'conductor', name: 'Conductor', role: 'Routes the team thread', tier: 'lead', builtin_key: 'conductor' }));
  }

  /** Fail requests that match: {match(req), times, status, body, headers, network: 'before'|'after'}. */
  api.fail = (f) => api.faults.push({ times: 1, ...f });
  api.workspaceId = () => api.workspaces[0].id;
  /** The brain's entries for a workspace (the first by default), as the engine holds them. */
  api.brainDocs = (ws = api.workspaceId()) => [...(api.brain.get(ws)?.values() ?? [])];

  api.addDepartment = (d) => {
    const row = { id: crypto.randomUUID(), name: d.name, slug: d.slug || kebab(d.name), tagline: d.tagline ?? null, colour_token: d.colour_token ?? 'chart-1', position: api.departments.length + 1, refs: 0 };
    api.departments.push(row);
    return row;
  };
  api.addSkill = (s) => {
    const slug = s.slug;
    const body = s.body ?? draftSkill(slug, s.description);
    const files = { 'SKILL.md': body, GROUP: `${s.domain}/${s.group}\n` };
    const row = { id: crypto.randomUUID(), slug, name: slug, description: s.description, domain: s.domain, group: s.group, status: s.status || 'draft', body, files, current_sha: versionSha(files) };
    api.skills.set(slug, row);
    return row;
  };
  api.addAgent = (a) => {
    const row = newAgent(api, a);
    api.agents.push(row);
    return row;
  };
  api.agentBySlug = (slug) => api.agents.find((a) => a.slug === slug);

  api.handle = (req) => handle(api, req);
  return api;
}

function newAgent(api, a) {
  const row = {
    id: crypto.randomUUID(),
    slug: a.slug,
    name: a.name,
    role: a.role ?? '',
    department_id: a.department_id ?? null,
    tier: a.tier || 'worker',
    reports_to: a.reports_to ?? null,
    charter: a.charter ?? '',
    instructions: a.instructions ?? '',
    model_role: a.model_role || 'agent',
    state: a.state || 'active',
    builtin_key: a.builtin_key ?? null,
    builtin: !!a.builtin_key,
  };
  api.grantsOf = api.grantsOf || new Map();
  api.grantsOf.set(
    row.id,
    a.grants ||
      TOOLS.filter((t) => t.class === 'read' && !t.optIn).map((t) => ({ tool_name: t.name, auto_approve: false, locked: false })),
  );
  return row;
}

function fosErr(status, code, message, extra = {}) {
  return { status, body: { error: { code, message, ref: 'fos_test0000000', ...extra } } };
}
const ok = (status, body, headers = []) => ({ status, body, headers });

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const m = /^\s*([^=]+)=(.*)$/.exec(part);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

function localAllowed(api, req) {
  if (api.signInRequired || !LOOP.test(req.remoteAddress || '')) return false;
  for (const h of ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded']) if (req.headers[h]) return false;
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase())) return false;
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
}

function grantView(api, g) {
  const t = TOOLS.find((x) => x.name === g.tool_name);
  const configured = t?.name === 'agents_web_search' ? api.webSearchConfigured : true;
  return { ...g, class: t?.class || '', module: t?.module || '', known: !!t, configured, setup_href: configured ? null : '/connections#llm' };
}

function agentView(api, a) {
  const skills = api.links.filter((l) => l.agent_id === a.id).map((l) => {
    const s = [...api.skills.values()].find((x) => x.id === l.skill_id);
    return { slug: s.slug, name: s.name, description: s.description, status: s.status, domain: s.domain, group: s.group, version: s.current_sha.slice(0, 12), pinned_sha: null };
  });
  return { ...a, tools: (api.grantsOf.get(a.id) || []).map((g) => grantView(api, g)), skills, status: a.state === 'active' ? 'idle' : a.state, max_steps: 8, model_override: null, computer_id: null, owner_user_id: null, last_run: null };
}

function skillSummary(api, s) {
  const agents = api.links.filter((l) => l.skill_id === s.id).length;
  return { slug: s.slug, name: s.name, description: s.description, domain: s.domain, group: s.group, status: s.status, version: s.current_sha.slice(0, 12), agents_count: agents, runs_30d: 0, last_run_at: null, oe_state: 'pending' };
}
function skillView(api, s) {
  return { ...skillSummary(api, s), id: s.id, current_sha: s.current_sha, body: s.body, frontmatter: frontmatter(s.body) || {}, files: [], used_by: [], builds_on: [], used_in: [], reads: [], warnings: [], oe: {}, source: 'builder' };
}

function page(api, rows, query, slugOf) {
  const limit = Math.min(Number(query.get('limit') || 50), 200, api.pageSize);
  const after = afterOf(query.get('cursor'));
  const sorted = rows.filter((r) => slugOf(r) > after).sort((a, b) => (slugOf(a) < slugOf(b) ? -1 : 1));
  const items = sorted.slice(0, limit);
  const next = sorted.length > limit ? cursorOf(slugOf(items[items.length - 1])) : null;
  return { items, next_cursor: next };
}

function setSkillVersion(s, files) {
  s.files = files;
  s.body = files['SKILL.md'];
  s.current_sha = versionSha(files);
  const fm = frontmatter(s.body) || {};
  s.description = fm.description ?? s.description;
  const [domain, group] = files.GROUP.trim().split('/');
  s.domain = domain;
  s.group = group;
}

async function handle(api, req) {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  let json;
  try {
    json = req.body ? JSON.parse(req.body) : undefined;
  } catch {
    json = Symbol.for('bad');
  }
  api.requests.push({ method, path, query: url.search, headers: { ...req.headers }, body: json });

  for (const f of api.faults) {
    if (f.times > 0 && f.match({ method, path, body: json, headers: req.headers })) {
      f.times--;
      if (f.network === 'before') return { network: true };
      if (f.network === 'after') {
        await route(api, req, url, method, path, json);
        return { network: true };
      }
      return { status: f.status, body: f.body ?? { error: { code: 'internal', message: 'Something went wrong on our side.', ref: 'fos_fault' } }, headers: Object.entries(f.headers || {}) };
    }
  }
  return route(api, req, url, method, path, json);
}

async function route(api, req, url, method, path, json) {
  const c = cookies(req);
  const unsafe = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  // Upstream's CSRF middleware runs before the routes (bootstrap.go).
  if (unsafe) {
    if (!c.csrf_token) return ok(403, { error: 'CSRF token missing', code: 'csrf_token_missing' });
    if (!req.headers['x-csrf-token']) return ok(403, { error: 'CSRF token missing in header', code: 'csrf_header_missing' });
    if (req.headers['x-csrf-token'] !== c.csrf_token) return ok(403, { error: 'CSRF token invalid', code: 'csrf_token_invalid' });
  }
  if (json === Symbol.for('bad')) return fosErr(400, 'invalid_body', 'The body must be JSON with the documented fields.');

  if (method === 'GET' && path === '/api/v1/auth/csrf') {
    const token = c.csrf_token || crypto.randomBytes(32).toString('base64url');
    api.csrfIssued.add(token);
    return ok(200, { csrf_token: token }, c.csrf_token ? [] : [['set-cookie', `csrf_token=${token}; Path=/; SameSite=Strict`]]);
  }
  if (method === 'GET' && path === '/api/v1/auth/config') return ok(200, { sign_in: !localAllowed(api, req) });
  const startSession = (user) => {
    const token = crypto.randomBytes(24).toString('base64url');
    api.sessions.set(token, user.id);
    return ['set-cookie', `better-auth.session_token=${token}; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax`];
  };
  if (method === 'POST' && path === '/api/v1/auth/local') {
    if (!localAllowed(api, req)) return ok(403, { code: 'sign_in_required', error: 'Sign in to continue.' });
    if (!api.users.length) api.users.push({ id: 'user-1', email: 'owner@localhost', name: 'Owner' });
    const u = api.users[0];
    return ok(200, { user: { id: u.id, email: u.email, name: u.name }, message: 'Signed in' }, [startSession(u)]);
  }
  if (method === 'POST' && path === '/api/v1/auth/sign-in/email') {
    const u = api.users.find((x) => x.email === json?.email && x.password && x.password === json?.password);
    if (!u) return ok(401, { error: 'Invalid email or password' });
    if (u.mfa) {
      const challenge = crypto.randomBytes(32).toString('base64url').slice(0, 43);
      api.challenges = api.challenges || new Map();
      api.challenges.set(challenge, u);
      return ok(200, { mfa_required: true, challenge, methods: ['totp', 'recovery_code'], expires_in: 300 });
    }
    return ok(200, { user: { id: u.id, email: u.email, name: u.name } }, [startSession(u)]);
  }
  if (method === 'POST' && path === '/api/v1/fos/auth/mfa/verify') {
    const u = api.challenges?.get(json?.challenge);
    if (!u) return fosErr(404, 'challenge_expired', 'Sign in again.');
    if (json?.code !== u.mfa) return fosErr(400, 'invalid_code', 'That code is not right.');
    return ok(204, null, [startSession(u)]);
  }

  const userId = api.sessions.get(c['better-auth.session_token']);
  if (path === '/api/v1/workspaces' && method === 'GET') {
    if (!userId) return ok(401, { error: 'Not authenticated' });
    return ok(200, { workspaces: api.workspaces });
  }
  if (!path.startsWith('/api/v1/fos/')) return ok(404, { error: 'not found' });
  if (!userId) return fosErr(401, 'unauthenticated', 'Sign in to continue.');
  const ws = String(req.headers['x-workspace-id'] || '');
  if (!ws) return fosErr(400, 'workspace_required', 'Pick a workspace first (X-Workspace-ID header).');
  if (!api.workspaces.some((w) => w.id === ws)) return fosErr(404, 'not_found', 'Not found.');

  // Idempotency (platform/idempotency.go): same key and body replays, another body is a 409; 5xx and 429 aren't kept.
  const key = req.headers['idempotency-key'];
  let idemSlot;
  if (key && method === 'POST') {
    const id = `${ws} ${method} ${path} ${key}`;
    const hash = sha(req.body || '');
    const prev = api.idem.get(id);
    if (prev) {
      if (prev.hash !== hash) return fosErr(409, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different request.');
      return { ...prev.res, headers: [...(prev.res.headers || []), ['idempotent-replayed', 'true']] };
    }
    idemSlot = { id, hash };
  }
  const res = fosRoute(api, url, method, path, json, req);
  if (unsafe && res.status < 300) api.writes++;
  if (idemSlot && res.status < 500 && res.status !== 429) api.idem.set(idemSlot.id, { hash: idemSlot.hash, res });
  return res;
}

function fosRoute(api, url, method, path, b, req) {
  const q = url.searchParams;
  let m;
  // ---- settings/departments ----
  if (path === '/api/v1/fos/settings/departments' && method === 'GET') return ok(200, { items: api.departments });
  if (path === '/api/v1/fos/settings/departments' && method === 'POST') {
    const name = String(b?.name ?? '').trim();
    if (!name || runes(name) > 80) return fosErr(400, 'invalid_name', 'A department name is 1 to 80 characters.');
    const tagline = b.tagline == null ? null : String(b.tagline).trim() || null;
    if (tagline && runes(tagline) > 200) return fosErr(400, 'invalid_tagline', 'A tagline can be at most 200 characters.');
    if (!['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'].includes(b.colour_token)) return fosErr(400, 'invalid_colour', 'Pick a colour (chart-1 to chart-5).');
    if (api.departments.length >= 24) return fosErr(409, 'department_limit', 'A workspace can have at most 24 departments.');
    const slug = kebab(name);
    if (api.departments.some((d) => d.slug === slug)) return fosErr(409, 'slug_taken', `A department called "${name}" already exists.`);
    return ok(201, api.addDepartment({ name, slug, tagline, colour_token: b.colour_token }));
  }
  if ((m = /^\/api\/v1\/fos\/settings\/departments\/([^/]+)$/.exec(path)) && method === 'PATCH') {
    const d = api.departments.find((x) => x.id === m[1]);
    if (!d) return fosErr(404, 'not_found', 'Not found.');
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name || runes(name) > 80) return fosErr(400, 'invalid_name', 'A department name is 1 to 80 characters.');
      d.name = name;
    }
    if ('tagline' in b) {
      const t = b.tagline == null ? null : String(b.tagline).trim() || null;
      if (t && runes(t) > 200) return fosErr(400, 'invalid_tagline', 'A tagline can be at most 200 characters.');
      d.tagline = t;
    }
    if (b.colour_token !== undefined) d.colour_token = b.colour_token;
    return ok(200, d);
  }

  // ---- skills ----
  if (path === '/api/v1/fos/skills' && method === 'GET') {
    const status = q.get('status') || '';
    const rows = [...api.skills.values()].filter((s) => (status === 'all' ? true : status ? s.status === status : s.status !== 'archived'));
    const p = page(api, rows, q, (s) => s.slug);
    return ok(200, { items: p.items.map((s) => skillSummary(api, s)), next_cursor: p.next_cursor });
  }
  if (path === '/api/v1/fos/skills' && method === 'POST') {
    const slug = kebab(b?.name ?? '');
    if (!slug) return fosErr(400, 'invalid_name', 'Give the skill a name with letters or numbers.');
    const desc = String(b.description ?? '').trim();
    if (!desc || runes(desc) > 1024) return fosErr(400, 'description_required', 'Describe what the skill does.');
    const dom = String(b.domain ?? '').trim();
    const grp = String(b.group ?? '').trim();
    if (!dom || !grp || runes(dom) > 60 || runes(grp) > 60 || dom.includes('/') || grp.includes('/')) return fosErr(400, 'placement_required', 'Choose a Domain and a Group for the skill.');
    if (api.skills.has(slug)) return fosErr(409, 'skill_exists', `a skill named "${slug}" already exists`);
    const s = api.addSkill({ slug, description: desc, domain: dom, group: grp });
    return ok(201, skillView(api, s));
  }
  if ((m = /^\/api\/v1\/fos\/skills\/([a-z0-9-]+)$/.exec(path))) {
    const s = api.skills.get(m[1]);
    if (!s) return fosErr(404, 'not_found', 'Not found.');
    if (method === 'GET') return ok(200, skillView(api, s), [['etag', `"${s.current_sha}"`]]);
    if (method === 'PATCH') {
      if (s.status === 'archived') return fosErr(409, 'archived', "This skill is archived, so it's read only.");
      const files = { ...s.files };
      if (b.description !== undefined) {
        const d = String(b.description).trim();
        if (!d || runes(d) > 1024) return fosErr(400, 'description_required', 'Describe the skill in 1 to 1,024 characters.');
        // SetDescription re-encodes the frontmatter; the fake changes only that line.
        files['SKILL.md'] = s.body.replace(/^description: .*$/m, `description: ${JSON.stringify(d)}`);
      }
      if (b.domain !== undefined || b.group !== undefined) {
        const dom = b.domain ?? s.domain;
        const grp = b.group ?? s.group;
        if (!dom || !grp || runes(dom) > 60 || runes(grp) > 60 || dom.includes('/') || grp.includes('/')) return fosErr(400, 'placement_required', 'A Domain or Group is wrong.');
        files.GROUP = `${dom}/${grp}\n`;
      }
      setSkillVersion(s, files);
      return ok(200, skillView(api, s));
    }
  }
  if ((m = /^\/api\/v1\/fos\/skills\/([a-z0-9-]+)\/body$/.exec(path)) && method === 'PUT') {
    const s = api.skills.get(m[1]);
    if (!s) return fosErr(404, 'not_found', 'Not found.');
    const ifMatch = String(req.headers['if-match'] || '').replace(/"/g, '');
    if (!ifMatch) return fosErr(400, 'if_match_required', 'Send If-Match with the version you edited.');
    if (Buffer.byteLength(String(b.body ?? '')) > 200 * 1024) return fosErr(413, 'too_large', 'SKILL.md is capped at 200 KB.');
    if (s.status === 'archived') return fosErr(409, 'archived', "This skill is archived, so it's read only.");
    if (ifMatch !== s.current_sha) return fosErr(409, 'stale_version', 'Someone saved a newer version.');
    const fm = frontmatter(String(b.body));
    if (!fm || !fm.name || !fm.description) return fosErr(400, 'invalid_frontmatter', 'Frontmatter name and description are required.');
    if (kebab(fm.name) !== s.slug) return fosErr(400, 'invalid_frontmatter', `The frontmatter name must stay ${s.slug}.`);
    if (runes(fm.description) > 1024) return fosErr(400, 'invalid_frontmatter', 'Frontmatter description is over 1024 characters.');
    const files = { ...s.files, 'SKILL.md': String(b.body) };
    if (b.files) for (const f of b.files) files[f.path] = Buffer.from(f.content_base64, 'base64').toString();
    setSkillVersion(s, files);
    return ok(200, skillView(api, s), [['etag', `"${s.current_sha}"`]]);
  }
  if ((m = /^\/api\/v1\/fos\/skills\/([a-z0-9-]+)\/agents$/.exec(path)) && method === 'POST') {
    const s = api.skills.get(m[1]);
    if (!s) return fosErr(404, 'not_found', 'Not found.');
    if (s.status === 'archived') return fosErr(409, 'archived', "This skill is archived, so it's read only.");
    const a = api.agents.find((x) => x.id === b.agent_id) || api.agents.find((x) => x.state !== 'archived' && (x.slug === b.agent_id || x.name.toLowerCase() === String(b.agent_id).toLowerCase()));
    if (!a) return fosErr(404, 'not_found', 'Not found.');
    if (api.links.some((l) => l.agent_id === a.id && l.skill_id === s.id)) return fosErr(409, 'already_linked', `${a.name} already uses ${s.slug}.`);
    api.links.push({ agent_id: a.id, skill_id: s.id });
    return ok(201, { agent_id: a.id, skill: s.slug, pinned_sha: null });
  }

  // ---- agents ----
  if (path === '/api/v1/fos/agents/tools' && method === 'GET') {
    return ok(200, {
      items: api.tools.map((t) => ({ name: t.name, module: t.module, class: t.class, description: t.name, args_schema: {}, configured: t.name === 'agents_web_search' ? api.webSearchConfigured : true, setup_href: null, default_auto_approve: false, locked: false, auto_approve_allowed: true })),
    });
  }
  if (path === '/api/v1/fos/agents/schedules' && method === 'GET') {
    const agent = q.get('agent_id');
    return ok(200, { items: api.schedules.filter((s) => !agent || s.agent_id === agent), next_cursor: null, worker: 'running' });
  }
  if (path === '/api/v1/fos/agents/schedules' && method === 'POST') {
    const a = api.agents.find((x) => x.id === b?.agent_id);
    if (!b?.agent_id) return fosErr(400, 'invalid_agent', 'A schedule needs agent_id.');
    if (!a) return fosErr(400, 'unknown_agent', "That agent doesn't exist in this workspace.");
    const prompt = String(b.prompt ?? '').trim();
    if (runes(prompt) > 4000) return fosErr(400, 'invalid_prompt', 'Keep the prompt under 4,000 characters.');
    if (!prompt) return fosErr(400, 'invalid_prompt', 'A schedule needs a prompt or a task.');
    const cron = String(b.cron ?? '').trim().split(/\s+/).join(' ');
    if (cron.split(' ').length !== 5) return fosErr(400, 'bad_cron', 'A schedule is 5 fields.');
    const row = { id: crypto.randomUUID(), agent_id: a.id, task_id: null, prompt, cron, timezone: b.timezone || 'UTC', enabled: b.enabled ?? true, cron_text: cron, mirrored: true };
    api.schedules.push(row);
    return ok(201, row);
  }
  if (path === '/api/v1/fos/agents' && method === 'GET') {
    const p = page(api, api.agents, q, (a) => a.slug);
    return ok(200, {
      items: p.items.map((a) => ({ id: a.id, slug: a.slug, name: a.name, role: a.role, department_id: a.department_id, tier: a.tier, status: a.state === 'active' ? 'idle' : a.state, builtin: a.builtin, skills_count: 0, computer_id: null, last_run_at: null, last_run_ok: null, runner: 'native' })),
      next_cursor: p.next_cursor,
    });
  }
  if (path === '/api/v1/fos/agents' && method === 'POST') {
    const err = checkAgent(api, b, true);
    if (err) return err;
    const slug = b.slug ?? kebab(b.name);
    if (api.agents.some((a) => a.slug === slug)) return fosErr(409, 'slug_taken', `An agent called ${slug} already exists.`);
    const a = api.addAgent({ ...b, slug, name: b.name.trim(), role: (b.role ?? '').trim(), charter: (b.charter ?? '').trim() });
    return ok(201, agentView(api, a));
  }
  if ((m = /^\/api\/v1\/fos\/agents\/([0-9a-f-]{36})$/.exec(path))) {
    const a = api.agents.find((x) => x.id === m[1]);
    if (!a) return fosErr(404, 'not_found', 'Not found.');
    if (method === 'GET') return ok(200, agentView(api, a));
    if (method === 'PATCH') {
      const err = checkAgent(api, b, false);
      if (err) return err;
      if (a.builtin && ((b.name !== undefined && b.name !== a.name) || (b.slug !== undefined && b.slug !== a.slug))) return fosErr(409, 'builtin_locked', 'A built-in agent keeps its name and slug.');
      for (const k of ['name', 'role', 'charter']) if (b[k] !== undefined) a[k] = String(b[k]).trim();
      for (const k of ['instructions', 'tier', 'model_role', 'department_id', 'reports_to']) if (k in b) a[k] = b[k];
      return ok(200, agentView(api, a));
    }
  }
  if ((m = /^\/api\/v1\/fos\/agents\/([0-9a-f-]{36})\/tools$/.exec(path)) && method === 'PUT') {
    const a = api.agents.find((x) => x.id === m[1]);
    if (!a) return fosErr(404, 'not_found', 'Not found.');
    if (a.state === 'archived') return fosErr(409, 'agent_archived', 'An archived agent is read only.');
    if (!Array.isArray(b?.grants)) return fosErr(400, 'grants_required', 'Send {grants: [{tool_name, auto_approve}]}.');
    const seen = new Set();
    for (const g of b.grants) {
      if (seen.has(g.tool_name)) return fosErr(400, 'duplicate_tool', `${g.tool_name} is listed twice.`);
      seen.add(g.tool_name);
      if (!api.tools.some((t) => t.name === g.tool_name)) return fosErr(400, 'unknown_tool', `There is no tool called ${g.tool_name}.`);
    }
    api.grantsOf.set(a.id, b.grants.map((g) => ({ tool_name: g.tool_name, auto_approve: !!g.auto_approve, locked: false })));
    return ok(200, { grants: api.grantsOf.get(a.id).map((g) => grantView(api, g)) });
  }

  // ---- brain ----
  if (path === '/api/v1/fos/brain/state' && method === 'GET') {
    return ok(200, { state: api.brainState, age_s: null, captured_at: null, keyword_only: false, degraded: [], warnings: [], release: null, error: api.brainState === 'down' ? 'connection refused' : null, engine: null, probe: null });
  }
  if (path === '/api/v1/fos/brain/mapping' && method === 'GET') return ok(200, { items: api.mapping, nodes: api.nodes });
  if (path === '/api/v1/fos/brain/ingest/text' && method === 'POST') {
    if (Buffer.byteLength(req.body || '') > (1 << 20) + (64 << 10)) return fosErr(413, 'too_large', 'Text is capped at 1 MB; split it into parts.');
    const title = String(b?.title ?? '').trim();
    if (!title || runes(title) > 300) return fosErr(400, 'invalid_title', 'Give it a title of 1 to 300 characters.');
    if (!String(b.text ?? '').trim()) return fosErr(400, 'text_required', 'Paste some text to add.');
    if (Buffer.byteLength(b.text) > 1 << 20) return fosErr(413, 'too_large', 'Text is capped at 1 MB; split it into parts.');
    if (b.node != null && String(b.node).trim() && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(String(b.node).trim())) return fosErr(400, 'invalid_node', "That brain node isn't valid.");
    const sid = b.source_id ?? '';
    if (typeof sid !== 'string') return fosErr(400, 'invalid_body', "The request body isn't valid JSON for this route.");
    if (sid && !sourceIdOk(sid)) return fosErr(400, 'invalid_source_id', 'source_id is 1 to 1,024 characters, with no control characters and no space at either end.');
    if (api.brainState === 'none') return fosErr(503, 'not_configured', 'The brain (OptimalEngine) is not set up.', { setup: '/connections#optimalengine' });
    const ws = String(req.headers['x-workspace-id']);
    // The engine's id for a document (Intake.context_id_for_source): with a
    // source id, SHA-256 of the engine workspace, NUL and "text:<source_id>",
    // cut to 32 hex; each FounderOS workspace has one engine workspace, so the
    // workspace id stands in for it. Without one, a new id every time.
    const signal = sid ? sha(`${ws}\u0000text:${sid}`).slice(0, 32) : crypto.randomBytes(16).toString('hex');
    const row = { id: crypto.randomUUID(), kind: 'text', title, text: b.text, node: b.node ?? null, source_id: sid || null, status: 'indexed', oe_signal_id: signal, error_code: null, error_message: null };
    if (api.oeDown) {
      Object.assign(row, { status: 'failed', oe_signal_id: null, error_code: 'oe_failed', error_message: 'OptimalEngine failed: connection refused' });
      api.ingests.push(row);
      return fosErr(502, 'oe_failed', 'OptimalEngine failed: connection refused', { detail: { ingest: row } });
    }
    api.ingests.push(row);
    // The brain itself: one entry per engine id, so the same source id again
    // replaces the entry's text, title and node.
    const docs = api.brain.get(ws) || new Map();
    api.brain.set(ws, docs);
    docs.delete(signal);
    docs.set(signal, { id: signal, title, text: b.text, node: row.node, source_id: row.source_id });
    return ok(201, { id: row.id, kind: 'text', title, source_url: null, filename: null, mime: 'text/plain', bytes: Buffer.byteLength(b.text), oe_node: row.node, oe_signal_id: row.oe_signal_id, status: 'indexed', error_code: null, error_message: null, created_by: 'user-1', created_at: new Date().toISOString(), finished_at: new Date().toISOString() });
  }
  return fosErr(404, 'not_found', 'Not found.');
}

function checkAgent(api, b, create) {
  if (!b || typeof b !== 'object') return fosErr(400, 'invalid_body', 'The body must be JSON with the documented fields.');
  if (b.state !== undefined && create) return fosErr(400, 'state_not_allowed', 'A new agent starts active; set its state afterwards.');
  const str = (k, max, required) => {
    if (b[k] === undefined) return required && create ? fosErr(400, `invalid_${k}`, `${k} is required.`) : null;
    const v = String(b[k]).trim();
    if (required && !v) return fosErr(400, `invalid_${k}`, `${k} is required.`);
    if (runes(v) > max) return fosErr(400, `invalid_${k}`, `Keep ${k} under ${max + 1} characters.`);
    return null;
  };
  const e = str('name', 80, true) || str('role', 120, false) || str('charter', 2000, false);
  if (e) return e;
  if (b.instructions !== undefined && runes(b.instructions) > 20000) return fosErr(400, 'invalid_instructions', 'Keep the instructions under 20,000 characters.');
  if (b.slug !== undefined && (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(b.slug) || b.slug.length > 60)) return fosErr(400, 'invalid_slug', 'The slug must be lowercase letters, digits and dashes (at most 60).');
  if (b.tier !== undefined && !['lead', 'specialist', 'worker'].includes(b.tier)) return fosErr(400, 'invalid_tier', 'tier must be lead, specialist or worker.');
  if (b.model_role !== undefined && !['agent', 'deep', 'cheap'].includes(b.model_role)) return fosErr(400, 'invalid_model_role', 'model_role must be agent, deep or cheap.');
  if (b.department_id && !api.departments.some((d) => d.id === b.department_id)) return fosErr(400, 'unknown_department', "That department doesn't exist in this workspace.");
  if (b.reports_to && !api.agents.some((a) => a.id === b.reports_to)) return fosErr(400, 'unknown_reports_to', "The agent it reports to doesn't exist in this workspace.");
  return null;
}

function toResponse(r) {
  const h = new Headers();
  for (const [k, v] of r.headers || []) h.append(k, v);
  const body = r.body === null || r.body === undefined ? null : JSON.stringify(r.body);
  if (body !== null) h.set('content-type', 'application/json; charset=utf-8');
  return new Response(r.status === 204 ? null : body, { status: r.status, headers: h });
}

/** A fetch that calls the fake directly, as from remoteAddress (another machine by default). */
export function fetchFor(api, { remoteAddress = '203.0.113.9' } = {}) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = String(v);
    headers.host = u.host;
    const r = await api.handle({ method: init.method || 'GET', url: String(url), headers, body: init.body ?? '', remoteAddress });
    if (r.network) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return toResponse(r);
  };
}

/** Serves the fake on a loopback port; resolves to {url, close}. */
export function startServer(api) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : v;
      const r = await api.handle({ method: req.method, url: `http://${req.headers.host}${req.url}`, headers, body: Buffer.concat(chunks).toString('utf8'), remoteAddress: req.socket.remoteAddress });
      if (r.network) {
        req.socket.destroy();
        return;
      }
      const out = r.body === null || r.body === undefined ? '' : JSON.stringify(r.body);
      const hs = {};
      for (const [k, v] of r.headers || []) (hs[k] ||= []).push(v);
      if (out) hs['content-type'] = 'application/json; charset=utf-8';
      res.writeHead(r.status, hs);
      res.end(r.status === 204 ? undefined : out);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}
