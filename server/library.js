// Read-only Plex library API for the UI. Every call uses the signed-in user's own
// server token, so they see exactly what Plex shares with them — nothing more.
const express = require('express');
const { Readable } = require('stream');
const plex = require('./plextv');

const PLAYABLE = new Set(['movie', 'episode', 'clip']); // clip = "Other Videos" libraries (Family Videos)
const BROWSABLE = new Set(['movie', 'show']);
const LISTABLE = new Set(['movie', 'show', 'season', 'episode', 'clip']);
// Rows we already draw ourselves (hero + Continue watching)
const SKIP_HUBS = /^home\.(continue|ondeck)/;
// "See all" may only page through library listings, hubs, collections and playlists. (Not any
// section path: some, like /refresh, act on a GET.)
const HUB_KEY = /^\/(library\/sections\/\d+\/(all|recentlyAdded|newest|onDeck|unwatched|recentlyViewed)\b|library\/collections\/\d+\/children|playlists\/\d+\/items|hubs\/)[^\s#]*$/;

const isKey = (v) => /^\d{1,12}$/.test(String(v));

// Only the fields the UI needs; never Plex keys/paths with tokens.
function slim(m) {
  return {
    id: m.ratingKey,
    type: m.type,
    title: m.title,
    year: m.year,
    thumb: m.type === 'episode' ? m.thumb || m.grandparentThumb : m.thumb,
    poster: m.type === 'episode' ? m.grandparentThumb || m.thumb : m.type === 'season' ? m.thumb || m.parentThumb : m.type === 'clip' ? null : m.thumb,
    art: m.art || m.grandparentArt || m.parentArt,
    index: m.index,
    parentIndex: m.parentIndex,
    parentTitle: m.parentTitle,
    grandparentTitle: m.grandparentTitle,
    grandparentId: m.grandparentRatingKey,
    duration: m.duration,
    viewOffset: m.viewOffset || 0,
    viewCount: m.viewCount || 0,
    addedAt: m.addedAt,
    leafCount: m.leafCount,
    viewedLeafCount: m.viewedLeafCount,
  };
}

function detail(m) {
  return {
    ...slim(m),
    summary: m.summary,
    contentRating: m.contentRating,
    genres: (m.Genre || []).slice(0, 3).map((g) => g.tag),
    rating: m.audienceRating || m.rating,
    resolution: m.Media && m.Media[0] && m.Media[0].videoResolution,
  };
}

const items = (mc) => (mc && mc.MediaContainer && mc.MediaContainer.Metadata) || [];

async function getItem(token, id) {
  const m = items(await plex.pms(`/library/metadata/${id}?includeMarkers=1`, token))[0]; // markers: intro, credits
  if (!m) throw new plex.PlexError(404, 'Not found');
  return m;
}

// The preroll before a movie, as Plex's own players play it: one of the server's preroll
// videos (Settings > Extras, one at random each time), no trailers. { id, title, duration },
// or null: not a movie, none set, or not one this viewer may open (then the movie just starts).
async function preroll(token, m) {
  if (m.type !== 'movie') return null;
  try {
    const uri = `server://${await plex.serverIdentity()}/com.plexapp.plugins.library/library/metadata/${m.ratingKey}`;
    const q = await plex.pms(`/playQueues?${new URLSearchParams({ type: 'video', uri, extrasPrefixCount: '0' })}`, token, { method: 'POST' });
    const c = items(q).find((x) => x.type === 'clip' && !x.extraType && x.ratingKey !== m.ratingKey);
    if (!c || !isKey(c.ratingKey)) return null;
    await getItem(token, c.ratingKey); // what the player opens next: checked now
    return { id: c.ratingKey, title: c.title, duration: c.duration };
  } catch (e) {
    return null;
  }
}

// Next episode after `ep` in its show, or null.
// The episode after this one: from its season, or the first of the next season. (The
// show's allLeaves is every episode's full metadata: hundreds for a long show.)
async function nextEpisode(token, ep) {
  if (ep.type !== 'episode' || !ep.parentRatingKey) return null;
  const season = items(await plex.pms(`/library/metadata/${ep.parentRatingKey}/children`, token));
  const i = season.findIndex((e) => e.ratingKey === ep.ratingKey);
  if (i < 0) return null;
  if (season[i + 1]) return slim(season[i + 1]);
  if (!ep.grandparentRatingKey) return null;
  const seasons = items(await plex.pms(`/library/metadata/${ep.grandparentRatingKey}/children`, token));
  const s = seasons.findIndex((x) => x.ratingKey === ep.parentRatingKey);
  if (s < 0 || !seasons[s + 1]) return null;
  const [first] = items(await plex.pms(`/library/metadata/${seasons[s + 1].ratingKey}/children`, token));
  return first ? slim(first) : null;
}

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    const status = e.status === 401 || e.status === 403 ? 403 : e.status === 404 ? 404 : 502;
    if (status === 502) console.error('[library]', e.message);
    res.status(status).json({ error: status === 404 ? 'Not found' : 'Plex request failed' });
  });

const router = express.Router();

// Video libraries this token can see (cached briefly; used on every home load).
const sectionCache = new Map();
async function videoSections(token) {
  const hit = sectionCache.get(token);
  if (hit && Date.now() - hit.at < 5 * 60000) return hit.list;
  const mc = await plex.pms('/library/sections', token);
  const dirs = (mc.MediaContainer && mc.MediaContainer.Directory) || [];
  const list = dirs.filter((d) => BROWSABLE.has(d.type)).map((d) => ({ id: String(d.key), type: d.type, title: d.title }));
  sectionCache.set(token, { at: Date.now(), list });
  return list;
}

// What each library holds, by Plex GUID (the same movie or show in two libraries shares
// one), with the tallest version of each title. Library contents are the same for
// everyone who can see them, so this is cached per library, for an hour.
// A library's listing is big (every title with its versions), so it's fetched once at a
// time however many requests want it, and an hour-old copy is used while a new one loads.
const contentCache = new Map(); // section id -> { at, size, heights: Map(guid -> height) }
const contentLoads = new Map(); // section id -> the load in flight
function sectionContent(token, id) {
  const hit = contentCache.get(id);
  if (hit && Date.now() - hit.at < 3600000) return Promise.resolve(hit);
  if (!contentLoads.has(id)) {
    contentLoads.set(id, loadContent(token, id).finally(() => contentLoads.delete(id)));
  }
  if (hit) {
    contentLoads.get(id).catch(() => {});
    return Promise.resolve(hit);
  }
  return contentLoads.get(id);
}
async function loadContent(token, id) {
  const fields = 'excludeElements=Genre,Role,Director,Writer,Country,Collection,Label,Producer,Similar,Image,Guid';
  const mc = await plex.pms(`/library/sections/${id}/all?${fields}`, token);
  const heights = new Map();
  for (const m of items(mc)) {
    if (!m.guid) continue;
    const h = Math.max(0, ...(m.Media || []).map((x) => x.height || 0));
    heights.set(m.guid, Math.max(heights.get(m.guid) || 0, h));
  }
  const c = mc.MediaContainer || {};
  const out = { at: Date.now(), size: c.totalSize != null ? c.totalSize : c.size || heights.size, heights };
  contentCache.set(id, out);
  return out;
}

// Fill the library caches straight after a start (with the owner's token, which sees
// every library), so the first person to open Home or the drawer after a restart doesn't
// wait the ~5 s it takes to read every library.
async function warmLibraries(token) {
  const all = await videoSections(token);
  await Promise.all(all.map((s) => sectionContent(token, s.id).catch(() => null)));
  return all.length;
}

// The libraries worth showing this person: not empty, and not a higher-resolution copy
// of another library they can see (every title there also exists elsewhere, smaller,
// like a "4K Movies" next to "Movies"). Checked again hourly, so a 4K-only title
// brings its library back.
async function visibleSections(token) {
  const all = await videoSections(token);
  const content = await Promise.all(all.map((s) => sectionContent(token, s.id).catch(() => null)));
  const isCopy = (i) => {
    const mine = content[i];
    if (!mine || !mine.heights.size) return false;
    for (const [guid, h] of mine.heights) {
      const smaller = content.some((c, j) => j !== i && c && c.heights.has(guid) && c.heights.get(guid) < h);
      if (!smaller) return false;
    }
    return true;
  };
  return all.map((s, i) => ({ ...s, size: content[i] ? content[i].size : null }))
    .filter((s, i) => (!content[i] || content[i].size > 0) && !isCopy(i));
}

// For the canvas player: the same title from another library, when this one is above
// 1080p and a smaller copy exists (decoding 1080p instead of 4K: ~40% less CPU and
// ~2.3x less iGPU time). Returns the twin's metadata, or the item itself.
async function lighterTwin(token, item, maxHeight = 1080) {
  const tallest = Math.max(0, ...(item.Media || []).map((x) => x.height || 0));
  if (tallest <= maxHeight || !item.guid) return item;
  let found = [];
  try {
    found = items(await plex.pms(`/library/all?${new URLSearchParams({ guid: item.guid })}`, token));
  } catch (e) {
    return item;
  }
  const twins = await Promise.all(found.filter((t) => t.ratingKey !== item.ratingKey).map((t) => getItem(token, t.ratingKey).catch(() => null)));
  let best = item;
  let bestH = tallest;
  for (const full of twins) {
    const h = full && Math.max(0, ...(full.Media || []).map((x) => x.height || 0));
    if (full && h && h < bestH) { best = full; bestH = h; }
  }
  return best;
}

// The drawer's two requests: how long each took, for whom, and how many it found.
router.use(['/sections', '/playlists'], (req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t0;
    console.log(`[drawer] ${req.session.username || '?'} ${req.path} ${res.statusCode} in ${ms}ms${res.locals.count != null ? ` (${res.locals.count})` : ''}`);
  });
  next();
});

router.get('/sections', wrap(async (req, res) => {
  const list = await visibleSections(req.session.serverToken);
  res.locals.count = list.length;
  res.json(list);
}));

// The user's own video playlists (Plex keeps playlists per account), for the drawer.
// Each opens as a "See all" page of its items, in the playlist's order.
router.get('/playlists', wrap(async (req, res) => {
  const mc = await plex.pms('/playlists?playlistType=video', req.session.serverToken);
  const list = items(mc).filter((p) => isKey(p.ratingKey) && p.leafCount)
    .map((p) => ({
      id: p.ratingKey, title: p.title, count: p.leafCount, duration: p.duration,
      art: /^\/playlists\/\d+\/composite\/\d+$/.test(p.composite || '') ? p.composite : null, // Plex's 2×2 poster collage
    }));
  res.locals.count = list.length;
  res.json(list);
}));

// Home rows: Plex's own promoted hubs (Recently Added, Recently Released, seasonal and
// curated rows, collections promoted to Home…). Which libraries and rows appear is
// whatever is set in Plex under Manage Recommendations → Home.
router.get('/home', wrap(async (req, res) => {
  const token = req.session.serverToken;
  const ids = (await visibleSections(token)).map((s) => s.id);
  if (!ids.length) return res.json({ hubs: [] });
  const qs = new URLSearchParams({ contentDirectoryID: ids.join(','), count: 20 });
  res.json({ hubs: hubRows(await plex.pms(`/hubs/promoted?${qs}`, token)) });
}));

// A library's own rows (Recently Added, Recently Released, Top Unwatched, its
// collections…), as Plex sets them for that library under Manage Recommendations.
router.get('/section/:id/hubs', wrap(async (req, res) => {
  if (!isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const token = req.session.serverToken;
  if (!(await visibleSections(token)).some((s) => s.id === req.params.id)) return res.status(404).json({ error: 'Not found' });
  res.json({ hubs: hubRows(await plex.pms(`/hubs/sections/${req.params.id}?${new URLSearchParams({ count: 20 })}`, token)) });
}));

function hubRows(mc) {
  return ((mc.MediaContainer && mc.MediaContainer.Hub) || [])
    .filter((h) => !SKIP_HUBS.test(h.hubIdentifier || '') && (h.Metadata || []).length)
    .map((h) => ({
      id: h.hubIdentifier,
      title: h.title,
      key: h.more && HUB_KEY.test(h.key || '') ? h.key : null,
      items: h.Metadata.filter((m) => LISTABLE.has(m.type)).map(slim),
    }))
    .filter((h) => h.items.length);
}

// "See all" for a hub row, paged.
router.get('/hub', wrap(async (req, res) => {
  const key = String(req.query.key || '');
  if (!HUB_KEY.test(key)) return res.status(400).json({ error: 'Bad key' });
  const start = Math.max(0, parseInt(req.query.start, 10) || 0);
  const size = Math.min(120, Math.max(1, parseInt(req.query.size, 10) || 60));
  const qs = new URLSearchParams({ 'X-Plex-Container-Start': start, 'X-Plex-Container-Size': size });
  const mc = await plex.pms(`${key}${key.includes('?') ? '&' : '?'}${qs}`, req.session.serverToken);
  const c = mc.MediaContainer || {};
  const list = items(mc).filter((m) => LISTABLE.has(m.type)).map(slim);
  const total = c.totalSize != null ? c.totalSize : null;
  res.json({ start, items: list, more: total != null ? start + items(mc).length < total : items(mc).length >= size });
}));

// A library's listing, paged: sort (one of SORTS), and optionally only unwatched titles or
// one genre (by Plex's id for it, from /section/:id/genres).
const SORTS = { title: 'titleSort', added: 'addedAt:desc', released: 'originallyAvailableAt:desc', year: 'year:desc', rating: 'audienceRating:desc' };
function listFilters(q) {
  const f = {};
  if (q.unwatched === '1') f.unwatched = 1;
  if (isKey(q.genre)) f.genre = q.genre;
  return f;
}
router.get('/section/:id', wrap(async (req, res) => {
  if (!isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const start = Math.max(0, parseInt(req.query.start, 10) || 0);
  const size = Math.min(120, Math.max(1, parseInt(req.query.size, 10) || 60));
  const qs = new URLSearchParams({
    sort: SORTS[req.query.sort] || SORTS.title,
    ...listFilters(req.query),
    'X-Plex-Container-Start': start,
    'X-Plex-Container-Size': size,
  });
  const mc = await plex.pms(`/library/sections/${req.params.id}/all?${qs}`, req.session.serverToken);
  const c = mc.MediaContainer || {};
  res.json({ total: c.totalSize != null ? c.totalSize : c.size || 0, start, items: items(mc).map(slim) });
}));

// The genres in a library, for its filter.
router.get('/section/:id/genres', wrap(async (req, res) => {
  if (!isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const mc = await plex.pms(`/library/sections/${req.params.id}/genre`, req.session.serverToken);
  const dirs = (mc.MediaContainer && mc.MediaContainer.Directory) || [];
  res.json(dirs.filter((d) => isKey(d.key)).map((d) => ({ id: String(d.key), title: d.title })));
}));

// How many titles start with each letter (A–Z order, with the same filters), so the
// A–Z bar can jump straight to a letter's place in the listing.
router.get('/section/:id/letters', wrap(async (req, res) => {
  if (!isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const qs = new URLSearchParams(listFilters(req.query));
  const mc = await plex.pms(`/library/sections/${req.params.id}/firstCharacter?${qs}`, req.session.serverToken);
  const dirs = (mc.MediaContainer && mc.MediaContainer.Directory) || [];
  res.json(dirs.map((d) => ({ letter: String(d.title || d.key || '').slice(0, 1), size: d.size || 0 })));
}));

router.get('/item/:id', wrap(async (req, res) => {
  if (!isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const token = req.session.serverToken;
  const m = await getItem(token, req.params.id);
  const out = detail(m);
  if (m.type === 'show' || m.type === 'season') {
    out.children = items(await plex.pms(`/library/metadata/${m.ratingKey}/children`, token)).map(slim);
  }
  out.playable = PLAYABLE.has(m.type);
  res.json(out);
}));

router.get('/next/:id', wrap(async (req, res) => {
  if (!isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const token = req.session.serverToken;
  res.json({ next: await nextEpisode(token, await getItem(token, req.params.id)) });
}));

router.get('/continue', wrap(async (req, res) => {
  const token = req.session.serverToken;
  let list;
  try {
    list = items(await plex.pms('/hubs/continueWatching/items', token));
  } catch (e) {
    list = items(await plex.pms('/library/onDeck', token)); // older servers
  }
  res.json(list.filter((m) => PLAYABLE.has(m.type)).slice(0, 30).map(slim));
}));

router.get('/search', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) return res.json([]);
  const token = req.session.serverToken;
  const [mc, visible] = await Promise.all([
    plex.pms(`/hubs/search?${new URLSearchParams({ query: q, limit: 20 })}`, token),
    visibleSections(token),
  ]);
  const shown = new Set(visible.map((s) => s.id));
  const hubs = (mc.MediaContainer && mc.MediaContainer.Hub) || [];
  const out = [];
  hubs.forEach((h) => (h.Metadata || []).forEach((m) => {
    if (m.librarySectionID != null && !shown.has(String(m.librarySectionID))) return; // e.g. the 4K copy
    if (BROWSABLE.has(m.type) || m.type === 'episode') out.push(slim(m));
  }));
  res.json(out);
}));

// Poster/still images, resized by Plex. Only library image paths (and playlists' collages) are allowed.
router.get('/thumb', wrap(async (req, res) => {
  const p = String(req.query.path || '');
  if (!/^\/library\/[\w/.-]+$/.test(p) && !/^\/playlists\/\d+\/composite\/\d+$/.test(p)) return res.status(400).end();
  const w = Math.min(800, Math.max(40, parseInt(req.query.w, 10) || 240));
  const h = Math.min(1200, Math.max(40, parseInt(req.query.h, 10) || 360));
  const qs = new URLSearchParams({ width: w, height: h, minSize: 1, upscale: 1, url: p });
  const r = await plex.pms(`/photo/:/transcode?${qs}`, req.session.serverToken, { json: false });
  res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
  res.set('Cache-Control', 'private, max-age=86400');
  Readable.fromWeb(r.body).pipe(res);
}));

module.exports = { router, warmLibraries, getItem, nextEpisode, preroll, lighterTwin, slim, isKey, visibleSections, PLAYABLE };
