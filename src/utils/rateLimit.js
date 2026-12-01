export function isRateLimit(error) {
  return error?.status === 429 || /слишком много запросов|too many requests/i.test(error?.message || "");
}

export function rateLimitDelay(error, fallbackMs = 30000) {
  if (Number.isFinite(error?.retryAfterMs)) return Math.max(0, error.retryAfterMs);
  const header = error?.retryAfter;
  if (header != null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }

  const match = String(error?.message || "").match(/(?:через|after)\s+(\d+(?:[.,]\d+)?)\s*(мин(?:ут[уы]?)?|minutes?|min|сек(?:унд[уы]?)?|seconds?|sec|с|s)(?=\s|\.|$)/iu);
  if (match) {
    const amount = Number(match[1].replace(",", "."));
    return amount * (/^(?:мин|min)/iu.test(match[2]) ? 60000 : 1000);
  }
  return fallbackMs;
}
