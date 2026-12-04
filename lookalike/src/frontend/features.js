// What "looks alike" means here: two small vectors per photo, computed from
// a 32×32 copy of it in OKLab (a colour space where distance is close to
// how different colours look).
//
//   palette  vector(64): how much of the picture is each colour. 8 bins of
//            grey by lightness, then 14 hues × dark/light × muted/vivid,
//            hues shared softly between neighbouring bins. Square-rooted
//            and normalised, so cosine distance compares proportions.
//   layout   48 numbers: the average colour of each cell of a 4×4 grid
//            (sky at the top, a dark foreground…).
//   sig      vector(112): palette and layout together. "More like this"
//            and the duplicate finder search on it; colour search uses
//            palette alone.
export const PALETTE = 64;
export const SIG = 112;
const HUES = 14;
const GREYS = 8;
const LAYOUT_WEIGHT = 0.75;

const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
export function oklab(r8, g8, b8) {
  const r = LIN[r8], g = LIN[g8], b = LIN[b8];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

// add one pixel to a palette histogram; returns the bin it mostly landed in
function bin(hist, L, a, b, w = 1) {
  const C = Math.hypot(a, b);
  if (C < 0.035) {
    const i = Math.min(GREYS - 1, Math.max(0, Math.floor(L * GREYS)));
    hist[i] += w;
    return i;
  }
  const lIdx = L < 0.6 ? 0 : 1;
  const cIdx = C < 0.1 ? 0 : 1;
  let h = Math.atan2(b, a) / (2 * Math.PI);
  if (h < 0) h += 1;
  const pos = h * HUES;
  const h0 = Math.floor(pos) % HUES;
  const h1 = (h0 + 1) % HUES;
  const f = pos - Math.floor(pos);
  const at = (hue) => GREYS + (hue * 2 + lIdx) * 2 + cIdx;
  hist[at(h0)] += w * (1 - f);
  hist[at(h1)] += w * f;
  return f < 0.5 ? at(h0) : at(h1);
}

function normalise(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}
const finish = (hist) => normalise(Array.from(hist, Math.sqrt));
const hex = (r, g, b) => '#' + [r, g, b].map((x) => Math.round(x).toString(16).padStart(2, '0')).join('');

// rgba: 32×32 ImageData.data
export function signature(rgba, size = 32) {
  const hist = new Float64Array(PALETTE);
  const sw = Array.from({ length: PALETTE }, () => [0, 0, 0, 0]); // r, g, b, n per bin
  const cells = Array.from({ length: 16 }, () => [0, 0, 0, 0]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      const [L, A, B] = oklab(r, g, b);
      const k = bin(hist, L, A, B);
      const s = sw[k];
      s[0] += r; s[1] += g; s[2] += b; s[3]++;
      const c = cells[((y * 4) / size | 0) * 4 + ((x * 4) / size | 0)];
      c[0] += L; c[1] += A; c[2] += B; c[3]++;
    }
  }
  const palette = finish(hist);
  const layout = normalise(cells.flatMap(([L, A, B, n]) => [L / n - 0.5, (A / n) * 4, (B / n) * 4]));
  const sig = normalise([...palette, ...layout.map((x) => x * LAYOUT_WEIGHT)]);
  // the main colours, for show: the biggest bins over 4% of the picture
  const total = size * size;
  const swatches = sw
    .map(([r, g, b, n]) => ({ n, c: n ? hex(r / n, g / n, b / n) : '' }))
    .filter((s) => s.n / total > 0.04)
    .sort((p, q) => q.n - p.n)
    .slice(0, 6)
    .map((s) => s.c);
  return { palette, sig, swatches };
}

// the palette vector of a picture that is all one colour: search with it
// and the photos with the most of that colour come first
export function colourQuery(hexColour) {
  const n = parseInt(hexColour.slice(1), 16);
  const hist = new Float64Array(PALETTE);
  const [L, A, B] = oklab((n >> 16) & 255, (n >> 8) & 255, n & 255);
  bin(hist, L, A, B);
  return finish(hist);
}

export const vec = (v) => '[' + v.map((x) => +x.toFixed(5)).join(',') + ']';
