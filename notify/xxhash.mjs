// xxHash64, for Substrate twox64/twox128 storage keys. BigInt based, used for a few short keys.
const M = (1n << 64n) - 1n;
const P1 = 11400714785074694791n, P2 = 14029467366897019727n, P3 = 1609587929392839161n;
const P4 = 9650029242287828579n, P5 = 2870177450012600261n;
const rl = (x, r) => ((x << BigInt(r)) | (x >> BigInt(64 - r))) & M;
const rnd = (a, i) => (rl((a + i * P2) & M, 31) * P1) & M;
const mrg = (a, v) => (((a ^ rnd(0n, v)) * P1 + P4) & M);

export function xxh64(d, seed = 0n) {
  const n = d.length;
  let p = 0, h;
  if (n >= 32) {
    const v = [(seed + P1 + P2) & M, (seed + P2) & M, seed, (seed - P1) & M];
    for (; p + 32 <= n; p += 32) for (let k = 0; k < 4; k++) v[k] = rnd(v[k], d.readBigUInt64LE(p + 8 * k));
    h = (rl(v[0], 1) + rl(v[1], 7) + rl(v[2], 12) + rl(v[3], 18)) & M;
    for (const x of v) h = mrg(h, x);
  } else h = (seed + P5) & M;
  h = (h + BigInt(n)) & M;
  for (; p + 8 <= n; p += 8) h = (rl(h ^ rnd(0n, d.readBigUInt64LE(p)), 27) * P1 + P4) & M;
  if (p + 4 <= n) (h = (rl(h ^ ((BigInt(d.readUInt32LE(p)) * P1) & M), 23) * P2 + P3) & M), (p += 4);
  for (; p < n; p++) h = (rl(h ^ ((BigInt(d[p]) * P5) & M), 11) * P1) & M;
  h ^= h >> 33n; h = (h * P2) & M; h ^= h >> 29n; h = (h * P3) & M; h ^= h >> 32n;
  return h;
}

const le = (x) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(x); return b.toString("hex"); };
export const twox64 = (buf) => le(xxh64(buf, 0n));
export const twox128 = (s) => { const b = Buffer.from(s); return le(xxh64(b, 0n)) + le(xxh64(b, 1n)); };
// twox64concat(key): hash then the key itself.
export const twox64Concat = (buf) => twox64(buf) + buf.toString("hex");
