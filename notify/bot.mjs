// Telegram alerts for a FLOP node: node health, finality lag and an operator application issue.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const DIR = process.env.FLOP_NOTIFY_DIR || new URL(".", import.meta.url).pathname;
const ENV = join(DIR, ".env");
const STATE = join(DIR, "state.json");

function loadEnv() {
  const env = {};
  for (const line of readFileSync(ENV, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

const env = loadEnv();
const TOKEN = env.TG_TOKEN;
let CHAT = env.TG_CHAT_ID || "";
const ISSUE = env.ISSUE || "";
const CONTAINER = env.CONTAINER || "flop-testnet-observer";
const LOCAL_RPC = env.LOCAL_RPC || "http://127.0.0.1:9944";
const PUBLIC_RPC = env.PUBLIC_RPC || "https://testnet.flop.network/";
const MAX_LAG = Number(env.MAX_LAG || 30);
const STALL_SEC = Number(env.STALL_SEC || 300);

const TEXT = {
  en: {
    container: (c, s) => `container ${c}: ${s}`,
    rpcDown: (e) => `node RPC not responding: ${e}`,
    noPeers: "no peers",
    lag: (n) => `behind the network by ${n} blocks`,
    stall: (h, m) => `finality stuck at #${h} for more than ${m} min`,
    status: (s) =>
      `Container: ${s.container}\nPeers: ${s.peers ?? "?"}, syncing: ${s.syncing ? "yes" : "no"}\n` +
      `Finalized: #${s.local ?? "?"} (network #${s.public ?? "?"}, lag ${s.lag ?? "?"})`,
    problem: "[DOWN] FLOP node problem",
    recovered: "[OK] FLOP node recovered",
    labels: (n) => `#${n}: labels changed`,
    state: (n, st) => `#${n}: issue ${st}`,
    linked: "Connected. Commands: /status",
    help: "Commands: /status",
  },
  ru: {
    container: (c, s) => `контейнер ${c}: ${s}`,
    rpcDown: (e) => `RPC ноды не отвечает: ${e}`,
    noPeers: "нет пиров",
    lag: (n) => `отстаёт от сети на ${n} блоков`,
    stall: (h, m) => `финализация стоит на #${h} дольше ${m} мин`,
    status: (s) =>
      `Контейнер: ${s.container}\nПиры: ${s.peers ?? "?"}, синхронизация: ${s.syncing ? "идёт" : "нет"}\n` +
      `Финализировано: #${s.local ?? "?"} (сеть #${s.public ?? "?"}, отставание ${s.lag ?? "?"})`,
    problem: "[СБОЙ] FLOP нода: проблема",
    recovered: "[OK] FLOP нода снова в порядке",
    labels: (n) => `#${n}: метки изменились`,
    state: (n, st) => `#${n}: issue ${st}`,
    linked: "Подключено. Команды: /status",
    help: "Команды: /status",
  },
};
const T = TEXT[env.BOT_LANG] || TEXT.en;

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(70_000),
  });
  return r.json();
}

function send(text) {
  if (!CHAT) return;
  return tg("sendMessage", { chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true })
    .catch((e) => console.error("send:", e.message));
}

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

function containerState() {
  try {
    return execFileSync("docker", ["inspect", "-f", "{{.State.Status}}", CONTAINER], { encoding: "utf8" }).trim();
  } catch {
    return "missing";
  }
}

async function nodeStatus() {
  const s = { container: containerState() };
  try {
    const h = await rpc(LOCAL_RPC, "system_health");
    s.peers = h.peers;
    s.syncing = h.isSyncing;
    s.local = await finalizedHeight(LOCAL_RPC);
  } catch (e) {
    s.rpcError = e.message;
  }
  try {
    s.public = await finalizedHeight(PUBLIC_RPC);
  } catch {}
  if (s.local != null && s.public != null) s.lag = s.public - s.local;
  return s;
}

function problems(s) {
  const p = [];
  if (s.container !== "running") p.push(T.container(CONTAINER, s.container));
  else if (s.rpcError) p.push(T.rpcDown(s.rpcError));
  if (s.peers === 0) p.push(T.noPeers);
  if (s.lag != null && s.lag > MAX_LAG) p.push(T.lag(s.lag));
  if (s.local != null) {
    if (state.lastFinal !== s.local) {
      state.lastFinal = s.local;
      state.lastFinalAt = Date.now();
    } else if (Date.now() - state.lastFinalAt > STALL_SEC * 1000) {
      p.push(T.stall(s.local, STALL_SEC / 60));
    }
  }
  return p;
}

async function checkNode() {
  const s = await nodeStatus();
  const p = problems(s);
  const key = p.join("|");
  if (p.length && key !== state.alert) await send(`<b>${T.problem}</b>\n${p.join("\n")}\n\n${T.status(s)}`);
  else if (!p.length && state.alert) await send(`<b>${T.recovered}</b>\n${T.status(s)}`);
  state.alert = key;
  save();
}

const gh = (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));

async function checkIssue() {
  if (!ISSUE) return;
  const [repo, num] = ISSUE.split("#");
  const issue = gh(`repos/${repo}/issues/${num}`);
  const labels = issue.labels.map((l) => l.name).sort().join(", ");
  if (state.labels != null && labels !== state.labels) await send(`<b>${T.labels(num)}</b>\n${labels}\n${issue.html_url}`);
  if (state.issueState != null && issue.state !== state.issueState) await send(`<b>${T.state(num, issue.state)}</b>\n${issue.html_url}`);
  state.labels = labels;
  state.issueState = issue.state;

  const comments = gh(`repos/${repo}/issues/${num}/comments?per_page=100`);
  const seen = state.lastComment ?? (comments.at(-1)?.id || 0);
  for (const c of comments) {
    if (c.id <= seen) continue;
    const body = c.body.length > 1500 ? c.body.slice(0, 1500) + "..." : c.body;
    await send(`<b>#${num}: ${c.user.login}</b>\n${esc(body)}\n${c.html_url}`);
  }
  state.lastComment = comments.at(-1)?.id || seen;
  save();
}

// The first chat that sends /start becomes the owner; everyone else is ignored.
async function poll() {
  let offset = state.offset || 0;
  for (;;) {
    try {
      const r = await tg("getUpdates", { offset, timeout: 50 });
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        const m = u.message;
        if (!m?.text) continue;
        const from = String(m.chat.id);
        if (!CHAT && m.text === "/start") {
          CHAT = from;
          writeFileSync(ENV, readFileSync(ENV, "utf8").trimEnd() + `\nTG_CHAT_ID=${CHAT}\n`, { mode: 0o600 });
          await send(T.linked);
          continue;
        }
        if (from !== CHAT) continue;
        if (m.text === "/status") await send(T.status(await nodeStatus()));
        else if (m.text === "/start") await send(T.help);
      }
      state.offset = offset;
      save();
    } catch (e) {
      console.error("poll:", e.message);
      await sleep(5000);
    }
  }
}

function every(ms, fn) {
  const run = () => fn().catch((e) => console.error(`${fn.name}:`, e.message));
  run();
  setInterval(run, ms);
}

if (!TOKEN) {
  console.error(`TG_TOKEN is missing in ${ENV}`);
  process.exit(1);
}
every(60_000, checkNode);
every(300_000, checkIssue);
poll();
