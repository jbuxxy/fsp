// Each sound track's level, so Boost and Night play every title at about the same level:
// a quiet mix like The Batman's and a loud one like Toy Story's both come out near -14
// LUFS, the level of the car's own music. The level is the median of the track's
// short-term loudness (EBU R128, 3 s windows, silence left out, after the stereo fold):
// a typical moment, mostly dialogue. Not the integrated loudness, which the loud scenes
// decide: The Batman's is -20.7, its median -34.3, and it's the dialogue that's too quiet. Measured once per file and sound track, the whole track read at
// ~50x real time (2-4 minutes for a film, one at a time, at low priority), and kept in
// the database; a title is measured the first time it's opened.
const { spawn } = require('child_process');
const store = require('./store');

// The gain before the compressors brings every title's median to this, so the compressors
// see the same input whatever the mix (The Batman -34.3, Top Gun -27.1, Toy Story -21.6
// all start from -27). Where each mode then ends up is stream.js's SOUND level.
const TARGET = -27;
const MAX_UP = 15; // dB: nothing louder than this from a near-silent track
const MAX_DOWN = -10;

const known = new Map(); // key -> median LUFS, or null (couldn't be measured)
const running = new Map(); // key -> promise of it
const queue = [];
let busy = false;

const keyOf = (src) => `${src.partId}:${src.audioIndex == null ? 'a' : src.audioIndex}`;

/** The pre-compressor gain in dB for this source's sound, or null when not measured yet. */
async function gainFor(src) {
  return gainOf(await lookup(keyOf(src)));
}
/** Whether its sound has been measured (or tried: one that can't be is played as typical). */
async function done(src) {
  return (await lookup(keyOf(src))) !== undefined;
}
const gainOf = (lufs) => (lufs == null ? null : Math.round(Math.min(MAX_UP, Math.max(MAX_DOWN, TARGET - lufs)) * 10) / 10);

async function lookup(key) {
  if (known.has(key)) return known.get(key);
  const { rows } = await store.db().query('SELECT lufs FROM loudness WHERE key = $1', [key]);
  if (!rows.length) return undefined;
  known.set(key, rows[0].lufs);
  return rows[0].lufs;
}

/** Measures the source's sound track unless it's known or under way; resolves to its LUFS. */
async function ensure(src, token) {
  const key = keyOf(src);
  const have = await lookup(key);
  if (have !== undefined) return have;
  if (running.has(key)) return running.get(key);
  const p = new Promise((resolve) => queue.push({ key, src, token, resolve }));
  running.set(key, p);
  next();
  return p;
}

function next() {
  if (busy || !queue.length) return;
  busy = true;
  const job = queue.shift();
  const t0 = Date.now();
  measure(job.src, job.token).then(async (lufs) => {
    known.set(job.key, lufs);
    console.log(`[loudness] ${job.key}: ${lufs == null ? "couldn't measure" : `${lufs} LUFS`} in ${Math.round((Date.now() - t0) / 1000)} s`);
    try {
      await store.db().query('INSERT INTO loudness (key, lufs, at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET lufs = $2, at = $3', [job.key, lufs, Date.now()]);
    } catch (e) { console.error(`[loudness] couldn't save ${job.key}: ${e.message}`); }
    job.resolve(lufs);
  }).finally(() => {
    running.delete(job.key);
    busy = false;
    next();
  });
}

// The whole track, sound only: its short-term loudness ten times a second, on stdout.
function measure(src, token) {
  return new Promise((resolve) => {
    const args = [
      '-n', '15', 'ffmpeg', '-hide_banner', '-nostats', '-nostdin', '-loglevel', 'error',
      '-headers', `X-Plex-Token: ${token}\r\n`,
      '-i', src.url,
      '-map', src.audioIndex != null ? `0:${src.audioIndex}` : '0:a:0', '-vn', '-sn', '-dn',
      '-af', `${FOLD},ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.S:file=-`, '-f', 'null', '-',
    ];
    const proc = spawn('nice', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const levels = [];
    let partial = '';
    proc.stdout.on('data', (d) => {
      const lines = (partial + d).split('\n');
      partial = lines.pop();
      for (const l of lines) {
        const m = /^lavfi\.r128\.S=(-?[\d.]+)/.exec(l);
        if (m && Number(m[1]) > -60) levels.push(Number(m[1])); // not silence
      }
    });
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => resolve(code === 0 ? medianOf(levels) : null));
  });
}
// A minute of sound or more, or it's no measure of the title.
function medianOf(levels) {
  if (levels.length < 600) return null;
  levels.sort((a, b) => a - b);
  return Math.round(levels[levels.length >> 1] * 10) / 10;
}

// The same fold the stream uses (stream.js), so the level measured is the level played.
const FOLD = 'aresample=ochl=stereo:clev=1:slev=0.5';

module.exports = { gainFor, done, ensure, keyOf, FOLD, TARGET, _test: { gainOf, medianOf } };
