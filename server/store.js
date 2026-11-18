// What FSP keeps: the claim (which Plex server, and its owner) and the sessions. In a
// SQLite file in DATA_DIR (fsp.db, built into Node, nothing to set up), or Postgres when
// DATABASE_URL_FILE (a Docker secret) or DATABASE_URL is set; one code path (sql.js).
//
// Sessions hold Plex tokens, so each is stored sealed (AES-256-GCM) with a key that never
// goes in the database (FSP_SECRET_KEY_FILE, or DATA_DIR/secret.key, made on first start),
// under the SHA-256 of its cookie, never the cookie itself. Both are served from memory;
// what changed is written a moment later.
//
// Car notes, car checks and probe reports stay files in DATA_DIR/probe-reports (logs for
// the owner's Car check page). The first start imports an older version's state.json and
// sessions.json and renames them *.imported.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { databaseUrl, openDatabase } = require('./sql');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash text PRIMARY KEY,
  expires bigint NOT NULL,
  sealed text NOT NULL
);
CREATE TABLE IF NOT EXISTS loudness (
  key text PRIMARY KEY,
  lufs double precision,
  at bigint NOT NULL
);
`;

// ---------- small JSON files (aliases, reports) ----------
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

// ---------- sealing ----------
function loadKey() {
  const parse = (v) => {
    const s = String(v).trim();
    const b = /^[0-9a-f]{64}$/i.test(s) ? Buffer.from(s, 'hex') : Buffer.from(s, 'base64');
    if (b.length !== 32) throw new Error('FSP_SECRET_KEY_FILE must hold 32 bytes (64 hex characters or base64)');
    return b;
  };
  if (process.env.FSP_SECRET_KEY_FILE) return parse(fs.readFileSync(process.env.FSP_SECRET_KEY_FILE, 'utf8'));
  const file = path.join(DATA_DIR, 'secret.key');
  try { return parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString('hex'), { mode: 0o600, flag: 'wx' });
  return key;
}
let key = null;
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')}`;
}
function unseal(text) {
  const raw = Buffer.from(String(text).slice(3), 'base64url');
  const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
}

/** The key a session is kept under: SHA-256 of its cookie. */
const sessionKey = (sid) => crypto.createHash('sha256').update(String(sid)).digest('hex');

// ---------- the database ----------
// state: { clientId, owner: {id, uuid, username}, machineId, claimedAt }
const state = {};
const sessions = {}; // sessionKey(sid) -> { userId, username, thumb, isOwner, authToken, serverToken, created, checked, exp }
let db = null;

// Writes go one after another, so a later change never lands before an earlier one.
let chain = Promise.resolve();
const serial = (fn) => {
  const run = chain.then(fn, fn);
  chain = run.catch((e) => console.error(`[store] couldn't save: ${e.message}`));
  return run;
};

function importFile(name) {
  const file = path.join(DATA_DIR, name);
  if (!fs.existsSync(file)) return null;
  const data = read(name, null);
  return data && { data, done: () => fs.renameSync(file, `${file}.imported`) };
}

// Before anything else (server start).
async function init() {
  key = loadKey();
  db = await openDatabase({ url: databaseUrl(), file: path.join(DATA_DIR, 'fsp.db'), schema: SCHEMA });
  const { rows } = await db.query("SELECT value FROM settings WHERE key = 'state'");
  if (rows.length) Object.assign(state, rows[0].value);
  else {
    const old = importFile('state.json');
    if (old) Object.assign(state, old.data);
    if (!state.clientId) state.clientId = 'fsp-' + crypto.randomUUID();
    await saveState();
    if (old) { old.done(); console.log('[store] moved state.json into the database'); }
  }
  const saved = await db.query('SELECT hash, sealed FROM sessions WHERE expires > $1', [Date.now()]);
  for (const r of saved.rows) {
    try { sessions[r.hash] = unseal(r.sealed); } catch (e) { console.warn(`[store] a session couldn't be opened (${e.message}); dropped`); }
  }
  for (const [k, s] of Object.entries(sessions)) written.set(k, JSON.stringify(s));
  if (!saved.rows.length) {
    const old = importFile('sessions.json');
    if (old) {
      for (const [sid, s] of Object.entries(old.data)) if (s && s.exp > Date.now()) sessions[sessionKey(sid)] = s;
      await writeSessions();
      old.done();
      console.log(`[store] moved ${Object.keys(sessions).length} sessions from sessions.json into the database`);
    }
  }
  await db.query('DELETE FROM sessions WHERE expires <= $1', [Date.now()]);
  return db.kind;
}

function saveState() {
  const value = { ...state };
  return serial(() => db.query("INSERT INTO settings (key, value) VALUES ('state', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [value]));
}

// Only the sessions that changed (or went) since the last write.
const written = new Map(); // sessionKey -> JSON last written
function writeSessions() {
  return serial(async () => {
    const changes = [];
    for (const [k, s] of Object.entries(sessions)) {
      const json = JSON.stringify(s);
      if (written.get(k) !== json) changes.push([k, s, json]);
    }
    for (const k of written.keys()) if (!(k in sessions)) changes.push([k, null, null]);
    if (!changes.length) return;
    await db.transaction(async (q) => {
      for (const [k, s] of changes) {
        if (s) await q('INSERT INTO sessions (hash, expires, sealed) VALUES ($1, $2, $3) ON CONFLICT (hash) DO UPDATE SET expires = $2, sealed = $3', [k, s.exp, seal(s)]);
        else await q('DELETE FROM sessions WHERE hash = $1', [k]);
      }
    });
    for (const [k, , json] of changes) { if (json) written.set(k, json); else written.delete(k); }
  });
}
let saveTimer = null;
function saveSessions() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void writeSessions(), 500);
}
/** Writes what's left, now (shutdown). */
async function flush() {
  clearTimeout(saveTimer);
  await writeSessions();
  await chain;
}

// Car notes, car checks and probe reports, one file each, for the owner's Car check page.
const REPORTS_DIR = path.join(DATA_DIR, 'probe-reports');
function saveReport(kind, report) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORTS_DIR, `${kind}-${Date.now()}.json`), JSON.stringify(report, null, 2), { mode: 0o600 });
}

module.exports = {
  DATA_DIR, REPORTS_DIR, read, write, init, flush,
  state, saveState, sessions, sessionKey, saveSessions,
  saveReport,
  db: () => db,
  get kind() { return db?.kind; },
};
