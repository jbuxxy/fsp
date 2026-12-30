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

test('scanning the QR code signs the car in', async (t) => {
  const plex = await fakePlex();
  const srv = await startFsp(plex);
  t.after(() => Promise.all([srv.stop(), plex.close()]));
  const { id, qr } = await (await fetch(`${srv.base}/auth/link`, { method: 'POST' })).json();
  const q = new URLSearchParams(qr.split('#?')[1]);
  assert.equal(q.get('code'), 'long-code');
  assert.equal(q.get('forwardUrl'), null, 'the phone stays on Plex');
  plex.scanned = true;
  plex.next = 'friend-tv';
  const done = await fetch(`${srv.base}/auth/link/status?p=${encodeURIComponent(id)}`);
  assert.deepEqual(await done.json(), { ok: true });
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
  const plain = await fetch(url + '&sound=0', { headers: { cookie: srv.cookie.owner } });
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

test("the player's title info: sound tracks, text subtitles, intro and credits, scrub pictures", async (t) => {
  const { srv } = await setup(t);
  const info = await json(get(srv, '/api/play/41?q=720', { cookie: srv.cookie.owner }));
  assert.deepEqual(info.audios.map((a) => [a.id, a.selected]), [[1, true], [3, false]]);
  assert.deepEqual(info.subs.map((x) => x.title), ['English', 'English Forced', 'Spanish (SRT External)'], 'not the picture-based PGS');
  assert.deepEqual(info.subs.map((x) => x.forced), [false, true, false], 'forced tracks marked');
  assert.equal(info.subs[1].lang, 'eng');
  assert.equal(info.audios[0].lang, 'eng', 'sound tracks carry their language, to match forced subtitles to');
  assert.deepEqual(info.markers, [{ type: 'intro', start: 0, end: 30000 }, { type: 'credits', start: 400000, end: 420000 }]);
  assert.equal(info.preview, '/library/parts/1080/indexes/sd/');
});

test('a movie from the beginning gets one preroll; credits with a scene between are marked', async (t) => {
  const { srv } = await setup(t);
  const play = async (q) => json(get(srv, '/api/play/11?' + q, { cookie: srv.cookie.owner }));
  const info = await play('q=720&pre=1');
  assert.deepEqual(info.preroll, { id: '90', title: 'Studio Logo', duration: 8000 });
  assert.equal((await play('q=720')).preroll, null, 'not asked (resumed): none');
  assert.deepEqual(info.markers, [{ type: 'credits', start: 4700000, end: 4800000 }, { type: 'credits', start: 4900000, end: 5000000, final: true }]);
  assert.equal((await json(get(srv, '/api/play/41?pre=1', { cookie: srv.cookie.owner }))).preroll, null, 'an episode: none');
  assert.equal((await json(get(srv, '/api/play/90', { cookie: srv.cookie.owner }))).type, 'clip', 'the preroll opens like a title');
});

test('subtitles: read out once to cues, markup gone; from the file, or its own file next to it', async (t) => {
  const { srv } = await setup(t);
  const subs = (id, stream) => get(srv, `/api/subs/${id}?stream=${stream}`, { cookie: srv.cookie.owner });
  const cues = await json(subs(41, 501));
  assert.deepEqual(cues, [{ s: 1, e: 2.5, t: 'Hello' }, { s: 60, e: 63, t: 'Two\nlines' }]);
  await json(subs(41, 501));
  const reads = () => srv.ffmpeg().filter((a) => a.includes('srt'));
  assert.equal(reads().length, 1, 'kept');
  assert.ok(reads()[0].includes('0:2'), 'the embedded track by its index');
  await json(subs(41, 503));
  assert.match(reads()[1][reads()[1].indexOf('-i') + 1], /\/library\/streams\/503$/);
  assert.equal((await subs(41, 502)).status, 404, 'a picture-based track: not here');
  assert.equal((await subs(41, 'x')).status, 400);
});

test('the sound: boost by default, night, the film\'s mix; a sound track picked by hand', async (t) => {
  const { srv } = await setup(t);
  const run = async (q) => {
    const r = await fetch(`${srv.base}/api/video?id=10&q=480&codec=h264&offset=0${q}`, { headers: { cookie: srv.cookie.owner } });
    await readFor(r, { bytes: 3000, ms: 4000 });
    return streams(srv).at(-1);
  };
  const af = (a) => (a.includes('-af') ? a[a.indexOf('-af') + 1] : null);
  assert.match(af(await run('')), /,volume=0dB,acompressor=threshold=-42dB:ratio=2:.*makeup=8,acompressor=.*makeup=5,volume=2\.3dB,alimiter=limit=0\.63:/, 'not measured yet: a typical film\'s gain');
  assert.match(af(await run('&sound=2')), /ratio=12:.*makeup=8,volume=0dB,alimiter=limit=0\.35:/);
  assert.equal(af(await run('&sound=0')), null);
  // The Level trim: on the level stage, whole dB, -6 to 6; nothing on the film's mix.
  assert.match(af(await run('&trim=2')), /,volume=4\.3dB,alimiter/);
  assert.match(af(await run('&sound=2&trim=-3')), /,volume=-3dB,alimiter/);
  assert.match(af(await run('&trim=40')), /,volume=8\.3dB,alimiter/);
  assert.match(af(await run('&trim=abc')), /,volume=2\.3dB,alimiter/);
  assert.equal(af(await run('&sound=0&trim=4')), null);
  const maps = (a) => a.filter((x, i) => a[i - 1] === '-map');
  assert.deepEqual(maps(await run('&audio=3')), ['0:V:0', '0:3']);
  assert.deepEqual(maps(await run('&audio=9')), ['0:V:0', '0:1'], 'not a track this title has');
});

test("a title's page: logo, cast and colors, only as Plex should give them; related titles once each", async (t) => {
  const { srv } = await setup(t);
  const owner = { cookie: srv.cookie.owner };
  const m = await json(get(srv, '/api/item/10', owner));
  assert.equal(m.tagline, 'Why are they here?');
  assert.equal(m.logo, '/library/metadata/10/clearLogo/99');
  assert.equal(m.colors, null, 'not both real colors: none');
  assert.deepEqual(m.cast.map((c) => [c.name, c.thumb]), [['Amy Adams', 'https://metadata-static.plex.tv/a/people/a.jpg'], ['Extra', null]], "pictures only from Plex's own site");
  const { hubs } = await json(get(srv, '/api/item/10/related', owner));
  assert.deepEqual(hubs.map((h) => [h.title, h.items.map((i) => i.id)]), [['Its Collection', ['11']]], 'not itself, not twice, not the 4K copy');
});

test('theme music: its real type, whole or in parts; none for a title without one', async (t) => {
  const { srv } = await setup(t);
  const owner = { cookie: srv.cookie.owner };
  const { theme } = await json(get(srv, '/api/item/10', owner));
  assert.equal(theme, '/api/item/10/theme?v=99');
  const all = await get(srv, theme, owner);
  assert.deepEqual([all.status, all.headers.get('content-type'), (await all.arrayBuffer()).byteLength], [200, 'audio/mp4', 100]);
  const part = await get(srv, theme, { ...owner, range: 'bytes=0-1' });
  assert.deepEqual([part.status, part.headers.get('content-range')], [206, 'bytes 0-1/100']);
  assert.equal((await part.arrayBuffer()).byteLength, 2);
  assert.equal((await json(get(srv, '/api/item/11', owner))).theme, null);
  assert.equal((await get(srv, '/api/item/11/theme', owner)).status, 404);
  assert.equal((await get(srv, theme)).status, 401, 'signed in only');
});

test('a library page: sorted, filtered, its genres and where each letter starts', async (t) => {
  const { plex, srv } = await setup(t);
  const owner = { cookie: srv.cookie.owner };
  await json(get(srv, '/api/section/1?sort=added&unwatched=1&genre=7', owner));
  const q = new URLSearchParams(plex.queries['/library/sections/1/all']);
  assert.deepEqual([q.get('sort'), q.get('unwatched'), q.get('genre')], ['addedAt:desc', '1', '7']);
  await json(get(srv, '/api/section/1?sort=evil&genre=x', owner));
  const q2 = new URLSearchParams(plex.queries['/library/sections/1/all']);
  assert.deepEqual([q2.get('sort'), q2.get('genre')], ['titleSort', null], 'only known sorts and genre ids');
  assert.deepEqual(await json(get(srv, '/api/section/1/genres', owner)), [{ id: '7', title: 'Comedy' }]);
  assert.deepEqual(await json(get(srv, '/api/section/1/letters', owner)), [{ letter: 'A', size: 1 }, { letter: 'B', size: 1 }]);
  const secs = await json(get(srv, '/api/sections', owner));
  assert.deepEqual(secs.map((x) => x.size), [2, 1], 'how many titles each has');
});

test('the page build is public and stable, for open pages to notice a new one', async (t) => {
  const { srv } = await setup(t);
  const a = await (await fetch(`${srv.base}/version`)).json();
  const b = await (await fetch(`${srv.base}/version`)).json();
  assert.match(a.build, /^[0-9a-f]{12}$/);
  assert.equal(a.build, b.build);
  // Each script's address changes with the build, so no cache on the way can serve an old one
  const page = await (await fetch(`${srv.base}/`)).text();
  const scripts = [...page.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['jsmpeg.min', 'h264', 'follow', 'app'].map((n) => `/${n}.js?v=${a.build}`));
  assert.equal((await fetch(`${srv.base}${scripts[3]}`)).status, 200);
});

test('after a start, the libraries are read ahead with the owner\'s token', async (t) => {
  const { plex } = await setup(t, { env: { WARM_LIBRARIES: '1' } });
  for (let i = 0; i < 50 && !('/library/sections/1/all' in plex.queries); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok('/library/sections/1/all' in plex.queries, 'library 1 read without anyone asking');
});

test('Plex Home profiles: listed, a PIN to switch, then this session is that profile', async (t) => {
  const { srv } = await setup(t);
  const owner = { cookie: srv.cookie.owner };
  const list = await json(get(srv, '/auth/profiles', owner));
  assert.deepEqual(list.map((u) => [u.title, u.pin, u.current]), [['owner', false, true], ['kid', true, false]]);
  assert.deepEqual(await json(get(srv, '/auth/profiles', { cookie: srv.cookie.friend })), [], 'not on a home: none');
  const to = (body) => fetch(`${srv.base}/auth/profile`, { method: 'POST', headers: { ...owner, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await to({ uuid: 'u4', pin: '0000' })).status, 403);
  assert.equal((await to({ uuid: 'u4', pin: 'abcd' })).status, 400);
  assert.equal((await to({ uuid: 'u4', pin: '1234' })).status, 200);
  const me = await json(get(srv, '/api/me', owner));
  assert.deepEqual([me.username, me.isOwner], ['kid', false]);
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

test("your screens in step: a follower hears what the primary plays at once; never another person's", async (t) => {
  const { srv } = await setup(t);
  const call = (who, path, body) => fetch(srv.base + path, body
    ? { method: 'POST', headers: { cookie: srv.cookie[who], origin: srv.base, 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { headers: { cookie: srv.cookie[who] } });
  const now = (screen, playing, who = 'owner') => call(who, '/api/screens/now', { screen, dname: 'Tesla', car: true, playing });
  // The back seat plays; the front opens again and follows it
  assert.equal((await now('back-aaaaaaaa', { ch: '10', name: 'Film', pos: 600, paused: false })).status, 200);
  const list = await json(call('owner', '/api/screens?screen=front-bbbbbbbb'));
  assert.equal(list.screens.length, 1);
  assert.equal(list.screens[0].ch, '10');
  assert.ok(list.screens[0].pos >= 600 && list.screens[0].pos < 602);
  assert.deepEqual((await json(call('friend', '/api/screens?screen=x-cccccccc'))).screens, []); // never anyone else's
  assert.equal((await json(call('friend', '/api/screens/follow', { screen: 'x-cccccccc', target: 'back-aaaaaaaa' }))).ok, false);

  const ctl = new AbortController();
  t.after(() => ctl.abort());
  const events = await fetch(`${srv.base}/api/screens/events?screen=front-bbbbbbbb&dname=Tesla`, { headers: { cookie: srv.cookie.owner }, signal: ctl.signal });
  const reader = events.body.getReader();
  let got = '';
  const until = async (re) => {
    const end = Date.now() + 3000;
    while (!re.test(got) && Date.now() < end) got += new TextDecoder().decode((await reader.read()).value || new Uint8Array());
    return re.test(got);
  };
  const f = await json(call('owner', '/api/screens/follow', { screen: 'front-bbbbbbbb', target: 'back-aaaaaaaa', dname: 'Tesla' }));
  assert.equal(f.ok, true);
  assert.equal(f.me.role, 'follower');
  assert.equal(f.me.playing.ch, '10');
  await now('back-aaaaaaaa', { ch: '11', name: 'Next', pos: 5, paused: true });
  assert.ok(await until(/event: sync\ndata: .*"ch":"11"/), got);
  // A bad title key isn't passed on
  await now('back-aaaaaaaa', { ch: '../etc', name: 'x', pos: 1 });
  assert.equal((await json(call('owner', '/api/screens?screen=front-bbbbbbbb'))).screens.length, 0);
  // The front takes the lead
  const lead = await json(call('owner', '/api/screens/primary', { screen: 'front-bbbbbbbb' }));
  assert.equal(lead.me.role, 'primary');
  assert.equal((await call('owner', '/api/screens/leave', { screen: 'front-bbbbbbbb' })).status, 200);
  assert.equal((await json(call('owner', '/api/screens?screen=back-aaaaaaaa'))).me.role, null);
});
