// What a session needs to come back after the machine restarts.
//
// tmux keeps sessions in memory, so a reboot ends all of them. While a session is
// alive we note where it was working and whether it was running Claude Code (and
// which conversation). When a dead session is opened again, the server recreates
// it in that folder and, if it was a Claude session, resumes that conversation.
//
// Like session-info.js this shells out with execFileSync (no shell) and fails
// soft: with tmux or ps unavailable, callers get an empty Map.

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseProcessTable, isClaudeArgs } = require('./session-info');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Claude Code writes one <pid>.json per running session here (sessionId, cwd).
const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 });
}

// One entry per tmux session: pid and folder of the active pane of the active window.
function parseLivePanes(output) {
  const map = new Map();
  for (const line of String(output).split('\n')) {
    if (!line) continue;
    const [name, winActive, paneActive, panePid, command, ...cwd] = line.split('\t');
    if ((winActive === '1' && paneActive === '1') || !map.has(name)) {
      map.set(name, { panePid: parseInt(panePid, 10) || null, command, cwd: cwd.join('\t') || null });
    }
  }
  return map;
}

// The first Claude Code process under rootPid, as { pid, args }, or null.
function findClaudeDescendant(children, rootPid) {
  if (!rootPid) return null;
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const c of children.get(pid) || []) {
      if (isClaudeArgs(c.args)) return c;
      stack.push(c.pid);
    }
  }
  return null;
}

// Conversation id from the command line: --resume <id>, -r <id>, --session-id <id>.
function sessionIdFromArgs(args) {
  const m = String(args).match(/(?:^|\s)(?:--resume|-r|--session-id)(?:=|\s+)([0-9a-fA-F-]{36})(?=\s|$)/);
  return m && UUID_RE.test(m[1]) ? m[1].toLowerCase() : null;
}

// { sessionId, cwd } from Claude Code's own record of a running process, or null.
// This follows the live conversation (it changes after /clear), so it is preferred
// over the command line.
function readClaudePidFile(pid, dir = CLAUDE_SESSIONS_DIR) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, `${pid}.json`), 'utf8'));
    if (d.pid !== pid || !UUID_RE.test(d.sessionId || '')) return null;
    return { sessionId: d.sessionId.toLowerCase(), cwd: typeof d.cwd === 'string' && d.cwd ? d.cwd : null };
  } catch {
    return null;
  }
}

// What to remember about one live pane.
function describePane(pane, children, sessionsDir) {
  const proc = findClaudeDescendant(children, pane.panePid);
  const isClaude = !!proc || pane.command === 'claude';
  const rec = proc ? readClaudePidFile(proc.pid, sessionsDir) : null;
  return {
    isClaude,
    claudeSessionId: (rec && rec.sessionId) || (proc ? sessionIdFromArgs(proc.args) : null),
    // Claude must be resumed from the folder it was started in.
    cwd: (rec && rec.cwd) || pane.cwd || null,
  };
}

// tmuxName -> { isClaude, claudeSessionId, cwd } for every live tmux session.
function snapshotLiveSessions() {
  let panes;
  let children;
  try {
    panes = parseLivePanes(run('tmux', ['list-panes', '-a', '-F',
      '#{session_name}\t#{window_active}\t#{pane_active}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}']));
    children = parseProcessTable(run('ps', ['-A', '-o', 'pid=,ppid=,args=']));
  } catch {
    return new Map();
  }
  const out = new Map();
  for (const [name, pane] of panes) out.set(name, describePane(pane, children));
  return out;
}

// The line typed into a recreated session, or null to leave it at a shell prompt.
function reviveCommand(row) {
  if (!row || !row.was_claude) return null;
  return UUID_RE.test(row.claude_session_id || '') ? `claude --resume ${row.claude_session_id}` : 'claude --continue';
}

// First candidate that is an existing folder.
function pickDir(candidates) {
  for (const d of candidates) {
    if (!d) continue;
    try {
      if (fs.statSync(d).isDirectory()) return d;
    } catch {
      // gone since we recorded it
    }
  }
  return os.homedir();
}

module.exports = {
  snapshotLiveSessions, reviveCommand, pickDir,
  parseLivePanes, findClaudeDescendant, sessionIdFromArgs, readClaudePidFile, describePane,
};
