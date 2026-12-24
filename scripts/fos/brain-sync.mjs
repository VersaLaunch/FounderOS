#!/usr/bin/env node
// brain-sync: sends the notes of an Obsidian vault that a config file
// includes to the FounderOS brain, through POST /api/v1/fos/brain/ingest/text.
// The config is where the owner decides what the agents may read: nothing is
// sent unless an include pattern matches it, and an exclude pattern always
// wins. Documented in docs/founderos/SETUP.md, "Sync an Obsidian vault into
// the brain"; a commented sample is scripts/fos/brain-sync.sample.jsonc.
//
//   node scripts/fos/brain-sync.mjs --config <file>           dry run: lists, sends nothing
//   node scripts/fos/brain-sync.mjs --config <file> --apply   sends
//
// Flags: --url, --workspace, --sign-in (as org-import), --limit <n> (send at
// most n notes this run), --pace-ms <n> (the wait between two notes).
//
// What the brain really does (read from brain/ingest.go and the bundled
// engine's pipeline/intake.ex, intake/address.ex and intake/writer.ex): every
// note goes with a source_id, the config's source_prefix and the note's path
// from the top of the vault (sourceIdFor). The engine gives the document an
// id made from the workspace and that source id, so a changed note sent
// again replaces its earlier version under the same id: the entry's text,
// title and node become the new ones and its file is rewritten in place.
// What the engine does not take back is a copy it filed under another node
// for the earlier version, when the edit changes where it files the note.
// A renamed or moved note has a new path, so a new source id and a new entry;
// no FounderOS route removes a document, so the old path stays in the brain,
// and this tool says so instead of pretending it was removed. The sync sends
// a note only when it is new or its content changed, and every send carries
// an Idempotency-Key made from its content: for 24 hours the server answers
// a repeat with the first result (a run stopped between the send and its
// record).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApiError, DEFAULT_URL, FosClient, NetworkError, UsageError } from './lib/fos-client.mjs';

export const STATE_FORMAT = 'founderos-brain-sync/2'; // 2: every note was sent with a source_id
export const TEXT_MAX_BYTES = 1 << 20; // brain/types.go TextMaxBytes: len(text) > it is 413 too_large
export const BODY_MAX_BYTES = TEXT_MAX_BYTES + (64 << 10); // brain/handlers.go reads at most this much JSON
export const TITLE_MAX = 300; // brain IngestText: a title of 1 to 300 characters
export const SOURCE_ID_MAX = 1024; // brain ingest.go SourceIDMax: characters (code points), not bytes
export const SOURCE_PREFIX_MAX = SOURCE_ID_MAX - 2; // room for "/" and at least one character of path
export const ALWAYS_SKIPPED = ['.obsidian', '.git', '.claude', '.trash'];
const NODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/; // brain ingest.go nodeRe
const MARKDOWN = /\.(md|markdown)$/i;
const INGEST_PATH = '/api/v1/fos/brain/ingest/text';
const STOP_AFTER_FAILURES = 3;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const runes = (s) => [...s].length;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;

/**
 * A note's path from the top of the vault, the same on a Mac and on Windows:
 * / between folders (a \ becomes /), no leading ./ or /, no empty folder
 * names, and Unicode NFC (a Mac can hand back a name in NFD; both spell the
 * same letters). Case is kept: both systems keep a name's case as written.
 */
export function normalizeRel(rel) {
  return String(rel)
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .normalize('NFC');
}

/** The source_id a note is sent with: the prefix, a /, and its normalised path. */
export function sourceIdFor(prefix, rel) {
  return `${prefix}/${normalizeRel(rel)}`;
}

/**
 * Why the server would refuse this source_id, or null when it takes it: the
 * rule in brain/ingest.go checkSourceID (1 to 1,024 characters, no control
 * characters, no U+FFFD or lone surrogate, no white space at either end).
 */
export function sourceIdProblem(id) {
  if (LONE_SURROGATE.test(id) || id.includes('\uFFFD')) return 'its path is not valid Unicode, which the brain does not take in a source id';
  if (CONTROL.test(id)) return 'its path has control characters, which the brain does not take in a source id';
  if (id.trim() !== id) return 'its source id would start or end with a space, which the brain does not take';
  const n = runes(id);
  if (n > SOURCE_ID_MAX) return `its source id would be ${n.toLocaleString('en-US')} characters, over the brain's ${SOURCE_ID_MAX.toLocaleString('en-US')}; shorten the path or the source_prefix`;
  return null;
}

/** The default source_prefix: "obsidian:" and the vault folder's name. */
export const defaultSourcePrefix = (vault) => `obsidian:${path.basename(vault)}`;

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1 << 20)).toFixed(2)} MB`;
}

// ---- the config ----

// JSON with line comments, block comments and trailing commas.
export function parseJsonc(src) {
  let a = '';
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (inStr) {
      a += c;
      if (c === '\\') a += src[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      a += c;
    } else if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      a += '\n';
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('a /* comment is not closed');
      i = end + 1;
    } else a += c;
  }
  let b = '';
  inStr = false;
  for (let i = 0; i < a.length; i++) {
    const c = a[i];
    if (inStr) {
      b += c;
      if (c === '\\') b += a[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      b += c;
    } else if (c === ',') {
      let j = i + 1;
      while (j < a.length && /\s/.test(a[j])) j++;
      if (a[j] !== '}' && a[j] !== ']') b += c;
    } else b += c;
  }
  return JSON.parse(b);
}

/**
 * A pattern against a note's path from the top of the vault, / between
 * folders, ignoring case: * is any run inside one folder name, ** any number
 * of folders, ? one character. A pattern also covers everything inside a
 * folder it names ("Journal" covers "Journal/2026-01-01.md").
 */
export function compilePattern(pattern) {
  const p = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  const one = (g) => {
    let re = '';
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === '*' && g[i + 1] === '*') {
        const atStart = i === 0 || g[i - 1] === '/';
        if (atStart && g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return re;
  };
  const re = new RegExp(`^${one(p)}(?:/.*)?$`, 'i');
  return { source: pattern, test: (rel) => re.test(rel) };
}

const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(2)) : p);
const isInside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

/** Reads and checks a config file. Paths resolve from the config's folder; ~ is the home folder. */
export function loadConfig(file, { home = os.homedir() } = {}) {
  const problems = [];
  let raw;
  try {
    raw = parseJsonc(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { problems: [e.code ? `can't read ${file}: ${e.code}` : `${file} isn't valid JSON (comments are fine): ${e.message}`] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problems: [`${file} must hold one JSON object.`] };
  const allowed = ['vault', 'state', 'source_prefix', 'include', 'exclude', 'nodes', 'pace_ms'];
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) problems.push(`unknown setting ${JSON.stringify(k)} (allowed: ${allowed.join(', ')}).`);
  const base = path.dirname(path.resolve(file));
  const where = (p) => path.resolve(base, expandHome(p, home));
  let vault;
  let state;
  if (typeof raw.vault !== 'string' || !raw.vault.trim()) problems.push('vault: give the vault folder.');
  else vault = where(raw.vault.trim());
  if (typeof raw.state !== 'string' || !raw.state.trim()) problems.push('state: give a file outside the vault where the sync records what it sent.');
  else state = where(raw.state.trim());
  if (vault && state && isInside(state, vault)) problems.push(`state: ${state} is inside the vault; keep it outside, so it is never synced or edited with the notes.`);
  const list = (k, required) => {
    const v = raw[k];
    if (v === undefined && !required) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) {
      problems.push(`${k}: give a list of patterns.`);
      return [];
    }
    return v.map((x) => compilePattern(x.trim()));
  };
  const include = list('include', true);
  if (Array.isArray(raw.include) && raw.include.length === 0) problems.push('include is empty, so nothing would be sent. List the folders the agents may read.');
  const exclude = list('exclude', false);
  const nodes = [];
  if (raw.nodes !== undefined && !Array.isArray(raw.nodes)) problems.push('nodes: give a list of {match, node} or {match, department}.');
  for (const [i, r] of (Array.isArray(raw.nodes) ? raw.nodes : []).entries()) {
    const w = `nodes[${i}]`;
    if (!r || typeof r !== 'object' || typeof r.match !== 'string' || !r.match.trim()) {
      problems.push(`${w}: give "match", a pattern.`);
      continue;
    }
    for (const k of Object.keys(r)) if (!['match', 'node', 'department'].includes(k)) problems.push(`${w}: unknown field ${JSON.stringify(k)}.`);
    if ((r.node === undefined) === (r.department === undefined)) {
      problems.push(`${w}: give either "node" or "department", not both or neither.`);
      continue;
    }
    if (r.node !== undefined && (typeof r.node !== 'string' || !NODE_RE.test(r.node.trim()))) {
      problems.push(`${w}: node ${JSON.stringify(r.node)} isn't a brain node slug (letters, digits, and _ . : -, at most 200).`);
      continue;
    }
    if (r.department !== undefined && (typeof r.department !== 'string' || !r.department.trim())) {
      problems.push(`${w}: department must name a department (its slug or name).`);
      continue;
    }
    nodes.push({ ...compilePattern(r.match.trim()), node: r.node?.trim(), department: r.department?.trim() });
  }
  let paceMs = 500;
  if (raw.pace_ms !== undefined) {
    if (!Number.isInteger(raw.pace_ms) || raw.pace_ms < 0 || raw.pace_ms > 60_000) problems.push('pace_ms: give a whole number of milliseconds from 0 to 60000.');
    else paceMs = raw.pace_ms;
  }
  let sourcePrefix;
  if (raw.source_prefix !== undefined && (typeof raw.source_prefix !== 'string' || !raw.source_prefix.trim())) problems.push('source_prefix: give a name for this vault, such as "obsidian:Versa Launch Brain".');
  else if (vault) {
    const given = raw.source_prefix !== undefined;
    sourcePrefix = (given ? raw.source_prefix.trim() : defaultSourcePrefix(vault)).normalize('NFC').replace(/\/+$/, '');
    const what = given ? 'source_prefix' : `the default source_prefix ${JSON.stringify(sourcePrefix)} (from the vault folder's name)`;
    const bad = !sourcePrefix || LONE_SURROGATE.test(sourcePrefix) || sourcePrefix.includes('\uFFFD') || CONTROL.test(sourcePrefix);
    if (bad) problems.push(`${what}: has characters the brain does not take in a source id (control characters or invalid Unicode); set source_prefix.`);
    else if (runes(sourcePrefix) > SOURCE_PREFIX_MAX) problems.push(`${what}: is ${runes(sourcePrefix).toLocaleString('en-US')} characters; at most ${SOURCE_PREFIX_MAX.toLocaleString('en-US')}, so a note's path fits in the brain's ${SOURCE_ID_MAX.toLocaleString('en-US')}.`);
  }
  if (problems.length) return { problems };
  return { config: { file: path.resolve(file), vault, state, sourcePrefix, include, exclude, nodes, paceMs }, problems };
}

// ---- the vault ----

/** The brain title for a note: its path in the vault without the extension. */
export function titleFor(rel) {
  const t = rel.replace(MARKDOWN, '');
  const r = [...t];
  return r.length <= TITLE_MAX ? t : `...${r.slice(r.length - (TITLE_MAX - 3)).join('')}`;
}

/**
 * Walks the vault. Never follows a symlink, never enters .obsidian, .git,
 * .claude or .trash, and reads only markdown notes an include pattern
 * matches and no exclude pattern does.
 * @returns {{notes: object[], skipped: {rel:string, reason:string}[], all: Set<string>}}
 */
export function scanVault(config) {
  const notes = [];
  const skipped = [];
  const all = new Set();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let st;
  try {
    st = fs.statSync(config.vault);
  } catch (e) {
    throw new UsageError(`can't open the vault ${config.vault}: ${e.code || e.message}`);
  }
  if (!st.isDirectory()) throw new UsageError(`the vault ${config.vault} isn't a folder`);
  const walk = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        all.add(r);
        skipped.push({ rel: r, reason: 'a symlink: never followed' });
        continue;
      }
      if (e.isDirectory()) {
        if (ALWAYS_SKIPPED.includes(e.name.toLowerCase())) skipped.push({ rel: `${r}/`, reason: `the ${e.name} folder is always skipped` });
        else walk(abs, r);
        continue;
      }
      all.add(r);
      if (!e.isFile()) {
        skipped.push({ rel: r, reason: 'not a regular file' });
        continue;
      }
      if (!MARKDOWN.test(e.name)) {
        skipped.push({ rel: r, reason: 'not markdown' });
        continue;
      }
      const inc = config.include.find((x) => x.test(r));
      if (!inc) {
        skipped.push({ rel: r, reason: 'no include pattern matches it' });
        continue;
      }
      const exc = config.exclude.find((x) => x.test(r));
      if (exc) {
        skipped.push({ rel: r, reason: `excluded by ${JSON.stringify(exc.source)}` });
        continue;
      }
      const lst = fs.lstatSync(abs);
      if (lst.size > TEXT_MAX_BYTES + 3) {
        skipped.push({ rel: r, reason: `over the brain's 1 MB limit for text (${fmtBytes(lst.size)}); split it to send it` });
        continue;
      }
      const buf = fs.readFileSync(abs);
      let textBody;
      try {
        textBody = decoder.decode(buf);
      } catch {
        skipped.push({ rel: r, reason: 'not UTF-8 text' });
        continue;
      }
      const bytes = Buffer.byteLength(textBody);
      if (bytes > TEXT_MAX_BYTES) {
        skipped.push({ rel: r, reason: `over the brain's 1 MB limit for text (${fmtBytes(bytes)}); split it to send it` });
        continue;
      }
      if (!textBody.trim()) {
        skipped.push({ rel: r, reason: 'empty' });
        continue;
      }
      const sourceId = sourceIdFor(config.sourcePrefix, r);
      const why = sourceIdProblem(sourceId);
      if (why) {
        skipped.push({ rel: r, reason: why });
        continue;
      }
      const title = titleFor(normalizeRel(r));
      if (Buffer.byteLength(JSON.stringify({ title, text: textBody, node: 'x'.repeat(200), source_id: sourceId })) > BODY_MAX_BYTES) {
        skipped.push({ rel: r, reason: `over the size the server reads once it is sent as JSON (${fmtBytes(bytes)} of text with many escaped characters)` });
        continue;
      }
      const rule = config.nodes.find((x) => x.test(r));
      notes.push({ rel: r, bytes, sha256: sha256(buf), text: textBody, title, sourceId, node: rule?.node, department: rule?.department });
    }
  };
  walk(config.vault, '');
  return { notes, skipped, all };
}

// ---- the state ----

export function loadState(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { format: STATE_FORMAT, server: null, workspace_id: null, source_prefix: null, notes: {} };
    throw new UsageError(`can't read the state file ${file}: ${e.code || e.message}`);
  }
  if (raw?.format === 'founderos-brain-sync/1') {
    throw new UsageError(
      `${file} was written by an earlier brain-sync, which sent notes without a source id, so the brain can't replace those copies. Point "state" at a new file to send every note again with one; the copies sent before stay in the brain beside them.`,
    );
  }
  if (raw?.format !== STATE_FORMAT || !raw.notes || typeof raw.notes !== 'object') throw new UsageError(`${file} isn't a brain-sync state file (format ${STATE_FORMAT}).`);
  return raw;
}

/**
 * Why this state file can't be used with this config's source_prefix, or
 * null: every note it records was sent under the prefix it names, and a
 * note sent under another prefix would be a second entry beside the first.
 */
export function prefixProblem(state, config) {
  const sent = Object.keys(state.notes || {}).length;
  if (!sent || !state.source_prefix || state.source_prefix === config.sourcePrefix) return null;
  return `${config.state} records ${sent} note${sent === 1 ? '' : 's'} sent with source_prefix ${JSON.stringify(state.source_prefix)}, and this config gives ${JSON.stringify(config.sourcePrefix)}. Sent again under the new prefix they would be second entries beside the first. Set source_prefix to ${JSON.stringify(state.source_prefix)}, or point "state" at a new file (the notes sent before stay in the brain).`;
}

/** Writes the state through a temporary file and a rename, so a stopped run leaves a whole file. */
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

// ---- the plan ----

/**
 * New, changed and renamed notes to send; unchanged, skipped, and what stays
 * in the brain. A changed note replaces its entry (same path, same source
 * id). A renamed note (no record under its path, the same text as a recorded
 * note that is gone) is sent under its new path, a new entry; the old path's
 * entry stays in the brain and keeps its record, so every run lists it.
 */
export function planSync(scan, state) {
  const prev = state.notes || {};
  const sendable = new Set(scan.notes.map((n) => n.rel));
  const goneByHash = new Map();
  for (const [rel, e] of Object.entries(prev)) if (!scan.all.has(rel) && !goneByHash.has(e.sha256)) goneByHash.set(e.sha256, rel);
  const send = [];
  const unchanged = [];
  const movedTo = new Map();
  for (const n of scan.notes) {
    const e = prev[n.rel];
    if (!e) {
      const from = goneByHash.get(n.sha256);
      if (from) {
        goneByHash.delete(n.sha256);
        movedTo.set(from, n.rel);
        send.push({ ...n, kind: 'renamed', from });
      } else send.push({ ...n, kind: 'new' });
    } else if (e.sha256 === n.sha256 && e.source_id === n.sourceId) unchanged.push({ ...n, sentAt: e.sent_at });
    else send.push({ ...n, kind: 'changed', sentAt: e.sent_at });
  }
  const still = [];
  for (const [rel, e] of Object.entries(prev)) {
    if (movedTo.has(rel)) still.push({ rel, title: e.title, sentAt: e.sent_at, why: `renamed or moved to ${movedTo.get(rel)} in the vault, which is sent as a new entry` });
    else if (!scan.all.has(rel)) still.push({ rel, title: e.title, sentAt: e.sent_at, why: 'deleted or renamed in the vault' });
    else if (!sendable.has(rel)) still.push({ rel, title: e.title, sentAt: e.sent_at, why: 'in the vault, but no longer sent (excluded or skipped now)' });
  }
  return { send, unchanged, still, skipped: scan.skipped };
}

export const HOW_THE_BRAIN_KEEPS_NOTES = [
  'How the brain keeps notes: each note goes with a source id made from source_prefix and its path in the vault,',
  'and the brain keeps one entry per source id, so a changed note sent again replaces its earlier version. A copy',
  'the engine filed under another node for an earlier version can stay (docs/founderos/SETUP.md, brain-sync).',
  'A renamed or moved note is a new path, so a new entry. No FounderOS route removes an entry: deleted, renamed',
  'and excluded notes stay in the brain under their old paths.',
];

export function formatPlan(plan, { config, state, dry }) {
  const lines = [];
  const sent = Object.keys(state.notes || {}).length;
  lines.push(`Vault: ${config.vault}`, `Source ids: ${config.sourcePrefix}/<path in the vault>`, `State: ${config.state} (${sent} note${sent === 1 ? '' : 's'} sent before${state.workspace_id ? `, to workspace ${state.workspace_id} on ${state.server}` : ''})`, '');
  const total = plan.send.reduce((n, x) => n + x.bytes, 0);
  lines.push(`${dry ? 'Would send' : 'To send'}: ${plan.send.length} note${plan.send.length === 1 ? '' : 's'} (${fmtBytes(total)})`);
  const note = { changed: '  (replaces the version sent before)', renamed: '' };
  for (const n of plan.send) {
    const where = n.node ? `  to node ${n.node}` : n.department ? `  to department ${n.department}'s brain node` : '';
    const why = n.kind === 'renamed' ? `  (was ${n.from}: a new path is a new entry, and the old one stays in the brain)` : (note[n.kind] ?? '');
    lines.push(`  ${n.kind.padEnd(8)} ${fmtBytes(n.bytes).padStart(9)}  ${n.rel}${where}${why}`);
  }
  lines.push(`Unchanged since sent: ${plan.unchanged.length}`);
  lines.push(`Skipped: ${plan.skipped.length}`);
  for (const s of plan.skipped) lines.push(`  ${s.rel}: ${s.reason}`);
  if (plan.still.length) {
    lines.push(`Still in the brain (no route removes them): ${plan.still.length}`);
    for (const s of plan.still) lines.push(`  ${s.rel}: ${s.why}; sent ${s.sentAt ?? 'before'}`);
  }
  lines.push('', ...HOW_THE_BRAIN_KEEPS_NOTES);
  return lines;
}

// ---- sending ----

/**
 * Sends the plan's notes in order, recording each in the state as soon as
 * the server has it. Stops on a brain that isn't set up, on the third failure
 * in a row, on a refusal it can't skip past, or when shouldStop() says so.
 */
export async function runSync(client, plan, state, { save, say = () => {}, paceMs = 500, limit = Infinity, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), shouldStop = () => false, resolveNode = async (d) => ({ error: `department ${JSON.stringify(d)} can't be looked up here` }) } = {}) {
  const result = { sent: 0, replayed: 0, failed: 0, skipped: 0, left: 0, stopped: null };
  let failsInRow = 0;
  const queue = plan.send.slice();
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (result.sent + result.replayed >= limit) {
      result.left = queue.length - i;
      result.limited = true;
      break;
    }
    if (shouldStop()) {
      result.left = queue.length - i;
      result.stopped = 'stopped on request';
      break;
    }
    let node = n.node;
    if (!node && n.department) {
      const r = await resolveNode(n.department);
      if (r.error) {
        result.skipped++;
        say(`skip     ${n.rel}: ${r.error}`);
        continue;
      }
      node = r.node;
    }
    const body = { title: n.title, text: n.text, source_id: n.sourceId };
    if (node) body.node = node;
    const key = `brain-sync-${sha256(`${client.workspace}\n${JSON.stringify(body)}`)}`;
    try {
      const r = await client.post(INGEST_PATH, body, { idempotencyKey: key });
      state.notes[n.rel] = {
        sha256: n.sha256,
        bytes: n.bytes,
        title: n.title,
        source_id: n.sourceId,
        node: node ?? null,
        sent_at: new Date().toISOString(),
        ingest_id: r.json?.id ?? null,
        oe_signal_id: r.json?.oe_signal_id ?? null,
        status: r.json?.status ?? null,
      };
      save(state);
      failsInRow = 0;
      if (r.replayed) {
        result.replayed++;
        say(`sent     ${n.rel}: the server already had this exact send and answered with its first result; nothing new was added`);
      } else {
        result.sent++;
        const what = n.kind === 'changed' ? '; replaces the version sent before' : n.kind === 'renamed' ? `; a new entry, and ${n.from} stays in the brain` : '';
        say(`sent     ${n.kind.padEnd(8)} ${fmtBytes(n.bytes).padStart(9)}  ${n.rel}${r.json?.status ? `  (${r.json.status}${what})` : ''}`);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 502) {
        result.failed++;
        failsInRow++;
        say(`failed   ${n.rel}: ${e.apiMessage}. The Brain's ingest log keeps a failed row for it; the next run sends it again.`);
        if (failsInRow >= STOP_AFTER_FAILURES) {
          result.left = queue.length - i - 1;
          result.stopped = `${STOP_AFTER_FAILURES} notes failed in a row; the brain looks down`;
          break;
        }
      } else if (e instanceof ApiError && ['invalid_node', 'too_large', 'invalid_title', 'text_required', 'invalid_source_id'].includes(e.code)) {
        result.skipped++;
        say(`skip     ${n.rel}: refused (${e.code}): ${e.apiMessage}`);
      } else {
        result.left = queue.length - i;
        result.stopped = e instanceof ApiError && e.status === 503 ? `the brain is not set up: ${e.apiMessage}` : e.message;
        break;
      }
    }
    if (i < queue.length - 1 && paceMs > 0) await sleep(paceMs);
  }
  return result;
}

/** A function that finds a department's brain node, from Settings and Brain's mapping. */
export async function nodeResolver(client) {
  let depts;
  let mapping;
  return async (want) => {
    depts ??= (await client.get('/api/v1/fos/settings/departments')).json?.items ?? [];
    mapping ??= (await client.get('/api/v1/fos/brain/mapping')).json?.items ?? [];
    const w = want.toLowerCase();
    const d = depts.find((x) => x.slug === w) || depts.find((x) => String(x.name).toLowerCase() === w);
    if (!d) return { error: `no department ${JSON.stringify(want)} in this workspace` };
    const m = mapping.find((x) => x.department_id === d.id);
    if (!m?.resolved) return { error: `department ${d.name} has no brain node yet (Brain, mapping), so the note is not sent to the wrong place` };
    return { node: m.resolved };
  };
}

// ---- the command ----

const USAGE = `usage: node scripts/fos/brain-sync.mjs --config <file> [--apply] [--limit <n>] [--pace-ms <n>]
         [--url <address>] [--workspace <id, slug or name>] [--sign-in auto|local|password]
  (no --apply)  dry run: lists what it would send and why each note is skipped; contacts no server
  --apply       sends new and changed notes, recording each in the state file
A password sign-in reads FOS_EMAIL, FOS_PASSWORD and FOS_MFA_CODE from the environment.`;

export function parseArgs(argv) {
  const o = { config: undefined, apply: false, limit: Infinity, paceMs: undefined, url: undefined, workspace: undefined, signIn: 'auto' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value.\n${USAGE}`);
      return v;
    };
    const num = (name) => {
      const v = val();
      if (!/^\d+$/.test(v)) throw new UsageError(`${name} takes a whole number, not ${v}.`);
      return Number(v);
    };
    if (a === '--config') o.config = val();
    else if (a === '--apply') o.apply = true;
    else if (a === '--limit') o.limit = num('--limit');
    else if (a === '--pace-ms') o.paceMs = num('--pace-ms');
    else if (a === '--url') o.url = val();
    else if (a === '--workspace') o.workspace = val();
    else if (a === '--sign-in') o.signIn = val();
    else if (a === '--help' || a === '-h') throw new UsageError(USAGE);
    else throw new UsageError(`unknown argument ${a}.\n${USAGE}`);
  }
  if (!o.config) throw new UsageError(USAGE);
  return o;
}

/** The command. io: {env, out, err, fetch, sleep, home, shouldStop}. Returns the exit code. */
export async function main(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(`${s}\n`));
  const err = io.err || ((s) => process.stderr.write(`${s}\n`));
  const env = io.env || process.env;
  try {
    const o = parseArgs(argv);
    const { config, problems } = loadConfig(o.config, { home: io.home });
    if (problems.length) {
      err(`brain-sync: ${o.config} has ${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
      for (const p of problems) err(`  ${p}`);
      return 2;
    }
    const state = loadState(config.state);
    const mismatch = prefixProblem(state, config);
    if (mismatch) {
      err(`brain-sync: ${mismatch}`);
      return 2;
    }
    const scan = scanVault(config);
    const plan = planSync(scan, state);
    for (const l of formatPlan(plan, { config, state, dry: !o.apply })) out(l);
    if (!o.apply) {
      out('');
      out('Dry run: nothing was sent, and FounderOS was not contacted. Run again with --apply to send.');
      return 0;
    }
    if (!plan.send.length) {
      out('');
      out('Nothing to send.');
      return 0;
    }
    const client = new FosClient({ baseUrl: o.url || env.FOS_URL || DEFAULT_URL, fetch: io.fetch, sleep: io.sleep });
    const who = await client.signIn({ method: o.signIn, env });
    const ws = await client.useWorkspace(o.workspace);
    out('');
    out(`Signed in to ${client.base} (${who.method === 'local' ? 'this machine, no password' : 'with a password'}); workspace ${ws.name} (slug ${ws.slug}).`);
    if (state.workspace_id && state.workspace_id !== ws.id) {
      err(`brain-sync: ${config.state} records what was sent to workspace ${state.workspace_id}, not ${ws.id}. Use another state file for this workspace, so nothing is wrongly counted as sent.`);
      return 2;
    }
    const brain = (await client.get('/api/v1/fos/brain/state')).json;
    if (brain?.state !== 'live') {
      const why = { none: 'is not set up on this FounderOS', down: `is down${brain?.error ? ` (${brain.error})` : ''}`, snapshot: "can't be reached right now (Brain shows a snapshot)" }[brain?.state] ?? `reads ${brain?.state}`;
      err(`brain-sync: the brain ${why}. Nothing was sent; run again when Brain reads Live.`);
      return 1;
    }
    state.server = client.base;
    state.workspace_id = ws.id;
    state.vault = config.vault;
    state.source_prefix = config.sourcePrefix;
    let stopping = false;
    const onInt = () => {
      if (stopping) process.exit(130);
      stopping = true;
      err('brain-sync: stopping after this note (press Ctrl-C again to quit now)...');
    };
    process.on('SIGINT', onInt);
    let r;
    try {
      r = await runSync(client, plan, state, {
        save: (s) => saveState(config.state, s),
        say: out,
        paceMs: o.paceMs ?? config.paceMs,
        limit: o.limit,
        sleep: io.sleep,
        shouldStop: () => stopping || (io.shouldStop?.() ?? false),
        resolveNode: config.nodes.some((x) => x.department) ? await nodeResolver(client) : undefined,
      });
    } finally {
      process.off('SIGINT', onInt);
    }
    out('');
    out(`Sent ${r.sent}, already sent ${r.replayed}, failed ${r.failed}, skipped ${r.skipped}, left for the next run ${r.left}.`);
    if (plan.still.length) out(`Still in the brain: ${plan.still.length} note${plan.still.length === 1 ? '' : 's'} deleted, renamed or no longer included (listed above); nothing removed them.`);
    if (r.limited) out(`--limit ${o.limit} reached: run the same command again to send the next ones.`);
    if (r.stopped) {
      err(`brain-sync: stopped: ${r.stopped}. What was sent is recorded in ${config.state}; run the same command again to carry on.`);
      return 1;
    }
    return r.failed ? 1 : 0;
  } catch (e) {
    if (e instanceof UsageError) {
      err(`brain-sync: ${e.message}`);
      return 2;
    }
    if (e instanceof ApiError || e instanceof NetworkError) {
      err(`brain-sync: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
