// Telegram alerts for a FLOP node: node health, finality lag and operator application issues.
import { readFileSync, writeFileSync, existsSync, statfsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import * as wd from "./watchdog.mjs";
import * as cr from "./crash.mjs";
import { blake2b } from "./blake2b.mjs";
import { twox128, twox64Concat } from "./xxhash.mjs";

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
const ISSUES = (env.ISSUES || env.ISSUE || "").split(",").map((x) => x.trim()).filter(Boolean);
const DISK_PATHS = (env.DISK_PATHS || "/").split(",").map((x) => x.trim()).filter(Boolean);
const DISK_MIN_FREE_PCT = Number(env.DISK_MIN_FREE_PCT || 15);
const MEM_MAX_RSS_GB = Number(env.MEM_MAX_RSS_GB || 32);
const MEM_MIN_AVAIL_GB = Number(env.MEM_MIN_AVAIL_GB || 12);
// While a known leak keeps crashing the node: no memory alerts, one crash report every N hours instead. 0 brings the alerts back.
// After a full day without crashes and with normal memory the bot brings them back by itself.
const CRASH_REPORT_HOURS = Number(env.CRASH_REPORT_HOURS || 0);
const reportHours = () => (state.memCalm?.done ? 0 : CRASH_REPORT_HOURS);
const JOIN_STATUS = env.JOIN_STATUS || "";
const DIGEST_HOURS = Number(env.DIGEST_HOURS || 0);
const DIGEST_AT = env.DIGEST_AT || ""; // "HH:MM" UTC, daily; replaces DIGEST_HOURS
const WATCHDOG = (env.WATCHDOG || "").split(",").map((x) => x.trim()).filter(Boolean);
const WATCHDOG_DRY = env.WATCHDOG_DRY === "1";
// VALIDATOR: "node name|SS58 address" of a validator run by one of NODES
const [VAL_NODE, VAL_ADDR] = (env.VALIDATOR || "").split("|").map((x) => x.trim());
// FRIENDS=name|ss58;name|ss58
const FRIENDS = (env.FRIENDS || "").split(";").map((e) => e.trim()).filter(Boolean)
  .map((e) => { const [name, addr] = e.split("|").map((x) => x.trim()); return { name, addr }; });
const RELEASES = (env.RELEASES || "").split(",").map((x) => x.trim()).filter(Boolean);
const IMAGES = (env.IMAGES || "").split(",").map((x) => x.trim()).filter(Boolean);
const MAX_LAG = Number(env.MAX_LAG || 30);
const STALL_SEC = Number(env.STALL_SEC || 300);
// NODES: "name|container|local rpc|reference rpc[|max lag|stall sec]", several separated by ";"
const NODES = (env.NODES ||
  `testnet|${env.CONTAINER || "flop-testnet-observer"}|${env.LOCAL_RPC || "http://127.0.0.1:9944"}|${env.PUBLIC_RPC || "https://testnet.flop.network/"}`)
  .split(";").map((e) => e.trim()).filter(Boolean)
  .map((e) => {
    const [name, container, local, reference, maxLag, stallSec] = e.split("|").map((x) => x.trim());
    return { name, container, local, reference, maxLag: Number(maxLag || MAX_LAG), stallSec: Number(stallSec || STALL_SEC) };
  });

const TEXT = {
  en: {
    container: (c, s) => `container ${c}: ${s}`,
    rpcDown: (e) => `node RPC not responding: ${e}`,
    noPeers: "no peers",
    lag: (n) => `behind the network by ${n} blocks`,
    stall: (h, m) => `finality stuck at #${h} for more than ${m} min`,
    status: (s) =>
      `${s.name}: ${s.container}\nPeers: ${s.peers ?? "?"}, ${s.syncing ? "catching up" : "in sync"}\n` +
      `Finalized: #${s.local ?? "?"} (network #${s.public ?? "?"}, lag ${s.lag ?? "?"})`,
    problem: (n) => `[DOWN] FLOP ${n}: problem`,
    recovered: (n) => `[OK] FLOP ${n}: recovered`,
    friendLost: (f, l, p) => `${f}: signature in ${l}% of our proofs over the last hour, ${p}% on the reference.`,
    friendOk: (f, l, p) => `${f}: back to normal, ${l}% in our proofs, ${p}% on the reference.`,
    labels: (n) => `${n}: label change`,
    stateNames: { open: "reopened", closed: "closed" },
    labelSorted: (who, cats) => `Nothing changed in substance: ${who ? `${who} only` : "only"} sorted the issue into categories (${cats}). No action needed.`,
    labelBy: (who) => (who ? `Label change by ${who}.` : ""),
    labelCat: {},
    labelEvent: {},
    labelYours: { "status:needs-info": "This is our issue: we need to answer, otherwise it goes stale in 14 days." },
    mine: "mine",
    state: (n, st) => `${n}: issue ${TEXT.ru.stateNames[st] || st}`,
    linked: "Connected. Commands: /status",
    help: "Commands:\n/status - node state\n/digest - daily digest\n/help - this list",
    commands: [["menu", "Menu with sections"], ["status", "Node state"], ["digest", "Daily digest"], ["help", "What the bot does"]],
    disk: (p, free, total) => `disk ${p}: ${free} GB free of ${total} GB`,
    diskLow: "[DISK] free space is low",
    diskOk: "[OK] disk space is fine again",
    mem: (n, rss, avail) => `${n}: node process ${rss} GB, RAM available ${avail} GB`,
    memHigh: "[MEMORY] node memory is high",
    memOk: "[OK] node memory is back to normal",
    memBack: "[OK] a full day without crashes and with normal node memory: memory alerts are on again",
    crashTitle: (n, k) => `[RESTART] FLOP ${n}: node went down and Docker brought it back${k > 1 ? `, ${k} times` : ""}`,
    crashLate: (n, min) => `[DOWN] FLOP ${n}: node restarted after a crash and is not in sync after ${min} min`,
    crashLine: (at, ram, seat, min) => `${at} UTC: ${ram == null ? "RAM before it unknown" : ram.low ? `probably out of memory (${ram.gb} GB RAM left)` : `${ram.gb} GB RAM was free, so memory is not the likely cause`}; ${seat == null ? "committee unknown" : seat ? "<b>on the finality committee</b>" : "not on the committee"}${min == null ? "" : `; in sync after ${min} min`}`,
    statTitle: (n, from, to, k) => `[STATS] FLOP ${n}, ${from} to ${to} UTC: ${k ? `crashes: ${k}` : "no crashes"}`,
    statCause: (oom, n) => `Cause: ${oom === n ? "out of memory every time" : `out of memory: ${oom}, other or unknown: ${n - oom}`}`,
    statSeat: (times, unknown) => `On the finality committee: ${times.length ? `<b>${times.length}</b> (${times.join(", ")})` : "none"}${unknown ? `, unknown: ${unknown}` : ""}`,
    statBack: (min) => `Docker restarted it, back in sync within ${min} min`,
    statDay: (k) => `Last 24 hours: ${k}`,
    statNow: (ok, rss, avail) => `Now: ${ok ? "in sync" : "<b>not in sync</b>"}, node uses ${rss} GB, ${avail} GB RAM available`,
    digest: "Daily digest",
    valOut: (n) => `[DOWN] FLOP ${n}: validator dropped out of the active set`,
    valIn: (n) => `[OK] FLOP ${n}: validator is in the active set`,
    noBlocks: (n, min) => `[DOWN] FLOP ${n}: validator prepared no blocks in ${min} min`,
    blocksOk: (n) => `[OK] FLOP ${n}: validator prepares blocks again`,
    share: (got, exp, h) => `${got} blocks in ${h} h, about ${exp} expected for our share of the set`,
    lowShare: (n) => `[DOWN] FLOP ${n}: validator prepares far fewer blocks than its share`,
    shareOk: (n) => `[OK] FLOP ${n}: validator block share is normal again`,
    release: "New FLOP release",
    canon: (ok, all, h) => `of ${all} own blocks in ${h} h, ${ok} made it into the finalized chain (lost ${all ? ((100 * (all - ok)) / all).toFixed(1) : 0}%)`,
    netLost: (p) => `across the network (blocks our node saw) ${p.toFixed(1)}% are lost`,
    lostHigh: (n) => `[DOWN] FLOP ${n}: own blocks are lost much more often than across the network`,
    lostOk: (n) => `[OK] FLOP ${n}: own block loss is back to the network level`,
    daAudits: (items) => `[NEWS] FLOP: DA audits have started on the chain (${items}). Our DA shares one read limit among all clients (#3220): time to decide on the --trusted-proxy fix`,
    daAuditFail: (n, total) => `[DOWN] FLOP: our DA failed ${n} audit(s), ${total} in total`,
    wdRestart: (n, lag, dry) => `[RESTART] FLOP ${n}: node stopped following the chain (${lag == null ? "no height in logs or RPC" : `behind by ${lag} blocks`}), ${dry ? "dry run, NOT restarting" : "restarting the container"}`,
    wdDone: (n, ok, err) => (ok ? `[RESTART] FLOP ${n}: container restarted, waiting for it to catch up` : `[DOWN] FLOP ${n}: restart failed: ${err}`),
    wdExhausted: (n, k, h) => `[DOWN] FLOP ${n}: node still stuck after ${k} automatic restarts in ${h} h, no more restarts until it recovers. Needs a human.`,
    wdEvidence: (dir) => `logs and thread stacks saved to ${dir}`,
    image: (img) => `New image tag ${img}`,
    join: (j) => `Join: ${j.phase}${j.failedStep ? `, step ${j.failedStep}` : ""}${j.errorClass ? `, ${j.errorClass}` : ""}`,
    dTitle: "Daily digest",
    dWhen: (d) => `${d.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}, ${d.toISOString().slice(11, 16)} UTC`,
    dAllOk: "All good, nothing to do.",
    dAttention: "Needs attention:",
    dValidator: (n) => `Validator (${n})`,
    dActive: (a, r) => (a == null ? "Active set could not be read." : !a ? "NOT in the active set." : r ? `In the active set, rank <b>${r.place} of ${r.total}</b> by blocks.` : "In the active set."),
    dBlocks: (r) => `<b>${r.blocks}</b> of its blocks in the chain over 24 h: ${r.ratioPct}% of the fair share, the middle of the ranking has ${r.medianPct}%.`,
    dLost: (lost, all, net) => `Lost ${((100 * lost) / all).toFixed(1)}% of own blocks (${lost} of ${all}): other blocks took their place.${net == null ? "" : ` Across the network: ${net.toFixed(1)}%.`}`,
    dShare: (got, exp, h) => `Last ${h} h: ${got} blocks, about ${exp} expected.`,
    dSeat: (seated, n, size) => (seated ? `Holds a block-producer seat this session (${n} seats of ${size}).` : `No block-producer seat this session (${n} seats of ${size} drawn per session), so no blocks are expected now.`),
    dFriends: "Friends' signatures in finality over 24 h",
    dFriend: (f, l, p) => `${f}: ${l} here, ${p} on the public node`,
    dNodes: "Nodes",
    dNode: (n, s, up) => `<b>${n}</b>: ${s}. ${up}`,
    dSynced: (peers, lag) => `in sync, ${peers} peers, ${lag} blocks behind`,
    dSyncing: (peers, lag) => `catching up, ${peers} peers, ${lag} blocks behind`,
    dUp: (ms, r) => { const d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5); return `Up ${d ? d + (d === 1 ? " day" : " days") : h + " h"}, ${r ? "restarts: " + r : "no restarts"}.`; },
    dDisk: (free, total) => `Disk: ${free} of ${total} GB free.`,
    dTech: "For cross-checks",
    dHash: (n, h, ok) => `${n}: block #${h} ${ok ? "matches" : "DOES NOT match"} the public node`,
    dIssue: {
      inactive: "validator is not in the active set", silent: "validator has not prepared blocks for a while", low: "validator prepares far fewer blocks than its share",
      lost: "many own blocks are lost", hash: (n) => `${n}: finalized block differs from the public node`, friend: (f) => `${f}: signature rarely reaches our node`, disk: "low disk space",
    },
  },
  ru: {
    container: (c, s) => `контейнер ${c}: ${s}`,
    rpcDown: (e) => `RPC ноды не отвечает: ${e}`,
    noPeers: "нет пиров",
    lag: (n) => `отстаёт от сети на ${n} блоков`,
    stall: (h, m) => `финализация стоит на #${h} дольше ${m} мин`,
    status: (s) =>
      `${s.name}: ${s.container}\nПиры: ${s.peers ?? "?"}, ${s.syncing ? "догоняет сеть" : "в синхроне с сетью"}\n` +
      `Финализировано: #${s.local ?? "?"} (сеть #${s.public ?? "?"}, отставание ${s.lag ?? "?"})`,
    problem: (n) => `[СБОЙ] FLOP ${n}: проблема`,
    recovered: (n) => `[OK] FLOP ${n}: снова в порядке`,
    friendLost: (f, l, p) => `${f}: подпись редко доходит до нашей ноды. За час у нас ${l}%, на публичной ноде ${p}%. Проверьте соединение между нодами.`,
    friendOk: (f, l, p) => `${f}: снова в норме, у нас ${l}%, на публичной ноде ${p}%.`,
    labels: (n) => `${n}: изменение меток`,
    stateNames: { open: "снова открыта", closed: "закрыта" },
    labelSorted: (who, cats) => `По сути ничего не изменилось: ${who ? `мейнтейнер ${who} только` : "только"} отнёс issue к категориям (${cats}). Делать ничего не нужно.`,
    labelBy: (who) => (who ? `Метку поменял мейнтейнер ${who}.` : ""),
    // Category labels only sort issues; meanings follow the label descriptions in flop-labs/network.
    labelCat: {
      "area:node": "нода", "area:economics": "экономика", "area:verification": "проверка вычислений", "area:docs": "документация",
      "area:gateway": "шлюз и API", "area:yellowpaper": "спецификация",
      "type:bug": "баг", "type:feature": "новая возможность", "type:critique": "критика механизма", "type:question": "вопрос",
      "type:application": "заявка оператора", "net:devnet": "девнет", "net:testnet": "тестнет", "net:mainnet": "мейннет",
      "intake:operator": "заявка команды", "role:validator": "заявка на валидатора", "role:rpc": "заявка на RPC",
      "intake:model-upload": "загрузка модели",
    },
    // Labels that change where the issue stands: [when added, when removed].
    labelEvent: {
      "status:triage": ["Поставлено в очередь на разбор, мейнтейнеры ещё не смотрели.", "Мейнтейнеры начали разбор."],
      "status:accepted": ["Мейнтейнеры подтвердили проблему и возьмут её в работу.", "Снята отметка «подтверждено, в работе»."],
      "status:needs-info": ["Мейнтейнеры ждут ответа от автора. Без ответа через 14 дней issue устареет.", "Ответа от автора больше не ждут."],
      "status:moved-to-core": ["Перенесено в репозиторий с кодом: будут чинить там.", ""],
      "status:wontfix": ["Мейнтейнеры решили этим не заниматься.", "Решение «не делать» отменено."],
      "status:intake": ["Заявка в очереди на рассмотрение командой FLOP.", "Заявка вышла из очереди на рассмотрение."],
      "intake:sync-qualified": ["FLOP проверил ноду: личность, синхронизацию и перезапуск.", "Снята отметка о проверке ноды."],
      "intake:validator-active": ["FLOP подтвердил, что валидатор активирован.", "Снята отметка об активации валидатора."],
      "intake:rpc-active": ["RPC-нода включена в публичный пул.", "RPC-нода убрана из публичного пула."],
      stale: ["Помечено устаревшим: закроется через 7 дней, если никто не напишет.", "Отметка «устарело» снята, закрытие отменено."],
    },
    labelYours: { "status:needs-info": "Это наша issue: нужно ответить, иначе через 14 дней она устареет." },
    mine: "наша",
    state: (n, st) => `${n}: issue ${st}`,
    linked: "Подключено. Команды: /status",
    help: "Команды:\n/status - состояние нод\n/digest - ежедневная сводка\n/help - этот список",
    commands: [["menu", "Меню с разделами"], ["status", "Состояние нод"], ["digest", "Ежедневная сводка"], ["help", "Что умеет бот"]],
    disk: (p, free, total) => `диск ${p}: свободно ${free} из ${total} ГБ`,
    diskLow: "[ДИСК] мало свободного места",
    diskOk: "[OK] места на диске снова достаточно",
    mem: (n, rss, avail) => `${n}: процесс ноды ${rss} ГБ, свободно RAM ${avail} ГБ`,
    memHigh: "[ПАМЯТЬ] нода занимает много памяти",
    memOk: "[OK] память ноды снова в норме",
    memBack: "[OK] сутки без падений, память ноды в норме: сигналы о памяти снова включены",
    crashTitle: (n, k) => `[ПЕРЕЗАПУСК] FLOP ${n}: нода упала, Docker её поднял${k > 1 ? `, таких случаев: ${k}` : ""}`,
    crashLate: (n, min) => `[СБОЙ] FLOP ${n}: нода перезапустилась после падения и за ${min} мин не догнала сеть`,
    crashLine: (at, ram, seat, min) => `${at} UTC: ${ram == null ? "память перед падением неизвестна" : ram.low ? `похоже, кончилась память (оставалось ${ram.gb} ГБ)` : `свободно было ${ram.gb} ГБ, на нехватку памяти не похоже`}; ${seat == null ? "комитет неизвестен" : seat ? "<b>была в комитете</b>" : "вне комитета"}${min == null ? "" : `; догнала сеть за ${min} мин`}`,
    statTitle: (n, from, to, k) => `[СТАТИСТИКА] FLOP ${n}, ${from}–${to} UTC: ${k ? `падений: ${k}` : "падений не было"}`,
    statCause: (oom, n) => `Причина: ${oom === n ? "каждый раз кончалась память" : `кончилась память: ${oom}, другое или неизвестно: ${n - oom}`}`,
    statSeat: (times, unknown) => `Во время комитета: ${times.length ? `<b>${times.length}</b> (${times.join(", ")})` : "ни разу"}${unknown ? `, неизвестно: ${unknown}` : ""}`,
    statBack: (min) => `Docker поднимал её сам, догоняла сеть не дольше ${min} мин`,
    statDay: (k) => `За последние 24 часа: ${k}`,
    statNow: (ok, rss, avail) => `Сейчас: ${ok ? "в синхроне" : "<b>не в синхроне</b>"}, нода занимает ${rss} ГБ, свободно ${avail} ГБ`,
    digest: "Ежедневная сводка",
    valOut: (n) => `[СБОЙ] FLOP ${n}: валидатор выпал из активного набора`,
    valIn: (n) => `[OK] FLOP ${n}: валидатор в активном наборе`,
    noBlocks: (n, min) => `[СБОЙ] FLOP ${n}: валидатор не подготовил ни одного блока за ${min} мин`,
    blocksOk: (n) => `[OK] FLOP ${n}: валидатор снова готовит блоки`,
    share: (got, exp, h) => `${got} блоков за ${h} ч, по доле в наборе ожидается около ${exp}`,
    lowShare: (n) => `[СБОЙ] FLOP ${n}: валидатор готовит заметно меньше блоков, чем положено по доле`,
    shareOk: (n) => `[OK] FLOP ${n}: доля блоков валидатора снова в норме`,
    release: "Новый релиз FLOP",
    canon: (ok, all, h) => `из ${all} своих блоков за ${h} ч в финализированную цепь попало ${ok} (потеряно ${all ? ((100 * (all - ok)) / all).toFixed(1) : 0}%)`,
    netLost: (p) => `по сети (блоки, которые видела наша нода) теряется ${p.toFixed(1)}%`,
    lostHigh: (n) => `[СБОЙ] FLOP ${n}: свои блоки теряются заметно чаще, чем в среднем по сети`,
    lostOk: (n) => `[OK] FLOP ${n}: потери своих блоков снова на уровне сети`,
    daAudits: (items) => `[НОВОСТЬ] FLOP: в сети начались аудиты DA (${items}). У нашего DA лимит чтений общий на всех клиентов (#3220): пора решать с исправлением --trusted-proxy`,
    daAuditFail: (n, total) => `[СБОЙ] FLOP: наш DA провалил аудитов: ${n}, всего ${total}`,
    wdRestart: (n, lag, dry) => `[ПЕРЕЗАПУСК] FLOP ${n}: нода перестала идти за сетью (${lag == null ? "высоты нет ни в логах, ни в RPC" : `отстала на ${lag} блоков`}), ${dry ? "тестовый режим, НЕ перезапускаю" : "перезапускаю контейнер"}`,
    wdDone: (n, ok, err) => (ok ? `[ПЕРЕЗАПУСК] FLOP ${n}: контейнер перезапущен, ждём, пока догонит сеть` : `[СБОЙ] FLOP ${n}: перезапуск не удался: ${err}`),
    wdExhausted: (n, k, h) => `[СБОЙ] FLOP ${n}: нода всё ещё стоит после ${k} автоперезапусков за ${h} ч, больше не перезапускаю, пока не восстановится. Нужен человек.`,
    wdEvidence: (dir) => `логи и стеки потоков сохранены в ${dir}`,
    image: (img) => `Новый тег образа ${img}`,
    join: (j) => `Join: ${j.phase}${j.failedStep ? `, шаг ${j.failedStep}` : ""}${j.errorClass ? `, ${j.errorClass}` : ""}`,
    dTitle: "Сводка за сутки",
    dWhen: (d) => `${d.getUTCDate()} ${["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"][d.getUTCMonth()]}, ${d.toISOString().slice(11, 16)} UTC`,
    dAllOk: "Всё в порядке, ничего делать не нужно.",
    dAttention: "Требует внимания:",
    dValidator: (n) => `Валидатор (${n})`,
    dActive: (a, r) => (a == null ? "Не удалось прочитать активный набор." : !a ? "НЕ в активном наборе." : r ? `В активном наборе, место <b>${r.place} из ${r.total}</b> по блокам.` : "В активном наборе."),
    dBlocks: (r) => `За сутки в цепи <b>${r.blocks}</b> его блоков: ${r.ratioPct}% от положенной доли, у середины рейтинга ${r.medianPct}%.`,
    dLost: (lost, all, net) => `Потеряно ${((100 * lost) / all).toFixed(1)}% своих блоков (${lost} из ${all}): их место заняли чужие.${net == null ? "" : ` По сети: ${net.toFixed(1)}%.`}`,
    dShare: (got, exp, h) => `За последние ${h} ч: ${got} блоков при ожидаемых ${exp}.`,
    dSeat: (seated, n, size) => (seated ? `В этой сессии держит место производителя блоков (${n} мест из ${size}).` : `В этой сессии без места производителя (разыгрывается ${n} мест из ${size} на сессию), блоков сейчас не ждём.`),
    dFriends: "Подписи друзей в финализации за сутки",
    dFriend: (f, l, p) => `${f}: у нас ${l}, на публичной ноде ${p}`,
    dNodes: "Ноды",
    dNode: (n, s, up) => `<b>${n}</b>: ${s}. ${up}`,
    dSynced: (peers, lag) => `в синхроне, пиров ${peers}, отставание ${lag}`,
    dSyncing: (peers, lag) => `догоняет сеть, пиров ${peers}, отставание ${lag}`,
    dUp: (ms, r) => {
      const d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5);
      const w = (n, a, b, c) => (n % 10 === 1 && n % 100 !== 11 ? a : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? b : c);
      return `Работает ${d ? `${d} ${w(d, "день", "дня", "дней")}` : `${h} ч`}, ${r ? `перезапусков: ${r}` : "без перезапусков"}.`;
    },
    dDisk: (free, total) => `Диск: свободно ${free} из ${total} ГБ.`,
    dTech: "Для сверки",
    dHash: (n, h, ok) => `${n}: блок #${h} ${ok ? "совпадает" : "НЕ совпадает"} с публичной нодой`,
    dIssue: {
      inactive: "валидатор не в активном наборе", silent: "валидатор давно не готовил блоков", low: "валидатор готовит заметно меньше блоков, чем положено",
      lost: "теряется много своих блоков", hash: (n) => `${n}: финализированный блок расходится с публичной нодой`, friend: (f) => `${f}: подпись редко доходит до нашей ноды`, disk: "мало места на диске",
    },
  },
};
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
let T = TEXT[state.lang || env.BOT_LANG] || TEXT.en;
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

// Every message carries the menu keyboard, so a section is one tap away from any alert.
function send(text, silent = false) {
  if (!CHAT) return;
  return tg("sendMessage", { chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true, disable_notification: silent, reply_markup: keyboard() })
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

function containerState(name) {
  try {
    return execFileSync("docker", ["inspect", "-f", "{{.State.Status}}", name], { encoding: "utf8" }).trim();
  } catch {
    return "missing";
  }
}

async function nodeStatus(node) {
  const s = { name: node.name, container: containerState(node.container) };
  try {
    const h = await rpc(node.local, "system_health");
    s.peers = h.peers;
    s.syncing = h.isSyncing;
    s.local = await finalizedHeight(node.local);
  } catch (e) {
    s.rpcError = e.message;
  }
  try {
    s.public = await finalizedHeight(node.reference);
  } catch {}
  if (s.local != null && s.public != null) s.lag = s.public - s.local;
  return s;
}

function problems(node, s, st) {
  const p = [];
  if (s.container !== "running") p.push(T.container(node.container, s.container));
  else if (s.rpcError) p.push(T.rpcDown(s.rpcError));
  if (s.peers === 0) p.push(T.noPeers);
  if (s.lag != null && s.lag > node.maxLag) p.push(T.lag(s.lag));
  if (s.local != null) {
    if (st.lastFinal !== s.local) {
      st.lastFinal = s.local;
      st.lastFinalAt = Date.now();
    } else if (Date.now() - st.lastFinalAt > node.stallSec * 1000) {
      p.push(T.stall(s.local, node.stallSec / 60));
    }
  }
  return p;
}

async function checkNodes() {
  state.nodes ??= {};
  for (const node of NODES) {
    const st = (state.nodes[node.name] ??= {});
    const s = await nodeStatus(node);
    const p = problems(node, s, st);
    const key = p.join("|");
    if (p.length && key !== st.alert) await send(`<b>${T.problem(node.name)}</b>\n${p.join("\n")}\n\n${T.status(s)}`);
    else if (!p.length && st.alert) await send(`<b>${T.recovered(node.name)}</b>\n${T.status(s)}`);
    st.alert = key;
  }
  save();
}

function disks() {
  return DISK_PATHS.map((path) => {
    const st = statfsSync(path);
    const total = st.blocks * st.bsize;
    const free = st.bavail * st.bsize;
    return { path, total: Math.round(total / 1e9), free: Math.round(free / 1e9), pct: (free / total) * 100 };
  });
}

async function checkDisk() {
  const low = disks().filter((d) => d.pct < DISK_MIN_FREE_PCT);
  const text = disks().map((d) => T.disk(d.path, d.free, d.total)).join("\n");
  if (low.length && !state.diskAlert) await send(`<b>${T.diskLow}</b>\n${text}`);
  else if (!low.length && state.diskAlert) await send(`<b>${T.diskOk}</b>\n${text}`);
  state.diskAlert = low.length > 0;
  save();
}

const gb = (kb) => Math.round(kb / 1048576);
const meminfo = (file, key) => Number(readFileSync(file, "utf8").match(new RegExp(`^${key}:\\s+(\\d+)`, "m"))?.[1]);

function memory() {
  const avail = gb(meminfo("/proc/meminfo", "MemAvailable"));
  return NODES.map((node) => {
    try {
      const pid = execFileSync("docker", ["inspect", "-f", "{{.State.Pid}}", node.container], { encoding: "utf8" }).trim();
      return { name: node.name, rss: gb(meminfo(`/proc/${pid}/status`, "VmRSS")), avail };
    } catch {
      return null;
    }
  }).filter((m) => m && Number.isFinite(m.rss));
}

// Heavy DA state queries (#2399) swing the node by 10-15 GB every few minutes, so a peak alone means nothing.
// Alert when even the lowest point of the last 10 minutes is high, or when RAM is really running out.
const MEM_WINDOW = 10;
const memSamples = [];

async function checkMemory() {
  const mem = memory();
  if (!mem.length) return;
  memSamples.push({ rss: Math.max(...mem.map((m) => m.rss)), avail: mem[0].avail });
  if (memSamples.length > MEM_WINDOW) memSamples.shift();
  const full = memSamples.length === MEM_WINDOW;
  const floor = Math.min(...memSamples.map((m) => m.rss));
  const lowest = Math.min(...memSamples.map((m) => m.avail));
  const high = mem[0].avail < MEM_MIN_AVAIL_GB || (full && floor >= MEM_MAX_RSS_GB);
  if (reportHours()) {
    state.memAlert = false; // samples are still needed to tell why the node died
    const since = cr.calmFrom(state.memCalm?.since, high, state.crash?.[VAL_NODE]?.hist?.at(-1), Date.now());
    state.memCalm = { since };
    if (since && Date.now() - since >= 86400_000 && (await send(`<b>${T.memBack}</b>`))?.ok) state.memCalm.done = true;
    save();
    return;
  }
  const calm = full && floor < MEM_MAX_RSS_GB - 4 && lowest >= MEM_MIN_AVAIL_GB + 4;
  if (high === !!state.memAlert || (!high && !calm)) return;
  const text = mem.map((m) => T.mem(m.name, m.rss, m.avail)).join("\n");
  await send(`<b>${high ? T.memHigh : T.memOk}</b>\n${text}`);
  state.memAlert = high;
  save();
}

// Whether the node was on the finality committee just before it died, from its own log. Null when the log does not say.
async function seatBefore(container, at) {
  const lines = await wd.logLines(container, at - 30 * 60_000, at, /not in committee for session|starting AlephBFT session/);
  const last = lines.at(-1);
  return last ? last.includes("starting AlephBFT") : null;
}

async function crashReport(node, c, hhmm) {
  const now = Date.now(), slot = cr.slot(now, CRASH_REPORT_HOURS);
  if (c.slot === slot) return;
  const s = await nodeStatus(node), m = memory().find((x) => x.name === node.name);
  const st = cr.stats(c.list.filter((x) => !x.counted), c.hist || [], now);
  const text = [`<b>${T.statTitle(node.name, hhmm(c.sentAt || now - CRASH_REPORT_HOURS * 3600_000), hhmm(now), st.n)}</b>`];
  if (st.n) text.push(T.statCause(st.oom, st.n), T.statSeat(st.seat.map(hhmm), st.seatUnknown));
  if (st.slowest) text.push(T.statBack(st.slowest));
  text.push(T.statDay(st.day), T.statNow(s.lag != null && !s.syncing && s.lag <= cr.DEFAULTS.syncLag, m?.rss ?? "?", m?.avail ?? "?"));
  const sent = await send(text.join("\n"), cr.quiet(now));
  if (!sent?.ok) return; // try again in a minute
  c.slot = slot;
  c.sentAt = now;
  c.list = c.list.filter((x) => !x.backAt).map((x) => ({ ...x, counted: true }));
}

// A crash is followed by an automatic Docker restart within seconds, so nothing else here would notice it.
async function checkCrashes() {
  state.crash ??= {};
  for (const node of NODES) {
    const c = (state.crash[node.name] ??= { list: [] });
    let now;
    try {
      const [startedAt, restarts] = execFileSync("docker", ["inspect", "-f", "{{.State.StartedAt}} {{.RestartCount}}", node.container], { encoding: "utf8" }).trim().split(" ");
      now = { startedAt: Date.parse(startedAt), restarts: Number(restarts) };
    } catch {
      continue;
    }
    if (cr.crashed(c.last, now)) {
      const low = memSamples.length ? Math.min(...memSamples.map((m) => m.avail)) : null;
      c.list.push({
        at: now.startedAt,
        ram: low == null ? null : { gb: low, low: low <= cr.DEFAULTS.lowRamGb },
        seat: await seatBefore(node.container, now.startedAt).catch(() => null),
      });
      c.hist = [...(c.hist || []), now.startedAt].filter((t) => Date.now() - t < 86400_000);
    }
    c.last = now;
    const open = c.list.filter((x) => !x.backAt);
    if (open.length) {
      const s = await nodeStatus(node);
      if (s.lag != null && !s.syncing && s.lag <= cr.DEFAULTS.syncLag) for (const x of open) x.backAt = Date.now();
    }
    const { late, group } = cr.due(c.list, c.sentAt, Date.now());
    const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
    const line = (x) => T.crashLine(hhmm(x.at), x.ram, x.seat, x.backAt ? Math.max(1, Math.round((x.backAt - x.at) / 60_000)) : null);
    if (late.length) {
      await send(`<b>${T.crashLate(node.name, Math.round((Date.now() - late[0].at) / 60_000))}</b>\n${late.map(line).join("\n")}`);
      for (const x of late) x.late = true;
    }
    if (reportHours() && node.name === VAL_NODE) {
      await crashReport(node, c, hhmm);
      continue;
    }
    if (group.length) {
      await send(`<b>${T.crashTitle(node.name, group.length)}</b>\n${group.map(line).join("\n")}`);
      c.list = c.list.filter((x) => !group.includes(x));
      c.sentAt = Date.now();
    }
  }
  save();
}

function uptime(container) {
  try {
    const [started, restarts] = execFileSync("docker", ["inspect", "-f", "{{.State.StartedAt}} {{.RestartCount}}", container], { encoding: "utf8" }).trim().split(" ");
    return T.dUp(Date.now() - Date.parse(started), Number(restarts));
  } catch {
    return T.container(container, "missing");
  }
}

async function finalizedHash(url, height) {
  return rpc(url, "chain_getBlockHash", [height]);
}

// Our hash at a finalized height against the public node's. The public endpoint balances over several nodes,
// one of which can lag behind, so a mismatch is asked again before it counts. Null when the public side has no answer.
async function hashMatch(node, h, tries = 3, pauseMs = 10000) {
  let a, b;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, pauseMs));
    [a, b] = await Promise.all([finalizedHash(node.local, h), finalizedHash(node.reference, h).catch(() => null)]);
    if (b && a === b) return { a, ok: true };
  }
  return b ? { a, ok: false } : null;
}

const SESSION_VALIDATORS = "0xcec5070d609dd3497f72bde07fc96ba088dcde934c658227ee1dfafcd6e16903";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// SS58 address to the hex public key it carries (1 or 2 byte network prefix, 2 byte checksum).
function ss58Key(addr) {
  let n = 0n;
  for (const c of addr) n = n * 58n + BigInt(B58.indexOf(c));
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const prefix = parseInt(hex.slice(0, 2), 16) < 64 ? 2 : 4;
  return hex.slice(prefix, prefix + 64);
}

// Active set as a SCALE Vec<AccountId32>: { size, active } for our validator, or null when unreadable.
async function activeSet(node) {
  try {
    const hex = (await rpc(node.local, "state_getStorage", [SESSION_VALIDATORS])).slice(2);
    const b = parseInt(hex.slice(0, 2), 16);
    const size = (b & 3) === 0 ? b >> 2 : (b & 3) === 1 ? parseInt(hex.slice(2, 4) + hex.slice(0, 2), 16) >> 2 : null;
    return { size, active: hex.includes(ss58Key(VAL_ADDR)) };
  } catch {
    return null;
  }
}

// Block-producer seats (pallet ProducerCommittee, node v0.1.790+): BABE authors only the seats drawn for the session.
// { n, seated } from Babe.Authorities and our BABE key (the first key in Session.NextKeys), or null when unreadable.
const BABE_AUTHORITIES = "0x" + twox128("Babe") + twox128("Authorities");
let ourBabe = null;
async function producerSeat(node) {
  try {
    if (!ourBabe) {
      const k = "0x" + twox128("Session") + twox128("NextKeys") + twox64Concat(Buffer.from(ss58Key(VAL_ADDR), "hex"));
      const v = await rpc(node.local, "state_getStorage", [k]);
      if (!v || v.length < 66) return null;
      ourBabe = v.slice(2, 66);
    }
    const b = Buffer.from((await rpc(node.local, "state_getStorage", [BABE_AUTHORITIES])).slice(2), "hex");
    const m = b[0] & 3, off = m === 0 ? 1 : 2;
    const n = m === 0 ? b[0] >> 2 : b.readUInt16LE(0) >> 2;
    let seated = false;
    for (let i = 0, o = off; i < n; i++, o += 40) if (b.subarray(o, o + 32).toString("hex") === ourBabe) seated = true;
    return { n, seated };
  } catch {
    return null;
  }
}

function blocksSince(node, since) {
  try {
    const out = execFileSync("sh", ["-c", 'docker logs --since "$2" "$1" 2>&1 | grep -c "Pre-sealed block" || true', "sh", node.container, since], { encoding: "utf8" });
    return Number(out.trim());
  } catch {
    return null;
  }
}

// Validator section of the digest; pushes what needs attention into issues.
async function validatorSection(node, issues) {
  const set = await activeSet(node);
  const r = await rankValidators(node).catch((e) => (console.error("rank:", e.message), null));
  const out = [`<b>${T.dValidator(node.name)}</b>`, T.dActive(set?.active ?? null, set?.active ? r : null)];
  if (r) out.push(T.dBlocks(r));
  const day = (state.valCanon || []).filter((x) => Date.now() - x.t < 24 * 3600_000);
  const lost = day.filter((x) => !x.ok).length;
  if (day.length) out.push(T.dLost(lost, day.length, netLostPct(24)));
  if (state.valShare) out.push(T.dShare(state.valShare.got, state.valShare.expected, state.valShare.hours));
  const seat = set?.active ? await producerSeat(node) : null;
  if (seat && set.size && seat.n < set.size) out.push(T.dSeat(seat.seated, seat.n, set.size));
  if (set?.active === false) issues.push(T.dIssue.inactive);
  if (state.valSilent) issues.push(T.dIssue.silent);
  if (state.valLow) issues.push(T.dIssue.low);
  if (state.valLostHigh) issues.push(T.dIssue.lost);
  return out.join("\n");
}

// Alerts when our validator leaves or rejoins the active set, and when it stops preparing blocks.
// The silence window grows with the set: about 20 expected turns, at least 30 minutes.
async function checkValidator() {
  const node = NODES.find((n) => n.name === VAL_NODE);
  if (!VAL_ADDR || !node) return;
  const set = await activeSet(node);
  if (!set) return;
  if (state.valActive != null && set.active !== state.valActive) await send(`<b>${set.active ? T.valIn(node.name) : T.valOut(node.name)}</b>`);
  state.valActive = set.active;
  if (set.active) {
    // Silence counts only while we hold a producer seat: about 20 expected turns among the seats, at least 15 min.
    const seat = await producerSeat(node);
    const seats = seat?.n || set.size || 60;
    if (seat && !seat.seated) (state.valSeatT = null), (state.valSilent = false);
    else state.valSeatT ??= Date.now();
    const min = Math.max(15, Math.ceil((seats * 20) / 60));
    const seated = state.valSeatT != null && Date.now() - state.valSeatT >= min * 60_000;
    const n = seated ? blocksSince(node, `${min}m`) : null;
    if (n != null) {
      const silent = n === 0;
      if (silent && !state.valSilent) await send(`<b>${T.noBlocks(node.name, min)}</b>`);
      else if (!silent && state.valSilent) await send(`<b>${T.blocksOk(node.name)}</b>`);
      state.valSilent = silent;
    }
    await checkShare(node, set.size, seat);
    await recordBalance(node).catch((e) => console.error("balance:", e.message));
    await checkCanonical(node);
  } else state.valSamples = [];
  save();
}

async function rpcBatch(url, calls, chunk = 500) {
  const out = [];
  for (let i = 0; i < calls.length; i += chunk) {
    const body = calls.slice(i, i + chunk).map(([method, params], id) => ({ id, jsonrpc: "2.0", method, params }));
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const res = await r.json();
    if (!Array.isArray(res)) throw new Error(res.error?.message || "batch failed");
    res.sort((a, b) => a.id - b.id);
    out.push(...res.map((x) => x.result));
  }
  return out;
}

// Canonical blocks of each active validator over the last `hours`, against its fair share: per BABE epoch, the
// epoch's blocks divided by the set size. The author is the BABE pre-digest authority index, which follows the
// order of Session.Validators. The epoch length is checked against Babe.EpochIndex before anything is counted.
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
  const me = ss58Key(VAL_ADDR);
  const place = rows.findIndex((r) => r.v === me) + 1;
  if (!place) return null;
  const pct = (x) => Math.round(x * 100);
  return {
    place, total: rows.length, blocks: rows[place - 1].blocks, ratioPct: pct(rows[place - 1].ratio),
    medianPct: pct(rows[Math.floor(rows.length / 2)].ratio), silent: rows.filter((r) => r.blocks === 0).length,
  };
}

// Own blocks ("Pre-sealed ... Hash now 0x...") checked against the canonical hash at their height once finalized.
// A lost block is one that some other block replaced. Network loss comes from every block our node imported
// ("Imported #N (parent → hash)", sampled every 10th height): the share whose hash is not canonical once finalized.
// Alerts when over 20% of own blocks in the last 6 h are lost (at least 30 blocks) and the excess over the network
// rate is beyond chance: z > 3 (binomial, own block count at the network rate). Clears when under 12% or z < 1.5.
// Without a network rate it falls back to 20% / 12%.
async function checkCanonical(node) {
  const now = Date.now();
  const since = new Date(state.valSealedAt || now - 600_000).toISOString();
  let out = "";
  try {
    out = execFileSync("sh", ["-c", 'docker logs --since "$2" "$1" 2>&1 | grep -E "Pre-sealed block for proposal|Imported #[0-9]*0 " || true', "sh", node.container, since], { encoding: "utf8", maxBuffer: 16 << 20 });
  } catch {
    return;
  }
  state.valSealedAt = now;
  state.valPending ??= [];
  const known = new Set(state.valPending.map((x) => x.hash));
  for (const m of out.matchAll(/proposal at (\d+)\. Hash now (0x[0-9a-f]+)/g)) {
    if (!known.has(m[2])) state.valPending.push({ n: Number(m[1]), hash: m[2], t: now });
  }
  state.netPending ??= {};
  for (const m of out.matchAll(/Imported #(\d+) \(\S+ → (0x[0-9a-f]{4}…[0-9a-f]{4})\)/g)) {
    const hs = (state.netPending[m[1]] ??= []);
    if (!hs.includes(m[2])) hs.push(m[2]);
  }
  let fin;
  try {
    fin = await finalizedHeight(node.local);
  } catch {
    return;
  }
  state.valCanon = (state.valCanon || []).filter((x) => now - x.t < 24 * 3600_000);
  // Per UTC day history, kept 90 days, for loss rates over weeks (the log and valCanon only reach back a day).
  if (!state.valDaily) {
    state.valDaily = {};
    for (const x of state.valCanon) {
      const d = (state.valDaily[new Date(x.t).toISOString().slice(0, 10)] ??= { sealed: 0, lost: 0, lostBlocks: [] });
      d.sealed++;
      if (!x.ok) d.lost++;
    }
  }
  const ready = state.valPending.filter((x) => x.n <= fin);
  for (const x of ready) {
    try {
      x.ok = (await rpc(node.local, "chain_getBlockHash", [x.n])) === x.hash;
    } catch {
      return;
    }
    state.valCanon.push({ t: x.t, ok: x.ok });
    const d = (state.valDaily[new Date(x.t).toISOString().slice(0, 10)] ??= { sealed: 0, lost: 0, lostBlocks: [] });
    d.sealed++;
    if (!x.ok) {
      d.lost++;
      d.lostBlocks.push({ n: x.n, hash: x.hash, t: x.t });
    }
  }
  for (const k of Object.keys(state.valDaily)) if (now - Date.parse(k) > 90 * 86400_000) delete state.valDaily[k];
  state.valPending = state.valPending.filter((x) => x.n > fin);
  const heights = Object.keys(state.netPending).map(Number).filter((n) => n <= fin);
  if (heights.length) {
    let canon;
    try {
      canon = await rpcBatch(node.local, heights.map((n) => ["chain_getBlockHash", [n]]));
    } catch {
      canon = null;
    }
    if (canon) {
      let all = 0, lost = 0;
      heights.forEach((n, i) => {
        const c = canon[i] && `${canon[i].slice(0, 6)}…${canon[i].slice(-4)}`;
        for (const h of state.netPending[n]) (all++, h !== c && lost++);
        delete state.netPending[n];
      });
      state.netLost = (state.netLost || []).filter((x) => now - x.t < 24 * 3600_000);
      if (all) state.netLost.push({ t: now, all, lost });
    }
  }
  const six = state.valCanon.filter((x) => now - x.t < 6 * 3600_000);
  if (six.length < 30) return;
  const lost = six.filter((x) => !x.ok).length / six.length;
  const netPct = netLostPct(6);
  let z = Infinity;
  if (netPct != null) {
    const p = Math.min(Math.max(netPct / 100, 0.01), 0.99);
    z = (lost * six.length - p * six.length) / Math.sqrt(six.length * p * (1 - p));
  }
  const high = state.valLostHigh ? lost > 0.12 && z > 1.5 : lost > 0.2 && z > 3;
  let text = T.canon(six.length - six.filter((x) => !x.ok).length, six.length, 6);
  if (netPct != null) text += `\n${T.netLost(netPct)}`;
  if (high && !state.valLostHigh) await send(`<b>${T.lostHigh(node.name)}</b>\n${text}`);
  else if (!high && state.valLostHigh) await send(`<b>${T.lostOk(node.name)}</b>\n${text}`);
  state.valLostHigh = high;
}

// Share of blocks our node imported over the last `hours` that did not end up canonical, or null with under 200 seen.
function netLostPct(hours) {
  const xs = (state.netLost || []).filter((x) => Date.now() - x.t < hours * 3600_000);
  const all = xs.reduce((a, x) => a + x.all, 0);
  return all < 200 ? null : (100 * xs.reduce((a, x) => a + x.lost, 0)) / all;
}

// Compares blocks we prepared over the last ~6 h with what our share of the finalized blocks would give,
// using the active set size of each 5-minute interval.
// Alerts below half of the expected count, clears at 80%, so one slow hour does not flap.
const SHARE_WINDOW = 6 * 3600_000;
async function checkShare(node, size, seat) {
  if (!size) return;
  let h;
  try {
    h = await finalizedHeight(node.local);
  } catch {
    return;
  }
  const now = Date.now();
  state.valSamples = (state.valSamples || []).filter((x) => now - x.t <= SHARE_WINDOW);
  // Each sample keeps how many authors BABE had and whether we were one of them.
  state.valSamples.push({ t: now, h, size: seat?.n || size, seated: seat ? seat.seated : true });
  const first = state.valSamples[0];
  if (now - first.t < SHARE_WINDOW - 600_000) return;
  // Count from our own block records: docker keeps only ~3 h of this node's log, less than the window.
  const own = [...(state.valCanon || []), ...(state.valPending || [])];
  const got = own.length ? own.filter((x) => x.t >= first.t).length : blocksSince(node, new Date(first.t).toISOString());
  // Each interval counts with the set size seen at its end, so a growing set lowers the expectation as it grows.
  // An interval counts only when we held the seat at both ends: the seat can start mid-interval,
  // and judging the first minutes of a seat against a full interval raised a false alert.
  let exp = 0, seatedMs = 0;
  for (let i = 1; i < state.valSamples.length; i++) {
    const a = state.valSamples[i - 1], b = state.valSamples[i];
    if (a.seated !== false && b.seated !== false) {
      exp += (b.h - a.h) / (b.size || size);
      seatedMs += b.t - a.t;
    }
  }
  const expected = Math.round(exp);
  if (got == null || expected < 20 || seatedMs < 30 * 60_000) return;
  state.valShare = { got, expected, hours: Math.round((now - first.t) / 3600_000) };
  const low = state.valLow ? got < expected * 0.8 : got < expected * 0.5;
  if (low && !state.valLow) await send(`<b>${T.lowShare(node.name)}</b>\n${T.share(got, expected, state.valShare.hours)}`);
  else if (!low && state.valLow) await send(`<b>${T.shareOk(node.name)}</b>\n${T.share(got, expected, state.valShare.hours)}`);
  state.valLow = low;
}

// Signatures of listed validators in AlephBFT finality proofs (justification engine "FRNK"), on our node and on
// the reference. An Aleph session is 900 blocks and its number opens the proof. Seat i is the i-th account of
// Aleph.CurrentCommittee that is also in Session.Validators, both read at the session's first block: Session.Validators
// changes halfway through, while seats keep the old order to the end of the session.
const ALEPH_SESSION = 900;
const KEY_ALEPH_COMMITTEE = "0xd39f9508314957b74c787c4abb8c95bb7dda77721f697ffb0ae772ce3c0cdd74";
const FRIEND_STEP = 5; // every 5th finalized block
const FRIEND_HOUR = 3600_000;

function accounts(hex) {
  const b = Buffer.from((hex || "0x").slice(2), "hex");
  const m = b[0] & 3, off = m === 0 ? 1 : m === 1 ? 2 : 4;
  const out = [];
  for (let o = off; o + 32 <= b.length; o += 32) out.push(b.subarray(o, o + 32).toString("hex"));
  return out;
}

// Signature set of a FRNK justification: u64 session, then compact(n) and n x Option<[u8; 64]>. The bytes between
// have varied in length, so the set is found where it parses to exactly the end of the proof.
function proofSeats(block) {
  const j = block?.justifications?.find((x) => String.fromCharCode(...x[0]) === "FRNK");
  if (!j) return null;
  const b = Buffer.from(j[1]);
  const session = Number(b.readBigUInt64LE(0));
  for (let o = 44; o < 200 && o < b.length; o++) {
    const m = b[o] & 3;
    if (m > 1) continue;
    const n = m === 0 ? b[o] >> 2 : (b[o] | (b[o + 1] << 8)) >> 2;
    if (n < 10 || n > 1000) continue;
    const seats = [];
    let p = o + (m === 0 ? 1 : 2);
    for (let i = 0; i < n && p < b.length; i++) {
      if (b[p] === 0) { seats.push(0); p += 1; } else if (b[p] === 1) { seats.push(1); p += 65; } else break;
    }
    if (p === b.length && seats.length === n) return { session, seats };
  }
  return null;
}

async function checkFriends() {
  const node = NODES.find((n) => n.name === VAL_NODE);
  if (!FRIENDS.length || !node) return;
  const top = await finalizedHeight(node.local);
  const from = Math.max(state.friendsTop ?? top - 900, top - 1800) + 1;
  const nums = [];
  for (let n = from; n <= top; n += FRIEND_STEP) nums.push(n);
  if (!nums.length) return;
  const hashes = await rpcBatch(node.local, nums.map((n) => ["chain_getBlockHash", [n]]));
  const [local, pub] = await Promise.all([
    // Full blocks: small batches, the node refuses responses over its size limit.
    rpcBatch(node.local, hashes.map((h) => ["chain_getBlock", [h]]), 20),
    rpcBatch(node.reference, hashes.map((h) => ["chain_getBlock", [h]]), 20),
  ]);
  // Committee seats per Aleph session, read at its first block.
  const sessions = [...new Set(nums.map((n) => Math.floor(n / ALEPH_SESSION)))];
  const starts = await rpcBatch(node.local, sessions.map((x) => ["chain_getBlockHash", [x * ALEPH_SESSION]]));
  const [cc, sv] = await Promise.all([
    rpcBatch(node.local, starts.map((h) => ["state_getStorage", [KEY_ALEPH_COMMITTEE, h]])),
    rpcBatch(node.local, starts.map((h) => ["state_getStorage", [SESSION_VALIDATORS, h]])),
  ]);
  const seatsOf = new Map(sessions.map((x, i) => {
    const set = new Set(accounts(sv[i]));
    return [x, accounts(cc[i]).filter((a) => set.has(a))];
  }));
  const now = Date.now();
  state.friends ??= {};
  for (const f of FRIENDS) {
    const key = ss58Key(f.addr);
    const run = { t: now, l: 0, ln: 0, p: 0, pn: 0 };
    for (let i = 0; i < hashes.length; i++) {
      const order = seatsOf.get(Math.floor(nums[i] / ALEPH_SESSION));
      const seat = order.indexOf(key);
      if (seat < 0) continue;
      // A proof counts only when its session and seat count match the committee it is read against.
      const ok = (x) => x && x.session === Math.floor(nums[i] / ALEPH_SESSION) && x.seats.length === order.length;
      const a = proofSeats(local[i]), b = proofSeats(pub[i]);
      if (ok(a)) { run.l += a.seats[seat]; run.ln++; }
      if (ok(b)) { run.p += b.seats[seat]; run.pn++; }
    }
    const fs = (state.friends[f.name] ??= { runs: [] });
    fs.runs = fs.runs.filter((r) => now - r.t < 24 * FRIEND_HOUR);
    fs.runs.push(run);
    const hour = fs.runs.filter((r) => now - r.t < FRIEND_HOUR);
    const sum = (rs, k) => rs.reduce((x, r) => x + r[k], 0);
    const ln = sum(hour, "ln"), pn = sum(hour, "pn");
    if (ln < 100 || pn < 100) continue; // about an hour of samples
    const l = Math.round((100 * sum(hour, "l")) / ln), p = Math.round((100 * sum(hour, "p")) / pn);
    const lost = p >= 50 && (fs.lost ? l < p - 10 : l < p - 20);
    if (lost && !fs.lost) await send(`<b>${esc(f.name)}</b>\n${T.friendLost(esc(f.name), l, p)}`);
    else if (!lost && fs.lost) await send(`<b>${esc(f.name)}</b>\n${T.friendOk(esc(f.name), l, p)}`);
    fs.lost = lost;
  }
  state.friendsTop = nums.at(-1);
  save();
}

function friendsSection(issues) {
  const rows = FRIENDS.map((f) => {
    const fs = state.friends?.[f.name] || {};
    const rs = fs.runs || [];
    const pct = (k, n) => { const d = rs.reduce((x, r) => x + r[n], 0); return d ? Math.round((100 * rs.reduce((x, r) => x + r[k], 0)) / d) + "%" : "?"; };
    if (fs.lost) issues.push(T.dIssue.friend(esc(f.name)));
    return T.dFriend(esc(f.name), pct("l", "ln"), pct("p", "pn"));
  });
  return [`<b>${T.dFriends}</b>`, ...rows].join("\n");
}

// Verdict first, then the validator, friends and nodes in plain sentences; hashes and peer ids folded at the end.
async function digest() {
  const issues = [], sections = [], nodes = [], tech = [];
  for (const node of NODES) {
    const s = await nodeStatus(node);
    let st;
    if (s.container !== "running") st = T.container(node.container, s.container);
    else if (s.rpcError) st = T.rpcDown(esc(s.rpcError));
    else st = (s.syncing ? T.dSyncing : T.dSynced)(s.peers ?? "?", s.lag ?? "?");
    if (s.container !== "running" || s.rpcError || s.peers === 0 || (s.lag != null && s.lag > node.maxLag)) issues.push(`${node.name}: ${st}`);
    nodes.push(T.dNode(node.name, st, uptime(node.container)));
    if (VAL_ADDR && node.name === VAL_NODE) sections.push(await validatorSection(node, issues));
    if (node.name === VAL_NODE && FRIENDS.length) sections.push(friendsSection(issues));
    if (s.local != null && s.public != null) {
      const h = Math.min(s.local, s.public) - 5;
      try {
        const r = await hashMatch(node, h);
        if (r) {
          tech.push(T.dHash(node.name, h, r.ok), `<code>${r.a}</code>`);
          if (!r.ok) issues.push(T.dIssue.hash(node.name));
        }
      } catch {}
    }
    try {
      tech.push(`peer <code>${await rpc(node.local, "system_localPeerId")}</code>`);
    } catch {}
  }
  const dk = disks();
  if (dk.some((d) => d.pct < DISK_MIN_FREE_PCT)) issues.push(T.dIssue.disk);
  nodes.push(...dk.map((d) => T.dDisk(d.free, d.total)));
  const head = [`<b>${T.dTitle}</b>, ${T.dWhen(new Date())}`, issues.length ? [`<b>${T.dAttention}</b>`, ...issues.map((i) => "- " + i)].join("\n") : T.dAllOk];
  const out = [...head, ...sections, [`<b>${T.dNodes}</b>`, ...nodes].join("\n")];
  if (tech.length) out.push(`<blockquote expandable>${T.dTech}\n${tech.join("\n")}</blockquote>`);
  return out.join("\n\n");
}

async function checkDigest() {
  if (DIGEST_AT) {
    const day = new Date().toISOString().slice(0, 10);
    const due = new Date().toISOString().slice(11, 16) >= DIGEST_AT;
    // On the first run after switching, a time already past today waits for tomorrow.
    if (state.digestDay == null) state.digestDay = due ? day : "";
    else if (due && state.digestDay !== day) {
      state.digestDay = day;
      await send(await digest());
    }
    return save();
  }
  if (!DIGEST_HOURS) return;
  if (state.digestAt && Date.now() - state.digestAt < DIGEST_HOURS * 3600_000) return;
  if (state.digestAt) await send(await digest());
  state.digestAt = Date.now();
  save();
}

function joinStatus() {
  if (!JOIN_STATUS) return null;
  try {
    return JSON.parse(readFileSync(JOIN_STATUS, "utf8"));
  } catch {
    return null;
  }
}

async function checkJoin() {
  const j = joinStatus();
  if (!j) return;
  const key = [j.phase, j.failedStep, j.errorClass].join("|");
  if (state.join != null && key !== state.join) await send(`<b>${esc(T.join(j))}</b>`);
  state.join = key;
  save();
}

const statusAll = async () => {
  const text = (await Promise.all(NODES.map(nodeStatus))).map(T.status).join("\n\n");
  const j = joinStatus();
  return j ? `${text}\n\n${esc(T.join(j))}` : text;
};

const gh = (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));
let ME;
const me = () => (ME ??= gh("user").login);

// Says in plain words which labels were added or removed, what they mean and who changed them.
// Says in plain words what a label change means. Category labels only sort issues, so for them the message says
// that nothing changed; status labels get a sentence about where the issue now stands.
function labelMessage(repo, num, tag, issue, before, after, mine) {
  const split = (x) => (x ? x.split(", ") : []);
  const was = split(before), now = split(after);
  const added = now.filter((l) => !was.includes(l)), removed = was.filter((l) => !now.includes(l));
  let who = null;
  try {
    const ev = gh(`repos/${repo}/issues/${num}/events?per_page=100`).filter((e) => e.event === "labeled" || e.event === "unlabeled");
    who = ev.at(-1)?.actor?.login ?? null;
  } catch {}
  const events = [...added.map((l) => [l, 0]), ...removed.map((l) => [l, 1])].filter(([l, i]) => T.labelEvent[l]?.[i]);
  const other = [...added, ...removed].filter((l) => !T.labelEvent[l]);
  const parts = [`<b>${esc(T.labels(tag))}</b>`, esc(issue.title)];
  if (!events.length) {
    parts.push(T.labelSorted(who, other.map((l) => T.labelCat[l] || l).join(", ")));
  } else {
    for (const [l, i] of events) parts.push(`<b>${T.labelEvent[l][i]}</b>`);
    for (const [l, i] of events) if (mine && i === 0 && T.labelYours[l]) parts.push(`<b>${T.labelYours[l]}</b>`);
    const by = T.labelBy(who);
    if (by) parts.push(by);
  }
  parts.push(issue.html_url);
  return parts.join("\n");
}

async function checkIssue(key) {
  const [repo, num] = key.split("#");
  state.issues ??= {};
  const st = (state.issues[key] ??=
    key === ISSUES[0] && state.lastComment ? { labels: state.labels, issueState: state.issueState, lastComment: state.lastComment } : {});
  const issue = gh(`repos/${repo}/issues/${num}`);
  const tag = `#${num} (${issue.user.login === me() ? T.mine : issue.user.login})`;
  const labels = issue.labels.map((l) => l.name).sort().join(", ");
  if (st.labels != null && labels !== st.labels) await send(labelMessage(repo, num, tag, issue, st.labels, labels, issue.user.login === me()));
  if (st.issueState != null && issue.state !== st.issueState) await send(`<b>${T.state(tag, issue.state)}</b>\n${issue.html_url}`);
  st.labels = labels;
  st.issueState = issue.state;

  if (!st.since) {
    st.since = new Date().toISOString();
    return save();
  }
  const comments = gh(`repos/${repo}/issues/${num}/comments?per_page=100&since=${st.since}`);
  for (const c of comments) {
    if (c.id <= (st.lastComment ?? 0) || c.user.login === me()) continue;
    const body = c.body.length > 1500 ? c.body.slice(0, 1500) + "..." : c.body;
    await send(`<b>${tag}: ${c.user.login}</b>\n${esc(body)}\n${c.html_url}`);
  }
  if (comments.length) {
    st.lastComment = Math.max(st.lastComment ?? 0, ...comments.map((c) => c.id));
    st.since = comments.at(-1).created_at;
  }
  save();
}

// DA audits: none had run on the chain as of 13 Dec 2026. Alert once when DaRegistry audit storage appears, and on
// every new failure in our DA worker's own counter (read through the ingress container, the worker has no public port).
const DA_AUDIT_KEYS = {
  Audits: "0xd352f0c1a1f1535c2c957061a132340ca8a4734ee1bc5b755e94341e0b7d45c6",
  AuditProfiles: "0xd352f0c1a1f1535c2c957061a132340c7bfbbe2207cef52df0758614862427e6",
  PendingMissedAudits: "0xd352f0c1a1f1535c2c957061a132340c00a900c18eae5b29aba9cd876977b140",
  TotalAuditsIssued: "0xd352f0c1a1f1535c2c957061a132340c77953633f6d8a93de5d54d0325cdbf96",
  TotalAuditsPassed: "0xd352f0c1a1f1535c2c957061a132340cafe68c341e7a2a63d75f5a5329853b37",
  TotalAuditsMissed: "0xd352f0c1a1f1535c2c957061a132340c2bc17059a479e0aa6965139044ebea7f",
};
const DA_INGRESS = env.DA_INGRESS || "flop-public-testnet-validator-da-ingress-1";
async function checkDa() {
  const node = NODES.find((n) => n.name === VAL_NODE);
  if (!node) return;
  if (!state.daAuditsSeen) {
    const names = Object.keys(DA_AUDIT_KEYS);
    const res = await rpcBatch(node.local, names.map((k) => ["state_getKeysPaged", [DA_AUDIT_KEYS[k], 1]]));
    const found = names.filter((k, i) => res[i]?.length);
    if (found.length) {
      await send(`<b>${T.daAudits(found.join(", "))}</b>`);
      state.daAuditsSeen = true;
    }
  }
  try {
    // After the #3622 helper the worker shares the ingress network namespace and listens on 127.0.0.1:7000.
    const metrics = (url) => execFileSync("docker", ["exec", DA_INGRESS, "curl", "-sf", "-m", "5", url], { encoding: "utf8", timeout: 15000 });
    let m;
    try { m = metrics("http://127.0.0.1:7000/metrics"); } catch { m = metrics("http://da-validator:7000/metrics"); }
    const fail = Number(m.match(/^da_audits_total\{result="fail"\} (\d+)/m)?.[1]);
    if (Number.isFinite(fail)) {
      if (state.daAuditFail != null && fail > state.daAuditFail) await send(`<b>${T.daAuditFail(fail - state.daAuditFail, fail)}</b>`);
      state.daAuditFail = fail;
    }
  } catch {}
  save();
}

// Watchdog for nodes in WATCHDOG: see watchdog.mjs for the rules. Height comes from the node log, then from its RPC.
let wdBusy = false;
async function checkWatchdog() {
  if (wdBusy) return;
  wdBusy = true;
  try {
    state.watchdog ??= {};
    for (const node of NODES.filter((n) => WATCHDOG.includes(n.name))) {
      const w = (state.watchdog[node.name] ??= {});
      const info = await wd.containerInfo(node.container);
      const seen = await wd.logHeights(node.container);
      let local = seen.finalized;
      if (local == null) local = await finalizedHeight(node.local).catch(() => null);
      const ref = await finalizedHeight(node.reference).catch(() => null);
      const now = Date.now();
      const action = wd.decide(w, { ...info, local, ref, best: seen.best }, now);
      save();
      if (action === "exhausted") await send(`<b>${T.wdExhausted(node.name, w.restarts.length, wd.DEFAULTS.windowMs / 3600_000)}</b>`);
      if (action !== "restart") continue;
      await send(`<b>${T.wdRestart(node.name, w.lag, WATCHDOG_DRY)}</b>\nlocal #${local ?? "?"}, reference #${ref}`);
      const dir = join(DIR, "incidents", `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${node.name}`);
      const note = `node ${node.name} container ${node.container}\nlocal finalized ${local}\nreference finalized ${ref}\nlag ${w.lag}\ndry ${WATCHDOG_DRY}`;
      await wd.collectEvidence(dir, "before", node.container, info.pid, note);
      let done;
      if (WATCHDOG_DRY) done = "";
      else {
        try {
          await wd.restartContainer(node.container);
          done = `<b>${T.wdDone(node.name, true)}</b>\n`;
        } catch (e) {
          done = `<b>${T.wdDone(node.name, false, esc(e.message.slice(0, 300)))}</b>\n`;
        }
      }
      await wd.collectEvidence(dir, "after", node.container);
      await send(done + T.wdEvidence(dir));
    }
  } finally {
    wdBusy = false;
  }
}

// New releases and assets in RELEASES ("owner/repo" or "owner/repo:prefix1|prefix2"), new version tags of IMAGES on ghcr.io.
// The first run only remembers what exists.
async function checkReleases() {
  state.seen ??= {};
  for (const spec of RELEASES) {
    const [repo, pre] = spec.split(":");
    const prefixes = pre ? pre.split("|") : [""];
    const keys = [];
    const fresh = [];
    for (const r of gh(`repos/${repo}/releases?per_page=100`)) {
      if (r.draft || !prefixes.some((p) => r.tag_name.startsWith(p))) continue;
      for (const k of [r.tag_name, ...r.assets.filter((a) => !a.name.endsWith(".sha256")).map((a) => `${r.tag_name}: ${a.name}`)]) {
        keys.push(k);
        if (state.seen[spec] && !state.seen[spec].includes(k)) fresh.push([k, r.html_url]);
      }
    }
    if (fresh.length) await send(`<b>${T.release}</b> ${repo}\n${fresh.map(([k, u]) => `${esc(k)}\n${u}`).join("\n")}`);
    state.seen[spec] = keys;
  }
  for (const img of IMAGES) {
    const { token } = await (await fetch(`https://ghcr.io/token?scope=repository:${img}:pull`)).json();
    const res = await fetch(`https://ghcr.io/v2/${img}/tags/list?n=1000`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`ghcr ${img}: ${res.status}`);
    const tags = ((await res.json()).tags || []).filter((t) => /^v\d/.test(t));
    const old = state.seen[img];
    if (old) for (const t of tags.filter((t) => !old.includes(t))) await send(`<b>${T.image(`ghcr.io/${img}:${t}`)}</b>`);
    state.seen[img] = tags;
  }
  save();
}

async function checkIssues() {
  for (const key of ISSUES) await checkIssue(key);
}

// Menu: one button per section, each answered with a fresh message that carries the keyboard again.
const MENU = {
  en: {
    btn: { status: "🩺 Status", validator: "🛡 Validator", sync: "⛓ Sync", versions: "🏷 Versions", blocks: "🧊 Blocks", rewards: "🪙 Rewards", disk: "🗄 Disk", help: "🧭 Help", lang: "🔤 English → Русский" },
    title: (x) => `FLOP Testnet · ${x}`,
    at: (d) => `⏱ ${d.toISOString().slice(8, 10)}.${d.toISOString().slice(5, 7)} ${d.toISOString().slice(11, 16)} UTC`,
    yes: "yes", no: "no", unknown: "could not read",
    allOk: "No open alerts.",
    openAlerts: "Open alerts:",
    alert: { silent: "no blocks prepared for a while", low: "block share far below expected", lost: "own blocks lost far more often than the network", disk: "low disk space", mem: "node memory is high", node: (n, p) => `${n}: ${p}` },
    active: (a) => `Validator in the active set: ${a}`,
    committee: (c) => `In the finality committee this session: ${c}`,
    session: (n, left) => `Aleph session ${n}, ${left} blocks to the next one`,
    addr: (a) => `Address <code>${a}</code>`,
    syncNode: (s) => `best #${s.best ?? "?"}, finalized #${s.local ?? "?"}, network #${s.public ?? "?"}\nbehind by ${s.lag ?? "?"} blocks, ${s.peers ?? "?"} peers, ${s.syncing ? "catching up" : "in sync"}`,
    hash: (h, ok) => `block #${h} ${ok ? "matches" : "DOES NOT match"} the public node`,
    version: (v, img) => `node ${v ?? "?"}\n<code>${img}</code>`,
    latestTag: (t) => `newest node image tag: ${t}`,
    latestBundle: (b) => `newest operator bundle: ${b}`,
    containers: "Containers",
    blocksDay: (all, lost, net) => `24 h: ${all} own blocks, lost ${lost} (${all ? ((100 * lost) / all).toFixed(1) : 0}%)${net == null ? "" : `, network ${net.toFixed(1)}%`}`,
    blocks6: (all, lost, net) => `6 h: ${all} own blocks, lost ${lost} (${all ? ((100 * lost) / all).toFixed(1) : 0}%)${net == null ? "" : `, network ${net.toFixed(1)}%`}`,
    lastBlock: (min) => `last own block ${min} min ago`,
    byDay: "By day (sealed / lost)",
    free: (x) => `Free balance · ${x} FLOP`,
    reserved: (x) => `Reserved · ${x} FLOP`,
    frozen: (x) => `Frozen · ${x} FLOP`,
    change: (h, x) => `Change over ${h} · ${x} FLOP`,
    spans: ["1 h", "24 h", "7 days"],
    noHistory: "Change: the bot started recording the balance recently, the first figure comes in an hour.",
    help:
      "Sections:\nStatus: nodes and open alerts.\nValidator: active set, rank by blocks, finality committee.\nSync: heights, lag, peers, hash cross-check.\n" +
      "Versions: what runs and the newest published images.\nBlocks: own blocks and losses against the network.\nRewards: account balance and its change.\nDisk: free space.\n\n" +
      "Alerts come by themselves: node down or behind, validator out of the set or silent, losses beyond chance, low disk, high node memory, new releases and replies in our issues. Daily digest once a day; /digest on demand.",
  },
  ru: {
    btn: { status: "🩺 Статус", validator: "🛡 Валидатор", sync: "⛓ Синхронизация", versions: "🏷 Версии", blocks: "🧊 Блоки", rewards: "🪙 Награды", disk: "🗄 Диск", help: "🧭 Помощь", lang: "🔤 Русский → English" },
    title: (x) => `FLOP Testnet · ${x}`,
    at: (d) => `⏱ ${d.toISOString().slice(8, 10)}.${d.toISOString().slice(5, 7)} ${d.toISOString().slice(11, 16)} UTC`,
    yes: "да", no: "нет", unknown: "не удалось прочитать",
    allOk: "Открытых тревог нет.",
    openAlerts: "Открытые тревоги:",
    alert: { silent: "давно нет своих блоков", low: "доля блоков заметно ниже положенной", lost: "свои блоки теряются заметно чаще, чем по сети", disk: "мало места на диске", mem: "нода занимает много памяти", node: (n, p) => `${n}: ${p}` },
    active: (a) => `Валидатор в активном наборе: ${a}`,
    committee: (c) => `В комитете финализации в этой сессии: ${c}`,
    session: (n, left) => `Сессия Aleph ${n}, до следующей ${left} блоков`,
    addr: (a) => `Адрес <code>${a}</code>`,
    syncNode: (s) => `лучший #${s.best ?? "?"}, финализирован #${s.local ?? "?"}, у сети #${s.public ?? "?"}\nотставание ${s.lag ?? "?"} блоков, пиров ${s.peers ?? "?"}, ${s.syncing ? "догоняет сеть" : "в синхроне"}`,
    hash: (h, ok) => `блок #${h} ${ok ? "совпадает" : "НЕ совпадает"} с публичной нодой`,
    version: (v, img) => `нода ${v ?? "?"}\n<code>${img}</code>`,
    latestTag: (t) => `новейший тег образа ноды: ${t}`,
    latestBundle: (b) => `новейший бандл оператора: ${b}`,
    containers: "Контейнеры",
    blocksDay: (all, lost, net) => `24 ч: своих блоков ${all}, потеряно ${lost} (${all ? ((100 * lost) / all).toFixed(1) : 0}%)${net == null ? "" : `, по сети ${net.toFixed(1)}%`}`,
    blocks6: (all, lost, net) => `6 ч: своих блоков ${all}, потеряно ${lost} (${all ? ((100 * lost) / all).toFixed(1) : 0}%)${net == null ? "" : `, по сети ${net.toFixed(1)}%`}`,
    lastBlock: (min) => `последний свой блок ${min} мин назад`,
    byDay: "По дням (собрано / потеряно)",
    free: (x) => `Свободный баланс · ${x} FLOP`,
    reserved: (x) => `Зарезервировано · ${x} FLOP`,
    frozen: (x) => `Заморожено · ${x} FLOP`,
    change: (h, x) => `Изменение за ${h} · ${x} FLOP`,
    spans: ["1 ч", "24 ч", "7 дней"],
    noHistory: "Изменение: бот только начал записывать баланс, первая цифра появится через час.",
    help:
      "Разделы:\nСтатус: ноды и открытые тревоги.\nВалидатор: активный набор, место по блокам, комитет финализации.\nСинхронизация: высоты, отставание, пиры, сверка хеша.\n" +
      "Версии: что запущено и новейшие опубликованные образы.\nБлоки: свои блоки и потери в сравнении с сетью.\nНаграды: баланс аккаунта и его изменение.\nДиск: свободное место.\n\n" +
      "Тревоги приходят сами: нода упала или отстала, валидатор вышел из набора или молчит, потери выше случайных, мало места, много памяти у ноды, новые релизы и ответы в наших issue. Сводка раз в сутки, /digest по запросу.",
  },
};
const MT = () => MENU[state.lang || env.BOT_LANG] || MENU.en;

function keyboard() {
  const b = MT().btn, k = (x) => ({ text: b[x], callback_data: x });
  return { inline_keyboard: [[k("status"), k("validator")], [k("sync"), k("versions")], [k("blocks"), k("rewards")], [k("disk"), k("help")], [k("lang")]] };
}

async function onButton(data) {
  if (data === "lang") {
    state.lang = (state.lang || env.BOT_LANG) === "ru" ? "en" : "ru";
    T = TEXT[state.lang] || TEXT.en;
    save();
    tg("setMyCommands", { commands: T.commands.map(([command, description]) => ({ command, description })) }).catch(() => {});
    return send(await section("help"));
  }
  if (MT().btn[data]) return send(await section(data));
}

async function section(name) {
  const m = MT();
  let body;
  try {
    body = await SECTIONS[name]();
  } catch (e) {
    body = `${m.unknown}: ${esc(e.message)}`;
  }
  return `<b>${m.title(m.btn[name])}</b>\n${body}\n\n${m.at(new Date())}`;
}

const valNode = () => NODES.find((n) => n.name === VAL_NODE);
const fmtFlop = (x) => (Number(x) / 1e18).toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });

// System.Account of our validator: AccountInfo { nonce, consumers, providers, sufficients: u32; free, reserved, frozen, flags: u128 }.
async function balance(node) {
  const pk = ss58Key(VAL_ADDR);
  const key = "0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9" + blake2b(Buffer.from(pk, "hex"), 16).toString("hex") + pk;
  const hex = await rpc(node.local, "state_getStorage", [key]);
  if (!hex) return { free: 0n, reserved: 0n, frozen: 0n };
  const b = Buffer.from(hex.slice(2), "hex");
  const u128 = (o) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
  return { free: u128(16), reserved: u128(32), frozen: u128(48) };
}

// Hourly free-balance samples, kept 8 days, for the change shown under Rewards.
async function recordBalance(node) {
  state.balHist ??= [];
  const last = state.balHist.at(-1);
  if (last && Date.now() - last.t < 3600_000) return;
  const b = await balance(node);
  state.balHist.push({ t: Date.now(), free: b.free.toString() });
  state.balHist = state.balHist.filter((x) => Date.now() - x.t < 8 * 864e5);
}

function openAlerts() {
  const m = MT(), out = [];
  for (const node of NODES) if (state.nodes?.[node.name]?.alert) out.push(m.alert.node(node.name, state.nodes[node.name].alert.split("|").join(", ")));
  if (state.valSilent) out.push(m.alert.silent);
  if (state.valLow) out.push(m.alert.low);
  if (state.valLostHigh) out.push(m.alert.lost);
  if (state.diskAlert) out.push(m.alert.disk);
  if (state.memAlert) out.push(m.alert.mem);
  return out;
}

const containersOf = (container) => {
  try {
    const project = execFileSync("docker", ["inspect", "-f", '{{index .Config.Labels "com.docker.compose.project"}}', container], { encoding: "utf8" }).trim();
    return execFileSync("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Names}}|{{.Image}}|{{.Status}}"], { encoding: "utf8" })
      .trim().split("\n").filter(Boolean).map((l) => l.split("|"));
  } catch {
    return [];
  }
};
const verCmp = (a, b) => { const x = a.match(/\d+/g).map(Number), y = b.match(/\d+/g).map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

const SECTIONS = {
  async status() {
    const m = MT(), out = [];
    for (const node of NODES) {
      const s = await nodeStatus(node);
      let st;
      if (s.container !== "running") st = T.container(node.container, s.container);
      else if (s.rpcError) st = T.rpcDown(esc(s.rpcError));
      else st = (s.syncing ? T.dSyncing : T.dSynced)(s.peers ?? "?", s.lag ?? "?");
      out.push(T.dNode(node.name, st, uptime(node.container)));
    }
    if (VAL_ADDR) out.push(m.active(state.valActive == null ? m.unknown : state.valActive ? m.yes : m.no));
    const a = openAlerts();
    out.push(a.length ? [`<b>${m.openAlerts}</b>`, ...a.map((x) => "- " + x)].join("\n") : m.allOk);
    return out.join("\n");
  },
  async validator() {
    const m = MT(), node = valNode();
    if (!VAL_ADDR || !node) return m.unknown;
    const out = [(await validatorSection(node, [])).split("\n").slice(1).join("\n")];
    const best = parseInt((await rpc(node.local, "chain_getHeader")).number, 16);
    const sess = Math.floor(best / ALEPH_SESSION);
    const start = await rpc(node.local, "chain_getBlockHash", [sess * ALEPH_SESSION]);
    const [cc, sv] = await Promise.all([rpc(node.local, "state_getStorage", [KEY_ALEPH_COMMITTEE, start]), rpc(node.local, "state_getStorage", [SESSION_VALIDATORS, start])]);
    const set = new Set(accounts(sv)), inC = accounts(cc).filter((x) => set.has(x)).includes(ss58Key(VAL_ADDR));
    out.push(m.committee(inC ? m.yes : m.no), m.session(sess, (sess + 1) * ALEPH_SESSION - best), m.addr(VAL_ADDR));
    return out.join("\n");
  },
  async sync() {
    const m = MT(), out = [];
    for (const node of NODES) {
      const s = await nodeStatus(node);
      try { s.best = parseInt((await rpc(node.local, "chain_getHeader")).number, 16); } catch {}
      const lines = [`<b>${node.name}</b>`, m.syncNode(s)];
      if (s.local != null && s.public != null) {
        const h = Math.min(s.local, s.public) - 5;
        try {
          const r = await hashMatch(node, h, 2, 3000);
          if (r) lines.push(m.hash(h, r.ok));
        } catch {}
      }
      out.push(lines.join("\n"));
    }
    return out.join("\n\n");
  },
  async versions() {
    const m = MT(), out = [];
    for (const node of NODES) {
      let v = null;
      try { v = await rpc(node.local, "system_version"); } catch {}
      let img = "?";
      try { img = execFileSync("docker", ["inspect", "-f", "{{.Config.Image}}", node.container], { encoding: "utf8" }).trim(); } catch {}
      out.push(`<b>${node.name}</b>\n${m.version(esc(v ?? "?"), esc(img.replace(/@sha256:(\w{8})\w+/, "@sha256:$1…")))}`);
    }
    const node = valNode();
    if (node) {
      const cs = containersOf(node.container).filter(([n]) => n !== node.container);
      if (cs.length) out.push(`<b>${m.containers}</b>\n` + cs.map(([n, i, st]) => `${esc(n)}: <code>${esc(i.replace(/@sha256:(\w{8})\w+/, "@sha256:$1…"))}</code>, ${esc(st)}`).join("\n"));
    }
    const latest = [];
    for (const img of IMAGES) { const tags = state.seen?.[img] || []; if (tags.length) latest.push(m.latestTag(tags.slice().sort(verCmp).at(-1))); }
    const bundles = Object.values(state.seen || {}).flat().filter((k) => typeof k === "string" && /validator-public-testnet-.*\.tar\.gz$/.test(k)).map((k) => k.split(": ").pop());
    if (bundles.length) latest.push(m.latestBundle(bundles.sort(verCmp).at(-1)));
    if (latest.length) out.push(latest.join("\n"));
    return out.join("\n\n");
  },
  async blocks() {
    const m = MT(), now = Date.now(), c = state.valCanon || [];
    const win = (h) => c.filter((x) => now - x.t < h * 3600_000);
    const d = win(24), s = win(6);
    const out = [m.blocksDay(d.length, d.filter((x) => !x.ok).length, netLostPct(24)), m.blocks6(s.length, s.filter((x) => !x.ok).length, netLostPct(6))];
    if (state.valShare) out.push(T.dShare(state.valShare.got, state.valShare.expected, state.valShare.hours));
    const vn = NODES.find((n) => n.name === VAL_NODE);
    const [vs, seat] = vn ? await Promise.all([activeSet(vn), producerSeat(vn)]) : [];
    if (seat && vs?.size && seat.n < vs.size) out.push(T.dSeat(seat.seated, seat.n, vs.size));
    const lastT = Math.max(0, ...(state.valPending || []).map((x) => x.t), ...c.map((x) => x.t));
    if (lastT) out.push(m.lastBlock(Math.round((now - lastT) / 60_000)));
    const days = Object.entries(state.valDaily || {}).sort().slice(-7);
    if (days.length) out.push(`\n<b>${m.byDay}</b>\n` + days.map(([k, v]) => `${k.slice(8, 10)}.${k.slice(5, 7)}: ${v.sealed} / ${v.lost} (${v.sealed ? ((100 * v.lost) / v.sealed).toFixed(1) : 0}%)`).join("\n"));
    return out.join("\n");
  },
  async rewards() {
    const m = MT(), node = valNode();
    if (!VAL_ADDR || !node) return m.unknown;
    const b = await balance(node);
    const out = [m.free(fmtFlop(b.free)), m.reserved(fmtFlop(b.reserved))];
    if (b.frozen) out.push(m.frozen(fmtFlop(b.frozen)));
    const h = state.balHist || [];
    const delta = (hours, label) => {
      const ref = h.filter((x) => Date.now() - x.t >= hours * 3600_000 - 1800_000).at(-1);
      if (ref) out.push(m.change(label, (b.free >= BigInt(ref.free) ? "+" : "") + fmtFlop(b.free - BigInt(ref.free))));
      return !!ref;
    };
    const any = [delta(1, m.spans[0]), delta(24, m.spans[1]), delta(168, m.spans[2])].some(Boolean);
    if (!any) out.push(m.noHistory);
    return out.join("\n");
  },
  async disk() {
    return disks().map((d) => `${DISK_PATHS.length > 1 ? esc(d.path) + ": " : ""}${T.dDisk(d.free, d.total).replace(/\.$/, "")} (${d.pct.toFixed(0)}%)`).join("\n");
  },
  async help() {
    return MT().help;
  },
};

// The first chat that sends /start becomes the owner; everyone else is ignored.
async function poll() {
  let offset = state.offset || 0;
  for (;;) {
    try {
      const r = await tg("getUpdates", { offset, timeout: 50 });
      for (const u of r.result || []) {
        offset = u.update_id + 1;
        const q = u.callback_query;
        if (q) {
          await tg("answerCallbackQuery", { callback_query_id: q.id }).catch(() => {});
          if (String(q.message?.chat?.id) === CHAT) await onButton(q.data);
          continue;
        }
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
        if (m.text === "/status") await send(await statusAll());
        else if (m.text === "/menu") await send(await section("status"));
        else if (m.text === "/digest") await send(await digest());
        else if (m.text === "/start" || m.text === "/help") await send(await section("help"));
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
tg("setMyCommands", { commands: T.commands.map(([command, description]) => ({ command, description })) })
  .catch((e) => console.error("setMyCommands:", e.message));
every(30_000, checkWatchdog);
every(60_000, checkNodes);
every(60_000, checkJoin);
every(300_000, checkValidator);
every(300_000, checkIssues);
every(900_000, checkReleases);
every(900_000, checkFriends);
every(600_000, checkDisk);
every(60_000, checkMemory);
every(60_000, checkCrashes);
every(600_000, checkDa);
every(600_000, checkDigest);
poll();
