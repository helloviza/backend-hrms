// apps/backend/src/services/cstepHotelPhotos.test.ts
//
// CSTEP hotel-option photos (2026-12-22): the opaque token, the URL filter,
// the catalogue-then-live lookup, and the public proxy route — which must
// never hand the client a supplier URL, code or header.
import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";

process.env.JWT_SECRET ||= "qc";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.MONGO_URI ||= "mongodb://127.0.0.1:1/cstep_qc_unused";

const catalogue = new Map<string, string[]>();
const live = new Map<string, any>();
const liveCalls: string[][] = [];

vi.mock("../models/TBOHotelDetail.js", () => ({
  TBOHotelDetail: {
    findOne: (q: any) => ({
      select: () => ({ lean: async () => (catalogue.has(q.hotelCode) ? { images: catalogue.get(q.hotelCode) } : null) }),
    }),
  },
}));
vi.mock("./tbo.hotel.details.service.js", () => ({
  fetchHotelContent: async (codes: string[]) => {
    liveCalls.push(codes);
    return new Map(codes.filter((c) => live.has(c)).map((c) => [c, live.get(c)]));
  },
}));

const P = await import("./cstepHotelPhotos.js");
const { default: router } = await import("../routes/cstep.hotelPhotos.js");

const app = express();
app.use("/api/cstep/hotel-photos", router);

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const realFetch = globalThis.fetch;
let fetched: string[] = [];

function upstream(byUrl: Record<string, { type?: string; body?: Buffer; status?: number; headers?: Record<string, string> }>) {
  fetched = [];
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    fetched.push(u);
    const r = byUrl[u];
    if (!r) return new Response("nope", { status: 404 });
    return new Response(r.body ?? JPEG, { status: r.status ?? 200, headers: { "content-type": r.type ?? "image/jpeg", ...(r.headers || {}) } });
  }) as any;
}

beforeEach(() => {
  catalogue.clear();
  live.clear();
  liveCalls.length = 0;
  P._resetCstepHotelPhotoCache();
  globalThis.fetch = realFetch;
});

describe("photo token", () => {
  it("round-trips, is stable per hotel and differs between hotels", () => {
    const a = P.photoTokenFor("1234567")!;
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(P.photoTokenFor("1234567")).toBe(a);
    expect(P.photoTokenFor("7654321")).not.toBe(a);
    expect(P.hotelCodeOfToken(a)).toBe("1234567");
  });

  it("carries no readable supplier code", () => {
    const t = P.photoTokenFor("1234567")!;
    expect(t).not.toContain("1234567");
    expect(Buffer.from(t, "base64url").toString("latin1")).not.toContain("1234567");
  });

  it("rejects tampered, foreign and junk tokens", () => {
    const t = P.photoTokenFor("1234567")!;
    const flipped = t.slice(0, -2) + (t.at(-2) === "A" ? "B" : "A") + t.at(-1);
    expect(P.hotelCodeOfToken(flipped)).toBeNull();
    expect(P.hotelCodeOfToken("../../etc/passwd")).toBeNull();
    expect(P.hotelCodeOfToken("")).toBeNull();
    expect(P.hotelCodeOfToken("x".repeat(300))).toBeNull();
  });

  it("no code, no token (a hotel the Desk typed in)", () => {
    expect(P.photoTokenFor(undefined)).toBeUndefined();
    expect(P.photoTokenFor("  ")).toBeUndefined();
  });
});

describe("usablePhotoUrls", () => {
  it("keeps absolute http(s) URLs, de-duplicated, {Url} objects too, capped at 12", () => {
    const list = ["https://img.example.test/a.jpg", { Url: "https://img.example.test/b.jpg" }, "https://img.example.test/a.jpg", "javascript:alert(1)", "data:image/png;base64,AA", "/relative.jpg", "https://u:p@img.example.test/c.jpg", 42];
    expect(P.usablePhotoUrls(list)).toEqual(["https://img.example.test/a.jpg", "https://img.example.test/b.jpg"]);
    const many = Array.from({ length: 30 }, (_, i) => `https://img.example.test/${i}.jpg`);
    expect(P.usablePhotoUrls(many)).toHaveLength(P.CSTEP_HOTEL_PHOTOS_MAX);
  });
});

describe("hotelPhotoUrls", () => {
  it("reads the stored catalogue first — no supplier call", async () => {
    catalogue.set("H1", ["https://img.example.test/1.jpg"]);
    expect(await P.hotelPhotoUrls("H1")).toEqual(["https://img.example.test/1.jpg"]);
    expect(liveCalls).toEqual([]);
  });

  it("falls back to one live details read, then caches it", async () => {
    live.set("H2", { Images: ["https://img.example.test/2.jpg"] });
    expect(await P.hotelPhotoUrls("H2")).toEqual(["https://img.example.test/2.jpg"]);
    expect(await P.hotelPhotoUrls("H2")).toEqual(["https://img.example.test/2.jpg"]);
    expect(liveCalls).toEqual([["H2"]]);
  });

  it("concurrent asks share one lookup", async () => {
    live.set("H3", { Images: ["https://img.example.test/3.jpg"] });
    await Promise.all([P.hotelPhotoUrls("H3"), P.hotelPhotoUrls("H3"), P.hotelPhotoUrls("H3")]);
    expect(liveCalls).toEqual([["H3"]]);
  });

  it("nothing anywhere → empty", async () => {
    expect(await P.hotelPhotoUrls("H404")).toEqual([]);
  });
});

describe("GET /api/cstep/hotel-photos", () => {
  it("count: the gallery size, nothing else", async () => {
    catalogue.set("H1", ["https://img.example.test/1.jpg", "https://img.example.test/2.jpg"]);
    const r = await request(app).get(`/api/cstep/hotel-photos/${P.photoTokenFor("H1")}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, count: 2 });
    expect(r.text).not.toMatch(/img\.example|H1/);
  });

  it("photo n: our bytes and our headers only — no upstream URL or header", async () => {
    catalogue.set("H1", ["https://img.example.test/1.jpg", "https://img.example.test/2.jpg"]);
    upstream({ "https://img.example.test/2.jpg": { headers: { "x-supplier": "acme", server: "supplier-cdn", "set-cookie": "s=1" } } });
    const r = await request(app).get(`/api/cstep/hotel-photos/${P.photoTokenFor("H1")}/1`);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("image/jpeg");
    expect(Buffer.compare(r.body, JPEG)).toBe(0);
    expect(r.headers["x-supplier"]).toBeUndefined();
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.headers.server).toBeUndefined();
    expect(r.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(fetched).toEqual(["https://img.example.test/2.jpg"]);
  });

  it("refuses what isn't a raster image (SVG, HTML) — 404, not passed on", async () => {
    catalogue.set("H1", ["https://img.example.test/x.svg", "https://img.example.test/y"]);
    upstream({
      "https://img.example.test/x.svg": { type: "image/svg+xml", body: Buffer.from("<svg onload=alert(1)>") },
      "https://img.example.test/y": { type: "text/html", body: Buffer.from("<html>") },
    });
    const t = P.photoTokenFor("H1");
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/0`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/1`)).status).toBe(404);
  });

  it("forged token, out-of-range or non-numeric n → 404 without any fetch", async () => {
    catalogue.set("H1", ["https://img.example.test/1.jpg"]);
    upstream({});
    const t = P.photoTokenFor("H1");
    expect((await request(app).get(`/api/cstep/hotel-photos/forged/0`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/12`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/-1`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/abc`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/5`)).status).toBe(404);
    expect(fetched).toEqual([]);
  });

  it("an upstream failure is a 404 the page shows as a placeholder", async () => {
    catalogue.set("H1", ["https://img.example.test/1.jpg"]);
    upstream({ "https://img.example.test/1.jpg": { status: 500 } });
    const r = await request(app).get(`/api/cstep/hotel-photos/${P.photoTokenFor("H1")}/0`);
    expect(r.status).toBe(404);
    expect(r.headers["cache-control"]).toBe("no-store");
  });
});

describe("a supplier CDN that refuses our server", () => {
  const A = "https://cdn.supplier.test/a.jpg";
  const B = "https://cdn.supplier.test/b.jpg";
  const C = "https://other.cdn.test/c.jpg";

  it("403: 404 to the page, the host is skipped (no second ask), the count drops, and the log says why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    catalogue.set("H1", [A, B, C]);
    upstream({ [A]: { status: 403, type: "text/html", body: Buffer.from("<html>Access Denied</html>") }, [B]: {}, [C]: {} });
    const t = P.photoTokenFor("H1");
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}`)).body.count).toBe(3);

    const r0 = await request(app).get(`/api/cstep/hotel-photos/${t}/0`);
    expect(r0.status).toBe(404);
    expect(r0.text).not.toMatch(/supplier|Access Denied/);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/1`)).status).toBe(404); // same host: not asked
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/2`)).status).toBe(200); // another host still works
    expect(fetched).toEqual([A, C]);

    const c = await request(app).get(`/api/cstep/hotel-photos/${t}`);
    expect(c.body).toEqual({ ok: true, count: 1 });
    const logged = warn.mock.calls.map((a) => String(a[0])).join("\n");
    expect(logged).toMatch(/\[cstep-photo\] upstream photo failed host=cdn\.supplier\.test status=403 type=text\/html/);
    warn.mockRestore();
  });

  it("every photo refused → count 0, not cached, so the gallery says 'No photos'", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    catalogue.set("H1", [A, B]);
    upstream({ [A]: { status: 403 }, [B]: { status: 403 } });
    const t = P.photoTokenFor("H1");
    await request(app).get(`/api/cstep/hotel-photos/${t}/0`);
    const c = await request(app).get(`/api/cstep/hotel-photos/${t}`);
    expect(c.body.count).toBe(0);
    expect(c.headers["cache-control"]).toBe("no-store");
    warn.mockRestore();
  });

  it("a 200 HTML page instead of the image is a CDN challenge → refused like a 403", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    catalogue.set("H1", [A, B]);
    upstream({ [A]: { type: "text/html", body: Buffer.from("<html>challenge</html>") }, [B]: {} });
    const t = P.photoTokenFor("H1");
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/0`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/1`)).status).toBe(404);
    expect(fetched).toEqual([A]);
    warn.mockRestore();
  });

  it("a 500 or a network error is logged but doesn't skip the host; logs are throttled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    catalogue.set("H1", [A, B]);
    upstream({ [A]: { status: 500 }, [B]: {} });
    const t = P.photoTokenFor("H1");
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/0`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/0`)).status).toBe(404);
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/1`)).status).toBe(200);
    expect(warn.mock.calls.filter((a) => /status=500/.test(String(a[0])))).toHaveLength(1);

    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }) as any;
    P._resetCstepHotelPhotoCache();
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/0`)).status).toBe(404);
    expect(warn.mock.calls.map((a) => String(a[0])).join("\n")).toMatch(/error=ECONNRESET/);
    warn.mockRestore();
  });

  it("after the refusal window the host is asked again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.CSTEP_HOTEL_PHOTO_REFUSAL_MS = "1";
    catalogue.set("H1", [A]);
    upstream({ [A]: { status: 403 } });
    const t = P.photoTokenFor("H1");
    await request(app).get(`/api/cstep/hotel-photos/${t}/0`);
    await new Promise((r) => setTimeout(r, 5));
    upstream({ [A]: {} });
    expect((await request(app).get(`/api/cstep/hotel-photos/${t}/0`)).status).toBe(200);
    delete process.env.CSTEP_HOTEL_PHOTO_REFUSAL_MS;
    warn.mockRestore();
  });
});
