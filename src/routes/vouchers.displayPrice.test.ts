// apps/backend/src/routes/vouchers.displayPrice.test.ts
//
// PUT / DELETE /api/vouchers/:id/display-price, and how the price travels:
//   - set / edit / remove, each followed by a re-render that receives it
//   - hotel and flight (flight: the fare of the whole booking, "Total Fare"),
//     WRITE only, workspace-scoped
//   - bad amounts / currencies refused, nothing stored
//   - a record that can't render (422) or a failed render keeps the old price
//   - PATCH extractedJson and POST /render keep the price
//   - GET /:id carries it (the cost only for WRITE / SUPERADMIN); the queue
//     carries only hasDisplayPrice
//   - with the Lambda flag on, the v2 HTML has the Total Amount row
//
// Real: vouchers router, VoucherExtraction model, adapter, shared hotel
// template, in-memory Mongo. Stubbed: guards (identity + grant level from
// headers), S3, the v1 renderer and the Lambda invoke (both capture input).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { formatVoucherPriceText, voucherPriceFromStored } from "@plumtrips/shared/voucher-templates/displayPrice";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    req.workspaceId = id;
    req.workspaceObjectId = new mongoose.Types.ObjectId(id);
    req.workspace = { _id: req.workspaceObjectId, customerId: null };
    next();
  },
  requireResolvedWorkspace: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../middleware/requireFeature.js", () => ({
  requireFeature: () => (_req: any, _res: any, next: any) => next(),
  requireAnyFeature: () => (_req: any, _res: any, next: any) => next(),
}));
// The grant level comes from x-test-grant (default WRITE): READ fails a WRITE
// guard. Like the real guard, an admitted caller gets req.permissionAccess.
vi.mock("../middleware/requirePermission.js", () => {
  const gate = (level: string) => (req: any, res: any, next: any) => {
    const have = String(req.headers["x-test-grant"] || "WRITE");
    if (level === "WRITE" && have !== "WRITE" && have !== "FULL") return res.status(403).json({ message: "Forbidden" });
    req.permissionAccess = have;
    next();
  };
  return {
    requirePermission: (_key: string, level: string) => gate(level),
    requireAnyPermission: (_keys: string[], level: string) => gate(level),
  };
});
// Every upload's metadata (file name, prefix — everything but the bytes) is
// kept, to prove a price never reaches a file name or key.
const uploads = vi.hoisted(() => [] as string[]);
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: async (opts: any) => {
    const { buffer: _b, ...meta } = opts ?? {};
    uploads.push(JSON.stringify(meta));
    return { bucket: "b", key: `rendered-${Math.random()}.pdf`, url: "u" };
  },
  deleteObject: async () => {},
}));
vi.mock("../utils/s3Presign.js", () => ({ presignGetObject: async () => "signed://x" }));
vi.mock("../config/aws.js", () => ({ s3: { send: async () => ({}) } }));

const state = vi.hoisted(() => ({ lambda: false, failV1: false, lambdaHtml: [] as string[] }));
vi.mock("../services/voucherLambdaRenderer.js", () => ({
  get VOUCHER_RENDER_VIA_LAMBDA() {
    return state.lambda;
  },
  invokeRendererLambda: async (html: string) => {
    state.lambdaHtml.push(html);
    return Buffer.from("%PDF-v2");
  },
}));
const v1Mock = vi.fn(async (_data: any, _opts?: any) => {
  if (state.failV1) throw new Error("pdfkit exploded");
  return Buffer.from("%PDF-v1");
});
vi.mock("../services/pdfService.js", () => ({ generateTravelPDF: (d: any, o: any) => v1Mock(d, o) }));

const { default: vouchersRouter } = await import("./vouchers.js");

const app = express();
app.use(express.json());
app.use("/api/vouchers", vouchersRouter);

let mongod: MongoMemoryServer;
const col = () => mongoose.connection.db!.collection("voucherextractions");
const oid = () => new mongoose.Types.ObjectId();
const WS_A = oid();
const WS_B = oid();
const USER = oid();
const asA = (r: request.Test, grant = "WRITE") =>
  r
    .set("x-test-user", JSON.stringify({ _id: String(USER), roles: ["ADMIN"] }))
    .set("x-test-ws", String(WS_A))
    .set("x-test-grant", grant);
const asB = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ _id: String(USER), roles: ["ADMIN"] })).set("x-test-ws", String(WS_B));

function hotelDoc(over: Record<string, any> = {}) {
  return {
    workspaceId: WS_A, createdBy: USER, docType: "hotel", status: "SUCCESS",
    s3: { bucket: "b", key: "src", url: "u" },
    file: { originalName: "taj.pdf", mime: "application/pdf", size: 1234 },
    extractedJson: {
      type: "hotel",
      booking_info: { custom_logo: "https://logo/x.png", booking_id: "BK-77", booking_date: "2026-11-01" },
      hotel_details: { name: "Taj Lakefront", address: "Lake Rd", city: "Bhopal" },
      stay_details: { check_in_date: "12 Dec 2026", check_out_date: "15 Dec 2026", total_nights: "3" },
      room_details: { room_type: "Deluxe" },
      guest_details: { primary_guest: "Asha Rao" },
      policies: { important_notes: [] },
    },
    renderedS3: { bucket: "b", key: "old.pdf", url: "u" },
    renderedRevision: 1,
    createdAt: new Date(),
    ...over,
  };
}
const insert = async (doc: Record<string, any>) => (await col().insertOne(doc)).insertedId;
const stored = async (id: any) => (await col().findOne({ _id: id })) as any;
// An INR single amount: how records priced before the GST price look. Still
// valid and still printed, but PUT no longer accepts one (INR = GST price).
const PRICE = { amount: 12500, currency: "INR", inclusiveOfTaxes: true };
// The single amount PUT still takes: another currency.
const SINGLE = { amount: 12500, currency: "USD", inclusiveOfTaxes: true };
// GST prices. The actual price (our cost) is chosen to be unmistakable: it, the
// service fee and the margin must never appear outside GET /:id.
const ACTUAL = 8123.45;
const GST_FULL = { kind: "GST", actualPrice: ACTUAL, quotedPrice: 10000, gstMode: "FULL", gstRate: 18 };
const GST_MARKUP = { ...GST_FULL, gstMode: "MARKUP", showGstAmount: true };
const SECRETS = ["8123.45", "8,123.45", "1876.55", "1,876.55", "1590.3", "1,590.30"];
const put = (id: any, body: any, grant = "WRITE") => asA(request(app).put(`/api/vouchers/${id}/display-price`), grant).send(body);
const del = (id: any, grant = "WRITE") => asA(request(app).delete(`/api/vouchers/${id}/display-price`), grant);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("voucher-display-price-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  v1Mock.mockClear();
  state.lambda = false;
  state.failV1 = false;
  state.lambdaHtml.length = 0;
  uploads.length = 0;
});

describe("set / edit / remove", () => {
  it("PUT stores the price, re-renders with it and returns the updated record", async () => {
    const id = await insert(hotelDoc());
    const r = await put(id, SINGLE);
    expect(r.status).toBe(200);
    expect(r.body.displayPrice).toMatchObject(SINGLE);
    expect(r.body.displayPrice.setAt).toBeTruthy();
    expect(String(r.body.displayPrice.setBy)).toBe(String(USER));
    expect(r.body.renderedRevision).toBe(2);
    expect(r.body.displayDates).toBeDefined(); // same shape as GET /:id

    const row = await stored(id);
    expect(row.displayPrice).toMatchObject(SINGLE);
    expect(row.extractedJson.displayPrice).toBeUndefined(); // never inside extractedJson
    expect(row.renderedS3.key).not.toBe("old.pdf");
    expect(row.supersededRenders.map((x: any) => x.key)).toEqual(["old.pdf"]);
    expect(v1Mock).toHaveBeenCalledTimes(1);
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: SINGLE });
  });

  it("PUT again edits it", async () => {
    const id = await insert(hotelDoc());
    await put(id, SINGLE);
    const r = await put(id, { amount: "1250.5", currency: "USD", inclusiveOfTaxes: false });
    expect(r.status).toBe(200);
    expect(r.body.displayPrice).toMatchObject({ amount: 1250.5, currency: "USD", inclusiveOfTaxes: false });
    expect(v1Mock.mock.calls[1][1]).toEqual({ displayPrice: { amount: 1250.5, currency: "USD", inclusiveOfTaxes: false } });
  });

  it("DELETE clears it and re-renders without it", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE, setAt: new Date() } }));
    const r = await del(id);
    expect(r.status).toBe(200);
    expect(r.body.displayPrice).toBeNull();
    expect((await stored(id)).displayPrice).toBeUndefined();
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: null });
  });
});

describe("who and what", () => {
  it("a record that is neither hotel nor flight is refused (400), nothing stored, nothing rendered", async () => {
    const id = await insert(hotelDoc({ docType: "train", extractedJson: { type: "train" } }));
    const r = await put(id, SINGLE);
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/hotel voucher or a flight ticket/i);
    expect((await stored(id)).displayPrice).toBeUndefined();
    expect((await del(id)).status).toBe(400);
    expect(v1Mock).not.toHaveBeenCalled();
  });

  it("READ-only: 403 on PUT and DELETE", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    expect((await put(id, { ...SINGLE, amount: 99 }, "READ")).status).toBe(403);
    expect((await put(id, GST_FULL, "READ")).status).toBe(403);
    expect((await del(id, "READ")).status).toBe(403);
    expect((await stored(id)).displayPrice.amount).toBe(12500);
  });

  it("another workspace's record: 404", async () => {
    const id = await insert(hotelDoc());
    expect((await asB(request(app).put(`/api/vouchers/${id}/display-price`)).send(SINGLE)).status).toBe(404);
    expect((await asB(request(app).put(`/api/vouchers/${id}/display-price`)).send(GST_FULL)).status).toBe(404);
    expect((await asB(request(app).delete(`/api/vouchers/${id}/display-price`))).status).toBe(404);
    expect((await stored(id)).displayPrice).toBeUndefined();
  });

  it.each([
    [{ ...SINGLE, amount: 0 }, "amount"],
    [{ ...SINGLE, amount: -5 }, "amount"],
    [{ ...SINGLE, amount: 12.345 }, "amount"],
    [{ ...SINGLE, amount: "12.345" }, "amount"],
    [{ ...SINGLE, amount: 10_000_000 }, "amount"],
    [{ ...SINGLE, amount: "abc" }, "amount"],
    [{ ...SINGLE, amount: "" }, "amount"],
    [{ currency: "USD", inclusiveOfTaxes: true }, "amount"],
    [PRICE, "currency"], // an INR single amount: INR prices are GST prices now
    [{ ...SINGLE, currency: "JPY" }, "currency"],
    [{ ...SINGLE, currency: "inr" }, "currency"],
    [{ ...SINGLE, currency: undefined }, "currency"],
    [{ ...SINGLE, inclusiveOfTaxes: "yes" }, "inclusiveOfTaxes"],
  ])("refuses %j (400 on %s)", async (body, field) => {
    const id = await insert(hotelDoc());
    const r = await put(id, body);
    expect(r.status).toBe(400);
    expect(r.body.errors[field]).toBeTruthy();
    expect((await stored(id)).displayPrice).toBeUndefined();
    expect(v1Mock).not.toHaveBeenCalled();
  });

  it("accepts the largest amount below the cap", async () => {
    const id = await insert(hotelDoc());
    expect((await put(id, { ...SINGLE, amount: 9_999_999.99 })).status).toBe(200);
    expect((await put(id, { ...GST_FULL, actualPrice: 9_999_999.99, quotedPrice: 9_999_999.99 })).status).toBe(200);
  });
});

describe("price and PDF never disagree", () => {
  it("a record that can't render: 422 with the validation, old price kept", async () => {
    const ej = hotelDoc().extractedJson;
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE }, extractedJson: { ...ej, booking_info: { booking_id: "BK-77" } } }));
    const r = await put(id, { ...SINGLE, amount: 500 });
    expect(r.status).toBe(422);
    expect(r.body.message).toBe("Price not saved: Cannot render: missing required fields (booking_info.custom_logo)");
    expect(r.body.validation.blockingMissing).toContain("booking_info.custom_logo");
    expect((await stored(id)).displayPrice.amount).toBe(12500);
  });

  it("a failed render: 500 with the real reason, old price and old PDF kept", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    state.failV1 = true;
    const r = await put(id, { ...SINGLE, amount: 500 });
    expect(r.status).toBe(500);
    expect(r.body.message).toBe("Price not saved: pdfkit exploded");
    expect(r.body.reason).toBe("pdfkit exploded");
    const row = await stored(id);
    expect(row.displayPrice.amount).toBe(12500);
    expect(row.renderedS3.key).toBe("old.pdf");
    expect(row.errorDetails.stage).toBe("RENDER_PDF_FAILED_MANUAL");
  });

  it("a failed render on remove keeps the price", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    state.failV1 = true;
    const r = await del(id);
    expect(r.status).toBe(500);
    expect(r.body.message).toBe("Price not removed: pdfkit exploded");
    expect((await stored(id)).displayPrice.amount).toBe(12500);
  });
});

describe("other writes keep it", () => {
  it("PATCH extractedJson keeps the price, and a displayPrice inside extractedJson is ignored", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    const ej = { ...hotelDoc().extractedJson, displayPrice: { amount: 1, currency: "USD", inclusiveOfTaxes: false } };
    const r = await asA(request(app).patch(`/api/vouchers/${id}`)).send({ extractedJson: ej });
    expect(r.status).toBe(200);
    expect((await stored(id)).displayPrice).toMatchObject(PRICE);

    await asA(request(app).post(`/api/vouchers/${id}/render`)).expect(200);
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: PRICE });
  });

  it("POST /render keeps the price and prints it", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    await asA(request(app).post(`/api/vouchers/${id}/render`)).expect(200);
    expect((await stored(id)).displayPrice).toMatchObject(PRICE);
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: PRICE });
  });

  it("POST /render with no price passes null", async () => {
    const id = await insert(hotelDoc());
    await asA(request(app).post(`/api/vouchers/${id}/render`)).expect(200);
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: null });
  });
});

describe("reads", () => {
  it("GET /:id carries displayPrice (null when unset)", async () => {
    const a = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    const b = await insert(hotelDoc());
    expect((await asA(request(app).get(`/api/vouchers/${a}`))).body.displayPrice).toMatchObject(PRICE);
    expect((await asA(request(app).get(`/api/vouchers/${b}`))).body.displayPrice).toBeNull();
  });

  it("the queue carries hasDisplayPrice only — never the amount", async () => {
    const a = await insert(hotelDoc({ displayPrice: { ...PRICE, amount: 98765 } }));
    await insert(hotelDoc());
    const r = await asA(request(app).get("/api/vouchers/queue")).expect(200);
    const byId = new Map(r.body.items.map((i: any) => [String(i._id), i]));
    const priced: any = byId.get(String(a));
    expect(priced.hasDisplayPrice).toBe(true);
    expect(r.body.items.filter((i: any) => !i.hasDisplayPrice)).toHaveLength(1);
    expect(JSON.stringify(r.body)).not.toContain("98765");
    expect(r.body.items.every((i: any) => !("displayPrice" in i))).toBe(true);
  });
});

describe("v2 (Lambda flag on)", () => {
  it("the redesigned hotel template gets the price: a Total Amount card", async () => {
    state.lambda = true;
    const id = await insert(hotelDoc());
    await put(id, SINGLE).expect(200);
    expect(v1Mock).not.toHaveBeenCalled();
    expect((await stored(id)).renderedTemplateVersion).toBe("v3-hotel");
    const html = state.lambdaHtml[0];
    expect(html).toContain("Total Amount");
    expect(html).toContain("USD 12,500.00 (inclusive of all taxes)");

    await del(id).expect(200);
    expect(state.lambdaHtml[1]).not.toContain("Total Amount");
  });
});

describe("GST price (INR)", () => {
  it("FULL: stored with the server's figures; the renderer gets no actual price", async () => {
    const id = await insert(hotelDoc());
    const r = await put(id, GST_FULL);
    expect(r.status).toBe(200);
    const row = await stored(id);
    expect(row.displayPrice).toMatchObject({
      kind: "GST", currency: "INR", actualPrice: ACTUAL, quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: false,
      computed: { roomCharges: 10000, gst: 1800, total: 11800, margin: 1876.55 },
    });
    expect(row.displayPrice.setAt).toBeTruthy();
    // the reply is GET /:id's body: ops see their own cost
    expect(r.body.displayPrice.actualPrice).toBe(ACTUAL);

    const printed = v1Mock.mock.calls[0][1].displayPrice;
    expect(printed).toEqual({
      kind: "GST", currency: "INR", quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: false,
      roomCharges: 10000, gst: 1800, total: 11800,
    });
    for (const x of SECRETS) expect(JSON.stringify(v1Mock.mock.calls[0])).not.toContain(x);
  });

  it("MARKUP with the GST shown: GST inside the quoted price", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_MARKUP).expect(200);
    expect((await stored(id)).displayPrice).toMatchObject({
      gstMode: "MARKUP", showGstAmount: true,
      computed: { roomCharges: 10000, serviceFee: 1590.3, gst: 286.25, total: 10000, margin: 1590.3 },
    });
    expect(v1Mock.mock.calls[0][1].displayPrice).toMatchObject({ gst: 286.25, total: 10000, showGstAmount: true });
  });

  it("the 8000 / 10000 markup example stores 305.08 GST, total 10000", async () => {
    const id = await insert(hotelDoc());
    await put(id, { ...GST_MARKUP, actualPrice: 8000 }).expect(200);
    expect((await stored(id)).displayPrice.computed).toMatchObject({ gst: 305.08, serviceFee: 1694.92, total: 10000 });
  });

  it("ignores totals the client sends: the server works them out", async () => {
    const id = await insert(hotelDoc());
    const tampered = {
      ...GST_FULL, gst: 1, total: 1, roomCharges: 1, serviceFee: 1, margin: 1,
      computed: { roomCharges: 1, gst: 1, total: 1, margin: 1 }, setBy: String(oid()), extra: "x",
    };
    await put(id, tampered).expect(200);
    const row = await stored(id);
    expect(row.displayPrice.computed).toEqual({ roomCharges: 10000, gst: 1800, total: 11800, margin: 1876.55 });
    expect(String(row.displayPrice.setBy)).toBe(String(USER));
    expect(row.displayPrice.extra).toBeUndefined();
    expect(row.displayPrice.gst).toBeUndefined();
    expect(v1Mock.mock.calls[0][1].displayPrice.total).toBe(11800);
  });

  it("FULL never keeps showGstAmount", async () => {
    const id = await insert(hotelDoc());
    await put(id, { ...GST_FULL, showGstAmount: true }).expect(200);
    expect((await stored(id)).displayPrice.showGstAmount).toBe(false);
  });

  it.each([
    [{ ...GST_FULL, actualPrice: 0 }, "actualPrice"],
    [{ ...GST_FULL, actualPrice: "1.234" }, "actualPrice"],
    [{ ...GST_FULL, actualPrice: undefined }, "actualPrice"],
    [{ ...GST_FULL, quotedPrice: -1 }, "quotedPrice"],
    [{ ...GST_FULL, quotedPrice: 10_000_000 }, "quotedPrice"],
    [{ ...GST_FULL, gstMode: "ON_FULL" }, "gstMode"],
    [{ ...GST_FULL, gstRate: 28 }, "gstRate"],
    [{ ...GST_FULL, gstRate: undefined }, "gstRate"],
    [{ ...GST_MARKUP, showGstAmount: "no" }, "showGstAmount"],
    [{ ...GST_FULL, currency: "USD" }, "currency"],
  ])("refuses %j (400 on %s), nothing stored, nothing rendered", async (body, field) => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    const r = await put(id, body);
    expect(r.status).toBe(400);
    expect(r.body.errors[field]).toBeTruthy();
    expect((await stored(id)).displayPrice).toMatchObject(PRICE);
    expect(v1Mock).not.toHaveBeenCalled();
  });

  it("GST → single amount replaces the whole price: no actual price left behind", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_FULL).expect(200);
    await put(id, SINGLE).expect(200);
    const dp = (await stored(id)).displayPrice;
    expect(dp).toMatchObject(SINGLE);
    for (const k of ["kind", "actualPrice", "quotedPrice", "computed"]) expect(dp[k]).toBeUndefined();
  });

  it("a legacy INR record keeps printing as before; replacing it with a GST price works", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    await asA(request(app).post(`/api/vouchers/${id}/render`)).expect(200);
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: PRICE });
    await put(id, GST_FULL).expect(200);
    expect((await stored(id)).displayPrice.amount).toBeUndefined();
  });

  it("POST /render and PATCH keep the GST price, still without the actual price", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_MARKUP).expect(200);
    await asA(request(app).patch(`/api/vouchers/${id}`)).send({ extractedJson: hotelDoc().extractedJson }).expect(200);
    await asA(request(app).post(`/api/vouchers/${id}/render`)).expect(200);
    const last = v1Mock.mock.calls.at(-1)![1].displayPrice;
    expect(last).toMatchObject({ kind: "GST", gst: 286.25 });
    expect("actualPrice" in last).toBe(false);
  });
});

describe("GST price: where the actual price may appear", () => {
  const asUser = (r: request.Test, user: Record<string, unknown>, grant: string) =>
    r.set("x-test-user", JSON.stringify({ _id: String(USER), ...user })).set("x-test-ws", String(WS_A)).set("x-test-grant", grant);

  it("GET /:id: the cost and margin go to adminVouchers WRITE / FULL holders", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_MARKUP).expect(200);
    for (const grant of ["WRITE", "FULL"]) {
      const r = await asA(request(app).get(`/api/vouchers/${id}`), grant).expect(200);
      expect(r.body.displayPrice).toMatchObject({
        kind: "GST",
        actualPrice: ACTUAL,
        computed: { roomCharges: 10000, serviceFee: 1590.3, gst: 286.25, total: 10000, margin: 1590.3 },
      });
    }
  });

  it("GET /:id: and to a real SUPERADMIN, whatever the grant", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_MARKUP).expect(200);
    const r = await asUser(request(app).get(`/api/vouchers/${id}`), { roles: ["SUPERADMIN"] }, "READ").expect(200);
    expect(r.body.displayPrice).toMatchObject({ actualPrice: ACTUAL, computed: { margin: 1590.3, serviceFee: 1590.3 } });
  });

  it("GET /:id for READ-only: the price as it prints, without the cost, margin or service fee", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_MARKUP).expect(200);
    const callers: Array<[Record<string, unknown>, string]> = [
      [{ roles: ["ADMIN"] }, "READ"],
      // A SUPERADMIN impersonating a demo user is not a real SUPERADMIN.
      [{ roles: ["SUPERADMIN"], _demoImpersonation: true }, "READ"],
    ];
    for (const [user, grant] of callers) {
      const r = await asUser(request(app).get(`/api/vouchers/${id}`), user, grant).expect(200);
      const dp = r.body.displayPrice;
      expect(dp).toEqual({
        kind: "GST", currency: "INR", quotedPrice: 10000, gstMode: "MARKUP", gstRate: 18, showGstAmount: true,
        computed: { roomCharges: 10000, gst: 286.25, total: 10000 },
        setBy: expect.any(String), setAt: expect.any(String),
      });
      for (const x of SECRETS) expect(JSON.stringify(r.body)).not.toContain(x);
      // …and it still prints the same lines the voucher does.
      expect(formatVoucherPriceText(voucherPriceFromStored(dp)!)).toBe(
        formatVoucherPriceText(voucherPriceFromStored((await stored(id)).displayPrice)!),
      );
    }
  });

  it("GET /:id for READ-only: a FULL price keeps its printed lines too", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_FULL).expect(200);
    const r = await asA(request(app).get(`/api/vouchers/${id}`), "READ").expect(200);
    expect(r.body.displayPrice.computed).toEqual({ roomCharges: 10000, gst: 1800, total: 11800 });
    expect("actualPrice" in r.body.displayPrice).toBe(false);
    expect(formatVoucherPriceText(voucherPriceFromStored(r.body.displayPrice)!)).toBe(
      "Room Charges ₹10,000.00 · GST @18% ₹1,800.00 · Total ₹11,800.00",
    );
  });

  it("GET /:id for READ-only: a single-amount price is unchanged", async () => {
    const id = await insert(hotelDoc());
    await put(id, SINGLE).expect(200);
    const w = await asA(request(app).get(`/api/vouchers/${id}`), "WRITE").expect(200);
    const r = await asA(request(app).get(`/api/vouchers/${id}`), "READ").expect(200);
    expect(r.body.displayPrice).toEqual(w.body.displayPrice);
  });

  it("the queue and the counts: never — only hasDisplayPrice", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_MARKUP).expect(200);
    for (const grant of ["WRITE", "READ"]) {
      const q = await asA(request(app).get("/api/vouchers/queue"), grant).expect(200);
      const item = q.body.items.find((i: any) => String(i._id) === String(id));
      expect(item.hasDisplayPrice).toBe(true);
      expect("displayPrice" in item).toBe(false);
      const c = await asA(request(app).get("/api/vouchers/counts"), grant).expect(200);
      for (const x of [...SECRETS, "286.25", "10000"]) {
        expect(JSON.stringify(q.body)).not.toContain(x);
        expect(JSON.stringify(c.body)).not.toContain(x);
      }
    }
  });

  it("the render reply and the uploaded file's name/metadata: never", async () => {
    const id = await insert(hotelDoc());
    await put(id, GST_FULL).expect(200);
    const r = await asA(request(app).post(`/api/vouchers/${id}/render`)).expect(200);
    expect(uploads.length).toBeGreaterThan(0);
    for (const x of [...SECRETS, "11800", "11,800"]) {
      expect(JSON.stringify(r.body)).not.toContain(x);
      for (const u of uploads) expect(u).not.toContain(x);
    }
  });

  it("v2 (Lambda): the Summary of Charges prints, the actual price does not", async () => {
    state.lambda = true;
    const id = await insert(hotelDoc());
    await put(id, GST_FULL).expect(200);
    await put(id, { ...GST_MARKUP, showGstAmount: false }).expect(200);
    await put(id, GST_MARKUP).expect(200);
    const [full, hidden, shown] = state.lambdaHtml;
    for (const x of ["Summary of Charges", "Room Charges", "₹10,000.00", "GST @18%", "₹1,800.00", "₹11,800.00"]) expect(full).toContain(x);
    expect(hidden).toContain("(inclusive of all taxes)");
    expect(hidden).not.toContain("GST @");
    expect(shown).toContain("Inclusive of GST @18%:");
    expect(shown).toContain("₹286.25");
    for (const h of [full, hidden, shown]) {
      expect(h).not.toContain("Total Amount");
      for (const x of SECRETS) expect(h).not.toContain(x);
    }
  });
});

/* ── Flight tickets: the same price, labelled as the fare of the whole booking ── */

function flightDoc(legs = 1, pax = 2, over: Record<string, any> = {}) {
  const route = [["DEL", "BOM"], ["BOM", "BLR"], ["BLR", "MAA"]];
  return hotelDoc({
    docType: "flight",
    file: { originalName: "ticket.pdf", mime: "application/pdf", size: 1234 },
    extractedJson: {
      type: "flight",
      booking_info: { custom_logo: "https://logo/x.png", booking_id: "FB-1", booking_date: "12 Oct 2026", pnr: "8RLUYX" },
      flight_details: {
        segments: route.slice(0, legs).map(([o, d], i) => ({
          airline: "Air India", flight_no: `AI 23${i}`, class: "Economy",
          origin: { code: o, city: null, date: `${15 + i} Oct 2026`, time: "06:55", terminal: null },
          destination: { code: d, city: null, date: `${15 + i} Oct 2026`, time: "09:05", terminal: null },
          ancillaries: {},
        })),
      },
      passengers: Array.from({ length: pax }, (_, i) => ({ name: `Mr Pax${i + 1} Rao`, type: "adult", ticket_no: null })),
      policies: { important_notes: [] },
    },
    ...over,
  });
}

describe("flight tickets", () => {
  it("PUT a GST price: stored with the server's figures, re-rendered; v1 gets it without the actual price", async () => {
    const id = await insert(flightDoc());
    const r = await put(id, GST_FULL).expect(200);
    expect(r.body.displayPrice).toMatchObject({ kind: "GST", actualPrice: ACTUAL, computed: { roomCharges: 10000, gst: 1800, total: 11800 } });
    expect((await stored(id)).displayPrice.computed).toMatchObject({ roomCharges: 10000, gst: 1800, total: 11800 });
    const sent = v1Mock.mock.calls.at(-1)![1].displayPrice;
    expect(sent).toMatchObject({ kind: "GST", roomCharges: 10000, gst: 1800, total: 11800 });
    expect("actualPrice" in sent).toBe(false);
  });

  it("an INR single amount is refused on a flight too; another currency is taken", async () => {
    const id = await insert(flightDoc());
    expect((await put(id, PRICE)).status).toBe(400);
    expect((await stored(id)).displayPrice).toBeUndefined();
    await put(id, SINGLE).expect(200);
    expect((await stored(id)).displayPrice).toMatchObject(SINGLE);
  });

  it("DELETE clears it and re-renders without it", async () => {
    const id = await insert(flightDoc());
    await put(id, GST_MARKUP).expect(200);
    await del(id).expect(200);
    expect((await stored(id)).displayPrice ?? null).toBeNull();
    expect(v1Mock.mock.calls.at(-1)![1]).toEqual({ displayPrice: null });
  });

  it("READ-only: 403 on PUT", async () => {
    const id = await insert(flightDoc());
    expect((await put(id, GST_FULL, "READ")).status).toBe(403);
  });

  it("v3 (Lambda): every variant prints Total Fare before the manifest; the actual price never", async () => {
    state.lambda = true;
    const id = await insert(flightDoc());
    await put(id, GST_FULL).expect(200);
    await put(id, { ...GST_MARKUP, showGstAmount: false }).expect(200);
    await put(id, GST_MARKUP).expect(200);
    await put(id, SINGLE).expect(200);
    const [full, hidden, shown, usd] = state.lambdaHtml;
    for (const x of ["Summary of Charges", "Total Fare", "₹10,000.00", "GST @18%", "₹1,800.00", "₹11,800.00"]) expect(full).toContain(x);
    expect(hidden).toContain("(inclusive of all taxes)");
    expect(hidden).not.toContain("GST @");
    expect(shown).toContain("Inclusive of GST @18%:");
    expect(shown).toContain("₹286.25");
    expect(usd).toContain("Total Amount");
    expect(usd).toContain("USD 12,500.00 (inclusive of all taxes)");
    for (const h of [full, hidden, shown]) {
      expect(h).not.toContain("Room Charges");
      const at = h.indexOf('data-block="charges"');
      expect(at).toBeGreaterThan(h.indexOf('data-block="essentials"'));
      expect(at).toBeLessThan(h.indexOf('data-block="manifest"'));
      expect(at).toBeLessThan(h.indexOf("Important Travel Information"));
      for (const x of SECRETS) expect(h).not.toContain(x);
    }
  });

  it("v3 (Lambda): 3 legs, 6 passengers — printed once, before every leg's manifest; one flow, no forced breaks", async () => {
    state.lambda = true;
    const id = await insert(flightDoc(3, 6));
    await put(id, GST_FULL).expect(200);
    const h = state.lambdaHtml.at(-1)!;
    expect(h.match(/data-block="charges"/g)?.length).toBe(1);
    expect(h.match(/data-block="manifest"/g)?.length).toBe(3);
    expect(h.indexOf('data-block="charges"')).toBeLessThan(h.indexOf('data-block="manifest"'));
    expect(h).not.toMatch(/page-break-before|break-before:page/);
    expect(await stored(id)).toMatchObject({ renderedTemplateVersion: "v3-flight" });
  });

  it("GET /:id: the cost for WRITE; READ-only gets the printed figures only, labelled as the fare", async () => {
    const id = await insert(flightDoc());
    await put(id, GST_MARKUP).expect(200);
    const w = await asA(request(app).get(`/api/vouchers/${id}`), "WRITE").expect(200);
    expect(w.body.displayPrice).toMatchObject({ actualPrice: ACTUAL, computed: { serviceFee: 1590.3, margin: 1590.3 } });
    const r = await asA(request(app).get(`/api/vouchers/${id}`), "READ").expect(200);
    expect(r.body.displayPrice.computed).toEqual({ roomCharges: 10000, gst: 286.25, total: 10000 });
    for (const x of SECRETS) expect(JSON.stringify(r.body)).not.toContain(x);
    expect(formatVoucherPriceText(voucherPriceFromStored(r.body.displayPrice)!, "flight")).toBe(
      "Total Fare ₹10,000.00 · Inclusive of GST @18%: ₹286.25",
    );
  });

  it("the queue: hasDisplayPrice only, never an amount", async () => {
    const id = await insert(flightDoc());
    await put(id, GST_FULL).expect(200);
    for (const grant of ["WRITE", "READ"]) {
      const q = await asA(request(app).get("/api/vouchers/queue"), grant).expect(200);
      const item = q.body.items.find((i: any) => String(i._id) === String(id));
      expect(item.hasDisplayPrice).toBe(true);
      expect("displayPrice" in item).toBe(false);
      for (const x of [...SECRETS, "11800", "11,800", "10000"]) expect(JSON.stringify(q.body)).not.toContain(x);
    }
  });
});

/* ── Redesigned hotel voucher: the offer strip comes from /admin/sbt/offers ── */

describe("offer strip (redesigned hotel voucher)", () => {
  const offers = (hotel: any[], flight: any[] = []) =>
    mongoose.connection.collection("sbtconfigs").insertOne({ key: "offers", value: { hotel, flight } });

  it("the first ENABLED hotel offer prints, title + description, no image URL", async () => {
    state.lambda = true;
    await offers([
      { enabled: false, title: "Switched off offer", description: "never printed", imageUrl: "https://x.example/a.png" },
      { enabled: true, title: "Monsoon stay offer", description: "Ask the desk about weekend rates.", imageUrl: "https://x.example/b.png", ctaUrl: "https://x.example" },
      { enabled: true, title: "Second enabled offer", description: "not printed: only the first" },
    ]);
    const id = await insert(hotelDoc());
    await put(id, SINGLE).expect(200);
    const h = state.lambdaHtml[0];
    expect(h).toContain('data-block="offer"');
    expect(h).toContain("Monsoon stay offer");
    expect(h).toContain("Ask the desk about weekend rates.");
    for (const x of ["Switched off offer", "Second enabled offer", "x.example"]) expect(h).not.toContain(x);
  });

  it("no enabled hotel offer → no strip (a flight offer doesn't count); no hard-coded fallback", async () => {
    state.lambda = true;
    await offers([{ enabled: false, title: "Off", description: "off" }], [{ enabled: true, title: "Flight only offer", description: "x" }]);
    const id = await insert(hotelDoc());
    await put(id, SINGLE).expect(200);
    const h = state.lambdaHtml[0];
    expect(h).not.toContain('data-block="offer"');
    for (const x of ["Flight only offer", "privilege discount", "Helloviza —"]) expect(h).not.toContain(x);
  });

  it("no offers record at all → no strip", async () => {
    state.lambda = true;
    const id = await insert(hotelDoc());
    await put(id, SINGLE).expect(200);
    expect(state.lambdaHtml[0]).not.toContain('data-block="offer"');
  });

  it("flight: the first enabled FLIGHT offer prints; a hotel offer doesn't count", async () => {
    state.lambda = true;
    await offers(
      [{ enabled: true, title: "Hotel only offer", description: "x" }],
      [{ enabled: false, title: "Off flight offer", description: "off" }, { enabled: true, title: "Lounge access offer", description: "Ask the desk about lounge passes." }],
    );
    const id = await insert(flightDoc());
    await put(id, SINGLE).expect(200);
    const h = state.lambdaHtml[0];
    expect(h).toContain('data-block="offer"');
    expect(h).toContain("Lounge access offer");
    for (const x of ["Hotel only offer", "Off flight offer"]) expect(h).not.toContain(x);
  });

  it("offer imageUrl: fetched at render time, printed as a data URI (never the URL); a failed fetch → gift icon", async () => {
    state.lambda = true;
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9e60000000049454e44ae426082", "hex");
    const fetchMock = vi.fn(async () => new Response(png, { status: 200, headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await offers([], [{ enabled: true, title: "Lounge access offer", description: "Ask the desk.", imageUrl: "https://cdn.example.com/lounge.png" }]);
      const id = await insert(flightDoc());
      await put(id, SINGLE).expect(200);
      const h = state.lambdaHtml.at(-1)!;
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(h).toContain(`src="data:image/png;base64,${png.toString("base64")}"`);
      expect(h).toContain('data-block="offer-image"');
      expect(h).not.toContain("cdn.example.com");
      fetchMock.mockImplementation(async () => new Response("nope", { status: 500 }));
      await put(id, GST_FULL).expect(200);
      const h2 = state.lambdaHtml.at(-1)!;
      expect(h2).toContain("Lounge access offer");
      expect(h2).not.toContain('data-block="offer-image"');
      expect(h2).not.toContain("cdn.example.com");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("flight: no enabled flight offer → no strip; no hard-coded Helloviza fallback", async () => {
    state.lambda = true;
    await offers([{ enabled: true, title: "Hotel only offer", description: "x" }], []);
    const id = await insert(flightDoc());
    await put(id, SINGLE).expect(200);
    const h = state.lambdaHtml[0];
    expect(h).not.toContain('data-block="offer"');
    for (const x of ["Hotel only offer", "privilege discount", "Effortless eVisa"]) expect(h).not.toContain(x);
  });
});
