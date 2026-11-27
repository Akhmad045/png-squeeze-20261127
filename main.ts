// png-squeeze-01-run-20261127: lossless PNG squeezer for 1280x720 screenshots.
// Pipeline: decode -> analyse -> colour-type/palette forms -> per-row filter screen
// (fixed-0 / brute-force with zlib cost; palette forms fixed-0 only) -> custom
// optimal-parsing DEFLATE ("zopt", zopfli-style: hash-chain matching with the
// cheapest distance per match length, DP optimal parse, iterated Huffman lengths
// keeping the best round, fixed-vs-dynamic-vs-stored per block), keeping the
// smaller of the custom stream and zlib level 9 per instance. zopt runs on the
// brute candidate within 5% of the screening winner and on a small (<=1 MiB)
// fixed-filter winner. v3: deep hash chains for the screening winner on small
// data (palette <=1 MiB: depth 1024; grey <=1 MiB: depth 512) — deep chains find
// far-down matches depth 64 misses (i005 fixed-0: -4.1% at depth 64, +9.8% at
// 1024). Other candidates and big data run at depth 64. Node built-ins only, no
// network, no clock, no randomness: the same input always writes the same bytes.
// MIT License.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ---------------- PNG codec: decode, CRC, chunk writer, filters ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    v.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    v.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(left, up, upLeft) {
  const p = left + up - upLeft;
  const pl = Math.abs(p - left), pu = Math.abs(p - up), pul = Math.abs(p - upLeft);
  if (pl <= pu && pl <= pul) return left;
  if (pu <= pul) return up;
  return upLeft;
}

/** Unfilter one row of `filter` type into `out` (bpp bytes per pixel). */
function unfilterRow(filter, row, prev, bpp, out) {
  const n = row.length;
  if (filter === 0) { out.set(row); return; }
  if (filter === 1) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
  } else if (filter === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + (prev ? prev[i] : 0)) & 0xff;
  } else if (filter === 3) {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? out[i - bpp] : 0, u = prev ? prev[i] : 0;
      out[i] = (row[i] + ((l + u) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? out[i - bpp] : 0, u = prev ? prev[i] : 0;
      const ul = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (row[i] + paeth(l, u, ul)) & 0xff;
    }
  }
}

/** Decode a bit-depth-8 non-interlaced PNG to {width, height, rgba}. */
function decodePng(bytes) {
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const total = idat.reduce((a, d) => a + d.length, 0);
  const z = new Uint8Array(total);
  let off = 0;
  for (const d of idat) { z.set(d, off); off += d.length; }
  const raw = inflateSync(z);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const rowBuf = new Uint8Array(stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(f, row, prev, ch, rowBuf);
    prev = rowBuf.slice();
    const dst = y * width * 4;
    if (colourType === 6) rgba.set(rowBuf, dst);
    else if (colourType === 2) {
      for (let x = 0, s = 0; x < width; x++, s += 3) {
        rgba[dst + x * 4] = rowBuf[s]; rgba[dst + x * 4 + 1] = rowBuf[s + 1];
        rgba[dst + x * 4 + 2] = rowBuf[s + 2]; rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = rowBuf[x];
        rgba[dst + x * 4] = g; rgba[dst + x * 4 + 1] = g; rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = trns && g === trns[1] ? 0 : 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0; x < width; x++, s += 2) {
        const g = rowBuf[s];
        rgba[dst + x * 4] = g; rgba[dst + x * 4 + 1] = g; rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = rowBuf[s + 1];
      }
    } else if (colourType === 3) {
      for (let x = 0; x < width; x++) {
        const i = rowBuf[x] * 3;
        rgba[dst + x * 4] = plte[i]; rgba[dst + x * 4 + 1] = plte[i + 1];
        rgba[dst + x * 4 + 2] = plte[i + 2];
        rgba[dst + x * 4 + 3] = trns && rowBuf[x] < trns.length ? trns[rowBuf[x]] : 255;
      }
    }
  }
  return { width, height, rgba };
}

/** Filter one row (filter type t) from cur/prev samples into out. */
function filterRow(t, cur, prev, bpp, out) {
  const n = cur.length;
  if (t === 0) { out.set(cur); return; }
  if (t === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (t === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev ? prev[i] : 0)) & 0xff;
  } else if (t === 3) {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? cur[i - bpp] : 0, u = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((l + u) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const l = i >= bpp ? cur[i - bpp] : 0, u = prev ? prev[i] : 0;
      const ul = i >= bpp && prev ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(l, u, ul)) & 0xff;
    }
  }
}

/** Sum of absolute values of signed bytes (PNG spec 12.8 minimum-sum heuristic). */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

/* ---------------- Image analysis and colour-type / palette forms ---------------- */

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: -1 };
  });
  if (colours) {
    // first-appearance order: scan again, cheap for <=256 colours.
    const pos = new Map(colours.map((c, i) => [c.word, i]));
    const seen = new Uint8Array(colours.length);
    let next = 0;
    for (let i = 0; i < n && next < colours.length; i++) {
      const j = pos.get(u32[i]);
      if (j !== undefined && !seen[j]) { seen[j] = 1; colours[j].first = next++; }
    }
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

/**
 * Palette order: transparent entries first (by alpha), then by `order`:
 * count (most used first), luminance, first (first appearance), smooth (greedy
 * nearest-neighbour walk in RGB space from the most common colour, which keeps
 * neighbouring pixels' indices close and filters cheap).
 */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const rest = [...colours].filter((c) => c.rgba[3] === 255);
  const trans = [...colours].filter((c) => c.rgba[3] !== 255)
    .sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count || x.word - y.word);
  if (order === 'count') rest.sort((x, y) => y.count - x.count || x.word - y.word);
  else if (order === 'luminance') rest.sort((x, y) => lum(x) - lum(y) || x.word - y.word);
  else if (order === 'first') rest.sort((x, y) => x.first - y.first);
  else if (order === 'smooth') {
    rest.sort((x, y) => y.count - x.count);
    const used = new Uint8Array(rest.length);
    const out = [];
    let cur = 0;
    used[0] = 1; out.push(rest[0]);
    for (let k = 1; k < rest.length; k++) {
      let best = -1, bd = Infinity;
      const c = out[out.length - 1].rgba;
      for (let j = 0; j < rest.length; j++) {
        if (used[j]) continue;
        const r = rest[j].rgba;
        const d = (r[0] - c[0]) ** 2 + (r[1] - c[1]) ** 2 + (r[2] - c[2]) ** 2
          - Math.min(2000, rest[j].count); // small bonus for frequent colours
        if (d < bd) { bd = d; best = j; }
      }
      used[best] = 1; out.push(rest[best]);
    }
    return [...trans, ...out];
  }
  return [...trans, ...rest];
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS_CHANNELS = [0, 'brute']; // v3: fixed 1-4 / minsum / pairs never win a final; brute dominates them

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first', 'smooth']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: [0], // v3: palette minsum never wins (fixed-0 dominates on flat images)
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: FILTERS_CHANNELS,
  });
  return forms;
}

/* ---------------- Filter screening ---------------- */

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

/** Filter `samples` by `choice` into a fresh raw buffer (rows behind filter bytes). */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1); row[0] = t; return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * Screen one form's filter choices with a single pass over the rows: the five
 * trial filters are computed once per row and shared by every choice (fixed,
 * minimum-sum, fewest-pairs, brute force). Returns the form's candidates.
 */
function screenForm(form, width, height) {
  const stride = width * form.bpp;
  const needAllTrials = form.filters.includes('minsum') || form.filters.includes('pairs') || form.filters.includes('brute');
  const fixedNeeded = form.filters.filter((c) => typeof c === 'number');
  const trials = Array.from({ length: 5 }, () => null);
  for (const t of (needAllTrials ? [0, 1, 2, 3, 4] : fixedNeeded)) trials[t] = new Uint8Array(height * (stride + 1));
  const trialRow = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1); row[0] = t; return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const minsumRaw = form.filters.includes('minsum') ? new Uint8Array(height * (stride + 1)) : null;
  const pairsRaw = form.filters.includes('pairs') ? new Uint8Array(height * (stride + 1)) : null;
  const bruteRaw = form.filters.includes('brute') ? new Uint8Array(height * (stride + 1)) : null;
  for (let y = 0; y < height; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) {
      if (trials[t] === null && minsumRaw === null && pairsRaw === null && bruteRaw === null) continue;
      filterRow(t, cur, prev, form.bpp, trialRow[t].subarray(1));
      if (trials[t] !== null) trials[t].set(trialRow[t], at);
    }
    if (minsumRaw !== null) {
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = signedSum(trialRow[t].subarray(1));
        if (cost < best) { best = cost; type = t; }
      }
      minsumRaw.set(trialRow[type], at);
    }
    if (pairsRaw !== null) {
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = pairsOf(trialRow[t].subarray(1), seen, ++stamp);
        if (cost < best) { best = cost; type = t; }
      }
      pairsRaw.set(trialRow[type], at);
    }
    if (bruteRaw !== null) {
      const before = bruteRaw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = deflateSync(trialRow[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; type = t; }
      }
      bruteRaw.set(trialRow[type], at);
    }
  }
  const raws = new Map();
  for (let t = 0; t < 5; t++) if (trials[t] !== null) raws.set(t, trials[t]);
  if (minsumRaw !== null) raws.set('minsum', minsumRaw);
  if (pairsRaw !== null) raws.set('pairs', pairsRaw);
  if (bruteRaw !== null) raws.set('brute', bruteRaw);
  const out = [];
  for (const choice of form.filters) {
    const data = raws.get(choice);
    const zlib = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    out.push({ form, choice, data, bytes: zlib.length + chunkBytes(form), z9stream: zlib });
  }
  return out;
}

/** Screen every form x filter choice at zlib level 9; return candidates sorted by bytes. */
function screenCandidates(rgba, width, height) {
  const out = [];
  for (const form of formsOf(rgba)) out.push(...screenForm(form, width, height));
  out.sort((a, b) => a.bytes - b.bytes);
  return out;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/* ---------------- Custom DEFLATE ("zopt"): optimal parsing, iterated Huffman ---------------- */

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenSymbol(len) {
  if (len === 258) return [285, 0];
  for (let i = 0; i < 28; i++) {
    const max = LEN_BASE[i] + (LEN_EXTRA[i] === 0 ? 0 : (1 << LEN_EXTRA[i]) - 1);
    if (len <= max) return [257 + i, len - LEN_BASE[i]];
  }
  return [285, 0];
}
function distSymbol(dist) {
  for (let i = 0; i < 30; i++) {
    const max = DIST_BASE[i] + (DIST_EXTRA[i] === 0 ? 0 : (1 << DIST_EXTRA[i]) - 1);
    if (dist <= max) return [i, dist - DIST_BASE[i]];
  }
  return [29, dist - DIST_BASE[29]];
}

/**
 * Length-limited Huffman code lengths (max `maxLen` bits), forming a complete
 * code (Kraft sum exactly 1, or a single length-1 code). Method: optimal
 * Huffman tree, cap over-long codes at maxLen, then repair the Kraft sum
 * exactly with integer arithmetic (all lengths <= maxLen, so the scaled Kraft
 * sum is an integer): lengthen the rarest codes while oversubscribed, shorten
 * the most frequent fitting codes while undersubscribed.
 */
function lengthLimitedLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const idx = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) idx.push(i);
  const m = idx.length;
  if (m === 0) return lengths;
  if (m === 1) { lengths[idx[0]] = 1; return lengths; }
  // Optimal Huffman tree (small alphabet: linear-scan priority queue).
  const nodes = idx.map((i) => ({ w: freqs[i], sym: i, left: null, right: null }));
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.w - b.w);
    const a = nodes.shift(), b = nodes.shift();
    nodes.push({ w: a.w + b.w, sym: -1, left: a, right: b });
  }
  const depths = new Uint8Array(n);
  (function walk(node, d) {
    if (node.sym >= 0) { depths[node.sym] = d; return; }
    walk(node.left, d + 1); walk(node.right, d + 1);
  })(nodes[0], 0);
  for (const i of idx) lengths[i] = Math.min(depths[i], maxLen);
  const SCALE = 1 << maxLen;
  const contrib = (l) => 1 << (maxLen - l);
  let K = 0;
  for (const i of idx) K += contrib(lengths[i]);
  // Oversubscribed: lengthen the rarest codes that still have room.
  const byRare = [...idx].sort((a, b) => freqs[a] - freqs[b] || lengths[b] - lengths[a]);
  while (K > SCALE) {
    let pick = -1;
    for (const i of byRare) if (lengths[i] < maxLen) { pick = i; break; }
    if (pick === -1) break; // unreachable: all at maxLen implies K <= m < SCALE
    K -= contrib(lengths[pick] + 1);
    lengths[pick]++;
  }
  // Undersubscribed: shorten the most frequent codes whose step fits the deficit.
  while (K < SCALE) {
    const D = SCALE - K;
    let pick = -1, pickDelta = 0;
    for (const i of idx) {
      const l = lengths[i];
      if (l <= 1) continue;
      const delta = contrib(l);
      if (delta <= D && (pick === -1 || freqs[i] > freqs[pick]
        || (freqs[i] === freqs[pick] && l > lengths[pick]))) { pick = i; pickDelta = delta; }
    }
    if (pick === -1) break; // unreachable: the longest code always fits the dyadic deficit
    lengths[pick]--;
    K += pickDelta;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths (codes are MSB-first values). */
function canonicalCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const next = new Array(maxLen + 1).fill(0);
  for (let b = 1; b <= maxLen; b++) next[b] = (next[b - 1] + blCount[b - 1]) << 1;
  const codes = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) codes[i] = next[lengths[i]]++;
  return codes;
}

const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0; this.bitBuf = 0; this.bitCnt = 0;
  }
  grow(need) {
    if (this.pos + need + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + need + 65536));
      nb.set(this.buf.subarray(0, this.pos)); this.buf = nb;
    }
  }
  write(value, count) {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.grow(1); this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8; this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes go out MSB-first; reverse them and write LSB-first.
    let r = 0;
    for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
    this.write(r, len);
  }
  align() {
    if (this.bitCnt > 0) { this.grow(1); this.buf[this.pos++] = this.bitBuf & 0xff; this.bitBuf = 0; this.bitCnt = 0; }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

/** RLE-encode a code-length sequence into [symbol, extra] items. */
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    if (v === 0) {
      let j = i;
      while (j < lengths.length && lengths[j] === 0) j++;
      let run = j - i;
      while (run >= 11) { const t = Math.min(run, 138); out.push([18, t]); run -= t; }
      if (run >= 3) { out.push([17, run]); run = 0; }
      for (; run > 0; run--) out.push([0, 0]);
      i = j;
    } else {
      let j = i + 1;
      while (j < lengths.length && lengths[j] === v) j++;
      let run = j - i;
      out.push([v, 0]); run--;
      while (run >= 3) { const t = Math.min(run, 6); out.push([16, t]); run -= t; }
      for (; run > 0; run--) out.push([v, 0]);
      i = j;
    }
  }
  return out;
}

/** Hash-chain longest-match search for one block; returns bestLen/bestDist per position. */
let CHAIN_DEPTH = 64;
let NICE_LEN = 128;

// Candidate lengths the DP considers. For each, dmin[k] is the smallest distance
// at which a match of at least CAND_LENS[k] bytes exists (0 = none). The hash
// chain is walked nearest-first, so the first candidate reaching a threshold
// sets its minimum distance; thresholds fill as a prefix, O(1) amortised.
const CAND_LENS = [3, 4, 5, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 258];

function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  const dmin = new Uint16Array(CAND_LENS.length * n);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
    let cand = head[h];
    let len = 0, dist = 0, d = 0, filled = 0;
    const maxLen = Math.min(258, n - i);
    const base = CAND_LENS.length * i;
    while (cand >= 0 && d < CHAIN_DEPTH) {
      const distC = i - cand;
      if (distC > 32768) break;
      if (len > 0 && len < maxLen && data[cand + len] !== data[i + len]) { cand = prev[cand]; d++; continue; }
      let l = 0;
      while (l < maxLen && data[cand + l] === data[i + l]) l++;
      while (filled < CAND_LENS.length && CAND_LENS[filled] <= l) { dmin[base + filled] = distC; filled++; }
      if (l > len) {
        len = l; dist = distC;
        if (l >= 258 || l >= NICE_LEN) break;
      }
      cand = prev[cand]; d++;
    }
    bestLen[i] = len; bestDist[i] = dist;
    prev[i] = head[h]; head[h] = i;
  }
  return { bestLen, bestDist, dmin };
}

/** Lazy-matching tokenization from precomputed matches. Tokens: {lit} or {len, dist}. */
function lazyTokenize(data, bestLen, bestDist) {
  const toks = [];
  let i = 0;
  const n = data.length;
  while (i < n) {
    const l1 = bestLen[i];
    if (l1 >= 3) {
      const l2 = i + 1 < n ? bestLen[i + 1] : 0;
      if (l2 > l1) { toks.push({ lit: data[i] }); i++; continue; }
      toks.push({ len: l1, dist: bestDist[i] }); i += l1;
    } else { toks.push({ lit: data[i] }); i++; }
  }
  return toks;
}

function tokenFrequencies(toks) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (const t of toks) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else { litFreq[lenSymbol(t.len)[0]]++; distFreq[distSymbol(t.dist)[0]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

const DP_CANDS = [3, 4, 5, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192];

/** Optimal-parse DP with the given code lengths; returns the token stream. */
function dpParse(data, bestLen, bestDist, litLen, distLen, dmin) {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) { const s = lenSymbol(l); lenCost[l] = litLen[s[0]] + LEN_EXTRA[s[0] - 257]; }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) { const s = distSymbol(d); distCost[d] = distLen[s[0]] + DIST_EXTRA[s[0]]; }
  const cost = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1);
  const mlen = new Int16Array(n + 1);
  const mdist = new Int32Array(n + 1);
  cost[0] = 0;
  // For each candidate length, the cheapest distance achieving at least it.
  // The DP tries every length with its own best distance, plus the single
  // longest match at its own distance as the exact-length fallback.
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lc = ci + litLen[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; from[i + 1] = i; mlen[i + 1] = 0; }
    if (dmin) {
      const base = CAND_LENS.length * i;
      for (let k = 0; k < DP_CANDS.length; k++) {
        const D = dmin[base + k];
        if (D === 0) continue;
        const l = DP_CANDS[k];
        const c = ci + lenCost[l] + distCost[D];
        if (c < cost[i + l]) { cost[i + l] = c; from[i + l] = i; mlen[i + l] = l; mdist[i + l] = D; }
      }
    }
    const L = bestLen[i];
    if (L >= 3 && L !== 192 && L !== 128 && L !== 96 && L !== 64 && L !== 48 && L !== 32 && L !== 24 && L !== 16 && L !== 12 && L !== 8 && L !== 6 && L !== 5 && L !== 4 && L !== 3) {
      const c = ci + lenCost[L] + distCost[bestDist[i]];
      if (c < cost[i + L]) { cost[i + L] = c; from[i + L] = i; mlen[i + L] = L; mdist[i + L] = bestDist[i]; }
    }
  }
  const toks = [];
  let i = n;
  while (i > 0) {
    const f = from[i];
    if (mlen[i] === 0) toks.push({ lit: data[f] });
    else toks.push({ len: mlen[i], dist: mdist[i] });
    i = f;
  }
  toks.reverse();
  return toks;
}

/** Write one token stream with the given code lengths/codes into bw (no block header). */
function writeTokens(bw, toks, litLen, litCode, distLen, distCode) {
  for (const t of toks) {
    if (t.lit !== undefined) bw.writeCode(litCode[t.lit], litLen[t.lit]);
    else {
      const ls = lenSymbol(t.len);
      bw.writeCode(litCode[ls[0]], litLen[ls[0]]);
      // Extra bits are always written when the symbol has them, even for value 0.
      if (LEN_EXTRA[ls[0] - 257] > 0) bw.write(ls[1], LEN_EXTRA[ls[0] - 257]);
      const ds = distSymbol(t.dist);
      bw.writeCode(distCode[ds[0]], distLen[ds[0]]);
      if (DIST_EXTRA[ds[0]] > 0) bw.write(ds[1], DIST_EXTRA[ds[0]]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

/** Encode one block (dynamic Huffman) into a BitWriter (not byte-aligned). */
function encodeDynamicBlock(bw, toks, isLast) {
  const { litFreq, distFreq } = tokenFrequencies(toks);
  const litLen = lengthLimitedLengths(litFreq, 15);
  const distLen = lengthLimitedLengths(distFreq, 15);
  // Trim trailing zero lengths: HLIT >= 257 codes, HDIST >= 1 code.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const allLens = [];
  for (let i = 0; i < hlit; i++) allLens.push(litLen[i]);
  for (let i = 0; i < hdist; i++) allLens.push(distLen[i]);
  const rle = rleLengths(allLens);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = lengthLimitedLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2); // dynamic
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CL_ORDER[k]], 3);
  const clCode = canonicalCodes(clLen);
  for (const [s, extra] of rle) {
    bw.writeCode(clCode[s], clLen[s]);
    if (s === 16) bw.write(extra - 3, 2);
    else if (s === 17) bw.write(extra - 3, 3);
    else if (s === 18) bw.write(extra - 11, 7);
  }
  writeTokens(bw, toks, litLen, canonicalCodes(litLen), distLen, canonicalCodes(distLen));
}

/** Encode one block with fixed Huffman into a BitWriter (not byte-aligned). */
function encodeFixedBlock(bw, toks, isLast) {
  bw.write(isLast ? 1 : 0, 1);
  bw.write(1, 2); // fixed
  writeTokens(bw, toks, FIXED_LIT_LEN, canonicalCodes(FIXED_LIT_LEN), FIXED_DIST_LEN, canonicalCodes(FIXED_DIST_LEN));
}

/** Bit length of a BitWriter's content so far. */
function bitLength(bw) { return bw.pos * 8 + bw.bitCnt; }

/** Append one BitWriter's bits into another. */
function appendWriter(main, tmp) {
  for (let i = 0; i < tmp.pos; i++) main.write(tmp.buf[i], 8);
  if (tmp.bitCnt > 0) main.write(tmp.bitBuf, tmp.bitCnt);
}

/**
 * Bits a stored encoding of `data` would take from the main writer's current
 * bit offset. Each <=65535-byte chunk is its own stored block (RFC 1951:
 * header bits + pad + LEN/NLEN + data), so the per-chunk header repeats.
 */
function storedBitLength(main, data) {
  const chunks = Math.max(1, Math.ceil(data.length / 65535));
  let bits = 0, bitCnt = main.bitCnt, remaining = data.length;
  for (let c = 0; c < chunks; c++) {
    const len = Math.min(65535, remaining);
    const pad = (8 - ((bitCnt + 3) % 8)) % 8;
    bits += 3 + pad + 32 + len * 8;
    bitCnt = 0;
    remaining -= len;
    if (data.length === 0) break;
  }
  return bits;
}

/** Write `data` as stored blocks into the main writer (one block per chunk). */
function writeStoredBlock(main, data, isLast) {
  let at = 0;
  while (at < data.length || (data.length === 0 && at === 0)) {
    const len = Math.min(65535, data.length - at);
    const last = at + len >= data.length;
    main.write(isLast && last ? 1 : 0, 1);
    main.write(0, 2); // stored
    main.align();
    main.grow(4 + len);
    main.buf[main.pos++] = len & 0xff; main.buf[main.pos++] = (len >>> 8) & 0xff;
    main.buf[main.pos++] = (~len) & 0xff; main.buf[main.pos++] = ((~len) >>> 8) & 0xff;
    main.buf.set(data.subarray(at, at + len), main.pos); main.pos += len;
    at += len;
    if (data.length === 0) break;
  }
}

const ZOPT_BLOCK = 1048576;

/** One block of filtered data -> the smallest of dynamic / fixed / stored, into main. */
function encodeBlock(main, data, isLast, rounds = 2, useAlt = false) {
  const { bestLen, bestDist, dmin } = findMatches(data);
  let toks = lazyTokenize(data, bestLen, bestDist);
  let bestToks = toks, bestBits = Infinity;
  const measure = (t) => {
    const bw = new BitWriter(4096 + t.length * 3);
    encodeDynamicBlock(bw, t, isLast);
    return bitLength(bw);
  };
  bestBits = measure(toks);
  // `rounds` of: lengths from token frequencies -> optimal parse; keep the best.
  for (let round = 0; round < rounds; round++) {
    const { litFreq, distFreq } = tokenFrequencies(toks);
    const litLen = lengthLimitedLengths(litFreq, 15);
    const distLen = lengthLimitedLengths(distFreq, 15);
    toks = dpParse(data, bestLen, bestDist, litLen, distLen, useAlt ? dmin : null);
    const bits = measure(toks);
    if (bits < bestBits) { bestBits = bits; bestToks = toks; }
  }
  toks = bestToks;
  const dyn = new BitWriter(4096 + toks.length * 3);
  encodeDynamicBlock(dyn, toks, isLast);
  const fix = new BitWriter(4096 + toks.length * 3);
  encodeFixedBlock(fix, toks, isLast);
  const dynBits = bitLength(dyn);
  const fixBits = bitLength(fix);
  const storedBits = storedBitLength(main, data);
  if (storedBits <= dynBits && storedBits <= fixBits) writeStoredBlock(main, data, isLast);
  else if (dynBits <= fixBits) appendWriter(main, dyn);
  else appendWriter(main, fix);
}

/** Full zlib stream (header + deflate blocks + adler32) of filtered data. */
function zoptDeflate(data, blockSize = ZOPT_BLOCK, rounds = 2, useAlt = false) {
  const bw = new BitWriter(data.length + 65536);
  let offset = 0;
  while (offset < data.length) {
    const end = Math.min(data.length, offset + blockSize);
    encodeBlock(bw, data.subarray(offset, end), end === data.length, rounds, useAlt);
    offset = end;
  }
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

/* ---------------- Main: one run over the whole set ---------------- */

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const cands = screenCandidates(image.rgba, image.width, image.height);
  const best = cands[0];
  // The optimal-parse encoder ("zopt") runs on adaptively filtered candidates
  // (minsum/pairs/brute) within 5% of the screening winner under zlib-9, at
  // most two of them. It beats zlib-9 there (per-length cheapest distances +
  // iterated optimal parse). A fixed-filter winner also gets the treatment
  // when its data is small (<=1 MiB), where the run is cheap and it sometimes
  // wins (flat palette images). Per instance keep the smallest total.
  const zcands = [];
  const seen = new Set();
  for (const c of cands) {
    if (typeof c.choice === 'number') continue;
    const k = `${c.form.colourType}:${c.choice}`;
    if (seen.has(k)) continue;
    if (c.bytes > best.bytes * 1.05) continue;
    seen.add(k); zcands.push(c);
    if (zcands.length >= 2) break;
  }
  if (typeof best.choice === 'number' && best.data.length <= 1048576
    && !zcands.some((c) => c.form === best.form && c.choice === best.choice)) zcands.push(best);
  let bestTotal = Infinity, bestForm = best.form, bestIdat = null;
  // v3 depth policy: the screening winner gets a deep hash-chain search when its
  // data is small (<=1 MiB) — deep chains find far-down matches in flat/grey
  // data that depth 64 misses (i005 fixed-0: -4.1% at depth 64, +9.8% at 1024).
  // Other candidates run at the v2 depth 64. Big data (>1 MiB) stays at 64:
  // deep chains there cost more time than the bytes they save.
  const policyDepth = (cand) => {
    if (cand.data.length > 1048576) return [64, 128];
    if (cand.form.colourType === 3) return [1024, 258];
    return [512, 258];
  };
  const consider = (cand, runZopt) => {
    const z9stream = cand.z9stream ?? deflateSync(cand.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
    let idat = z9stream;
    let total = z9stream.length + chunkBytes(cand.form);
    if (runZopt) {
      const [depth, nice] = cand === best ? policyDepth(cand) : [64, 128];
      CHAIN_DEPTH = depth; NICE_LEN = nice;
      const zo = zoptDeflate(cand.data, ZOPT_BLOCK, 4, true);
      if (zo.length + chunkBytes(cand.form) < total) { idat = zo; total = zo.length + chunkBytes(cand.form); }
    }
    if (total < bestTotal) { bestTotal = total; bestForm = cand.form; bestIdat = idat; }
  };
  for (const c of zcands) consider(c, true);
  // The screening winner, if it was not among the zopt candidates, still gets
  // its zlib-9 stream considered.
  if (!zcands.includes(best)) consider(best, false);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, bestForm, bestIdat));
}
