// The same tests as BuxTV's, for the same server/screens.js (copied between the two by hand).
const test = require("node:test");
const assert = require("node:assert");
const { createScreens } = require("../server/screens");

const fakeRes = () => { const r = { out: [], write(x) { r.out.push(x); }, on() {} }; return r; };

test("a person's other screens, with where each is in the stream", () => {
  const s = createScreens();
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0, pts: 100 }, "Tesla");
  s.report(1, "rear-bbbbbbbb", { ch: "kjzz", name: "KJZZ 14", behind: 12, pts: null }, "Tesla");
  const seen = s.others(1, "rear-bbbbbbbb");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].screen, "front-aaaaaaaa");
  assert.ok(seen[0].pts >= 100 && seen[0].pts < 101);
  assert.deepEqual(s.others(2, "x"), []); // never anyone else's
  s.report(1, "front-aaaaaaaa", null);
  assert.deepEqual(s.others(1, "rear-bbbbbbbb"), []);
});

const events = (res, name) => res.out.filter((x) => x.startsWith(`event: ${name}\n`)).map((x) => JSON.parse(x.split("data: ")[1]));

test("a follower hears the primary's state at once, and changes of channel don't break the group", () => {
  const s = createScreens();
  const front = fakeRes(), back = fakeRes();
  s.listen(1, "front-aaaaaaaa", "Tesla", front);
  s.listen(1, "rear-bbbbbbbb", "Tesla", back);
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0, pts: 100 }, "Tesla");
  const me = s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  assert.equal(me.role, "follower");
  assert.equal(me.primary, "front-aaaaaaaa");
  assert.equal(me.playing.ch, "kjzz");
  assert.equal(events(front, "role").at(-1).role, "primary"); // the primary is told it leads
  assert.equal(s.others(1, "rear-bbbbbbbb")[0].joined, true);
  assert.equal(s.others(1, "rear-bbbbbbbb")[0].role, "primary");
  s.report(1, "front-aaaaaaaa", { ch: "espn", name: "ESPN", behind: 0, pts: 5 }, "Tesla");
  const sync = events(back, "sync").at(-1);
  assert.equal(sync.playing.ch, "espn");
  assert.equal(sync.primary, "front-aaaaaaaa");
  assert.equal(s.self(1, "rear-bbbbbbbb").role, "follower"); // still following
  // A follower's own reports go to no one
  const before = front.out.length;
  s.report(1, "rear-bbbbbbbb", { ch: "espn", name: "ESPN", behind: 0, pts: 5 }, "Tesla");
  assert.equal(events({ out: front.out.slice(before) }, "sync").length, 0);
});

test("a title's place is carried on to now, and stays put while paused", async () => {
  const s = createScreens();
  s.report(1, "tab-aaaaaaaa", { ch: "123", name: "Film", pos: 600, paused: false }, "Mac");
  await new Promise((r) => setTimeout(r, 30));
  const [o] = s.others(1, "car-bbbbbbbb");
  assert.ok(o.pos > 600 && o.pos < 601);
  s.report(1, "tab-aaaaaaaa", { ch: "123", name: "Film", pos: 700, paused: true }, "Mac");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.others(1, "car-bbbbbbbb")[0].pos, 700);
});

test("closing the primary's player stops its followers; putting the page away doesn't", () => {
  const s = createScreens();
  const back = fakeRes();
  s.listen(1, "rear-bbbbbbbb", "Tesla", back);
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  const n = events(back, "sync").length;
  s.report(1, "front-aaaaaaaa", null, "Tesla");
  assert.equal(events(back, "sync").length, n);
  s.report(1, "front-aaaaaaaa", null, "Tesla", false, null, "", false, true);
  assert.equal(events(back, "sync").at(-1).playing, null);
});

test("any screen in the group can lead; the old primary then follows", () => {
  const s = createScreens();
  const front = fakeRes(), back = fakeRes();
  s.listen(1, "front-aaaaaaaa", "Tesla", front);
  s.listen(1, "rear-bbbbbbbb", "Tesla", back);
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  s.report(1, "rear-bbbbbbbb", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  assert.equal(s.makePrimary(1, "rear-bbbbbbbb"), true);
  assert.equal(s.self(1, "rear-bbbbbbbb").role, "primary");
  assert.equal(s.self(1, "front-aaaaaaaa").role, "follower");
  assert.equal(events(front, "role").at(-1).role, "follower");
  assert.equal(events(front, "sync").at(-1).primary, "rear-bbbbbbbb");
  assert.equal(s.makePrimary(1, "phone-cccccccc"), false); // in no group
  assert.equal(s.makePrimary(2, "rear-bbbbbbbb"), false); // never anyone else's
});

test("following a follower follows its primary, and a third screen joins the same group", () => {
  const s = createScreens();
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  s.report(1, "rear-bbbbbbbb", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  assert.equal(s.follow(1, "phone-cccccccc", "rear-bbbbbbbb", "iPhone").primary, "front-aaaaaaaa");
  assert.equal(s.self(1, "front-aaaaaaaa").followers, 2);
  assert.equal(s.follow(1, "phone-cccccccc", "nobody-dddddddd", "iPhone"), null);
  assert.equal(s.follow(2, "phone-cccccccc", "front-aaaaaaaa", "iPhone"), null); // never anyone else's
});

test("stopping following: a group of one is no group, and a primary leaving hands over", () => {
  const s = createScreens();
  const front = fakeRes();
  s.listen(1, "front-aaaaaaaa", "Tesla", front);
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  assert.equal(s.leave(1, "rear-bbbbbbbb"), true);
  assert.equal(s.self(1, "front-aaaaaaaa").role, null);
  assert.equal(events(front, "role").at(-1).role, null);

  s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  s.follow(1, "phone-cccccccc", "front-aaaaaaaa", "iPhone");
  s.leave(1, "front-aaaaaaaa");
  assert.equal(s.self(1, "rear-bbbbbbbb").role, "primary"); // there longest
  assert.equal(s.self(1, "phone-cccccccc").primary, "rear-bbbbbbbb");
  assert.equal(s.self(1, "front-aaaaaaaa").role, null);
});

test("a primary whose page is gone is replaced by a listening follower; back, it follows", async () => {
  const s = createScreens({ goneMs: 20 });
  const handlers = [];
  const front = { out: [], write(x) { front.out.push(x); }, on(ev, fn) { if (ev === "close") handlers.push(fn); } };
  const back = fakeRes();
  s.listen(1, "front-aaaaaaaa", "Tesla", front);
  s.listen(1, "rear-bbbbbbbb", "Tesla", back);
  s.report(1, "front-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Tesla");
  s.follow(1, "rear-bbbbbbbb", "front-aaaaaaaa", "Tesla");
  handlers.forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 50));
  const role = events(back, "role").at(-1);
  assert.equal(role.role, "primary");
  assert.equal(role.by, "gone");
  assert.equal(s.self(1, "front-aaaaaaaa").role, "follower");
  // Its page back (a reload): told it follows, and what the primary plays
  s.report(1, "rear-bbbbbbbb", { ch: "espn", name: "ESPN", behind: 0 }, "Tesla");
  const again = fakeRes();
  s.listen(1, "front-aaaaaaaa", "Tesla", again);
  assert.equal(events(again, "role").at(-1).role, "follower");
  assert.equal(events(again, "sync").at(-1).playing.ch, "espn");
});

test("a remote reaches only the same person's listening screens", () => {
  const s = createScreens();
  const car = fakeRes();
  s.listen(1, "car-aaaaaaaa", "Tesla", car);
  s.report(1, "car-aaaaaaaa", null, "Tesla", true);
  // On its home screen with nothing playing: only a remote's listing sees it
  assert.deepEqual(s.others(1, "phone-bbbbbbbb"), []);
  const all = s.others(1, "phone-bbbbbbbb", { all: true });
  assert.equal(all.length, 1);
  assert.equal(all[0].ch, null);
  assert.equal(all[0].car, true);
  assert.equal(all[0].listening, true);

  assert.equal(s.command(1, "phone-bbbbbbbb", "car-aaaaaaaa", { kind: "tune", ch: "espn" }, "iPhone"), true);
  const ev = car.out.find((x) => x.startsWith("event: remote"));
  assert.match(ev, /"kind":"tune"/);
  assert.match(ev, /"by":"iPhone"/);
  assert.equal(s.command(2, "phone-bbbbbbbb", "car-aaaaaaaa", { kind: "pause" }), false); // never anyone else's
  assert.equal(s.command(1, "phone-bbbbbbbb", "gone-cccccccc", { kind: "pause" }), false);
  s.report(1, "tab-dddddddd", { ch: "kjzz", name: "KJZZ 14", behind: 0 }, "Mac");
  assert.equal(s.command(1, "phone-bbbbbbbb", "tab-dddddddd", { kind: "pause" }), false); // not listening
});

test("a paused screen keeps its channel, and its picture stays put", () => {
  const s = createScreens();
  s.report(1, "car-aaaaaaaa", { ch: "kjzz", name: "KJZZ 14", behind: 0, pts: 100, paused: true, muted: true }, "Tesla", true);
  const [o] = s.others(1, "phone-bbbbbbbb");
  assert.equal(o.ch, "kjzz");
  assert.equal(o.paused, true);
  assert.equal(o.muted, true);
  assert.equal(o.pts, 100);
});

test("only the remote's own commands get through", () => {
  const { remoteCommand } = require("../server/screens");
  assert.deepEqual(remoteCommand({ kind: "tune", ch: "espn", extra: 1 }), { kind: "tune", ch: "espn" });
  assert.deepEqual(remoteCommand({ kind: "seek", by: -5000 }), { kind: "seek", by: -900 });
  assert.deepEqual(remoteCommand({ kind: "step", by: 1 }), { kind: "step", by: 1 });
  for (const bad of [null, "pause", { kind: "eval" }, { kind: "tune" }, { kind: "tune", ch: "x".repeat(201) }, { kind: "step", by: 5 }, { kind: "seek", by: "x" }]) {
    assert.equal(remoteCommand(bad), null, JSON.stringify(bad));
  }
});

test("a screen that opens tells the person's others (a remote waiting for the car)", () => {
  const s = createScreens();
  const phone = fakeRes();
  s.listen(1, "phone-bbbbbbbb", "iPhone", phone);
  s.listen(1, "car-aaaaaaaa", "Tesla", fakeRes());
  assert.ok(phone.out.some((x) => x.startsWith("event: screens")));
});

test("a remote can find the session of its own person's screen only, and tell it", () => {
  const s = createScreens();
  const car = fakeRes();
  s.listen(1, "car-aaaaaaaa", "Tesla", car, "sid-car");
  assert.equal(s.sessionOf(1, "car-aaaaaaaa"), "sid-car");
  assert.equal(s.sessionOf(2, "car-aaaaaaaa"), null); // never anyone else's
  assert.ok(!JSON.stringify(s.others(1, "phone-bbbbbbbb", { all: true })).includes("sid-car")); // never listed
  assert.equal(s.tell(1, "car-aaaaaaaa", "adult", { open: true }), true);
  assert.ok(car.out.some((x) => x.startsWith("event: adult")));
  assert.equal(s.tell(2, "car-aaaaaaaa", "adult", { open: true }), false);
});

test("a remote hears which screens run an older page, and a playing screen stays as far behind as it said", () => {
  const s = createScreens();
  s.report(1, "car-aaaaaaaa", { ch: "espn", name: "ESPN", behind: 0 }, "Linux computer", false); // an old page: no build, no car flag
  s.report(1, "tab-cccccccc", { ch: "espn", name: "ESPN", behind: 0 }, "Mac", false, null, "b2");
  const seen = s.others(1, "phone-bbbbbbbb", { build: "b2" });
  assert.equal(seen.find((o) => o.screen === "car-aaaaaaaa").outdated, true);
  assert.equal(seen.find((o) => o.screen === "tab-cccccccc").outdated, false);
  assert.ok(seen.every((o) => o.behind === 0));
});

test("a screen put away a while stays in its group (a phone's browser stops its page); one on its own goes", async () => {
  const s = createScreens({ staleMs: 20, groupStaleMs: 200 });
  s.report(1, "front-aaaaaaaa", { ch: "10", name: "Film", pos: 5 }, "Tesla");
  s.follow(1, "phone-bbbbbbbb", "front-aaaaaaaa", "iPhone");
  s.report(1, "alone-cccccccc", { ch: "11", name: "Other", pos: 5 }, "Mac");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(s.self(1, "phone-bbbbbbbb").role, "follower");
  assert.equal(s.others(1, "phone-bbbbbbbb").some((o) => o.screen === "alone-cccccccc"), false);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.self(1, "phone-bbbbbbbb").role, null);
});
