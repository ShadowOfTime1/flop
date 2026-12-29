// Restarts a node container that stopped following the chain while the network keeps finalizing.
// decide() is pure so the rules can be tested; the rest are the actions it leads to.
import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);

export const DEFAULTS = {
  graceMs: 10 * 60_000, // no action for 10 min after the container started
  lagMin: 60, // blocks behind the reference finalized head (the chain makes about 1 per second)
  streak: 3, // consecutive stuck checks before acting
  cooldownMs: 15 * 60_000, // between two restarts
  maxRestarts: 3, // per window, then only alert
  windowMs: 6 * 3600_000,
};

const NO_TIP = 1e9;

// w: persisted watchdog state of one node. obs: { running, startedAt, local, ref }.
// Returns "none", "restart" or "exhausted"; w is updated in place.
export function decide(w, obs, now, cfg = DEFAULTS) {
  w.restarts = (w.restarts || []).filter((t) => now - t < cfg.windowMs);
  if (!obs.running || now - obs.startedAt < cfg.graceMs || obs.ref == null) {
    w.streak = 0;
    w.prevLag = null;
    w.prevBest = null;
    return "none";
  }
  const lag = obs.local == null ? NO_TIP : obs.ref - obs.local;
  // A syncing node (after a restore or a long outage) moves its finalized head in session-sized jumps minutes apart,
  // while its best head keeps importing. Either moving forward means it is catching up, not stuck.
  const importing = w.prevBest != null && obs.best != null && obs.best > w.prevBest + 5;
  const catchingUp = (w.prevLag != null && lag < w.prevLag - 5) || importing;
  w.prevBest = obs.best ?? null;
  const stuck = lag >= cfg.lagMin && !catchingUp;
  w.prevLag = lag;
  w.lag = lag === NO_TIP ? null : lag;
  if (!stuck) {
    w.streak = 0;
    w.exhausted = false;
    return "none";
  }
  w.streak = (w.streak || 0) + 1;
  if (w.streak < cfg.streak) return "none";
  const last = w.restarts.at(-1);
  if (last != null && now - last < cfg.cooldownMs) return "none";
  if (w.restarts.length >= cfg.maxRestarts) {
    if (w.exhausted) return "none";
    w.exhausted = true;
    return "exhausted";
  }
  w.restarts.push(now);
  w.streak = 0;
  w.prevLag = null;
  w.prevBest = null;
  return "restart";
}

const sh = (cmd, args, ms = 30_000) => run("sh", ["-c", cmd, "sh", ...args], { encoding: "utf8", timeout: ms, maxBuffer: 64 << 20 });

// Latest best and finalized heights from the node's own log line ("Idle"/"Syncing ... best: #N ... finalized #M"),
// so it works with a hung RPC.
export async function logHeights(container, since = "90s") {
  try {
    const { stdout } = await sh('docker logs --since "$2" "$1" 2>&1 | grep -E "best: #[0-9]+.*finalized #[0-9]+" | tail -1', [container, since]);
    const b = stdout.match(/best: #(\d+)/);
    const f = stdout.match(/finalized #(\d+)/);
    return { best: b ? Number(b[1]) : null, finalized: f ? Number(f[1]) : null };
  } catch {
    return { best: null, finalized: null };
  }
}

export async function containerInfo(container) {
  try {
    const { stdout } = await run("docker", ["inspect", "-f", "{{.State.Running}} {{.State.StartedAt}} {{.State.Pid}}", container], { encoding: "utf8" });
    const [running, started, pid] = stdout.trim().split(" ");
    return { running: running === "true", startedAt: Date.parse(started), pid: Number(pid) };
  } catch {
    return { running: false, startedAt: 0, pid: 0 };
  }
}

// Saves what is needed to debug a stall. "before" runs while the stuck process is still alive: per-thread state,
// kernel stacks and host load. "after" runs once the restart is done: the last hour of node logs, which docker
// keeps across a restart of the same container, so collecting them does not delay the restart.
// Every part is best effort; a failing part writes its error instead of stopping the rest.
export async function collectEvidence(dir, phase, container, pid, note) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (note) writeFileSync(join(dir, "status.txt"), note + "\n", { mode: 0o600 });
  const parts = phase === "before" ? [
    ["threads.txt", `sudo -n sh -c 'for t in /proc/$1/task/*; do echo "== $(basename $t) $(cat $t/comm) $(cut -d" " -f3 $t/stat) $(cat $t/wchan)"; cat $t/stack; done' sh "$1"`, [String(pid)]],
    ["host.txt", 'date -u; uptime; free -m; df -h /; docker inspect -f "{{json .State}}" "$1"', [container]],
  ] : [
    ["node.log.gz", 'umask 077; docker logs --since 70m "$1" 2>&1 | gzip -c > "$2"', [container, join(dir, "node.log.gz")]],
  ];
  for (const [name, cmd, args] of parts) {
    try {
      const { stdout } = await sh(cmd, args, 120_000);
      if (stdout) writeFileSync(join(dir, name), stdout, { mode: 0o600 });
    } catch (e) {
      writeFileSync(join(dir, name + ".error"), e.message, { mode: 0o600 });
    }
  }
}

// Same container, same config: only a stop with a 60 s grace for a clean database shutdown, then a start.
export async function restartContainer(container) {
  await run("docker", ["restart", "-t", "60", container], { timeout: 180_000 });
}

// Log lines of a container between two times that match a pattern. The node writes a lot, so it is filtered as it streams.
export function logLines(container, from, to, pattern) {
  return new Promise((resolve, reject) => {
    const p = spawn("docker", ["logs", "--since", new Date(from).toISOString(), "--until", new Date(to).toISOString(), container], { timeout: 30_000 });
    const found = [];
    for (const stream of [p.stdout, p.stderr]) createInterface({ input: stream }).on("line", (l) => pattern.test(l) && found.push(l));
    p.on("error", reject);
    p.on("close", () => resolve(found));
  });
}
