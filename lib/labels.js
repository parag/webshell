// Session nicknames: a free-text name shown in place of a session's own name on
// every page (home, recent, sidebar, terminal header, grid). Useful for tagging
// what each session is working on. The tmux session itself is never renamed.

const LABEL_MAX = 60;
// tmux session names webshell will address.
const TMUX_NAME_RE = /^[A-Za-z0-9_-]{1,100}$/;

// What the user typed, made safe to store and show: one line, no control
// characters, at most LABEL_MAX characters. '' means "no nickname".
function cleanLabel(raw) {
  if (typeof raw !== 'string') return '';
  const oneLine = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(oneLine).slice(0, LABEL_MAX).join('').trim();
}

// Parse the stored JSON into { [tmuxName]: nickname }, dropping anything malformed.
function parseLabels(json) {
  let o;
  try {
    o = JSON.parse(json || '{}');
  } catch {
    return {};
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  const out = {};
  for (const [name, value] of Object.entries(o)) {
    const label = cleanLabel(value);
    if (TMUX_NAME_RE.test(name) && label) out[name] = label;
  }
  return out;
}

module.exports = { cleanLabel, parseLabels, LABEL_MAX, TMUX_NAME_RE };
