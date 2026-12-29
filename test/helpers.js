// Test helpers: a stand-in Plex (server and plex.tv), and FSP started against it with
// the stand-in ffmpeg (test/bin) first on the PATH.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MACHINE = 'machine-1';
const SECRET = 's3cret';

// The library: Movies, a "4K Movies" copy of it, and a show with two seasons.
function media(height, codec = 'h264') {
  return [{
    height, width: Math.round((height * 16) / 9), videoCodec: codec,
    Part: [{
      id: height, key: `/library/parts/${height}/file.mkv`, indexes: 'sd',
      Stream: [
        { streamType: 1, codec, frameRate: '23.976' },
        { streamType: 2, index: 1, selected: true, languageCode: 'eng', displayTitle: 'English (EAC3 5.1)' },
        { streamType: 2, index: 3, displayTitle: 'Commentary' },
        { streamType: 3, id: 501, index: 2, codec: 'srt', languageCode: 'eng', displayTitle: 'English' },
        { streamType: 3, id: 504, index: 5, codec: 'srt', languageCode: 'eng', forced: true, displayTitle: 'English Forced' },
        { streamType: 3, id: 502, index: 4, codec: 'pgs', displayTitle: 'English (PGS)' },
        { streamType: 3, id: 503, codec: 'srt', key: '/library/streams/503', displayTitle: 'Spanish (SRT External)' },
      ],
    }],
  }];
}
const ITEMS = {
  10: { ratingKey: '10', type: 'movie', title: 'Arrival', guid: 'plex://movie/a', librarySectionID: 1, duration: 6000000, Media: media(1080),
    tagline: 'Why are they here?', theme: '/library/metadata/10/theme/99', Image: [{ type: 'clearLogo', url: '/library/metadata/10/clearLogo/99' }],
    UltraBlurColors: { bottomLeft: '102030', bottomRight: 'red;}' },
    Role: [{ tag: 'Amy Adams', role: 'Louise', thumb: 'https://metadata-static.plex.tv/a/people/a.jpg' }, { tag: 'Extra', thumb: 'https://elsewhere.example/x.jpg' }] },
  90: { ratingKey: '90', type: 'clip', title: 'Studio Logo', duration: 8000, Media: media(1080) },
  11: { ratingKey: '11', type: 'movie', title: 'Brave', guid: 'plex://movie/b', librarySectionID: 1, duration: 5000000, Media: media(720),
    Marker: [{ type: 'credits', startTimeOffset: 4700000, endTimeOffset: 4800000 }, { type: 'credits', startTimeOffset: 4900000, endTimeOffset: 5000000, final: true }] },
  20: { ratingKey: '20', type: 'movie', title: 'Arrival', guid: 'plex://movie/a', librarySectionID: 2, duration: 6000000, Media: media(2160, 'hevc') },
  30: { ratingKey: '30', type: 'show', title: 'Bluey', guid: 'plex://show/s', librarySectionID: 3 },
  31: { ratingKey: '31', type: 'season', title: 'Season 1', index: 1, parentRatingKey: '30' },
  32: { ratingKey: '32', type: 'season', title: 'Season 2', index: 2, parentRatingKey: '30' },
  41: { ratingKey: '41', type: 'episode', title: 'Magic Xylophone', index: 1, parentIndex: 1, parentRatingKey: '31', grandparentRatingKey: '30', Media: media(1080),
    Marker: [{ type: 'intro', startTimeOffset: 0, endTimeOffset: 30000 }, { type: 'credits', startTimeOffset: 400000, endTimeOffset: 420000 }, { type: 'commercial', startTimeOffset: 1, endTimeOffset: 2 }] },
  42: { ratingKey: '42', type: 'episode', title: 'Hospital', index: 2, parentIndex: 1, parentRatingKey: '31', grandparentRatingKey: '30', Media: media(1080) },
  43: { ratingKey: '43', type: 'episode', title: 'Dance Mode', index: 1, parentIndex: 2, parentRatingKey: '32', grandparentRatingKey: '30', Media: media(1080) },
};
const THEME = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypdash'), Buffer.alloc(88)]); // an MP4's first bytes
const CHILDREN = { 30: ['31', '32'], 31: ['41', '42'], 32: ['43'] };
const SECTIONS = { 1: ['10', '11'], 2: ['20'], 3: ['30'] };

// people: plex.tv token -> { id, username, owned, shared }; plex.next: the token the
// next PIN check returns. plex.hits counts requests by path; plex.delay slows the
// metadata lookups (to make starts overlap).
async function fakePlex() {
  const plex = {
    hits: {},
    delay: 0,
    next: null,
    people: {
      'owner-tv': { id: 1, username: 'owner', owned: true, shared: true },
      'friend-tv': { id: 2, username: 'friend', owned: false, shared: true },
      'stranger-tv': { id: 3, username: 'stranger', owned: false, shared: false },
      'kid-tv': { id: 4, uuid: 'u4', username: 'kid', owned: false, shared: true },
    },
    playing: [], // Plex's session list
    stopped: [], // sessions FSP had Plex stop
    queries: {}, // pathname -> the last query string asked with it
  };
  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    plex.hits[pathname] = (plex.hits[pathname] || 0) + 1;
    plex.queries[pathname] = searchParams.toString();
    const json = (body) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const list = (ids) => json({ MediaContainer: { size: ids.length, Metadata: ids.map((id) => ITEMS[id]) } });
    // plex.tv
    if (pathname === '/tv/api/v2/pins' && req.method === 'POST') return json(searchParams.get('strong') === 'true' ? { id: 8, code: 'long-code' } : { id: 7, code: 'WXYZ' });
    if (pathname === '/tv/api/v2/pins/7') return json({ id: 7, authToken: plex.scanned ? null : plex.next });
    if (pathname === '/tv/api/v2/pins/8') return json({ id: 8, authToken: plex.next }); // app.plex.tv: the button, or a scanned QR code
    const who = plex.people[req.headers['x-plex-token']];
    if (pathname === '/tv/api/v2/user') return who ? json({ id: who.id, uuid: `u${who.id}`, username: who.username }) : res.writeHead(401).end();
    // Plex Home: the owner's home has the owner and a kid with a PIN.
    if (pathname === '/tv/api/v2/home/users') {
      if (!who || who.id === 2) return res.writeHead(404).end(); // friend: no home
      return json({ users: [{ id: 1, uuid: 'u1', title: 'owner', admin: true }, { id: 4, uuid: 'u4', title: 'kid', protected: true }] });
    }
    if (pathname === '/tv/api/v2/home/users/u4/switch' && req.method === 'POST') {
      return searchParams.get('pin') === '1234' ? json({ id: 4, uuid: 'u4', authToken: 'kid-tv' }) : res.writeHead(403).end();
    }
    if (pathname === '/tv/api/v2/resources') {
      if (!who) return res.writeHead(401).end();
      return json(who.shared ? [{ clientIdentifier: MACHINE, provides: 'server', owned: who.owned, accessToken: `server-${who.username}` }] : []);
    }
    // the Plex server
    if (pathname === '/identity') return json({ MediaContainer: { machineIdentifier: MACHINE } });
    if (!String(req.headers['x-plex-token'] || '').startsWith('server-')) return res.writeHead(401).end();
    if (plex.delay && pathname.startsWith('/library/metadata/')) await new Promise((r) => setTimeout(r, plex.delay));
    if (pathname === '/library/sections') {
      return json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Movies' }, { key: '2', type: 'movie', title: '4K Movies' }, { key: '3', type: 'show', title: 'TV Shows' }] } });
    }
    if (pathname === '/status/sessions') return req.headers['x-plex-token'] === 'server-owner' ? json({ MediaContainer: { Metadata: plex.playing } }) : res.writeHead(403).end();
    if (pathname === '/status/sessions/terminate') { plex.stopped.push(searchParams.get('sessionId')); return res.writeHead(200).end(); }
    let m;
    if ((m = /^\/library\/sections\/(\d+)\/all$/.exec(pathname))) return list(SECTIONS[m[1]] || []);
    if ((m = /^\/library\/sections\/(\d+)\/genre$/.exec(pathname))) return json({ MediaContainer: { Directory: [{ key: '7', title: 'Comedy' }, { key: 'bad', title: 'x' }] } });
    if ((m = /^\/library\/sections\/(\d+)\/firstCharacter$/.exec(pathname))) return json({ MediaContainer: { Directory: [{ key: 'A', title: 'A', size: 1 }, { key: 'B', title: 'B', size: 1 }] } });
    if ((m = /^\/hubs\/sections\/(\d+)$/.exec(pathname))) {
      const ids = SECTIONS[m[1]] || [];
      return json({ MediaContainer: { Hub: [
        { hubIdentifier: 'movie.recentlyadded', title: 'Recently Added', key: `/library/sections/${m[1]}/recentlyAdded`, more: true, Metadata: ids.map((id) => ITEMS[id]) },
        { hubIdentifier: 'movie.recentlyreleased', title: 'Recently Released', key: `/library/sections/${m[1]}/refresh`, more: true, Metadata: ids.map((id) => ITEMS[id]) },
        { hubIdentifier: 'movie.empty', title: 'Nothing', Metadata: [] },
      ] } });
    }
    if ((m = /^\/library\/metadata\/(\d+)\/children$/.exec(pathname))) return list(CHILDREN[m[1]] || []);
    if ((m = /^\/library\/metadata\/(\d+)$/.exec(pathname))) return ITEMS[m[1]] ? list([m[1]]) : res.writeHead(404).end();
    // A play queue with the preroll in front (Plex's Extras setting), for a movie
    if (pathname === '/playQueues' && req.method === 'POST') {
      const id = /\/library\/metadata\/(\d+)$/.exec(searchParams.get('uri') || '');
      const movie = id && ITEMS[id[1]];
      if (!movie) return res.writeHead(400).end();
      if (searchParams.get('extrasPrefixCount') !== '0') return res.writeHead(400).end(); // no trailers asked for
      return json({ MediaContainer: { Metadata: movie.type === 'movie' ? [ITEMS[90], movie] : [movie] } });
    }
    if (pathname === '/library/metadata/10/theme/99') return res.writeHead(200, { 'content-type': 'audio/mpeg3' }).end(THEME); // (as Plex labels them all)
    if (pathname === '/hubs/metadata/10/related') {
      return json({ MediaContainer: { Hub: [
        { hubIdentifier: 'a', title: 'Its Collection', Metadata: [ITEMS[10], ITEMS[11]] },
        { hubIdentifier: 'b', title: 'The Same Again', Metadata: [ITEMS[11]] },
        { hubIdentifier: 'c', title: 'The 4K Copy', Metadata: [ITEMS[20]] },
      ] } });
    }
    if (pathname === '/library/all') return list(Object.keys(ITEMS).filter((id) => ITEMS[id].guid === searchParams.get('guid')));
    if (pathname === '/:/timeline' || pathname === '/:/scrobble') return res.writeHead(200).end();
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  plex.url = `http://127.0.0.1:${server.address().port}`;
  plex.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return plex;
}

// FSP against plex. claimed: start as already claimed by the owner. sessions: name ->
// plex.tv person, signed in already (their cookie in srv.cookie[name]).
async function startFsp(plex, { env = {}, claimed = true, sessions = ['owner', 'friend'] } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsp-test-'));
  const log = path.join(dataDir, 'ffmpeg.log');
  const cookie = {};
  if (claimed) {
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ clientId: 'fsp-test', owner: { id: 1, username: 'owner' }, machineId: MACHINE }));
    const s = {};
    for (const name of sessions) {
      const p = Object.values(plex.people).find((x) => x.username === name);
      const sid = `sid-${name}-0123456789abcdef`;
      s[sid] = { userId: p.id, username: name, isOwner: p.owned, authToken: `${name}-tv`, serverToken: `server-${name}`, created: Date.now(), checked: Date.now(), exp: Date.now() + 86400000 * 30 };
      cookie[name] = `pd_sid=${sid}`;
    }
    fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify(s));
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: {
      PATH: `${path.join(__dirname, 'bin')}:${process.env.PATH}`,
      PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir,
      PLEX_URL: plex.url, PLEX_TV_URL: `${plex.url}/tv`,
      PARTNER_SECRET: SECRET, HWACCEL: 'vaapi', MAX_STREAMS: '6',
      FAKE_FFMPEG_LOG: log,
      WARM_LIBRARIES: '0', // tests check Plex's last query; the start-up read would race them
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const kill = () => child.kill();
  process.once('exit', kill);
  let out = '';
  const port = await new Promise((resolve, reject) => {
    const on = (d) => {
      out += d;
      const m = /FSP listening on http:\/\/[\d.]+:(\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', (code) => reject(new Error(`FSP exited (${code}):\n${out}`)));
    setTimeout(() => reject(new Error(`FSP didn't start:\n${out}`)), 15000).unref();
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    base, port, dataDir, cookie,
    get log() { return out; },
    // ffmpeg runs so far, as argument lists (the startup probe included)
    ffmpeg: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    stop: () => new Promise((r) => {
      process.off('exit', kill);
      if (child.exitCode !== null) return r();
      child.once('exit', r);
      child.kill();
    }),
  };
}

// The partner API's headers: the secret and a party host's Plex key.
const partner = (token = 'server-owner', extra = {}) => ({ authorization: `Bearer ${SECRET}`, 'x-plex-token': token, ...extra });

// Reads a streaming response for a while (or n bytes), then lets it go.
async function readFor(res, { ms = 600, bytes = Infinity } = {}) {
  const reader = res.body.getReader();
  let got = 0;
  const until = Date.now() + ms;
  while (Date.now() < until && got < bytes) {
    const r = await Promise.race([reader.read(), new Promise((ok) => setTimeout(() => ok({ wait: true }), until - Date.now()))]);
    if (r.done) break;
    if (r.value) got += r.value.length;
  }
  await reader.cancel().catch(() => {});
  return got;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { fakePlex, startFsp, partner, readFor, sleep, ITEMS, MACHINE, SECRET };
