// The store: the claim and sessions in the database (SQLite by default; Postgres with
// TEST_DATABASE_URL set to an empty, throwaway database), sessions sealed. store.js is
// one per process, so each step runs in its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const STORE = path.join(__dirname, '..', 'server', 'store.js');

function run(dataDir, code) {
  const env = { ...process.env, DATA_DIR: dataDir };
  delete env.DATABASE_URL_FILE;
  if (process.env.TEST_DATABASE_URL) env.DATABASE_URL = process.env.TEST_DATABASE_URL; else delete env.DATABASE_URL;
  const script = `const store = require(${JSON.stringify(STORE)}); (async () => { await store.init(); ${code}; await store.flush(); process.exit(0); })().catch((e) => { console.error(e); process.exit(1); });`;
  return execFileSync(process.execPath, ['-e', script], { env, encoding: 'utf8' }).trim();
}

test(`${process.env.TEST_DATABASE_URL ? 'Postgres' : 'SQLite'}: sessions are sealed, survive a restart, and old files move in once`, async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fsp-store-'));
  fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ clientId: 'fsp-old', owner: { id: 1, username: 'owner' }, machineId: 'm1' }));
  fs.writeFileSync(path.join(d, 'sessions.json'), JSON.stringify({
    'cookie-one': { userId: 1, username: 'owner', authToken: 'PLEX-SECRET-TOKEN', serverToken: 'SERVER-TOKEN', exp: Date.now() + 86_400_000 },
    'cookie-old': { userId: 2, username: 'gone', authToken: 'x', serverToken: 'y', exp: Date.now() - 1000 },
  }));
  run(d, '');
  assert.ok(fs.existsSync(path.join(d, 'state.json.imported')));
  assert.ok(fs.existsSync(path.join(d, 'sessions.json.imported')));

  // A restart: the claim and the live session are back; the expired one isn't.
  const out = JSON.parse(run(d, `
    const s = store.sessions[store.sessionKey('cookie-one')];
    store.sessions[store.sessionKey('cookie-two')] = { userId: 3, username: 'new', authToken: 'T2', serverToken: 'S2', exp: Date.now() + 86_400_000 };
    store.saveSessions();
    console.log(JSON.stringify({ state: store.state, one: s && s.authToken, n: Object.keys(store.sessions).length }))`));
  assert.equal(out.state.clientId, 'fsp-old');
  assert.equal(out.state.owner.username, 'owner');
  assert.equal(out.one, 'PLEX-SECRET-TOKEN');
  assert.equal(out.n, 2);
  const again = JSON.parse(run(d, "console.log(JSON.stringify(Object.values(store.sessions).map((s) => s.username).sort()))"));
  assert.deepEqual(again, ['new', 'owner']);

  // What's stored: hashes of the cookies, and no token in the clear.
  if (!process.env.TEST_DATABASE_URL) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(d, 'fsp.db'), { readOnly: true });
    const rows = db.prepare('SELECT hash, sealed FROM sessions').all();
    db.close();
    assert.equal(rows.length, 2);
    const all = JSON.stringify(rows);
    assert.ok(!all.includes('PLEX-SECRET-TOKEN') && !all.includes('cookie-one'));
    assert.ok(fs.existsSync(path.join(d, 'secret.key')));
  }
});
