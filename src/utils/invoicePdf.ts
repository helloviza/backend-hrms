// apps/backend/src/utils/invoicePdf.ts
import PDFDocument from "pdfkit";
import https from "https";
import http from "http";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import type { IInvoice } from "../models/Invoice.js";
import { getCompanySettings, type ICompanySettings } from "../models/CompanySettings.js";
import { numberToWords } from "./numberToWords.js";
import { invoiceHeaderDisplay } from "./invoiceHeaderDisplay.js";
import { buildAllInclusiveRows, allInclusiveTaxNote } from "./invoiceLayout.js";
import logger from "./logger.js";
import { sacCell } from "./sacFormat.js";

/* ── Font paths — resolved relative to this file ───── */
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const FONT_PATH      = path.join(__dirname, "..", "fonts", "NotoSans-Regular.ttf");
const FONT_BOLD_PATH = path.join(__dirname, "..", "fonts", "NotoSans-Bold.ttf");

// Fonts are bundled in src/fonts/ — just verify they exist at startup
async function ensureFonts() {
  if (!fs.existsSync(FONT_PATH)) {
    console.warn("[PDF] NotoSans-Regular.ttf not found at:", FONT_PATH);
    console.warn("[PDF] ₹ symbol will render as fallback — place font in src/fonts/");
  }
  if (!fs.existsSync(FONT_BOLD_PATH)) {
    console.warn("[PDF] NotoSans-Bold.ttf not found at:", FONT_BOLD_PATH);
  }
}

/* ── Page geometry ──────────────────────────────────── */
const PG_W = 595.28;
const PG_H = 841.89;
const M = 34.02; // 12mm in points (was 15mm / 42.52)
const CW = PG_W - 2 * M; // content width ~527
const L = M;
const R = PG_W - M;

/* ── Colours — Architect Ledger ─────────────────────── */
const C_PRIMARY   = "#131b2e";   // headings, bold labels
const C_BODY      = "#191c1e";   // body text
const C_MID       = "#505f76";   // secondary / metadata
const C_SURF_LOW  = "#f4f5f6";   // table header, bank card
const C_SURF_MID  = "#e8eaec";   // dividers, box borders
const C_EMERALD   = "#4edea3";   // grand total
const C_TINY      = "#d8dadc";   // powered-by footer

/* ── Helpers ────────────────────────────────────────── */
function fmtInr(n: number): string {
  return "₹" + n.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function fmtDate(d: Date | string | undefined): string {
  if (!d) return "";
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return "";
  const dd = String(dt.getDate()).padStart(2, "0");
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${dt.getFullYear()}`;
}

async function fetchBuffer(url: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const client = url.startsWith("https") ? https : http;
    const req = client.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        fetchBuffer(res.headers.location).then(resolve);
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", () => resolve(null));
    });
    req.on("error", () => resolve(null));
    req.setTimeout(5000, () => { req.destroy(); resolve(null); });
  });
}

/* ── State codes for Place of Supply ───────────────── */
const STATE_CODES: Record<string, string> = {
  "andhra pradesh": "37",
  "assam": "18",
  "bihar": "10",
  "chandigarh": "04",
  "delhi": "07",
  "goa": "30",
  "gujarat": "24",
  "haryana": "06",
  "himachal pradesh": "02",
  "jharkhand": "20",
  "karnataka": "29",
  "kerala": "32",
  "madhya pradesh": "23",
  "maharashtra": "27",
  "odisha": "21",
  "punjab": "03",
  "rajasthan": "08",
  "tamil nadu": "33",
  "telangana": "36",
  "uttar pradesh": "09",
  "uttarakhand": "05",
  "west bengal": "19",
};

/* ── Prefetched render assets ───────────────────────── */
// Company settings + logo are identical across every invoice in a batch.
// Fetching them once and injecting avoids N network round-trips when rendering
// many PDFs (e.g. the bulk-zip endpoint). Omit for single renders — behaviour
// is unchanged when `prefetch` is not provided.
export interface InvoicePdfPrefetch {
  settings: ICompanySettings;
  logoBuffer: Buffer | null;
}

export async function prefetchInvoiceAssets(): Promise<InvoicePdfPrefetch> {
  const settings = await getCompanySettings();
  const logoBuffer = settings.logoUrl ? await fetchBuffer(settings.logoUrl) : null;
  return { settings, logoBuffer };
}

/* ── Render options ─────────────────────────────────── */
/**
 * OPT-IN presentation switches. Every field defaults to false, and false is
 * this renderer's behaviour as it has always been — an omitted third
 * argument produces a byte-identical document (modulo the PDF's own
 * CreationDate).
 *
 * ── WHY THESE EXIST AT ALL ───────────────────────────────────────────
 * A D2C consumer receipt documents money Razorpay has ALREADY captured.
 * Two things this renderer prints unconditionally are wrong on such a
 * document, and neither can be suppressed from the call site by shaping
 * the input:
 *
 *   - the bank-details card is drawn whether or not the settings behind it
 *     are populated (blanking them yields a card full of em-dashes, which
 *     is worse than the card itself), and
 *   - the BALANCE DUE / DUE DATE boxes follow the invoice's status (see
 *     utils/invoiceHeaderDisplay.ts), and a receipt's status is not the
 *     whole story — a D2C receipt is settled by its Razorpay capture.
 *
 * Hence flags rather than input shaping.
 *
 * ── WHO PASSES THEM ──────────────────────────────────────────────────
 * routes/consumer.invoices.ts sets BOTH, as literals: a Razorpay receipt
 * is settled by construction and must not print "pay us here" account
 * numbers.
 *
 * The three B2B routes in routes/invoices.ts (the workspace /pdf, the
 * admin /pdf, and the bulk zip) pass `paid: invoice.status === "PAID"`
 * and NEVER hideBankDetails — a B2B invoice keeps its bank block whether
 * or not it is settled. PAID is the only settled status; PAYMENT_DECLARED
 * is the customer's own unconfirmed claim (see models/Invoice.ts).
 */
export interface InvoicePdfOptions {
  /**
   * Suppress the "Bank Details" card. A receipt for money already taken
   * must not print "pay us here" account numbers.
   */
  hideBankDetails?: boolean;
  /**
   * Present the document as SETTLED: render the header as for a PAID
   * invoice — BALANCE DUE "Paid", DUE DATE "NA" — whatever the stored
   * status (utils/invoiceHeaderDisplay.ts holds the rule). Without it the
   * header follows invoice.status, so CANCELLED still reads "Cancelled".
   *
   * The Total is unchanged either way — it is still invoice.grandTotal.
   * This flag relabels; it never re-computes.
   *
   * NOTE this renderer has no notion of PARTIAL payment and this flag does
   * not add one. It is a caller's assertion that the whole invoice is
   * settled, and the only caller that sets it does so for invoices raised
   * against an already-captured Razorpay payment.
   */
  paid?: boolean;
  /**
   * Staff-only internal copy (GET /api/admin/invoices/:id/internal-copy):
   * renders the SEPARATE layout whatever invoice.invoiceLayout says, stamped
   * INTERNAL_COPY_LABEL on every page. Never stored, emailed or shown to the
   * customer — only that route sets it.
   */
  internalCopy?: boolean;
}

export const INTERNAL_COPY_LABEL = "INTERNAL COPY – NOT A TAX INVOICE – NOT FOR CUSTOMER";

/* ── Main export ────────────────────────────────────── */
export async function generateInvoicePdf(
  invoice: IInvoice,
  prefetch?: InvoicePdfPrefetch,
  options: InvoicePdfOptions = {},
): Promise<Buffer> {
  // Read once into locals so every guarded branch below reads the same
  // value, and so the default-path cost is a boolean test.
  const hideBankDetails = options.hideBankDetails === true;
  const renderAsPaid = options.paid === true;
  await ensureFonts();

  const useNoto = fs.existsSync(FONT_PATH) && fs.existsSync(FONT_BOLD_PATH);
  const FONT_NORMAL = useNoto ? "NotoSans" : "Helvetica";
  const FONT_BOLD   = useNoto ? "NotoSans-Bold" : "Helvetica-Bold";

  console.log('[PDF] FONT_PATH exists:', fs.existsSync(FONT_PATH));
  console.log('[PDF] FONT_BOLD_PATH exists:', fs.existsSync(FONT_BOLD_PATH));
  console.log('[PDF] useNoto:', useNoto);
  console.log('[PDF] FONT_PATH:', FONT_PATH);

  // Font-aware currency formatter — use Rs. prefix when NotoSans is unavailable
  // (Helvetica cannot render the ₹ glyph; it renders as ¹ or a box)
  function fmtCur(n: number): string {
    const prefix = useNoto ? "₹" : "Rs.";
    return prefix + n.toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  const dbSettings = prefetch?.settings ?? await getCompanySettings();
  const logoBuffer = prefetch
    ? prefetch.logoBuffer
    : (dbSettings.logoUrl ? await fetchBuffer(dbSettings.logoUrl) : null);

  console.log('[PDF] clientDetails:', JSON.stringify((invoice as any).clientDetails));
  const issuerSnap = (invoice as any).issuerDetails ?? {};
  const issuer = {
    companyName:  issuerSnap.companyName  || dbSettings.companyName  || "",
    address:      issuerSnap.address      || dbSettings.address      || "",
    addressLine1: issuerSnap.addressLine1 || (dbSettings as any).addressLine1 || "",
    addressLine2: issuerSnap.addressLine2 || (dbSettings as any).addressLine2 || "",
    city:         issuerSnap.city         || (dbSettings as any).city         || "",
    country:      issuerSnap.country      || (dbSettings as any).country      || "India",
    pincode:      issuerSnap.pincode      || (dbSettings as any).pincode       || "",
    state:        issuerSnap.state        || dbSettings.supplierState || dbSettings.state || "",
    gstin:        issuerSnap.gstin        || dbSettings.gstin         || "",
    email:        issuerSnap.email        || dbSettings.email         || "",
    website:      issuerSnap.website      || dbSettings.website       || "",
  };
  const client = (invoice as any).clientDetails ?? {};
  let isIgst: boolean;
  let gstLabel2 = "SGST"; // second GST column label for split tax
  if (invoice.supplyType === "IGST" || invoice.supplyType === "EXPORT") {
    isIgst = true;
  } else if (invoice.supplyType === "CGST_SGST") {
    isIgst = false;
    gstLabel2 = "SGST";
  } else if (invoice.supplyType === "CGST_UTGST") {
    isIgst = false;
    gstLabel2 = "UTGST";
  } else {
    logger.warn(`[PDF] Unexpected supplyType: "${invoice.supplyType ?? "(undefined)"}" — defaulting to IGST`);
    isIgst = true;
  }
  const lineItems = invoice.lineItems ?? [];
  // ALL_INCLUSIVE (utils/invoiceLayout.ts): one all-in row per booking, no tax
  // columns or tax totals; the GST charged (each tax, rate, amount) is stated
  // once under the table, worded the same for registered and B2C clients.
  // Rendered from the same stored lines, so the Total is unchanged.
  // The internal copy always shows the itemised (Separate) breakdown.
  const internalCopy = options.internalCopy === true;
  const allInclusive = !internalCopy && (invoice as any).invoiceLayout === "ALL_INCLUSIVE";
  const allInclusiveRows = allInclusive ? buildAllInclusiveRows(lineItems as any[]) : [];
  const itemisedLines = allInclusive ? [] : lineItems;

  // index of last SERVICE_FEE row (for disclaimer)
  let lastSvcIdx = -1;
  for (let i = lineItems.length - 1; i >= 0; i--) {
    if ((lineItems[i] as any).rowType === "SERVICE_FEE") { lastSvcIdx = i; break; }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: M, bottom: M, left: M, right: M },
      info: { Title: internalCopy ? `${INTERNAL_COPY_LABEL} ${invoice.invoiceNo}` : `Tax Invoice ${invoice.invoiceNo}` },
      // Only the internal copy revisits pages (to stamp each one at the end).
      ...(internalCopy ? { bufferPages: true } : {}),
    });

    if (useNoto) {
      doc.registerFont("NotoSans", FONT_PATH);
      doc.registerFont("NotoSans-Bold", FONT_BOLD_PATH);
    }
    doc.font(FONT_NORMAL);

    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // ── Table column widths & x positions ──
    // RATE widened (and DESC shrunk by the same amount) so crore-sized 8-digit
    // INR values don't overflow; DESC+QTY+RATE sum is unchanged, so the
    // GST/AMOUNT columns keep their exact x-positions.
    // HSN/SAC (2026-12-20) sits after DESCRIPTION and takes its 9% from DESC
    // (an 8-digit code at 9pt needs ~41pt; 9% of CW is ~47pt). Every other
    // column keeps its width and x-position.
    // IGST (6 cols): DESC 39 | SAC 9 | QTY 6 | RATE 15 | IGST 13 | AMT 18
    // Split (7 cols): DESC 30 | SAC 9 | QTY 5 | RATE 14 | CGST 12 | SGST 12 | AMT 18
    // All-inclusive (2 cols): DESC 80 | AMT 20
    const COL_W = allInclusive
      ? [CW * 0.80, CW * 0.20]
      : isIgst
      ? [CW * 0.39, CW * 0.09, CW * 0.06, CW * 0.15, CW * 0.13, CW * 0.18]
      : [CW * 0.30, CW * 0.09, CW * 0.05, CW * 0.14, CW * 0.12, CW * 0.12, CW * 0.18];
    const COL_X: number[] = [L];
    for (let i = 0; i < COL_W.length - 1; i++) COL_X.push(COL_X[i] + COL_W[i]);
    const HDR_H = 20;
    const HDRS = allInclusive
      ? ["DESCRIPTION", "AMOUNT"]
      : isIgst
      ? ["DESCRIPTION", "HSN/SAC", "QTY", "RATE", "IGST (18%)", "AMOUNT"]
      : ["DESCRIPTION", "HSN/SAC", "QTY", "RATE", "CGST (9%)", `${gstLabel2} (9%)`, "AMOUNT"];
    const ALIGNS: Array<"center" | "left" | "right"> = allInclusive
      ? ["left", "right"]
      : isIgst
      ? ["left", "center", "center", "right", "right", "right"]
      : ["left", "center", "center", "right", "right", "right", "right"];

    function drawTableHeader(y: number) {
      doc.rect(L, y, CW, HDR_H).fill(C_SURF_LOW);
      doc.fillColor(C_MID).fontSize(8).font(FONT_BOLD);
      for (let i = 0; i < HDRS.length; i++) {
        doc.text(HDRS[i], COL_X[i] + 4, y + 6, {
          width: COL_W[i] - 8,
          align: ALIGNS[i],
          lineBreak: false,
        });
      }
    }

    let y = M;

    /* ═══════════════════════════════════════════════
       HEADER — logo+title left, two stat boxes right
    ═══════════════════════════════════════════════ */
    const LEFT_COL_W = CW * 0.52;

    // Logo
    let logoBottomY = y;
    if (logoBuffer) {
      try {
        doc.image(logoBuffer, L, y, { fit: [160, 60] });
        logoBottomY = y + 68;
      } catch {
        logoBottomY = y;
      }
    } else {
      // dark navy square placeholder
      doc.rect(L, y, 44, 44).fill(C_PRIMARY);
      logoBottomY = y + 50;
    }

    // "TAX INVOICE" + invoice number + invoice date below logo
    doc.fillColor(C_PRIMARY).fontSize(26).font(FONT_BOLD)
      .text(internalCopy ? "INTERNAL COPY" : "TAX INVOICE", L, logoBottomY + 6, { width: LEFT_COL_W, lineBreak: false });
    doc.fontSize(12).font(FONT_NORMAL).fillColor(C_MID)
      .text(`# ${invoice.invoiceNo}`, L, logoBottomY + 36, { width: LEFT_COL_W, lineBreak: false });
    const invoiceDateDisplay = fmtDate((invoice as any).invoiceDate || invoice.generatedAt);
    doc.fontSize(10).font(FONT_NORMAL).fillColor(C_MID)
      .text(`Date: ${invoiceDateDisplay}`, L, logoBottomY + 52, { width: LEFT_COL_W, lineBreak: false });

    const leftTitleBottomY = logoBottomY + 68;

    // Right — two stat boxes side by side
    const BOX_W = 120; // was 100 — wider to accommodate large amounts without clipping
    const BOX_H = 58;
    const BOX_GAP = 8;
    const BOX2_X = R - BOX_W;
    const BOX1_X = BOX2_X - BOX_W - BOX_GAP;
    const BOX_Y = M;

    // Box 1: BALANCE DUE / Box 2: DUE DATE. On a PAID or CANCELLED invoice
    // they read "Paid"/"Cancelled" and "NA" (utils/invoiceHeaderDisplay.ts,
    // shared with the staff page). Same geometry and colours either way.
    const header = invoiceHeaderDisplay({
      status: renderAsPaid ? "PAID" : invoice.status,
      grandTotal: invoice.grandTotal,
    });
    doc.rect(BOX1_X, BOX_Y, BOX_W, BOX_H).fill(C_PRIMARY);
    doc.fillColor("#aab4c4").fontSize(9).font(FONT_NORMAL)
      .text("BALANCE DUE", BOX1_X + 8, BOX_Y + 9, { width: BOX_W - 16, lineBreak: false });
    doc.fillColor("#ffffff").fontSize(14).font(FONT_BOLD)
      .text(header.balanceDueText ?? fmtCur(header.balanceDueAmount), BOX1_X + 8, BOX_Y + 24, { width: BOX_W - 16, lineBreak: false });

    doc.rect(BOX2_X, BOX_Y, BOX_W, BOX_H).fill(C_SURF_LOW);
    doc.fillColor(C_MID).fontSize(9).font(FONT_NORMAL)
      .text("DUE DATE", BOX2_X + 8, BOX_Y + 9, { width: BOX_W - 16, lineBreak: false });
    const dueDateStr = invoice.dueDate ? fmtDate(invoice.dueDate) : "On Receipt";
    doc.fillColor(C_PRIMARY).fontSize(11).font(FONT_BOLD)
      .text(header.dueDateText ?? dueDateStr, BOX2_X + 8, BOX_Y + 26, { width: BOX_W - 16, lineBreak: false });

    y = Math.max(leftTitleBottomY, BOX_Y + BOX_H) + 24;

    /* ═══════════════════════════════════════════════
       FROM + BILL TO — two columns
    ═══════════════════════════════════════════════ */
    const HALF = CW / 2;
    const fromBillY = y;

    // FROM (left) — ~44% of content width, scales with margins
    const leftColW = Math.floor(CW * 0.44);
    doc.fillColor(C_MID).fontSize(8).font(FONT_NORMAL)
      .text("FROM", L, y, { width: leftColW, lineBreak: false });
    y += 14;
    doc.fillColor(C_PRIMARY).fontSize(12).font(FONT_BOLD)
      .text(issuer.companyName || "—", L, y, { width: leftColW });
    y += doc.heightOfString(issuer.companyName || "—", { width: leftColW, fontSize: 12 }) + 4;
    doc.fontSize(9).font(FONT_NORMAL).fillColor(C_MID);
    const hasStructuredIssuer = !!(issuer.addressLine1 || issuer.city);
    if (hasStructuredIssuer) {
      if (issuer.addressLine1) {
        doc.text(issuer.addressLine1, L, y, { width: leftColW });
        y += doc.heightOfString(issuer.addressLine1, { width: leftColW }) + 3;
      }
      if (issuer.addressLine2) {
        doc.text(issuer.addressLine2, L, y, { width: leftColW });
        y += doc.heightOfString(issuer.addressLine2, { width: leftColW }) + 3;
      }
      const issuerCityLine = [issuer.city, issuer.state, issuer.pincode].filter(Boolean).join(", ");
      if (issuerCityLine) {
        doc.text(issuerCityLine, L, y, { width: leftColW });
        y += 13;
      }
      if (issuer.country) {
        doc.text(issuer.country, L, y, { width: leftColW });
        y += 13;
      }
    } else {
      doc.fontSize(10);
      if (issuer.address) {
        doc.text(issuer.address, L, y, { width: leftColW });
        y += doc.heightOfString(issuer.address, { width: leftColW }) + 4;
      }
      if (issuer.state) {
        doc.fontSize(9).text(issuer.state, L, y, { width: leftColW });
        y += 13;
      }
    }
    doc.fontSize(9).font(FONT_NORMAL).fillColor(C_MID);
    if (issuer.gstin) {
      doc.text(`GSTIN: ${issuer.gstin}`, L, y, { width: leftColW });
      y += 13;
    }
    if (issuer.email) {
      doc.text(issuer.email, L, y, { width: leftColW });
      y += doc.heightOfString(issuer.email, { width: leftColW }) + 2;
    }
    if (issuer.website) {
      doc.text(issuer.website, L, y, { width: leftColW });
      y += doc.heightOfString(issuer.website, { width: leftColW }) + 2;
    }

    // BILL TO (right) — mirror of leftColW, starts just past center
    const rightColW = Math.floor(CW * 0.44);
    const billToX = L + Math.floor(CW / 2) + 12;
    let billY = fromBillY;

    doc.fillColor(C_MID).fontSize(8).font(FONT_NORMAL)
      .text("BILL TO", billToX, billY, { width: rightColW, lineBreak: false });
    billY += 14;

    const clientName = client.companyName || (client as any).name || (client as any).contactPerson || "";
    const clientAddress = client.billingAddress || (client as any).address || "";

    if (clientName) {
      doc.fillColor(C_PRIMARY).fontSize(12).font(FONT_BOLD)
        .text(clientName, billToX, billY, { width: rightColW });
      billY += doc.heightOfString(clientName, { width: rightColW, fontSize: 12 }) + 4;
      doc.fontSize(9).font(FONT_NORMAL).fillColor(C_MID);
      const hasStructuredClient = !!((client as any).addressLine1 || (client as any).city);
      if (hasStructuredClient) {
        if ((client as any).addressLine1) {
          doc.text((client as any).addressLine1, billToX, billY, { width: rightColW });
          billY += doc.heightOfString((client as any).addressLine1, { width: rightColW }) + 3;
        }
        if ((client as any).addressLine2) {
          doc.text((client as any).addressLine2, billToX, billY, { width: rightColW });
          billY += doc.heightOfString((client as any).addressLine2, { width: rightColW }) + 3;
        }
        const clientCityLine = [(client as any).city, (client as any).state, (client as any).pincode].filter(Boolean).join(", ");
        if (clientCityLine) {
          doc.text(clientCityLine, billToX, billY, { width: rightColW });
          billY += 13;
        }
        if ((client as any).country) {
          doc.text((client as any).country, billToX, billY, { width: rightColW });
          billY += 13;
        }
      } else {
        if (clientAddress) {
          const addressText = clientAddress
            .replace(/\n+/g, ", ")
            .replace(/,\s*,/g, ",")
            .replace(/\s+/g, " ")
            .trim();
          doc.text(addressText, billToX, billY, { width: rightColW });
          billY += doc.heightOfString(addressText, { width: rightColW, fontSize: 9 }) + 4;
        }
        if ((client as any).state) {
          doc.text((client as any).state, billToX, billY, { width: rightColW });
          billY += 13;
        }
      }
      if ((client as any).gstin) {
        doc.text(`GSTIN: ${(client as any).gstin}`, billToX, billY, { width: rightColW });
        billY += 13;
      } else if ((client as any).gstStatus === "UNREGISTERED") {
        // B2C client (affiliate / agent / individual): no GSTIN by design.
        // Other blanks print nothing, as before — the staff-only flags for
        // them live in the admin invoice view, never on the client's PDF.
        doc.text("GSTIN: Unregistered (B2C)", billToX, billY, { width: rightColW });
        billY += 13;
      }
    } else {
      doc.fontSize(10).font(FONT_NORMAL).fillColor(C_MID)
        .text("Client details not available", billToX, billY, { width: rightColW });
      billY += 13;
    }

    y = Math.max(y, billY) + 20;

    // Place of Supply
    const clientState = invoice.clientState || (client as any).state || "";
    if (clientState) {
      const stateCode = STATE_CODES[clientState.toLowerCase().trim()] || "";
      const placeOfSupply = stateCode ? `${clientState} (${stateCode})` : clientState;
      doc.fontSize(8).font(FONT_NORMAL).fillColor(C_MID)
        .text(`Place Of Supply: ${placeOfSupply}`, L, y);
      y += 14;
    }

    /* ═══════════════════════════════════════════════
       LINE ITEMS TABLE
    ═══════════════════════════════════════════════ */
    y += 8;
    drawTableHeader(y);
    y += HDR_H;

    const DISCLAIMER =
      "All quoted prices are fully inclusive of applicable taxes and transaction fees; " +
      "no additional charges shall be levied on the end user.";

    // Track booking pair index for alternating row bg
    const bookingPairIdx: number[] = [];
    let pairCount = -1;
    for (const li of lineItems) {
      if ((li as any).rowType === "COST") pairCount++;
      bookingPairIdx.push(pairCount);
    }

    // All-inclusive rows: description + booking details left, all-in amount right.
    for (const row of allInclusiveRows) {
      let sub = row.subDescription.split(" || ").filter((p) => p !== "?").join(" || ").replace(/→/g, "->");
      if (!useNoto) {
        sub = sub.replace(/–/g, "-").replace(/—/g, "-").replace(/₹/g, "Rs.").replace(/[^\x00-\x7F]/g, "?");
      }
      const descW = COL_W[0] - 8;
      doc.font(FONT_BOLD).fontSize(9);
      let estH = 12 + doc.heightOfString(row.description, { width: descW });
      if (sub) {
        doc.font(FONT_NORMAL).fontSize(8);
        estH += 3 + doc.heightOfString(sub, { width: descW });
      }
      estH = Math.max(estH, 24);
      if (y + estH > PG_H - M - 150) {
        doc.addPage();
        y = M;
        drawTableHeader(y);
        y += HDR_H;
      }
      let dY = y + 6;
      doc.fontSize(9).font(FONT_BOLD).fillColor(C_BODY)
        .text(row.description, COL_X[0] + 4, dY, { width: descW });
      dY += doc.heightOfString(row.description, { width: descW, fontSize: 9 }) + 3;
      if (sub) {
        doc.fontSize(8).font(FONT_NORMAL).fillColor(C_MID)
          .text(sub, COL_X[0] + 4, dY, { width: descW });
      }
      doc.fontSize(9).font(FONT_NORMAL).fillColor(C_BODY)
        .text(fmtCur(row.amount), COL_X[1] + 2, y + 7, { width: COL_W[1] - 4, align: "right", lineBreak: false });
      y += estH;
    }
    if (allInclusive) {
      // Small print: the tax charged, summed across the invoice (stored totals).
      const note = allInclusiveTaxNote(invoice, fmtCur);
      y += 6;
      doc.fontSize(7.5).font(FONT_NORMAL).fillColor(C_MID).text(note, L + 4, y, { width: CW - 8 });
      y += doc.heightOfString(note, { width: CW - 8, fontSize: 7.5 });
    }

    for (let idx = 0; idx < itemisedLines.length; idx++) {
      const li = itemisedLines[idx] as any;

      const isLastSvc = idx === lastSvcIdx;
      const descLine1 = li.description || "";

      let descLine2 = (li.subDescription || "")
        .split(" || ").filter(p => p !== "?").join(" || ")
        .replace(/→/g, "->");
      if (!useNoto) {
        descLine2 = descLine2
          .replace(/–/g, "-")   // en-dash (U+2013) — date-range separator
          .replace(/—/g, "-")   // em-dash (U+2014)
          .replace(/₹/g, "Rs.")
          .replace(/[^\x00-\x7F]/g, "?");
      }

      // Estimate row height
      const descFontSize = 9;
      const subFontSize = 8;
      const discFontSize = 7.5;
      const padV = 12;

      let estH = padV;
      doc.font(FONT_BOLD).fontSize(descFontSize);
      estH += doc.heightOfString(descLine1, { width: COL_W[0] - 8 });
      if (descLine2) {
        doc.font(FONT_NORMAL).fontSize(subFontSize);
        estH += 3 + doc.heightOfString(descLine2, { width: COL_W[0] - 8 });
      }
      if (isLastSvc && (invoice as any).showInclusiveTaxNote) {
        doc.font(FONT_NORMAL).fontSize(discFontSize);
        estH += 3 + doc.heightOfString(DISCLAIMER, { width: COL_W[0] - 8 });
      }
      estH = Math.max(estH, 24);

      // Page break
      if (y + estH > PG_H - M - 150) {
        doc.addPage();
        y = M;
        drawTableHeader(y);
        y += HDR_H;
      }

      // Alternating row bg — every other booking pair
      // no alternating background — all rows white

      // Description
      let dY = y + 6;
      const descX = COL_X[0] + 4;
      const descW = COL_W[0] - 8;

      doc.fontSize(descFontSize).font(FONT_BOLD).fillColor(C_BODY)
        .text(descLine1, descX, dY, { width: descW });
      dY += doc.heightOfString(descLine1, { width: descW, fontSize: descFontSize }) + 3;

      if (descLine2) {
        doc.fontSize(subFontSize).font(FONT_NORMAL).fillColor(C_MID)
          .text(descLine2, descX, dY, { width: descW });
        dY += doc.heightOfString(descLine2, { width: descW, fontSize: subFontSize }) + 3;
      }

      if (isLastSvc && (invoice as any).showInclusiveTaxNote) {
        doc.fontSize(discFontSize).font(FONT_NORMAL).fillColor(C_MID)
          .text(DISCLAIMER, descX, dY, { width: descW });
      }

      // HSN/SAC — the code stamped on the line (utils/sacCodes.ts); "—" when unset.
      const sacText = sacCell(li.sac);
      doc.fontSize(9).font(FONT_NORMAL).fillColor(sacText === "—" ? C_MID : C_BODY)
        .text(sacText, COL_X[1] + 2, y + 7, {
          width: COL_W[1] - 4,
          align: "center",
          lineBreak: false,
        });

      // QTY
      doc.fontSize(9).font(FONT_NORMAL).fillColor(C_BODY)
        .text(String(li.qty ?? 1), COL_X[2] + 1, y + 7, {
          width: COL_W[2] - 2,
          align: "center",
          lineBreak: false,
        });

      // RATE
      doc.text(fmtCur(li.rate ?? 0), COL_X[3] + 2, y + 7, {
        width: COL_W[3] - 4,
        align: "right",
        lineBreak: false,
      });

      if (isIgst) {
        // IGST
        const igstVal = li.igst ?? 0;
        doc.fillColor(igstVal > 0 ? C_BODY : C_MID)
          .text(igstVal > 0 ? fmtCur(igstVal) : "—", COL_X[4] + 2, y + 7, {
            width: COL_W[4] - 4,
            align: "right",
            lineBreak: false,
          });
        // AMOUNT
        doc.fillColor(C_BODY)
          .text(fmtCur(li.amount ?? 0), COL_X[5] + 2, y + 7, {
            width: COL_W[5] - 4,
            align: "right",
            lineBreak: false,
          });
      } else {
        // CGST + SGST (each = igst / 2)
        const halfGst = (li.igst ?? 0) / 2;
        doc.fillColor(halfGst > 0 ? C_BODY : C_MID)
          .text(halfGst > 0 ? fmtCur(halfGst) : "—", COL_X[4] + 2, y + 7, {
            width: COL_W[4] - 4,
            align: "right",
            lineBreak: false,
          });
        doc.fillColor(halfGst > 0 ? C_BODY : C_MID)
          .text(halfGst > 0 ? fmtCur(halfGst) : "—", COL_X[5] + 2, y + 7, {
            width: COL_W[5] - 4,
            align: "right",
            lineBreak: false,
          });
        // AMOUNT
        doc.fillColor(C_BODY)
          .text(fmtCur(li.amount ?? 0), COL_X[6] + 2, y + 7, {
            width: COL_W[6] - 4,
            align: "right",
            lineBreak: false,
          });
      }

      y += estH;
    }

    /* ═══════════════════════════════════════════════
       BOTTOM SECTION — bank details left, totals right
    ═══════════════════════════════════════════════ */
    y += 20;

    // Check if bottom section fits
    const bottomH = 120;
    if (y + bottomH > PG_H - M - 60) {
      doc.addPage();
      y = M;
    }

    const BANK_W = CW * 0.40;
    const BANK_X = L;
    // Contributes 0 to the bottom-section height when the card is hidden, so
    // the footer follows the totals column instead of a 110px hole. See the
    // `Math.max(y + BANK_CARD_H, totY)` at the end of this section.
    const BANK_CARD_H = hideBankDetails ? 0 : 110;

    if (!hideBankDetails) {
      // Bank Details card — filled rect
      doc.rect(BANK_X, y, BANK_W, BANK_CARD_H).fill(C_SURF_LOW);
      let bankY = y + 10;
      doc.fillColor(C_PRIMARY).fontSize(11).font(FONT_BOLD)
        .text("Bank Details", BANK_X + 10, bankY, { lineBreak: false });
      bankY += 18;

      // Account Holder — full width
      const holderVal = dbSettings.bankAccountHolder || issuer.companyName || "—";
      doc.fontSize(7).font(FONT_NORMAL).fillColor(C_MID)
        .text("ACCOUNT HOLDER", BANK_X + 12, bankY, { lineBreak: false });
      doc.fontSize(9).font(FONT_BOLD).fillColor(C_BODY)
        .text(holderVal, BANK_X + 12, bankY + 10, { width: BANK_W - 24 });
      const holderLines = Math.ceil(holderVal.length / 35);
      bankY += 10 + (holderLines * 12) + 10;

      // Account Number + IFSC — two columns
      const col1X = BANK_X + 12;
      const col2X = BANK_X + (BANK_W / 2) + 4;
      const colW = (BANK_W / 2) - 16;

      doc.fontSize(7).font(FONT_NORMAL).fillColor(C_MID)
        .text("ACCOUNT NUMBER", col1X, bankY, { width: colW, lineBreak: false });
      doc.fontSize(9).font(FONT_BOLD).fillColor(C_BODY)
        .text(dbSettings.bankAccountNumber || "—", col1X, bankY + 10, { width: colW, lineBreak: false });

      doc.fontSize(7).font(FONT_NORMAL).fillColor(C_MID)
        .text("IFSC CODE", col2X, bankY, { width: colW, lineBreak: false });
      doc.fontSize(9).font(FONT_BOLD).fillColor(C_BODY)
        .text(dbSettings.bankIfsc || "—", col2X, bankY + 10, { width: colW, lineBreak: false });
    }

    // Totals block — right column
    const TOT_W = CW * 0.55;
    const TOT_X = R - TOT_W;
    const TOT_LW = TOT_W * 0.55;
    const TOT_VX = TOT_X + TOT_LW;
    const TOT_VW = TOT_W - TOT_LW;
    let totY = y;

    function totRow(label: string, value: string, bold = false, sz = 10) {
      doc.fontSize(sz)
        .font(bold ? FONT_BOLD : FONT_NORMAL)
        .fillColor(C_MID)
        .text(label, TOT_X, totY, { width: TOT_LW, align: "right", lineBreak: false });
      doc.font(bold ? FONT_BOLD : FONT_NORMAL)
        .fillColor(C_BODY)
        .text(value, TOT_VX, totY, { width: TOT_VW, align: "right", lineBreak: false });
      totY += sz + 7;
    }

    // All-inclusive: only the Total and the amount in words.
    if (!allInclusive) {
      totRow("Sub Total", fmtCur(invoice.subtotal ?? 0));
      if (isIgst) {
        totRow("IGST (18%)", fmtCur((invoice as any).igstAmount ?? invoice.totalGST ?? 0));
      } else {
        const cgst = (invoice as any).cgstAmount ?? (invoice.totalGST ?? 0) / 2;
        const sgstOrUtgst = (invoice as any).utgstAmount > 0
          ? (invoice as any).utgstAmount
          : (invoice as any).sgstAmount ?? (invoice.totalGST ?? 0) / 2;
        totRow("CGST (9%)", fmtCur(cgst));
        totRow(`${gstLabel2} (9%)`, fmtCur(sgstOrUtgst));
      }

      // Thin rule
      doc.strokeColor(C_SURF_MID).lineWidth(0.5)
        .moveTo(TOT_X, totY).lineTo(R, totY).stroke();
      totY += 8;
    }

    // "Total" label
    doc.fontSize(13).font(FONT_BOLD).fillColor(C_PRIMARY)
      .text("Total", TOT_X, totY, { width: TOT_LW, align: "right", lineBreak: false });
    // Grand total in deep blue — reduced from 20→16 to prevent overflow in value column
    doc.fontSize(16).font(FONT_BOLD).fillColor("#00477f")
      .text(fmtCur(invoice.grandTotal ?? 0), TOT_VX, totY - 2, { width: TOT_VW, align: "right", lineBreak: false });
    totY += 22;

    // Total in words
    const words = numberToWords(invoice.grandTotal ?? 0);
    doc.fontSize(9).font(FONT_NORMAL).fillColor(C_MID)
      .text(words, TOT_X, totY, { width: TOT_W, align: "right" });
    totY += doc.heightOfString(words, { width: TOT_W, fontSize: 9 }) + 4;

    // "Verified by Plumtrips" badge
    const badgeText = "Verified by Plumtrips";
    const badgeW = 130;
    const badgeH = 18;
    const badgeX = R - badgeW;
    const badgeY = totY + 6;
    doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 9).fill("#e0f0ff");

    // Filled circle + white tick (solid style, crisp at small sizes)
    const circleX = badgeX + 14;
    const circleY = badgeY + 9;
    const circleR = 5;
    doc.save();
    doc.circle(circleX, circleY, circleR).fill("#00477f");
    doc.strokeColor("#ffffff").lineWidth(1.2).lineCap("round").lineJoin("round")
      .moveTo(circleX - 2.5, circleY)
      .lineTo(circleX - 0.5, circleY + 2)
      .lineTo(circleX + 3,   circleY - 2.5)
      .stroke();
    doc.restore();

    doc.fontSize(8).font(FONT_BOLD).fillColor("#00477f")
      .text("Verified by Plumtrips", badgeX + 24, badgeY + 5, { width: badgeW - 28, align: "left", lineBreak: false });
    doc.fillColor(C_BODY).strokeColor("#000000");
    totY = badgeY + badgeH;

    y = Math.max(y + BANK_CARD_H, totY) + 20;

    /* ═══════════════════════════════════════════════
       FOOTER
    ═══════════════════════════════════════════════ */
    const footerH = 40;
    if (y + footerH > PG_H - M) {
      doc.addPage();
      y = M;
    }

    doc.strokeColor(C_SURF_MID).lineWidth(0.5).moveTo(L, y).lineTo(R, y).stroke();
    y += 10;

    doc.fontSize(9).font(FONT_NORMAL).fillColor(C_MID)
      .text("Thank you for your business. Please reach out for any billing inquiries.", L, y, { align: "center", width: CW });
    y += 14;

    const footerY = y;
    doc.fontSize(7).font(FONT_NORMAL).fillColor(C_TINY)
      .text("POWERED BY  Plumbox", L, footerY, { align: "center", width: CW, lineBreak: false });

    const FOOTER_LOGO_PATH = path.join(__dirname, "..", "assets", "logo.png");
    if (fs.existsSync(FOOTER_LOGO_PATH)) {
      try {
        const logoTextW = doc.widthOfString("POWERED BY  Plumbox");
        const logoStartX = L + CW / 2 + logoTextW / 2 + 4;
        doc.image(FOOTER_LOGO_PATH, logoStartX, footerY - 1, { height: 8, fit: [32, 8] });
      } catch { /* logo draw failed — skip */ }
    }

    if (internalCopy) {
      // Every page: a red band in the top and bottom margins and a faint
      // diagonal watermark across the body. Drawn last, inside the margins,
      // so the itemised layout underneath is exactly the Separate one.
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const pageMargins = doc.page.margins;
        doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };
        for (const bandY of [6, PG_H - 26]) {
          doc.save();
          doc.rect(0, bandY, PG_W, 20).fill("#B91C1C");
          doc.fillColor("#FFFFFF").font(FONT_BOLD).fontSize(10)
            .text(INTERNAL_COPY_LABEL, 0, bandY + 5, { width: PG_W, align: "center", lineBreak: false });
          doc.restore();
        }
        doc.save();
        doc.rotate(-35, { origin: [PG_W / 2, PG_H / 2] });
        doc.fillColor("#B91C1C").fillOpacity(0.12).font(FONT_BOLD).fontSize(54)
          .text("INTERNAL COPY", 0, PG_H / 2 - 60, { width: PG_W, align: "center", lineBreak: false });
        doc.fontSize(22)
          .text("NOT A TAX INVOICE – NOT FOR CUSTOMER", 0, PG_H / 2 + 4, { width: PG_W, align: "center", lineBreak: false });
        doc.restore();
        doc.page.margins = pageMargins;
      }
    }

    doc.end();
  });
}
