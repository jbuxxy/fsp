// MPEG-TS packets like ffmpeg's video output, for the stand-in ffmpeg and the tests:
// each frame is one PES start packet (a PTS, and an SPS in front when it's a keyframe)
// and some continuation packets.
const TS = 188;
const FPS = 24;

function ptsBytes(seconds) {
  const pts = Math.round(seconds * 90000);
  return [
    0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1),
    (pts >> 22) & 0xff,
    (((pts >> 15) & 0x7f) << 1) | 1,
    (pts >> 7) & 0xff,
    ((pts & 0x7f) << 1) | 1,
  ];
}

// Frame n: keyframes every FPS frames (a 1 s GOP, as FSP asks ffmpeg for).
function frame(n, { continuation = 3 } = {}) {
  const start = Buffer.alloc(TS, 0xff);
  start.set([0x47, 0x41, 0x00, 0x10]); // sync, PUSI + PID 0x100, payload only
  start.set([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05, ...ptsBytes(n / FPS)], 4);
  const body = n % FPS === 0 ? [0, 0, 0, 1, 0x67, 0x42] : [0, 0, 0, 1, 0x41, 0x9a]; // SPS (7) or a P-slice (1)
  start.set(body, 4 + 14);
  const rest = [];
  for (let i = 0; i < continuation; i++) {
    const p = Buffer.alloc(TS, 0xaa);
    p.set([0x47, 0x01, 0x00, 0x10 | ((i + 1) & 0x0f)]);
    rest.push(p);
  }
  return Buffer.concat([start, ...rest]);
}

module.exports = { TS, FPS, frame };
