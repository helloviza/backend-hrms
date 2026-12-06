// apps/backend/src/services/webCheckinEmail.ts
//
// The ONE email a web check-in request sends to the customer, when Ops
// marks it COMPLETED or FAILED. Built from the approval emails' layout
// (services/approvalEmails/layout.ts) so it looks like every other
// customer mail.
//
// Deliberately carries: booking ref, flight, sector, date, the passengers on
// the request and their outcome, a link to the portal.
// Deliberately NEVER carries: the boarding pass itself (no attachment), the
// PNR, a barcode, a seat — anyone the mail is forwarded to gets nothing they
// could check in or change the booking with. The pass is downloaded in the
// portal, behind login and the per-passenger rule.
import { escapeHtml } from "../routes/approvals.email.js";
import { flightLabel } from "./webCheckinFormat.js";
import { renderLayout, factsGrid, para, noteBox, buttonGroup, sectionLabel, type Fact } from "./approvalEmails/layout.js";

type AnyObj = Record<string, any>;
const str = (v: unknown) => String(v ?? "").trim();

function legDate(leg: AnyObj): string {
  if (!leg?.departDate) return "";
  const d = new Date(leg.departDate);
  if (Number.isNaN(d.getTime())) return "";
  const day = d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  return [day, str(leg.departTime)].filter(Boolean).join(" · ");
}

const ITEM_LABEL: Record<string, string> = { CHECKED_IN: "Checked in", FAILED: "Not checked in", PENDING: "Not checked in" };

export function buildWebCheckinOutcomeEmail(r: AnyObj, portalUrl: string): { subject: string; html: string; text: string } {
  const done = r.status === "COMPLETED";
  const leg = r.leg || {};
  const sector = [leg.origin, leg.destination].map(str).filter(Boolean).join(" → ");
  const flight = flightLabel(leg.airline, leg.flightNo);
  const ref = str(r.bookingRef);

  const subject = done
    ? `Web check-in done${sector ? ` · ${sector}` : ""} · ${ref}`
    : `Web check-in could not be completed${sector ? ` · ${sector}` : ""} · ${ref}`;

  const facts: Fact[] = [
    { label: "Booking ref", value: escapeHtml(ref) },
    ...(flight ? [{ label: "Flight", value: escapeHtml(flight) }] : []),
    ...(sector ? [{ label: "Sector", value: escapeHtml(sector) }] : []),
    ...(legDate(leg) ? [{ label: "Date", value: escapeHtml(legDate(leg)) }] : []),
  ];

  const items: AnyObj[] = Array.isArray(r.items) ? r.items : [];
  const paxLines = items
    .map((i) => {
      const reason = i.status === "FAILED" && str(i.failureReason) ? ` — ${escapeHtml(str(i.failureReason))}` : "";
      return `${escapeHtml(str(i.passengerName))}: <strong>${escapeHtml(ITEM_LABEL[i.status] || i.status)}</strong>${reason}`;
    })
    .join("<br/>");

  const html = renderLayout({
    title: subject,
    preheader: done
      ? "Your boarding pass is ready to download in the Plumtrips portal."
      : "We could not complete your web check-in. Details inside.",
    hero: {
      badge: "Web check-in",
      tone: done ? "green" : "red",
      headline: done ? "You're checked in" : "Web check-in not completed",
      instruction: done
        ? "Download your boarding pass from Travel Documents in the Plumtrips portal."
        : "Our travel desk could not complete the web check-in for this flight.",
    },
    blocks: [
      factsGrid(facts),
      items.length ? `${sectionLabel("Passengers")}${para(paxLines)}` : "",
      !done && str(r.failureReason) ? noteBox("Reason", escapeHtml(str(r.failureReason))) : "",
      buttonGroup({ label: done ? "Open Travel Documents" : "View in portal", href: portalUrl }),
    ],
    footer: "customer",
  });

  const text = [
    done ? "You're checked in." : "Web check-in not completed.",
    `Booking ref: ${ref}`,
    flight && `Flight: ${flight}`,
    sector && `Sector: ${sector}`,
    legDate(leg) && `Date: ${legDate(leg)}`,
    ...items.map((i) => `${str(i.passengerName)}: ${ITEM_LABEL[i.status] || i.status}${i.status === "FAILED" && str(i.failureReason) ? ` (${str(i.failureReason)})` : ""}`),
    !done && str(r.failureReason) && `Reason: ${str(r.failureReason)}`,
    done ? `Download your boarding pass in the portal: ${portalUrl}` : `Details in the portal: ${portalUrl}`,
  ]
    .filter(Boolean)
    .join("\n");

  return { subject, html, text };
}
