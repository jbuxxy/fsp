// A person's screens (each open page: the car's front and back seats, a phone, a computer),
// so one can follow what another is playing and stay in step with it. Only ever the same
// person's; kept in memory.
//
// The same file is used by BuxTV and FSP, copied by hand like sql.js: change it in one,
// copy it to the other. What a screen plays (`playing`) is the app's own; this file only
// reads ch, name, paused, muted, and carries pts/pos (where it is) on to "now".
//
//  - Each screen says what it's playing every few seconds while it plays (and that it stopped).
//    The player also says where it is (pts: the car's place in a live stream, the encoder's
//    own time; pos: seconds into a title), which the server carries on by its own clock.
//  - Following: one screen of a group is its primary, the rest follow it. Whatever the
//    primary reports goes to its followers at once ("sync"), and only the primary decides
//    what plays: a follower's page locks its own controls. Any screen in the group can make
//    itself the primary (the old one then follows; "role" tells it). When the primary is
//    gone (its event stream closed for 15 s, or not heard from in 45 s), the follower
//    that's been there longest takes over.
//  - Each screen listens on an event stream: "screens" (someone started, stopped or changed
//    what they're playing: look again), "sync" (the primary's state, to a follower), "role"
//    (this screen is now primary, a follower, or in no group) and "remote" (a remote, the
//    person's phone, asks this screen to tune, pause, mute...).
//  - A remote plays nothing itself: it lists every screen that's listening (playing or not)
//    and sends one of them commands.
const STALE_MS = 45_000;
// A screen in a group is kept that long: a phone's browser stops a page it puts away (its
// reports and its event stream), and coming back to it a few minutes later it should still
// be in the group, not on its own with no way back in from the player.
const GROUP_STALE_MS = 15 * 60_000;
const GONE_MS = 15_000; // a primary's event stream closed this long: the group moves on

function createScreens({ goneMs = GONE_MS, staleMs = STALE_MS, groupStaleMs = GROUP_STALE_MS } = {}) {
  const byUser = new Map(); // userId -> Map(screen -> state)
  const groupsOf = new Map(); // userId -> Map(groupId -> { primary, followers: Map(screen -> since) })
  let groupSeq = 0;

  const mapOf = (userId) => {
    let m = byUser.get(userId);
    if (!m) byUser.set(userId, (m = new Map()));
    return m;
  };
  const groups = (userId) => {
    let g = groupsOf.get(userId);
    if (!g) groupsOf.set(userId, (g = new Map()));
    return g;
  };
  const groupOf = (userId, screen) => {
    const gid = byUser.get(userId)?.get(screen)?.group;
    return gid ? groupsOf.get(userId)?.get(gid) || null : null;
  };
  // (sid: the screen's sign-in session, kept here only, never listed: a remote's unlock of
  // the adult lock opens it for the screen it drives too)
  const stateOf = (userId, screen, device, sid) => {
    const m = mapOf(userId);
    let s = m.get(screen);
    if (!s) {
      if (m.size >= 20) return null; // a handful of screens is plenty
      m.set(screen, (s = { playing: null, device, car: false, sid: null, seen: Date.now(), group: null, streams: new Set(), goneTimer: null }));
    }
    if (device) s.device = device;
    if (sid) s.sid = sid;
    return s;
  };

  function send(s, event, data) {
    if (!s) return;
    for (const res of s.streams) try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* gone */ }
  }
  // Everyone else of this person's: look again.
  function poke(userId, except) {
    for (const [k, s] of byUser.get(userId) || []) if (k !== except) send(s, "screens", {});
  }

  // What a screen plays, as another sees it now: pts/pos carried on by the server's clock
  // (a paused one stays put, and one waiting for data), behind growing while paused.
  function view(p, now = Date.now()) {
    if (!p) return null;
    const ran = p.paused || p.waiting ? 0 : (now - p.at) / 1000;
    const { shownAt, at, ...rest } = p;
    return {
      ...rest,
      behind: p.paused ? Math.max(0, Math.round((now - shownAt) / 1000)) : Math.round(p.behind || 0),
      pts: p.pts == null ? null : +(p.pts + ran).toFixed(3),
      pos: p.pos == null ? null : +(p.pos + ran).toFixed(3),
    };
  }

  // A group's role for a screen: "primary", "follower" or null.
  function roleOf(userId, screen) {
    const g = groupOf(userId, screen);
    return !g ? null : g.primary === screen ? "primary" : "follower";
  }
  function tellRole(userId, screen, by) {
    const s = byUser.get(userId)?.get(screen);
    const g = groupOf(userId, screen);
    send(s, "role", { role: roleOf(userId, screen), primary: g ? g.primary : null, by: by || null });
  }
  // The primary's state to every follower (or to one).
  function syncFollowers(userId, g, only) {
    const m = byUser.get(userId);
    const p = m?.get(g.primary);
    const data = { primary: g.primary, device: p?.device || "Another screen", playing: view(p?.playing), now: Date.now() };
    for (const k of g.followers.keys()) if (!only || k === only) send(m?.get(k), "sync", data);
  }
  function dissolve(userId, gid) {
    const g = groupsOf.get(userId)?.get(gid);
    if (!g) return;
    groupsOf.get(userId).delete(gid);
    const m = byUser.get(userId);
    for (const k of [g.primary, ...g.followers.keys()]) {
      const s = m?.get(k);
      if (s && s.group === gid) { s.group = null; tellRole(userId, k); }
    }
  }
  // The follower that's been there longest (and is listening, if any is) leads instead.
  function promote(userId, gid, why) {
    const g = groupsOf.get(userId)?.get(gid);
    if (!g) return null;
    const m = byUser.get(userId);
    const next = [...g.followers.entries()].sort((a, b) =>
      (m?.get(b[0])?.streams.size ? 1 : 0) - (m?.get(a[0])?.streams.size ? 1 : 0) || a[1] - b[1])[0];
    if (!next) { dissolve(userId, gid); return null; }
    const old = g.primary;
    g.followers.delete(next[0]);
    g.primary = next[0];
    if (old && m?.get(old)) g.followers.set(old, Date.now()); // back later: it follows
    if (!g.followers.size) { dissolve(userId, gid); return null; }
    tellRole(userId, next[0], why);
    tellRole(userId, old);
    poke(userId);
    return next[0];
  }
  // This screen leaves its group. A primary leaving hands over to a follower; a group of one
  // is no group.
  function leave(userId, screen) {
    const s = byUser.get(userId)?.get(screen);
    const g = groupOf(userId, screen);
    if (!s || !g) return false;
    const gid = s.group;
    if (g.primary === screen) {
      g.primary = null;
      s.group = null;
      promote(userId, gid, "left");
    } else {
      g.followers.delete(screen);
      s.group = null;
      if (!g.followers.size) dissolve(userId, gid);
    }
    tellRole(userId, screen);
    poke(userId);
    return true;
  }
  function prune(userId, now = Date.now()) {
    const m = byUser.get(userId);
    if (!m) return;
    for (const [k, s] of [...m]) {
      if (s.streams.size) continue; // listening: still here
      if (now - s.seen > (s.group ? groupStaleMs : staleMs)) {
        if (s.group) {
          const g = groupOf(userId, k);
          if (g && g.primary === k) { g.primary = null; promote(userId, s.group, "gone"); } else leave(userId, k);
        }
        s.group = null;
        clearTimeout(s.goneTimer);
        m.delete(k);
      }
    }
    if (!m.size) { byUser.delete(userId); groupsOf.delete(userId); }
  }

  // playing: { ch, name, behind (seconds behind live), pts (the car player's place in the
  // stream; null on other players), pos (seconds into a title), video (on a phone's own
  // video player, which the car's can't join), paused, muted, and whatever else the app
  // keeps there }, or null when it stopped. car: the page is the Tesla's.
  // build: the page's own (an older one may not know a remote's commands)
  // adult: its adult lock is open (a remote that's unlocked opens it again after a reload)
  // closed: null because the person closed the player (followers stop too), not because the
  // page was put away (they carry on)
  function report(userId, screen, playing, device, car = false, sid = null, build = "", adult = false, closed = false) {
    const s = stateOf(userId, screen, device, sid);
    if (!s) return;
    const now = Date.now();
    const was = s.playing;
    s.seen = now;
    s.car = !!car;
    s.build = build;
    s.adult = !!adult;
    s.playing = playing ? { ...playing, shownAt: now - (playing.behind || 0) * 1000, at: now } : null;
    const g = groupOf(userId, screen);
    if (g && g.primary === screen && (playing || closed)) syncFollowers(userId, g);
    // (Paused or muted too: a remote shows it)
    const key = (p) => (p ? `${p.ch}|${!!p.paused}|${!!p.muted}` : "");
    if (key(was) !== key(s.playing)) poke(userId, screen);
    prune(userId, now);
  }

  // The person's other screens playing now, newest first. all: also those listening with
  // nothing playing (for a remote: a car on its home screen), after the rest; ch is null.
  function others(userId, screen, { all = false, build = "" } = {}) {
    prune(userId);
    const now = Date.now();
    const me = byUser.get(userId)?.get(screen);
    return [...(byUser.get(userId) || [])].filter(([k, s]) => k !== screen && (s.playing || (all && s.streams.size)))
      .sort((a, b) => (b[1].playing?.at || 0) - (a[1].playing?.at || 0))
      .map(([k, s]) => {
        const p = view(s.playing, now);
        return {
          screen: k, ch: p ? p.ch : null, name: p ? p.name : "", device: s.device, car: s.car,
          behind: p ? p.behind : 0,
          pts: p ? p.pts : null,
          pos: p ? p.pos : null,
          item: p?.item || null, // the app's own description of what it plays, if it gave one
          video: !!p?.video, // on the phone's own video player (a car can't play that kind)
          paused: !!p?.paused,
          waiting: !!p?.waiting, // playing, but held up (buffering): its place isn't moving
          muted: !!p?.muted,
          listening: s.streams.size > 0, // can take a remote's commands
          adultOpen: !!s.adult,
          outdated: !!build && s.build !== build, // an older page: it needs reloading for a remote
          role: roleOf(userId, k),
          joined: !!(me && me.group && me.group === s.group),
        };
      });
  }
  // This screen's own place: its role, and the primary it follows (with what that plays).
  function self(userId, screen) {
    prune(userId);
    const g = groupOf(userId, screen);
    if (!g) return { role: null, primary: null, playing: null, device: null };
    const p = byUser.get(userId)?.get(g.primary);
    return {
      role: g.primary === screen ? "primary" : "follower",
      primary: g.primary,
      device: p?.device || null,
      followers: g.followers.size,
      playing: g.primary === screen ? null : view(p?.playing),
    };
  }

  // A remote (another of the same person's screens) asks this one to do something. Only
  // reaches a screen that's listening; false when there's none.
  function command(userId, from, target, cmd, device) {
    const m = byUser.get(userId);
    const t = m?.get(target);
    if (!t || target === from || !t.streams.size) return false;
    send(t, "remote", { ...cmd, by: device || "Another screen" });
    return true;
  }

  // This screen follows another: the other's group (whichever of its screens leads it), or a
  // new one the other leads. Returns what this one should play now (self()), or null.
  function follow(userId, screen, target, device) {
    const m = byUser.get(userId);
    const t = m?.get(target);
    if (!t || !t.playing || target === screen) return null;
    const s = stateOf(userId, screen, device);
    if (!s) return null;
    if (s.group && s.group === t.group) return self(userId, screen); // already
    if (s.group) leave(userId, screen);
    let g = groupOf(userId, target);
    if (!g) {
      const gid = ++groupSeq;
      g = { primary: target, followers: new Map() };
      groups(userId).set(gid, g);
      t.group = gid;
      tellRole(userId, target, s.device || device);
    }
    g.followers.set(screen, Date.now());
    s.group = t.group;
    poke(userId);
    return self(userId, screen);
  }

  // This screen leads its group from now on; the one that did follows.
  function makePrimary(userId, screen) {
    const g = groupOf(userId, screen);
    if (!g) return false;
    if (g.primary === screen) return true;
    const old = g.primary;
    g.followers.delete(screen);
    g.followers.set(old, Date.now());
    g.primary = screen;
    const by = byUser.get(userId)?.get(screen)?.device;
    tellRole(userId, old, by);
    syncFollowers(userId, g);
    poke(userId);
    return true;
  }

  // An event stream for this screen (the response stays open).
  function listen(userId, screen, device, res, sid = null) {
    const s = stateOf(userId, screen, device, sid);
    if (!s) return false;
    const fresh = !s.streams.size;
    s.streams.add(res);
    clearTimeout(s.goneTimer);
    res.on("close", () => {
      s.streams.delete(res);
      s.seen = Date.now();
      // A primary whose page is gone: if it isn't back shortly, a follower takes over
      if (s.streams.size || !s.group) return;
      clearTimeout(s.goneTimer);
      s.goneTimer = setTimeout(() => {
        const g = groupOf(userId, screen);
        if (!s.streams.size && g && g.primary === screen) promote(userId, s.group, "gone");
      }, goneMs);
      s.goneTimer.unref?.();
    });
    // Just opened: a remote waiting for it sees it now, not at its next look
    if (fresh) poke(userId, screen);
    // Back in a group (a reload): where it stands, and the primary's state if it follows
    if (s.group) {
      tellRole(userId, screen);
      const g = groupOf(userId, screen);
      if (g && g.primary !== screen) syncFollowers(userId, g, screen);
    }
    return true;
  }
  // Another of the same person's screens: its session (for the adult lock), and a word to
  // it ("adult": its lock opened or closed from a remote; look again). null/false: none.
  function sessionOf(userId, target) {
    return byUser.get(userId)?.get(target)?.sid || null;
  }
  function tell(userId, target, event, data) {
    const t = byUser.get(userId)?.get(target);
    if (!t || !t.streams.size) return false;
    send(t, event, data);
    return true;
  }
  // (A comment now and then keeps the streams open through proxies.)
  setInterval(() => {
    for (const m of byUser.values()) for (const s of m.values()) for (const res of s.streams) try { res.write(": hi\n\n"); } catch { /* gone */ }
  }, 25_000).unref();

  return { report, others, self, follow, makePrimary, leave, listen, command, sessionOf, tell };
}

// What a remote may ask (anything else is refused), tidied.
const REMOTE_PLAIN = new Set(["play", "pause", "mute", "unmute", "live", "full"]);
const remoteCommand = (c) => {
  if (!c || typeof c !== "object") return null;
  if (REMOTE_PLAIN.has(c.kind)) return { kind: c.kind };
  if (c.kind === "tune" && typeof c.ch === "string" && c.ch && c.ch.length <= 200) return { kind: "tune", ch: c.ch };
  if (c.kind === "step" && (c.by === 1 || c.by === -1)) return { kind: "step", by: c.by };
  if (c.kind === "seek" && Number.isFinite(c.by) && c.by !== 0) return { kind: "seek", by: Math.max(-900, Math.min(900, Math.round(c.by))) };
  return null;
};

module.exports = { createScreens, remoteCommand };
