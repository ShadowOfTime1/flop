#!/usr/bin/env node
// Block production of every active FLOP validator over the last N hours, from your own node's RPC.
// For each validator: canonical blocks it authored and the share of its fair expectation (per BABE epoch,
// the epoch's blocks divided by the active set size). Lost blocks and missed slots both lower the share.
//
// usage: node validator-rank.mjs [hours=24] [rpc=http://127.0.0.1:9944] [ss58 to highlight]
// Reads about 2 x 3600 x hours RPC results in batches, so point it at your own node, not a public endpoint.
import { createHash } from "node:crypto";

const HOURS = Number(process.argv[2] || 24);
const RPC = process.argv[3] || "http://127.0.0.1:9944";
const MARK = process.argv[4] || "";
const SESSION_VALIDATORS = "0xcec5070d609dd3497f72bde07fc96ba088dcde934c658227ee1dfafcd6e16903";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

async function rpc(url, method, params = []) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

async function finalizedHeight(url) {
  const hash = await rpc(url, "chain_getFinalizedHead");
  return parseInt((await rpc(url, "chain_getHeader", [hash])).number, 16);
}

async function rpcBatch(url, calls) {
  const out = [];
  for (let i = 0; i < calls.length; i += 500) {
    const body = calls.slice(i, i + 500).map(([method, params], id) => ({ id, jsonrpc: "2.0", method, params }));
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const res = await r.json();
    if (!Array.isArray(res)) throw new Error(res.error?.message || "batch failed");
    res.sort((a, b) => a.id - b.id);
    out.push(...res.map((x) => x.result));
  }
  return out;
}

const BABE_EPOCH = 3600;
const KEY_BABE_GENESIS_SLOT = "0x1cb6f36e027abb2091cfb5110ab5087f678711d15ebbceba5cd0cea158e6675a";
const KEY_BABE_EPOCH_INDEX = "0x1cb6f36e027abb2091cfb5110ab5087f38316cbf8fa0da822a20ac1c55bf1be3";
async function rankValidators(node, hours = 24) {
  const fin = await finalizedHeight(node.local);
  const nums = Array.from({ length: hours * 3600 }, (_, i) => fin - hours * 3600 + 1 + i);
  const hashes = await rpcBatch(node.local, nums.map((n) => ["chain_getBlockHash", [n]]));
  const headers = await rpcBatch(node.local, hashes.map((h) => ["chain_getHeader", [h]]));
  const le = (hex) => BigInt("0x" + (hex.slice(2).match(/../g) || []).reverse().join(""));
  const genesis = Number(le(await rpc(node.local, "state_getStorage", [KEY_BABE_GENESIS_SLOT])));
  const blocks = headers.map((h, i) => {
    const log = h.digest.logs.find((l) => l.startsWith("0x0642414245"));
    const b = Buffer.from(log.slice(2), "hex");
    const c = b[5] & 3;
    const o = 5 + (c === 0 ? 1 : c === 1 ? 2 : 4);
    const slot = Number(b.readBigUInt64LE(o + 5));
    return { hash: hashes[i], idx: b.readUInt32LE(o + 1), epoch: Math.floor((slot - genesis) / BABE_EPOCH) };
  });
  const last = blocks.at(-1);
  if (Number(le(await rpc(node.local, "state_getStorage", [KEY_BABE_EPOCH_INDEX, last.hash]))) !== last.epoch) throw new Error("epoch length mismatch");
  const sets = {};
  for (const b of blocks) {
    if (sets[b.epoch]) continue;
    const hex = (await rpc(node.local, "state_getStorage", [SESSION_VALIDATORS, b.hash])).slice(2);
    const c = parseInt(hex.slice(0, 2), 16) & 3;
    sets[b.epoch] = hex.slice(c === 0 ? 2 : 4).match(/.{64}/g);
  }
  const got = {}, exp = {}, perEpoch = {};
  for (const b of blocks) {
    const who = sets[b.epoch][b.idx];
    got[who] = (got[who] || 0) + 1;
    perEpoch[b.epoch] = (perEpoch[b.epoch] || 0) + 1;
  }
  for (const [ep, n] of Object.entries(perEpoch)) for (const v of sets[ep]) exp[v] = (exp[v] || 0) + n / sets[ep].length;
  const rows = Object.keys(exp).map((v) => ({ v, blocks: got[v] || 0, ratio: (got[v] || 0) / exp[v] })).sort((a, b) => b.ratio - a.ratio);
  for (const r of rows) r.expected = exp[r.v];
  return { from: nums[0], to: fin, rows };
}

// SS58 with the generic prefix 42, the format FLOP addresses use.
function ss58(pubHex) {
  const body = Buffer.concat([Buffer.from([42]), Buffer.from(pubHex, "hex")]);
  const sum = createHash("blake2b512").update(Buffer.concat([Buffer.from("SS58PRE"), body])).digest().subarray(0, 2);
  let n = BigInt("0x" + Buffer.concat([body, sum]).toString("hex"));
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}

const node = { local: RPC };
const { from, to, rows } = await rankValidators(node, HOURS);
const median = rows[Math.floor(rows.length / 2)].ratio;
console.log(`blocks #${from}..#${to} (${HOURS} h), ${rows.length} validators, median share ${(median * 100).toFixed(1)}%`);
console.log("place  share   blocks  expected  validator");
rows.forEach((r, i) => {
  const a = ss58(r.v);
  console.log(`${String(i + 1).padStart(5)}  ${(r.ratio * 100).toFixed(1).padStart(5)}%  ${String(r.blocks).padStart(6)}  ${r.expected.toFixed(0).padStart(8)}  ${a}${a === MARK ? "  <==" : ""}`);
});
