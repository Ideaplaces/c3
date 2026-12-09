// Spec: https://docs.ideaplaces.com/way-of-working/checks-over-prose (Baselines)

const BAN = /^([a-z][a-z-]*[a-z]): /;

export function banOf(message) {
  return BAN.exec(message.message ?? "")?.[1] ?? null;
}

export function countBans(results, root) {
  const counts = {};
  for (const result of results) {
    const file = result.filePath.startsWith(`${root}/`) ? result.filePath.slice(root.length + 1) : result.filePath;
    for (const message of result.messages) {
      const ban = banOf(message);
      if (!ban || message.severity !== 2) continue;
      counts[file] ??= {};
      counts[file][ban] = (counts[file][ban] ?? 0) + 1;
    }
  }
  return counts;
}

export function compareToBaseline(counts, baseline) {
  const over = [];
  const under = [];
  const files = new Set([...Object.keys(counts), ...Object.keys(baseline)]);
  for (const file of files) {
    const bans = new Set([...Object.keys(counts[file] ?? {}), ...Object.keys(baseline[file] ?? {})]);
    for (const ban of bans) {
      const now = counts[file]?.[ban] ?? 0;
      const allowed = baseline[file]?.[ban] ?? 0;
      if (now > allowed) over.push({ file, ban, now, allowed });
      if (now < allowed) under.push({ file, ban, now, allowed });
    }
  }
  return { over, under };
}

export function sortedBaseline(counts) {
  return Object.fromEntries(
    Object.keys(counts)
      .sort()
      .map((file) => [file, Object.fromEntries(Object.keys(counts[file]).sort().map((ban) => [ban, counts[file][ban]]))]),
  );
}

export function banIds(bansText) {
  return [...(bansText ?? "").matchAll(/id: '([a-z][a-z-]*[a-z])'/g)].map((m) => m[1]);
}

export function invalidCounts(baseline) {
  return Object.entries(baseline).flatMap(([file, bans]) =>
    Object.entries(bans)
      .filter(([, n]) => !Number.isInteger(n) || n < 0)
      .map(([ban, n]) => `${file} ${ban}: ${JSON.stringify(n)}`),
  );
}

export function raises(next, previous, knownBans = []) {
  const known = new Set([...knownBans, ...Object.values(previous).flatMap((bans) => Object.keys(bans))]);
  const found = [];
  for (const [file, bans] of Object.entries(next)) {
    for (const [ban, now] of Object.entries(bans)) {
      const allowed = previous[file]?.[ban] ?? 0;
      if (known.has(ban) && now > allowed) found.push({ file, ban, now, allowed });
    }
  }
  return found;
}
