// Reports a node container that died and was brought back by Docker, and groups reports so that a bad night is one message.
// The functions here are pure; the bot feeds them with docker inspect, memory samples and the clock.

export const DEFAULTS = {
  gapMs: 3 * 3600_000, // at most one grouped message in this time
  quietFrom: 20, // UTC hours without messages, unless the node does not come back
  quietTo: 5,
  lowRamGb: 6, // RAM this low shortly before the death points at the kernel OOM killer
  syncLag: 10,
  lateMs: 10 * 60_000, // still not in sync after this long: report at once
};

// Docker counts only its own restarts and starts from zero after a manual one, so a new start with a count above zero is a crash.
export function crashed(prev, now) {
  return !!prev && now.startedAt !== prev.startedAt && now.restarts > 0;
}

export const quiet = (now, cfg = DEFAULTS) => {
  const h = new Date(now).getUTCHours();
  return cfg.quietFrom > cfg.quietTo ? h >= cfg.quietFrom || h < cfg.quietTo : h >= cfg.quietFrom && h < cfg.quietTo;
};

// list: crashes not reported yet, { at, backAt, late }. Returns the ones to report now.
export function due(list, lastSent, now, cfg = DEFAULTS) {
  const late = list.filter((c) => !c.backAt && !c.late && now - c.at >= cfg.lateMs);
  if (late.length) return { late, group: [] };
  const back = list.filter((c) => c.backAt);
  if (!back.length || quiet(now, cfg) || now - (lastSent || 0) < cfg.gapMs) return { late: [], group: [] };
  return { late: [], group: back };
}
