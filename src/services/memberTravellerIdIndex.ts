// apps/backend/src/services/memberTravellerIdIndex.ts
//
// CustomerMember.travelerId: one unique index per company, covering non-blank
// ids only — { customerId: 1, travelerId: 1 }, partial { travelerId: { $gt: "" } }
// (docs/audits/request-workflow-audit.md §22.9). Built by
// migrations/2026-12-05-member-traveller-id-index.ts, after the realign.
//
// Refuses — dry run and apply alike — while any company has two members on one
// id, and lists them (company, id, count; no personal data). Replaces the old
// plain `travelerId_1` index, which the compound index makes redundant.
import mongoose from "mongoose";
import CustomerMember from "../models/CustomerMember.js";

export const MEMBER_TRAVELLER_ID_INDEX = "customerId_1_travelerId_1";
export const LEGACY_MEMBER_TRAVELLER_ID_INDEX = "travelerId_1";
const PARTIAL = { travelerId: { $gt: "" } };

export interface MemberIndexDuplicate {
  customerId: string;
  company: string;
  travelerId: string;
  count: number;
}
export interface MemberIndexResult {
  state: "already-done" | "would-migrate" | "migrated" | "refused-duplicates";
  duplicates: MemberIndexDuplicate[];
  before: any[];
  after: any[] | null;
}

const travelerIdIndexes = (all: any[]) => all.filter((i) => i.key && "travelerId" in i.key);

export async function findMemberTravellerIdDuplicates(): Promise<MemberIndexDuplicate[]> {
  const rows: any[] = await CustomerMember.collection
    .aggregate([
      { $match: PARTIAL },
      { $group: { _id: { customerId: "$customerId", travelerId: "$travelerId" }, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { "_id.customerId": 1, "_id.travelerId": 1 } },
    ])
    .toArray();
  const out: MemberIndexDuplicate[] = [];
  for (const r of rows) {
    const cid = String(r._id.customerId);
    const c: any = mongoose.isValidObjectId(cid)
      ? await mongoose.connection.db!.collection("customers").findOne({ _id: new mongoose.Types.ObjectId(cid) }, { projection: { legalName: 1, name: 1 } })
      : null;
    out.push({ customerId: cid, company: String(c?.legalName || c?.name || "(unknown)"), travelerId: String(r._id.travelerId), count: r.count });
  }
  return out;
}

export async function migrateMemberTravellerIdIndex(dryRun: boolean): Promise<MemberIndexResult> {
  const coll = CustomerMember.collection;
  const before = travelerIdIndexes(await coll.indexes().catch(() => []));
  const duplicates = await findMemberTravellerIdDuplicates();
  if (duplicates.length) return { state: "refused-duplicates", duplicates, before, after: null };

  const current = before.find((i) => i.name === MEMBER_TRAVELLER_ID_INDEX);
  const done =
    !!current?.unique &&
    JSON.stringify(current.key) === JSON.stringify({ customerId: 1, travelerId: 1 }) &&
    JSON.stringify(current.partialFilterExpression) === JSON.stringify(PARTIAL) &&
    !before.some((i) => i.name === LEGACY_MEMBER_TRAVELLER_ID_INDEX);
  if (done) return { state: "already-done", duplicates, before, after: before };
  if (dryRun) return { state: "would-migrate", duplicates, before, after: null };

  if (current && !(current.unique && JSON.stringify(current.partialFilterExpression) === JSON.stringify(PARTIAL))) {
    await coll.dropIndex(MEMBER_TRAVELLER_ID_INDEX);
  }
  if (!current || !(current.unique && JSON.stringify(current.partialFilterExpression) === JSON.stringify(PARTIAL))) {
    await coll.createIndex({ customerId: 1, travelerId: 1 }, { name: MEMBER_TRAVELLER_ID_INDEX, unique: true, partialFilterExpression: PARTIAL });
  }
  if (before.some((i) => i.name === LEGACY_MEMBER_TRAVELLER_ID_INDEX)) await coll.dropIndex(LEGACY_MEMBER_TRAVELLER_ID_INDEX);
  return { state: "migrated", duplicates, before, after: travelerIdIndexes(await coll.indexes()) };
}
