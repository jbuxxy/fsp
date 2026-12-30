// Your screens in step: the routes over screens.js (shared with BuxTV). Each open page is a
// screen; a person's screens (the same Plex account, or Home profile) can follow one that's
// playing, and stay with what it plays, where it is in it, and whether it's paused.
//
//   POST /screens/now     what this screen plays (every few seconds, and at each change)
//   GET  /screens         the person's other screens, and this one's place (me)
//   GET  /screens/events  this screen's event stream (sync, role, screens)
//   POST /screens/follow  { target }: follow that screen (whichever of its group leads)
//   POST /screens/primary this screen leads its group from now on
//   POST /screens/moved   a follower's note of a skip, a hold or a new stream (logged)
//   POST /screens/leave   stop following (a primary leaving hands over)
const express = require('express');
const { isKey } = require('./library');
const { createScreens } = require('./screens');

const screens = createScreens();
const SCREEN = /^[\w-]{8,40}$/;
const NAMES = new Set(['Tesla', 'iPhone', 'iPad', 'Android', 'Mac', 'Windows', 'Linux', 'Browser']);
const deviceOf = (b) => (NAMES.has(b && b.dname) ? (b.dname === 'Browser' ? 'Computer' : b.dname) : 'Another screen');
const userOf = (req) => String(req.session.userId);

const router = express.Router();
const body = express.json({ limit: '4kb' });
const screenOf = (v) => (SCREEN.test(String(v || '')) ? String(v) : null);

router.post('/screens/now', body, (req, res) => {
  const b = req.body || {};
  const screen = screenOf(b.screen);
  if (!screen) return res.status(400).json({ error: 'Bad screen' });
  const p = b.playing;
  // at: when pos was true, by this server's clock (the page works it out): a report held up
  // on its way is carried on by that long.
  const moving = p && typeof p === 'object' && p.paused !== true && p.waiting !== true;
  const late = moving && Number.isFinite(p.at) ? Math.min(30, Math.max(0, (Date.now() - p.at) / 1000)) : 0;
  // ch: the title's key. pos: seconds into it. video: a phone's or computer's own player.
  const playing = p && typeof p === 'object' && isKey(p.ch)
    ? { ch: String(p.ch), name: String(p.name || '').slice(0, 80), behind: 0, pts: null, pos: Number.isFinite(p.pos) ? Math.max(0, p.pos) + late : 0, video: p.video === true, paused: p.paused === true, waiting: p.waiting === true, muted: p.muted === true }
    : null;
  screens.report(userOf(req), screen, playing, deviceOf(b), b.car === true, null, String(b.build || '').slice(0, 40), false, b.closed === true);
  res.json({ ok: true });
});

// What a follower did to stay in step, a line in the log for each: { did, by, have }.
router.post('/screens/moved', body, (req, res) => {
  const b = req.body || {};
  const n = (v) => (Number.isFinite(v) ? v.toFixed(2) : '?');
  if (!['skip', 'hold', 'restart', 'level'].includes(b.did)) return res.status(400).json({ error: 'Bad move' });
  console.log(`[follow] ${req.session.username} ${deviceOf(b)} ${b.did}: ${n(b.by)} s off, ${n(b.have)} s in hand`);
  res.json({ ok: true });
});

router.get('/screens', (req, res) => {
  const screen = screenOf(req.query.screen) || '';
  res.set('Cache-Control', 'no-store');
  res.json({ screens: screens.others(userOf(req), screen), me: screens.self(userOf(req), screen), now: Date.now() });
});

router.get('/screens/events', (req, res) => {
  const screen = screenOf(req.query.screen);
  if (!screen) return res.status(400).end();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  res.write(': open\n\n');
  if (!screens.listen(userOf(req), screen, deviceOf(req.query), res)) res.end();
});

router.post('/screens/follow', body, (req, res) => {
  const b = req.body || {};
  const screen = screenOf(b.screen), target = screenOf(b.target);
  if (!screen || !target) return res.status(400).json({ error: 'Bad screen' });
  const me = screens.follow(userOf(req), screen, target, deviceOf(b));
  res.json({ ok: !!me, me });
});

router.post('/screens/primary', body, (req, res) => {
  const screen = screenOf((req.body || {}).screen);
  if (!screen) return res.status(400).json({ error: 'Bad screen' });
  res.json({ ok: screens.makePrimary(userOf(req), screen), me: screens.self(userOf(req), screen) });
});

router.post('/screens/leave', body, (req, res) => {
  const screen = screenOf((req.body || {}).screen);
  if (!screen) return res.status(400).json({ error: 'Bad screen' });
  res.json({ ok: screens.leave(userOf(req), screen) });
});

module.exports = { router };
