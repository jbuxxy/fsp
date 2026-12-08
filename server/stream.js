// ffmpeg pipelines: a Plex part → H.264 (iGPU) or MPEG-1 video with MP2 sound in one
// MPEG-TS, over HTTP straight to the player or into a shared Watch Party stream
// (broadcast.js). JSMpeg draws it on a canvas, which Drive mode can't pause. ffmpeg
// reads the file straight from Plex over HTTP with the user's own token.
const express = require('express');
const { spawn } = require('child_process');
const plex = require('./plextv');
const library = require('./library');
const auth = require('./auth');
const loudness = require('./loudness');

// The stream budget, in H.264 canvas streams (~0.06 core each: decode and encode both on
// the iGPU). An MPEG-1 stream (the fallback for cars that can't decode H.264) costs about
// six of those, since only the CPU can encode MPEG-1.
const MAX_STREAMS = parseInt(process.env.MAX_STREAMS, 10) || 3;
const WEIGHT = { h264: 1, mpeg1: 6 };
const HWACCEL = (process.env.HWACCEL || '').toLowerCase();
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';

// What canvas streams can be: H.264 needs the iGPU's encoder, so it's offered only once
// probe() has seen it work (HWACCEL=vaapi alone doesn't say the driver or device does).
// Decoding is tried per file, falling back to the CPU (pipeVideo).
let canvasCodecs = ['mpeg1'];
const codecOf = (c) => (canvasCodecs.includes(c) ? c : 'mpeg1');
function probe() {
  if (HWACCEL !== 'vaapi') return Promise.resolve(canvasCodecs);
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-init_hw_device', `vaapi=va:${VAAPI_DEVICE}`, '-filter_hw_device', 'va',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x176:rate=24', '-frames:v', '12',
      '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-low_power', '1', '-profile:v', 'constrained_baseline',
      '-f', 'null', '-',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    const done = (ok) => {
      clearTimeout(timer);
      canvasCodecs = ok ? ['h264', 'mpeg1'] : ['mpeg1'];
      console.log(ok ? '[stream] iGPU H.264 encoding works: canvas streams are H.264 (MPEG-1 for cars that need it)'
        : `[stream] iGPU H.264 encoding doesn't work here, so canvas streams are MPEG-1${err ? `: ${err.trim().split('\n').pop()}` : ''}`);
      resolve(canvasCodecs);
    };
    const timer = setTimeout(() => { proc.kill('SIGKILL'); }, 20000);
    proc.on('error', () => done(false));
    proc.on('close', (code) => done(code === 0));
  });
}
// Output frame rate: the source's own (24 for film, 25 for PAL, else 30), held
// constant so the client can turn decoded-frame count into a playback position.
// Encoding 24p film at 30 would duplicate every 4th frame: more CPU, more judder.
function outputFps(rate) {
  const r = parseFloat(rate);
  if (!r) return 30;
  return r < 24.5 ? 24 : r < 25.5 ? 25 : 30;
}

const QUALITY = {
  360: { width: 640, bitrate: '700k' },
  480: { width: 854, bitrate: '1100k' },
  720: { width: 1280, bitrate: '1800k' },
  1080: { width: 1920, bitrate: '3500k' }, // H.264 only (newer cars): MPEG-1 stops at 720p
};
const qualityOf = (q) => (QUALITY[q] ? Number(q) : 720);

// ---------- source resolution ----------

const TEXT_SUBS = new Set(['srt', 'subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'vtt', 'text']);
const itemCache = new Map(); // `${token}:${id}` → { at, item }: the copy that plays, for any quality

// Pick the version closest to (but not below) the target height, so a 1080p copy is used
// over a 4K one when both exist. Then its first part and the user's selected audio track.
function pickSource(item, q) {
  const media = (item.Media || []).filter((m) => m.Part && m.Part[0]);
  if (!media.length) throw new plex.PlexError(404, 'No playable media');
  const h = (m) => m.height || 0;
  const above = media.filter((m) => h(m) >= q).sort((a, b) => h(a) - h(b));
  const chosen = above[0] || media.sort((a, b) => h(b) - h(a))[0];
  const part = chosen.Part[0];
  const streams = part.Stream || [];
  const audio = streams.find((s) => s.streamType === 2 && s.selected) || streams.find((s) => s.streamType === 2);
  const video = streams.find((s) => s.streamType === 1) || {};
  const name = (s) => s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `Track ${s.index}`;
  return {
    // The tracks there are to pick from: sound by its index in the file (what ffmpeg maps),
    // subtitles by Plex's id (text ones only: the car draws them itself).
    // Forced subtitles (the foreign-language lines only) are matched to the sound track by language.
    audios: streams.filter((s) => s.streamType === 2 && s.index != null)
      .map((s) => ({ id: s.index, title: name(s), selected: s === audio, lang: s.languageCode || null })),
    subs: streams.filter((s) => s.streamType === 3 && TEXT_SUBS.has(String(s.codec || '').toLowerCase()))
      .map((s) => ({
        id: s.id, title: name(s), selected: !!s.selected, index: s.index, key: s.key || null,
        lang: s.languageCode || null, forced: !!s.forced || /\bforced\b/i.test(s.title || ''),
      })),
    partId: part.id,
    previews: part.indexes === 'sd', // Plex made scrub pictures for it
    url: plex.PLEX_URL + part.key,
    duration: item.duration || part.duration || chosen.duration || 0,
    audioIndex: audio && audio.index != null ? audio.index : null,
    videoCodec: String(chosen.videoCodec || video.codec || '').toLowerCase(),
    fps: outputFps(video.frameRate || chosen.videoFrameRate),
    width: chosen.width || video.width || 16, height: chosen.height || video.height || 9,
    hdr: ['smpte2084', 'arib-std-b67'].includes(video.colorTrc),
  };
}

// Looking the item up (and its lighter twin) is Plex round trips; picking the version for
// a quality isn't, so one lookup serves every quality, codec and car for two minutes.
async function resolve(session, id, q) {
  const key = `${session.serverToken}:${id}`;
  let hit = itemCache.get(key);
  if (!hit || Date.now() - hit.at > 120000) {
    const asked = await library.getItem(session.serverToken, id); // also the authorization check
    if (!library.PLAYABLE.has(asked.type)) throw new plex.PlexError(400, 'Not playable');
    // A 4K item plays from its 1080p copy in another library when there is one.
    const item = await library.lighterTwin(session.serverToken, asked);
    if (item !== asked) console.log(`[stream] ${asked.title}: playing the lighter copy ${item.ratingKey} (from ${asked.ratingKey})`);
    // The other copies, for their credits markers (the 4K one is often analysed first)
    const copies = item.type === 'movie' ? await library.copiesOf(session.serverToken, item).catch(() => []) : [];
    hit = { at: Date.now(), item, copies };
    itemCache.set(key, hit);
    for (const [k, v] of itemCache) if (Date.now() - v.at > 120000) itemCache.delete(k);
  }
  return { ...pickSource(hit.item, q), item: hit.item, copies: hit.copies };
}

// ---------- process bookkeeping ----------

// sid → { video: the ffmpeg, weight: its share of the budget, reserved: starting up }
const active = new Map();

function slot(sid) {
  if (!active.has(sid)) active.set(sid, { video: null, weight: 1, reserved: false });
  return active.get(sid);
}

function kill(proc) {
  if (!proc || proc.stopping) return;
  proc.stopping = true; // also once it's gone: what it said about the closed connection is moot
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  // ffmpeg blocked on a full stdout pipe never sees SIGTERM; closing the pipe makes the
  // write fail. (Writing into a connection, it's SIGKILLed below if need be.)
  if (proc.stdout) proc.stdout.destroy();
  try { proc.kill('SIGTERM'); } catch (e) { /* already gone */ }
  setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) try { proc.kill('SIGKILL'); } catch (e) { /* gone */ }
  }, 2000).unref();
}

function release(sid, proc) {
  const s = active.get(sid);
  if (s && s.video === proc) s.video = null;
  if (s && !s.video && !s.reserved) active.delete(sid);
}

// Budget in use, in H.264-stream units (see WEIGHT): running ffmpegs (not ones already
// being stopped) and starts still looking the title up.
function streamsInUse(exceptSid) {
  let n = 0;
  for (const [sid, s] of active) if (sid !== exceptSid && ((s.video && !s.video.stopping) || s.reserved)) n += s.weight;
  return n;
}

// Plex measures a file read (and puts its bandwidth on the player's session) only when the
// read isn't from loopback: with the viewer's address forwarded it makes a direct-play
// decision for the read first, which needs a profile allowing any file as it is.
const DIRECT_PLAY_PROFILE = 'add-direct-play-profile(type=videoProfile&protocol=http&container=mkv,mp4,mov,m4v,webm,ts,avi&videoCodec=*&audioCodec=*&subtitleCodec=*)';

// The headers for reading the file as the viewer's own player (as in its progress reports),
// so Plex and Tautulli show its address and bandwidth. device: null reads as FSP itself.
function readHeaders(device) {
  const h = device ? plex.headers(null, device) : {};
  delete h.Accept;
  if (device && device.ip) h['X-Plex-Client-Profile-Extra'] = DIRECT_PLAY_PROFILE;
  return h;
}

// Plex can still refuse a forwarded read: over its remote limit (WanPerStreamMaxUploadRate)
// for a viewer outside the house, though FSP sends the car far less. The file is then
// read as before, from loopback, and Plex shows 127.0.0.1 and no bandwidth for it.
async function forwardable(src, token, device) {
  if (!device || !device.ip) return device;
  try {
    const r = await fetch(src.url, {
      headers: { ...readHeaders(device), 'X-Plex-Token': token, Range: 'bytes=0-0' },
      signal: AbortSignal.timeout(5000),
    });
    await r.arrayBuffer().catch(() => {});
    if (r.ok) return device;
    console.log(`[stream] Plex refused the read as ${device.ip} (${r.status}, likely its remote limit): reading from 127.0.0.1`);
  } catch (e) {
    console.log(`[stream] read check as ${device.ip} failed (${e.message}): reading from 127.0.0.1`);
  }
  return { ...device, ip: null };
}

function inputArgs(src, token, offset, device = null) {
  const ascii = Object.entries(readHeaders(device)).filter(([, v]) => /^[\x20-\x7e]*$/.test(v));
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '10',
    // header, not URL, so the token isn't in `ps`
    '-headers', `X-Plex-Token: ${token}\r\n${ascii.map(([k, v]) => `${k}: ${v}\r\n`).join('')}`,
    '-ss', offset.toFixed(3),
    '-i', src.url,
  ];
}

// ffmpeg's errors, a line at a time, at most 20. Each waits a second and is dropped if
// ffmpeg was being stopped by then: a car that leaves (or seeks) can close the
// connection under ffmpeg a moment before Node notices, and its complaint is moot.

function runFfmpeg(label, args, out = 'pipe') {
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', out, 'pipe'] });
  let errs = 0;
  let partial = '';
  proc.stderr.on('data', (d) => {
    if (proc.stopping || errs >= 20) return;
    const lines = (partial + d).split('\n');
    partial = lines.pop().slice(-4096); // ffmpeg writes a line in pieces
    for (const l of lines) {
      if (!l || errs++ >= 20) continue;
      setTimeout(() => { if (!proc.stopping) process.stderr.write(`[ffmpeg ${label}] ${l}\n`); }, 1000).unref();
    }
  });
  proc.on('error', (e) => console.error(`[ffmpeg ${label}] spawn failed: ${e.message}`));
  return proc;
}

function clampOffset(v, duration) {
  const sec = Math.max(0, parseFloat(v) || 0);
  return duration ? Math.min(sec, Math.max(0, duration / 1000 - 1)) : sec;
}

// ---------- starting streams (shared by the player and the Frunk partner API) ----------

// Video into a sink (the player's HTTP response, or a shared Watch Party broadcast).
// sid: one video per sid, a new one replaces the old. opts.audio: put MP2 audio in the
// same stream (JSMpeg then plays both in sync, and one ffmpeg reads the file instead of
// two). Throws { status } when it can't start.
async function startVideo(sink, sid, session, id, q, rawOffset, opts = {}) {
  const s = slot(sid);
  kill(s.video);
  const codec = codecOf(opts.codec);
  // The first stream always fits, even one heavier than the whole budget.
  const inUse = streamsInUse(sid);
  if (inUse && inUse + WEIGHT[codec] > MAX_STREAMS) {
    release(sid, null);
    throw Object.assign(new Error('Too many streams'), { status: 429 });
  }
  // Counted from now, so starts that overlap the Plex lookup below can't all fit.
  s.weight = WEIGHT[codec];
  s.reserved = true;
  let src;
  try {
    src = await resolve(session, id, q);
  } finally {
    s.reserved = false;
  }
  if (!sink.open()) return release(sid, null);
  const offset = clampOffset(rawOffset, src.duration);
  const useHw = HWACCEL === 'vaapi' && VAAPI_CODECS.has(src.videoCodec);
  // For the owner's Car check: what each person is playing now.
  const m = src.item || {};
  s.now = { user: session.username, title: m.grandparentTitle ? `${m.grandparentTitle} · ${m.title}` : m.title, q, codec, buffer: opts.buffer || 0, since: Date.now() };
  console.log(`[stream] video ${session.username} id=${id} q=${q} ${codec} from ${src.videoCodec}${src.hdr ? ' HDR' : ''} at ${offset.toFixed(1)}s (${useHw ? 'vaapi' : 'software'} decode)`);
  // A sound track picked in the player: one of this version's own.
  if (opts.audioIndex != null && src.audios.some((a) => a.id === opts.audioIndex)) src.audioIndex = opts.audioIndex;
  // Its level for Boost and Night: measured once (in the background the first time).
  if (opts.audio) {
    src.gain = await loudness.gainFor(src).catch(() => null);
    if (src.gain == null) void loudness.ensure(src, session.serverToken);
    if (!sink.open()) return release(sid, null);
  }
  const device = await forwardable(src, session.serverToken, opts.device || null);
  if (!sink.open()) return release(sid, null);
  const args = (hw) => videoArgs(src, session.serverToken, offset, q, hw, opts.audio, codec, opts.buffer || 0, opts.sound == null ? 1 : opts.sound, device);
  pipeVideo(sink, sid, id, args(useHw), useHw && (() => args(false)));
}

// Codecs the Alder Lake-N iGPU decodes; anything else goes straight to software.
const VAAPI_CODECS = new Set(['h264', 'hevc', 'h265', 'vp9', 'av1', 'mpeg2video', 'vc1']);

// H.264 for the car: constrained baseline (what its WebAssembly decoder handles: I and
// P frames, no B), encoded by the iGPU's low-power engine (VDEnc; same quality as the
// "full" mode, less iGPU time, and it leaves the shader cores to Plex). Sizes are
// multiples of 16 because the car's decoder doesn't crop. A 1 s GOP; every keyframe is
// an IDR with SPS/PPS in front, so a car joining a party stream can start right away.
function h264Size(src, q) {
  const w = (QUALITY[q].width >> 4) << 4;
  return { w, h: Math.max(16, Math.round((w * src.height) / src.width / 16) * 16) };
}

const HW_DECODE = ['-hwaccel', 'vaapi', '-hwaccel_device', VAAPI_DEVICE, '-hwaccel_output_format', 'vaapi'];
const TONEMAP = 'tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709';

// What differs per codec: the device setup, the filters and the encoder.
function codecArgs(src, q, hw, codec) {
  const { width, bitrate } = QUALITY[codec === 'h264' ? q : Math.min(q, 720)];
  const rate = ['-b:v', bitrate, '-maxrate', bitrate, '-bufsize', bitrate, '-bf', '0'];
  if (codec === 'h264') {
    const { w, h } = h264Size(src, q);
    return {
      // A codec the iGPU can't decode: decode on the CPU, encode on the iGPU anyway.
      device: hw ? HW_DECODE : ['-init_hw_device', `vaapi=va:${VAAPI_DEVICE}`, '-filter_hw_device', 'va'],
      vf: hw ? [src.hdr && TONEMAP, `scale_vaapi=w=${w}:h=${h}:format=nv12`] : [`scale=${w}:${h}`, 'format=nv12', 'hwupload'],
      encode: ['-c:v', 'h264_vaapi', '-low_power', '1', '-profile:v', 'constrained_baseline', '-g', String(src.fps), ...rate],
    };
  }
  // On the GPU: decode, (tone-map HDR), and scale down before copying frames back to RAM.
  // Scaling 4K on the CPU is what makes software decode fall behind real time. Frames
  // are converted to the encoder's yuv420p on the GPU too, so the CPU only copies and
  // encodes what's kept (~10% less than doing it after).
  return {
    device: hw ? HW_DECODE : [],
    vf: hw ? [src.hdr && TONEMAP, `scale_vaapi=w=${width}:h=-2:format=yuv420p`, 'hwdownload', 'format=yuv420p']
      : [`scale=${width}:-2`, 'format=yuv420p'],
    encode: ['-c:v', 'mpeg1video', ...rate],
  };
}

// Sound a car hears over road noise: films are mixed for cinemas (wide dynamics, quiet
// dialogue), and folding 5.1 to stereo turns the centre (the dialogue) down 3 dB more.
// Folded with the centre at full level and the surrounds lower, then each title is brought
// to the same level (loudness.js measures it: a gain before the compressor), a compressor
// lifts quiet passages and a limiter keeps the peaks clean. Boost comes out near -14 LUFS,
// the level of the car's own music, whatever the film's own mix (The Batman, Top Gun and
// Toy Story within about 1.5 LU of it), true peak about -1 dBFS. No lookahead to
// speak of (5 ms), so it doesn't delay the start the way loudnorm or dynaudnorm would.
// Night: quiet passages near Boost's, the loud ones tamed, for quiet passengers.
// sound: 0 the film's own mix (no gain), 1 boost, 2 night.
const FOLD = loudness.FOLD;
const SOUND = {
  1: 'acompressor=threshold=-30dB:ratio=3:attack=20:release=300:makeup=6.5,alimiter=limit=0.8:attack=5:release=80:level=disabled',
  2: 'acompressor=threshold=-36dB:ratio=6:attack=10:release=250:makeup=10,alimiter=limit=0.8:attack=5:release=80:level=disabled',
};
// A title not measured yet: the gain a typical film needs (its median moment about -27).
const UNMEASURED_GAIN = 0;
function soundFilter(sound, gain) {
  if (!SOUND[sound]) return null;
  return `${FOLD},volume=${gain == null ? UNMEASURED_GAIN : gain}dB,${SOUND[sound]}`;
}
const soundOf = (v) => (v === '0' || v === '2' ? Number(v) : 1);

// buffer: seconds to send at once at the start (as fast as the iGPU encodes them), then
// real time, staying that far ahead: a car with that much in hand rides out a dead zone.
// 0: real time from the start (a Watch Party's live stream). sound: SOUND's key, or 0.
function videoArgs(src, token, offset, q, hw, audio = false, codec = 'mpeg1', buffer = 0, sound = 1, device = null) {
  const c = codecArgs(src, q, hw, codec);
  return [
    ...c.device,
    ...(buffer > 0 ? ['-readrate', '1', '-readrate_initial_burst', String(buffer)] : ['-re']),
    ...inputArgs(src, token, offset, device),
    '-map', '0:V:0', '-sn', '-dn', // capital V skips cover-art "video" streams
    ...(audio
      ? ['-map', src.audioIndex != null ? `0:${src.audioIndex}` : '0:a:0', ...(SOUND[sound] ? ['-af', soundFilter(sound, src.gain)] : []),
        '-c:a', 'mp2', '-b:a', '192k', '-ar', '44100', '-ac', '2']
      : ['-an']),
    // Frames are dropped to the output rate first, so nothing after works on extras.
    '-vf', [`fps=${src.fps}`, ...c.vf].filter(Boolean).join(','),
    ...c.encode,
    '-f', 'mpegts', '-muxdelay', '0.1', '-muxpreload', '0',
    // A buffered stream's timestamps are its place in the title, so after a break the car
    // carries on with a stream from where its data ends, on the same timeline.
    ...(buffer > 0 ? ['-output_ts_offset', offset.toFixed(3)] : []),
    '-',
  ];
}

// Sinks: where video goes. output(fn) calls fn with ffmpeg's stdout: a connection
// ffmpeg writes into itself, or 'pipe', and then each chunk is handed to write().

// The player's stream: an HTTP response whose connection becomes ffmpeg's stdout, so
// the video never passes through Node (relaying it cost ~1.4% of a core per car, a fifth
// of the stream). Its head is written by hand, without chunked encoding: the body is
// the raw stream, ended by closing. A slow car just blocks ffmpeg's writes.
function socketSink(res) {
  const socket = res.socket;
  let headed = false;
  return {
    open: () => !socket.destroyed,
    output(fn) {
      // Handing a socket to a child process pauses it; read it again, or Node never
      // sees the car leave (ffmpeg would, a write later, and look like a GPU failure).
      const go = () => { fn(socket); socket.resume(); };
      if (headed) return go();
      headed = true;
      socket.write('HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nCache-Control: no-store\r\n' +
        'X-Accel-Buffering: no\r\nConnection: close\r\n\r\n', go);
    },
    onClose: (fn) => res.on('close', fn),
    offClose: (fn) => res.off('close', fn),
    end: () => socket.destroy(),
  };
}

// Runs one ffmpeg into the sink. If it dies before sending anything and a fallback is
// given (GPU pipeline failed on this file), retry once with the software pipeline.
function pipeVideo(sink, sid, id, args, fallback) {
  sink.output((out) => {
    if (!sink.open()) return release(sid, null);
    const proc = runFfmpeg(`video ${id}`, args, out);
    watchVideo(proc, sink, sid, id, fallback);
  });
}
function watchVideo(proc, sink, sid, id, fallback) {
  const started = Date.now();
  slot(sid).video = proc;
  let sent = 0;
  if (proc.stdout) proc.stdout.on('data', (chunk) => { if (sink.open()) { sent += chunk.length; sink.write(chunk); } });
  const stop = () => kill(proc);
  sink.onClose(stop);
  proc.on('close', (code) => {
    release(sid, proc);
    sink.offClose(stop);
    // Writing into the connection itself, Node can't count what went out; a GPU failure
    // shows within a second or two, before ffmpeg has written a thing.
    const nothingSent = proc.stdout ? !sent : Date.now() - started < 5000;
    if (code !== 0 && nothingSent && fallback && !proc.stopping) {
      // A car that left at the same moment (a quick seek) may not have been noticed
      // yet: look again a moment later.
      return setTimeout(() => {
        const s = active.get(sid); // (slot() would leave an empty one behind)
        if (!sink.open() || (s && s.video)) return sink.end();
        console.log(`[stream] vaapi failed for id=${id}; retrying in software`);
        pipeVideo(sink, sid, id, fallback(), null);
      }, 250);
    }
    sink.end();
  });
}

// ---------- HTTP routes (mounted under /api, behind requireAuth) ----------

const scrobbled = new Set();

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    const status = [400, 404, 429].includes(e.status) ? e.status : 502;
    if (status === 502) console.error('[stream]', e.message);
    if (!res.headersSent) res.status(status).json({ error: status === 502 ? 'Plex request failed' : status === 429 ? 'Too many people are watching' : 'Not available' });
  });

const router = express.Router();

// The player's video, sound included: /api/video?id=&q=&codec=&offset=&sound=&audio=
// (sound: 0 the film's mix, 1 boost, 2 night; audio: a sound track's index).
router.get('/video', wrap(async (req, res) => {
  if (!auth.sameOrigin(req)) return res.status(403).json({ error: 'Bad origin' });
  if (!library.isKey(req.query.id)) return res.status(400).json({ error: 'Bad id' });
  const buffer = Math.min(60, Math.max(0, Math.round(Number(req.query.buffer) || 0)));
  await startVideo(socketSink(res), req.sid, req.session, req.query.id, qualityOf(req.query.q), req.query.offset,
    { codec: req.query.codec, audio: true, buffer, sound: soundOf(req.query.sound), audioIndex: /^\d{1,3}$/.test(req.query.audio || '') ? Number(req.query.audio) : null,
      device: plex.cleanDevice({ id: req.query.device, name: req.query.dname }, req.ip) });
}));

// Where the intro and the credits are (what Plex has analysed), in ms. Credits with a scene
// after them (a mid- or post-credits scene) are several markers; the last part is final.
// Plex calls a credits marker final when it found no more credits after it, even with a
// scene still to come (Spider-Man: Brand New Day), so final here is a part that runs to
// the end: Skip Credits on any other goes to the scene after it, not to the end.
//
// Plex finds the credits in each copy of a film on its own, and can miss a scene in one
// copy that it found in another (Brand New Day: one credits part to the end in the
// 1080p copy, the post-credits scene between two parts in the 4K one), or not have
// looked at a copy yet. A copy of the same length (within a few seconds: another
// release of the same cut) with more credits parts lends them, lined up on the end;
// one with an intro when this has none lends that, lined up on the start.
const FINAL_GAP = 20000;
const SAME_CUT = 5000;
function markersOf(list, duration, copies = []) {
  const of = (l, type) => (l || []).filter((k) => k.type === type);
  let intros = of(list, 'intro').map((k) => [k, 0]);
  let credits = of(list, 'credits').map((k) => [k, 0]);
  for (const c of copies) {
    const d = (c.Media && c.Media[0] && c.Media[0].duration) || c.duration;
    if (!duration || !d || Math.abs(duration - d) > SAME_CUT) continue;
    const ci = of(c.Marker, 'intro'), cc = of(c.Marker, 'credits');
    if (!intros.length && ci.length) intros = ci.map((k) => [k, 0]);
    if (cc.length > credits.length) credits = cc.map((k) => [k, duration - d]);
  }
  return [...intros, ...credits].sort((a, b) => a[0].startTimeOffset - b[0].startTimeOffset).map(([k, shift]) => {
    const start = Math.max(0, k.startTimeOffset + shift), end = Math.min(duration || Infinity, k.endTimeOffset + shift);
    const final = k.type === 'credits' && (duration ? duration - end < FINAL_GAP : !!k.final);
    return { type: k.type, start, end, ...(final ? { final: true } : {}) };
  });
}

// What the player needs before starting: title, duration, resume point, next episode.
router.get('/play/:id', wrap(async (req, res) => {
  if (!library.isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const src = await resolve(req.session, req.params.id, qualityOf(req.query.q));
  const m = src.item;
  const busy = streamsInUse(req.sid) >= MAX_STREAMS;
  let next = null;
  try { next = await library.nextEpisode(req.session.serverToken, m); } catch (e) { /* optional */ }
  // A movie started from the beginning (pre=1): the preroll to play first
  const preroll = req.query.pre === '1' ? await library.preroll(req.session.serverToken, m) : null;
  // Its sound's level, measured from now (in the background) if it hasn't been.
  const leveled = await loudness.done(src).catch(() => true);
  if (!leveled) void loudness.ensure(src, req.session.serverToken);
  res.json({
    ...library.slim(m),
    duration: src.duration,
    leveled,
    fps: src.fps,
    codecs: canvasCodecs,
    busy,
    next,
    preroll,
    audios: src.audios,
    subs: src.subs.map(({ id, title, selected, lang, forced }) => ({ id, title, selected, lang, forced })),
    markers: markersOf(m.Marker, src.duration, src.copies),
    preview: src.previews ? `/library/parts/${src.partId}/indexes/sd/` : null,
  });
}));

// Whether a sound track's level is measured yet: /api/leveled/:id?audio= -> { leveled }.
// The player asks while it plays a title measured for the first time, and restarts the
// stream (where it is) once, to play it at its level.
router.get('/leveled/:id', wrap(async (req, res) => {
  if (!library.isKey(req.params.id)) return res.status(400).json({ error: 'Bad id' });
  const src = await resolve(req.session, req.params.id, qualityOf(req.query.q));
  const audio = /^\d{1,3}$/.test(req.query.audio || '') ? Number(req.query.audio) : null;
  if (audio != null && src.audios.some((a) => a.id === audio)) src.audioIndex = audio;
  const leveled = await loudness.done(src).catch(() => true);
  if (!leveled) void loudness.ensure(src, req.session.serverToken);
  res.json({ leveled });
}));

// A text subtitle track as cues, [{ s, e, t }] (seconds, text): from its own file next to
// the video, or read out of the video by ffmpeg (once; kept an hour, the last 20).
const subCache = new Map();
router.get('/subs/:id', wrap(async (req, res) => {
  if (!library.isKey(req.params.id) || !/^\d{1,12}$/.test(req.query.stream || '')) return res.status(400).json({ error: 'Bad id' });
  const src = await resolve(req.session, req.params.id, qualityOf(req.query.q));
  const sub = src.subs.find((x) => String(x.id) === req.query.stream);
  if (!sub) return res.status(404).json({ error: 'Not found' });
  const key = `${src.partId}:${sub.id}`;
  let hit = subCache.get(key);
  if (!hit || Date.now() - hit.at > 3600000) {
    hit = { at: Date.now(), cues: readSubs(src, sub, req.session.serverToken) };
    subCache.set(key, hit);
    hit.cues.catch(() => subCache.delete(key));
    while (subCache.size > 20) subCache.delete(subCache.keys().next().value);
  }
  res.set('Cache-Control', 'private, max-age=3600');
  res.json(await hit.cues);
}));

function readSubs(src, sub, token) {
  const from = sub.key ? ['-i', plex.PLEX_URL + sub.key] : ['-i', src.url, '-map', `0:${sub.index}`];
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-headers', `X-Plex-Token: ${token}\r\n`, ...from, '-f', 'srt', '-'];
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => proc.kill('SIGKILL'), 120000);
    proc.on('error', reject);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`subtitles: ${err.trim().split('\n').pop() || code}`));
      resolve(parseSrt(out));
    });
  });
}

function parseSrt(text) {
  const t = (h, m, s, ms) => h * 3600 + m * 60 + Number(s) + ms / 1000;
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
    const m = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)[^\n]*\n([\s\S]*)/.exec(block);
    if (!m) continue;
    const words = m[9].replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').trim();
    if (words) cues.push({ s: t(+m[1], +m[2], m[3], +m[4]), e: t(+m[5], +m[6], m[7], +m[8]), t: words });
  }
  return cues;
}

// Client reports position so Plex's Continue Watching / watched state stay correct.
router.post('/progress', express.json({ limit: '4kb' }), wrap(async (req, res) => {
  const { id, state } = req.body || {};
  const device = plex.cleanDevice(req.body && req.body.device, req.ip); // reports as this viewer's own player
  const time = Math.round(Number(req.body && req.body.time) || 0);
  const duration = Math.round(Number(req.body && req.body.duration) || 0);
  if (!library.isKey(id) || !['playing', 'paused', 'stopped'].includes(state)) {
    return res.status(400).json({ error: 'Bad request' });
  }
  if (state === 'stopped') {
    const s = active.get(req.sid);
    if (s) kill(s.video);
  }
  const token = req.session.serverToken;
  const qs = new URLSearchParams({
    ratingKey: id, key: `/library/metadata/${id}`, state, time, duration,
    identifier: 'com.plexapp.plugins.library',
  });
  await plex.pms(`/:/timeline?${qs}`, token, { json: false, device });
  const sk = `${req.session.userId}:${id}`;
  if (duration && time / duration >= 0.9 && !scrobbled.has(sk)) {
    if (scrobbled.size > 5000) scrobbled.clear(); // only stops a double scrobble in one sitting
    scrobbled.add(sk);
    await plex.pms(`/:/scrobble?${new URLSearchParams({ key: id, identifier: 'com.plexapp.plugins.library' })}`, token, { json: false, device });
  } else if (duration && time / duration < 0.5) {
    scrobbled.delete(sk); // rewatching later should scrobble again
  }
  res.json({ ok: true });
}));

// What's streaming now (solo players; a Watch Party's streams are in broadcast.stats).
function nowPlaying() {
  return [...active.values()].filter((s) => s.video && !s.video.stopping && s.now && s.now.user !== 'Frunk party').map((s) => s.now);
}

function killAll() {
  for (const s of active.values()) kill(s.video);
}

module.exports = {
  router, killAll, nowPlaying, startVideo, resolve, qualityOf, codecOf, probe, MAX_STREAMS,
  canvasCodecs: () => canvasCodecs,
  _test: { markersOf, pickSource, videoArgs, h264Size, outputFps, streamsInUse, parseSrt, forwardable },
};
