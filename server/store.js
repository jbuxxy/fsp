// Tiny JSON-file persistence for the claim (state.json) and sessions (sessions.json).
// Both hold Plex tokens, so files are written 0600 and swapped in atomically.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

function read(name, fallback) {
  const file = path.join(DATA_DIR, name);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[store] could not read ${file}: ${e.message}`);
    return fallback;
  }
}

function write(name, obj) {
  const file = path.join(DATA_DIR, name);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// state: { clientId, owner: {id, uuid, username}, machineId, claimedAt }
const state = read('state.json', {});
if (!state.clientId) {
  state.clientId = 'fsp-' + crypto.randomUUID();
  write('state.json', state);
}

function saveState() {
  write('state.json', state);
}

// Car notes, car checks and probe reports, one file each, for the owner's Car check page.
const REPORTS_DIR = path.join(DATA_DIR, 'probe-reports');
function saveReport(kind, report) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORTS_DIR, `${kind}-${Date.now()}.json`), JSON.stringify(report, null, 2), { mode: 0o600 });
}

module.exports = { DATA_DIR, REPORTS_DIR, read, write, state, saveState, saveReport };
