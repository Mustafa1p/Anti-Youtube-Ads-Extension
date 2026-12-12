// Deterministic, dependency-free generator for the extension's toolbar icons.
// Original artwork: a dark rounded tile, a neon ring and a play mark.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { extension } = require("./project.cjs");

const SIZES = [16, 32, 48, 128];
const SAMPLES = 4; // 4x4 supersampling per pixel for smooth edges.

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0; // no filter
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

const hex = (value) =>
  [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
const TILE_TOP = hex("#2b0c17");
const TILE_BOTTOM = hex("#0b080c");
const RING = hex("#ff475d");
const PLAY = hex("#fff1f2");

function insideRoundedSquare(x, y, radius) {
  const cx = Math.min(Math.max(x, radius), 1 - radius);
  const cy = Math.min(Math.max(y, radius), 1 - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}
function insideTriangle(x, y, [a, b, c]) {
  const sign = (p, q, r) =>
    (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const point = [x, y];
  const d1 = sign(point, a, b);
  const d2 = sign(point, b, c);
  const d3 = sign(point, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}
// Returns straight (non-premultiplied) RGBA for one sample point in 0..1 space.
function sample(x, y) {
  if (!insideRoundedSquare(x, y, 0.22)) return [0, 0, 0, 0];
  const t = (x + y) / 2;
  let color = TILE_TOP.map((top, i) => top + (TILE_BOTTOM[i] - top) * t);
  const distance = Math.hypot(x - 0.5, y - 0.5);
  if (distance <= 0.37 && distance >= 0.29) color = RING;
  if (
    insideTriangle(x, y, [
      [0.43, 0.35],
      [0.43, 0.65],
      [0.67, 0.5]
    ])
  )
    color = PLAY;
  return [...color, 255];
}
function render(size) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0, 0];
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const [r, g, b, a] = sample(
            (px + (sx + 0.5) / SAMPLES) / size,
            (py + (sy + 0.5) / SAMPLES) / size
          );
          // Accumulate premultiplied color so transparent samples do not darken edges.
          sum[0] += (r * a) / 255;
          sum[1] += (g * a) / 255;
          sum[2] += (b * a) / 255;
          sum[3] += a;
        }
      }
      const count = SAMPLES * SAMPLES;
      const alpha = sum[3] / count;
      const offset = (py * size + px) * 4;
      for (let i = 0; i < 3; i++)
        pixels[offset + i] = alpha
          ? Math.round(((sum[i] / count) * 255) / alpha)
          : 0;
      pixels[offset + 3] = Math.round(alpha);
    }
  }
  return encodePng(size, pixels);
}

const directory = path.join(extension, "icons");
fs.mkdirSync(directory, { recursive: true });
for (const size of SIZES) {
  fs.writeFileSync(path.join(directory, `icon-${size}.png`), render(size));
}
console.log(`Generated ${SIZES.length} icons in extension/icons`);
