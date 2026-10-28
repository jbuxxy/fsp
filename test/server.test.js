// FSP as it runs: signed in through a stand-in plex.tv, reading a stand-in Plex, and
// streaming through the stand-in ffmpeg (test/bin), whose runs each test can read back.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakePlex, startFsp, partner, readFor, sleep } = require('./helpers');

async function setup(t, opts) {
  const plex = await fakePlex();
  const srv = await startFsp(plex, opts);
  t.after(() => Promise.all([srv.stop(), plex.close()]));
  return { plex, srv };
}
const get = (srv, path, headers = {}) => fetch(srv.base + path, { headers });
const json = async (r) => (await r).json();
// A party car's stream request, as Frunk makes it.
const party = (srv, q) => fetch(`${srv.base}/partner/party?${new URLSearchParams({ id: '10', pos: '5', q: '480', ...q })}`, { headers: partner() });
const streams = (srv) => srv.ffmpeg().filter((a) => !a.includes('null')); // not the startup probe

test("the car's code is checked by its own id, whatever cookie the browser has", async (t) => {
  const plex = await fakePlex();
  const srv = await startFsp(plex);
  t.after(() => Promise.all([srv.stop(), plex.close()]));
  const { code, id } = await (await fetch(`${srv.base}/auth/link`, { method: 'POST' })).json();
  assert.ok(code && id);
  const status = () => fetch(`${srv.base}/auth/link/status?p=${encodeURIComponent(id)}`, { headers: { cookie: 'pd_pending=some-other-sign-in' } });
  assert.deepEqual(await (await status()).json(), { pending: true });
  plex.next = 'friend-tv'; // entered at plex.tv/link
  const done = await status();
  assert.deepEqual(await done.json(), { ok: true });
  assert.match(done.headers.get('set-cookie') || '', /pd_sid=/);
});

test("a solo car stream can start 60 s ahead (ffmpeg bursts, then real time) on the title's timeline; a party's stays live", async (t) => {
  const { srv } = await setup(t);
  for (const [buffer, burst] of [['60', '60'], ['600', '60']]) {
    const r = await fetch(`${srv.base}/api/video?id=10&q=480&codec=h264&offset=12.5&buffer=${buffer}`, { headers: { cookie: srv.cookie.owner } });
    assert.ok((await readFor(r, { bytes: 1000, ms: 4000 })) >= 1000);
    const run = streams(srv).at(-1);
    assert.equal(run[run.indexOf('-readrate_initial_burst') + 1], burst, 'capped at 60 s');
    assert.ok(!run.includes('-re'));
    assert.equal(run[run.indexOf('-output_ts_offset') + 1], '12.500', 'timestamps from where it starts, to carry on after a break');
  }
  const live = await party(srv, { key: 'LIVE:1:1', codec: 'h264' });
  await readFor(live, { bytes: 1000, ms: 4000 });
  const run = streams(srv).at(-1);
  assert.ok(run.includes('-re') && !run.includes('-readrate_initial_burst') && !run.includes('-output_ts_offset'));
});

test("Car check: what each person is playing now (owner only)", async (t) => {
  const { srv } = await setup(t);
  const now = (who = 'owner') => fetch(`${srv.base}/api/admin/now-playing`, { headers: { cookie: srv.cookie[who] } });
  assert.equal((await now('friend')).status, 404);
  const r = await fetch(`${srv.base}/api/video?id=10&q=1080&codec=h264&offset=0&buffer=30`, { headers: { cookie: srv.cookie.friend } });
  const reader = r.body.getReader();
  await reader.read();
  const [n] = await (await now()).json();
  assert.deepEqual([n.user, n.q, n.codec, n.buffer], ['friend', 1080, 'h264', 30]);
  assert.ok(n.title);
  await reader.cancel();
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && (await (await now()).json()).length) await sleep(100);
  assert.deepEqual(await (await now()).json(), [], 'gone once it stops');
});

test("Car check: the owner links one person's two names, and their notes share a card", async (t) => {
  const { srv } = await setup(t);
  const note = (user) => fetch(`${srv.base}/api/probe-report`, { method: 'POST', headers: { cookie: srv.cookie[user], 'content-type': 'text/plain' }, body: JSON.stringify({ kind: 'car-note', why: 'first minute', gpu: 'AMD Radeon Vega 1' }) });
  await note('owner'); await note('friend');
  const notes = async () => (await json(get(srv, '/api/admin/car-notes', { cookie: srv.cookie.owner }))).map((n) => [n.user, n.alias || null]).sort();
  const link = (body, who = 'owner') => fetch(`${srv.base}/api/admin/car-alias`, { method: 'POST', headers: { cookie: srv.cookie[who], 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await link({ from: 'friend', to: 'owner' }, 'friend')).status, 404, 'owner only');
  assert.equal((await link({ from: 'friend', to: 'owner' })).status, 200);
  assert.deepEqual(await notes(), [['owner', null], ['owner', 'friend']]);
  await link({ from: 'friend', to: null });
  assert.deepEqual(await notes(), [['friend', null], ['owner', null]]);
});

test("the phone test's readings are the owner's only", async (t) => {
  const { srv } = await setup(t);
  const send = (body, who) => fetch(`${srv.base}/api/admin/phone-test`, { method: 'POST', headers: { cookie: srv.cookie[who], 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await send({ ev: 'start' }, 'friend')).status, 404);
  assert.equal((await send({ q: 720 }, 'owner')).status, 400);
  assert.equal((await send({ ev: 'start', q: 720 }, 'owner')).status, 200);
});

test("Plex sign-in that comes back in another browser (no cookie) still signs in, once", async (t) => {
  const plex = await fakePlex();
  const srv = await startFsp(plex);
  t.after(() => Promise.all([srv.stop(), plex.close()]));
  const start = await fetch(`${srv.base}/auth/login`, { redirect: 'manual' });
  const forward = new URLSearchParams(start.headers.get('location').split('#?')[1]).get('forwardUrl');
  assert.match(forward, /\/auth\/callback\?p=[\w-]+$/);
  plex.next = 'friend-tv'; // signed in at app.plex.tv
  const back = await fetch(forward.replace(/^https?:\/\/[^/]+/, srv.base), { redirect: 'manual' });
  assert.equal(back.headers.get('location'), '/');
  assert.match(back.headers.get('set-cookie') || '', /pd_sid=/);
  const again = await fetch(forward.replace(/^https?:\/\/[^/]+/, srv.base), { redirect: 'manual' });
  assert.match(decodeURIComponent(again.headers.get('location')), /Sign-in expired/, 'works once');
});

test("signing in: the Plex server's owner claims FSP, people it's shared with get in, others don't", async (t) => {
  const { plex, srv } = await setup(t, { claimed: false });
  async function signIn(token) {
    const r = await fetch(`${srv.base}/auth/link`, { method: 'POST' });
    const link = await r.json();
    assert.equal(link.code, 'WXYZ', 'the code to enter at plex.tv/link');
    assert.match(link.id, /^[\w-]{20,}$/, 'and its id, to check it by');
    const pending = r.headers.getSetCookie().find((c) => c.startsWith('pd_pending=')).split(';')[0];
    plex.next = token; // entered at plex.tv/link by this person
    const s = await fetch(`${srv.base}/auth/link/status`, { headers: { cookie: pending } });
    const sid = s.headers.getSetCookie().find((c) => c.startsWith('pd_sid='));
    return { body: await s.json(), cookie: sid && sid.split(';')[0] };
  }
  assert.match((await signIn('friend-tv')).body.error, /owner needs to sign in first/);
  const owner = await signIn('owner-tv');
  assert.deepEqual(owner.body, { ok: true });
  const me = await json(get(srv, '/api/me', { cookie: owner.cookie }));
  assert.deepEqual([me.username, me.isOwner, me.owner], ['owner', true, 'owner']);
  const friend = await signIn('friend-tv');
  assert.equal((await json(get(srv, '/api/me', { cookie: friend.cookie }))).isOwner, false);
  assert.match((await signIn('stranger-tv')).body.error, /^Signed in to Plex as stranger, which doesn't have access/);
});

test("the API needs a session, and changes must come from FSP's own pages", async (t) => {
  const { srv } = await setup(t);
  assert.equal((await get(srv, '/api/me')).status, 401);
  assert.equal((await get(srv, '/api/me', { cookie: 'pd_sid=made-up' })).status, 401);
  assert.equal((await get(srv, '/api/me', { cookie: srv.cookie.owner })).status, 200);
  const progress = (origin) => fetch(`${srv.base}/api/progress`, {
    method: 'POST',
    headers: { cookie: srv.cookie.owner, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ id: '10', state: 'paused', time: 1000, duration: 6000000 }),
  });
  assert.equal((await progress('https://evil.example')).status, 403);
  assert.equal((await progress(srv.base)).status, 200);
});

test('the partner API answers only Frunk: the shared secret, over the LAN', async (t) => {
  const { srv } = await setup(t);
  const p = (path, headers) => get(srv, `/partner${path}`, headers);
  assert.equal((await p('/info?id=10')).status, 404, 'as if it were not there');
  assert.equal((await p('/info?id=10', partner('server-owner', { authorization: 'Bearer nope' }))).status, 404);
  assert.equal((await p('/info?id=10', partner('server-owner', { 'x-forwarded-for': '203.0.113.9' }))).status, 404, 'not through the proxy');
  assert.deepEqual(await json(p('/info?id=10', partner())), { title: 'Arrival', duration: 6000000, fps: 24, codecs: ['h264', 'mpeg1'] });
  assert.deepEqual((await json(p('/sections', partner()))).ids, ['1', '3'], 'not the 4K copy of Movies');
  assert.deepEqual(await json(p('/twin?id=20', partner())), { id: '10' }, 'a 4K title plays from its 1080p twin');
  assert.deepEqual(await json(p('/twin?id=11', partner())), { id: '11' });

  // A party car's note goes to the owner's Car check page, and only theirs.
  const note = await fetch(`${srv.base}/partner/note`, {
    method: 'POST', headers: { ...partner(), 'content-type': 'application/json' }, body: JSON.stringify({ user: 'Kim', why: 'first minute', fps: 29.9 }),
  });
  assert.equal(note.status, 200);
  const [first] = await json(get(srv, '/api/admin/car-notes', { cookie: srv.cookie.owner }));
  assert.deepEqual([first.user, first.why, first.fps, first.via], ['Kim (Frunk party)', 'first minute', 29.9, 'frunk']);
  assert.equal((await get(srv, '/api/admin/car-notes', { cookie: srv.cookie.friend })).status, 404);
});

test('H.264 is offered only when the iGPU can really encode it', async (t) => {
  const plex = await fakePlex();
  t.after(() => plex.close());
  for (const [env, codecs] of [[{}, ['h264', 'mpeg1']], [{ FAKE_FFMPEG_FAIL: 'h264_vaapi' }, ['mpeg1']], [{ HWACCEL: '' }, ['mpeg1']]]) {
    const srv = await startFsp(plex, { env });
    const info = await json(get(srv, '/partner/info?id=10', partner()));
    await srv.stop();
    assert.deepEqual(info.codecs, codecs, JSON.stringify(env));
  }
});

test('party streams: one per stretch for all its cars, 720p cars share a 480p one, a seek hands over', async (t) => {
  const { srv } = await setup(t);
  const stats = async () => (await json(get(srv, '/partner/stats', partner()))).parties;
  const a = await party(srv, { key: 'ABCD:1:100', codec: 'h264', q: '480' });
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('content-type'), 'video/mp2t');
  const b = await party(srv, { key: 'ABCD:1:100', codec: 'h264', q: '720' });
  assert.ok((await readFor(b, { bytes: 3000, ms: 3000 })) >= 3000, 'the 720p car gets pictures');
  assert.deepEqual((await stats()).map((s) => [s.key, s.q]), [['ABCD:1:100:h264:480', 480]], 'one encode for both');
  assert.equal(streams(srv).length, 1);

  // A car asking for less than what runs gets its own (it may not keep up with more).
  const c = await party(srv, { key: 'ABCD:1:100', codec: 'h264', q: '360' });
  assert.equal(streams(srv).length, 2);
  // The party seeks: everyone leaves the old stretch and asks for the new one, which
  // starts at once; the old ones stop rather than encode on through their grace period.
  await Promise.all([a.body.cancel(), c.body.cancel()]);
  await sleep(200);
  const d = await party(srv, { key: 'ABCD:1:200', codec: 'h264', q: '480' });
  assert.equal(d.status, 200);
  assert.deepEqual((await stats()).map((s) => s.key), ['ABCD:1:200:h264:480']);
  await d.body.cancel();
});

test("the stream budget: MPEG-1 counts six, the first stream always fits, overlapping starts can't all fit", async (t) => {
  const { plex, srv } = await setup(t, { env: { MAX_STREAMS: '3' } });
  const first = await party(srv, { key: 'P1:1:1', codec: 'mpeg1' });
  assert.equal(first.status, 200, 'heavier than the whole budget, but nothing else runs');
  assert.equal((await party(srv, { key: 'P2:1:1', codec: 'h264' })).status, 429);
  await first.body.cancel();

  // Two parties starting together while Plex is slow to answer: only one fits.
  const srv2 = await startFsp(plex, { env: { MAX_STREAMS: '6' } });
  t.after(() => srv2.stop());
  plex.delay = 400;
  const both = await Promise.all([party(srv2, { key: 'Q1:1:1', codec: 'mpeg1' }), party(srv2, { key: 'Q2:1:1', codec: 'mpeg1' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
  await Promise.all(both.map((r) => r.body.cancel()));
});

test("a file the iGPU can't decode plays with the CPU decoding, still encoded on the iGPU", async (t) => {
  const { srv } = await setup(t, { env: { FAKE_FFMPEG_FAIL: '-hwaccel' } });
  const r = await party(srv, { key: 'F:1:1', codec: 'h264' });
  assert.ok((await readFor(r, { bytes: 2000, ms: 4000 })) >= 2000);
  const [gpu, cpu] = streams(srv);
  assert.ok(gpu.includes('-hwaccel') && !cpu.includes('-hwaccel'));
  assert.equal(cpu[cpu.indexOf('-c:v') + 1], 'h264_vaapi');
});

test("the player's stream: the picture and its sound in one stream, from a 4K title's 1080p twin", async (t) => {
  const { plex, srv } = await setup(t);
  const url = `${srv.base}/api/video?id=20&q=480&codec=h264&offset=3`;
  const r = await fetch(url, { headers: { cookie: srv.cookie.owner } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'video/mp2t');
  assert.ok((await readFor(r, { bytes: 3000, ms: 4000 })) >= 3000);
  const [run] = streams(srv);
  assert.equal(run[run.indexOf('-c:a') + 1], 'mp2');
  assert.ok(run.includes('-af'), 'dialogue boosted');
  assert.equal(run[run.indexOf('-i') + 1], `${plex.url}/library/parts/1080/file.mkv`);

  // Boost off, for this car: the film's own mix.
  const plain = await fetch(url + '&boost=0', { headers: { cookie: srv.cookie.owner } });
  await readFor(plain, { bytes: 3000, ms: 4000 });
  assert.ok(!streams(srv).at(-1).includes('-af'));

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { cookie: srv.cookie.owner, origin: 'https://evil.example' } })).status, 403);
});

test("the player's stream: a file the iGPU can't decode is retried with the CPU decoding", async (t) => {
  const { srv } = await setup(t, { env: { FAKE_FFMPEG_FAIL: '-hwaccel' } });
  const r = await fetch(`${srv.base}/api/video?id=10&q=480&codec=h264&offset=0`, { headers: { cookie: srv.cookie.owner } });
  assert.ok((await readFor(r, { bytes: 2000, ms: 4000 })) >= 2000);
  const [gpu, cpu] = streams(srv);
  assert.ok(gpu.includes('-hwaccel') && !cpu.includes('-hwaccel'));
});

test("the player's stream: a car that leaves at once isn't taken for a GPU failure", async (t) => {
  const { srv } = await setup(t);
  const r = await fetch(`${srv.base}/api/video?id=10&q=480&codec=h264&offset=0`, { headers: { cookie: srv.cookie.owner } });
  const reader = r.body.getReader();
  await reader.read();
  await reader.cancel();
  await sleep(1000);
  assert.equal(streams(srv).length, 1, 'no CPU retry into a closed connection');
});

test("the player's stream: its ffmpeg (and its share of the budget) ends when the car goes away", async (t) => {
  const { srv } = await setup(t, { env: { MAX_STREAMS: '1' } });
  const busy = async () => (await json(get(srv, '/api/play/10', { cookie: srv.cookie.friend }))).busy;
  const r = await fetch(`${srv.base}/api/video?id=10&q=480&codec=h264&offset=0`, { headers: { cookie: srv.cookie.owner } });
  const reader = r.body.getReader();
  assert.ok((await reader.read()).value.length > 0);
  assert.equal(await busy(), true, 'the owner is watching');
  await reader.cancel();
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && (await busy())) await sleep(100);
  assert.equal(await busy(), false);
});

test("Up next: the season's next episode, then the next season's first", async (t) => {
  const { srv } = await setup(t);
  const next = async (id) => (await json(get(srv, `/api/next/${id}`, { cookie: srv.cookie.owner }))).next;
  assert.equal((await next(41)).id, '42');
  assert.equal((await next(42)).id, '43');
  assert.equal(await next(43), null);
  assert.equal(await next(10), null, 'a movie has none');
});

test('a library listing is fetched once, however many ask at the same time', async (t) => {
  const { plex, srv } = await setup(t);
  const lists = await Promise.all([1, 2, 3].map(() => json(get(srv, '/api/sections', { cookie: srv.cookie.owner }))));
  assert.deepEqual(lists[0].map((s) => s.title), ['Movies', 'TV Shows'], 'not the 4K copy');
  for (const id of [1, 2, 3]) assert.equal(plex.hits[`/library/sections/${id}/all`], 1);
});

test("a library's own rows: only for libraries shown, See all only through listings", async (t) => {
  const { srv } = await setup(t);
  const hubs = (id) => get(srv, `/api/section/${id}/hubs`, { cookie: srv.cookie.owner });
  const { hubs: rows } = await json(hubs(1));
  assert.deepEqual(rows.map((h) => [h.title, h.key]), [['Recently Added', '/library/sections/1/recentlyAdded'], ['Recently Released', null]], 'no See all for a path that acts; no empty rows');
  assert.ok(rows[0].items.length);
  assert.equal((await hubs(2)).status, 404, 'not the 4K copy');
  assert.equal((await hubs('x')).status, 400);
});

test('car tickets: Frunk gets one over the LAN, the car streams straight from FSP with it, once', async (t) => {
  const { srv } = await setup(t);
  const ticket = (headers) => fetch(`${srv.base}/partner/ticket`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ id: '10', key: 'TIX:1:1', pos: 5, codec: 'h264', q: '480' }),
  });
  assert.equal((await ticket({})).status, 404, 'not without the secret');
  assert.equal((await ticket(partner('server-owner', { 'x-forwarded-for': '203.0.113.9' }))).status, 404, 'not through the proxy');
  const { ticket: tk } = await json(ticket(partner()));
  assert.match(tk, /^[\w-]{20,}$/);

  // The car: no cookie, no secret, from another site; it may read where the stream starts.
  const car = await fetch(`${srv.base}/car/${tk}`, { headers: { origin: 'https://frunk.example' } });
  assert.equal(car.status, 200);
  assert.equal(car.headers.get('content-type'), 'video/mp2t');
  assert.equal(car.headers.get('access-control-allow-origin'), '*');
  assert.match(car.headers.get('access-control-expose-headers'), /X-Stream-Pos, X-Stream-Q/i);
  // A new stretch starts ahead of the party (by its start-up time), so its cars are in step.
  assert.ok(Number(car.headers.get('x-stream-pos')) > 5.25);
  assert.equal(car.headers.get('x-stream-q'), '480');
  assert.ok((await readFor(car, { bytes: 2000, ms: 3000 })) >= 2000);
  const [run] = streams(srv);
  assert.equal(run[run.indexOf('-c:v') + 1], 'h264_vaapi');

  assert.equal((await fetch(`${srv.base}/car/${tk}`)).status, 404, 'a ticket works once');
  assert.equal((await fetch(`${srv.base}/car/made-up-ticket`)).status, 404);
});
