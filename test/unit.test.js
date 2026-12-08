// The stream and broadcast internals, without a server: which version plays, the ffmpeg
// arguments for each codec, and how a party stream reads ffmpeg's packets.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fsp-unit-'));
process.env.HWACCEL = 'vaapi';
process.env.PLEX_URL = 'http://plex.test:32400';
const stream = require('../server/stream');
const broadcast = require('../server/broadcast');
const { frame, TS, FPS } = require('./ts');
const { ITEMS } = require('./helpers');

const { pickSource, videoArgs, h264Size, outputFps } = stream._test;

test('the version that plays: the smallest at or above the quality, else the biggest', () => {
  const both = { ...ITEMS[20], Media: [...ITEMS[20].Media, ...ITEMS[10].Media] };
  assert.equal(pickSource(both, 720).height, 1080, '1080p over 4K for a 720p car');
  assert.equal(pickSource(ITEMS[11], 1080).height, 720, 'nothing big enough: the biggest there is');
  const src = pickSource(ITEMS[10], 720);
  assert.equal(src.url, 'http://plex.test:32400/library/parts/1080/file.mkv');
  assert.deepEqual([src.audioIndex, src.videoCodec, src.fps], [1, 'h264', 24]);
});

test('frame rates: the source\'s own, held at 24, 25 or 30', () => {
  assert.deepEqual(['23.976', '25', '29.97', '59.94', undefined].map(outputFps), [24, 25, 30, 30, 30]);
});

test('ffmpeg arguments for each codec and decoder', () => {
  const src = { ...pickSource(ITEMS[10], 480), hdr: true };
  assert.deepEqual(h264Size(src, 480), { w: 848, h: 480 }, 'multiples of 16 for the car\'s decoder');

  const hw = videoArgs(src, 'tok', 12.5, 480, true, true, 'h264');
  const at = (a, flag) => a[a.indexOf(flag) + 1];
  assert.equal(at(hw, '-hwaccel'), 'vaapi');
  assert.equal(at(hw, '-vf'), 'fps=24,tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709,scale_vaapi=w=848:h=480:format=nv12');
  assert.equal(at(hw, '-c:v'), 'h264_vaapi');
  assert.equal(at(hw, '-profile:v'), 'constrained_baseline');
  assert.equal(at(hw, '-g'), '24', 'a keyframe every second');
  assert.equal(at(hw, '-c:a'), 'mp2', 'the sound in the same stream');
  assert.match(at(hw, '-af'), /^aresample=ochl=stereo:clev=1.*alimiter/, 'dialogue boosted by default');
  assert.equal(at(hw, '-b:a'), '192k');
  assert.ok(!videoArgs(src, 'tok', 0, 480, true, true, 'h264', 0, 0).includes('-af'), 'the film\'s own mix');
  assert.equal(at(hw, '-ss'), '12.500');
  assert.ok(hw.includes('X-Plex-Token: tok\r\n'), 'the token in a header, not the URL');
  const as = videoArgs(src, 'tok', 0, 480, true, true, 'h264', 0, 1, { id: 'abcd1234', name: 'Tesla' });
  const head = as[as.indexOf('-headers') + 1];
  assert.ok(head.startsWith('X-Plex-Token: tok\r\n') && head.includes('X-Plex-Client-Identifier: fsp-abcd1234\r\n') && head.includes('X-Plex-Platform: Tesla\r\n'),
    'read as the viewer\'s own player, so Plex counts its bandwidth');
  assert.ok(!head.includes('Device-Name'), 'only plain ASCII header values ("FSP · Tesla" is not)');
  assert.ok(!head.includes('X-Forwarded-For') && !head.includes('Profile-Extra'), 'no address known: read from loopback, as before');
  const far = videoArgs(src, 'tok', 0, 480, true, true, 'h264', 0, 1, { id: 'abcd1234', name: 'Tesla', ip: '203.0.113.7' });
  const farHead = far[far.indexOf('-headers') + 1];
  assert.ok(farHead.includes('X-Forwarded-For: 203.0.113.7\r\n'), 'Plex shows the car\'s own address');
  assert.ok(farHead.includes('X-Plex-Client-Profile-Extra: add-direct-play-profile('), 'a profile, so Plex lets the forwarded read through');

  const sw = videoArgs({ ...src, hdr: false }, 'tok', 0, 480, false, true, 'h264');
  assert.ok(!sw.includes('-hwaccel') && sw.includes('-init_hw_device'), 'CPU decode, iGPU encode');
  assert.equal(at(sw, '-vf'), 'fps=24,scale=848:480,format=nv12,hwupload');

  const mpeg = videoArgs({ ...src, hdr: false }, 'tok', 0, 480, true, false, 'mpeg1');
  assert.equal(at(mpeg, '-c:v'), 'mpeg1video');
  assert.equal(at(mpeg, '-vf'), 'fps=24,scale_vaapi=w=854:h=-2:format=yuv420p,hwdownload,format=yuv420p');
  assert.ok(mpeg.includes('-an'));

  // 1080p: H.264 only; MPEG-1 asked for it gets 720p.
  assert.equal(stream.qualityOf('1080'), 1080);
  assert.deepEqual(h264Size(src, 1080), { w: 1920, h: 1088 });
  const full = videoArgs({ ...src, hdr: false }, 'tok', 0, 1080, true, false, 'h264');
  assert.equal(at(full, '-vf'), 'fps=24,scale_vaapi=w=1920:h=1088:format=nv12');
  assert.equal(at(full, '-b:v'), '3500k');
  const mpegFull = videoArgs({ ...src, hdr: false }, 'tok', 0, 1080, true, false, 'mpeg1');
  assert.equal(at(mpegFull, '-vf'), 'fps=24,scale_vaapi=w=1280:h=-2:format=yuv420p,hwdownload,format=yuv420p');
});

test('without a working iGPU encoder, every canvas stream is MPEG-1', () => {
  assert.deepEqual(stream.canvasCodecs(), ['mpeg1'], 'until the startup probe says otherwise');
  assert.equal(stream.codecOf('h264'), 'mpeg1');
  assert.equal(stream.codecOf('vp9'), 'mpeg1');
});

// A party stream's sink fed ffmpeg-like output in awkward chunk sizes.
function feed(b, frames, chunk = 1000) {
  const all = Buffer.concat(Array.from({ length: frames }, (_, n) => frame(n)));
  for (let i = 0; i < all.length; i += chunk) b.sink.write(all.subarray(i, i + chunk));
  return all;
}
function fakeRes() {
  const res = { written: [], headers: null, writableLength: 0 };
  res.writeHead = (status, headers) => { res.headers = headers; };
  res.write = (b) => { res.written.push(Buffer.from(b)); return true; };
  res.on = () => {};
  res.end = () => {};
  return res;
}

test('a party stream: its clock from the video PTS, and new cars start at the last keyframe', () => {
  const { create } = broadcast._test;
  const b = create('P:1:1:h264:480', 'P:1:1', 30, 'h264', 480);
  b.sink.onClose(() => {});
  const fed = feed(b, FPS * 2 + 5); // two keyframes and five frames on
  assert.equal(b.position().toFixed(2), (30 + (FPS * 2 + 4) / FPS).toFixed(2));
  assert.equal(b.joinPosition(), 32, 'where the cached keyframe is');

  const res = fakeRes();
  b.attach(res);
  assert.equal(res.headers['X-Stream-Pos'], '32.000');
  const sent = Buffer.concat(res.written);
  const fromKey = fed.subarray(FPS * 2 * 4 * TS); // frame 48 on: 4 packets a frame
  assert.ok(sent.equals(fromKey), 'exactly the stream from the keyframe on, packet for packet');
  b.sink.end();
});

test('an MPEG-1 party stream starts a new car on the next packet boundary', () => {
  const { create } = broadcast._test;
  const b = create('Q:1:1:mpeg1:480', 'Q:1:1', 0, 'mpeg1', 480);
  b.sink.onClose(() => {});
  const all = Buffer.concat([0, 1, 2, 3, 4, 5].map((n) => frame(n)));
  b.sink.write(all.subarray(0, 1000)); // the car arrives mid-packet
  const res = fakeRes();
  b.attach(res);
  b.sink.write(all.subarray(1000));
  const sent = Buffer.concat(res.written);
  assert.equal(sent[0], 0x47, 'starts on a packet');
  assert.ok(sent.equals(all.subarray(6 * TS)), 'from the first whole packet after it arrived');
  b.sink.end();
});

test('loudness: each title brought to the same level before Boost and Night', () => {
  const { gainOf, medianOf } = require('../server/loudness')._test;
  assert.equal(gainOf(-34.3), 7.3, 'a quiet mix raised');
  assert.equal(gainOf(-21.6), -5.4, 'a loud one lowered');
  assert.equal(gainOf(-60), 15, 'never more than 15 dB up');
  assert.equal(medianOf([...Array(700).keys()].map((i) => -40 + i / 100)), -36.5, 'the typical moment');
  assert.equal(medianOf([-20, -21]), null, 'too little sound to say');
  assert.equal(gainOf(null), null, 'not measured');
});

test('the viewer\'s address: forwarded to Plex when real, never loopback', () => {
  const plex = require('../server/plextv');
  assert.equal(plex.cleanDevice({ id: 'abcd1234', name: 'Tesla' }, '::ffff:203.0.113.7').ip, '203.0.113.7');
  assert.equal(plex.cleanDevice({ id: 'abcd1234', name: 'Tesla' }, '192.168.0.40').ip, '192.168.0.40', 'a LAN address: Plex shows the car as lan');
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'nonsense', undefined]) {
    assert.equal(plex.cleanDevice({ id: 'abcd1234', name: 'Tesla' }, ip).ip, null, String(ip));
  }
  assert.equal(plex.headers('t', { id: 'abcd1234', name: 'Tesla', ip: '203.0.113.7' })['X-Forwarded-For'], '203.0.113.7');
  assert.ok(!('X-Forwarded-For' in plex.headers('t', null)), 'FSP\'s own requests stay its own');
});

test('a read Plex refuses with the address forwarded falls back to loopback', async () => {
  const http = require('http');
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(req.url.startsWith('/big') ? 500 : 206).end('x');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const at = `http://127.0.0.1:${server.address().port}`;
  const dev = { id: 'abcd1234', name: 'Tesla', ip: '203.0.113.7' };
  try {
    assert.equal(await stream._test.forwardable({ url: `${at}/small` }, 'tok', dev), dev, 'Plex takes it: forwarded');
    assert.equal(seen[0]['x-forwarded-for'], '203.0.113.7');
    assert.equal(seen[0].range, 'bytes=0-0', 'checked with one byte');
    assert.equal((await stream._test.forwardable({ url: `${at}/big` }, 'tok', dev)).ip, null, 'over Plex\'s remote limit: loopback');
    assert.equal(await stream._test.forwardable({ url: `${at}/small` }, 'tok', null), null, 'no player: nothing to check');
    assert.equal(seen.length, 2);
  } finally {
    server.close();
  }
});

test('a Plex server counts even when plex.tv leaves "server" out of what it provides', () => {
  const { isPlexServer } = require('../server/auth');
  assert.equal(isPlexServer({ product: 'Plex Media Server', provides: 'sync' }), true);
  assert.equal(isPlexServer({ product: 'Plex Media Server', provides: 'server' }), true);
  assert.equal(isPlexServer({ provides: 'server,client' }), true);
  assert.equal(isPlexServer({ product: 'Plexamp', provides: 'client,player,pubsub-player' }), false);
  assert.equal(isPlexServer({ product: 'Plex for Roku', provides: 'player,pubsub-player' }), false);
});

test('Skip Credits: a credits part is the last only when it runs to the end, whatever Plex calls final', () => {
  const { markersOf } = stream._test;
  const min = 60000;
  // Plex found the credits before the post-credits scene and called them final
  assert.deepEqual(markersOf([{ type: 'credits', startTimeOffset: 120 * min, endTimeOffset: 126 * min, final: true }], 130 * min),
    [{ type: 'credits', start: 120 * min, end: 126 * min }], 'a scene after: Skip Credits goes to it');
  assert.deepEqual(markersOf([{ type: 'credits', startTimeOffset: 120 * min, endTimeOffset: 130 * min - 5000 }], 130 * min),
    [{ type: 'credits', start: 120 * min, end: 130 * min - 5000, final: true }], 'to the end: the last part');
  assert.deepEqual(markersOf([{ type: 'intro', startTimeOffset: 0, endTimeOffset: 30000, final: true }], 30000)[0].final, undefined, 'an intro is never final');
  assert.equal(markersOf([{ type: 'credits', startTimeOffset: 1, endTimeOffset: 2, final: true }], 0)[0].final, true, 'no duration: Plex decides');
});

test("Skip Credits: another copy of the film lends its credits parts when Plex found more in it (Brand New Day's)", () => {
  const { markersOf } = stream._test;
  const mk = (type, s, e, final) => ({ type, startTimeOffset: s, endTimeOffset: e, ...(final ? { final: true } : {}) });
  // Plex's own markers for the two copies on the server
  const own = [mk('credits', 8134138, 8702376, true)]; // 1080p: one part to the end
  const uhd = { duration: 8700640, Media: [{ duration: 8700693 }], Marker: [mk('credits', 8270614, 8670614), mk('credits', 8688614, 8700683, true)] };
  const shift = 8702375 - 8700693;
  assert.deepEqual(markersOf(own, 8702375, [uhd]), [
    { type: 'credits', start: 8270614 + shift, end: 8670614 + shift },
    { type: 'credits', start: 8688614 + shift, end: 8700683 + shift, final: true },
  ], 'the 4K parts, lined up on the end: Skip Credits lands in the scene');
  assert.deepEqual(markersOf(own, 8702375 + 60000, [uhd]).length, 1, 'another cut (a minute longer): its own');
  assert.deepEqual(markersOf([], 8702375, [{ Media: [{ duration: 8702000 }], Marker: [mk('intro', 1000, 60000)] }]),
    [{ type: 'intro', start: 1000, end: 60000 }], 'no intro of its own: the copy\'s, lined up on the start');
});
