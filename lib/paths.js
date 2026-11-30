// Turning file paths printed in a terminal into real files.
//
// Programs like Claude Code print paths as plain text, often relative to a
// folder that is not the session's own ("send/draft.md" for a file that is at
// projects/zerodha/send/draft.md). The terminal page sends the path-looking
// words it sees; this finds the ones that are existing files so that only those
// become links.
//
// A candidate is tried, in order: as written (absolute or ~/), against each base
// folder and its parents, then as the tail of a path anywhere under the base
// folders (a bounded search that skips hidden folders and dependency folders;
// the newest file wins when several match).

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_CANDIDATES = 80;
const MAX_CANDIDATE_LEN = 400;
const SEARCH_MAX_DEPTH = 6;
const SEARCH_MAX_DIRS = 3000;
const SEARCH_MAX_MS = 400;
const INDEX_TTL_MS = 30 * 1000;
const SKIP_DIRS = new Set(['node_modules', 'vendor', 'venv', '__pycache__', 'target', 'Pods', 'DerivedData', 'Library']);

// "src/app.js:42:7" -> { rel: "src/app.js", line: 42 }. Returns null for anything
// that cannot be a path we would look up.
function parseCandidate(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_CANDIDATE_LEN) return null;
  if (/[\p{Cc}]/u.test(raw) || raw.includes('://')) return null;
  let rel = raw;
  let line = null;
  const m = rel.match(/^(.+?):(\d{1,7})(?::\d{1,7})?$/);
  if (m) {
    rel = m[1];
    line = parseInt(m[2], 10);
  }
  if (!rel || rel.endsWith('/') || rel === '.' || rel === '..' || rel === '~') return null;
  return { rel, line };
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// Each base folder followed by its parents, stopping below the home folder (or
// below the top-level folders, for folders outside it). Nearest first, no repeats.
function baseChain(bases, home = os.homedir()) {
  const out = [];
  const seen = new Set();
  const add = d => { if (!seen.has(d)) { seen.add(d); out.push(d); } };
  for (const b of bases) {
    if (!b || !path.isAbsolute(b)) continue;
    let d = path.resolve(b);
    add(d);
    const inHome = d === home || d.startsWith(home + path.sep);
    for (;;) {
      const parent = path.dirname(d);
      if (parent === d) break;
      if (inHome && (parent === home || !parent.startsWith(home + path.sep))) break;
      if (!inHome && path.dirname(parent) === path.parse(parent).root) break; // not the root or a top-level folder
      d = parent;
      add(d);
    }
  }
  return out;
}

// Every file under root (bounded), as base name -> [full paths].
const indexCache = new Map(); // root -> { at, byName }

async function indexRoot(root, now = Date.now()) {
  const hit = indexCache.get(root);
  if (hit && now - hit.at < INDEX_TTL_MS) return hit.byName;
  const byName = new Map();
  const started = Date.now();
  let queue = [[root, 0]];
  let dirs = 0;
  while (queue.length && dirs < SEARCH_MAX_DIRS && Date.now() - started < SEARCH_MAX_MS) {
    const next = [];
    for (const [dir, depth] of queue) {
      if (dirs >= SEARCH_MAX_DIRS || Date.now() - started >= SEARCH_MAX_MS) break;
      dirs++;
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (depth < SEARCH_MAX_DEPTH && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) next.push([path.join(dir, e.name), depth + 1]);
        } else if (e.isFile()) {
          const list = byName.get(e.name);
          if (list) list.push(path.join(dir, e.name));
          else byName.set(e.name, [path.join(dir, e.name)]);
        }
      }
    }
    queue = next; // breadth first: files near the root are always indexed
  }
  indexCache.set(root, { at: now, byName });
  if (indexCache.size > 50) indexCache.delete(indexCache.keys().next().value);
  return byName;
}

function newest(paths) {
  let best = null;
  let bestTime = -1;
  for (const p of paths) {
    try {
      const t = fs.statSync(p).mtimeMs;
      if (t > bestTime) { best = p; bestTime = t; }
    } catch {
      // gone since it was indexed
    }
  }
  return best;
}

// candidates: strings as seen in the terminal. bases: folders the session is
// working in, most specific first. Returns { [candidate]: { path, name, line } }
// for the ones that are existing files.
async function resolveCandidates(candidates, bases, home = os.homedir()) {
  const found = {};
  if (!Array.isArray(candidates)) return found;
  const roots = [...new Set(bases.filter(b => b && path.isAbsolute(b)).map(b => path.resolve(b)))].filter(r => r !== home);
  const chain = baseChain(bases, home);
  for (const raw of candidates.slice(0, MAX_CANDIDATES)) {
    const c = parseCandidate(raw);
    if (!c || raw in found) continue;
    let hit = null;
    if (c.rel.startsWith('~/')) {
      const p = path.join(home, c.rel.slice(2));
      if (isFile(p)) hit = p;
    } else if (path.isAbsolute(c.rel)) {
      const p = path.resolve(c.rel);
      if (isFile(p)) hit = p;
    } else {
      for (const b of chain) {
        const p = path.resolve(b, c.rel);
        if (isFile(p)) { hit = p; break; }
      }
      // Not where it says: look for it as the tail of a path under the base folders.
      const tail = path.normalize(c.rel);
      if (!hit && !tail.startsWith('..')) {
        const name = path.basename(tail);
        const suffix = path.sep + tail.replace(/^\.[\\/]/, '');
        for (const root of roots) {
          const matches = ((await indexRoot(root)).get(name) || []).filter(p => p.endsWith(suffix));
          hit = matches.length === 1 ? matches[0] : newest(matches);
          if (hit) break;
        }
      }
    }
    if (hit) found[raw] = { path: hit, name: path.basename(hit), line: c.line };
  }
  return found;
}

module.exports = { parseCandidate, baseChain, resolveCandidates, indexCache, MAX_CANDIDATES };
