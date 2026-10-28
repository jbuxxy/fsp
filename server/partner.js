// Partner API for Frunk Watch Party. Frunk's server (never a browser) asks for a party's
// car stream with the party host's own Plex key, so only what the host can play plays.
// Needs PARTNER_SECRET, and refuses anything that came in through the public proxy:
// Frunk calls over the LAN. Otherwise every route answers 404, as if it weren't here.
const crypto = require('crypto');
const express = require('express');
const library = require('./library');
const stream = require('./stream');
const broadcast = require('./broadcast');
const store = require('./store');

const SECRET = process.env.PARTNER_SECRET || '';

function allowed(req) {
  if (!SECRET || !req.get('x-plex-token')) return false;
  if (req.get('x-forwarded-for') || req.get('x-real-ip') || req.get('forwarded')) return false;
  const got = Buffer.from(String(req.get('authorization') || '').replace(/^Bearer /, ''));
  const want = Buffer.from(SECRET);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const router = express.Router();
router.use((req, res, next) => (allowed(req) ? next() : res.status(404).end()));
router.use((req, res, next) => {
  req.session = { serverToken: req.get('x-plex-token'), username: 'Frunk party' };
  next();
});

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    const status = [400, 404, 429].includes(e.status) ? e.status : e.status === 401 || e.status === 403 ? 403 : 502;
    if (status === 502) console.error('[partner]', e.message);
    if (!res.headersSent) res.status(status).json({ error: status === 429 ? 'Too many streams' : status === 502 ? 'Plex request failed' : 'Not available' });
  });

// What the car player needs up front: length and frame rate.
router.get('/info', wrap(async (req, res) => {
  if (!library.isKey(req.query.id)) return res.status(400).end();
  const src = await stream.resolve(req.session, req.query.id, 720);
  res.json({ title: src.item.title, duration: src.duration, fps: src.fps, codecs: stream.canvasCodecs() });
}));

// The party's shared car stream. key: one stretch of continuous party playback
// (Frunk changes it on pause, seek or a new title); pos: where it starts, in seconds;
// codec (h264 | mpeg1) and q (360 | 480 | 720 | 1080): what this car plays.
router.get('/party', wrap(async (req, res) => {
  const { id, key, pos } = req.query;
  if (!library.isKey(id) || !/^[\w:.-]{1,120}$/.test(String(key || ''))) return res.status(400).end();
  await broadcast.join(res, key, req.session, id, pos, { codec: req.query.codec, q: stream.qualityOf(req.query.q) });
}));

// A car's ticket to that same stream, fetched straight from FSP's public address
// (/car/:ticket) instead of through Frunk, which then has no video to pass on. It holds
// the host's Plex key on this side, works once, and only for a minute.
const TICKET_MS = 60000;
const tickets = new Map(); // ticket -> { session, id, key, pos, codec, q, exp }
router.post('/ticket', express.json({ limit: '4kb' }), (req, res) => {
  const { id, key, pos, codec, q } = req.body || {};
  if (!library.isKey(id) || !/^[\w:.-]{1,120}$/.test(String(key || ''))) return res.status(400).end();
  const now = Date.now();
  for (const [t, v] of tickets) if (v.exp < now) tickets.delete(t);
  const ticket = crypto.randomBytes(18).toString('base64url');
  tickets.set(ticket, { session: req.session, id: String(id), key: String(key), pos: Number(pos) || 0, codec, q: stream.qualityOf(q), exp: now + TICKET_MS });
  res.json({ ticket });
});
// The stream behind a ticket (once), or null.
function redeem(ticket) {
  const t = tickets.get(String(ticket || ''));
  if (!t) return null;
  tickets.delete(String(ticket));
  return t.exp >= Date.now() ? t : null;
}

// The libraries FSP shows for this key (the same Plex libraries minus a copy, like a
// 4K library whose titles all have a smaller version), so Frunk's FSP tab matches.
router.get('/sections', wrap(async (req, res) => {
  res.json({ ids: (await library.visibleSections(req.session.serverToken)).map((s) => s.id) });
}));

// The copy FSP plays for a title (a 4K item's 1080p twin, when there is one), so a Frunk
// party's phones get it from Plex too instead of a 4K transcode.
router.get('/twin', wrap(async (req, res) => {
  if (!library.isKey(req.query.id)) return res.status(400).end();
  const token = req.session.serverToken;
  const item = await library.lighterTwin(token, await library.getItem(token, req.query.id));
  res.json({ id: String(item.ratingKey) });
}));

// A car note from Frunk's car player (after a party car's first minute, or when it
// steps down), saved with the others for the owner's Car check page.
router.post('/note', express.json({ limit: '16kb' }), (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const user = String(body.user || 'Someone').slice(0, 60);
  store.saveReport('car-note', { ...body, user: `${user} (Frunk party)`, via: 'frunk', at: new Date().toISOString() });
  res.json({ ok: true });
});

router.get('/stats', (req, res) => res.json({ max: stream.MAX_STREAMS, parties: broadcast.stats() }));

module.exports = { router, redeem, enabled: () => !!SECRET };
