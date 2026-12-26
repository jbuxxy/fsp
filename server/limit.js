// How many streams one person may have at once, FSP and Plex's own apps together
// (USER_STREAMS, 0 for no limit). Plex can't do this itself: it doesn't count a stream
// FSP reads from 127.0.0.1 (stream.js, forwardable). The server's owner has no limit.
//  - A start in FSP that would go over is refused (allow).
//  - A Plex app started when FSP streams already fill the limit is stopped (sweep).
// Plex's session list has everyone's players, FSP's included (they report progress as
// players of their own, fsp-<device>); FSP's own streams are added, for the ones Plex
// doesn't list (just started, or a screen following another).
const plex = require('./plextv');
const store = require('./store');

const USER_STREAMS = process.env.USER_STREAMS === undefined || process.env.USER_STREAMS === '' ? 2 : Math.max(0, parseInt(process.env.USER_STREAMS, 10) || 0);
const SWEEP_MS = parseInt(process.env.USER_STREAMS_SWEEP_MS, 10) || 15000;
const PENDING_MS = 10000; // a start let through counts this long at most, until it's running (started)

const sources = []; // functions listing FSP's running streams: [{ userId, key, name }]
const pending = new Map(); // `${userId} ${key}` -> { userId, key, name, until }

const playerOf = (session, sid, device) => ({
  userId: String(session.userId), key: device ? `fsp-${device.id}` : `sid:${sid}`, name: device ? device.name : 'FSP',
});

// Everyone's players on Plex now, asked as the owner (only they may).
async function plexPlayers() {
  const owner = Object.values(store.sessions).find((s) => s && s.isOwner && s.serverToken && s.exp > Date.now());
  if (!owner) throw new Error('the owner is not signed in to FSP');
  const r = await plex.pms('/status/sessions', owner.serverToken);
  const list = ((r.MediaContainer && r.MediaContainer.Metadata) || []).filter((m) => m.User && m.Player).map((m) => ({
    userId: String(m.User.id), key: String(m.Player.machineIdentifier), name: m.Player.title || m.Player.product || 'Plex',
    session: m.Session && m.Session.id, fsp: m.Player.product === plex.PRODUCT,
  }));
  return { list, token: owner.serverToken };
}

function ownPlayers() {
  const now = Date.now();
  for (const [k, p] of pending) if (p.until < now) pending.delete(k);
  return [...sources.flatMap((f) => f()), ...pending.values()].map((p) => ({ ...p, fsp: true }));
}

// userId's players, each once.
function playersOf(userId, list) {
  const m = new Map();
  for (const p of [...list, ...ownPlayers()]) if (p.userId === userId && !m.has(p.key)) m.set(p.key, p);
  return m;
}

// Throws { status: 429, limit: true } when this start would be one too many. One already
// counted (a seek, another quality) carries on. If Plex can't say, it's let through.
async function allow(session, sid, device) {
  if (!USER_STREAMS || session.isOwner) return;
  const me = playerOf(session, sid, device);
  let list = [];
  try {
    ({ list } = await plexPlayers());
  } catch (e) {
    console.error(`[limit] couldn't read Plex's sessions (${e.message}): counting FSP's own only`);
  }
  // (nothing awaited from here on, so starts at the same time can't both take the last place)
  const mine = playersOf(me.userId, list);
  if (!mine.has(me.key) && mine.size >= USER_STREAMS) {
    const names = [...mine.values()].map((p) => p.name).join(', ');
    console.log(`[limit] ${session.username} refused on ${me.name}: already on ${names}`);
    throw Object.assign(new Error(`You're already watching on ${mine.size} ${mine.size === 1 ? 'screen' : 'screens'} (${names}). Stop one to watch here.`), { status: 429, limit: true });
  }
  pending.set(`${me.userId} ${me.key}`, { ...me, until: Date.now() + PENDING_MS });
}

// The start is over: it's running (and counted among FSP's own) or it failed. Without this,
// one stopped straight away would keep its place until PENDING_MS is up.
function started(session, sid, device) {
  const me = playerOf(session, sid, device);
  pending.delete(`${me.userId} ${me.key}`);
}

// Over the limit with FSP streams among them: the newest Plex app is stopped. Only one that
// turned up after the others were seen, and is still there at the next look.
const seen = new Map(); // `${userId} ${key}` -> the look it was first in
let look = 0;
async function sweep() {
  if (!sources.some((f) => f().length)) { seen.clear(); look = 0; return; }
  const { list, token } = await plexPlayers();
  look++;
  const all = [...list, ...ownPlayers()];
  const here = new Set(all.map((p) => `${p.userId} ${p.key}`));
  for (const k of seen.keys()) if (!here.has(k)) seen.delete(k);
  for (const k of here) if (!seen.has(k)) seen.set(k, look);
  const exempt = new Set(['1', String(store.state.owner && store.state.owner.id)]); // Plex lists the owner as 1
  for (const userId of new Set(all.map((p) => p.userId))) {
    if (exempt.has(userId)) continue;
    const at = (p) => seen.get(`${userId} ${p.key}`);
    const players = [...playersOf(userId, list).values()].sort((a, b) => at(b) - at(a));
    if (players.length <= USER_STREAMS || !players.some((p) => p.fsp)) continue;
    const p = players[0];
    if (p.fsp || !p.session || at(p) === look || at(p) === at(players[1])) continue;
    const qs = new URLSearchParams({ sessionId: p.session, reason: `You're already watching on ${USER_STREAMS} ${USER_STREAMS === 1 ? 'screen' : 'screens'}. Stop one to watch here.` });
    await plex.pms(`/status/sessions/terminate?${qs}`, token, { json: false });
    console.log(`[limit] stopped ${p.name} (user ${userId}): already on ${players.slice(1).map((x) => x.name).join(', ')}`);
  }
}

let sweeping = false;
if (USER_STREAMS) {
  setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    sweep().catch((e) => console.error(`[limit] ${e.message}`)).finally(() => { sweeping = false; });
  }, SWEEP_MS).unref();
}

module.exports = { USER_STREAMS, allow, started, playerOf, count: (f) => sources.push(f) };
