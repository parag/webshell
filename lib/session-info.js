// Live details about tmux sessions for the home page: when each one last printed
// something, whether it is running Claude Code (and whether Claude is busy), and
// the last few meaningful lines on its screen.
//
// Everything here shells out with execFileSync (no shell) and fails soft: if tmux
// or ps is unavailable, callers get an empty Map and the page still renders.

const { execFileSync } = require('child_process');
const path = require('path');

const PREVIEW_LINES = 5;
// How much of the end of the (normalized) screen text decides whether it changed.
const CONTENT_TAIL = 300;
// Claude's status footer under its input box is a line or two; more than this
// below the box means newer output, so that box is an old frame, not the live UI.
const CLAUDE_FOOTER_MAX = 4;
const PREVIEW_LINE_MAX = 200;
// A horizontal rule as drawn by Claude Code above and below its input box. For a
// named session the top rule carries the name near its right end:
// "──────────────── Zerodha Onboarding ─".
const RULE_RE = /^\s*[─━]{20,}(?: \S.{0,100}? [─━]+)?\s*$/;

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 });
}

// One entry per tmux session: attached, latest window activity (epoch seconds),
// and the active pane of the active window (id, pid, current command).
function parsePanes(output) {
  const map = new Map();
  for (const line of String(output).split('\n')) {
    if (!line) continue;
    const [name, attached, activity, winActive, paneActive, paneId, panePid, ...cmd] = line.split('\t');
    const e = map.get(name) || { attached: false, activity: 0, paneId: null, panePid: null, command: '' };
    e.attached = e.attached || parseInt(attached, 10) > 0;
    e.activity = Math.max(e.activity, parseInt(activity, 10) || 0);
    if ((winActive === '1' && paneActive === '1') || !e.paneId) {
      e.paneId = paneId;
      e.panePid = parseInt(panePid, 10) || null;
      e.command = cmd.join('\t');
    }
    map.set(name, e);
  }
  return map;
}

function listPanes() {
  try {
    return parsePanes(run('tmux', ['list-panes', '-a', '-F',
      '#{session_name}\t#{session_attached}\t#{window_activity}\t#{window_active}\t#{pane_active}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}']));
  } catch {
    return new Map();
  }
}

// ppid -> [{ pid, args }]
function parseProcessTable(output) {
  const children = new Map();
  for (const line of String(output).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const ppid = parseInt(m[2], 10);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push({ pid: parseInt(m[1], 10), args: m[3] });
  }
  return children;
}

function processTable() {
  try {
    return parseProcessTable(run('ps', ['-A', '-o', 'pid=,ppid=,args=']));
  } catch {
    return new Map();
  }
}

function isClaudeArgs(args) {
  const first = String(args).trim().split(/\s+/)[0] || '';
  return path.basename(first) === 'claude' || /@anthropic-ai\/claude-code\b/.test(args);
}

// Is any process under rootPid (inclusive of its descendants) Claude Code?
function hasClaudeDescendant(children, rootPid) {
  if (!rootPid) return false;
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const c of children.get(pid) || []) {
      if (isClaudeArgs(c.args)) return true;
      stack.push(c.pid);
    }
  }
  return false;
}

// Turn a captured screen into a short preview. For Claude Code the input box and
// status bar at the bottom are cut off (they look the same on every screen); what
// is left is the conversation. Returns { lines, claudeScreen, claudeBusy }.
function summarizeScreen(text) {
  const lines = String(text).split('\n').map(l => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();

  // Claude's layout: ... content ... RULE, input line(s), RULE, status footer.
  // Look for the last two rules near the bottom of the screen.
  const rules = [];
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15) && rules.length < 2; i--) {
    if (RULE_RE.test(lines[i])) rules.push(i);
  }
  let body = lines;
  let claudeScreen = false;
  let claudeBusy = false;
  if (rules.length === 2) {
    const [lower, upper] = rules; // lower = bottom rule, upper = top rule
    const input = lines.slice(upper + 1, lower);
    const footerLines = lines.slice(lower + 1);
    const footer = footerLines.join('\n');
    if (input.some(l => /^\s*[❯>]/.test(l)) && footerLines.filter(l => l.trim()).length <= CLAUDE_FOOTER_MAX) {
      claudeScreen = true;
      claudeBusy = /esc to interrupt/i.test(footer) || lines.slice(Math.max(0, upper - 4), upper).some(l => /esc to interrupt/i.test(l));
      body = lines.slice(0, upper);
    }
  }

  const kept = body.filter(l => l.trim() && !RULE_RE.test(l));
  const preview = kept
    .slice(-PREVIEW_LINES)
    .map(l => (l.length > PREVIEW_LINE_MAX ? l.slice(0, PREVIEW_LINE_MAX) + '…' : l));
  return { lines: preview, claudeScreen, claudeBusy, text: contentText(kept) };
}

// What the screen says, ignoring how it is laid out: all whitespace and
// box-drawing characters removed, last 2 x CONTENT_TAIL characters kept.
function contentText(lines) {
  return lines.join('').replace(/[\s\u2500-\u257f]/g, '').slice(-2 * CONTENT_TAIL);
}

// Did the screen's text change? Resizing a window (opening it in the grid or
// another terminal) makes programs like Claude Code redraw and re-wrap the same
// text, and tmux counts that as activity. Re-wrapping only moves whitespace, which
// contentText drops; a shorter window shows less of the top but the same bottom.
// So compare the ends, over as much as both captures have. New output, or a
// ticking "working… (12s)" counter, changes the end.
function sameContent(a, b) {
  if (a === b) return true;
  const k = Math.min(CONTENT_TAIL, a.length, b.length);
  if (k < 20) return false; // too little text to judge by its end
  return a.slice(-k) === b.slice(-k);
}

function capturePane(paneId) {
  if (!paneId) return '';
  try {
    // -J joins wrapped lines; plain text (no -e), visible screen only. (Scrollback
    // would differ after a redraw: some programs push the old frame into it.)
    return run('tmux', ['capture-pane', '-p', '-J', '-t', paneId]);
  } catch {
    return '';
  }
}

// --- When did each session's text last change? ---
// tmuxName -> { text, changedAt }. A session seen for the first time (e.g. after
// the server starts) takes tmux's own activity time as its starting point.
const contentSeen = new Map();

function noteContent(name, text, tmuxActivity, now) {
  const e = contentSeen.get(name);
  if (!e) {
    const start = { text, changedAt: Math.min(tmuxActivity || now, now) };
    contentSeen.set(name, start);
    return start.changedAt;
  }
  if (!sameContent(e.text, text)) e.changedAt = now;
  e.text = text;
  return e.changedAt;
}

// Capture every live session once and update contentSeen. Run on a timer so the
// time is right even when nobody has the home page open.
function sampleAll() {
  const panes = listPanes();
  const now = Math.floor(Date.now() / 1000);
  for (const name of contentSeen.keys()) if (!panes.has(name)) contentSeen.delete(name);
  for (const [name, p] of panes) {
    noteContent(name, summarizeScreen(capturePane(p.paneId)).text, p.activity, now);
  }
}

let sampler = null;
function startActivityTracker(intervalMs = 10 * 1000) {
  if (sampler) return;
  const tick = () => { try { sampleAll(); } catch {} };
  tick();
  sampler = setInterval(tick, intervalMs);
  sampler.unref();
}

// tmuxName -> { attached, activity, idle, command, isClaude, claudeBusy, preview }
// Pass only the names you need previews for; capture-pane runs once per name.
function getSessionInfo(names) {
  const panes = listPanes();
  const procs = processTable();
  const now = Math.floor(Date.now() / 1000);
  const out = new Map();
  for (const name of names) {
    const p = panes.get(name);
    if (!p) continue;
    const screen = summarizeScreen(capturePane(p.paneId));
    const isClaude = p.command === 'claude' || hasClaudeDescendant(procs, p.panePid) || screen.claudeScreen;
    const activity = noteContent(name, screen.text, p.activity, now);
    out.set(name, {
      attached: p.attached,
      activity,
      idle: activity ? Math.max(0, now - activity) : null,
      command: p.command,
      isClaude,
      claudeBusy: isClaude && screen.claudeBusy,
      preview: screen.lines,
    });
  }
  return out;
}

// When each session's text last changed, without capturing screens (cheap): the
// tracker's time where it has one, else tmux's activity time.
function getActivityMap() {
  const m = new Map();
  for (const [name, p] of listPanes()) {
    const e = contentSeen.get(name);
    m.set(name, e ? e.changedAt : p.activity);
  }
  return m;
}

module.exports = {
  getSessionInfo, getActivityMap, startActivityTracker,
  parsePanes, parseProcessTable, isClaudeArgs, hasClaudeDescendant, summarizeScreen,
  contentText, sameContent, noteContent,
};
