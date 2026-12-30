// How a following screen stays in step (app.js uses it; test/follow.test.js checks it).
// No page or player in here: it hears where the primary is, and says what to do about it.
//
//  - Clock: this device's clock against the server's, so a report says when it was true, not
//    when it arrived (a report held up 5 s by the car's network looked like a 5 s jump).
//  - Follower: up to 3 s off, it plays a little faster or slower until it's level, which
//    nobody sees. Further (the primary skipped, or this screen ran dry), one move within what
//    it has in hand. A new stream only when that can't do it, and less and less often while
//    that doesn't help.
(function (root) {
  var EASE = 3; // seconds off that speed alone makes up
  var HOLD = 8; // the longest it holds still for the primary to catch up
  var START_AT = 0.08, DONE_AT = 0.03; // corrected from here, until here
  var PATIENCE = 12000; // ms something it can't do yet (too little in hand) may take

  function Clock() { this.best = null; }
  // An answer that says the server's time: asked at `sent`, here at `got`.
  Clock.prototype.heard = function (serverNow, sent, got) {
    if (!isFinite(serverNow) || got < sent) return;
    var s = { off: serverNow - (sent + got) / 2, err: (got - sent) / 2, at: got }, b = this.best;
    // The quickest answer is the surest; an old one gives way, and one that can't be right
    // any more (this device's clock was set).
    if (!b || s.err <= b.err || got - b.at > 600000 || Math.abs(s.off - b.off) > s.err + b.err + 50) this.best = s;
  };
  Clock.prototype.known = function () { return !!this.best; };
  Clock.prototype.toLocal = function (serverTime) { return serverTime - (this.best ? this.best.off : 0); };
  Clock.prototype.toServer = function (localTime) { return localTime + (this.best ? this.best.off : 0); };

  function median(a) {
    var s = a.slice().sort(function (x, y) { return x - y; }), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function Follower() { this.reset(); }
  Follower.prototype.reset = function () {
    this.last = null; // the primary's last report
    this.origins = []; // where the title's start is on this clock, by recent reports
    this.tries = 0; this.nextRestart = 0;
    this.jumped = false;
    this.settle();
  };
  // A new stream here, or a move just made: what was seen before it says nothing now.
  Follower.prototype.settle = function () { this.far = 0; this.stuck = 0; this.easing = false; };
  // o: { ch, pos, at (this clock, ms, when pos was true), paused, waiting (its picture is
  // held up: it isn't moving) }
  Follower.prototype.hear = function (o) {
    var was = this.last, moving = !o.paused && !o.waiting;
    if (!was || was.ch !== o.ch) { this.origins = []; this.tries = 0; this.nextRestart = 0; this.jumped = false; this.settle(); }
    else {
      // Moved on (or back) by hand: what isn't in hand for that isn't on its way either
      var there = this.target(o.at);
      if (Math.abs(o.pos - there) > 10) this.jumped = true;
    }
    this.last = o;
    if (!moving) { this.origins = []; return; }
    var origin = o.at / 1000 - o.pos;
    // It skipped, or started again: only from here on
    if (this.origins.length && Math.abs(origin - median(this.origins)) > 1.5) { this.origins = []; this.nextRestart = 0; this.settle(); }
    this.origins.push(origin);
    if (this.origins.length > 5) this.origins.shift();
  };
  Follower.prototype.still = function () { return !!this.last && !!(this.last.paused || this.last.waiting); };
  Follower.prototype.target = function (now) {
    if (!this.last) return null;
    return this.origins.length ? now / 1000 - median(this.origins) : this.last.pos;
  };
  // Seconds this screen is behind the primary (negative: ahead).
  Follower.prototype.by = function (now, place) {
    var t = this.target(now);
    return t == null ? 0 : t - place;
  };
  // Where to start a new stream: a little ahead, for the time it takes to come.
  Follower.prototype.startAt = function (now) { return Math.max(0, this.target(now) + (this.still() ? 0 : 1.5)); };
  // What a stream about to show its first picture does (Steady's align): the seconds to skip
  // (positive) or to hold still (negative) so it comes in level.
  Follower.prototype.align = function (now, place) {
    var by = this.by(now, place);
    if (this.still()) return Math.max(0, by);
    return by < -HOLD ? 0 : by;
  };

  // Every second while playing. s: { now, place, have (seconds in hand), muted }
  // Returns { rate } (1 is normal), { freeze: true }, { skip: seconds } (negative: hold still
  // that long) or { restart: true }.
  Follower.prototype.step = function (s) {
    if (!this.last) return { rate: 1 };
    var by = this.by(s.now, s.place), off = Math.abs(by);
    if (this.still() && by < 0.1) {
      // Level with it, or past it: stand still with it, unless it went back
      return by < -HOLD && this.last.paused ? this.restart(s.now) : { freeze: true };
    }
    if (off <= EASE) {
      this.far = 0; this.stuck = 0; this.jumped = false;
      if (off < 1) this.tries = 0;
      if (this.easing ? off < DONE_AT : off < START_AT) { this.easing = false; return { rate: 1 }; }
      this.easing = true;
      // (Out loud, a change of speed is a change of pitch: hardly any)
      var most = s.muted ? 0.1 : 0.01;
      return { rate: 1 + Math.round(Math.max(-most, Math.min(most, by * 0.2)) * 200) / 200 };
    }
    // Still so a second later: one odd reading moves nothing
    var ease = { rate: s.muted ? (by > 0 ? 1.1 : 0.9) : 1 };
    this.far = this.far || s.now;
    if (s.now - this.far < 900) return ease;
    if (by < 0) return by >= -HOLD ? { skip: by } : this.restart(s.now);
    if (s.have >= by + 2) return { skip: by };
    // Not enough in hand: it may be on its way (after a dead zone it comes in a burst)
    this.stuck = this.stuck || s.now;
    if (!this.jumped && by < s.have + 30 && s.now - this.stuck < PATIENCE) return ease;
    return this.restart(s.now);
  };
  Follower.prototype.restart = function (now) {
    if (now < this.nextRestart) return { rate: 1 };
    this.nextRestart = now + Math.min(120000, 15000 * Math.pow(2, this.tries++));
    this.jumped = false;
    this.settle();
    return { restart: true };
  };

  var api = { Clock: Clock, Follower: Follower };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Follow = api;
})(typeof window !== 'undefined' ? window : this);
