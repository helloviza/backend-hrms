// apps/backend/src/routes/vouchers.displayPrice.test.ts
//
// PUT / DELETE /api/vouchers/:id/display-price, and how the price travels:
//   - set / edit / remove, each followed by a re-render that receives it
//   - hotel only (a flight voucher is refused), WRITE only, workspace-scoped
//   - bad amounts / currencies refused, nothing stored
//   - a record that can't render (422) or a failed render keeps the old price
//   - PATCH extractedJson and POST /render keep the price
//   - GET /:id carries it; the queue carries only hasDisplayPrice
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
// The grant level comes from x-test-grant (default WRITE): READ fails a WRITE guard.
vi.mock("../middleware/requirePermission.js", () => {
  const gate = (level: string) => (req: any, res: any, next: any) => {
    const have = String(req.headers["x-test-grant"] || "WRITE");
    if (level === "WRITE" && have !== "WRITE") return res.status(403).json({ message: "Forbidden" });
    next();
  };
  return {
    requirePermission: (_key: string, level: string) => gate(level),
    requireAnyPermission: (_keys: string[], level: string) => gate(level),
  };
});
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: async () => ({ bucket: "b", key: `rendered-${Math.random()}.pdf`, url: "u" }),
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
const PRICE = { amount: 12500, currency: "INR", inclusiveOfTaxes: true };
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
});

describe("set / edit / remove", () => {
  it("PUT stores the price, re-renders with it and returns the updated record", async () => {
    const id = await insert(hotelDoc());
    const r = await put(id, PRICE);
    expect(r.status).toBe(200);
    expect(r.body.displayPrice).toMatchObject(PRICE);
    expect(r.body.displayPrice.setAt).toBeTruthy();
    expect(String(r.body.displayPrice.setBy)).toBe(String(USER));
    expect(r.body.renderedRevision).toBe(2);
    expect(r.body.displayDates).toBeDefined(); // same shape as GET /:id

    const row = await stored(id);
    expect(row.displayPrice).toMatchObject(PRICE);
    expect(row.extractedJson.displayPrice).toBeUndefined(); // never inside extractedJson
    expect(row.renderedS3.key).not.toBe("old.pdf");
    expect(row.supersededRenders.map((x: any) => x.key)).toEqual(["old.pdf"]);
    expect(v1Mock).toHaveBeenCalledTimes(1);
    expect(v1Mock.mock.calls[0][1]).toEqual({ displayPrice: PRICE });
  });

  it("PUT again edits it", async () => {
    const id = await insert(hotelDoc());
    await put(id, PRICE);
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
  it("a flight voucher is refused (400), nothing stored, nothing rendered", async () => {
    const id = await insert(hotelDoc({ docType: "flight", extractedJson: { type: "flight" } }));
    const r = await put(id, PRICE);
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/hotel/i);
    expect((await stored(id)).displayPrice).toBeUndefined();
    expect((await del(id)).status).toBe(400);
    expect(v1Mock).not.toHaveBeenCalled();
  });

  it("READ-only: 403 on PUT and DELETE", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    expect((await put(id, { ...PRICE, amount: 99 }, "READ")).status).toBe(403);
    expect((await del(id, "READ")).status).toBe(403);
    expect((await stored(id)).displayPrice.amount).toBe(12500);
  });

  it("another workspace's record: 404", async () => {
    const id = await insert(hotelDoc());
    expect((await asB(request(app).put(`/api/vouchers/${id}/display-price`)).send(PRICE)).status).toBe(404);
    expect((await asB(request(app).delete(`/api/vouchers/${id}/display-price`))).status).toBe(404);
    expect((await stored(id)).displayPrice).toBeUndefined();
  });

  it.each([
    [{ ...PRICE, amount: 0 }, "amount"],
    [{ ...PRICE, amount: -5 }, "amount"],
    [{ ...PRICE, amount: 12.345 }, "amount"],
    [{ ...PRICE, amount: "12.345" }, "amount"],
    [{ ...PRICE, amount: 10_000_000 }, "amount"],
    [{ ...PRICE, amount: "abc" }, "amount"],
    [{ ...PRICE, amount: "" }, "amount"],
    [{ currency: "INR", inclusiveOfTaxes: true }, "amount"],
    [{ ...PRICE, currency: "JPY" }, "currency"],
    [{ ...PRICE, currency: "inr" }, "currency"],
    [{ ...PRICE, currency: undefined }, "currency"],
    [{ ...PRICE, inclusiveOfTaxes: "yes" }, "inclusiveOfTaxes"],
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
    expect((await put(id, { ...PRICE, amount: 9_999_999.99 })).status).toBe(200);
  });
});

describe("price and PDF never disagree", () => {
  it("a record that can't render: 422 with the validation, old price kept", async () => {
    const ej = hotelDoc().extractedJson;
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE }, extractedJson: { ...ej, booking_info: { booking_id: "BK-77" } } }));
    const r = await put(id, { ...PRICE, amount: 500 });
    expect(r.status).toBe(422);
    expect(r.body.message).toBe("Price not saved: Cannot render: missing required fields (booking_info.custom_logo)");
    expect(r.body.validation.blockingMissing).toContain("booking_info.custom_logo");
    expect((await stored(id)).displayPrice.amount).toBe(12500);
  });

  it("a failed render: 500 with the real reason, old price and old PDF kept", async () => {
    const id = await insert(hotelDoc({ displayPrice: { ...PRICE } }));
    state.failV1 = true;
    const r = await put(id, { ...PRICE, amount: 500 });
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
  it("the shared template gets the price: a Total Amount row in the summary card", async () => {
    state.lambda = true;
    const id = await insert(hotelDoc());
    await put(id, PRICE).expect(200);
    expect(v1Mock).not.toHaveBeenCalled();
    expect((await stored(id)).renderedTemplateVersion).toBe("v2-sbt");
    const html = state.lambdaHtml[0];
    expect(html).toContain("Total Amount");
    expect(html).toContain("₹12,500 (inclusive of all taxes)");

    await del(id).expect(200);
    expect(state.lambdaHtml[1]).not.toContain("Total Amount");
  });
});
