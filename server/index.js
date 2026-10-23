const path = require('path');
const fs = require('fs');
const express = require('express');
const { WebSocketServer } = require('ws');
const store = require('./store');
const plex = require('./plextv');
const auth = require('./auth');
const library = require('./library');
const stream = require('./stream');
const partner = require('./partner');
const broadcast = require('./broadcast');
const hls = require('./hls');

const PORT = /^\d+$/.test(process.env.PORT || '') ? Number(process.env.PORT) : 8742; // 0: any free port
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
// A reverse proxy terminates TLS; trust X-Forwarded-* from loopback and private ranges.
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback, uniquelocal');

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('X-Robots-Tag', 'noindex, nofollow'); // link previews yes, search engines no
  next();
});

app.get('/healthz', (req, res) => res.send('ok'));

app.use('/auth', auth.router);
// Frunk Watch Party (server to server, LAN only, shared secret): see partner.js
app.use('/partner', partner.router);
// A Watch Party car's stream, straight from here with a ticket Frunk got for it (partner.js
// /ticket). Frunk's page fetches it from another origin; the ticket is the only key.
app.get('/car/:ticket', async (req, res) => {
  const t = partner.redeem(req.params.ticket);
  if (!t) return res.status(404).end();
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Stream-Pos' });
  try {
    await broadcast.join(res, t.key, t.session, t.id, t.pos, { codec: t.codec, q: t.q });
  } catch (e) {
    if (!res.headersSent) res.status(e.status === 429 ? 429 : 502).json({ error: e.status === 429 ? 'Too many streams' : 'Not available' });
  }
});

const api = express.Router();
api.use((req, res, next) => {
  if (req.method !== 'GET' && !auth.sameOrigin(req)) return res.status(403).json({ error: 'Bad origin' });
  next();
});
api.use(auth.requireAuth);
api.get('/me', (req, res) => {
  const s = req.session;
  res.json({ username: s.username, thumb: s.thumb, isOwner: !!s.isOwner, owner: store.state.owner && store.state.owner.username });
});
// Owner only: the saved car notes and car checks, newest first, for the car check page.
api.get('/admin/car-notes', (req, res) => {
  if (!req.session.isOwner) return res.status(404).end();
  const dir = store.REPORTS_DIR;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^car-(note|check)-\d+\.json$/.test(f)); } catch (e) { /* none yet */ }
  const notes = files
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { return null; } })
    .filter(Boolean)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 300);
  res.json(notes);
});

// ---------- the car check's pass-through test (owner only) ----------
// A 1080p title of each kind the car might decode itself, from the libraries.
const SAMPLE_KINDS = {
  h264: (m) => m.videoCodec === 'h264' && /high/i.test(m.videoProfile || ''),
  hevc: (m) => m.videoCodec === 'hevc' && /^main$/i.test(m.videoProfile || ''),
  hevc10: (m) => m.videoCodec === 'hevc' && /main 10/i.test(m.videoProfile || ''),
};
api.get('/probe/samples', async (req, res) => {
  if (!req.session.isOwner) return res.status(404).end();
  const token = req.session.serverToken;
  const found = {};
  try {
    const sections = ((await plex.pms('/library/sections', token)).MediaContainer || {}).Directory || [];
    for (const s of sections.filter((d) => d.type === 'movie')) {
      const list = ((await plex.pms(`/library/sections/${s.key}/all?X-Plex-Container-Start=0&X-Plex-Container-Size=300`, token)).MediaContainer || {}).Metadata || [];
      for (const it of list) {
        const m = (it.Media || [])[0] || {};
        if (String(m.videoResolution) !== '1080') continue;
        for (const [kind, fits] of Object.entries(SAMPLE_KINDS)) {
          if (!found[kind] && fits(m)) found[kind] = { id: String(it.ratingKey), title: it.title, bitrate: m.bitrate };
        }
      }
      if (Object.keys(found).length === Object.keys(SAMPLE_KINDS).length) break;
    }
  } catch (e) { /* whatever was found */ }
  res.json(found);
});
// 10 s of a title's video copied as it is (no re-encoding), as a raw H.264 or HEVC
// stream with a delimiter before each frame, for the page to feed its own decoder.
api.get('/probe/clip', async (req, res) => {
  if (!req.session.isOwner) return res.status(404).end();
  if (!library.isKey(req.query.id)) return res.status(400).end();
  let src;
  try {
    src = await stream.resolve(req.session, req.query.id, 720);
  } catch (e) {
    return res.status(404).end();
  }
  const kind = src.videoCodec === 'hevc' ? 'hevc' : src.videoCodec === 'h264' ? 'h264' : null;
  if (!kind) return res.status(415).end();
  const proc = require('child_process').spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-headers', `X-Plex-Token: ${req.session.serverToken}\r\n`, '-ss', '600', '-i', src.url, '-t', '10',
    '-map', '0:V:0', '-an', '-sn', '-c:v', 'copy', '-bsf:v', `${kind}_mp4toannexb,${kind}_metadata=aud=insert`,
    '-f', kind, '-',
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Codec': kind });
  proc.stdout.pipe(res);
  res.on('close', () => proc.kill('SIGKILL'));
});

// Reports from cars: the car check page (/probe/decode.html), the quiet note the canvas
// player saves after a car's first minute and when it steps down, and upstream's probe.
api.post('/probe-report', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  let body;
  try { body = JSON.parse(String(req.body || '')); } catch (e) { body = { raw: String(req.body || '').slice(0, 4000) }; }
  store.saveReport(String(body.kind || 'probe').replace(/[^a-z-]/g, ''), { user: req.session.username, at: new Date().toISOString(), ...body });
  res.json({ ok: true });
});
api.use(library.router);
api.use(hls.router);
api.use(stream.router);
app.use('/api', api);

// The page itself, with this site's absolute URL in the link-preview tags
// (iMessage and friends need absolute og:image URLs).
const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
app.get(['/', '/index.html'], (req, res) => {
  const origin = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(INDEX_HTML.replaceAll('__ORIGIN__', origin.replace(/[<>"&]/g, '')));
});

// The car check page is an admin tool: only the server owner gets it.
app.get('/probe/decode.html', (req, res, next) => {
  const found = auth.sessionFromReq(req);
  return found && found.s.isOwner ? next() : res.status(404).end();
});

app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, file) => {
    if (file.endsWith('.html')) res.set('Cache-Control', 'no-cache');
  },
}));

// ---------- WebSocket: /ws/video ----------

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false }); // MPEG1 doesn't compress
// A car that drops off the network without closing (a tunnel, a garage) would keep its
// ffmpeg, its read from Plex and its share of the budget until TCP gave up, ~15 min.
// Every 20 s each socket is pinged; one that didn't answer the last ping is closed.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.alive === false) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 20000);
heartbeat.unref();
wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
});

// Streams wait for the iGPU check (a second or so), so the first car isn't told MPEG-1.
const probed = stream.probe();
const server = app.listen(PORT, HOST, async () => {
  await probed;
  console.log(`FSP listening on http://${HOST}:${server.address().port} (Plex at ${plex.PLEX_URL})`);
  try {
    console.log(`Plex server machineIdentifier: ${await plex.serverIdentity()}`);
  } catch (e) {
    console.error(`Could not reach Plex at ${plex.PLEX_URL}: ${e.message}`);
  }
  if (store.state.owner) console.log(`Claimed by ${store.state.owner.username}`);
  else console.log('Unclaimed: the Plex server owner\'s first sign-in will claim FSP.');
  console.log(`Frunk Watch Party partner API: ${partner.enabled() ? 'on' : 'off (no PARTNER_SECRET)'}`);
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const found = url.pathname === '/ws/video' && auth.sameOrigin(req) && auth.sessionFromReq(req);
  if (!found) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    stream.handleVideo(ws, url.searchParams, found.sid, found.s).catch((e) => {
      console.error('[ws]', e);
      try { ws.close(1011); } catch (err) { /* closed */ }
    });
  });
});

function shutdown() {
  broadcast.endAll();
  hls.stopAll();
  stream.killAll();
  auth.flush();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
