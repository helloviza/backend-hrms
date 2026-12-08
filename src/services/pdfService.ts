// apps/backend/src/services/pdfService.ts
import PDFDocument from 'pdfkit';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { PlumtripsVoucher } from '../types/voucher.js';
import { isPriceNote } from './voucherPriceNotes.js';
import {
  PRICE_BLOCK_TITLE,
  formatDisplayPrice,
  gstPriceLines,
  isGstDisplayPrice,
  type PriceLine,
  type VoucherPrice,
} from '@plumtrips/shared/voucher-templates/displayPrice';

export type TravelPdfOptions = {
  /**
   * Hotel and flight: the ops-entered client price (VoucherExtraction.displayPrice),
   * print-safe (a GST price carries no actual price). A single amount prints
   * as "INR 12,500 (inclusive of all taxes)" — Helvetica has no ₹; a GST price
   * as a "SUMMARY OF CHARGES" block (gstPriceLines, as v2 and the preview).
   * On a flight it is the fare of the whole booking, printed once after the
   * passenger manifest with the flight labels ("Total Fare").
   */
  displayPrice?: VoucherPrice | null;
};

/**
 * The v1 flight price section's measurements (pt). The block is drawn with
 * exactly these, and v1FlightPriceBlockHeight adds them up, so the "fits on
 * this page, else start a new one" check uses the block's real height.
 */
export const V1_FLIGHT_PRICE = {
  /** drawSectionHeader: the banner plus the gap under it. */
  header: 35,
  line: 15,
  suffix: 12,
  /** Extra space above a ruled (strong, not first) line. */
  rule: 4,
  /** Clearance kept above the footer rule (drawn 55pt from the page's bottom edge). */
  footerClearance: 16,
} as const;

/** The flight price block's height below its section gap: banner + lines. */
export function v1FlightPriceBlockHeight(lines: Array<Pick<PriceLine, 'suffix' | 'strong'>>): number {
  let h = V1_FLIGHT_PRICE.header;
  lines.forEach((l, i) => {
    if (l.strong && i > 0) h += V1_FLIGHT_PRICE.rule;
    h += V1_FLIGHT_PRICE.line;
    if (l.suffix) h += V1_FLIGHT_PRICE.suffix;
  });
  return h;
}

/** The "Important Information" notes v1 prints: price/payment notes dropped. */
export function v1ImportantNotes(data: PlumtripsVoucher): string[] {
  const notes = data?.policies?.important_notes;
  if (!Array.isArray(notes)) return [];
  return notes.filter((n) => typeof n === 'string' && !isPriceNote(n));
}

// --- Helpers ---
function safe(val: string | number | null | undefined, fallback = 'N/A'): string {
  if (val === null || val === undefined) return fallback;
  const str = String(val).trim();
  if (str === '' || str.toLowerCase() === 'null' || str.toLowerCase() === 'n/a') return fallback;
  return str;
}

function formatTerminal(t?: string | null): string {
  if (!t || t.trim() === '' || t.toLowerCase() === 'null') return '';
  const clean = t.replace(/terminal/ig, '').trim();
  if (clean.toUpperCase().startsWith('T')) return `(${clean.toUpperCase()})`;
  return `(T${clean})`;
}

// Optional: Fetch custom logo over network (if tenant has their own logo URL)
async function fetchImageBuffer(url: string): Promise<Buffer | null> {
  if (!url || !url.startsWith('http')) return null;
  return new Promise((resolve) => {
    https.get(url, (res) => {
      if (res.statusCode !== 200) return resolve(null);
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', () => resolve(null));
  });
}

/**
 * Generates a Premium, Branded PDF for Flight or Hotel Vouchers.
 * Uses native text flow to ensure dynamic, accurate pagination (1 to N pages).
 */
export const generateTravelPDF = async (data: PlumtripsVoucher, opts: TravelPdfOptions = {}): Promise<Buffer> => {
  return new Promise(async (resolve, reject) => {
    // bufferPages: true allows us to add the footer to all pages at the very end
    const doc = new PDFDocument({ margin: 40, size: 'A4', bufferPages: true });
    const chunks: Buffer[] = [];

    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const isFlight = data.type === 'flight';
    const isHotel = data.type === 'hotel';
    
    // Brand Colors
    const primaryColor = '#004A8C';
    const accentColor = '#E86B43';
    const textDark = '#1E293B';
    const textMuted = '#64748B';
    const bgLight = '#F8FAFC';

    // ==========================================
    // 1. TOP HEADER BANNER (Page 1 Only)
    // ==========================================
    doc.rect(0, 0, doc.page.width, 100).fill(primaryColor);
    
    // Logo Placement Logic
    const localLogoPath = path.join(process.cwd(), 'assets', 'logo.png');
    let logoRendered = false;

    // Step A: Custom network logo (if defined in JSON)
    if (data.booking_info.custom_logo && data.booking_info.custom_logo.startsWith('http')) {
      const logoBuf = await fetchImageBuffer(data.booking_info.custom_logo);
      if (logoBuf) {
        try {
          doc.image(logoBuf, 40, 30, { height: 40 });
          logoRendered = true;
        } catch (e) { /* ignore corrupt images */ }
      }
    }

    // Step B: Fallback to Local System Logo (/assets/logo.png)
    if (!logoRendered) {
      try {
        if (fs.existsSync(localLogoPath)) {
          doc.image(localLogoPath, 40, 30, { height: 40 });
          logoRendered = true;
        }
      } catch (err) { /* ignore fs errors */ }
    }

    // Step C: Absolute Text Fallback if no images found
    if (!logoRendered) {
      doc.fillColor('#FFFFFF').fontSize(24).font('Helvetica-Bold').text('PlumTrips', 40, 40);
    }

    // Document Title
    doc.fillColor('#FFFFFF').fontSize(18).font('Helvetica-Bold')
       .text(`${data.type.toUpperCase()} E-VOUCHER`, 40, 40, { align: 'right', width: 515 });
    
    doc.fontSize(9).font('Helvetica').fillColor('#CBD5E1')
       .text('CONFIRMED DIGITAL TICKET', 40, 65, { align: 'right', width: 515 });

    doc.y = 120; // Move cursor safely below the header banner

    // --- Helper: Dynamic Section Banner ---
    // This creates a premium section title without breaking pagination natively.
    // minSpace: the room the section needs below the gap (default 60, as
    // before); the flight price passes its whole height so it never splits.
    const drawSectionHeader = (title: string, minSpace = 60) => {
      doc.moveDown(1.5);
      // Prevent orphaned headers at the bottom of the page
      if (doc.y > doc.page.height - doc.page.margins.bottom - minSpace) doc.addPage();
      
      const currentY = doc.y;
      doc.rect(40, currentY, doc.page.width - 80, 24).fill(bgLight);
      doc.rect(40, currentY, 4, 24).fill(primaryColor); // Left accent bar
      
      doc.fillColor(primaryColor).fontSize(10).font('Helvetica-Bold')
         .text(title.toUpperCase(), 55, currentY + 8, { tracking: 1 });
      doc.y = currentY + 35; // Move cursor down for content
    };

    // ==========================================
    // 2. BOOKING SUMMARY
    // ==========================================
    drawSectionHeader('Booking Summary');
    
    const summaryY = doc.y;
    doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('BOOKING ID', 40, summaryY);
    doc.fontSize(11).font('Helvetica-Bold').fillColor(textDark).text(safe(data.booking_info.booking_id), 40, summaryY + 12);

    doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('ISSUE DATE', 220, summaryY);
    doc.fontSize(11).font('Helvetica-Bold').fillColor(textDark).text(safe(data.booking_info.booking_date), 220, summaryY + 12);

    if (isFlight) {
      doc.fontSize(9).font('Helvetica-Bold').fillColor(accentColor).text('PNR / RECORD LOCATOR', 400, summaryY);
      doc.fontSize(14).font('Helvetica-Bold').fillColor(textDark).text(safe(data.booking_info.pnr), 400, summaryY + 12);
    } else {
      doc.fontSize(9).font('Helvetica-Bold').fillColor(accentColor).text('VOUCHER NO', 400, summaryY);
      doc.fontSize(12).font('Helvetica-Bold').fillColor(textDark).text(safe(data.booking_info.voucher_no), 400, summaryY + 12);
    }
    doc.y = summaryY + 40;

    // ==========================================
    // 3. FLIGHT ITINERARY
    // ==========================================
    if (isFlight && data.flight_details && Array.isArray(data.flight_details.segments)) {
      drawSectionHeader('Flight Itinerary');

      data.flight_details.segments.forEach((seg, i) => {
        // Prevent orphaned segments
        if (doc.y > doc.page.height - doc.page.margins.bottom - 100) doc.addPage();

        const segY = doc.y;
        
        // Airline & Flight No
        doc.fontSize(11).font('Helvetica-Bold').fillColor(primaryColor)
           .text(`${safe(seg.airline)}  •  ${safe(seg.flight_no)}`, 40, segY);
        doc.fontSize(9).font('Helvetica').fillColor(textMuted)
           .text(`Class: ${safe(seg.class)}`, 40, segY + 14);

        // Origin
        doc.fontSize(16).font('Helvetica-Bold').fillColor(textDark).text(safe(seg.origin.code), 200, segY);
        doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text(safe(seg.origin.city), 200, segY + 18);
        doc.fontSize(9).font('Helvetica').text(`${safe(seg.origin.date)} • ${safe(seg.origin.time)}`, 200, segY + 30);
        const origTerm = formatTerminal(seg.origin.terminal);
        if (origTerm) doc.fillColor(accentColor).font('Helvetica-Bold').text(`Terminal ${origTerm}`, 200, segY + 42);

        // Arrow 
        doc.fontSize(12).font('Helvetica').fillColor(textMuted).text('→', 315, segY + 2, { width: 30, align: 'center' });
        doc.fontSize(8).text(safe(seg.duration, 'Flight Time'), 315, segY + 18, { width: 30, align: 'center' });

        // Destination
        doc.fontSize(16).font('Helvetica-Bold').fillColor(textDark).text(safe(seg.destination.code), 360, segY);
        doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text(safe(seg.destination.city), 360, segY + 18);
        doc.fontSize(9).font('Helvetica').text(`${safe(seg.destination.date)} • ${safe(seg.destination.time)}`, 360, segY + 30);
        const destTerm = formatTerminal(seg.destination.terminal);
        if (destTerm) doc.fillColor(accentColor).font('Helvetica-Bold').text(`Terminal ${destTerm}`, 360, segY + 42);

        // Baggage
        doc.fontSize(8).font('Helvetica-Bold').fillColor(textMuted).text('BAGGAGE:', 480, segY);
        doc.fontSize(8).font('Helvetica').fillColor(textDark)
           .text(`Check-in: ${safe(seg.ancillaries?.checkin_bag, 'N/A')}`, 480, segY + 12)
           .text(`Cabin: ${safe(seg.ancillaries?.cabin_bag, 'N/A')}`, 480, segY + 24);

        doc.y = segY + 70;
        doc.moveTo(40, doc.y).lineTo(doc.page.width - 40, doc.y).lineWidth(0.5).strokeColor('#E2E8F0').stroke();
        doc.y += 15;
      });

      // Passengers
      if (Array.isArray(data.passengers) && data.passengers.length > 0) {
        drawSectionHeader('Passenger Manifest');
        
        // Native text flow allows passengers to break safely across pages
        data.passengers.forEach((p, idx) => {
          doc.fontSize(10).font('Helvetica-Bold').fillColor(textDark)
             .text(`${idx + 1}. ${safe(p.name, 'Unnamed Passenger')} (${safe(p.type, 'Adult')})`, { continued: true })
             .font('Helvetica').fillColor(textMuted)
             .text(`   |   Ticket: ${safe(p.ticket_no)}   |   Seat: ${safe(p.seat, 'Unassigned')}`);
          
          doc.moveDown(0.5);
        });
      }

      // Client price (ops-entered): the fare of the whole booking — every
      // passenger, every leg — once, after the manifest. The section is drawn
      // only where all of it fits (its real height, v1FlightPriceBlockHeight),
      // else it starts the next page: a split total is worse than a new page.
      if (opts.displayPrice) {
        const price = opts.displayPrice;
        const gst = isGstDisplayPrice(price);
        const lines: PriceLine[] = gst
          ? gstPriceLines(price, { plainCurrency: true, subject: 'flight' })
          : [{ label: formatDisplayPrice(price, { plainCurrency: true }), amount: '', strong: true }];
        drawSectionHeader(
          gst ? PRICE_BLOCK_TITLE : 'Total Amount',
          v1FlightPriceBlockHeight(lines) + V1_FLIGHT_PRICE.footerClearance,
        );
        let y = doc.y;
        lines.forEach((l, i) => {
          if (l.strong && i > 0) {
            doc.moveTo(40, y).lineTo(555, y).lineWidth(0.5).strokeColor('#CBD5E1').stroke();
            y += V1_FLIGHT_PRICE.rule;
          }
          const font = l.strong ? 'Helvetica-Bold' : 'Helvetica';
          doc.fontSize(10).font(font).fillColor(textDark).text(l.label, 40, y, { width: l.amount ? 300 : 515, lineBreak: false });
          if (l.amount) doc.fontSize(10).font(font).fillColor(textDark).text(l.amount, 355, y, { width: 200, align: 'right', lineBreak: false });
          y += V1_FLIGHT_PRICE.line;
          if (l.suffix) {
            doc.fontSize(8).font('Helvetica').fillColor(textMuted).text(l.suffix, 355, y, { width: 200, align: 'right', lineBreak: false });
            y += V1_FLIGHT_PRICE.suffix;
          }
        });
        doc.x = 40;
        doc.y = y;
      }
    }

    // ==========================================
    // 4. HOTEL DETAILS
    // ==========================================
    if (isHotel && data.hotel_details && data.stay_details && data.room_details) {
      drawSectionHeader('Accommodation Details');
      
      const hotelY = doc.y;
      doc.fontSize(14).font('Helvetica-Bold').fillColor(textDark).text(safe(data.hotel_details.name), 40, hotelY);
      doc.fontSize(10).font('Helvetica').fillColor(textMuted).text(safe(data.hotel_details.address), 40, hotelY + 18);
      doc.text(`${safe(data.hotel_details.city)}, ${safe(data.hotel_details.country)}`, 40, hotelY + 32);
      
      doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('PRIMARY GUEST', 350, hotelY);
      doc.fontSize(11).fillColor(textDark).text(safe(data.guest_details?.primary_guest), 350, hotelY + 12);
      
      doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('ROOM TYPE', 350, hotelY + 35);
      doc.fontSize(10).fillColor(textDark).text(safe(data.room_details.room_type), 350, hotelY + 47);

      // Total Amount — only when ops set a display price; otherwise the
      // layout is exactly as before.
      let hotelBlockEnd = hotelY + 80;
      if (opts.displayPrice && isGstDisplayPrice(opts.displayPrice)) {
        // GST price: the same lines v2 prints, in the right column (x 350,
        // width 205): label left, amount right-aligned, an optional note under
        // the amount; the line the client pays bold, ruled when lines precede it.
        const lines = gstPriceLines(opts.displayPrice, { plainCurrency: true });
        let y = Math.max(doc.y, hotelY + 59) + 8;
        doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text(PRICE_BLOCK_TITLE.toUpperCase(), 350, y);
        y += 13;
        lines.forEach((l, i) => {
          if (l.strong && i > 0) {
            doc.moveTo(350, y - 2).lineTo(555, y - 2).lineWidth(0.5).strokeColor('#CBD5E1').stroke();
            y += 2;
          }
          const font = l.strong ? 'Helvetica-Bold' : 'Helvetica';
          doc.fontSize(10).font(font).fillColor(textDark).text(l.label, 350, y, { width: 115 });
          doc.fontSize(10).font(font).fillColor(textDark).text(l.amount, 465, y, { width: 90, align: 'right' });
          y += 13;
          if (l.suffix) {
            doc.fontSize(8).font('Helvetica').fillColor(textMuted).text(l.suffix, 350, y, { width: 205, align: 'right' });
            y += 11;
          }
        });
        hotelBlockEnd = Math.max(hotelBlockEnd, y + 10);
      } else if (opts.displayPrice && !isGstDisplayPrice(opts.displayPrice)) {
        const roomEnd = Math.max(doc.y, hotelY + 59);
        doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('TOTAL AMOUNT', 350, roomEnd + 8);
        doc.fontSize(10).font('Helvetica-Bold').fillColor(textDark)
          .text(formatDisplayPrice(opts.displayPrice, { plainCurrency: true }), 350, roomEnd + 20, { width: 205 });
        hotelBlockEnd = Math.max(hotelBlockEnd, doc.y + 12);
      }
      doc.y = hotelBlockEnd;

      // Stay Grid
      drawSectionHeader('Stay Schedule');
      const stayY = doc.y;
      
      doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('CHECK-IN', 40, stayY);
      doc.fontSize(14).font('Helvetica-Bold').fillColor(textDark).text(safe(data.stay_details.check_in_date), 40, stayY + 12);
      doc.fontSize(10).font('Helvetica').fillColor(accentColor).text(`After ${safe(data.stay_details.check_in_time)}`, 40, stayY + 30);

      doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('CHECK-OUT', 250, stayY);
      doc.fontSize(14).font('Helvetica-Bold').fillColor(textDark).text(safe(data.stay_details.check_out_date), 250, stayY + 12);
      doc.fontSize(10).font('Helvetica').fillColor(accentColor).text(`Before ${safe(data.stay_details.check_out_time)}`, 250, stayY + 30);

      doc.fontSize(9).font('Helvetica-Bold').fillColor(textMuted).text('DURATION', 450, stayY);
      doc.fontSize(14).font('Helvetica-Bold').fillColor(primaryColor).text(`${safe(data.stay_details.total_nights)} Nights`, 450, stayY + 12);
      
      doc.y = stayY + 60;

      // Inclusions (Auto-wraps)
      if (Array.isArray(data.room_details.inclusions) && data.room_details.inclusions.length > 0) {
        drawSectionHeader('Package Inclusions');
        doc.fontSize(10).font('Helvetica').fillColor(textDark).text(data.room_details.inclusions.join('  •  '), { lineGap: 4 });
      }
    }

    // ==========================================
    // 5. POLICIES & IMPORTANT NOTES
    // ==========================================
    // A note stating the booking's price or payment is dropped, exactly as the
    // v2 adapter does: the voucher goes to the traveller, who must never see
    // the supplier's price (isPriceNote, shared with voucherAdapter).
    const notes = v1ImportantNotes(data);
    const hasNotes = notes.length > 0;
    if (hasNotes || data.policies?.is_non_refundable) {
      drawSectionHeader('Important Information');
      
      if (data.policies?.is_non_refundable) {
         doc.fontSize(10).font('Helvetica-Bold').fillColor('#DC2626').text('• This booking is strictly NON-REFUNDABLE.', { lineGap: 6 });
      }
      
      if (hasNotes) {
        doc.fontSize(9).font('Helvetica').fillColor(textMuted);
        notes.forEach(note => {
          // Native text flow automatically wraps text and pushes to new pages seamlessly!
          doc.text(`• ${note}`, { lineGap: 4 }); 
          doc.moveDown(0.5);
        });
      }
    }

    // ==========================================
    // 6. FOOTER (Applied to all generated pages)
    // ==========================================
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bottom = doc.page.height - 40;
      
      // Top border for footer
      doc.moveTo(40, bottom - 15).lineTo(doc.page.width - 40, bottom - 15).lineWidth(1).strokeColor('#E2E8F0').stroke();
      
      // AI Badge
      doc.rect(40, bottom - 5, 14, 14).fill(primaryColor);
      doc.fontSize(8).font('Helvetica-Bold').fillColor('#FFFFFF').text('AI', 43, bottom - 2);
      
      doc.fontSize(8).font('Helvetica-Bold').fillColor(textMuted)
         .text('Generated by Plumtrips AI Engine', 60, bottom - 2);
         
      doc.font('Helvetica').fillColor('#94A3B8')
         .text(`Page ${i + 1} of ${range.count} • Authentic Digital Record`, 0, bottom - 2, { align: 'right', width: doc.page.width - 40 });
    }

    doc.end();
  });
};