// apps/backend/src/seed/seed-web-checkin-qc.ts
//
// Local fixtures for the web check-in feature: every customer button state,
// the Ops queue (All / My / Unassigned) and the drawer's warnings.
//
//   MONGO_URI=mongodb://127.0.0.1:27017/webcheckin_qc \
//     node --import tsx src/seed/seed-web-checkin-qc.ts
//
// REFUSES to run unless MONGO_URI is mongodb:// with every host exactly
// "localhost" or "127.0.0.1" (stricter than seed/assertLocalDatabase.ts).
// Re-runnable: it first deletes its OWN fixtures (the two QC companies by
// their fixed ids and the @wcqc.test logins), nothing else. The HOUSE
// workspace / customer rows are upserted, never deleted.
//
// Times are relative to NOW (the cutoff leg departs 90 minutes after the run),
// so seed right before looking. Boarding-pass FILES are metadata only: the S3
// keys point at objects that do not exist locally — the download link is
// signed but the object is absent. Uploading through the UI needs real S3.
import mongoose from "mongoose";
import bcrypt from "bcryptjs";

const QC_PASSWORD = "WcQcLocal!2026";
const DOMAIN = "wcqc.test";

/* ── guard: before ANY model import touches a connection ──────────── */
import { strictLocalMongoUri } from "./strictLocalMongoUri.js";

const uri = process.env.MONGO_URI || "";
if (!strictLocalMongoUri(uri)) {
  console.error(`REFUSING TO SEED: MONGO_URI must be mongodb://localhost or mongodb://127.0.0.1 (got ${uri ? uri.replace(/\/\/[^@]*@/, "//***@") : "nothing"}).`);
  process.exit(1);
}

const { default: User } = await import("../models/User.js");
const { default: Customer } = await import("../models/Customer.js");
const { default: CustomerWorkspace } = await import("../models/CustomerWorkspace.js");
const { default: CustomerMember } = await import("../models/CustomerMember.js");
const { UserPermission } = await import("../models/UserPermission.js");
const { default: ManualBooking } = await import("../models/ManualBooking.js");
const { default: WebCheckinRequest } = await import("../models/WebCheckinRequest.js");
const { HOUSE_CUSTOMER_ID, HOUSE_WORKSPACE_ID } = await import("../utils/bookingAccess.js");
const { bookingLegs, resolveLegContext } = await import("../services/webCheckin.js");
const { ensureWebCheckinIndexes } = await import("../bootstrap/ensureWebCheckinIndexes.js");

const oid = (s: string) => new mongoose.Types.ObjectId(s);
const CUST_A = "6a7c00000000000000000a01";
const CUST_B = "6a7c00000000000000000b01";

/* ── IST helpers ──────────────────────────────────────────────────── */
const istParts = (d: Date) => {
  const s = new Date(d.getTime() + 330 * 60_000).toISOString();
  return { ymd: s.slice(0, 10), hm: s.slice(11, 16) };
};
const dayUtc = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const inDays = (n: number) => dayUtc(istParts(new Date(Date.now() + n * 86_400_000)).ymd);

async function main() {
  console.log(`[seed:webcheckin] target ${uri.replace(/\/\/[^@]*@/, "//***@")}`);
  await mongoose.connect(uri);
  await ensureWebCheckinIndexes();

  /* ── clear own fixtures ─────────────────────────────────────────── */
  const ours = [oid(CUST_A), oid(CUST_B)];
  const oldBookings = await ManualBooking.find({ workspaceId: { $in: ours } }).select("_id").lean();
  const db = mongoose.connection.db!;
  await Promise.all([
    WebCheckinRequest.deleteMany({ workspaceId: { $in: ours } }),
    ManualBooking.collection.deleteMany({ workspaceId: { $in: ours } }),
    db.collection("travelbookings").deleteMany({ reference: { $in: oldBookings.map((b: any) => b._id) } }),
    User.deleteMany({ email: new RegExp(`@${DOMAIN.replace(".", "\\.")}$`) }),
    UserPermission.deleteMany({ email: new RegExp(`@${DOMAIN.replace(".", "\\.")}$`) }),
    CustomerMember.deleteMany({ customerId: { $in: [CUST_A, CUST_B] } }),
    CustomerWorkspace.deleteMany({ customerId: { $in: [CUST_A, CUST_B] } }),
    Customer.deleteMany({ _id: { $in: ours } }),
  ]);

  /* ── HOUSE (upsert) ─────────────────────────────────────────────── */
  await Customer.updateOne({ _id: oid(HOUSE_CUSTOMER_ID) }, { $setOnInsert: { legalName: "Plumtrips", isActive: true } }, { upsert: true });
  await CustomerWorkspace.updateOne(
    { _id: oid(HOUSE_WORKSPACE_ID) },
    { $setOnInsert: { customerId: HOUSE_CUSTOMER_ID, slug: "plumtrips-house", companyName: "Plumtrips", status: "ACTIVE", config: { travelFlow: "SBT", features: {} } } },
    { upsert: true },
  );

  const passwordHash = await bcrypt.hash(QC_PASSWORD, 10);
  const staff = async (local: string, first: string, last: string, access: string) => {
    const email = `${local}@${DOMAIN}`;
    const u: any = await User.create({
      email, passwordHash, firstName: first, lastName: last, name: `${first} ${last}`,
      roles: ["EMPLOYEE"], workspaceId: oid(HOUSE_WORKSPACE_ID), isActive: true, status: "ACTIVE",
    } as any);
    await UserPermission.create({
      userId: String(u._id), email, workspaceId: HOUSE_WORKSPACE_ID, universe: "STAFF", status: "active",
      level: { code: "L3", name: "Ops" }, tier: 1, modules: { manualBookings: { access, scope: "ALL" } }, grantedBy: "seed-web-checkin-qc",
    } as any);
    return u;
  };
  const rhea = await staff("rhea.ops", "Rhea", "Kapoor", "WRITE");
  const kabir = await staff("kabir.ops", "Kabir", "Sethi", "WRITE");
  await staff("mis.reader", "Mira", "Shah", "READ");

  /* ── companies ──────────────────────────────────────────────────── */
  async function company(id: string, legalName: string, slug: string) {
    await Customer.create({ _id: oid(id), legalName, isActive: true } as any);
    const ws: any = await CustomerWorkspace.create({
      customerId: id, slug, companyName: legalName, status: "ACTIVE", accessMode: "INVITE_ONLY",
      config: { travelFlow: "SBT", features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    } as any);
    return ws._id;
  }
  const wsA = await company(CUST_A, "Alpha Logistics QC Pvt Ltd", "alpha-qc");
  const wsB = await company(CUST_B, "Beta Pharma QC Ltd", "beta-qc");

  async function customer(customerId: string, wsId: any, local: string, first: string, last: string, leader: boolean) {
    const email = `${local}@${DOMAIN}`;
    const u: any = await User.create({
      email, passwordHash, firstName: first, lastName: last, name: `${first} ${last}`,
      roles: leader ? ["CUSTOMER", "WORKSPACE_LEADER"] : ["CUSTOMER"],
      workspaceId: wsId, customerId, businessId: customerId, isActive: true, status: "ACTIVE",
    } as any);
    await CustomerMember.create({ customerId, email, name: `${first} ${last}`, role: leader ? "WORKSPACE_LEADER" : "REQUESTER", isActive: true, travelerId: "" } as any);
    return u;
  }
  const leaderA = await customer(CUST_A, wsA, "leader.alpha", "Nisha", "Verma", true);
  const pax1 = await customer(CUST_A, wsA, "aarav.alpha", "Aarav", "Mehta", false);
  const pax2 = await customer(CUST_A, wsA, "diya.alpha", "Diya", "Rao", false);
  const leaderB = await customer(CUST_B, wsB, "leader.beta", "Vikram", "Joshi", true);

  const PAX = [
    { name: "Aarav Mehta", email: pax1.email, type: "ADULT" },
    { name: "Diya Rao", email: pax2.email, type: "ADULT" },
  ];

  /* ── bookings ───────────────────────────────────────────────────── */
  const mb = (o: any) =>
    ManualBooking.create({
      status: "CONFIRMED", source: "MANUAL", bookedBy: rhea._id, createdBy: String(rhea._id), supplierName: "IndiGo / Emirates (QC)",
      pricing: { actualPrice: 9000, quotedPrice: 10500, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
      ...o,
    });
  const leg = (origin: string, destination: string, airline: string, flightNo: string, days: number, time: string | null) => ({
    origin, destination, airline, flightNo, departDate: inDays(days), ...(time ? { departTime: time } : { departTimeUnknown: true }),
  });

  // 1. Two legs, nothing requested on leg 1; leg 2 requested by Aarav, then the booking's time moved.
  const b1: any = await mb({ workspaceId: oid(CUST_A), type: "FLIGHT", supplierPNR: "QC7K2M", travelDate: inDays(4),
    itinerary: { tripType: "ROUND_TRIP", legs: [leg("DEL", "BOM", "6E", "6E 2134", 4, "09:30"), leg("BOM", "DEL", "6E", "6E 5318", 7, "18:45")] }, passengers: PAX });
  // 2. Two legs: outbound in progress (Aarav's pass uploaded), return completed for both.
  const b2: any = await mb({ workspaceId: oid(CUST_A), type: "FLIGHT", supplierPNR: "QCX9TR", travelDate: inDays(6),
    itinerary: { tripType: "ROUND_TRIP", legs: [leg("DEL", "DXB", "EK", "EK 511", 6, "10:00"), leg("DXB", "DEL", "EK", "EK 510", 13, "22:15")] }, passengers: PAX });
  // 3. Departure time unknown.
  const b3: any = await mb({ workspaceId: oid(CUST_A), type: "FLIGHT", supplierPNR: "QCUNK1", travelDate: inDays(2),
    itinerary: { legs: [leg("BLR", "GOI", "6E", "6E 611", 2, null)] }, passengers: PAX });
  // 4. Two legs: leg 1 past the cutoff (departs 90 minutes after the seed run), leg 2 open.
  const soon = istParts(new Date(Date.now() + 90 * 60_000));
  const b4: any = await mb({ workspaceId: oid(CUST_A), type: "FLIGHT", supplierPNR: "QCSOON", travelDate: dayUtc(soon.ymd),
    itinerary: { tripType: "ROUND_TRIP", legs: [{ origin: "BOM", destination: "BLR", airline: "AI", flightNo: "AI 639", departDate: dayUtc(soon.ymd), departTime: soon.hm }, leg("BLR", "BOM", "AI", "AI 640", 5, "17:05")] }, passengers: PAX });
  // 5. Failed earlier.
  const b5: any = await mb({ workspaceId: oid(CUST_A), type: "FLIGHT", supplierPNR: "QCFAIL", travelDate: inDays(3),
    itinerary: { legs: [leg("HYD", "DEL", "AI", "AI 541", 3, "14:20")] }, passengers: PAX });
  // 6. Dummy ticket — never offered.
  await mb({ workspaceId: oid(CUST_A), type: "DUMMY_FLIGHT", travelDate: inDays(20), itinerary: { origin: "DEL", destination: "LHR" }, passengers: PAX.slice(0, 1) });
  // 7. Cancelled after Aarav asked for check-in.
  const b7: any = await mb({ workspaceId: oid(CUST_A), type: "FLIGHT", supplierPNR: "QCCANX", travelDate: inDays(5),
    itinerary: { legs: [leg("DEL", "CCU", "6E", "6E 6022", 5, "07:10")] }, passengers: PAX });
  // Company B: one booking, departure unknown, requested.
  const bB: any = await mb({ workspaceId: oid(CUST_B), type: "FLIGHT", supplierPNR: "QCBETA", travelDate: inDays(8),
    itinerary: { legs: [leg("PNQ", "DEL", "UK", "UK 970", 8, null)] }, passengers: [{ name: "Vikram Joshi", email: leaderB.email, type: "ADULT" }] });

  /* ── requests (as the customer API would have written them) ─────── */
  const now = Date.now();
  let n = 0;
  async function request(b: any, legIndex: number, by: any, paxIdx: number[], extra: any = {}) {
    const l = bookingLegs(b)[legIndex];
    const lc = resolveLegContext(b, l, []);
    const at = new Date(now - (60 - ++n * 7) * 60_000);
    return WebCheckinRequest.create({
      workspaceId: b.workspaceId, manualBookingId: b._id, bookingRef: b.bookingRef, legIndex,
      leg: { airline: l.airline, flightNo: l.flightNo, origin: l.origin, destination: l.destination, departDate: l.departDate, departTime: l.departTime },
      departureAt: lc.departureAt, departureAtSetByOps: false, pnr: lc.pnr,
      requestedBy: by._id, requestedByName: by.name, requestedByEmail: by.email,
      seatPreference: "NO_PREFERENCE", customerNote: "", status: "REQUESTED", requestedAt: at,
      items: paxIdx.map((i) => ({ passengerIndex: i, passengerName: b.passengers[i].name, ...(b.passengers[i].email ? { passengerEmail: b.passengers[i].email } : {}) })),
      ...extra,
    });
  }
  const file = (r: any, item: any, name: string, by: any) => ({
    s3Key: `webcheckin/${r._id}/${item._id}/seed-${name}`, mimeType: "application/pdf", size: 48213, originalFilename: name, uploadedBy: by._id, uploadedAt: new Date(now - 20 * 60_000),
  });

  await request(b1, 1, pax1, [0], { seatPreference: "AISLE", customerNote: "Extra legroom if possible." });

  const r2a: any = await request(b2, 0, leaderA, [0, 1], { seatPreference: "WINDOW", customerNote: "Please seat us together.", status: "IN_PROGRESS", assignedTo: rhea._id, assignedToName: rhea.name, inProgressAt: new Date(now - 25 * 60_000) });
  r2a.items[0].file = file(r2a, r2a.items[0], "EK511-Aarav-Mehta.pdf", rhea);
  r2a.items[0].status = "CHECKED_IN";
  r2a.items[0].seat = "23A";
  await r2a.save();

  const r2b: any = await request(b2, 1, leaderA, [0, 1], { status: "IN_PROGRESS", assignedTo: kabir._id, assignedToName: kabir.name });
  r2b.items[0].file = file(r2b, r2b.items[0], "EK510-Aarav-Mehta.pdf", kabir);
  r2b.items[1].file = file(r2b, r2b.items[1], "EK510-Diya-Rao.pdf", kabir);
  for (const [i, seat] of [[0, "31K"], [1, "31J"]] as const) {
    r2b.items[i].status = "CHECKED_IN";
    r2b.items[i].seat = seat;
  }
  r2b.status = "COMPLETED";
  r2b.completedAt = new Date(now - 10 * 60_000);
  r2b.closedBy = kabir._id;
  r2b.closedByName = kabir.name;
  await r2b.save();

  await request(b5, 0, leaderA, [0, 1], {
    status: "FAILED", assignedTo: kabir._id, assignedToName: kabir.name, failedAt: new Date(now - 5 * 60_000), closedBy: kabir._id, closedByName: kabir.name,
    failureReason: "The airline does not allow web check-in on this fare. Please check in at the airport counter.",
  }).then(async (r: any) => {
    for (const it of r.items) {
      it.status = "FAILED";
      it.failureReason = r.failureReason;
    }
    await r.save();
  });

  await request(b7, 0, pax1, [0]);
  await request(bB, 0, leaderB, [0]);

  /* ── the booking moves under open requests (raw: no hooks) ──────── */
  await ManualBooking.collection.updateOne({ _id: b1._id }, { $set: { "itinerary.legs.1.departTime": "19:30" } });
  await ManualBooking.collection.updateOne({ _id: b7._id }, { $set: { status: "CANCELLED" } });
  // The mirror follows (the raw update skips the model hook that would sync it).
  await db.collection("travelbookings").updateOne({ reference: b7._id }, { $set: { status: "CANCELLED" } });

  console.log("[seed:webcheckin] done");
  console.table([
    { booking: b1.bookingRef, what: "2 legs: leg 1 none; leg 2 REQUESTED by Aarav, time moved 18:45→19:30" },
    { booking: b2.bookingRef, what: "2 legs: leg 1 IN_PROGRESS (Rhea, Aarav's pass up); leg 2 COMPLETED (both passes)" },
    { booking: b3.bookingRef, what: "departure time unknown, no request" },
    { booking: b4.bookingRef, what: `2 legs: leg 1 departs ${soon.ymd} ${soon.hm} IST — past the 2h cutoff; leg 2 open` },
    { booking: b5.bookingRef, what: "FAILED with a reason" },
    { booking: "(dummy)", what: "DUMMY_FLIGHT — no web check-in" },
    { booking: b7.bookingRef, what: "CANCELLED after Aarav's REQUESTED request" },
    { booking: bB.bookingRef, what: "Company B, departure unknown, REQUESTED" },
  ]);
  console.log(`Logins (password ${QC_PASSWORD}): leader.alpha / aarav.alpha / diya.alpha / leader.beta / rhea.ops / kabir.ops / mis.reader  @${DOMAIN}`);
  console.log(`IDs: rhea=${rhea._id} kabir=${kabir._id} leaderA=${leaderA._id} pax1=${pax1._id} pax2=${pax2._id} leaderB=${leaderB._id}`);
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error("[seed:webcheckin] failed:", e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
