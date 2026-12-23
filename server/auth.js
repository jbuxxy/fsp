// Plex sign-in, first-login claim, and cookie sessions.
//
// Claim: the first person to sign in who *owns* the local Plex server claims FSP.
// Access: afterwards, anyone the server is shared with (per plex.tv resources) gets in.
// Each session keeps that user's own server token, so Plex's library sharing rules apply.
const crypto = require('crypto');
const express = require('express');
const store = require('./store');
const plex = require('./plextv');

const SESSION_COOKIE = 'pd_sid';
const PENDING_COOKIE = 'pd_pending';
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const RECHECK_MS = 24 * 3600 * 1000;

// ---------- cookies ----------

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i <= 0) return;
    // Other sites on the same domain can leave cookies FSP never wrote; one that isn't
    // valid %-encoding is skipped, not a failed request.
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {}
  });
  return out;
}

function setCookie(req, res, name, value, maxAgeMs) {
  res.cookie(name, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: maxAgeMs,
    path: '/',
  });
}

// ---------- sessions ----------

// Kept by store.js (in the database, sealed), under the SHA-256 of their cookie.
const sessions = store.sessions;
const saveSessions = store.saveSessions;
const keyOf = store.sessionKey;

function newId() {
  return crypto.randomBytes(32).toString('base64url');
}

function getSession(sid) {
  const k = sid && keyOf(sid);
  const s = k && Object.prototype.hasOwnProperty.call(sessions, k) ? sessions[k] : null;
  if (!s) return null;
  if (s.exp < Date.now()) {
    delete sessions[k];
    saveSessions();
    return null;
  }
  return s;
}

function sessionFromReq(req) {
  const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  const s = getSession(sid);
  return s ? { sid, s } : null;
}

// ---------- access decision ----------

class AccessError extends Error {}

// A Plex Media Server in plex.tv's resource list. plex.tv sometimes lists a server's
// 'provides' without 'server' (seen as just 'sync'), so the product name counts too.
function isPlexServer(r) {
  return r.product === 'Plex Media Server' || String(r.provides || '').split(',').includes('server');
}

// Given a plex.tv auth token, decide whether this user may use FSP.
// Returns { user, serverToken, isOwner } or throws AccessError with a user-facing message.
async function authorize(authToken) {
  const [user, machineId] = await Promise.all([plex.getUser(authToken), plex.serverIdentity()]);
  const resources = await plex.getResources(authToken);
  const server = (resources || []).find(
    (r) => r.clientIdentifier === machineId && isPlexServer(r)
  );

  const st = store.state;
  if (!st.owner) {
    if (!server || !server.owned) {
      throw new AccessError("FSP isn't set up yet. The Plex server owner needs to sign in first.");
    }
    // Re-check after the awaits so two simultaneous first logins can't both claim.
    if (!store.state.owner) {
      st.owner = { id: user.id, uuid: user.uuid, username: user.username || user.title };
      st.machineId = machineId;
      st.claimedAt = new Date().toISOString();
      store.saveState();
      console.log(`[auth] claimed by ${st.owner.username} (plex id ${user.id}) for server ${machineId}`);
    }
  }

  if (st.machineId !== machineId) {
    console.error(`[auth] claimed server ${st.machineId} but ${plex.PLEX_URL} is ${machineId}; refusing logins. Delete the database's 'state' setting (or fsp.db) to re-claim.`);
    throw new AccessError('FSP is pointed at a different Plex server than the one it was claimed for.');
  }
  if (!server || !server.accessToken) {
    // Name the account: a phone signed in to a different Plex account (or a Home
    // profile) approves the code as that one, and the person can't otherwise tell.
    const name = user.username || user.title || user.email || 'that account';
    console.log(`[auth] refused ${name} (plex id ${user.id}): no access to this server`);
    throw new AccessError(`Signed in to Plex as ${name}, which doesn't have access to this server. Use the Plex account it's shared with.`);
  }

  return { user, serverToken: server.accessToken, isOwner: user.id === st.owner.id };
}

async function startSession(req, res, authToken) {
  const { user, serverToken, isOwner } = await authorize(authToken);
  const sid = newId();
  sessions[keyOf(sid)] = {
    userId: user.id,
    username: user.username || user.title,
    thumb: user.thumb || null,
    isOwner,
    authToken,
    serverToken,
    created: Date.now(),
    checked: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
  };
  saveSessions();
  setCookie(req, res, SESSION_COOKIE, sid, SESSION_TTL_MS);
  console.log(`[auth] session for ${user.username || user.title}${isOwner ? ' (owner)' : ''}`);
}

// Periodically confirm the user still has access (e.g. a share was removed).
const rechecking = new Set();
function recheck(sid, s) {
  if (rechecking.has(sid) || Date.now() - s.checked < RECHECK_MS) return;
  rechecking.add(sid);
  authorize(s.authToken)
    .then(({ serverToken, isOwner }) => {
      Object.assign(s, { serverToken, isOwner, checked: Date.now() });
      saveSessions();
    })
    .catch((e) => {
      // Revoked access or a dead token ends the session; plex.tv being down does not.
      if (e instanceof AccessError || (e instanceof plex.PlexError && e.status === 401)) {
        console.log(`[auth] access revoked for ${s.username}: ${e.message}`);
        delete sessions[keyOf(sid)];
        saveSessions();
      }
    })
    .finally(() => rechecking.delete(sid));
}

// ---------- middleware ----------

function requireAuth(req, res, next) {
  const found = sessionFromReq(req);
  if (!found) return res.status(401).json({ error: 'Not signed in' });
  const { sid, s } = found;
  if (s.exp - Date.now() < SESSION_TTL_MS - 24 * 3600 * 1000) {
    s.exp = Date.now() + SESSION_TTL_MS; // slide, at most once a day
    setCookie(req, res, SESSION_COOKIE, sid, SESSION_TTL_MS);
    saveSessions();
  }
  recheck(sid, s);
  req.sid = sid;
  req.session = s;
  next();
}

// Reject cross-site requests that carry our cookie (POSTs, and the player's video stream).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(origin).host === host;
  } catch (e) {
    return false;
  }
}

// ---------- routes ----------

const pending = new Map(); // pendingId → { pinId, code, exp }

function prunePending() {
  const now = Date.now();
  for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
}

async function beginPin(req, res, strong) {
  prunePending();
  const pin = await plex.createPin(strong);
  const pid = newId();
  pending.set(pid, { pinId: pin.id, code: pin.code, exp: Date.now() + PENDING_TTL_MS });
  setCookie(req, res, PENDING_COOKIE, pid, PENDING_TTL_MS);
  return { ...pin, pid };
}

// The sign-in in progress: by this browser's cookie, or (coming back from Plex) by the
// id in the return address. On a phone, Plex's login can hand over to the Plex app or
// another browser and come back there, without the cookie; that said "Sign-in expired"
// and worked on a second try. The id is random, works once, and only for 10 minutes.
function takePending(req) {
  // The id asked for wins over the cookie: the car checks the very code it shows, even
  // if another sign-in started in this browser since.
  const pid = (typeof req.query.p === 'string' && req.query.p) || parseCookies(req.headers.cookie)[PENDING_COOKIE];
  const p = pid && pending.get(pid);
  if (!p || p.exp < Date.now()) return null;
  return { pid, ...p };
}

function baseUrl(req) {
  return (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}

function userMessage(e) {
  if (e instanceof AccessError) return e.message;
  console.error('[auth]', e);
  return 'Sign-in failed. Try again.';
}

const router = express.Router();

router.use((req, res, next) => {
  if (req.method !== 'GET' && !sameOrigin(req)) return res.status(403).json({ error: 'Bad origin' });
  next();
});

// Full redirect flow via app.plex.tv
router.get('/login', async (req, res) => {
  try {
    const pin = await beginPin(req, res, true);
    res.redirect(plex.authUrl(pin.code, baseUrl(req) + '/auth/callback?p=' + encodeURIComponent(pin.pid)));
  } catch (e) {
    res.redirect('/?error=' + encodeURIComponent(userMessage(e)));
  }
});

router.get('/callback', async (req, res) => {
  const p = takePending(req);
  if (!p) return res.redirect('/?error=' + encodeURIComponent('Sign-in expired. Try again.'));
  try {
    let token = null;
    for (let i = 0; i < 5 && !token; i++) {
      token = (await plex.checkPin(p.pinId)).authToken;
      if (!token) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!token) throw new AccessError('Plex did not confirm the sign-in. Try again.');
    pending.delete(p.pid);
    await startSession(req, res, token);
    res.redirect('/');
  } catch (e) {
    res.redirect('/?error=' + encodeURIComponent(userMessage(e)));
  }
});

// Code flow: the car shows a QR code to scan, and a 4-char code to enter at plex.tv/link.
// Plex's sign-in page needs a long code of its own, so there are two, and either one works.
router.post('/link', async (req, res) => {
  try {
    const [pin, scan] = await Promise.all([beginPin(req, res, false), plex.createPin(true).catch(() => null)]);
    if (scan) pending.get(pin.pid).scanId = scan.id;
    res.json({ code: pin.code, id: pin.pid, qr: scan && plex.authUrl(scan.code) });
  } catch (e) {
    res.status(502).json({ error: userMessage(e) });
  }
});

router.get('/link/status', async (req, res) => {
  const p = takePending(req);
  if (!p) return res.json({ expired: true });
  try {
    const pins = await Promise.all([p.pinId, p.scanId].filter(Boolean).map((id) => plex.checkPin(id)));
    const pin = pins.find((x) => x.authToken);
    if (!pin) return res.json({ pending: true });
    pending.delete(p.pid);
    await startSession(req, res, pin.authToken);
    res.json({ ok: true });
  } catch (e) {
    if (!(e instanceof AccessError)) return res.json({ pending: true }); // transient; keep polling
    pending.delete(p.pid);
    res.json({ error: userMessage(e) });
  }
});

// Plex Home profiles ("Who's watching?"): the ones on this account's home. Switching
// signs this session in as that profile, so Plex shows what it's allowed to see.
router.get('/profiles', async (req, res) => {
  const found = sessionFromReq(req);
  if (!found) return res.status(401).json({ error: 'Not signed in' });
  try {
    const r = await plex.homeUsers(found.s.authToken);
    const users = Array.isArray(r) ? r : r.users || [];
    res.json(users.map((u) => ({
      uuid: u.uuid, title: u.title || u.username, thumb: u.thumb || null,
      pin: !!u.protected, admin: !!u.admin, current: u.id === found.s.userId,
    })));
  } catch (e) {
    // Not on a Plex Home (or plex.tv away): just no profiles to switch to.
    res.json([]);
  }
});

router.post('/profile', express.json({ limit: '1kb' }), async (req, res) => {
  const found = sessionFromReq(req);
  if (!found) return res.status(401).json({ error: 'Not signed in' });
  const { uuid, pin } = req.body || {};
  if (!/^[\w-]{1,64}$/.test(String(uuid || '')) || (pin != null && !/^\d{4}$/.test(String(pin)))) return res.status(400).json({ error: 'Bad request' });
  try {
    const u = await plex.switchHomeUser(found.s.authToken, uuid, pin);
    const token = u.authToken || u.authenticationToken;
    if (!token) throw new AccessError("Plex didn't switch profiles. Try again.");
    const { user, serverToken, isOwner } = await authorize(token);
    Object.assign(found.s, {
      userId: user.id, username: user.username || user.title, thumb: user.thumb || null,
      isOwner, authToken: token, serverToken, checked: Date.now(),
    });
    saveSessions();
    console.log(`[auth] session switched to profile ${found.s.username}`);
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof plex.PlexError && (e.status === 401 || e.status === 403)) return res.status(403).json({ error: 'Wrong PIN' });
    res.status(e instanceof AccessError ? 403 : 502).json({ error: userMessage(e) });
  }
});

router.post('/logout', (req, res) => {
  const found = sessionFromReq(req);
  if (found) {
    delete sessions[keyOf(found.sid)];
    saveSessions();
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

const flush = () => store.flush();

module.exports = { router, requireAuth, sessionFromReq, sameOrigin, flush, authorize, isPlexServer };
