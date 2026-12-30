// A following screen: what it decides (public/follow.js), and the buffered player it moves
// (public/h264.js, Steady), with a stand-in audio device and decoder on a made-up clock.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Clock, Follower } = require('../public/follow');

test('the clock goes by the quickest answer, and gives way when this device\'s was set', () => {
  const c = new Clock();
  c.heard(10_000 + 2000, 0, 4000); // 2 s each way, at most
  c.heard(15_040, 5000, 5080); // off 10,000, 40 ms each way
  c.heard(22_500, 11_000, 13_500); // slow: ignored
  assert.equal(c.toLocal(20_000), 10_000);
  c.heard(30_000, 80_000, 80_100); // this clock jumped ahead
  assert.equal(Math.round(c.toLocal(30_000)), 80_050);
});

test('one late report moves nothing; a skip counts at once', () => {
  const f = new Follower();
  for (let i = 0; i < 4; i++) f.hear({ ch: '1', pos: 100 + i * 5, at: i * 5000 });
  f.hear({ ch: '1', pos: 119.2, at: 20_000 }); // 0.8 s out
  assert.ok(Math.abs(f.by(20_000, 120)) < 0.01);
  f.hear({ ch: '1', pos: 155, at: 25_000 });
  assert.ok(Math.abs(f.by(25_000, 125) - 30) < 0.01);
});

test('out loud it hardly changes speed; standing still with the primary; new streams back off', () => {
  const f = new Follower();
  f.hear({ ch: '1', pos: 100, at: 0 });
  assert.equal(f.step({ now: 0, place: 99, have: 30, muted: true }).rate, 1.1);
  assert.equal(f.step({ now: 0, place: 99, have: 30, muted: false }).rate, 1.01);
  f.hear({ ch: '1', pos: 100, at: 0, waiting: true });
  assert.ok(f.step({ now: 9000, place: 100.2, have: 30, muted: true }).freeze);
  f.hear({ ch: '1', pos: 100, at: 0 });
  let n = 0;
  for (let t = 0; t < 420_000; t += 1000) if (f.step({ now: t, place: 100 + t / 1000 + 20, have: 30, muted: true }).restart) n++;
  assert.ok(n <= 6, `${n} new streams in 7 minutes at worst (it was 41)`);
});

// ---------- the player ----------
function rig({ align } = {}) {
  let ms = 1000;
  const win = {}, frame = 1152 / 44100;
  const env = {
    window: win, performance: { now: () => ms }, navigator: { userAgent: '' }, console, setTimeout, setInterval, clearInterval,
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, createElement: () => ({ getContext: () => null }) },
    location: { search: '' }, localStorage: { getItem: () => null, setItem() {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/h264.js'), 'utf8'), env);
  const played = [];
  const ctx = {
    state: 'running', get currentTime() { return ms / 1000; }, resume: async () => {},
    createBuffer: (ch, n, rate) => ({ duration: n / rate, getChannelData: () => ({ set() {} }) }),
    createBufferSource() {
      const s = { playbackRate: { value: 1 }, connect() {}, disconnect() {}, start(when, off) { s.when = when; s.off = off; played.push(s); }, stop() { if (s.when > ctx.currentTime) s.never = true; else s.cut = ctx.currentTime; } };
      return s;
    },
  };
  const player = {
    options: { align, onState: (s) => states.push(s), onSkipped: (n) => { skipped += n; } }, source: {}, destroy() {},
    audioOut: { context: ctx, gain: { gain: {} }, destination: {}, volume: 0 },
    audio: {
      firstPts: 0, lastPts: 0, decodedTime: 0, bits: { bytes: [] },
      decode() {
        if (this.decodedTime + frame > this.lastPts) return false;
        ms += 0.2; // a fifth of a millisecond each
        player.audioOut.play(44100, new Float32Array(1152), new Float32Array(1152));
        this.decodedTime += frame;
        return true;
      },
    },
    video: { decode() {}, skipTo(pts) { this.from = pts; return 24; } },
  };
  const states = [];
  let skipped = 0;
  win.H264.limitBuffer(player, 60);
  const run = (secs, each) => { for (const end = ms + secs * 1000; ms < end;) { ms += 16; player.updateForStreaming(); if (each) each(ms); } };
  return { player, st: player.steady, run, states, played, now: () => ms, skipped: () => skipped };
}
// What's heard, piece after piece: no two at once, and no silence between.
function unbroken(played) {
  const p = played.filter((s) => !s.never);
  let worst = 0;
  for (let i = 1; i < p.length; i++) {
    const end = p[i - 1].when + (1152 / 44100 - p[i - 1].off) / p[i - 1].playbackRate.value;
    worst = Math.max(worst, Math.abs(p[i].when - end));
  }
  return worst < 1e-6;
}

test('the player: a change of speed leaves no gap, and its time follows', () => {
  const r = rig();
  r.player.audio.lastPts = 60;
  r.run(3);
  const t = r.st.time(), at = r.now();
  r.st.setRate(1.1);
  r.run(10);
  assert.ok(Math.abs((r.st.time() - t) - ((r.now() - at) / 1000) * 1.1) < 0.05);
  r.st.setRate(1);
  r.run(3);
  assert.ok(unbroken(r.played));
});

test('the player: stands still, skips and holds without a new stream', () => {
  const r = rig();
  r.player.audio.lastPts = 60;
  r.run(3);
  r.st.freeze();
  const t = r.st.time();
  r.run(20);
  assert.equal(r.st.time(), t);
  r.st.thaw();
  r.run(1);
  assert.ok(Math.abs(r.st.time() - t - 1) < 0.15);
  const u = r.st.time();
  assert.ok(r.st.shift(20));
  r.run(1);
  assert.ok(r.st.time() > u + 20 && r.st.time() < u + 21.1);
  assert.equal(r.skipped(), 24);
  const w = r.st.time();
  assert.ok(r.st.shift(-3));
  r.run(2);
  assert.ok(!r.st.moving() && Math.abs(r.st.time() - w) < 0.1);
  r.run(2);
  assert.ok(r.st.moving() && Math.abs(r.st.time() - w - 1) < 0.15);
  assert.equal(r.st.shift(50), false, 'more than it has');
});

// Both together, as app.js puts them: a primary on a real clock, reports every 5 s that take
// up to 4 s to arrive, and a follower whose network drops out.
function drive({ secs, primary, late = () => 0.3, outage = () => false, ahead = 60, cost = 3 }) {
  const f = new Follower(), log = [], mail = [];
  let r, born, off0, next = 0, second = 0, worst = 0, inSync = 0, looked = 0, wall = 0;
  const open = () => {
    const base = f.startAt(wall * 1000);
    off0 = wall; born = base;
    r = rig({ align: (film) => f.align(wall * 1000, born + film) });
  };
  f.hear({ ch: '1', at: 0, ...primary(0) });
  open();
  while (wall < secs) {
    if (wall >= next) { next += 5; mail.push({ due: wall + late(wall), o: { ch: '1', at: wall * 1000, ...primary(wall) } }); }
    for (let i = 0; i < mail.length;) if (mail[i].due <= wall) f.hear(mail.splice(i, 1)[0].o); else i++;
    // the stream: nothing for `cost` seconds, then up to a minute ahead, unless the network's out
    const a = r.player.audio;
    if (wall - off0 > cost && !outage(wall)) a.lastPts = Math.min(a.lastPts + 1, (r.st.time() || 0) + ahead);
    const from = r.now();
    r.run(0.05);
    wall += (r.now() - from) / 1000; // one clock for both
    if (wall < second) continue;
    second += 1;
    const st = r.st, place = () => born + st.time(), p = primary(wall);
    if (st.frozen) { if (!f.still()) { f.settle(); st.thaw(); } } else if (st.moving()) {
      const d = f.step({ now: wall * 1000, place: place(), have: st.have(), muted: true });
      if (d.freeze) { st.setRate(1); st.freeze(); }
      else if (d.restart) { log.push(`restart ${wall | 0}`); f.settle(); open(); }
      else if (d.skip) { log.push(`skip ${wall | 0} ${d.skip.toFixed(1)}`); st.setRate(1); if (st.shift(d.skip)) f.settle(); }
      else st.setRate(d.rate);
    }
    if (wall > 30 && r.st.state === 'playing') { const by = Math.abs(p.pos - place()); looked++; worst = Math.max(worst, by); if (by < 0.15) inSync++; }
  }
  return { log, worst, share: inSync / looked };
}

test('a plain drive: level within 0.15 s throughout, with no skip and no new stream', () => {
  const d = drive({ secs: 300, primary: (t) => ({ pos: 100 + t }), late: (t) => (t * 7) % 4 });
  assert.deepEqual(d.log, []);
  assert.ok(d.worst < 0.15, `worst ${d.worst}`);
});
test('a slow start still comes in level', () => {
  const d = drive({ secs: 60, cost: 9, primary: (t) => ({ pos: 100 + t }) });
  assert.deepEqual(d.log, []);
  assert.ok(d.worst < 0.15, `worst ${d.worst}`);
});
test('the follower runs dry: level again by itself, with no new stream', () => {
  const d = drive({ secs: 300, primary: (t) => ({ pos: 100 + t }), outage: (t) => t > 60 && t < 150 });
  assert.ok(!d.log.some((x) => x.startsWith('restart')), d.log.join());
  assert.ok(d.share > 0.95, `level ${d.share}`);
});
test('the primary stalls 6 s, skips 30 s on, and drifts: followed with one move at most each', () => {
  const pos = (t) => (t < 60 ? 100 + t : t < 66 ? 160 : t < 120 ? 94 + t : 124 + t);
  const d = drive({ secs: 240, primary: (t) => ({ pos: pos(t), waiting: t >= 60 && t < 66 }) });
  assert.ok(d.log.length <= 3 && !d.log.some((x) => x.startsWith('restart')), d.log.join());
  assert.ok(d.share > 0.85, `level ${d.share}`);
});
test('the primary skips further than the follower has in hand: one new stream, at once', () => {
  const d = drive({ secs: 120, ahead: 20, primary: (t) => ({ pos: t < 60 ? 100 + t : 220 + t }) });
  assert.equal(d.log.length, 1, d.log.join());
  assert.ok(Number(d.log[0].split(' ')[1]) <= 63 && d.log[0].startsWith('restart'), d.log[0]);
  assert.ok(d.share > 0.85, `level ${d.share}`);
});
