// The phone/computer player: Plex's own HLS (it repackages when the device can play
// the file, or transcodes on the iGPU when it can't) relayed through FSP, so the
// device's hardware does the decoding and FSP only passes bytes along. Only the
// Tesla needs the canvas player (stream.js). Addresses are short aliases, so Plex
// tokens never reach the browser. Same approach as Frunk's Watch Party stream relay.
const crypto = require('crypto');
const express = require('express');
const { Readable } = require('stream');
const plex = require('./plextv');
const library = require('./library');
const limit = require('./limit');

const PIECE_WAIT_MS = 10000; // Plex converts as it goes; a piece can be "not found" briefly
const IDLE_MS = 3 * 60000; // a session nobody fetched from this long is stopped

// Per quality: what Plex may send. Above this it transcodes (on the iGPU); at or below,
// it just repackages the original. "orig" (the default) is full quality up to 1080p.
const QUALITY = {
  orig: { maxVideoBitrate: 20000, videoResolution: '1920x1080' },
  1080: { maxVideoBitrate: 8000, videoResolution: '1920x1080' },
  720: { maxVideoBitrate: 4500, videoResolution: '1280x720' },
  480: { maxVideoBitrate: 2500, videoResolution: '854x480' },
};
// Viewers outside the house: Plex only ever sees FSP on 127.0.0.1, so it can't
// apply its own remote limit (set to fit the home uplink). FSP applies it here.
const REMOTE_MAX_KBPS = parseInt(process.env.REMOTE_MAX_KBPS, 10) || 8000;
const LAN = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
const isRemote = (req) => !LAN.test(String(req.ip || '').replace(/^::ffff:/, ''));

const sessions = new Map(); // hid -> session
const bySid = new Map(); // FSP login session -> hid (one HLS session each)

limit.count(() => [...sessions.values()].map((s) => s.who));

function stopSession(hid) {
  const s = sessions.get(hid);
  if (!s) return;
  sessions.delete(hid);
  if (bySid.get(s.sid) === hid) bySid.delete(s.sid);
  clearInterval(s.keepAlive);
  const qs = new URLSearchParams({ session: s.plexSession });
  plex.pms(`/video/:/transcode/universal/stop?${qs}`, s.token, { json: false, device: s.device }).catch(() => {});
}

setInterval(() => {
  for (const [hid, s] of sessions) if (Date.now() - s.used > IDLE_MS) stopSession(hid);
}, 30000).unref();

async function startSession(sid, token, id, q, remote, device, who) {
  const old = bySid.get(sid);
  if (old) stopSession(old);
  const asked = await library.getItem(token, id); // also the authorization check
  if (!library.PLAYABLE.has(asked.type)) throw new plex.PlexError(400, 'Not playable');
  // 1080p is the most this player asks for, so a 4K item plays from its 1080p copy when
  // there is one: Plex can then send that file as-is instead of transcoding 4K.
  const item = await library.lighterTwin(token, asked);
  const want = QUALITY[q] || QUALITY.orig;
  const maxKbps = remote ? Math.min(want.maxVideoBitrate, REMOTE_MAX_KBPS) : want.maxVideoBitrate;
  const plexSession = crypto.randomUUID();
  const as = plex.headers(null, device); // this viewer's own player in Plex/Tautulli
  const params = new URLSearchParams({
    path: `/library/metadata/${item.ratingKey}`, mediaIndex: '0', partIndex: '0', protocol: 'hls',
    fastSeek: '1', location: remote ? 'wan' : 'lan', directPlay: '0', directStream: '1', directStreamAudio: '1',
    videoQuality: '100', subtitles: 'auto', videoResolution: want.videoResolution, maxVideoBitrate: String(maxKbps),
    session: plexSession, 'X-Plex-Session-Identifier': plexSession,
    'X-Plex-Client-Identifier': as['X-Plex-Client-Identifier'], 'X-Plex-Product': plex.PRODUCT,
    'X-Plex-Platform': as['X-Plex-Platform'], 'X-Plex-Device': as['X-Plex-Device'], 'X-Plex-Device-Name': as['X-Plex-Device-Name'],
  });
  const universal = '/video/:/transcode/universal';
  // Plex's own players ask for a decision first; without it Plex refuses some starts.
  const decision = (await plex.pms(`${universal}/decision?${params}`, token, { device })).MediaContainer || {};
  if (decision.generalDecisionCode >= 2000) {
    throw Object.assign(new Error(decision.generalDecisionText || "Plex can't play this"), { status: 422 });
  }
  const hid = crypto.randomBytes(12).toString('base64url');
  const s = {
    hid, sid, token, plexSession, device, who, used: Date.now(),
    urls: [], ids: new Map(), entryCopy: null,
    keepAlive: setInterval(() => plex.pms(`${universal}/ping?session=${plexSession}`, token, { json: false, device }).catch(() => {}), 30000),
  };
  s.keepAlive.unref();
  s.entry = alias(s, `${plex.PLEX_URL}${universal}/start.m3u8?${params}`);
  sessions.set(hid, s);
  bySid.set(sid, hid);
  return { hid, entry: s.entry, duration: item.duration || 0, maxKbps };
}

function alias(s, url) {
  let n = s.ids.get(url);
  if (n === undefined) {
    n = s.urls.push(url) - 1;
    s.ids.set(url, n);
  }
  const ext = /\.(m3u8|ts|m4s|mp4|aac|vtt)$/.exec(new URL(url).pathname);
  return `${n}.${ext ? ext[1] : 'bin'}`;
}

function urlOf(s, name) {
  const url = s.urls[Number((/^(\d+)\./.exec(name) || [])[1])];
  return url && alias(s, url) === name ? url : null;
}

function rewrite(s, text, base) {
  return text.split('\n').map((line) => {
    const l = line.trim();
    if (!l) return line;
    if (l.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${alias(s, new URL(u, base).href)}"`);
    return alias(s, new URL(l, base).href);
  }).join('\n');
}

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    const status = [400, 404, 422, 429].includes(e.status) ? e.status : 502;
    if (status === 502) console.error('[hls]', e.message);
    if (!res.headersSent) res.status(status).json({ error: status === 422 || e.limit ? e.message : status === 502 ? 'Plex request failed' : 'Not available' });
  });

const router = express.Router();

router.post('/hls/start', express.json({ limit: '2kb' }), wrap(async (req, res) => {
  const { id } = req.body || {};
  if (!library.isKey(id)) return res.status(400).json({ error: 'Bad id' });
  const q = QUALITY[req.body.q] ? String(req.body.q) : 'orig';
  const remote = isRemote(req);
  const device = plex.cleanDevice(req.body.device, req.ip);
  await limit.allow(req.session, req.sid, device);
  const r = await startSession(req.sid, req.session.serverToken, id, q, remote, device, limit.playerOf(req.session, req.sid, device))
    .finally(() => limit.started(req.session, req.sid, device));
  console.log(`[hls] ${req.session.username} id=${id} q=${q} ${remote ? `remote (≤${r.maxKbps} kbps)` : 'lan'}`);
  res.json({ src: `/api/hls/${r.hid}/${r.entry}`, duration: r.duration });
}));

router.delete('/hls', (req, res) => {
  const hid = bySid.get(req.sid);
  if (hid) stopSession(hid);
  res.json({ ok: true });
});

router.get('/hls/:hid/:file', wrap(async (req, res) => {
  const s = sessions.get(req.params.hid);
  if (!s || s.sid !== req.sid) return res.status(404).end();
  const url = urlOf(s, req.params.file);
  if (!url) return res.status(404).end();
  s.used = Date.now();
  const isEntry = req.params.file === s.entry;
  const headers = plex.headers(s.token, s.device);
  delete headers.Accept;
  if (req.headers.range) headers.range = req.headers.range;
  let r;
  if (isEntry && s.entryCopy) {
    r = null;
  } else {
    const get = () => fetch(url, { headers, signal: AbortSignal.timeout(60000) });
    r = await get();
    const until = Date.now() + PIECE_WAIT_MS;
    while (r.status === 404 && !/\.m3u8$/.test(req.params.file) && Date.now() < until) {
      await r.arrayBuffer().catch(() => {});
      await new Promise((ok) => setTimeout(ok, 700));
      r = await get();
    }
    if (!r.ok) return res.status(r.status === 404 ? 404 : 502).end();
  }
  const type = r ? r.headers.get('content-type') || 'application/octet-stream' : 'application/vnd.apple.mpegurl';
  if (/\.m3u8$/.test(req.params.file) || /mpegurl/i.test(type)) {
    // The first playlist is kept, so every request gets the same start (asking Plex
    // again can restart the conversion).
    if (isEntry && !s.entryCopy) s.entryCopy = { text: await r.text(), url: r.url };
    const text = isEntry ? s.entryCopy.text : await r.text();
    const base = isEntry ? s.entryCopy.url : r.url;
    res.set({ 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    return res.send(rewrite(s, text, base));
  }
  const out = { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' };
  for (const h of ['content-length', 'content-range', 'accept-ranges']) if (r.headers.get(h)) out[h] = r.headers.get(h);
  res.writeHead(r.status, out);
  const body = Readable.fromWeb(r.body);
  req.on('close', () => body.destroy());
  body.pipe(res);
}));

function stopAll() {
  for (const hid of [...sessions.keys()]) stopSession(hid);
}

module.exports = { router, stopAll };
