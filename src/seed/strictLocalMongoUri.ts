// apps/backend/src/seed/strictLocalMongoUri.ts
//
// The stricter guard for QC seed scripts: plain mongodb:// and every host
// EXACTLY "localhost" or "127.0.0.1" (no ::1, no 0.0.0.0, no SRV, no remote).
// assertLocalDatabase.ts (seed:dev) accepts a few more local spellings; QC
// fixtures are held to this narrower rule.
export function strictLocalMongoUri(uri: string): boolean {
  if (!uri || !uri.startsWith("mongodb://")) return false;
  const rest = uri.slice("mongodb://".length);
  const hostPart = (rest.includes("@") ? rest.slice(rest.lastIndexOf("@") + 1) : rest).split(/[/?]/)[0];
  if (!hostPart) return false;
  return hostPart.split(",").every((h) => {
    const host = h.trim().toLowerCase().replace(/:\d+$/, "");
    return host === "localhost" || host === "127.0.0.1";
  });
}
