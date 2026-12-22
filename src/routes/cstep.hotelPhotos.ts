// apps/backend/src/routes/cstep.hotelPhotos.ts
//
// CSTEP hotel-option photos, by opaque token (services/cstepHotelPhotos.ts).
// PUBLIC on purpose: an <img> can't send the Bearer token. Mounted before the
// authed /api/cstep chain so it answers first. A token is unguessable, names
// no supplier and opens only a public building's photos (no fare, traveller,
// case or workspace data), the same footing as /api/places/hotels/photo.
//
//   GET /api/cstep/hotel-photos/:token      → { ok, count }   (the gallery's size)
//   GET /api/cstep/hotel-photos/:token/:n   → image bytes      (n = 0 is the thumbnail)
import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { fetchHotelPhoto, hotelCodeOfToken, servablePhotoCount } from "../services/cstepHotelPhotos.js";

const router = Router();

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.CSTEP_HOTEL_PHOTO_RATE_LIMIT) || 300,
  keyGenerator: (req) => ipKeyGenerator(req.ip || "unknown"),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many photo requests — slow down." },
});

router.get("/:token", limiter, async (req: any, res: any) => {
  const code = hotelCodeOfToken(req.params.token);
  if (!code) return res.status(404).json({ error: "Not found" });
  try {
    const count = await servablePhotoCount(code);
    // Short when nothing can be served yet: the supplier may let us back in.
    res.setHeader("Cache-Control", count ? "private, max-age=600" : "no-store");
    res.json({ ok: true, count });
  } catch {
    res.json({ ok: true, count: 0 });
  }
});

router.get("/:token/:n", limiter, async (req: any, res: any) => {
  const code = hotelCodeOfToken(req.params.token);
  const n = /^\d{1,2}$/.test(String(req.params.n)) ? Number(req.params.n) : -1;
  if (!code || n < 0) return res.status(404).end();
  const photo = await fetchHotelPhoto(code, n).catch(() => null);
  if (!photo) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).end();
  }
  // Our headers only — nothing of the upstream response is passed on.
  res.setHeader("Content-Type", photo.contentType);
  res.setHeader("Content-Length", String(photo.body.length));
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  res.end(photo.body);
});

export default router;
