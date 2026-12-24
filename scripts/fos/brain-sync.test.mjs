// node --test scripts/fos/brain-sync.test.mjs: the Obsidian vault sync, on
// fixture vaults made in a temp folder (never a real vault), against the fake
// API (testdata/import-tools/fake-api.mjs) as if from this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FosClient } from './lib/fos-client.mjs';
import {
  SOURCE_ID_MAX,
  STATE_FORMAT,
  TEXT_MAX_BYTES,
  TITLE_MAX,
  compilePattern,
  loadConfig,
  loadState,
  main,
  normalizeRel,
  parseJsonc,
  planSync,
  runSync,
  scanVault,
  sourceIdFor,
} from './brain-sync.mjs';
import * as fake from './testdata/import-tools/fake-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fos-brain-sync-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const URL_ = 'http://127.0.0.1:8801';
let n = 0;

/** A fixture: a vault with these files, and a config outside it. */
function fixture(files, settings = {}) {
  const dir = path.join(tmp, `case-${++n}`);
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(vault, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
  const config = path.join(dir, 'brain-sync.jsonc');
  const write = (s) => fs.writeFileSync(config, `// fixture\n${JSON.stringify({ vault: 'vault', state: 'state/sync.json', include: ['**'], pace_ms: 0, ...s })}\n`);
  write(settings);
  return { dir, vault, config, state: path.join(dir, 'state', 'sync.json'), write, file: (rel) => path.join(vault, ...rel.split('/')) };
}
async function run(fx, args, api, io = {}) {
  const out = [];
  const err = [];
  const waits = [];
  const code = await main(['--config', fx.config, '--url', URL_, ...args], {
    env: {},
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    fetch: fake.fetchFor(api, { remoteAddress: '127.0.0.1' }),
    sleep: async (ms) => {
      waits.push(ms);
    },
    ...io,
  });
  return { code, out: out.join('\n'), err: err.join('\n'), waits };
}
const ingestPosts = (api) => api.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/fos/brain/ingest/text');
const sentTitles = (api) => api.ingests.filter((x) => x.status === 'indexed').map((x) => x.title).sort();
const scanOf = (fx) => scanVault(loadConfig(fx.config).config);

test('include and exclude patterns: folders, ** and *, any case, and exclude always wins', () => {
  const p = (pat, rel) => compilePattern(pat).test(rel);
  assert.ok(p('03 Projects/Alpha', '03 Projects/Alpha/plan.md'));
  assert.ok(p('03 Projects/Alpha', '03 projects/ALPHA/sub/deep.md'), 'a folder pattern covers what is inside it, any case');
  assert.ok(!p('03 Projects/Alpha', '03 Projects/Alphabet/plan.md'));
  assert.ok(p('**/Journal', 'Journal/2026-01-01.md') && p('**/Journal', 'a/b/journal/x.md'));
  assert.ok(p('Notes/*.md', 'Notes/a.md') && !p('Notes/*.md', 'Notes/sub/a.md'));
  assert.ok(p('**/*private*', 'x/my private note.md') && p('**/*private*', 'private.md'));
  assert.ok(p('Note?.md', 'Note1.md') && !p('Note?.md', 'Note12.md'));
  assert.ok(p('a.b', 'a.b') && !p('a.b', 'axb'), 'a dot is a dot');
  const fx = fixture(
    { '03 Projects/Alpha/plan.md': '# Plan', '03 Projects/Alpha/Journal/day.md': 'private day', '03 Projects/Beta/x.md': 'beta', 'Personal/me.md': 'me', 'root.md': 'root' },
    { include: ['03 Projects/Alpha', 'personal'], exclude: ['**/Journal', 'Personal'] },
  );
  const s = scanOf(fx);
  assert.deepEqual(s.notes.map((x) => x.rel), ['03 Projects/Alpha/plan.md']);
  const why = Object.fromEntries(s.skipped.map((x) => [x.rel, x.reason]));
  assert.equal(why['03 Projects/Alpha/Journal/day.md'], 'excluded by "**/Journal"');
  assert.equal(why['Personal/me.md'], 'excluded by "Personal"', 'exclude wins over include');
  assert.equal(why['03 Projects/Beta/x.md'], 'no include pattern matches it');
  assert.equal(why['root.md'], 'no include pattern matches it');
});

test('always skipped: .obsidian, .git, .claude, .trash, what is not markdown, and symlinks', async () => {
  const fx = fixture({
    '.obsidian/app.md': 'settings',
    '.git/notes.md': 'git',
    '.claude/memory.md': 'claude',
    '.trash/old.md': 'old',
    'Projects/.Trash/older.md': 'older',
    'Projects/plan.md': '# Plan',
    'Projects/logo.png': 'png',
    'Projects/board.canvas': '{}',
    'Projects/notes.txt': 'text',
    'Projects/long.markdown': '# Also markdown',
    'Target/real.md': 'the target of a link',
  });
  let linked = 'Projects/link.md';
  try {
    fs.symlinkSync(fx.file('Target/real.md'), fx.file(linked), 'file');
  } catch {
    linked = 'Projects/linked-folder';
    fs.symlinkSync(fx.file('Target'), fx.file(linked), 'junction');
  }
  const s = scanOf(fx);
  assert.deepEqual(s.notes.map((x) => x.rel), ['Projects/long.markdown', 'Projects/plan.md', 'Target/real.md']);
  const why = Object.fromEntries(s.skipped.map((x) => [x.rel, x.reason]));
  for (const f of ['.obsidian/', '.git/', '.claude/', '.trash/', 'Projects/.Trash/']) assert.match(why[f], /folder is always skipped/, f);
  for (const f of ['Projects/logo.png', 'Projects/board.canvas', 'Projects/notes.txt']) assert.equal(why[f], 'not markdown', f);
  assert.equal(why[linked], 'a symlink: never followed');
  const api = fake.createFakeApi();
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(sentTitles(api), ['Projects/long', 'Projects/plan', 'Target/real']);
  for (const x of api.ingests) assert.ok(!/settings|git|claude|old|older/.test(x.text), x.title);
});

test('a note exactly at the 1 MB limit is sent; one byte over is reported and not sent', async () => {
  const at = 'a'.repeat(TEXT_MAX_BYTES);
  const fx = fixture({ 'n/at.md': at, 'n/over.md': `${at}a`, 'n/wide-at.md': 'é'.repeat(TEXT_MAX_BYTES / 2), 'n/wide-over.md': `${'é'.repeat(TEXT_MAX_BYTES / 2)}a` });
  const s = scanOf(fx);
  assert.deepEqual(s.notes.map((x) => [x.rel, x.bytes]), [['n/at.md', TEXT_MAX_BYTES], ['n/wide-at.md', TEXT_MAX_BYTES]]);
  const why = Object.fromEntries(s.skipped.map((x) => [x.rel, x.reason]));
  assert.match(why['n/over.md'], /over the brain's 1 MB limit for text \(1\.00 MB\)/);
  assert.match(why['n/wide-over.md'], /over the brain's 1 MB limit/, 'the limit counts UTF-8 bytes, as the server does');
  const api = fake.createFakeApi();
  const dry = await run(fx, [], api);
  assert.match(dry.out, /n\/over\.md: over the brain's 1 MB limit/);
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(sentTitles(api), ['n/at', 'n/wide-at'], 'the server took both notes at the limit');
});

test('dry run is the default: it lists sizes and reasons and contacts no server', async () => {
  const fx = fixture({ 'A/one.md': 'x'.repeat(2048), 'A/two.md': 'two', 'B/skip.md': 'skip' }, { include: ['A'] });
  let called = 0;
  const r = await run(fx, [], fake.createFakeApi(), {
    fetch: async () => {
      called++;
      throw new Error('no');
    },
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(called, 0);
  assert.match(r.out, /Would send: 2 notes \(2\.0 KB\)/);
  assert.match(r.out, /new\s+2\.0 KB\s+A\/one\.md/);
  assert.match(r.out, /new\s+3 B\s+A\/two\.md/);
  assert.match(r.out, /B\/skip\.md: no include pattern matches it/);
  assert.match(r.out, /Dry run: nothing was sent, and FounderOS was not contacted/);
  assert.ok(!fs.existsSync(fx.state), 'a dry run writes no state');
});

test('front matter and wikilinks are sent as written, with the vault path as the title', async () => {
  const note = '---\ntags: [offer, pricing]\naliases: ["Price sheet"]\n---\n# Offer\nSee [[Plans and add-ons]] and ![[logo.png]].\r\nLast line\n';
  const fx = fixture({ 'Offer/Price sheet.md': note });
  const api = fake.createFakeApi();
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(api.ingests.length, 1);
  assert.equal(api.ingests[0].text, note);
  assert.equal(api.ingests[0].title, 'Offer/Price sheet');
  const post = ingestPosts(api)[0];
  assert.ok(post.headers['x-csrf-token'] && post.headers['x-workspace-id'] === api.workspaceId());
  assert.match(post.headers['idempotency-key'], /^brain-sync-[0-9a-f]{64}$/);
  assert.equal(post.body.node, undefined, 'no node unless the config files it');
});

test('changed and unchanged notes against the state file: only new and changed notes are sent', async () => {
  const fx = fixture({ 'P/a.md': 'alpha', 'P/b.md': 'beta', 'P/c.md': 'gamma' });
  const api = fake.createFakeApi();
  assert.equal((await run(fx, ['--apply'], api)).code, 0);
  assert.equal(api.ingests.length, 3);
  const state = loadState(fx.state);
  assert.deepEqual(Object.keys(state.notes).sort(), ['P/a.md', 'P/b.md', 'P/c.md']);
  assert.equal(state.workspace_id, api.workspaceId());
  assert.match(state.notes['P/a.md'].sha256, /^[0-9a-f]{64}$/);
  fs.writeFileSync(fx.file('P/b.md'), 'beta, changed');
  fs.writeFileSync(fx.file('P/d.md'), 'delta');
  const dry = await run(fx, [], api);
  assert.match(dry.out, /changed\s+13 B\s+P\/b\.md\s+\(replaces the version sent before\)/);
  assert.match(dry.out, /new\s+5 B\s+P\/d\.md/);
  assert.match(dry.out, /Unchanged since sent: 2/);
  assert.match(dry.out, /so a changed note sent again replaces its earlier version/);
  assert.doesNotMatch(dry.out, /does not replace/);
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(ingestPosts(api).length, 5, 'only b (changed) and d (new) went out');
  assert.deepEqual(api.ingests.filter((x) => x.title === 'P/b').map((x) => x.text), ['beta', 'beta, changed'], 'the ingest log has both sends');
  assert.deepEqual(api.brainDocs().filter((x) => x.title === 'P/b').map((x) => x.text), ['beta, changed'], 'the brain has one entry for b, with the new text');
  const third = await run(fx, ['--apply'], api);
  assert.match(third.out, /Nothing to send/);
  assert.equal(ingestPosts(api).length, 5);
});

test('a deleted note is reported as still in the brain; a renamed one is sent under its new path and the old path is reported too', async () => {
  const fx = fixture({ 'P/keep.md': 'keep', 'P/gone.md': 'gone', 'P/old name.md': 'same text', 'P/private.md': 'later excluded' });
  const api = fake.createFakeApi();
  assert.equal((await run(fx, ['--apply'], api)).code, 0);
  fs.rmSync(fx.file('P/gone.md'));
  fs.renameSync(fx.file('P/old name.md'), fx.file('P/new name.md'));
  fx.write({ exclude: ['**/private.md'] });
  const dry = await run(fx, [], api);
  assert.match(dry.out, /Still in the brain \(no route removes them\): 3/);
  assert.match(dry.out, /P\/gone\.md: deleted or renamed in the vault/);
  assert.match(dry.out, /P\/private\.md: in the vault, but no longer sent/);
  assert.match(dry.out, /P\/old name\.md: renamed or moved to P\/new name\.md in the vault, which is sent as a new entry/);
  assert.match(dry.out, /renamed\s+9 B\s+P\/new name\.md\s+\(was P\/old name\.md: a new path is a new entry, and the old one stays in the brain\)/);
  assert.doesNotMatch(dry.out, /removed from the brain/i);
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.equal(ingestPosts(api).length, 5, 'only the renamed note went out');
  assert.match(r.out, /sent\s+renamed\s+9 B\s+P\/new name\.md\s+\(indexed; a new entry, and P\/old name\.md stays in the brain\)/);
  assert.match(r.out, /Still in the brain: 3 notes deleted, renamed or no longer included/);
  const docs = api.brainDocs().filter((x) => x.text === 'same text').map((x) => [x.title, x.source_id]);
  assert.deepEqual(docs, [['P/old name', 'obsidian:vault/P/old name.md'], ['P/new name', 'obsidian:vault/P/new name.md']], 'the old path stays in the brain beside the new one');
  const state = loadState(fx.state);
  assert.ok(state.notes['P/gone.md'], 'the deleted note stays recorded, because it stays in the brain');
  assert.ok(state.notes['P/old name.md'], 'so does the old path of the renamed note');
  assert.equal(state.notes['P/new name.md'].source_id, 'obsidian:vault/P/new name.md');
  const later = await run(fx, [], api);
  assert.match(later.out, /P\/old name\.md: deleted or renamed in the vault/, 'later runs keep listing it');
  assert.match((await run(fx, ['--apply'], api)).out, /Nothing to send/);
});

test('a 429 waits for Retry-After, then the note goes out once', async () => {
  const fx = fixture({ 'P/a.md': 'a', 'P/b.md': 'b', 'P/c.md': 'c' }, { pace_ms: 250 });
  const api = fake.createFakeApi();
  let k = 0;
  api.fail({ match: (x) => x.path === '/api/v1/fos/brain/ingest/text' && ++k === 2, status: 429, headers: { 'Retry-After': '3' }, body: { error: { code: 'rate_limited', message: 'Too many requests.' } } });
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.waits, [250, 3000, 250], 'the pace between notes, and the wait the server asked for');
  assert.deepEqual(sentTitles(api), ['P/a', 'P/b', 'P/c']);
  assert.equal(ingestPosts(api).length, 4);
});

test('a stopped run carries on: --limit, then a run killed between the send and its record', async () => {
  const fx = fixture({ 'P/1.md': 'one', 'P/2.md': 'two', 'P/3.md': 'three', 'P/4.md': 'four', 'P/5.md': 'five' });
  const api = fake.createFakeApi();
  const first = await run(fx, ['--apply', '--limit', '2'], api);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /left for the next run 3/);
  assert.match(first.out, /--limit 2 reached/);
  assert.deepEqual(Object.keys(loadState(fx.state).notes).sort(), ['P/1.md', 'P/2.md']);
  // The next run dies after the server took note 4 and before the state recorded it.
  const { config } = loadConfig(fx.config);
  const state = loadState(fx.state);
  const plan = planSync(scanVault(config), state);
  const c = new FosClient({ baseUrl: URL_, fetch: fake.fetchFor(api, { remoteAddress: '127.0.0.1' }) });
  await c.signIn({ env: {} });
  await c.useWorkspace();
  let saves = 0;
  const died = await runSync(c, plan, state, {
    paceMs: 0,
    save: (s) => {
      if (++saves === 2) throw new Error('killed');
      fs.writeFileSync(config.state, JSON.stringify(s));
    },
  });
  assert.match(died.stopped, /killed/);
  assert.deepEqual(Object.keys(loadState(fx.state).notes).sort(), ['P/1.md', 'P/2.md', 'P/3.md'], 'note 4 reached the server but not the state');
  assert.equal(api.ingests.length, 4);
  const resumed = await run(fx, ['--apply'], api);
  assert.equal(resumed.code, 0, resumed.err);
  assert.match(resumed.out, /P\/4\.md: the server already had this exact send and answered with its first result; nothing new was added/);
  assert.deepEqual(sentTitles(api), ['P/1', 'P/2', 'P/3', 'P/4', 'P/5'], 'each note is in the brain once');
  assert.deepEqual(Object.keys(loadState(fx.state).notes).sort(), ['P/1.md', 'P/2.md', 'P/3.md', 'P/4.md', 'P/5.md']);
  assert.match((await run(fx, ['--apply'], api)).out, /Nothing to send/);
});

test('a run stopped by Ctrl-C keeps what it sent and says how to carry on', async () => {
  const fx = fixture({ 'P/1.md': 'one', 'P/2.md': 'two', 'P/3.md': 'three' });
  const api = fake.createFakeApi();
  const r = await run(fx, ['--apply'], api, { shouldStop: () => api.ingests.length >= 1 });
  assert.equal(r.code, 1);
  assert.match(r.err, /stopped: stopped on request\. What was sent is recorded in .+; run the same command again to carry on/);
  assert.deepEqual(Object.keys(loadState(fx.state).notes), ['P/1.md']);
  assert.equal((await run(fx, ['--apply'], api)).code, 0);
  assert.deepEqual(sentTitles(api), ['P/1', 'P/2', 'P/3']);
});

test('a brain that is down: three failures in a row stop the run; nothing is recorded as sent', async () => {
  const fx = fixture({ 'P/1.md': '1', 'P/2.md': '2', 'P/3.md': '3', 'P/4.md': '4' });
  const api = fake.createFakeApi();
  api.oeDown = true;
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 1);
  assert.match(r.out, /failed\s+P\/1\.md: OptimalEngine failed: connection refused\. The Brain's ingest log keeps a failed row for it; the next run sends it again/);
  assert.match(r.err, /3 notes failed in a row; the brain looks down/);
  assert.equal(ingestPosts(api).length, 3, 'the fourth was not tried');
  assert.deepEqual(loadState(fx.state).notes, {});
  api.oeDown = false;
  assert.equal((await run(fx, ['--apply'], api)).code, 0);
  assert.deepEqual(sentTitles(api), ['P/1', 'P/2', 'P/3', 'P/4']);
});

test('nothing is sent when Brain is not live', async () => {
  for (const [st, msg] of [['down', /the brain is down \(connection refused\)/], ['none', /not set up/], ['snapshot', /can't be reached right now/]]) {
    const fx = fixture({ 'P/1.md': '1' });
    const api = fake.createFakeApi({ brainState: st });
    const r = await run(fx, ['--apply'], api);
    assert.equal(r.code, 1, st);
    assert.match(r.err, msg);
    assert.equal(ingestPosts(api).length, 0, st);
  }
});

test('notes filed under a node or a department; a department with no node is not sent', async () => {
  const fx = fixture(
    { 'Sales/pitch.md': 'pitch', 'Eng/arch.md': 'arch', 'Support/faq.md': 'faq', 'Other/x.md': 'x' },
    { nodes: [{ match: 'Sales', department: 'Sales' }, { match: 'Eng', node: 'engineering' }, { match: 'Support', department: 'support' }] },
  );
  const api = fake.createFakeApi();
  const sales = api.addDepartment({ name: 'Sales' });
  const support = api.addDepartment({ name: 'Support' });
  api.mapping = [
    { department_id: sales.id, mode: 'auto', oe_node: null, resolved: 'sales-node', source: 'name' },
    { department_id: support.id, mode: 'auto', oe_node: null, resolved: null, source: 'none' },
  ];
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  const nodeOf = Object.fromEntries(api.ingests.map((x) => [x.title, x.node]));
  assert.deepEqual(nodeOf, { 'Eng/arch': 'engineering', 'Other/x': null, 'Sales/pitch': 'sales-node' });
  assert.match(r.out, /skip\s+Support\/faq\.md: department Support has no brain node yet/);
  assert.ok(!loadState(fx.state).notes['Support/faq.md'], 'a skipped note is not recorded, so a later run sends it');
});

test('what the config refuses, and the sample config is valid', () => {
  const dir = path.join(tmp, 'configs');
  fs.mkdirSync(path.join(dir, 'vault'), { recursive: true });
  const check = (obj) => {
    const f = path.join(dir, `c-${++n}.json`);
    fs.writeFileSync(f, JSON.stringify(obj));
    return loadConfig(f).problems.join('\n');
  };
  const base = { vault: 'vault', state: 'state.json', include: ['A'] };
  assert.equal(check(base), '');
  assert.match(check({ ...base, include: [] }), /include is empty, so nothing would be sent/);
  assert.match(check({ ...base, state: 'vault/.sync.json' }), /is inside the vault; keep it outside/);
  assert.match(check({ ...base, colour: 'x' }), /unknown setting "colour"/);
  assert.match(check({ ...base, nodes: [{ match: 'A', node: '-bad node' }] }), /isn't a brain node slug/);
  assert.match(check({ ...base, nodes: [{ match: 'A', node: 'n', department: 'd' }] }), /either "node" or "department", not both/);
  assert.match(check({ ...base, pace_ms: -1 }), /pace_ms: give a whole number/);
  assert.match(check({ include: ['A'] }), /vault: give the vault folder/);
  const sample = loadConfig(path.join(here, 'brain-sync.sample.jsonc'), { home: path.join(tmp, 'home') });
  assert.deepEqual(sample.problems, []);
  assert.equal(sample.config.vault, path.join(tmp, 'home', 'Desktop', 'Versa Launch Brain'));
  assert.ok(sample.config.exclude.some((x) => x.test('03 Projects/Command Center/Journal/day.md')));
  assert.ok(sample.config.exclude.some((x) => x.test('03 Projects/Versa Launch/Legal/contract.md')));
  assert.deepEqual(parseJsonc('{ "a": "x // not a comment", /* c */ "b": [1, 2,], // end\n }'), { a: 'x // not a comment', b: [1, 2] });
});

test('a state file of another workspace is refused before anything is sent', async () => {
  const fx = fixture({ 'P/1.md': '1' });
  fs.mkdirSync(path.dirname(fx.state), { recursive: true });
  fs.writeFileSync(fx.state, JSON.stringify({ format: STATE_FORMAT, server: URL_, workspace_id: 'another-workspace', notes: {} }));
  const api = fake.createFakeApi();
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 2);
  assert.match(r.err, /records what was sent to workspace another-workspace/);
  assert.equal(ingestPosts(api).length, 0);
});

test('empty notes, notes that are not UTF-8 and very long paths', () => {
  const deep = `${'Folder name/'.repeat(40)}note.md`;
  const fx = fixture({ 'P/empty.md': '  \n\t', 'P/latin1.md': Buffer.from([0x63, 0x61, 0x66, 0xe9]), [deep]: 'deep' });
  const s = scanOf(fx);
  const why = Object.fromEntries(s.skipped.map((x) => [x.rel, x.reason]));
  assert.equal(why['P/empty.md'], 'empty');
  assert.equal(why['P/latin1.md'], 'not UTF-8 text');
  const d = s.notes.find((x) => x.rel === deep);
  assert.equal([...d.title].length, TITLE_MAX);
  assert.ok(d.title.startsWith('...') && d.title.endsWith('/note'));
});

test('end to end over HTTP on loopback: real fetch, cookies and headers', async (t) => {
  const api = fake.createFakeApi();
  const srv = await fake.startServer(api);
  t.after(srv.close);
  const fx = fixture({ 'P/a.md': '---\ntitle: A\n---\n[[B]]', 'P/b.md': 'b' });
  const out = [];
  const code = await main(['--config', fx.config, '--url', srv.url, '--apply'], { env: {}, out: (s) => out.push(s), err: (s) => out.push(s) });
  assert.equal(code, 0, out.join('\n'));
  assert.deepEqual(sentTitles(api), ['P/a', 'P/b']);
  assert.equal(api.ingests.find((x) => x.title === 'P/a').text, '---\ntitle: A\n---\n[[B]]');
});

test('an edited note sent again is one entry in the brain, with the new text and the same id', async () => {
  const fx = fixture({ 'Offer/Price sheet.md': 'The retainer is 4,000 a month.' });
  const api = fake.createFakeApi();
  assert.equal((await run(fx, ['--apply'], api)).code, 0);
  const first = loadState(fx.state).notes['Offer/Price sheet.md'];
  assert.equal(first.source_id, 'obsidian:vault/Offer/Price sheet.md');
  assert.match(first.oe_signal_id, /^[0-9a-f]{32}$/);
  fs.writeFileSync(fx.file('Offer/Price sheet.md'), 'The retainer is 5,000 a month.');
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /sent\s+changed\s+30 B\s+Offer\/Price sheet\.md\s+\(indexed; replaces the version sent before\)/);
  assert.deepEqual(api.brainDocs().map((x) => [x.title, x.text]), [['Offer/Price sheet', 'The retainer is 5,000 a month.']]);
  assert.equal(loadState(fx.state).notes['Offer/Price sheet.md'].oe_signal_id, first.oe_signal_id, 'the same entry, under the same id');
  assert.deepEqual(
    ingestPosts(api).map((x) => x.body.source_id),
    ['obsidian:vault/Offer/Price sheet.md', 'obsidian:vault/Offer/Price sheet.md'],
  );
});

test('two notes with different paths and the same text are two entries', async () => {
  const fx = fixture({ 'A/template.md': 'Same words.', 'B/template.md': 'Same words.' });
  const api = fake.createFakeApi();
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  const docs = api.brainDocs();
  assert.deepEqual(docs.map((x) => x.source_id).sort(), ['obsidian:vault/A/template.md', 'obsidian:vault/B/template.md']);
  assert.equal(new Set(docs.map((x) => x.id)).size, 2);
});

test('the same path under two source prefixes is two entries, and a state file refuses a prefix it did not send with', async () => {
  const files = { 'P/plan.md': 'The plan.' };
  const work = fixture(files, { source_prefix: 'obsidian:Work' });
  const home = fixture(files, { source_prefix: 'obsidian:Home' });
  const api = fake.createFakeApi();
  assert.equal((await run(work, ['--apply'], api)).code, 0);
  assert.equal((await run(home, ['--apply'], api)).code, 0);
  assert.deepEqual(api.brainDocs().map((x) => x.source_id), ['obsidian:Work/P/plan.md', 'obsidian:Home/P/plan.md']);
  assert.equal(loadState(work.state).source_prefix, 'obsidian:Work');
  work.write({ source_prefix: 'obsidian:Other' });
  for (const args of [[], ['--apply']]) {
    const r = await run(work, args, api);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /records 1 note sent with source_prefix "obsidian:Work", and this config gives "obsidian:Other"\. Sent again under the new prefix they would be second entries/);
  }
  assert.equal(ingestPosts(api).length, 2, 'nothing was sent under the other prefix');
  fs.writeFileSync(work.state, JSON.stringify({ format: 'founderos-brain-sync/1', server: URL_, workspace_id: api.workspaceId(), notes: {} }));
  const old = await run(work, [], api);
  assert.equal(old.code, 2);
  assert.match(old.err, /sent notes without a source id, so the brain can't replace those copies\. Point "state" at a new file/);
});

test('paths are normalised for the source id, so a note has the same id on a Mac and on Windows', async () => {
  assert.equal(normalizeRel('03 Projects\\Offer\\Price sheet.md'), '03 Projects/Offer/Price sheet.md');
  assert.equal(normalizeRel('./a//b/c.md'), 'a/b/c.md');
  assert.equal(normalizeRel('/a.md'), 'a.md');
  assert.equal(normalizeRel('Cafe\u0301/Ole\u0301.md'), 'Caf\u00e9/Ol\u00e9.md', 'NFD becomes NFC');
  assert.equal(normalizeRel('Case/Kept.MD'), 'Case/Kept.MD', 'case is kept');
  assert.equal(sourceIdFor('obsidian:Brain', 'a\\b.md'), 'obsidian:Brain/a/b.md');
  // One vault on two machines with the same source_prefix: the Mac's copy of
  // the name is in NFD, the PC's in NFC.
  const settings = { source_prefix: 'obsidian:Versa Launch Brain' };
  const mac = fixture({ 'Notes/Cafe\u0301 plan.md': 'from the Mac' }, settings);
  const pc = fixture({ 'Notes/Caf\u00e9 plan.md': 'from the PC, edited' }, settings);
  const [m] = scanOf(mac).notes;
  const [p] = scanOf(pc).notes;
  assert.equal(m.sourceId, 'obsidian:Versa Launch Brain/Notes/Caf\u00e9 plan.md');
  assert.equal(p.sourceId, m.sourceId);
  assert.equal(p.title, m.title);
  const api = fake.createFakeApi();
  assert.equal((await run(mac, ['--apply'], api)).code, 0);
  assert.equal((await run(pc, ['--apply'], api)).code, 0);
  assert.deepEqual(api.brainDocs().map((x) => x.text), ['from the PC, edited'], 'one entry, whichever machine sent it last');
});

test('the source id limit: 1,024 characters is sent, one more is skipped and never sent', async () => {
  // Characters (code points), not bytes or UTF-16 units: the prefix has
  // astral and accented letters, 1,016 characters and 1,024 UTF-16 units.
  const prefix = `${'\u{1F600}'.repeat(8)}${'\u00e9'.repeat(1008)}`;
  const fx = fixture({ 'P/ab.md': 'at the limit', 'P/abc.md': 'one over' }, { source_prefix: prefix });
  const s = scanOf(fx);
  const at = s.notes.find((x) => x.rel === 'P/ab.md');
  assert.equal([...at.sourceId].length, SOURCE_ID_MAX);
  assert.ok(at.sourceId.length > SOURCE_ID_MAX, 'more UTF-16 units than the limit, which do not count');
  const why = Object.fromEntries(s.skipped.map((x) => [x.rel, x.reason]));
  assert.equal(why['P/abc.md'], "its source id would be 1,025 characters, over the brain's 1,024; shorten the path or the source_prefix");
  const api = fake.createFakeApi();
  const r = await run(fx, ['--apply'], api);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(api.brainDocs().map((x) => x.text), ['at the limit'], 'the server took the id at the limit');
  assert.deepEqual(ingestPosts(api).map((x) => x.body.text), ['at the limit'], 'the one over was never sent');
  // The server's rule (the fake's copy of it) is at the same boundary.
  const c = new FosClient({ baseUrl: URL_, fetch: fake.fetchFor(api, { remoteAddress: '127.0.0.1' }) });
  await c.signIn({ env: {} });
  await c.useWorkspace();
  await assert.rejects(c.post('/api/v1/fos/brain/ingest/text', { title: 'Over', text: 'over', source_id: `${at.sourceId}x` }), (e) => e.status === 400 && e.code === 'invalid_source_id');
  assert.equal((await c.post('/api/v1/fos/brain/ingest/text', { title: 'At', text: 'at', source_id: at.sourceId })).status, 201);
});

test('source_prefix: the default is the vault folder name, and what the config refuses', () => {
  const dir = path.join(tmp, 'prefixes');
  fs.mkdirSync(path.join(dir, 'My Vault'), { recursive: true });
  const check = (obj) => {
    const f = path.join(dir, `p-${++n}.json`);
    fs.writeFileSync(f, JSON.stringify({ vault: 'My Vault', state: 'state.json', include: ['A'], ...obj }));
    return loadConfig(f);
  };
  assert.equal(check({}).config.sourcePrefix, 'obsidian:My Vault');
  assert.equal(check({ source_prefix: ' obsidian:Brain/ ' }).config.sourcePrefix, 'obsidian:Brain', 'trimmed, and a trailing / dropped');
  assert.deepEqual(check({ source_prefix: 'x'.repeat(1022) }).problems, []);
  assert.match(check({ source_prefix: 'x'.repeat(1023) }).problems.join('\n'), /source_prefix: is 1,023 characters; at most 1,022/);
  assert.match(check({ source_prefix: 'a\u0001b' }).problems.join('\n'), /control characters or invalid Unicode/);
  assert.match(check({ source_prefix: '' }).problems.join('\n'), /source_prefix: give a name for this vault/);
  assert.match(check({ source_prefix: 5 }).problems.join('\n'), /source_prefix: give a name for this vault/);
  const sample = loadConfig(path.join(here, 'brain-sync.sample.jsonc'), { home: path.join(tmp, 'home') });
  assert.equal(sample.config.sourcePrefix, 'obsidian:Versa Launch Brain');
});
