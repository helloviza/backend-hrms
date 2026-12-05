// apps/backend/src/scripts/gen-invite-email-assets.ts
//
// Builds the images of the branded email layout (services/emailLayout.ts —
// the invite email first) into apps/frontend/public/email-assets/, which
// Amplify serves as https://plumbox.plumtrips.com/email-assets/<file>, the
// same place and base URL as the approval emails' images. Run it again only
// when an asset should change; the files are committed.
//
//   EMAIL_SOURCE_DIR=D:/plumtrips-email-assets \
//   TABLER_ICONS_DIR=<unpacked @tabler/icons>/icons/outline \
//   npx tsx src/scripts/gen-invite-email-assets.ts
//
// Sources (not in the repo):
//   - logos.png   the helloviza.ai × Plumtrips logo, transparent, used exactly
//                 as supplied, nothing cropped (white header, ice-blue footer)
//   - photos.png  the approved design (PlumTrips Travel Workspace Invitation);
//                 the plane, suitcase and skyline photos are cut from it
//   - Tabler outline icons (MIT, @tabler/icons 3.55.0), drawn in the brand
//                 navy (feature/strip icons) or coral (tag, link)
// Every image is written at 2x its display size and kept under ~120 KB.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const outDir = path.join(repo, "apps/frontend/public/email-assets");
const SRC = process.env.EMAIL_SOURCE_DIR || "D:/plumtrips-email-assets";
const TABLER = process.env.TABLER_ICONS_DIR || "";
if (!TABLER || !fs.existsSync(path.join(TABLER, "plane.svg"))) throw new Error("Set TABLER_ICONS_DIR to @tabler/icons' icons/outline folder");

const NAVY = "#00477f";
const CORAL = "#d06549";
const ICON_TILE = "#e8f0f8";

fs.mkdirSync(outDir, { recursive: true });
const out = (f: string) => path.join(outDir, f);
const jpeg = (s: ReturnType<typeof sharp>) => s.flatten({ background: "#ffffff" }).jpeg({ quality: 78, mozjpeg: true, chromaSubsampling: "4:2:0" });
const png = (s: ReturnType<typeof sharp>) => s.png({ compressionLevel: 9, palette: true, quality: 90, effort: 10 });

/** A Tabler outline icon's inner markup, stroke recoloured. */
function tabler(name: string, color: string, strokeWidth = 2): string {
  const svg = fs.readFileSync(path.join(TABLER, `${name}.svg`), "utf8");
  const inner = svg.slice(svg.indexOf(">", svg.indexOf("<svg")) + 1, svg.lastIndexOf("</svg>"));
  return `<g fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`;
}

/** An icon at `px` (2x) inside a `box` (2x) square, optional rounded tile behind it. */
async function icon(file: string, name: string, color: string, box: number, px: number, tile?: string) {
  const scale = px / 24;
  const off = (box - px) / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}" viewBox="0 0 ${box} ${box}">
    ${tile ? `<rect width="${box}" height="${box}" rx="${box * 0.22}" fill="${tile}"/>` : ""}
    <g transform="translate(${off} ${off}) scale(${scale})">${tabler(name, color)}</g></svg>`;
  await png(sharp(Buffer.from(svg))).toFile(out(file));
}

/** Feature tiles: file key → Tabler icon. The invite picks four per role. */
export const FEATURE_ICONS: Record<string, string> = {
  requests: "plane",
  approvals: "circle-check",
  bookings: "ticket",
  history: "history",
  inbox: "inbox",
  route: "route",
  invite: "user-plus",
  rules: "list-check",
  profiles: "id-badge-2",
  overview: "chart-bar",
};

async function main() {
  const photos = path.join(SRC, "photos.png");
  const logos = path.join(SRC, "logos.png");

  // Header plane, cut from the approved design: its left side (navy + the
  // coral arc in the design) and its top and bottom edges fade into the
  // white header, so only the plane and sky remain.
  const PW = 528, PH = 164;
  const plane = await sharp(photos).extract({ left: 602, top: 16, width: 552, height: 172 }).resize(PW, PH, { fit: "fill" }).png().toBuffer();
  const fade = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${PW}" height="${PH}"><defs>
    <linearGradient id="l" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="1"/><stop offset="0.36" stop-color="#fff" stop-opacity="1"/><stop offset="0.62" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <linearGradient id="v" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="0.9"/><stop offset="0.22" stop-color="#fff" stop-opacity="0"/><stop offset="0.8" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity="0.9"/></linearGradient>
    <linearGradient id="r" x1="0" y1="0" x2="1" y2="0"><stop offset="0.88" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff" stop-opacity="0.85"/></linearGradient></defs>
    <rect width="${PW}" height="${PH}" fill="url(#l)"/><rect width="${PW}" height="${PH}" fill="url(#v)"/><rect width="${PW}" height="${PH}" fill="url(#r)"/></svg>`);
  await jpeg(sharp(plane).composite([{ input: fade }])).toFile(out("inv-plane.jpg")); // 264×82
  await jpeg(sharp(photos).extract({ left: 700, top: 192, width: 460, height: 470 })).toFile(out("inv-hero.jpg")); // 230×235

  // Footer skyline: the design's light-on-navy line art redrawn as navy lines
  // on a transparent background (alpha = how much lighter than the navy a
  // pixel is), for the light footer.
  {
    const { data, info } = await sharp(photos).extract({ left: 826, top: 1156, width: 324, height: 120 }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const lum = (i: number) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    let lo = 255, hi = 0;
    for (let i = 0; i < data.length; i += 3) { const l = lum(i); lo = Math.min(lo, l); hi = Math.max(hi, l); }
    const outBuf = Buffer.alloc(info.width * info.height * 4);
    for (let p = 0, i = 0; i < data.length; i += 3, p += 4) {
      const floor = lo + 0.45 * (hi - lo);
      const a = Math.max(0, Math.min(1, (lum(i) - floor) / (hi - floor)));
      outBuf[p] = 0x00; outBuf[p + 1] = 0x47; outBuf[p + 2] = 0x7f; outBuf[p + 3] = Math.round(Math.pow(a, 0.8) * 255);
    }
    await png(sharp(outBuf, { raw: { width: info.width, height: info.height, channels: 4 } })).toFile(out("inv-skyline.png")); // 162×60
  }

  // The logo exactly as supplied — world map and both wordmarks; only the
  // fully transparent margin around the map is trimmed (915×445 of 1050×600).
  const logo = await sharp(logos).trim({ threshold: 1 }).png().toBuffer();
  await png(sharp(logo).resize(600, 292, { fit: "fill" })).toFile(out("inv-logo.png")); // 300×146 header
  await png(sharp(logo).resize(440, 214, { fit: "fill" })).toFile(out("inv-logo-footer.png")); // 220×107 footer

  // The coral swoosh under the heading's second line (decorative; alt="").
  const swoosh = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="24" viewBox="0 0 400 24">
    <path d="M6 17 C 120 6, 260 4, 394 9" fill="none" stroke="${CORAL}" stroke-width="6" stroke-linecap="round"/></svg>`;
  await png(sharp(Buffer.from(swoosh))).toFile(out("inv-underline.png")); // 200×12

  // Icons (2x): features on a pale tile, strip icons bare, tag + link in coral.
  for (const [key, name] of Object.entries(FEATURE_ICONS)) await icon(`inv-f-${key}.png`, name, NAVY, 88, 52, ICON_TILE); // 44×44
  await icon("inv-s-workspace.png", "building", NAVY, 64, 56); // 32×32
  await icon("inv-s-role.png", "user", NAVY, 64, 56);
  await icon("inv-s-date.png", "calendar", NAVY, 64, 56);
  await icon("inv-tag-mail.png", "mail", CORAL, 40, 36); // 20×20
  await icon("inv-link.png", "link", CORAL, 40, 36); // 20×20

  for (const f of fs.readdirSync(outDir).filter((f) => f.startsWith("inv-")).sort()) {
    const m = await sharp(out(f)).metadata();
    console.log(f.padEnd(24), `${m.width}×${m.height}`.padEnd(10), `${(fs.statSync(out(f)).size / 1024).toFixed(1)} KB`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
