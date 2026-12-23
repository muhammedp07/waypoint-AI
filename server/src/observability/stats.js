// Pure helpers shared by GET /api/eval/summary and the offline/live eval runner.

// Nearest-rank percentile; returns null for an empty list.
export function percentile(values, p) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function countBy(values) {
  const counts = new Map();
  for (const v of values) {
    if (v == null) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || String(a.code).localeCompare(String(b.code)));
}

// events: [{ success, latencyMs, errorCode }]
export function summarizeEvents(events, { topN = 5 } = {}) {
  const list = Array.isArray(events) ? events : [];
  const count = list.length;
  const successes = list.filter((e) => e.success).length;
  const latencies = list.map((e) => e.latencyMs);
  return {
    count,
    successRate: count === 0 ? null : Math.round((successes / count) * 1000) / 1000,
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
    topErrorCodes: countBy(list.map((e) => e.errorCode)).slice(0, topN),
  };
}
