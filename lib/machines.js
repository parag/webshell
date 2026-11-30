// Other webshell machines, for the "All machines" view.
//
// One webshell (the one that can reach the others) keeps a list of the other
// machines and a sign-in token for each. Its server asks each machine for its
// sessions and relays terminals to them, so the browser only ever talks to this
// one webshell and the other machines need no changes: they see an ordinary
// signed-in client.
//
// Stored in settings under 'machines' as [{ id, name, url, token, custom_name }].
// Tokens never leave the server.

const { cleanMachineName } = require('./machine-name');
const { cleanLabel } = require('./labels');

const SESSION_RE = /^[a-zA-Z0-9_-]{1,50}--[a-zA-Z0-9_-]{1,50}$/;
const ID_RE = /^[a-f0-9]{12}$/;
const MAX_MACHINES = 30;

// "mini.example.ts.net/" -> "https://mini.example.ts.net". Returns null if it
// is not a plain http(s) address. Paths, queries and credentials are dropped or refused.
function normalizeMachineUrl(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 300) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || !u.hostname) return null;
  return u.origin;
}

function parseMachines(json) {
  let list;
  try {
    list = JSON.parse(json || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    if (!m || typeof m !== 'object' || !ID_RE.test(m.id || '') || seen.has(m.id)) continue;
    const url = normalizeMachineUrl(m.url);
    if (!url) continue;
    seen.add(m.id);
    out.push({
      id: m.id,
      url,
      name: cleanMachineName(m.name) || new URL(url).hostname,
      token: typeof m.token === 'string' && /^[A-Za-z0-9_-]{16,200}$/.test(m.token) ? m.token : null,
      custom_name: !!m.custom_name,
    });
  }
  return out.slice(0, MAX_MACHINES);
}

// What the browser may know about a machine: never the token.
function publicMachine(m) {
  return { id: m.id, name: m.name, url: m.url, signed_in: !!m.token };
}

// Address of a machine's terminal socket for one session.
function machineWsUrl(m, session) {
  const u = new URL(m.url);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = `?token=${encodeURIComponent(m.token)}&session=${encodeURIComponent(session)}`;
  return u.toString();
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// One session as another machine reported it, reduced to the fields the view
// shows and coerced to the expected types. Returns null for anything unusable.
function pickSession(s) {
  if (!s || typeof s !== 'object' || typeof s.tmux_name !== 'string' || !SESSION_RE.test(s.tmux_name)) return null;
  const preview = Array.isArray(s.preview)
    ? s.preview.filter(l => typeof l === 'string').slice(-8).map(l => (l.length > 300 ? l.slice(0, 300) + '…' : l))
    : [];
  return {
    tmux_name: s.tmux_name,
    name: typeof s.name === 'string' && s.name ? s.name.slice(0, 100) : s.tmux_name,
    label: cleanLabel(s.label) || null,
    project_id: num(s.project_id),
    project_name: typeof s.project_name === 'string' ? s.project_name.slice(0, 100) : s.tmux_name.split('--')[0],
    created_at: num(s.created_at),
    alive: !!s.alive,
    attached: !!s.attached,
    idle: num(s.idle),
    is_claude: !!s.is_claude,
    claude_busy: !!s.claude_busy,
    resumes_claude: !!s.resumes_claude,
    preview,
  };
}

function pickSessions(list) {
  return Array.isArray(list) ? list.map(pickSession).filter(Boolean).slice(0, 500) : [];
}

module.exports = {
  normalizeMachineUrl, parseMachines, publicMachine, machineWsUrl, pickSession, pickSessions,
  SESSION_RE, ID_RE, MAX_MACHINES,
};
