const express = require('express');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const pty = require('node-pty');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const multer = require('multer');
const { clientKey, isLoopback } = require('./lib/client-key');
const { getSessionInfo, getActivityMap, startActivityTracker } = require('./lib/session-info');
// "Last updated" on the home page = when a session's text last changed, not tmux's
// activity time (which a resize redraw also bumps). Sampled every 10 s.
startActivityTracker();
const { snapshotLiveSessions, reviveCommand, pickDir } = require('./lib/revive');
const { cleanMachineName, systemMachineName } = require('./lib/machine-name');
const { cleanLabel, parseLabels, TMUX_NAME_RE } = require('./lib/labels');
const {
  normalizeMachineUrl, parseMachines, publicMachine, machineWsUrl, pickSessions,
  SESSION_RE, ID_RE, MAX_MACHINES,
} = require('./lib/machines');
const { resolveCandidates } = require('./lib/paths');
const { Readable } = require('stream');
const HOME_DIR = os.homedir();
const DATA_DIR = path.join(__dirname, 'data');

// Ensure data directory exists
fs.mkdirSync(DATA_DIR, { recursive: true });

// --- SQLite setup ---
const db = new Database(path.join(DATA_DIR, 'webshell.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    tmux_name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE TABLE IF NOT EXISTS auth_tokens (
    token TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
`);

// Migration: add directory column to projects
try {
  db.exec("ALTER TABLE projects ADD COLUMN directory TEXT DEFAULT NULL");
} catch {
  // column already exists
}

// Migration: what a session needs to come back after a restart (see lib/revive.js)
for (const col of ['was_claude INTEGER NOT NULL DEFAULT 0', 'claude_session_id TEXT DEFAULT NULL', 'last_cwd TEXT DEFAULT NULL']) {
  try {
    db.exec(`ALTER TABLE sessions ADD COLUMN ${col}`);
  } catch {
    // column already exists
  }
}

// Migration: tie each token to the password it was issued under (password-file mode)
try {
  db.exec("ALTER TABLE auth_tokens ADD COLUMN pw_fp TEXT DEFAULT NULL");
} catch {
  // column already exists
}

function getPasswordHash() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'password_hash'").get();
  return row ? row.value : null;
}

function setPasswordHash(hash) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('password_hash', ?)").run(hash);
}

function isSetupDone() {
  if (PASSWORD_FILE) return true;
  return getPasswordHash() !== null;
}

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
}

// --- Password file (WEBSHELL_PASSWORD_FILE) ---
// When set, the password lives in that file and is read fresh on every login and
// every token check. Editing the file signs out every existing token. The
// first-visit setup and in-app password change are disabled in this mode.

const PASSWORD_FILE = process.env.WEBSHELL_PASSWORD_FILE
  ? path.resolve(process.env.WEBSHELL_PASSWORD_FILE.replace(/^~(?=$|\/)/, HOME_DIR))
  : null;
const PASSWORD_PLACEHOLDER = 'CHANGE-ME-dummy-password';

// Returns { password } or { error } with a message fit to show on the login screen.
function readPasswordFile() {
  let pw;
  try {
    pw = fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
  } catch {
    pw = '';
  }
  if (!pw || pw === PASSWORD_PLACEHOLDER) {
    return { error: `Login is disabled: set a password in ${PASSWORD_FILE}` };
  }
  return { password: pw };
}

// Key for fingerprinting the file password, so the DB never holds a bare hash of it.
function getFingerprintKey() {
  let key = getSetting('pw_fp_key');
  if (!key) {
    key = crypto.randomBytes(32).toString('hex');
    setSetting('pw_fp_key', key);
  }
  return key;
}

function passwordFingerprint(pw) {
  return crypto.createHmac('sha256', getFingerprintKey()).update(pw, 'utf8').digest('hex');
}

// Fingerprint of the password tokens must currently be bound to.
// null means bcrypt mode; undefined means no valid password (all tokens refused).
// Any change to the file seen since the last check (including to the placeholder and
// back) drops every token, so restoring an old password never revives old sessions.
function currentFingerprint() {
  if (!PASSWORD_FILE) return null;
  const { password } = readPasswordFile();
  const fp = password ? passwordFingerprint(password) : undefined;
  const seen = fp || 'none';
  if (getSetting('pw_fp_seen') !== seen) {
    db.prepare('DELETE FROM auth_tokens').run();
    setSetting('pw_fp_seen', seen);
  }
  return fp;
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest();
}

function checkFilePassword(submitted) {
  currentFingerprint(); // record the file state first, so a fresh token is not dropped by it
  const { password, error } = readPasswordFile();
  if (error) return { error };
  const ok = typeof submitted === 'string' && crypto.timingSafeEqual(sha256(submitted), sha256(password));
  return ok ? { ok: true, fp: passwordFingerprint(password) } : { ok: false };
}

// --- Telegram ---

function getTelegramConfig() {
  const botToken = db.prepare("SELECT value FROM settings WHERE key = 'telegram_bot_token'").get();
  const chatId = db.prepare("SELECT value FROM settings WHERE key = 'telegram_chat_id'").get();
  return {
    bot_token: botToken?.value || '',
    chat_id: chatId?.value || '',
    configured: !!(botToken?.value && chatId?.value),
  };
}

async function sendTelegramMessage(text) {
  const config = getTelegramConfig();
  if (!config.configured) return false;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${config.bot_token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: config.chat_id, text, parse_mode: 'HTML' }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const PORT = process.env.PORT || 3000;

// --- Token management (SQLite-backed) ---
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

const tokens = {
  add(token, pwFp = null) {
    db.prepare('INSERT OR IGNORE INTO auth_tokens (token, pw_fp) VALUES (?, ?)').run(token, pwFp);
  },
  has(token) {
    if (!token || typeof token !== 'string') return false;
    const row = db.prepare('SELECT created_at, pw_fp FROM auth_tokens WHERE token = ?').get(token);
    if (!row) return false;
    if (row.created_at < Math.floor(Date.now() / 1000) - TOKEN_TTL_SECONDS) {
      this.delete(token);
      return false;
    }
    const fp = currentFingerprint();
    if (fp === undefined) return false; // password file missing/placeholder: refuse everything
    return row.pw_fp === fp; // bcrypt mode: both null; file mode: must match current file
  },
  prune() {
    const cutoff = Math.floor(Date.now() / 1000) - TOKEN_TTL_SECONDS;
    db.prepare('DELETE FROM auth_tokens WHERE created_at < ?').run(cutoff);
    const fp = currentFingerprint();
    if (fp) db.prepare('DELETE FROM auth_tokens WHERE pw_fp IS NOT ? ').run(fp);
  },
  delete(token) {
    db.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token);
  },
  clear() {
    db.prepare('DELETE FROM auth_tokens').run();
  },
};

// Behind `tailscale serve` or nginx on the same host, take the client IP from X-Forwarded-For.
app.set('trust proxy', 'loopback');
app.use(express.json());
// Grid view: /grid -> public/grid.html (/grid.html is served by express.static)
app.get('/grid', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'grid.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

// --- Auth ---

// Check if first-time setup is needed
app.get('/api/setup-status', (req, res) => {
  // Only a name the owner chose is shown before sign-in, never the host name.
  res.json({ setup_done: isSetupDone(), password_file: !!PASSWORD_FILE, machine_name: getSetting('machine_name') || null });
});

// --- Login rate limit: 5 failures per minute per client, then an escalating lockout ---
// The client is the Tailscale login (or forwarded IP) behind a local proxy, else the socket IP: see lib/client-key.js
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_MAX_LOCK_MS = 15 * 60 * 1000;
const loginFailures = new Map(); // client key -> { times: number[], lockedUntil: number, lockMs: number }

function loginLockRemaining(ip) {
  const e = loginFailures.get(ip);
  if (!e) return 0;
  return Math.max(0, e.lockedUntil - Date.now());
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const e = loginFailures.get(ip) || { times: [], lockedUntil: 0, lockMs: 0 };
  e.times = e.times.filter(t => now - t < LOGIN_WINDOW_MS);
  e.times.push(now);
  if (e.times.length >= LOGIN_MAX_FAILURES) {
    e.lockMs = e.lockMs ? Math.min(e.lockMs * 2, LOGIN_MAX_LOCK_MS) : LOGIN_WINDOW_MS;
    e.lockedUntil = now + e.lockMs;
    e.times = [];
    console.log(`login lockout: ${ip} for ${e.lockMs / 1000}s`);
  }
  loginFailures.set(ip, e);
}

function rateLimited(req, res) {
  const remaining = loginLockRemaining(clientKey(req));
  if (!remaining) return false;
  const secs = Math.ceil(remaining / 1000);
  res.set('Retry-After', String(secs));
  res.status(429).json({ error: `Too many failed attempts. Try again in ${secs}s.` });
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of loginFailures) {
    // Forget an IP once it is unlocked and quiet for a while (lockMs decays with it)
    if (e.lockedUntil + LOGIN_MAX_LOCK_MS < now && e.times.every(t => now - t > LOGIN_WINDOW_MS)) {
      loginFailures.delete(ip);
    }
  }
  try { tokens.prune(); } catch {}
}, 10 * 60 * 1000).unref();

// First-time password setup
app.post('/api/setup', (req, res) => {
  if (PASSWORD_FILE) {
    return res.status(403).json({ error: `Password is set in ${PASSWORD_FILE}, not here.` });
  }
  if (isSetupDone()) {
    return res.status(403).json({ error: 'Password already set.' });
  }
  const { password } = req.body || {};
  if (!password || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  const hash = bcrypt.hashSync(password, 12);
  setPasswordHash(hash);
  const token = crypto.randomBytes(32).toString('hex');
  tokens.add(token);
  res.json({ token });
});

app.post('/api/login', (req, res) => {
  if (rateLimited(req, res)) return;
  const { password } = req.body || {};

  if (PASSWORD_FILE) {
    const result = checkFilePassword(password);
    if (result.error) return res.status(403).json({ error: result.error });
    if (!result.ok) {
      recordLoginFailure(clientKey(req));
      return res.status(401).json({ error: 'Wrong password' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    tokens.add(token, result.fp);
    return res.json({ token });
  }

  if (!isSetupDone()) {
    return res.status(403).json({ error: 'Setup not complete.' });
  }
  if (typeof password === 'string' && bcrypt.compareSync(password, getPasswordHash())) {
    const token = crypto.randomBytes(32).toString('hex');
    tokens.add(token);
    res.json({ token });
  } else {
    recordLoginFailure(clientKey(req));
    res.status(401).json({ error: 'Wrong password' });
  }
});

app.post('/api/logout', (req, res) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  tokens.delete(token);
  res.json({ ok: true });
});

function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token && tokens.has(token)) return next();
  res.status(401).json({ error: 'Unauthorized' });
}

// Change password (requires auth)
app.post('/api/change-password', authMiddleware, (req, res) => {
  if (PASSWORD_FILE) {
    return res.status(400).json({ error: `Password is managed in ${PASSWORD_FILE}. Edit that file to change it.` });
  }
  if (rateLimited(req, res)) return;
  const { current_password, new_password } = req.body || {};
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'Both current and new password required.' });
  }
  if (typeof new_password !== 'string' || new_password.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters.' });
  }
  if (!bcrypt.compareSync(current_password, getPasswordHash())) {
    recordLoginFailure(clientKey(req));
    return res.status(401).json({ error: 'Current password is wrong.' });
  }
  const hash = bcrypt.hashSync(new_password, 12);
  setPasswordHash(hash);
  // Invalidate all tokens except the current one
  const currentToken = req.headers.authorization?.replace('Bearer ', '');
  tokens.clear();
  tokens.add(currentToken);
  res.json({ ok: true });
});

// --- Telegram API ---

// The machine's name, shown in the browser tab as "<name> - Terminal".
const SYSTEM_MACHINE_NAME = systemMachineName();

function machineNameInfo() {
  const custom = getSetting('machine_name') || '';
  const fallback = SYSTEM_MACHINE_NAME;
  return { name: custom || fallback, custom, default: fallback };
}

app.get('/api/settings/machine', authMiddleware, (req, res) => {
  res.json(machineNameInfo());
});

// An empty name goes back to the computer's own name.
app.post('/api/settings/machine', authMiddleware, (req, res) => {
  const raw = (req.body || {}).name;
  if (typeof raw !== 'string') return res.status(400).json({ error: 'name is required' });
  const name = cleanMachineName(raw);
  if (name) setSetting('machine_name', name);
  else db.prepare("DELETE FROM settings WHERE key = 'machine_name'").run();
  res.json(machineNameInfo());
});

app.get('/api/settings/telegram', authMiddleware, (req, res) => {
  const config = getTelegramConfig();
  res.json({
    bot_token: config.bot_token ? '***' + config.bot_token.slice(-4) : '',
    chat_id: config.chat_id,
    configured: config.configured,
  });
});

app.post('/api/settings/telegram', authMiddleware, (req, res) => {
  const { bot_token, chat_id } = req.body || {};
  if (bot_token !== undefined) {
    if (bot_token) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('telegram_bot_token', ?)").run(bot_token);
    } else {
      db.prepare("DELETE FROM settings WHERE key = 'telegram_bot_token'").run();
    }
  }
  if (chat_id !== undefined) {
    if (chat_id) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('telegram_chat_id', ?)").run(String(chat_id));
    } else {
      db.prepare("DELETE FROM settings WHERE key = 'telegram_chat_id'").run();
    }
  }
  res.json({ ok: true, configured: getTelegramConfig().configured });
});

app.post('/api/settings/telegram/test', authMiddleware, async (req, res) => {
  const ok = await sendTelegramMessage('🔔 Webshell test notification');
  res.json({ ok });
});

// A request made straight to the server from this machine, not relayed by a proxy.
// `tailscale serve` and nginx also connect from 127.0.0.1, so the socket address alone
// is not enough: proxied requests carry forwarding headers and a public Host.
function isDirectLocalRequest(req) {
  if (!isLoopback(req.socket.remoteAddress)) return false;
  const h = req.headers;
  if (h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-forwarded-proto'] || h['x-real-ip'] || h['forwarded']) return false;
  if (Object.keys(h).some(k => k.startsWith('tailscale-'))) return false;
  const host = String(h.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return ['localhost', '127.0.0.1', '::1'].includes(host);
}

function escapeTelegramHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Notify endpoint: a direct local request (e.g. a shell hook doing
// `curl http://127.0.0.1:3000/api/notify`), or any request with a valid token.
app.post('/api/notify', (req, res, next) => {
  if (isDirectLocalRequest(req)) return next();
  return authMiddleware(req, res, next);
}, async (req, res) => {
  const { message, session, command, duration } = req.body || {};
  const cmdDisplay = command ? escapeTelegramHtml(String(command).substring(0, 200)) : '';
  const text = message ||
    `✅ Task completed in <b>${escapeTelegramHtml(session || 'unknown')}</b>\n<code>${cmdDisplay}</code>\nDuration: ${escapeTelegramHtml(duration || '?')}s`;
  const ok = await sendTelegramMessage(text);
  res.json({ ok });
});

// --- Validation ---

function isValidName(name) {
  return /^[a-zA-Z0-9_-]{1,50}$/.test(name);
}

// Accept "~/x" and relative paths for a project directory; store an absolute path.
function resolveDir(dir) {
  if (!dir) return null;
  let d = String(dir).trim();
  if (d === '~') d = os.homedir();
  else if (d.startsWith('~/')) d = path.join(os.homedir(), d.slice(2));
  return path.resolve(os.homedir(), d);
}

// --- tmux helpers ---

function killTmuxSession(tmuxName) {
  try {
    execFileSync('tmux', ['kill-session', '-t', '=' + tmuxName], { timeout: 5000, stdio: 'ignore' });
  } catch {
    // session may already be dead
  }
}

// Exact-match session existence check (no shell, never creates)
function tmuxHasSession(name) {
  try {
    execFileSync('tmux', ['has-session', '-t', '=' + name], { timeout: 5000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// --- Coming back after a restart ---
// tmux sessions do not survive a reboot. While a session is alive, keep a note of
// its folder and of the Claude Code conversation running in it, so that opening
// it later can put it back the way it was.

const RECORD_INTERVAL_MS = 20 * 1000;
// A session must be seen without Claude this many times in a row before the note
// is cleared. During shutdown Claude can die a moment before tmux does; one such
// sighting must not erase what the restart needs.
const CLAUDE_GONE_CHECKS = 2;
const claudeGoneCount = new Map();

function recordLiveSessions() {
  const live = snapshotLiveSessions();
  if (live.size === 0) return;
  const rows = db.prepare('SELECT id, tmux_name, was_claude, claude_session_id, last_cwd FROM sessions').all();
  const update = db.prepare('UPDATE sessions SET was_claude = ?, claude_session_id = ?, last_cwd = ? WHERE id = ?');
  for (const row of rows) {
    const s = live.get(row.tmux_name);
    if (!s) continue;
    let wasClaude = row.was_claude;
    let claudeId = row.claude_session_id;
    let cwd = row.last_cwd;
    if (s.isClaude) {
      claudeGoneCount.delete(row.id);
      wasClaude = 1;
      // Keep the last known id if this look could not read one.
      claudeId = s.claudeSessionId || claudeId;
      cwd = s.cwd || cwd;
    } else {
      const gone = (claudeGoneCount.get(row.id) || 0) + 1;
      claudeGoneCount.set(row.id, gone);
      if (row.was_claude && gone < CLAUDE_GONE_CHECKS) continue; // wait for a second look
      wasClaude = 0;
      claudeId = null;
      cwd = s.cwd || cwd;
    }
    if (wasClaude !== row.was_claude || claudeId !== row.claude_session_id || cwd !== row.last_cwd) {
      update.run(wasClaude, claudeId, cwd, row.id);
    }
  }
}

function recordLiveSessionsSafe() {
  try {
    recordLiveSessions();
  } catch (e) {
    console.error('recording live sessions failed:', e.message);
  }
}

recordLiveSessionsSafe();
setInterval(recordLiveSessionsSafe, RECORD_INTERVAL_MS).unref();

// Create the tmux session again: in the folder it was last working in, and with
// its Claude Code conversation resumed if it had one. `row` is the session's DB
// row joined with its project's directory, or undefined for a name not in the DB.
// Throws if tmux cannot create the session.
function reviveTmuxSession(tmuxName, row) {
  const cwd = pickDir([row && row.last_cwd, row && row.directory, HOME_DIR]);
  execFileSync('tmux', ['new-session', '-d', '-s', tmuxName, '-c', cwd], { timeout: 5000, stdio: 'ignore' });
  const cmd = reviveCommand(row);
  if (!cmd) return;
  try {
    // Typed into the shell (not run as the session's command) so that leaving
    // Claude drops back to a prompt instead of ending the session.
    execFileSync('tmux', ['send-keys', '-t', '=' + tmuxName + ':', '-l', cmd], { timeout: 5000, stdio: 'ignore' });
    execFileSync('tmux', ['send-keys', '-t', '=' + tmuxName + ':', 'Enter'], { timeout: 5000, stdio: 'ignore' });
    console.log(`revived ${tmuxName} in ${cwd}: ${cmd}`);
  } catch (e) {
    console.error(`revived ${tmuxName} but could not start Claude:`, e.message);
  }
}

function sessionRowForRevive(tmuxName) {
  return db.prepare(`
    SELECT s.was_claude, s.claude_session_id, s.last_cwd, p.directory
    FROM sessions s JOIN projects p ON p.id = s.project_id
    WHERE s.tmux_name = ?
  `).get(tmuxName);
}

// --- Tmux sessions API (all sessions on the tmux server) ---

app.get('/api/tmux/sessions', authMiddleware, (req, res) => {
  let output;
  try {
    output = execFileSync('tmux', [
      'list-sessions', '-F',
      '#{session_name}\t#{session_attached}\t#{session_windows}\t#{session_activity}\t#{pane_current_path}',
    ], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const stderr = String(e.stderr || '');
    // No tmux server running / no sessions -> empty list
    if (/no server running|no sessions|error connecting to|No such file or directory/i.test(stderr)) {
      return res.json([]);
    }
    return res.status(500).json({ error: (stderr.trim() || e.message || 'tmux failed') });
  }
  try {
    const projRows = db.prepare(`
      SELECT s.tmux_name, p.id, p.name
      FROM sessions s JOIN projects p ON p.id = s.project_id
    `).all();
    const projByTmux = new Map(projRows.map(r => [r.tmux_name, { id: r.id, name: r.name }]));
    const labels = getLabels();
    const list = output.split('\n').filter(Boolean).map(line => {
      const [name, attached, windows, activity, ...rest] = line.split('\t');
      return {
        name,
        attached: parseInt(attached, 10) || 0,
        windows: parseInt(windows, 10) || 0,
        activity: parseInt(activity, 10) || 0,
        path: rest.join('\t'),
        project: projByTmux.get(name) || null,
        label: labels[name] || null,
      };
    });
    list.sort((a, b) => b.activity - a.activity);
    res.json(list);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Failed to list sessions' });
  }
});

// --- Session nicknames (stored in settings under key 'session_labels') ---
// { [tmuxName]: nickname }, shown in place of the session name on every page.
// See lib/labels.js. The tmux session itself is never renamed.

function getLabels() {
  return parseLabels(getSetting('session_labels'));
}

function setLabel(tmuxName, label) {
  const labels = getLabels();
  if (label) labels[tmuxName] = label;
  else delete labels[tmuxName];
  setSetting('session_labels', JSON.stringify(labels));
}

function dropLabels(tmuxNames) {
  const labels = getLabels();
  let changed = false;
  for (const n of tmuxNames) {
    if (n in labels) { delete labels[n]; changed = true; }
  }
  if (changed) setSetting('session_labels', JSON.stringify(labels));
}

// Migration: nicknames used to live inside the grid layout and only showed there.
if (getSetting('session_labels') === null) {
  let old = {};
  try {
    old = parseLabels(JSON.stringify((JSON.parse(getSetting('grid') || '{}') || {}).labels || {}));
  } catch {
    // no usable grid layout
  }
  setSetting('session_labels', JSON.stringify(old));
}

app.get('/api/labels', authMiddleware, (req, res) => {
  res.json(getLabels());
});

// An empty label removes the nickname.
app.put('/api/labels/:name', authMiddleware, (req, res) => {
  const name = req.params.name;
  if (!TMUX_NAME_RE.test(name)) return res.status(400).json({ error: 'Invalid session name.' });
  const raw = (req.body || {}).label;
  if (typeof raw !== 'string') return res.status(400).json({ error: 'label is required' });
  const label = cleanLabel(raw);
  setLabel(name, label);
  res.json({ name, label: label || null });
});

// --- Grid layout API (stored in settings under key 'grid') ---

const GRID_DEFAULT = () => ({ sessions: [], layout: 'auto', maximized: null, labels: {} });
const GRID_LAYOUTS = ['auto', 'columns', 'rows'];
const GRID_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;
const GRID_LABEL_MAX = 60;
const GRID_LABEL_CTRL_RE = /[\u0000-\u001f\u007f-\u009f]/;

// Grid-only nicknames for panes: { [tmuxName]: label }. The tmux session itself is never renamed.
// Returns [error, cleanLabels]; missing/null labels mean "no nicknames". Empty strings are dropped.
function normalizeGridLabels(labels, sessions) {
  if (labels === undefined || labels === null) return [null, {}];
  if (typeof labels !== 'object' || Array.isArray(labels)) return ['labels must be an object.', null];
  const out = [];
  for (const [key, value] of Object.entries(labels)) {
    if (!sessions.includes(key)) return ['labels keys must be in sessions.', null];
    if (typeof value !== 'string') return ['labels values must be strings.', null];
    const v = value.trim();
    if (!v) continue;
    if (v.length > GRID_LABEL_MAX) return [`labels must be at most ${GRID_LABEL_MAX} characters.`, null];
    if (GRID_LABEL_CTRL_RE.test(v)) return ['labels must not contain control characters.', null];
    out.push([key, v]);
  }
  return [null, Object.fromEntries(out)];
}

function validateGrid(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return 'Body must be an object.';
  const { sessions, layout, maximized } = g;
  if (!Array.isArray(sessions)) return 'sessions must be an array.';
  if (sessions.length > 50) return 'At most 50 sessions.';
  for (const n of sessions) {
    if (typeof n !== 'string' || !GRID_NAME_RE.test(n)) return 'Invalid session name.';
  }
  if (new Set(sessions).size !== sessions.length) return 'Duplicate session names.';
  if (!GRID_LAYOUTS.includes(layout)) return 'layout must be one of auto, columns, rows.';
  if (maximized !== null && maximized !== undefined && !sessions.includes(maximized)) {
    return 'maximized must be null or one of sessions.';
  }
  return normalizeGridLabels(g.labels, sessions)[0];
}

function getGrid() {
  const raw = getSetting('grid');
  if (!raw) return GRID_DEFAULT();
  try {
    const g = JSON.parse(raw);
    if (validateGrid(g)) return GRID_DEFAULT();
    return { sessions: g.sessions, layout: g.layout, maximized: g.maximized ?? null, labels: normalizeGridLabels(g.labels, g.sessions)[1] };
  } catch {
    return GRID_DEFAULT();
  }
}

// `labels` in the answer is every session nickname (not only the grid's), so a
// session added to the grid later shows its nickname straight away.
app.get('/api/grid', authMiddleware, (req, res) => {
  res.json({ ...getGrid(), labels: getLabels() });
});

app.put('/api/grid', authMiddleware, (req, res) => {
  const err = validateGrid(req.body);
  if (err) return res.status(400).json({ error: err });
  const { sessions, layout } = req.body;
  // Nicknames are saved through /api/labels; any `labels` sent here are ignored.
  const g = { sessions, layout, maximized: req.body.maximized ?? null };
  setSetting('grid', JSON.stringify(g));
  res.json({ ...g, labels: getLabels() });
});

// --- Projects API ---

app.get('/api/projects', authMiddleware, (req, res) => {
  const projects = db.prepare(`
    SELECT p.id, p.name, p.directory, p.created_at,
           COUNT(s.id) as session_count
    FROM projects p
    LEFT JOIN sessions s ON s.project_id = p.id
    GROUP BY p.id
    ORDER BY p.created_at DESC
  `).all();
  // Most recently active project first (by its sessions' latest tmux activity).
  const activity = getActivityMap();
  const now = Math.floor(Date.now() / 1000);
  const tmuxRows = db.prepare('SELECT project_id, tmux_name FROM sessions').all();
  const latest = new Map();
  for (const r of tmuxRows) {
    const a = activity.get(r.tmux_name) || 0;
    if (a > (latest.get(r.project_id) || 0)) latest.set(r.project_id, a);
  }
  for (const p of projects) {
    const a = latest.get(p.id) || 0;
    p.last_activity = a || null;
    p.idle = a ? Math.max(0, now - a) : null;
  }
  projects.sort((x, y) => (y.last_activity || 0) - (x.last_activity || 0) || y.created_at - x.created_at);
  res.json(projects);
});

// Sessions with live details: last activity, Claude Code or not, screen preview.
// Alive sessions first, most recently active first; dead ones after, newest first.
function enrichSessions(rows) {
  const info = getSessionInfo(rows.map(r => r.tmux_name));
  const labels = getLabels();
  const out = rows.map(s => {
    const i = info.get(s.tmux_name);
    const { was_claude, ...rest } = s;
    return {
      ...rest,
      label: labels[s.tmux_name] || null,
      alive: !!i,
      // Opening an ended session resumes Claude Code in it (see lib/revive.js).
      resumes_claude: !i && !!was_claude,
      attached: i ? i.attached : false,
      last_activity: i ? i.activity || null : null,
      idle: i ? i.idle : null,
      command: i ? i.command : null,
      is_claude: i ? i.isClaude : false,
      claude_busy: i ? i.claudeBusy : false,
      preview: i ? i.preview : [],
    };
  });
  out.sort((a, b) => (b.alive - a.alive) || ((b.last_activity || 0) - (a.last_activity || 0)) || (b.created_at - a.created_at));
  return out;
}

// Every project session, for the flat "Recent" list on the home page.
function allLocalSessions() {
  const rows = db.prepare(`
    SELECT s.id, s.name, s.tmux_name, s.created_at, s.project_id, s.was_claude,
           p.name AS project_name, p.directory AS project_directory
    FROM sessions s JOIN projects p ON p.id = s.project_id
  `).all();
  return enrichSessions(rows);
}

app.get('/api/sessions', authMiddleware, (req, res) => {
  res.json(allLocalSessions());
});

// --- Other machines ("All machines" view; see lib/machines.js) ---
// This server signs in to the other webshell machines, asks each for its
// sessions and relays terminals to them. The other machines need no changes.

const MACHINE_TIMEOUT_MS = 6000;

function getMachines() {
  return parseMachines(getSetting('machines'));
}

function saveMachines(list) {
  setSetting('machines', JSON.stringify(list));
}

// Read-modify-write in one synchronous step, so slow network calls in between
// never write back a stale list. `change` gets the machine and may edit it.
function updateMachine(id, change) {
  const list = getMachines();
  const m = list.find(x => x.id === id);
  if (!m) return null;
  change(m);
  saveMachines(list);
  return m;
}

// Forget a token the machine no longer accepts (unless it was replaced meanwhile).
function forgetMachineToken(id, token) {
  updateMachine(id, m => { if (m.token === token) m.token = null; });
}

// One request to a machine. Never follows redirects, so the token cannot be
// sent anywhere but the address that was added.
async function machineFetch(m, method, apiPath, body, withToken = true) {
  const headers = { Accept: 'application/json' };
  if (withToken && m.token) headers.Authorization = `Bearer ${m.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(m.url + apiPath, {
    method, headers, redirect: 'error',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(MACHINE_TIMEOUT_MS),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // not JSON
  }
  return { status: res.status, json };
}

function findMachine(req, res) {
  const id = req.params.id;
  const m = ID_RE.test(id) ? getMachines().find(x => x.id === id) : null;
  if (!m) res.status(404).json({ error: 'Machine not found.' });
  return m;
}

app.get('/api/machines', authMiddleware, (req, res) => {
  res.json(getMachines().map(publicMachine));
});

// Add a machine by address. It must answer like a webshell.
app.post('/api/machines', authMiddleware, async (req, res) => {
  const url = normalizeMachineUrl((req.body || {}).url);
  if (!url) return res.status(400).json({ error: 'Enter the address of a webshell, like https://mini.example.ts.net' });
  const self = [`${req.protocol}://${req.get('host')}`, `http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`];
  if (self.includes(url)) return res.status(400).json({ error: 'That is this machine; it is always in the list.' });
  const list = getMachines();
  if (list.some(m => m.url === url)) return res.status(400).json({ error: 'That machine is already added.' });
  if (list.length >= MAX_MACHINES) return res.status(400).json({ error: `At most ${MAX_MACHINES} machines.` });

  let status;
  try {
    status = await machineFetch({ url }, 'GET', '/api/setup-status', undefined, false);
  } catch {
    return res.status(400).json({ error: `Could not reach ${url} from this machine.` });
  }
  if (status.status !== 200 || !status.json || typeof status.json.setup_done !== 'boolean') {
    return res.status(400).json({ error: `${url} did not answer like a webshell.` });
  }
  const custom = cleanMachineName((req.body || {}).name);
  const m = {
    id: crypto.randomBytes(6).toString('hex'),
    url,
    name: custom || cleanMachineName(status.json.machine_name) || new URL(url).hostname,
    token: null,
    custom_name: !!custom,
  };
  const now = getMachines();
  if (now.some(x => x.url === url)) return res.status(400).json({ error: 'That machine is already added.' });
  now.push(m);
  saveMachines(now);
  res.json(publicMachine(m));
});

// Sign in to a machine with its own password. The password is passed on once
// and not kept; only the token the machine hands back is stored.
app.post('/api/machines/:id/login', authMiddleware, async (req, res) => {
  const m = findMachine(req, res);
  if (!m) return;
  const password = (req.body || {}).password;
  if (typeof password !== 'string' || !password) return res.status(400).json({ error: 'Password is required.' });
  let r;
  try {
    r = await machineFetch(m, 'POST', '/api/login', { password }, false);
  } catch {
    return res.status(502).json({ error: `Could not reach ${m.name}.` });
  }
  const token = r.json && r.json.token;
  if (r.status !== 200 || typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,200}$/.test(token)) {
    const msg = (r.json && typeof r.json.error === 'string' && r.json.error.slice(0, 200)) || `Sign-in failed (${r.status}).`;
    // Never 401 here: to the page that would mean its own sign-in to this machine ended.
    return res.status(r.status === 429 ? 429 : 400).json({ error: `${m.name}: ${msg}` });
  }
  let name = null;
  if (!m.custom_name) {
    try {
      const info = await machineFetch({ ...m, token }, 'GET', '/api/settings/machine');
      if (info.status === 200 && info.json) name = cleanMachineName(info.json.name);
    } catch {
      // an older webshell without a machine name: keep what we have
    }
  }
  const saved = updateMachine(m.id, x => { x.token = token; if (name) x.name = name; });
  if (!saved) return res.status(404).json({ error: 'Machine not found.' });
  res.json(publicMachine(saved));
});

// Remove a machine from the list, signing out of it first if we can.
app.delete('/api/machines/:id', authMiddleware, async (req, res) => {
  const m = findMachine(req, res);
  if (!m) return;
  if (m.token) {
    try {
      await machineFetch(m, 'POST', '/api/logout');
    } catch {
      // unreachable: its token simply expires
    }
  }
  saveMachines(getMachines().filter(x => x.id !== m.id));
  res.json({ ok: true });
});

// File links in a relayed terminal: the paths are on the other machine, so ask it.
// These never answer 401 (to the page that would mean its own sign-in ended).
app.post('/api/machines/:id/paths/resolve', authMiddleware, async (req, res) => {
  const m = findMachine(req, res);
  if (!m) return;
  const found = {};
  if (m.token) {
    try {
      const { session, candidates } = req.body || {};
      const r = await machineFetch(m, 'POST', '/api/paths/resolve', { session, candidates });
      if (r.status === 401) forgetMachineToken(m.id, m.token);
      const got = r.status === 200 && r.json && r.json.found;
      if (got && typeof got === 'object') {
        for (const [k, v] of Object.entries(got).slice(0, 200)) {
          if (!v || typeof v.path !== 'string' || !path.isAbsolute(v.path)) continue;
          found[k] = { path: v.path, name: path.basename(v.path), line: Number.isInteger(v.line) ? v.line : null };
        }
      }
    } catch {
      // unreachable, or an older webshell without this call: no links
    }
  }
  res.json({ found });
});

app.get('/api/machines/:id/files/read', authMiddleware, async (req, res) => {
  const m = findMachine(req, res);
  if (!m) return;
  if (typeof req.query.path !== 'string' || !req.query.path) return res.status(400).json({ error: 'path is required' });
  try {
    const r = await machineFetch(m, 'GET', `/api/files/read?path=${encodeURIComponent(req.query.path)}`);
    if (r.status === 401) forgetMachineToken(m.id, m.token);
    if (r.status === 401 || !r.json) return res.status(502).json({ error: `Could not read the file on ${m.name}.` });
    res.status(r.status).json(r.json);
  } catch {
    res.status(502).json({ error: `Could not reach ${m.name}.` });
  }
});

app.get('/api/machines/:id/files/download', authMiddleware, async (req, res) => {
  const m = findMachine(req, res);
  if (!m) return;
  if (typeof req.query.path !== 'string' || !req.query.path) return res.status(400).json({ error: 'path is required' });
  try {
    const r = await fetch(`${m.url}/api/files/download?path=${encodeURIComponent(req.query.path)}`, {
      headers: m.token ? { Authorization: `Bearer ${m.token}` } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(120 * 1000),
    });
    if (r.status === 401) forgetMachineToken(m.id, m.token);
    if (!r.ok || !r.body) return res.status(r.status === 404 ? 404 : 502).json({ error: `Could not download the file from ${m.name}.` });
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    const length = r.headers.get('content-length');
    if (length) res.setHeader('Content-Length', length);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(req.query.path))}`);
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  } catch {
    if (!res.headersSent) res.status(502).json({ error: `Could not reach ${m.name}.` });
  }
});

// status: ok | signed_out | unreachable | error
async function machineSessions(m) {
  const base = publicMachine(m);
  if (!m.token) return { ...base, status: 'signed_out', sessions: [] };
  let r;
  try {
    r = await machineFetch(m, 'GET', '/api/sessions');
  } catch {
    return { ...base, status: 'unreachable', sessions: [] };
  }
  if (r.status === 401) {
    forgetMachineToken(m.id, m.token);
    return { ...base, signed_in: false, status: 'signed_out', sessions: [] };
  }
  if (r.status !== 200 || !Array.isArray(r.json)) return { ...base, status: 'error', sessions: [] };
  return { ...base, status: 'ok', sessions: pickSessions(r.json) };
}

// Several open pages share one round of requests to the other machines.
let machinesInFlight = null;

// Every session on this machine and on each added machine.
app.get('/api/machines/sessions', authMiddleware, async (req, res) => {
  try {
    if (!machinesInFlight) {
      machinesInFlight = Promise.all(getMachines().map(machineSessions)).finally(() => { machinesInFlight = null; });
    }
    const remote = await machinesInFlight;
    const local = { id: null, local: true, name: machineNameInfo().name, url: null, signed_in: true, status: 'ok', sessions: allLocalSessions() };
    res.json({ machines: [local, ...remote] });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Failed to list machines' });
  }
});

// Relay one terminal to the same session on another machine. Messages pass
// through untouched in both directions, so that machine behaves exactly as if
// the browser had connected to it directly (including bringing an ended session back).
function relayToMachine(ws, machineId, tmuxName) {
  const m = ID_RE.test(machineId) ? getMachines().find(x => x.id === machineId) : null;
  if (!m || !tmuxName || !SESSION_RE.test(tmuxName)) {
    ws.close(1008, 'Invalid session');
    return;
  }
  const signInAgain = `Sign in to ${m.name} again`;
  if (!m.token) {
    ws.close(4502, signInAgain);
    return;
  }
  const remote = new WebSocket(machineWsUrl(m, tmuxName), { handshakeTimeout: MACHINE_TIMEOUT_MS, followRedirects: false });
  const pending = [];
  let done = false;
  const finish = (code, reason) => {
    if (done) return;
    done = true;
    try { remote.terminate(); } catch {}
    if (ws.readyState === 1) ws.close(code, reason);
  };

  ws.on('message', (data, isBinary) => {
    if (remote.readyState === WebSocket.OPEN) remote.send(data, { binary: isBinary });
    else if (pending.length < 200) pending.push([data, isBinary]);
  });
  remote.on('open', () => {
    for (const [data, isBinary] of pending) remote.send(data, { binary: isBinary });
    pending.length = 0;
  });
  remote.on('message', (data, isBinary) => {
    if (ws.readyState === 1) ws.send(data, { binary: isBinary });
  });
  remote.on('unexpected-response', (request, response) => {
    request.destroy();
    if (response.statusCode === 401) {
      forgetMachineToken(m.id, m.token);
      finish(4502, signInAgain);
    } else {
      finish(1013, 'Machine unavailable');
    }
  });
  remote.on('close', code => {
    if (code === 4401) {
      forgetMachineToken(m.id, m.token);
      finish(4502, signInAgain);
    } else {
      finish(1000, 'closed');
    }
  });
  remote.on('error', () => finish(1013, 'Machine unreachable'));

  const drop = () => {
    done = true;
    try { remote.terminate(); } catch {}
  };
  ws.on('close', drop);
  ws.on('error', drop);
}

app.post('/api/projects', authMiddleware, (req, res) => {
  const { name } = req.body || {};
  const directory = resolveDir((req.body || {}).directory);
  if (!name || !isValidName(name)) {
    return res.status(400).json({ error: 'Name can use letters, numbers, - and _ only (no spaces).' });
  }
  if (directory && !fs.existsSync(directory)) {
    return res.status(400).json({ error: `Folder not found: ${directory}` });
  }
  try {
    const result = db.prepare('INSERT INTO projects (name, directory) VALUES (?, ?)').run(name, directory || null);
    res.json({ id: result.lastInsertRowid, name, directory: directory || null });
  } catch {
    res.status(400).json({ error: 'Project already exists.' });
  }
});

app.put('/api/projects/:id', authMiddleware, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid project id.' });
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) return res.status(404).json({ error: 'Project not found.' });
  const raw = (req.body || {}).directory;
  if (raw !== undefined) {
    const directory = resolveDir(raw);
    if (directory && !fs.existsSync(directory)) {
      return res.status(400).json({ error: `Folder not found: ${directory}` });
    }
    db.prepare('UPDATE projects SET directory = ? WHERE id = ?').run(directory || null, id);
  }
  res.json({ ok: true });
});

app.delete('/api/projects/:id', authMiddleware, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid project id.' });

  // Kill all tmux sessions for this project
  const sessions = db.prepare('SELECT tmux_name FROM sessions WHERE project_id = ?').all(id);
  for (const s of sessions) {
    killTmuxSession(s.tmux_name);
  }
  dropLabels(sessions.map(s => s.tmux_name));

  const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  if (result.changes === 0) return res.status(404).json({ error: 'Project not found.' });
  res.json({ ok: true });
});

// --- Sessions API (project-scoped) ---

app.get('/api/projects/:id/sessions', authMiddleware, (req, res) => {
  const projectId = parseInt(req.params.id, 10);
  if (isNaN(projectId)) return res.status(400).json({ error: 'Invalid project id.' });

  const sessions = db.prepare(
    'SELECT id, name, tmux_name, created_at, was_claude FROM sessions WHERE project_id = ? ORDER BY created_at DESC'
  ).all(projectId);

  res.json(enrichSessions(sessions));
});

app.post('/api/projects/:id/sessions', authMiddleware, (req, res) => {
  const projectId = parseInt(req.params.id, 10);
  if (isNaN(projectId)) return res.status(400).json({ error: 'Invalid project id.' });

  const project = db.prepare('SELECT name, directory FROM projects WHERE id = ?').get(projectId);
  if (!project) return res.status(404).json({ error: 'Project not found.' });

  const name = req.body.name || `s-${Date.now()}`;
  if (!isValidName(name)) {
    return res.status(400).json({ error: 'Invalid name. Use alphanumeric, dash, underscore only.' });
  }

  const tmuxName = `${project.name}--${name}`;
  const cwd = project.directory || HOME_DIR;

  try {
    const result = db.prepare(
      'INSERT INTO sessions (project_id, name, tmux_name) VALUES (?, ?, ?)'
    ).run(projectId, name, tmuxName);

    execFileSync('tmux', ['new-session', '-d', '-s', tmuxName, '-c', cwd], { timeout: 5000, stdio: 'ignore' });
    res.json({ id: result.lastInsertRowid, name, tmux_name: tmuxName });
  } catch (e) {
    // Clean up DB row if tmux failed
    db.prepare('DELETE FROM sessions WHERE tmux_name = ?').run(tmuxName);
    res.status(400).json({ error: 'Session already exists or failed to create.' });
  }
});

app.delete('/api/sessions/:id', authMiddleware, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid session id.' });

  const session = db.prepare('SELECT tmux_name FROM sessions WHERE id = ?').get(id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });

  killTmuxSession(session.tmux_name);
  dropLabels([session.tmux_name]);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  res.json({ ok: true });
});

// --- File links in the terminal (see lib/paths.js) ---
// The terminal page sends the path-looking words on screen; the answer lists the
// ones that are existing files, so only those become links.

let liveSnapshot = { at: 0, map: new Map() };
function liveSessionsCached() {
  if (Date.now() - liveSnapshot.at > 5000) liveSnapshot = { at: Date.now(), map: snapshotLiveSessions() };
  return liveSnapshot.map;
}

// Folders a session is working in, most specific first: where its program
// (Claude Code, or the shell) is now, where it was last seen, its project's folder.
function sessionBases(tmuxName) {
  const live = liveSessionsCached().get(tmuxName);
  const row = sessionRowForRevive(tmuxName);
  return [live && live.cwd, row && row.last_cwd, row && row.directory].filter(Boolean);
}

app.post('/api/paths/resolve', authMiddleware, async (req, res) => {
  const { session, candidates } = req.body || {};
  if (typeof session !== 'string' || !TMUX_NAME_RE.test(session)) return res.status(400).json({ error: 'Invalid session name.' });
  if (!Array.isArray(candidates)) return res.status(400).json({ error: 'candidates must be a list.' });
  try {
    res.json({ found: await resolveCandidates(candidates.filter(c => typeof c === 'string'), sessionBases(session)) });
  } catch {
    res.json({ found: {} });
  }
});

// --- Files API ---

const upload = multer({ dest: path.join(DATA_DIR, 'uploads_tmp'), limits: { fileSize: 100 * 1024 * 1024 } });

function safePath(base, rel) {
  const resolved = path.resolve(base, rel || '');
  if (!resolved.startsWith(base)) return null;
  return resolved;
}

app.get('/api/files', authMiddleware, (req, res) => {
  const dir = req.query.dir;
  if (!dir) return res.status(400).json({ error: 'dir is required' });
  try {
    const resolved = path.resolve(dir);
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const items = [];
    for (const e of entries) {
      if (e.name.startsWith('.')) continue; // skip hidden by default
      try {
        const fullPath = path.join(resolved, e.name);
        const stat = fs.statSync(fullPath);
        items.push({
          name: e.name,
          type: e.isDirectory() ? 'dir' : 'file',
          size: e.isDirectory() ? null : stat.size,
          modified: Math.floor(stat.mtimeMs / 1000),
        });
      } catch { /* skip inaccessible */ }
    }
    // Sort: dirs first, then files, alphabetical
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    res.json({ path: resolved, items, showHidden: false });
  } catch (e) {
    res.status(400).json({ error: 'Cannot read directory.' });
  }
});

app.get('/api/files/read', authMiddleware, (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path is required' });
  try {
    const resolved = path.resolve(filePath);
    const stat = fs.statSync(resolved);
    if (stat.size > 2 * 1024 * 1024) {
      return res.status(413).json({ error: 'File too large to preview (>2MB). Use download.' });
    }
    // Check if binary
    const buf = Buffer.alloc(512);
    const fd = fs.openSync(resolved, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    let isBinary = false;
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) { isBinary = true; break; }
    }
    if (isBinary) {
      return res.json({ binary: true, size: stat.size });
    }
    const content = fs.readFileSync(resolved, 'utf8');
    res.json({ content, size: stat.size });
  } catch {
    res.status(400).json({ error: 'Cannot read file.' });
  }
});

// The client fetches with the Authorization header and builds a blob URL,
// so the token never appears in a URL, server log or browser history.
app.get('/api/files/download', authMiddleware, (req, res) => {
  const filePath = req.query.path;
  if (!filePath) return res.status(400).json({ error: 'path is required' });
  try {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      return res.status(404).json({ error: 'File not found.' });
    }
    res.download(resolved);
  } catch {
    res.status(400).json({ error: 'Cannot download file.' });
  }
});

app.post('/api/files/upload', authMiddleware, upload.array('files', 20), (req, res) => {
  const targetDir = req.body.dir;
  if (!targetDir) {
    // Clean up temp files
    (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch {} });
    return res.status(400).json({ error: 'dir is required' });
  }
  try {
    const resolved = path.resolve(targetDir);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch {} });
      return res.status(400).json({ error: 'Target directory does not exist.' });
    }
    const uploaded = [];
    for (const f of (req.files || [])) {
      const dest = path.join(resolved, f.originalname);
      fs.renameSync(f.path, dest);
      uploaded.push(f.originalname);
    }
    res.json({ ok: true, uploaded });
  } catch (e) {
    (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch {} });
    res.status(500).json({ error: 'Upload failed.' });
  }
});

// --- WebSocket terminal ---

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }

  const token = url.searchParams.get('token');
  if (!token || !tokens.has(token)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.authToken = token;
    wss.emit('connection', ws, req);
  });
});

// Close open terminals whose token has expired or whose password changed
// (password-file mode: editing the file signs every open terminal out).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!tokens.has(ws.authToken)) ws.close(4401, 'Signed out');
  }
}, 15 * 1000).unref();

// Spawn a pty attached to a tmux target and wire it to the WebSocket.
// onExit is called when the pty exits (defaults to closing the WS normally).
function bridgePty(ws, target, onExit) {
  const term = pty.spawn('tmux', ['attach-session', '-t', target], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: HOME_DIR,
    env: { ...process.env, TERM: 'xterm-256color' },
  });


  term.onData((data) => {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'output', data }));
    }
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'ping') {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong' }));
      } else if (msg.type === 'input') {
        term.write(msg.data);
      } else if (msg.type === 'resize' && msg.cols > 0 && msg.rows > 0) {
        term.resize(Math.min(msg.cols, 500), Math.min(msg.rows, 200));
      }
    } catch {
      // ignore malformed messages
    }
  });

  const cleanup = () => {
    try { term.kill(); } catch {}
  };

  ws.on('close', cleanup);
  ws.on('error', cleanup);
  term.onExit(() => {
    if (onExit) return onExit();
    if (ws.readyState === 1) ws.close();
  });
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const tmuxName = url.searchParams.get('session');

  // A session on another machine: relay to that machine's own terminal socket.
  const machineId = url.searchParams.get('machine');
  if (machineId) {
    relayToMachine(ws, machineId, tmuxName);
    return;
  }

  // Attach-only mode: attach to an existing tmux session by exact name, never create
  if (url.searchParams.get('attach') === '1') {
    if (!tmuxName || !/^[A-Za-z0-9_-]{1,100}$/.test(tmuxName)) {
      ws.close(1008, 'Invalid session');
      return;
    }
    if (!tmuxHasSession(tmuxName)) {
      // One of ours that ended (for example in a restart): bring it back.
      // Any other name is only ever attached to, never created.
      const row = sessionRowForRevive(tmuxName);
      if (!row) {
        ws.close(4404, 'session not found');
        return;
      }
      try {
        reviveTmuxSession(tmuxName, row);
      } catch {
        ws.close(1011, 'Failed to create session');
        return;
      }
    }
    bridgePty(ws, '=' + tmuxName, () => {
      if (ws.readyState !== 1) return;
      if (!tmuxHasSession(tmuxName)) ws.close(4404, 'session ended');
      else ws.close();
    });
    return;
  }

  // Validate: tmux_name format is "project--session", allow double dash
  if (!tmuxName || !/^[a-zA-Z0-9_-]{1,50}--[a-zA-Z0-9_-]{1,50}$/.test(tmuxName)) {
    ws.close(1008, 'Invalid session');
    return;
  }

  // Ensure tmux session exists; one that ended comes back where it left off
  if (!tmuxHasSession(tmuxName)) {
    try {
      reviveTmuxSession(tmuxName, sessionRowForRevive(tmuxName));
    } catch {
      ws.close(1011, 'Failed to create session');
      return;
    }
  }

  bridgePty(ws, tmuxName);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Terminal server running on http://127.0.0.1:${PORT}`);
});
