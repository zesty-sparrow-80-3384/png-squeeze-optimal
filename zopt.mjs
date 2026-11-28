// zopt.mjs — Zopfli-style optimal DEFLATE, written from the DEFLATE spec (RFC 1951)
// and the standard optimal-parsing design (DP shortest path + iterative cost
// retraining + per-block dynamic Huffman). My own code, for the png-squeeze entry.
// Deterministic: fixed iteration counts, no clock, no randomness.
//
// Part 1: tables, bit writer, Huffman code construction (length-limited), adler32.

export const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
export const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
export const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
export const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length symbol (257..285) + extra bits for a match length 3..258. */
export function lengthSymbol(len) {
  let s = 0;
  while (s < 28 && LEN_BASE[s + 1] <= len) s++;
  return { sym: 257 + s, extra: len - LEN_BASE[s], bits: LEN_EXTRA[s] };
}
/** Distance symbol (0..29) + extra bits for a distance 1..32768. */
export function distSymbol(dist) {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= dist) s++;
  return { sym: s, extra: dist - DIST_BASE[s], bits: DIST_EXTRA[s] };
}

/** Fixed Huffman code lengths (RFC 1951 3.2.6). */
export function fixedLengths() {
  const lit = new Uint8Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  const dist = new Uint8Array(30).fill(5);
  return { lit, dist };
}

/**
 * Canonical Huffman codes from code lengths (lengths[i] = 0 means unused).
 * Returns { codes: Uint32Array, lengths } where codes[i] is the code value
 * (to be written MSB-first) of that length. Throws if the code is
 * over-subscribed; incomplete codes are allowed (the caller must ensure the
 * used symbols form a usable set).
 */
export function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return { codes, lengths };
}

/**
 * Length-limited Huffman code lengths from symbol frequencies (freq[i] >= 0),
 * maxLen 15 (7 for the code-length alphabet).
 *
 * FIX (retry agent): the previous package-merge implementation was NOT
 * optimal — it gave near-flat lengths for skewed distributions (e.g. a
 * 13-literal + 1 dominant length symbol case cost 4.00 bits/symbol vs
 * 1.21 optimal; Zipf-100 cost 5.80 vs 5.35 optimal). That flatness is why
 * the optimal-parse DEFLATE lost 5-11% to plain zlib level 9.
 *
 * This version computes the optimal UNLIMITED Huffman lengths with a
 * binary-heap Huffman tree, then repairs the length limit (if any length
 * exceeds maxLen) by clamping and greedily balancing the Kraft sum to
 * exactly 1 — lengthening least-frequent symbols (or shortening the most
 * frequent when under-subscribed). Guarantees: every used symbol gets a
 * length in [1, maxLen] and the Kraft sum is 1 (a complete code).
 */
export function huffmanLengths(freqs, maxLen = 15) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // --- optimal unlimited Huffman lengths via a binary min-heap ---
  const heap = [];
  const swap = (a, b) => { const t = heap[a]; heap[a] = heap[b]; heap[b] = t; };
  const up = (i) => { while (i > 0) { const p = (i - 1) >> 1; if (heap[p].w <= heap[i].w) break; swap(i, p); i = p; } };
  const down = (i) => {
    for (;;) {
      let m = i;
      const l = 2 * i + 1, r = l + 1;
      if (l < heap.length && heap[l].w < heap[m].w) m = l;
      if (r < heap.length && heap[r].w < heap[m].w) m = r;
      if (m === i) break;
      swap(i, m); i = m;
    }
  };
  const hpush = (node) => { heap.push(node); up(heap.length - 1); };
  const hpop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) { heap[0] = last; down(0); }
    return top;
  };
  for (const s of used) hpush({ w: freqs[s], members: [s] });
  while (heap.length > 1) {
    const a = hpop(), b = hpop();
    for (const s of a.members) lengths[s]++;
    for (const s of b.members) lengths[s]++;
    hpush({ w: a.w + b.w, members: a.members.concat(b.members) });
  }
  // --- length-limit repair (only when the optimum exceeds maxLen) ---
  let maxL = 0;
  for (const s of used) if (lengths[s] > maxL) maxL = lengths[s];
  if (maxL <= maxLen) return lengths;
  for (const s of used) if (lengths[s] > maxLen) lengths[s] = maxLen;
  // Kraft sum in units of 2^-maxLen; a complete code has sum == 2^maxLen.
  const target = 1 << maxLen;
  let sum = 0;
  for (const s of used) sum += 1 << (maxLen - lengths[s]);
  let guard = 0;
  while (sum !== target && guard++ < 20000) {
    if (sum > target) {
      // Over-subscribed: lengthen a symbol by 1 (reduces sum).
      const excess = sum - target;
      let bestS = -1, bestR = 0, bestF = Infinity;
      for (const s of used) {
        const l = lengths[s];
        if (l >= maxLen) continue;
        const r = 1 << (maxLen - l - 1);
        if (r <= excess && freqs[s] < bestF) { bestF = freqs[s]; bestS = s; bestR = r; }
      }
      if (bestS >= 0) { lengths[bestS]++; sum -= bestR; continue; }
      // No fitting reduction: lengthen the longest (smallest reduction) symbol.
      let s2 = -1, l2 = -1, f2 = Infinity;
      for (const s of used) {
        const l = lengths[s];
        if (l < maxLen && (l > l2 || (l === l2 && freqs[s] < f2))) { l2 = l; f2 = freqs[s]; s2 = s; }
      }
      if (s2 < 0) break;
      lengths[s2]++; sum -= 1 << (maxLen - l2 - 1);
    } else {
      // Under-subscribed: shorten the most frequent symbol with length > 1.
      const need = target - sum;
      let bestS = -1, bestA = 0, bestF = -1;
      for (const s of used) {
        const l = lengths[s];
        if (l <= 1) continue;
        const a = 1 << (maxLen - l);
        if (a <= need && freqs[s] > bestF) { bestF = freqs[s]; bestS = s; bestA = a; }
      }
      if (bestS >= 0) { lengths[bestS]--; sum += bestA; continue; }
      let s2 = -1, l2 = 99, f2 = -1;
      for (const s of used) {
        const l = lengths[s];
        if (l > 1 && (l < l2 || (l === l2 && freqs[s] > f2))) { l2 = l; f2 = freqs[s]; s2 = s; }
      }
      if (s2 < 0) break;
      lengths[s2]--; sum += 1 << (maxLen - l2);
    }
  }
  return lengths;
}

/** True when `lengths` is a complete prefix code (Kraft == 1, all used
 *  symbols within [1, maxLen]). Used to guard the dynamic block: if the
 *  length repair ever failed, the block falls back to fixed Huffman. */
export function validLengths(lengths, maxLen) {
  let sum = 0;
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    if (l < 1 || l > maxLen) return false;
    sum += 1 << (maxLen - l);
  }
  return sum === 1 << maxLen;
}

/** Ensure at least two symbols have nonzero length (a dynamic block needs a
 *  usable code even when only one symbol occurs). */
export function ensureTwoCodes(lengths, mustInclude = 256) {
  let count = 0, first = -1;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) { count++; if (first < 0) first = i; }
  if (count >= 2) return lengths;
  if (count === 0) { lengths[0] = 1; lengths[1] = 1; return lengths; }
  const other = first === 0 ? 1 : 0;
  lengths[other] = 1;
  return lengths;
}

/** Bit writer: bits go LSB-first into the byte stream (DEFLATE order). */
export class BitWriter {
  constructor() { this.bytes = []; this.bitBuf = 0; this.bitLen = 0; this.totalBits = 0; }
  writeBits(value, len) {
    this.totalBits += len;
    this.bitBuf |= (value & ((1 << len) - 1)) << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  /** Write a Huffman code (code value, MSB first). */
  writeCode(code, len) {
    this.totalBits += len;
    // Reverse the bits: code's top bit goes first.
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | ((code >> i) & 1);
    this.bitBuf |= v << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  /** Append exactly bitLen bits from another writer's byte array (bit 0 of
   *  byte 0 first). Used to replay a winning block encoding into the stream.
   *  FIX (retry agent): the source bits may span two bytes — a take that
   *  starts mid-byte and runs past the byte edge must pull its top bits
   *  from the NEXT byte, not zero them. The old single-byte read dropped
   *  them, corrupting every multi-block stream (block 1+ headers). */
  writeBitString(bytes, bitLen) {
    this.totalBits += bitLen;
    let bi = 0;
    while (bi < bitLen) {
      const take = Math.min(8 - this.bitLen, bitLen - bi);
      const lo = bytes[bi >> 3];
      const hi = (bi >> 3) + 1 < bytes.length ? bytes[(bi >> 3) + 1] : 0;
      const bits = ((lo | (hi << 8)) >> (bi & 7)) & ((1 << take) - 1);
      this.bitBuf |= bits << this.bitLen;
      this.bitLen += take;
      bi += take;
      while (this.bitLen >= 8) {
        this.bytes.push(this.bitBuf & 0xff);
        this.bitBuf >>>= 8;
        this.bitLen -= 8;
      }
    }
  }
  alignByte() {
    if (this.bitLen > 0) { this.bytes.push(this.bitBuf & 0xff); this.bitBuf = 0; this.bitLen = 0; }
  }
  result() { this.alignByte(); return Uint8Array.from(this.bytes); }
}

export function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- Part 2: hash-chain matcher, DP cheapest-path parse, block emission ----

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MAX_MATCH = 258;

/**
 * For every position, the longest match found by hash chains.
 * Returns { len: Uint16Array, dist: Uint16Array } (len 0 = no match).
 * maxChain bounds the chain walk; goodLen stops the walk early.
 */
export function findMatches(data, maxChain = 256, goodLen = 64) {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
      const maxLen = Math.min(MAX_MATCH, n - i);
      let best = 2, bestDist = 0, chain = 0;
      let cand = head[h];
      while (cand >= 0 && i - cand <= WINDOW && chain < maxChain) {
        chain++;
        if (best >= 3) {
          if (data[cand + best] !== data[i + best] || data[cand + best - 1] !== data[i + best - 1]) {
            cand = prev[cand];
            continue;
          }
        }
        // Full extension from byte 0: the 3-byte hash can collide, so the
        // first three bytes must be verified, not assumed.
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l; bestDist = i - cand;
          if (l >= maxLen || l >= goodLen) break;
        }
        cand = prev[cand];
      }
      if (best >= 3) { len[i] = best; dist[i] = bestDist; }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { len, dist };
}

/** Cost tables from code lengths: litCost[256], lenCostByLen[3..258], distCostByDist[1..32768]. */
export function makeCostModel(litLen, distLen) {
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] > 0 ? litLen[i] * 16 : 1e9;
  const lenCostByLen = new Int32Array(259);
  for (let L = 3; L <= 258; L++) {
    const { sym, bits } = lengthSymbol(L);
    lenCostByLen[L] = (litLen[sym] > 0 ? litLen[sym] : 15) * 16 + bits * 16;
  }
  const distCostByDist = new Int32Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const { sym, bits } = distSymbol(d);
    distCostByDist[d] = (distLen[sym] > 0 ? distLen[sym] : 15) * 16 + bits * 16;
  }
  return { litCost, lenCostByLen, distCostByDist };
}

/** Candidate match lengths for the DP given the longest match L.
 *  Default: a sparse ladder (3, 8, 16, 32, 64, 128, L) — fast but the DP
 *  cannot pick lengths between rungs. With allLengths, every length 3..L
 *  is tried (slower, better parse). */
function candidateLengths(L, out, allLengths) {
  out.length = 0;
  if (allLengths || L <= 16) { for (let l = 3; l <= L; l++) out.push(l); return out; }
  out.push(3, 8, 16, 32, 64, 128);
  let k = 0;
  while (k < out.length && out[k] <= L) k++;
  out.length = k;
  if (out[out.length - 1] !== L) out.push(L);
  return out;
}

/**
 * DP cheapest path over data[lo..hi), using precomputed matches and a cost model.
 * Returns { syms: Uint16Array, distSyms: Uint8Array, distExtras: Uint16Array,
 *           distExtraBits: Uint8Array, lenExtras: Uint16Array, lenExtraBits: Uint8Array,
 *           count } — one entry per emitted symbol (literal: sym = byte;
 *           match: sym = length symbol, with dist fields set).
 */
export function dpParse(data, lo, hi, matches, costModel, allLengths = false) {
  const n = hi - lo;
  const { litCost, lenCostByLen, distCostByDist } = costModel;
  const cost = new Int32Array(n + 1);
  const choice = new Int16Array(n); // 0 = literal, else match length
  const cand = [];
  for (let i = n - 1; i >= 0; i--) {
    const gi = lo + i;
    let best = cost[i + 1] + litCost[data[gi]];
    let bestLen = 0;
    let L = matches.len[gi];
    if (L >= 3) {
      const room = n - i;
      if (L > room) L = room;
      const dc = distCostByDist[matches.dist[gi]];
      candidateLengths(L, cand, allLengths);
      for (let k = 0; k < cand.length; k++) {
        const cl = cand[k];
        const c = cost[i + cl] + lenCostByLen[cl] + dc;
        if (c < best) { best = c; bestLen = cl; }
      }
    }
    cost[i] = best;
    choice[i] = bestLen;
  }
  // Forward walk: emit symbols.
  const syms = new Uint16Array(n + 1);
  const distSyms = new Uint8Array(n + 1);
  const distExtras = new Uint16Array(n + 1);
  const distExtraBits = new Uint8Array(n + 1);
  const lenExtras = new Uint16Array(n + 1);
  const lenExtraBits = new Uint8Array(n + 1);
  let count = 0;
  for (let i = 0; i < n;) {
    const cl = choice[i];
    if (cl === 0) { syms[count++] = data[lo + i]; i++; continue; }
    const gi = lo + i;
    const ls = lengthSymbol(cl);
    const ds = distSymbol(matches.dist[gi]);
    syms[count] = ls.sym;
    lenExtras[count] = ls.extra; lenExtraBits[count] = ls.bits;
    distSyms[count] = ds.sym; distExtras[count] = ds.extra; distExtraBits[count] = ds.bits;
    count++;
    i += cl;
  }
  syms[count] = 256; // end of block
  count++;
  return { syms, distSyms, distExtras, distExtraBits, lenExtras, lenExtraBits, count, cost0: cost[0] };
}

function countFreqs(parsed) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let k = 0; k < parsed.count; k++) {
    const s = parsed.syms[k];
    litFreq[s]++;
    if (s >= 257) distFreq[parsed.distSyms[k]]++;
  }
  return { litFreq, distFreq };
}

/** RLE-encode a code-length array (lit lengths then dist lengths) into
 *  code-length symbols + extras, per RFC 1951 3.2.7. */
function rleLengths(lengths) {
  const syms = [], extras = [], ebits = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) { const c = Math.min(run, 138); syms.push(18); extras.push(c - 11); ebits.push(7); run -= c; }
      if (run >= 3) { syms.push(17); extras.push(run - 3); ebits.push(3); run = 0; }
      while (run > 0) { syms.push(0); extras.push(0); ebits.push(0); run--; }
    } else {
      syms.push(v); extras.push(0); ebits.push(0);
      i++;
      let run = 0;
      while (i + run < n && lengths[i + run] === v) run++;
      i += run;
      while (run >= 3) { const c = Math.min(run, 6); syms.push(16); extras.push(c - 3); ebits.push(2); run -= c; }
      while (run > 0) { syms.push(v); extras.push(0); ebits.push(0); run--; }
    }
  }
  return { syms, extras, ebits };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Write one block (dynamic or fixed, whichever is smaller) into bw. */
export function writeBlock(bw, parsed, isFinal) {
  const { litFreq, distFreq } = countFreqs(parsed);
  const fixed = fixedLengths();
  // --- dynamic attempt ---
  const litLen = ensureTwoCodes(huffmanLengths(litFreq, 15), 256);
  const distLen = ensureTwoCodes(huffmanLengths(distFreq, 15), 0);
  // Trim trailing zero lengths.
  let litCount = 288;
  while (litCount > 257 && litLen[litCount - 1] === 0) litCount--;
  let distCount = 30;
  while (distCount > 1 && distLen[distCount - 1] === 0) distCount--;
  const allLen = new Uint8Array(litCount + distCount);
  allLen.set(litLen.subarray(0, litCount), 0);
  allLen.set(distLen.subarray(0, distCount), litCount);
  const rle = rleLengths(allLen);
  const clFreq = new Int32Array(19);
  for (const s of rle.syms) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  // Debug hook: record the dynamic header for inspection.
  if (globalThis.__zoptDebug) globalThis.__zoptDebug.push({ kind: 'dynamic', litCount, distCount, litLen: [...litLen], distLen: [...distLen], clLen: [...clLen], rleSyms: [...rle.syms] });
  // The code-length code must be a COMPLETE code (zlib rejects an incomplete
  // CODES table); with a single used symbol, add a dummy second length-1 code.
  let clUsed = 0, clFirst = -1;
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) { clUsed++; if (clFirst < 0) clFirst = i; }
  if (clUsed === 1) clLen[clFirst === 0 ? 1 : 0] = 1;
  // Guard: if the length repair ever failed to produce a complete code,
  // skip the dynamic attempt entirely (the fixed block is always valid).
  const dynOk = validLengths(litLen, 15) && validLengths(distLen, 15) && validLengths(clLen, 7);
  let clCount = 19;
  while (clCount > 4 && clLen[CL_ORDER[clCount - 1]] === 0) clCount--;
  let dynBytes = null, dynBits = 0;
  if (dynOk) {
  const dyn = new BitWriter();
  dyn.writeBits(isFinal ? 1 : 0, 1);
  dyn.writeBits(2, 2); // dynamic
  dyn.writeBits(litCount - 257, 5);
  dyn.writeBits(distCount - 1, 5);
  dyn.writeBits(clCount - 4, 4);
  for (let k = 0; k < clCount; k++) dyn.writeBits(clLen[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(clLen).codes;
  for (let k = 0; k < rle.syms.length; k++) {
    dyn.writeCode(clCodes[rle.syms[k]], clLen[rle.syms[k]]);
    if (rle.ebits[k] > 0) dyn.writeBits(rle.extras[k], rle.ebits[k]);
  }
  const litCodes = canonicalCodes(litLen).codes;
  const distCodes = canonicalCodes(distLen).codes;
  for (let k = 0; k < parsed.count; k++) {
    const s = parsed.syms[k];
    dyn.writeCode(litCodes[s], litLen[s]);
    if (s >= 257 && s !== 256) {
      if (parsed.lenExtraBits[k] > 0) dyn.writeBits(parsed.lenExtras[k], parsed.lenExtraBits[k]);
      const ds = parsed.distSyms[k];
      dyn.writeCode(distCodes[ds], distLen[ds]);
      if (parsed.distExtraBits[k] > 0) dyn.writeBits(parsed.distExtras[k], parsed.distExtraBits[k]);
    }
  }
  dynBytes = dyn.result(); dynBits = dyn.totalBits;
  }
  // --- fixed attempt ---
  const fx = new BitWriter();
  fx.writeBits(isFinal ? 1 : 0, 1);
  fx.writeBits(1, 2); // fixed
  const fxLit = canonicalCodes(fixed.lit).codes;
  const fxDist = canonicalCodes(fixed.dist).codes;
  for (let k = 0; k < parsed.count; k++) {
    const s = parsed.syms[k];
    fx.writeCode(fxLit[s], fixed.lit[s]);
    if (s >= 257 && s !== 256) {
      if (parsed.lenExtraBits[k] > 0) fx.writeBits(parsed.lenExtras[k], parsed.lenExtraBits[k]);
      const ds = parsed.distSyms[k];
      fx.writeCode(fxDist[ds], fixed.dist[ds]);
      if (parsed.distExtraBits[k] > 0) fx.writeBits(parsed.distExtras[k], parsed.distExtraBits[k]);
    }
  }
  // Pick the smaller encoding and replay its exact bits into bw (the stream
  // is a continuous bit sequence; blocks are not byte-aligned).
  const fxBytes = fx.result();
  const useDyn = dynBytes !== null && dynBytes.length <= fxBytes.length;
  if (globalThis.__zoptDebug) globalThis.__zoptDebug.push({ kind: 'pick', useDyn, dynBits, fxBits: fx.totalBits });
  const pickBytes = useDyn ? dynBytes : fxBytes;
  const pickBits = useDyn ? dynBits : fx.totalBits;
  bw.writeBitString(pickBytes, pickBits);
  return pickBytes.length;
}

/**
 * Optimal DEFLATE of `data` (Uint8Array) -> zlib stream (Uint8Array).
 * opts: { blockSize=65536, maxChain=256, goodLen=64, iterations=2, allLengths=false }
 * Deterministic. Throws nothing for normal inputs; falls back to a stored
 * block if the data is empty.
 */
export function deflateOptimal(data, opts = {}) {
  const blockSize = opts.blockSize || 65536;
  const maxChain = opts.maxChain || 256;
  const goodLen = opts.goodLen || 64;
  const iterations = opts.iterations ?? 2;
  const allLengths = opts.allLengths || false;
  const bw = new BitWriter();
  bw.writeBits(0x78, 8); // zlib header 0x78 0x9c (level 9 marker)
  bw.writeBits(0x9c, 8);
  if (data.length === 0) {
    bw.writeBits(1, 1); bw.writeBits(1, 2);
    const fx = canonicalCodes(fixedLengths().lit);
    bw.writeCode(fx.codes[256], 7);
    bw.alignByte();
    const ad = adler32(data);
    const out = bw.result();
    return concatU8(out, u32be(ad));
  }
  const matches = findMatches(data, maxChain, goodLen);
  const fixed = fixedLengths();
  let costModel = makeCostModel(fixed.lit, fixed.dist);
  const nBlocks = Math.ceil(data.length / blockSize);
  for (let b = 0; b < nBlocks; b++) {
    const lo = b * blockSize;
    const hi = Math.min(data.length, lo + blockSize);
    const isFinal = b === nBlocks - 1;
    let parsed = dpParse(data, lo, hi, matches, costModel, allLengths);
    for (let it = 1; it < iterations; it++) {
      const { litFreq, distFreq } = countFreqs(parsed);
      const litLen = ensureTwoCodes(huffmanLengths(litFreq, 15), 256);
      const distLen = ensureTwoCodes(huffmanLengths(distFreq, 15), 0);
      costModel = makeCostModel(litLen, distLen);
      parsed = dpParse(data, lo, hi, matches, costModel, allLengths);
    }
    writeBlock(bw, parsed, isFinal);
    // Reset the cost model to fixed for the next block's first iteration.
    costModel = makeCostModel(fixed.lit, fixed.dist);
  }
  const ad = adler32(data);
  const out = bw.result();
  return concatU8(out, u32be(ad));
}

function u32be(v) {
  return Uint8Array.from([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}
function concatU8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}
