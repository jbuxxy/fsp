// Shared streams for Frunk Watch Party: one ffmpeg per party segment (MPEG-1 video and
// MP2 audio together in one MPEG-TS, which JSMpeg plays in sync on its own), fanned out
// to every car in the party. A segment is one stretch of continuous playback; Frunk
// names it by party + choice + clock, so a pause, seek or new title starts a new one.
//
// Cars join mid-stream. H.264: the broadcast keeps every packet since the last keyframe
// (an IDR with SPS/PPS, once a second) and sends those first, so a new car draws at
// once. MPEG-1: a car starts on the next TS packet boundary (MPEG-1 repeats its
// sequence header every GOP). Either way X-Stream-Pos says where in the title the
// first frame it gets is, read from the video timestamps as the stream goes by.
const stream = require('./stream');

const TS = 188;
const GRACE_MS = 5000; // keep encoding this long after the last car leaves (reconnects)
const MAX_BEHIND = 4 * 1024 * 1024; // a car this far behind is dropped; it reconnects

const broadcasts = new Map(); // key -> broadcast

// How long a new stretch takes to show its first picture (ffmpeg reading from Plex,
// decoding, encoding), smoothed over recent ones. A stretch starts this far ahead of the
// party's position, plus a little for the car's own buffering, so its cars are in step
// with the party (and its phones) rather than a second or two behind. Measured from the
// first stretch on (0.8-2 s here); a guess of 1 s until then.
let startup = 1;
let measured = false;
const CAR_BUFFER = 0.25;

// PTS (seconds) of a video PES starting in this TS packet, or null. With keyframe: also
// whether that PES starts an H.264 keyframe (an SPS, NAL type 7, in its first bytes).
function videoPes(pkt) {
  if (pkt[0] !== 0x47 || !(pkt[1] & 0x40)) return null;
  const afc = (pkt[3] >> 4) & 3;
  let p = 4;
  if (afc & 2) p += 1 + pkt[4];
  if (!(afc & 1) || p + 14 > TS) return null;
  if (pkt[p] !== 0 || pkt[p + 1] !== 0 || pkt[p + 2] !== 1 || (pkt[p + 3] & 0xf0) !== 0xe0) return null;
  const b = pkt.subarray(p + 9);
  const pts = pkt[p + 7] & 0x80
    ? (((b[0] >> 1) & 7) * 1073741824 + (b[1] << 22) + ((b[2] >> 1) << 15) + (b[3] << 7) + (b[4] >> 1)) / 90000
    : null;
  const body = pkt.subarray(p + 9 + pkt[p + 8]);
  let keyframe = false;
  for (let i = 0; i + 3 < body.length && i < 64; i++) {
    if (body[i] === 0 && body[i + 1] === 0 && body[i + 2] === 1 && (body[i + 3] & 0x1f) === 7) { keyframe = true; break; }
  }
  return { pts, keyframe };
}

function create(key, segment, startPos, codec, q) {
  const created = Date.now();
  const b = {
    key, segment, startPos, codec, q, listeners: new Set(), bytes: 0, carry: Buffer.alloc(0),
    firstPts: null, lastPts: null, idle: null, closers: new Set(), ended: false,
    gop: [], gopPts: null, // H.264: whole TS packets since the last keyframe, and its PTS
  };

  const at = (pts) => b.startPos + (pts - b.firstPts);
  b.position = () => (b.lastPts == null ? b.startPos : at(b.lastPts));
  // Where a car joining now starts: the cached keyframe (H.264) or the live edge.
  b.joinPosition = () => (b.codec === 'h264' && b.gopPts != null ? at(b.gopPts) : b.position());

  // Packets are read where they lie in ffmpeg's chunks; only the one split across two
  // chunks is put together. The GOP cache keeps slices of the chunks (from the keyframe's
  // packet on), not a copy of every packet.
  function scan(chunk) {
    let from = 0;
    if (b.carry.length) {
      const need = TS - b.carry.length;
      if (chunk.length < need) { b.carry = Buffer.concat([b.carry, chunk]); return; }
      const pkt = Buffer.concat([b.carry, chunk.subarray(0, need)]);
      packet(pkt);
      if (b.codec === 'h264' && b.gopPts != null) b.gop.push(pkt);
      from = need;
    }
    let i = from;
    let gopFrom = from;
    for (; i + TS <= chunk.length; i += TS) if (packet(chunk.subarray(i, i + TS))) gopFrom = i;
    if (b.codec === 'h264' && b.gopPts != null && i > gopFrom) b.gop.push(chunk.subarray(gopFrom, i));
    b.carry = Buffer.from(chunk.subarray(i));
  }
  // Notes the video clock; true when the packet starts a keyframe (the GOP cache starts over).
  function packet(pkt) {
    const pes = videoPes(pkt);
    if (!pes) return false;
    if (pes.pts != null) {
      if (b.firstPts == null) {
        b.firstPts = pes.pts;
        const took = Math.min(4, Math.max(0.3, (Date.now() - created) / 1000));
        startup = measured ? startup + (took - startup) / 4 : took;
        measured = true;
      }
      b.lastPts = pes.pts;
    }
    if (b.codec !== 'h264' || !pes.keyframe) return false;
    b.gop = [];
    b.gopPts = pes.pts;
    return true;
  }

  // H.264: a new car gets everything since the last keyframe, then live. The cache holds
  // whole packets; the scan's carry is the start of the next one, so cache + carry ends
  // exactly where the stream does and the next live chunk follows on seamlessly.
  function startFromKeyframe(l) {
    if (l.started || !b.gop.length) return; // no keyframe yet: start with the first one
    l.res.write(Buffer.concat([...b.gop, b.carry]));
    l.started = true;
  }

  function drop(l) {
    b.listeners.delete(l);
    try { l.res.end(); } catch (e) { /* gone */ }
    if (!b.listeners.size) {
      clearTimeout(b.idle);
      b.idle = setTimeout(() => sink.end(), GRACE_MS);
    }
  }

  // The sink pipeVideo writes into (see stream.js): fans each chunk out.
  const sink = {
    open: () => !b.ended,
    write(chunk) {
      const offset = b.bytes;
      b.bytes += chunk.length;
      scan(chunk);
      // A slow car is dropped (MAX_BEHIND): the party never waits for one.
      for (const l of b.listeners) {
        let out = chunk;
        if (!l.started) {
          if (b.codec === 'h264') { startFromKeyframe(l); continue; } // this chunk is in the cache
          const skip = (TS - (offset % TS)) % TS; // first packet boundary in this chunk
          if (skip >= chunk.length) continue;
          out = chunk.subarray(skip);
          l.started = true;
        }
        l.res.write(out);
        if (l.res.writableLength > MAX_BEHIND) drop(l);
      }
    },
    output: (fn) => fn('pipe'),
    onClose: (fn) => b.closers.add(fn),
    offClose: (fn) => b.closers.delete(fn),
    end() {
      if (b.ended) return;
      b.ended = true;
      clearTimeout(b.idle);
      broadcasts.delete(key);
      for (const fn of b.closers) fn(); // stops ffmpeg
      for (const l of b.listeners) try { l.res.end(); } catch (e) { /* gone */ }
      b.listeners.clear();
    },
  };
  b.sink = sink;

  b.attach = (res) => {
    clearTimeout(b.idle);
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      'X-Stream-Pos': b.joinPosition().toFixed(3),
      'X-Stream-Q': String(b.q), // the quality this car shares (a 720p car may get 480p)
    });
    const l = { res, started: false };
    startFromKeyframe(l);
    b.listeners.add(l);
    res.on('close', () => { if (b.listeners.has(l)) drop(l); });
  };

  broadcasts.set(key, b);
  b.idle = setTimeout(() => sink.end(), GRACE_MS * 3); // nobody ever attached
  return b;
}

// Attach res to the party segment `key`, starting it at `pos` (seconds) if it isn't
// running yet. session: { serverToken, username } (the party host's Plex key). Cars on
// different codecs or qualities get a stream each, shared by every car on the same one;
// except that an H.264 car asking for more than a stretch already has (720p where 480p
// runs) joins that one: the car can play it, and the party saves an encode. A car asking
// for less gets its own, since it may not keep up with more. (One ffmpeg can't take on
// another quality once it's running, and restarting it would stall every car on it.)
async function join(res, key, session, id, pos, { codec = 'mpeg1', q = 720 } = {}) {
  codec = stream.codecOf(codec);
  const full = `${key}:${codec}:${q}`;
  let b = broadcasts.get(full);
  if (!b && codec === 'h264') {
    b = [...broadcasts.values()]
      .filter((o) => o.segment === key && o.codec === 'h264' && o.q < q && !o.ended)
      .sort((x, y) => y.q - x.q)[0];
  }
  if (!b) {
    // The party moved on (a pause, a seek, a new title; keys start with its code): an
    // earlier stretch nobody's watching stops now rather than after its grace period,
    // so its encode doesn't overlap this one or hold up its share of the budget.
    const party = key.split(':')[0];
    for (const o of [...broadcasts.values()]) {
      if (o.segment !== key && o.segment.split(':')[0] === party && !o.listeners.size) o.sink.end();
    }
    b = create(full, key, Math.max(0, Number(pos) || 0) + startup + CAR_BUFFER, codec, q);
    try {
      await stream.startVideo(b.sink, `party:${full}`, session, id, q, b.startPos, { audio: true, codec });
    } catch (e) {
      b.sink.end();
      throw e;
    }
  }
  if (b.ended) throw Object.assign(new Error('Ended'), { status: 404 });
  b.attach(res);
}

function stats() {
  return [...broadcasts.values()].map((b) => ({ key: b.key, codec: b.codec, q: b.q, cars: b.listeners.size, at: +b.position().toFixed(1) }));
}

function endAll() {
  for (const b of [...broadcasts.values()]) b.sink.end();
}

module.exports = { join, stats, endAll, _test: { create, videoPes } };
