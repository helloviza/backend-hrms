// TBO's dates carry no time zone: they are India time (IST, UTC+05:30) —
// "28-06-2026 23:59:59" is 23:59:59 IST. They are parsed as IST, never as the
// server's local time (UTC on App Runner, which put deadlines 5.5 h late).
const IST_OFFSET_MS = 330 * 60 * 1000;

function istDate(y: number, mo: number, d: number, h: number, mi: number, s: number): Date | null {
  const t = Date.UTC(y, mo - 1, d, h, mi, s) - IST_OFFSET_MS;
  const parsed = new Date(t);
  return isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Parse a TBO date string into a JavaScript Date.
 *
 * TBO returns dates in DD-MM-YYYY HH:mm:ss format (e.g., "28-06-2026 23:59:59"),
 * in IST. Native new Date() cannot parse this format — produces Invalid Date.
 * An ISO string without a zone ("2026-06-28T23:59:59") is IST too; one with a
 * zone ("…Z", "+05:30") is taken as written.
 *
 * Returns null if the input is null/undefined/empty/unparseable.
 */
export function parseTBODate(input: string | null | undefined): Date | null {
  if (!input || typeof input !== "string" || !input.trim()) {
    return null;
  }
  const s = input.trim();

  // DD-MM-YYYY or DD/MM/YYYY with optional HH:mm[:ss]
  const m = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})(?:[\sT]+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, day, month, year, hour = "00", minute = "00", second = "00"] = m;
    return istDate(+year, +month, +day, +hour, +minute, +second);
  }

  // ISO without a zone → IST.
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/);
  if (iso) {
    const [, year, month, day, hour = "00", minute = "00", second = "00"] = iso;
    return istDate(+year, +month, +day, +hour, +minute, +second);
  }

  // Anything else (a zoned ISO string): native Date as written.
  const fallback = new Date(s);
  return isNaN(fallback.getTime()) ? null : fallback;
}

/**
 * Format a Date back to TBO's DD-MM-YYYY HH:mm:ss format (IST) for outbound TBO calls.
 */
export function formatTBODate(date: Date): string {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(ist.getUTCDate())}-${pad(ist.getUTCMonth() + 1)}-${ist.getUTCFullYear()} ${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}`;
}
