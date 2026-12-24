// node --test scripts/fos/lib/fos-client.test.mjs: the shared client of the
// import tools, against the fake API (scripts/fos/testdata/import-tools),
// both served on loopback and called directly as if from another machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, FosClient, NetworkError, UsageError, checkBaseUrl, isLoopbackHost, readErrorBody, retryAfterMs } from './fos-client.mjs';
import { createFakeApi, fetchFor, startServer } from '../testdata/import-tools/fake-api.mjs';

const noSleep = () => {
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
  };
  sleep.waits = waits;
  return sleep;
};

test('plain http is refused for anything but this machine, before any request', () => {
  let called = 0;
  const spy = async () => {
    called++;
    throw new Error('must not be called');
  };
  for (const url of ['http://10.0.0.5:8801', 'http://example.com', 'http://127.0.0.1.example.com', 'http://localhost.example.com', 'http://128.0.0.1', 'http://[::2]:8801']) {
    assert.throws(() => new FosClient({ baseUrl: url, fetch: spy }), (e) => e instanceof UsageError && /only to this machine/.test(e.message), url);
  }
  assert.throws(() => new FosClient({ baseUrl: 'ftp://127.0.0.1', fetch: spy }), UsageError);
  assert.throws(() => new FosClient({ baseUrl: 'https://u:p@fos.example.com', fetch: spy }), /no user name or password/);
  assert.throws(() => new FosClient({ baseUrl: 'https://fos.example.com/api', fetch: spy }), /no path/);
  assert.equal(called, 0);
  for (const url of ['http://127.0.0.1:8801', 'http://localhost:8801', 'http://[::1]:8801', 'http://127.1.2.3', 'https://fos.example.com']) {
    assert.doesNotThrow(() => new FosClient({ baseUrl: url, fetch: spy }), url);
  }
  assert.equal(checkBaseUrl('https://fos.example.com/'), 'https://fos.example.com');
  assert.ok(isLoopbackHost('[::1]') && isLoopbackHost('127.0.0.1') && !isLoopbackHost('127.0.0.256'));
});

test('local sign-in: on this machine, with no password, through POST /api/v1/auth/local', async (t) => {
  const api = createFakeApi();
  const srv = await startServer(api);
  t.after(srv.close);
  const c = new FosClient({ baseUrl: srv.url });
  const who = await c.signIn({ env: {} });
  assert.equal(who.method, 'local');
  assert.equal(who.user.email, 'owner@localhost');
  assert.ok(c.hasSession());
  const ws = await c.useWorkspace();
  assert.equal(ws.slug, 'versa-launch');
  const paths = api.requests.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(paths, ['GET /api/v1/auth/csrf', 'GET /api/v1/auth/config', 'POST /api/v1/auth/local', 'GET /api/v1/auth/csrf', 'GET /api/v1/workspaces']);
  // The real fetch sends no Origin and no proxy header, which the server's local check needs.
  const local = api.requests.find((r) => r.path === '/api/v1/auth/local');
  assert.equal(local.headers.origin, undefined);
  assert.equal(local.headers['x-csrf-token'], c.csrf);
});

test('an install that asks for sign-in (FOS_SIGN_IN=1) needs FOS_EMAIL and FOS_PASSWORD', async (t) => {
  const api = createFakeApi({ signInRequired: true, users: [{ email: 'ryan@example.com', password: 'a long password' }] });
  const srv = await startServer(api);
  t.after(srv.close);
  await assert.rejects(new FosClient({ baseUrl: srv.url }).signIn({ env: {} }), (e) => e instanceof UsageError && /FOS_EMAIL and FOS_PASSWORD/.test(e.message));
  assert.ok(!api.requests.some((r) => r.path === '/api/v1/auth/local'), 'auto does not try the local route when the install says sign in');
  await assert.rejects(new FosClient({ baseUrl: srv.url }).signIn({ method: 'local', env: {} }), (e) => e instanceof UsageError && /asks for sign-in/.test(e.message));
  const c = new FosClient({ baseUrl: srv.url });
  assert.equal((await c.signIn({ env: { FOS_EMAIL: 'ryan@example.com', FOS_PASSWORD: 'a long password' } })).method, 'password');
});

test('password sign-in to another address over https; the password is never in a message', async () => {
  const api = createFakeApi({ users: [{ email: 'ryan@example.com', password: 'Sekret-Pass-1234' }] });
  const f = fetchFor(api, { remoteAddress: '198.51.100.7' });
  const env = { FOS_EMAIL: 'ryan@example.com', FOS_PASSWORD: 'Sekret-Pass-1234' };
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: f });
  assert.equal((await c.signIn({ env })).method, 'password');
  await c.useWorkspace('Versa Launch');
  const signIn = api.requests.find((r) => r.path === '/api/v1/auth/sign-in/email');
  assert.deepEqual(signIn.body, { email: 'ryan@example.com', password: 'Sekret-Pass-1234' });
  assert.equal(signIn.headers['x-csrf-token'], c.csrf);
  // From another machine the local route is never used, even when asked for.
  await assert.rejects(new FosClient({ baseUrl: 'https://fos.example.com', fetch: f }).signIn({ method: 'local', env: {} }), /only against this machine/);
  // A wrong password: a plain message, without the password.
  const bad = new FosClient({ baseUrl: 'https://fos.example.com', fetch: f });
  const e = await bad.signIn({ env: { FOS_EMAIL: 'ryan@example.com', FOS_PASSWORD: 'Wrong-Pass-9876' } }).catch((x) => x);
  assert.ok(e instanceof UsageError && /email or password is wrong/.test(e.message));
  assert.ok(!e.message.includes('Wrong-Pass-9876') && !String(e.stack).includes('Wrong-Pass-9876'));
});

test('two-step sign-in: FOS_MFA_CODE completes the challenge; without it, a clear message', async () => {
  const api = createFakeApi({ users: [{ email: 'ryan@example.com', password: 'pw-123456789', mfa: '424242' }] });
  const f = fetchFor(api);
  const env = { FOS_EMAIL: 'ryan@example.com', FOS_PASSWORD: 'pw-123456789' };
  await assert.rejects(new FosClient({ baseUrl: 'https://fos.example.com', fetch: f }).signIn({ env }), /FOS_MFA_CODE/);
  await assert.rejects(new FosClient({ baseUrl: 'https://fos.example.com', fetch: f }).signIn({ env: { ...env, FOS_MFA_CODE: '000000' } }), /two-step code was refused/);
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: f });
  await c.signIn({ env: { ...env, FOS_MFA_CODE: '424242' } });
  assert.ok(c.hasSession());
  const verify = api.requests.filter((r) => r.path === '/api/v1/fos/auth/mfa/verify').at(-1);
  assert.equal(verify.body.code, '424242');
  assert.equal(verify.headers['x-workspace-id'], undefined, 'the account route carries no workspace');
});

test('every write carries the CSRF token and every FounderOS call the workspace', async (t) => {
  const api = createFakeApi();
  const srv = await startServer(api);
  t.after(srv.close);
  const c = new FosClient({ baseUrl: srv.url });
  await c.signIn({ env: {} });
  await c.useWorkspace();
  await c.post('/api/v1/fos/settings/departments', { name: 'Sales', colour_token: 'chart-1' }, { idempotencyKey: 'k-1' });
  await c.get('/api/v1/fos/settings/departments');
  const fos = api.requests.filter((r) => r.path.startsWith('/api/v1/fos/'));
  assert.ok(fos.length >= 2);
  for (const r of fos) assert.equal(r.headers['x-workspace-id'], api.workspaceId(), `${r.method} ${r.path}`);
  for (const r of api.requests.filter((x) => x.method !== 'GET')) assert.ok(r.headers['x-csrf-token'] && r.headers['x-csrf-token'] === c.csrf, `${r.method} ${r.path}`);
  assert.equal(fos.find((r) => r.method === 'POST').headers['idempotency-key'], 'k-1');
  // Without a token the server refuses with upstream's shape, and the client says so.
  c.csrf = 'not-the-cookie';
  const e = await c.post('/api/v1/fos/settings/departments', { name: 'X', colour_token: 'chart-1' }).catch((x) => x);
  assert.ok(e instanceof ApiError && e.status === 403 && e.code === 'csrf_token_invalid');
});

test("the API's error bodies become plain messages", () => {
  assert.deepEqual(readErrorBody(409, { error: { code: 'slug_taken', message: 'An agent called x already exists.', ref: 'fos_1' } }, ''), { code: 'slug_taken', message: 'An agent called x already exists.', ref: 'fos_1', detail: undefined, setup: '' });
  assert.deepEqual(readErrorBody(403, { error: 'CSRF token missing', code: 'csrf_token_missing' }, ''), { code: 'csrf_token_missing', message: 'CSRF token missing', ref: '', detail: undefined, setup: '' });
  assert.equal(readErrorBody(502, null, '<html>Bad gateway</html>').message, '<html>Bad gateway</html>');
  // middleware/rate_limiter.go's 429 body.
  assert.deepEqual(readErrorBody(429, { error: 'rate_limit_exceeded', message: 'Too many requests. Please slow down.', retry_after: 1 }, ''), { code: 'rate_limit_exceeded', message: 'Too many requests. Please slow down.', ref: '', detail: undefined, setup: '' });
  const e = new ApiError({ method: 'POST', path: '/api/v1/fos/agents', status: 503, code: 'not_configured', message: 'The brain is not set up.', setup: '/connections', ref: 'fos_2' });
  assert.equal(e.message, 'POST /api/v1/fos/agents answered 503 not_configured: The brain is not set up. (set up: /connections) (ref fos_2)');
});

test('a 429 waits for Retry-After and sends the same request again, with the same Idempotency-Key', async () => {
  const api = createFakeApi();
  const sleep = noSleep();
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api), sleep });
  api.users.push({ id: 'user-1', email: 'a@b.c', password: 'pw-123456789', name: 'A' });
  await c.signIn({ env: { FOS_EMAIL: 'a@b.c', FOS_PASSWORD: 'pw-123456789' } });
  await c.useWorkspace();
  api.fail({ match: (r) => r.path === '/api/v1/fos/settings/departments' && r.method === 'POST', times: 2, status: 429, headers: { 'Retry-After': '2' }, body: { error: { code: 'rate_limited', message: 'Slow down.' } } });
  const r = await c.post('/api/v1/fos/settings/departments', { name: 'Sales', colour_token: 'chart-1' }, { idempotencyKey: 'same-key' });
  assert.equal(r.status, 201);
  assert.deepEqual(sleep.waits, [2000, 2000]);
  const posts = api.requests.filter((x) => x.method === 'POST' && x.path === '/api/v1/fos/settings/departments');
  assert.equal(posts.length, 3);
  assert.ok(posts.every((p) => p.headers['idempotency-key'] === 'same-key'));
  assert.equal(api.departments.length, 1);
  // A wait longer than the client will sit through is an error that says how long.
  api.fail({ match: (x) => x.method === 'GET' && x.path === '/api/v1/fos/settings/departments', status: 429, headers: { 'Retry-After': '900' } });
  const e = await c.get('/api/v1/fos/settings/departments').catch((x) => x);
  assert.ok(e instanceof ApiError && e.status === 429 && /wait 900 s/.test(e.message));
  assert.equal(retryAfterMs('Wed, 21 Oct 2015 07:28:00 GMT', 1000, Date.parse('Wed, 21 Oct 2015 07:27:58 GMT')), 2000);
});

test('no answer: a GET or a keyed create is sent again; a create without a key is not', async () => {
  const api = createFakeApi();
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api), sleep: noSleep() });
  api.users.push({ id: 'user-1', email: 'a@b.c', password: 'pw-123456789', name: 'A' });
  await c.signIn({ env: { FOS_EMAIL: 'a@b.c', FOS_PASSWORD: 'pw-123456789' } });
  await c.useWorkspace();
  // The server made it, then the answer was lost: the retry is replayed, not made twice.
  api.fail({ match: (r) => r.method === 'POST' && r.path === '/api/v1/fos/settings/departments', network: 'after' });
  const r = await c.post('/api/v1/fos/settings/departments', { name: 'Sales', colour_token: 'chart-1' }, { idempotencyKey: 'k-lost' });
  assert.equal(r.replayed, true);
  assert.equal(api.departments.length, 1);
  api.fail({ match: (x) => x.method === 'POST' && x.path === '/api/v1/fos/settings/departments', network: 'before' });
  await assert.rejects(c.post('/api/v1/fos/settings/departments', { name: 'Support', colour_token: 'chart-1' }), NetworkError);
  assert.equal(api.departments.length, 1);
});

test('minIntervalMs spaces requests out, under the server limit of 20 a second', async () => {
  const api = createFakeApi();
  api.users.push({ id: 'user-1', email: 'a@b.c', password: 'pw-123456789', name: 'A' });
  const sleep = noSleep();
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api), sleep, minIntervalMs: 60 });
  await c.signIn({ env: { FOS_EMAIL: 'a@b.c', FOS_PASSWORD: 'pw-123456789' } });
  // Requests here take well under 60 ms, so every one after the first waits.
  assert.equal(sleep.waits.length, c.stats.requests - 1);
  assert.ok(sleep.waits.every((ms) => ms > 0 && ms <= 60), sleep.waits.join(','));
  const free = noSleep();
  const d = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api), sleep: free });
  await d.signIn({ env: { FOS_EMAIL: 'a@b.c', FOS_PASSWORD: 'pw-123456789' } });
  assert.deepEqual(free.waits, [], 'no pacing unless asked for');
});

test('paging follows next_cursor to the end', async () => {
  const api = createFakeApi({ pageSize: 2, conductor: false });
  for (let i = 0; i < 5; i++) api.addAgent({ slug: `agent-${i}`, name: `Agent ${i}` });
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api) });
  api.users.push({ id: 'user-1', email: 'a@b.c', password: 'pw-123456789', name: 'A' });
  await c.signIn({ env: { FOS_EMAIL: 'a@b.c', FOS_PASSWORD: 'pw-123456789' } });
  await c.useWorkspace();
  const all = await c.listAll('/api/v1/fos/agents');
  assert.deepEqual(all.map((a) => a.slug), ['agent-0', 'agent-1', 'agent-2', 'agent-3', 'agent-4']);
  assert.equal(api.requests.filter((r) => r.path === '/api/v1/fos/agents').length, 3);
});

test('choosing a workspace: by id, slug or name; more than one needs --workspace', async () => {
  const api = createFakeApi({ workspaces: [{ name: 'Versa Launch', slug: 'versa-launch' }, { name: 'Pinecrest', slug: 'pinecrest' }] });
  api.users.push({ id: 'user-1', email: 'a@b.c', password: 'pw-123456789', name: 'A' });
  const c = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api) });
  await c.signIn({ env: { FOS_EMAIL: 'a@b.c', FOS_PASSWORD: 'pw-123456789' } });
  await assert.rejects(c.useWorkspace(), (e) => e instanceof UsageError && /--workspace/.test(e.message) && /Pinecrest/.test(e.message));
  assert.equal((await c.useWorkspace('pinecrest')).name, 'Pinecrest');
  assert.equal((await c.useWorkspace('VERSA LAUNCH')).slug, 'versa-launch');
  assert.equal((await c.useWorkspace(api.workspaces[1].id)).slug, 'pinecrest');
  await assert.rejects(c.useWorkspace('nope'), /No workspace matches nope/);
  // A FounderOS call before a workspace is chosen never goes out without the header.
  const fresh = new FosClient({ baseUrl: 'https://fos.example.com', fetch: fetchFor(api) });
  await assert.rejects(fresh.get('/api/v1/fos/agents'), /no workspace chosen/);
});
