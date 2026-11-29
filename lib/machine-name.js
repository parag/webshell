// The name this machine shows in the browser tab ("MacMini - Terminal"), so tabs
// for different machines can be told apart. Set in Settings; until then it is the
// computer's own name.

const { execFileSync } = require('child_process');
const os = require('os');

const MAX_LEN = 40;

// What the user typed, made safe to store and show: one line, no control
// characters, at most MAX_LEN characters. '' means "use the default".
function cleanMachineName(raw) {
  if (typeof raw !== 'string') return '';
  const oneLine = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(oneLine).slice(0, MAX_LEN).join('').trim();
}

// "Parags-Mac-mini.local" -> "Parags-Mac-mini"
function defaultMachineName(hostname) {
  const first = String(hostname || '').split('.')[0];
  return cleanMachineName(first) || 'webshell';
}

// The computer's own name. On macOS that is the name from System Settings
// ("Parag's Mac mini"); the host name there is often just "Mac".
function systemMachineName() {
  if (process.platform === 'darwin') {
    try {
      const name = cleanMachineName(execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
      if (name) return name;
    } catch {
      // fall through to the host name
    }
  }
  return defaultMachineName(os.hostname());
}

module.exports = { cleanMachineName, defaultMachineName, systemMachineName, MAX_LEN };
