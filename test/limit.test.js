// Streams per person, across FSP and Plex's own apps (server/limit.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakePlex, startFsp } = require('./helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const app = (user, id, product = 'Plex for Roku') => ({ User: { id: String(user) }, Player: { machineIdentifier: id, title: id, product }, Session: { id: `s-${id}` } });
async function setup(t, env = {}) {
  const plex = await fakePlex();
  const srv = await startFsp(plex, { env });
  t.after(async () => { await srv.stop(); await plex.close(); });
  const watch = (dev, who = 'friend') => fetch(`${srv.base}/api/video?id=10&q=480&codec=h264&offset=0&device=${dev}&dname=Tesla`, { headers: { cookie: srv.cookie[who] } });
  return { plex, srv, watch };
}

test('a third stream is refused, naming the other two; fewer, a seek and other people are not', async (t) => {
  const { plex, srv, watch } = await setup(t);
  plex.playing = [app(2, 'roku-1')];
  const ok = await watch('carone0001');
  assert.equal(ok.status, 200, 'one Plex app and this');
  await ok.body.cancel();
  plex.playing = [app(2, 'roku-1'), app(2, 'fsp-carone0001', 'Front Seat Plex')];
  const no = await watch('cartwo0002');
  assert.equal(no.status, 429);
  assert.match((await no.json()).error, /already watching on 2 screens \(roku-1, fsp-carone0001\)/);
  const seek = await watch('carone0001');
  assert.equal(seek.status, 200, 'already counted');
  await seek.body.cancel();
  const hls = await fetch(`${srv.base}/api/hls/start`, { method: 'POST', headers: { cookie: srv.cookie.friend, 'content-type': 'application/json', origin: srv.base }, body: JSON.stringify({ id: '10', device: { id: 'phone00003', name: 'iPhone' } }) });
  assert.equal(hls.status, 429, 'phones and computers too');
  plex.playing = [app(1, 'a'), app(1, 'b'), app(3, 'c'), app(3, 'd')];
  for (const who of ['owner', 'friend']) {
    const r = await watch('carfour0004', who);
    assert.equal(r.status, 200, who);
    await r.body.cancel();
  }
});

test("starts at the same moment can't both take the last place", async (t) => {
  const { plex, watch } = await setup(t);
  plex.playing = [app(2, 'roku-1')];
  const both = await Promise.all([watch('carone0001'), watch('cartwo0002')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
  await Promise.all(both.map((r) => r.body.cancel()));
});

test('a Plex app opened over the limit is stopped; ones already there are left alone', async (t) => {
  const { plex, watch } = await setup(t, { USER_STREAMS_SWEEP_MS: '200' });
  plex.playing = [app(2, 'roku-1')];
  const r = await watch('carone0001');
  assert.equal(r.status, 200);
  const reader = r.body.getReader();
  let on = true;
  const reading = (async () => { while (on && !(await reader.read()).done); })();
  await sleep(900);
  assert.deepEqual(plex.stopped, []);
  plex.playing = [app(2, 'tv-2'), app(2, 'roku-1'), app(1, 'x'), app(1, 'y'), app(1, 'z')];
  await sleep(900);
  assert.ok(plex.stopped.length, 'stopped');
  assert.deepEqual([...new Set(plex.stopped)], ['s-tv-2']);
  on = false;
  await reader.cancel();
  await reading;
});

test('a stream stopped just after it started gives its place back', async (t) => {
  const { plex, watch } = await setup(t);
  plex.playing = [app(2, 'roku-1')];
  const first = await watch('carone0001');
  assert.equal(first.status, 200);
  await first.body.cancel();
  await sleep(1000);
  const next = await watch('cartwo0002');
  assert.equal(next.status, 200);
  await next.body.cancel();
});

test('nothing is served until the iGPU check is done', async (t) => {
  const { srv } = await setup(t);
  assert.ok(srv.log.indexOf('iGPU H.264 encoding works') < srv.log.indexOf('Storage:'), srv.log);
});
