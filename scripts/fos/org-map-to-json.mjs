#!/usr/bin/env node
// org-map-to-json: turns an org map file (window.ORG = {...}, the data file an
// org map page draws) into the org-import format (founderos-org/1).
//
//   node scripts/fos/org-map-to-json.mjs <map .js> --organization "Versa Launch" \
//     [--web-search "Prospector,Deal Desk,Market Scout"] [--out <file>]
//
// The map's rows, as its header comment explains them:
//   families: [id, name, what it covers]
//   skills:   [id, name, what it holds, family, source]   source: brain, portal or new
//   everyAgent: the skills every agent carries
//   departments[].agents: [name, tier, model, reach, when, job, needs, drafts, skills]
//     tier L lead, S specialist, W worker; model D deep, S standard, L light;
//     reach T works today, M needs this Mac, W needs a window; drafts 1 when
//     what it makes waits for the owner's yes.
// Everything is carried over. Each agent's role is the first sentence of its
// job when that fits the API's 120 characters. No agent gets web search
// unless --web-search names it.
//
// The map file is run in a fresh VM context with only a window object; it is
// your own data file, but run only files you trust.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { FORMAT } from './org-import.mjs';

const TIER = { L: 'lead', S: 'specialist', W: 'worker' };
const MODEL = { D: 'deep', S: 'standard', L: 'light' };
const REACH = { T: 'today', M: 'mac', W: 'window' };

/** The window.ORG object a map file sets. */
export function loadOrgMap(source) {
  const ctx = { window: {} };
  vm.runInNewContext(source, ctx, { timeout: 2000, filename: 'org-map.js' });
  if (!ctx.window.ORG || typeof ctx.window.ORG !== 'object') throw new Error('the file does not set window.ORG');
  return ctx.window.ORG;
}

function firstSentence(job) {
  const m = /^(.+?[.!?])(\s|$)/.exec(job.trim());
  const s = (m ? m[1] : job).trim();
  return s.length <= 120 ? s : undefined;
}

/** The org-import document for a window.ORG object. */
export function convertOrgMap(map, { organization, webSearch = [] } = {}) {
  if (!organization) throw new Error('give the organization name (--organization)');
  const want = new Set(webSearch.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const found = new Set();
  const doc = {
    format: FORMAT,
    organization,
    families: (map.families || []).map(([id, name, description]) => ({ id, name, description, domain: organization, group: name })),
    skills: (map.skills || []).map(([id, name, description, family, source]) => ({ id, name, description, family, source })),
    every_agent_skills: [...(map.everyAgent || [])],
    departments: (map.departments || []).map((d) => ({
      id: d.id,
      name: d.name,
      tagline: d.tagline,
      agents: (d.agents || []).map(([name, tier, model, reach, when, job, needs, drafts, skills]) => {
        const a = { name };
        const role = firstSentence(job);
        if (role) a.role = role;
        Object.assign(a, {
          tier: TIER[tier] ?? tier,
          model: MODEL[model] ?? model,
          reach: REACH[reach] ?? reach,
          needs: needs || '',
          when,
          job,
          needs_yes: drafts === 1 || drafts === true,
          skills: [...skills],
          web_search: want.has(name.toLowerCase()),
        });
        if (a.web_search) found.add(name.toLowerCase());
        return a;
      }),
    })),
  };
  const missing = [...want].filter((n) => !found.has(n));
  if (missing.length) throw new Error(`--web-search names agents the map does not have: ${missing.join(', ')}`);
  return doc;
}

export function main(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(s));
  const err = io.err || ((s) => process.stderr.write(`${s}\n`));
  let file;
  let organization;
  let webSearch = [];
  let outFile;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--organization') organization = argv[++i];
    else if (a === '--web-search') webSearch = String(argv[++i] || '').split(',');
    else if (a === '--out') outFile = argv[++i];
    else if (!a.startsWith('--') && !file) file = a;
    else {
      err(`unknown argument ${a}`);
      return 2;
    }
  }
  if (!file || !organization) {
    err('usage: node scripts/fos/org-map-to-json.mjs <map .js> --organization <name> [--web-search "A,B"] [--out <file>]');
    return 2;
  }
  let doc;
  try {
    doc = convertOrgMap(loadOrgMap(fs.readFileSync(file, 'utf8')), { organization, webSearch });
  } catch (e) {
    err(`org-map-to-json: ${e.message}`);
    return 1;
  }
  const json = `${JSON.stringify(doc, null, 2)}\n`;
  if (outFile) {
    fs.writeFileSync(outFile, json);
    err(`org-map-to-json: wrote ${outFile}`);
  } else out(json);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
