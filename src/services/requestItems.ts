// apps/backend/src/services/requestItems.ts
//
// A stable key for each requested service on an ApprovalRequest (§25 F).
//
// Every service (cart item) gets an `itemKey` when the request is created,
// edited or resubmitted ("s" + 10 hex chars). A Book Now booking names the
// service it covers (ManualBooking.sourceItemKey), so completion is counted
// per service, not per service type: two flights are two services.
//
// Requests created before keys existed have none: their key is the service's
// position, "i0", "i1", … — the same rule here, in the model's save hook, and
// in the frontend (lib/requestItems.ts), so a key computed for an old request
// is the key it keeps. No imports: used by the model and by services alike.
import crypto from "crypto";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

export const ITEM_KEY_RX = /^[A-Za-z0-9_-]{1,24}$/;

export function newItemKey(): string {
  return "s" + crypto.randomBytes(5).toString("hex");
}

/** The service's key: its own, else its position ("i0", "i1", …). */
export function itemKeyOf(item: AnyObj | null | undefined, index: number): string {
  const k = str(item?.itemKey);
  return ITEM_KEY_RX.test(k) ? k : `i${index}`;
}

/**
 * The services with keys: a key the client sent back is kept when it is
 * well formed and not repeated; anything else gets a new key. `previous`
 * (an edit / resubmit) keeps that request's position keys for old requests.
 */
export function withItemKeys<T extends AnyObj>(items: T[], previous: AnyObj[] = []): Array<T & { itemKey: string }> {
  const known = new Set(previous.map((p, i) => itemKeyOf(p, i)));
  const seen = new Set<string>();
  return (Array.isArray(items) ? items : []).map((it) => {
    let k = str(it?.itemKey);
    if (!ITEM_KEY_RX.test(k) || seen.has(k) || (/^i\d+$/.test(k) && !known.has(k))) k = newItemKey();
    seen.add(k);
    return { ...it, itemKey: k };
  });
}
