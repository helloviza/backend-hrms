// apps/backend/src/services/cstepNotifications.ts
//
// CSTEP Travel & Claim Portal notification emails — the single entry point
// every CSTEP transition calls (routes/cstep.ts). One call:
//
//   1. re-checks cstepEnabled on the request's own workspace (inert otherwise);
//   2. requires the workspace's own CSTEP sender (CstepNotificationSettings,
//      enabled and complete — services/cstepMailTransport.ts); without it
//      nothing is queued, and nothing ever falls back to Plumtrips' mailer;
//   3. resolves the recipient(s) for the event from the traveller's mapping
//      (Approver / Official / Finance user), the request's owner, or the
//      settings' CSTEP Admin addresses;
//   4. claims {logEntryId, recipient} in CstepNotification — the dedupe guard,
//      written BEFORE the send so a repeat call can never send twice;
//   5. renders the email (services/cstepEmailLayout.ts — HTML plus a
//      plain-text part from the same content) and hands it
//      to the existing outbox (services/emailOutbox.ts) as a CSTEP-transport
//      row, which owns retries and sends via the workspace's mailbox.
//
// Dormant unless CSTEP_NOTIFICATIONS_ENABLED is explicitly truthy (default
// off) AND the workspace's own settings are enabled. Never throws: a mail
// problem must not fail the transition that caused it. An unmapped recipient
// is skipped with a log line — the one fallback is an unmapped Official, who
// falls back to the Travel Desk grant holders (#12).
//
//   event                    recipient
//   SUBMITTED                Tour Approver   (TravellerProfile.tourApproverId)
//   APPROVED                 Official user   (TravellerProfile.officialUserId) — not for claims;
//                            with no Official email, the workspace's Travel Desk
//                            grant holders instead (#12) — same for every
//                            "Official user" row below
//   CLAIM_APPROVED           CSTEP Admin(s)  (settings.adminRecipients) — a claim's next step
//   RETURN_TO_ADMIN          CSTEP Admin(s)  — Finance sent a claim back
//   REPORT_SUBMITTED         Tour Approver   — the travel report waits on the Manager
//   REPORT_APPROVED          Official user   — the Manager approved it on to settlement
//   RETURN_TO_OFFICIAL       Official user
//   TRANSFERRED_TO_FINANCE   Finance user    (TravellerProfile.financeUserId)
//   RETURN, RETURN_REPORT,   owner — the traveller: claimedBy User's email →
//   REJECTED, REIMBURSED,      TravellerProfile.email → the request creator's
//   SETTLED, ARRANGED,         email, first one present
//   CHANGE_RESOLVED
//   CHANGE_RAISED            Official user   — a cancel / rebook on an arranged service
//   FLIGHT_OPTIONS_SENT      owner — the Desk sent flight options to pick from
//   FLIGHT_OPTIONS_ACKNOWLEDGED Official user — the requestor picked; back to the Desk
//   FLIGHT_BOOKING_DEVIATION owner — the booked flight / fare differs materially
//                            from the one acknowledged (a soft notice, no block)
//   REPORT_REMINDER          the request's creator (the one who can file the
//                            report) + the traveller if a different email;
//                            from the 2nd reminder also the Tour Approver.
//                            Sent by the daily sweep (services/cstepReportReminders.ts)
//   FINANCE_ADJUSTED         owner — Finance reduced or disallowed part of the
//                            payout while the case was with it (routes/cstep.ts
//                            runFinanceAdjustment): the item, the reason, the
//                            new figure, and whether that closed the case
//   HARD_COPY_PENDING        owner — P3: the paper copy of the travel report is
//                            still to come. stage TRAVELLER (L1: the traveller
//                            said No at report submit) or ADMIN (L2: the Desk
//                            had not received it when it sent the case to
//                            Finance). L3 is not an event of its own: a
//                            REIMBURSED mail with ctx.hardCopyPending carries
//                            the line (utils/cstepHardCopy.ts)
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import TravellerProfile from "../models/TravellerProfile.js";
import User from "../models/User.js";
import { CstepNotification, CstepTravelDeskGrant } from "../models/cstep/index.js";
import { activeUserFilter } from "../utils/userActiveStatus.js";
import { isClaimFormType } from "../models/cstep/CstepTravelRequest.js";
import { enqueueEmail } from "./emailOutbox.js";
import { renderCstepEmailLayout, type CstepEmailInput, type CstepFact, type CstepStep, type CstepTone } from "./cstepEmailLayout.js";
import { DISABLE_EMAILS, frontendBaseUrl } from "../routes/approvals.security.js";
import { cstepNotificationsEnabled, resolveCstepTransport } from "./cstepMailTransport.js";
import logger from "../utils/logger.js";

export { cstepNotificationsEnabled };

export type CstepNotifyEvent =
  | "SUBMITTED"
  | "APPROVED"
  | "CLAIM_APPROVED"
  | "RETURN_TO_ADMIN"
  | "REPORT_SUBMITTED"
  | "REPORT_APPROVED"
  | "TRANSFERRED_TO_FINANCE"
  | "RETURN"
  | "RETURN_REPORT"
  | "RETURN_TO_OFFICIAL"
  | "REJECTED"
  | "REIMBURSED"
  | "SETTLED"
  | "ARRANGED"
  | "CHANGE_RAISED"
  | "CHANGE_RESOLVED"
  | "REPORT_REMINDER"
  | "FINANCE_ADJUSTED"
  | "HARD_COPY_PENDING"
  | "FLIGHT_OPTIONS_SENT"
  | "FLIGHT_OPTIONS_ACKNOWLEDGED"
  | "FLIGHT_BOOKING_DEVIATION";

type Role = "APPROVER" | "OFFICIAL" | "FINANCE" | "ADMIN" | "OWNER" | "REMINDER";

const RECIPIENT: Record<CstepNotifyEvent, Role> = {
  SUBMITTED: "APPROVER",
  APPROVED: "OFFICIAL",
  CLAIM_APPROVED: "ADMIN",
  RETURN_TO_ADMIN: "ADMIN",
  REPORT_SUBMITTED: "APPROVER",
  REPORT_APPROVED: "OFFICIAL",
  RETURN_TO_OFFICIAL: "OFFICIAL",
  TRANSFERRED_TO_FINANCE: "FINANCE",
  RETURN: "OWNER",
  RETURN_REPORT: "OWNER",
  REJECTED: "OWNER",
  REIMBURSED: "OWNER",
  SETTLED: "OWNER",
  ARRANGED: "OWNER",
  CHANGE_RAISED: "OFFICIAL",
  CHANGE_RESOLVED: "OWNER",
  REPORT_REMINDER: "REMINDER",
  FINANCE_ADJUSTED: "OWNER",
  HARD_COPY_PENDING: "OWNER",
  FLIGHT_OPTIONS_SENT: "OWNER",
  FLIGHT_OPTIONS_ACKNOWLEDGED: "OFFICIAL",
  FLIGHT_BOOKING_DEVIATION: "OWNER",
};

export type CstepNotifyCtx = {
  /** The CstepApproval entry the transition wrote — the dedupe key. */
  logEntryId: any;
  /** Return / reject / send-back reason. */
  reason?: string;
  /** Rupee amount for TRANSFERRED_TO_FINANCE / REIMBURSED / a recovered SETTLED. */
  amountInr?: number;
  /**
   * Which way the money moves (routes/cstep.ts financeCaseAmount): PAY_OUT —
   * CSTEP pays the traveller; COLLECT — the traveller repays CSTEP. Absent =
   * PAY_OUT for TRANSFERRED_TO_FINANCE, nothing owed for SETTLED.
   */
  direction?: "PAY_OUT" | "COLLECT";
  /** Payment reference for REIMBURSED / a recovered SETTLED. */
  reference?: string;
  /** CHANGE_RAISED / CHANGE_RESOLVED — the change request (CstepChangeRequest). */
  change?: {
    kind: "CANCEL" | "REBOOK";
    serviceLabel: string;
    details: string;
    /** CHANGE_RESOLVED only. */
    outcome?: "DONE" | "DECLINED";
    resolutionNote?: string;
  };
  /** REPORT_REMINDER — which reminder this is (1–3) and the day it counts from. */
  reminder?: {
    count: number;
    /** The anchor day: the return date, or a later send-back day. */
    anchorDay: string;
    /** True when the anchor is a send-back, not the trip's return. */
    sentBack: boolean;
  };
  /**
   * FINANCE_ADJUSTED — what Finance changed. amountInr / direction carry the
   * payout after the change; beforeInr / beforeDirection the one before it.
   * closed: nothing is owed any more, so the case closed (SETTLED at ₹0).
   */
  adjustment?: {
    kind: "REDUCED" | "DISALLOWED" | "ALL_DISALLOWED" | "PERDIEM_DEDUCTION";
    item: string;
    beforeInr: number;
    beforeDirection: "PAY_OUT" | "COLLECT";
    closed: boolean;
  };
  /** HARD_COPY_PENDING — which prompt the "No" came from: L1 (TRAVELLER) or L2 (ADMIN). */
  hardCopyStage?: "TRAVELLER" | "ADMIN";
  /** REIMBURSED / SETTLED — P3 L3: Finance closed the case without the paper
   * copy, so the mail asks the traveller to send it to Finance. */
  hardCopyPending?: boolean;
  /** FLIGHT_OPTIONS_SENT — how many options went out. */
  optionCount?: number;
  /** FLIGHT_OPTIONS_ACKNOWLEDGED / FLIGHT_BOOKING_DEVIATION — one line per
   * direction, e.g. "Onward: 6E-2341 → AI-864, ₹4,300 → ₹6,300". */
  flightLines?: string[];
  /** The three options events, when the proposal carries hotels (2026-12-21):
   * which kinds it covers. Absent = flights only (the copy as before). */
  optionKinds?: { flight: boolean; hotel: boolean };
};

/** "flight" / "hotel" / "flight and hotel" — the options events' subject. */
function optionsNoun(ctx: { optionKinds?: { flight: boolean; hotel: boolean } }): "flight" | "hotel" | "flight and hotel" {
  const k = ctx.optionKinds;
  if (!k?.hotel) return "flight";
  return k.flight ? "flight and hotel" : "hotel";
}

export type CstepNotifyResult =
  | { status: "QUEUED"; recipient: string; recipients: string[]; outboxId: string; outboxStatus: string }
  | { status: "SKIPPED"; reason: string };

const norm = (v: any) => String(v || "").trim().toLowerCase();

async function userEmail(id: any): Promise<string> {
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return "";
  const u: any = await User.findById(id).select("email officialEmail").lean();
  return norm(u?.email || u?.officialEmail);
}

/** #12 — the active users holding the workspace's Travel Desk grant. */
async function travelDeskEmails(workspaceId: any): Promise<string[]> {
  const grants = await CstepTravelDeskGrant.find({ workspaceId, revokedAt: { $exists: false } }).select("userId").lean();
  if (!grants.length) return [];
  const users: any[] = await User.find({ _id: { $in: grants.map((g) => g.userId) }, ...activeUserFilter() })
    .select("email officialEmail")
    .lean();
  return [...new Set(users.map((u) => norm(u.email || u.officialEmail)).filter(Boolean))];
}

async function resolveRecipients(role: Role, traveller: any, request: any, settings: any, ctx: CstepNotifyCtx): Promise<string[]> {
  if (role === "ADMIN") return [...new Set(((settings?.adminRecipients || []) as string[]).map(norm).filter(Boolean))];
  if (role === "REMINDER") {
    // The creator first: only they can file the report (an Admin filing on
    // someone's behalf is the creator). The Manager joins from the 2nd.
    const all = [
      await userEmail(request.createdBy),
      (await userEmail(traveller?.claimedBy)) || norm(traveller?.email),
      (ctx.reminder?.count || 0) >= 2 ? await userEmail(traveller?.tourApproverId) : "",
    ];
    return [...new Set(all.filter(Boolean))];
  }
  let one = "";
  if (role === "APPROVER") one = await userEmail(traveller?.tourApproverId);
  else if (role === "OFFICIAL") {
    // No Official mapped (or no email on them): the Travel Desk grant holders
    // are the desk for every traveller, so they get it. Never both.
    one = await userEmail(traveller?.officialUserId);
    if (!one) return travelDeskEmails(request.workspaceId);
  } else if (role === "FINANCE") one = await userEmail(traveller?.financeUserId);
  else one = (await userEmail(traveller?.claimedBy)) || norm(traveller?.email) || (await userEmail(request.createdBy));
  return one ? [one] : [];
}

/* ───────────────────────── content ───────────────────────── */

const fmtDate = (d?: string) => {
  if (!d) return "";
  const t = new Date(`${d}T00:00:00Z`);
  return Number.isNaN(t.getTime())
    ? d
    : t.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
};
const inr = (n?: number) => `₹${Number(n || 0).toLocaleString("en-IN")}`;

/** What each form is called in an email, and what its reference is called. */
const FORM_LABEL: Record<string, { kind: string; refLabel: string }> = {
  TOUR_PROPOSAL: { kind: "Tour proposal", refLabel: "TIN" },
  EVENT_REQUEST: { kind: "Event request", refLabel: "EVR reference" },
  LOCAL_TRAVEL_CLAIM: { kind: "Local Travel Claim", refLabel: "LTC reference" },
  EXPENSE_CLAIM: { kind: "Expense Claim", refLabel: "EXP reference" },
};
const formLabel = (formType: any) => FORM_LABEL[formType] || FORM_LABEL.TOUR_PROPOSAL;

/** "a tour proposal", "an event request", "an expense claim". */
const withArticle = (s: string) => `${/^[aeiou]/i.test(s) ? "an" : "a"} ${s}`;

function destinationOf(r: any): string {
  if (r.formType === "EVENT_REQUEST" && r.eventLocation) return r.eventLocation;
  const countries = (r.countries || []).map((c: any) => c?.country).filter(Boolean);
  if (countries.length) return countries.join(", ");
  return (r.stations || []).map((s: any) => s?.to).filter(Boolean).join(", ");
}

/** P3 — the hard-copy lines, word for word as CSTEP gave them. */
export const HARD_COPY_L1 =
  "Your travel report has been submitted to Admin. Please submit the hard copy of your travel report on priority to avoid delay in closure.";
export const HARD_COPY_L2 =
  "The Admin team has submitted your travel report to the Finance team for final processing. Please submit your hard copy of the travel report to the Finance team on priority to avoid delay in closure.";
export const HARD_COPY_L3 =
  "The hard copy of your travel report is still pending. Please submit it to the Finance team on priority to avoid delay in closure.";

type Copy = { subject: string; badge: string; tone: CstepTone; headline: string; instruction: string; note?: string; noteLabel?: string };

function copyFor(event: CstepNotifyEvent, who: string, kind: string, claim: boolean, ctx: CstepNotifyCtx): Copy {
  const reason = ctx.reason || "";
  const lower = kind.toLowerCase();
  const collect = ctx.direction === "COLLECT";
  switch (event) {
    case "SUBMITTED":
      return { subject: `${kind} awaiting your approval — ${who}`, badge: "Approval needed", tone: "orange", headline: `${who} has submitted ${withArticle(lower)}`, instruction: "Please review it and approve, return or reject." };
    case "APPROVED":
      return { subject: `${kind} approved — ready to arrange — ${who}`, badge: "Approved", tone: "green", headline: `${who}'s ${lower} is approved`, instruction: "Please arrange the requested services." };
    case "CLAIM_APPROVED":
      return { subject: `${kind} approved — awaiting your verification — ${who}`, badge: "Verify claim", tone: "orange", headline: `${who}'s ${lower} is approved`, instruction: "Please verify the claim and send it on to Finance." };
    case "RETURN_TO_ADMIN":
      return { subject: `${kind} sent back by Finance — ${who}`, badge: "Sent back", tone: "red", headline: `Finance has sent ${who}'s ${lower} back`, instruction: "Please review the claim and verify it again.", note: reason };
    case "REPORT_SUBMITTED":
      return { subject: `Travel report awaiting your approval — ${who}`, badge: "Approval needed", tone: "orange", headline: `${who} has submitted their travel report`, instruction: "Please review it and approve it, or send it back with a reason." };
    case "REPORT_APPROVED":
      return { subject: `Travel report approved — ready to settle — ${who}`, badge: "Report approved", tone: "blue", headline: `${who}'s travel report is approved`, instruction: "Please verify it and settle the claim." };
    case "RETURN_TO_OFFICIAL":
      return { subject: `Claim sent back by Finance — ${who}`, badge: "Sent back", tone: "red", headline: `Finance has sent ${who}'s claim back`, instruction: "Please review the settlement and finalize it again.", note: reason };
    case "TRANSFERRED_TO_FINANCE":
      return collect
        ? { subject: `Claim verified — amount to recover — ${who}`, badge: "With Finance", tone: "blue", headline: `${inr(ctx.amountInr)} to be recovered from ${who}`, instruction: "The claim is verified. Please recover the amount from the traveller." }
        : { subject: `Claim ready for reimbursement — ${who}`, badge: "With Finance", tone: "blue", headline: `${inr(ctx.amountInr)} payable to ${who}`, instruction: "The claim is verified. Please process the reimbursement." };
    case "RETURN":
      return { subject: `Your ${lower} was returned`, badge: "Returned", tone: "red", headline: `Your ${lower} needs changes`, instruction: "Please update it and submit it again.", note: reason };
    case "RETURN_REPORT":
      return { subject: "Your travel report was sent back", badge: "Sent back", tone: "red", headline: "Your travel report needs a fix", instruction: "Please correct it and submit it again.", note: reason };
    case "REJECTED":
      return { subject: `Your ${lower} was rejected`, badge: "Rejected", tone: "red", headline: `Your ${lower} was not approved`, instruction: "This request is closed.", note: reason };
    case "REIMBURSED":
      return { subject: `Your ${claim ? lower : "claim"} has been reimbursed`, badge: "Reimbursed", tone: "green", headline: `${inr(ctx.amountInr)} has been reimbursed`, instruction: "Your claim is settled and closed." };
    case "SETTLED":
      if (collect) {
        return { subject: `Your ${claim ? lower : "claim"} is settled`, badge: "Settled", tone: "green", headline: `Your repayment of ${inr(ctx.amountInr)} has been received`, instruction: "Your claim is settled and closed." };
      }
      return claim
        ? { subject: `Your ${lower} is settled`, badge: "Settled", tone: "green", headline: `Your ${lower} is settled`, instruction: "Nothing is due either way on this claim, so it is closed." }
        : { subject: "Your claim is settled", badge: "Settled", tone: "green", headline: "Your claim is settled", instruction: "Nothing is owed on this trip, so it is closed." };
    case "FLIGHT_OPTIONS_SENT": {
      const noun = optionsNoun(ctx);
      if (noun === "flight") {
        return { subject: "Flight options to choose from", badge: "Your pick needed", tone: "orange", headline: "The Travel Desk has sent you flight options", instruction: `Open your request, pick one flight for each direction and acknowledge it. ${ctx.optionCount ? `${ctx.optionCount} options are waiting. ` : ""}Fares are live and confirmed at booking.` };
      }
      const what = noun === "hotel" ? "one hotel rate for each stay" : "one flight for each direction and one hotel rate for each stay";
      const title = noun === "hotel" ? "Hotel options" : "Flight and hotel options";
      return { subject: `${title} to choose from`, badge: "Your pick needed", tone: "orange", headline: `The Travel Desk has sent you ${noun} options`, instruction: `Open your request, pick ${what}, and acknowledge once. ${ctx.optionCount ? `${ctx.optionCount} options are waiting. ` : ""}Fares are live and confirmed at booking.` };
    }
    case "FLIGHT_OPTIONS_ACKNOWLEDGED": {
      const noun = optionsNoun(ctx);
      if (noun === "flight") {
        return { subject: `Flight choice acknowledged — ${who}`, badge: "Ready to book", tone: "green", headline: `${who} has picked their flights`, instruction: "The picks are pre-filled on the flight lines. Book them, or book an alternative and record it.", note: (ctx.flightLines || []).join("\n"), noteLabel: "Picked" };
      }
      const picked = noun === "hotel" ? "their hotel" : "their flights and hotel";
      const lines = noun === "hotel" ? "hotel lines" : "flight and hotel lines";
      return { subject: `${noun === "hotel" ? "Hotel" : "Flight and hotel"} choice acknowledged — ${who}`, badge: "Ready to book", tone: "green", headline: `${who} has picked ${picked}`, instruction: `The picks are pre-filled on the ${lines}. Book them, or book an alternative and record it.`, note: (ctx.flightLines || []).join("\n"), noteLabel: "Picked" };
    }
    case "FLIGHT_BOOKING_DEVIATION": {
      const noun = optionsNoun(ctx);
      if (noun === "flight") {
        return { subject: "Your booked flight differs from your choice", badge: "Booking changed", tone: "orange", headline: "Your flight was booked differently from the one you picked", instruction: "The Travel Desk could not book exactly what you acknowledged. The booking is in the portal; contact the Desk if it does not work for you.", note: (ctx.flightLines || []).join("\n"), noteLabel: "What changed" };
      }
      const thing = noun === "hotel" ? "hotel" : "booking";
      return { subject: `Your booked ${thing} differs from your choice`, badge: "Booking changed", tone: "orange", headline: `Your ${thing} was booked differently from the one you picked`, instruction: "The Travel Desk could not book exactly what you acknowledged. The booking is in the portal; contact the Desk if it does not work for you.", note: (ctx.flightLines || []).join("\n"), noteLabel: "What changed" };
    }
    case "ARRANGED":
      return { subject: "Your travel has been arranged", badge: "Arranged", tone: "green", headline: "Your travel has been arranged", instruction: "After your trip, file your travel report in the portal." };
    case "CHANGE_RAISED": {
      const service = (ctx.change?.serviceLabel || "service").toLowerCase();
      const verb = ctx.change?.kind === "CANCEL" ? "cancel" : "rebook";
      return { subject: `Change requested — ${verb} ${service} — ${who}`, badge: "Change requested", tone: "orange", headline: `A request to ${verb} ${who}'s ${service}`, instruction: "Please make the change with the supplier, then mark the request done or declined in the portal.", note: reason };
    }
    case "CHANGE_RESOLVED": {
      const service = (ctx.change?.serviceLabel || "service").toLowerCase();
      const what = ctx.change?.kind === "CANCEL" ? "cancellation" : "rebooking";
      const note = ctx.change?.resolutionNote || "";
      return ctx.change?.outcome === "DECLINED"
        ? { subject: `Your ${service} ${what} request was declined`, badge: "Declined", tone: "red", headline: `Your ${service} ${what} was not made`, instruction: "Your existing booking stands. Contact the Travel Desk if you still need the change.", note, noteLabel: "Note" }
        : { subject: `Your ${service} ${what} is done`, badge: "Change done", tone: "green", headline: `Your ${service} ${what} is done`, instruction: "The Travel Desk has made the change. Your updated booking is in the portal.", note, noteLabel: "Note" };
    }
    case "FINANCE_ADJUSTED": {
      const a = ctx.adjustment;
      const disallowed = a?.kind === "DISALLOWED" || a?.kind === "ALL_DISALLOWED";
      const what = claim ? lower : "claim";
      const headline = a?.kind === "ALL_DISALLOWED"
        ? `Finance has disallowed every item on your ${what}`
        : disallowed
          ? `Finance has disallowed an item on your ${what}`
          : `Finance has reduced an amount on your ${what}`;
      const instruction = a?.closed
        ? "Nothing is now owed either way, so the claim is closed."
        : collect
          ? `${inr(ctx.amountInr)} is now to be recovered from you. Finance will record the repayment.`
          : `${inr(ctx.amountInr)} is now payable to you. You will be emailed when it is paid.`;
      return {
        subject: `Your ${what} payout was changed by Finance`,
        badge: disallowed ? "Item disallowed" : "Amount reduced",
        tone: "red",
        headline,
        instruction,
        note: reason,
      };
    }
    case "HARD_COPY_PENDING":
      return ctx.hardCopyStage === "ADMIN"
        ? { subject: "Your travel report is with Finance — hard copy pending", badge: "Hard copy pending", tone: "orange", headline: "Your travel report is with the Finance team", instruction: HARD_COPY_L2 }
        : { subject: "Travel report submitted — hard copy pending", badge: "Hard copy pending", tone: "orange", headline: "Your travel report has been submitted", instruction: HARD_COPY_L1 };
    case "REPORT_REMINDER": {
      const n = ctx.reminder?.count || 1;
      const day = fmtDate(ctx.reminder?.anchorDay);
      const ended = kind === FORM_LABEL.EVENT_REQUEST.kind ? "The event ended" : "The trip ended";
      const lead = n === 1 ? "Reminder" : n === 2 ? "Second reminder" : "Final reminder";
      return {
        subject: `${lead} — travel report ${n === 1 ? "due" : "overdue"} — ${who}`,
        badge: n === 1 ? "Report due" : lead,
        tone: n === 1 ? "orange" : "red",
        headline: `${who}'s travel report is still to be submitted`,
        instruction: ctx.reminder?.sentBack
          ? `It was sent back for a fix on ${day} and has not been submitted again. Please correct it and submit it in the portal.`
          : `${ended} on ${day} and the travel report has not been submitted. Please file it with its bills in the portal.`,
      };
    }
  }
}

/**
 * The band above the headline: the airport photo on positive events, a plain
 * CSTEP-blue band on corrective ones (returned, sent back, rejected, an
 * amount to recover). Everything else — awaiting a decision, a report in —
 * gets the photo.
 */
function bandFor(event: CstepNotifyEvent, ctx: CstepNotifyCtx): CstepEmailInput["band"] {
  if (["RETURN", "RETURN_REPORT", "RETURN_TO_OFFICIAL", "RETURN_TO_ADMIN", "REJECTED", "REPORT_REMINDER", "FINANCE_ADJUSTED", "HARD_COPY_PENDING", "FLIGHT_BOOKING_DEVIATION"].includes(event)) return "plain";
  if (event === "CHANGE_RESOLVED" && ctx.change?.outcome === "DECLINED") return "plain";
  if (event === "TRANSFERRED_TO_FINANCE" && ctx.direction === "COLLECT") return "plain";
  return "photo";
}

/**
 * Who "Dear …," addresses. The traveller's own emails use their name; every
 * other email is one render shared by all its recipients (several CSTEP
 * Admins, say), so it greets the role instead.
 */
const GREETING: Record<Role, string> = {
  OWNER: "",
  APPROVER: "Approver",
  OFFICIAL: "colleague",
  FINANCE: "Finance team",
  ADMIN: "CSTEP Admin",
  REMINDER: "colleague",
};

/** The "What happens next?" strip: the recipient's next steps after this email. */
function nextStepsFor(event: CstepNotifyEvent, claim: boolean, ctx: CstepNotifyCtx): CstepStep[] {
  const collect = ctx.direction === "COLLECT";
  switch (event) {
    case "SUBMITTED":
      return [
        { title: "Review", detail: "Open the request and check the details." },
        { title: "Decide", detail: "Approve it, return it with a reason, or reject it." },
        { title: "Traveller informed", detail: "The traveller is emailed your decision." },
      ];
    case "APPROVED":
      return [
        { title: "Arrange", detail: "Book the requested services." },
        { title: "Mark arranged", detail: "Record it in the portal." },
        { title: "Traveller informed", detail: "The traveller is emailed when it is arranged." },
      ];
    case "CLAIM_APPROVED":
    case "RETURN_TO_ADMIN":
      return [
        { title: "Verify", detail: "Check the claim and its bills in the portal." },
        { title: "Send to Finance", detail: "Or return it to the traveller with a reason." },
      ];
    case "REPORT_SUBMITTED":
      return [
        { title: "Review", detail: "Open the travel report and check its legs and bills." },
        { title: "Decide", detail: "Approve it on to the Travel Desk, or send it back with a reason." },
        { title: "Traveller informed", detail: "The traveller is emailed if it is sent back." },
      ];
    case "REPORT_APPROVED":
    case "RETURN_TO_OFFICIAL":
      return [
        { title: "Verify", detail: "Check the travel report and its bills." },
        { title: "Settle", detail: "Finalize the settlement; Finance is told if money moves." },
      ];
    case "TRANSFERRED_TO_FINANCE":
      return collect
        ? [
            { title: "Recover", detail: "Collect the amount from the traveller." },
            { title: "Record", detail: "Enter the receipt reference in the portal to close the claim." },
          ]
        : [
            { title: "Pay", detail: "Process the reimbursement to the traveller." },
            { title: "Record", detail: "Enter the payment reference in the portal to close the claim." },
          ];
    case "RETURN":
    case "RETURN_REPORT":
      return [
        { title: "Open", detail: `Open your ${event === "RETURN_REPORT" ? "travel report" : "request"} in the portal.` },
        { title: "Update", detail: "Make the changes the reason asks for." },
        { title: "Submit again", detail: "It goes back for review." },
      ];
    case "REJECTED":
      return [{ title: "Closed", detail: "No further action is possible on this request. File a new one if you still need it." }];
    case "FLIGHT_OPTIONS_SENT": {
      const noun = optionsNoun(ctx);
      const detail = noun === "flight" ? "Choose one flight for each direction." : noun === "hotel" ? "Choose one hotel rate for each stay." : "Choose one flight for each direction and one hotel rate for each stay.";
      return [
        { title: "Pick", detail },
        { title: "Acknowledge", detail: "The Travel Desk books once you acknowledge." },
      ];
    }
    case "FLIGHT_OPTIONS_ACKNOWLEDGED": {
      const noun = optionsNoun(ctx);
      const what = noun === "flight" ? "flights" : noun === "hotel" ? "hotel" : "flights and hotel";
      return [
        { title: "Book", detail: `Book the picked ${what}, or an alternative if they are gone.` },
        { title: "Mark arranged", detail: "Any difference from the pick is recorded and flagged." },
      ];
    }
    case "FLIGHT_BOOKING_DEVIATION": {
      const noun = optionsNoun(ctx);
      const what = noun === "flight" ? "flights" : noun === "hotel" ? "hotel" : "flights and hotel";
      return [{ title: "Check the booking", detail: `Open your request to see the booked ${what}.` }];
    }
    case "ARRANGED":
      return [
        { title: "Travel", detail: "Your bookings are in the portal." },
        { title: "File your report", detail: "After the trip, submit your travel report with bills." },
      ];
    case "REIMBURSED":
    case "SETTLED":
      if (ctx.hardCopyPending) return [{ title: "Submit the hard copy", detail: "Hand the paper copy of your travel report to the Finance team." }];
      return [{ title: "Nothing more to do", detail: `This ${claim ? "claim" : "trip's claim"} is settled and closed.` }];
    case "CHANGE_RAISED":
      return [
        { title: "Change the booking", detail: "Cancel or rebook it with the supplier." },
        { title: "Update the service", detail: "The service is open for editing in the portal while the request is open." },
        { title: "Resolve", detail: "Mark it done, or declined with a note; the traveller is emailed." },
      ];
    case "CHANGE_RESOLVED":
      return [{ title: "Check your booking", detail: "Open the request to see the service as it stands now." }];
    case "FINANCE_ADJUSTED":
      return ctx.adjustment?.closed
        ? [{ title: "Closed", detail: `Nothing more is due on this ${claim ? "claim" : "trip's claim"}. Open it to see what Finance changed.` }]
        : [
            { title: "Check", detail: "Open the request to see what Finance changed and why." },
            collect
              ? { title: "Repay", detail: "Finance records your repayment and closes the claim." }
              : { title: "Payment", detail: "Finance pays the revised amount; you are emailed when it is paid." },
          ];
    case "HARD_COPY_PENDING":
      return [
        { title: "Submit the hard copy", detail: `Hand the paper copy of your travel report to the ${ctx.hardCopyStage === "ADMIN" ? "Finance" : "Admin"} team.` },
        { title: "Recorded", detail: "The team marks it received in the portal." },
      ];
    case "REPORT_REMINDER":
      return [
        { title: "Open", detail: "Open the request in the portal and go to its travel report." },
        { title: "Add legs and bills", detail: "Record each leg of the trip with its bills." },
        { title: "Submit", detail: `It goes to the Manager for approval.${(ctx.reminder?.count || 1) < 3 ? " Reminders repeat weekly until it is submitted." : ""}` },
      ];
  }
}

export function renderCstepEmail(event: CstepNotifyEvent, request: any, traveller: any, ctx: CstepNotifyCtx, orgLabel = "CSTEP", contactEmail = "") {
  const org = orgLabel || "CSTEP";
  const who = [traveller?.firstName, traveller?.lastName].filter(Boolean).join(" ").trim() || "A traveller";
  const { kind, refLabel } = formLabel(request.formType);
  const claim = isClaimFormType(request.formType);
  const c = copyFor(event, who, kind, claim, ctx);

  const dates = [fmtDate(request.departureDate), fmtDate(request.returnDate)].filter(Boolean).join(" – ");
  const destination = destinationOf(request);
  const claimed = claim ? Number(request.claimTotals?.gross || 0) : 0;
  // Plain text: the layout escapes for the HTML part and reuses it for the text part.
  const facts: CstepFact[] = [
    { label: "Traveller", value: who },
    { label: "Request", value: kind },
    { label: request.formType === "EVENT_REQUEST" ? "Event" : "Purpose", value: request.purpose || "—" },
    // A claim has no destination of its own; its amount stands in.
    ...(claim ? (claimed ? [{ label: "Amount claimed", value: inr(claimed) }] : []) : [{ label: "Destination", value: destination || "—" }]),
    ...(dates ? [{ label: "Dates", value: dates }] : []),
    ...(request.claimReference ? [{ label: refLabel, value: String(request.claimReference) }] : []),
    ...(ctx.reference ? [{ label: "Payment reference", value: String(ctx.reference) }] : []),
    ...(ctx.adjustment
      ? [
          { label: "Changed", value: ctx.adjustment.item },
          {
            label: "Payout",
            value:
              `${inr(ctx.adjustment.beforeInr)}${ctx.adjustment.beforeDirection === "COLLECT" ? " to recover" : ""} → ` +
              `${inr(ctx.amountInr)}${ctx.direction === "COLLECT" && Number(ctx.amountInr) > 0 ? " to recover" : ""}`,
          },
        ]
      : []),
    ...(ctx.change
      ? [
          { label: "Change", value: `${ctx.change.kind === "CANCEL" ? "Cancel" : "Rebook"} — ${ctx.change.serviceLabel}` },
          { label: "Details", value: ctx.change.details || "—" },
        ]
      : []),
  ];
  const href = `${frontendBaseUrl()}/cstep/requests/${String(request._id)}`;
  const role = RECIPIENT[event];
  // P3 L3 — appended to the closing mail, never a mail of its own. It takes
  // the note box: neither closing event carries a reason.
  const note = c.note
    ? { label: c.noteLabel || "Reason", text: c.note }
    : ctx.hardCopyPending && (event === "REIMBURSED" || event === "SETTLED")
      ? { label: "Hard copy pending", text: HARD_COPY_L3 }
      : undefined;

  const { html, text } = renderCstepEmailLayout({
    title: c.subject,
    preheader: c.instruction,
    band: bandFor(event, ctx),
    hero: { badge: c.badge, tone: c.tone, headline: c.headline },
    greeting: role === "OWNER" ? (who === "A traveller" ? "traveller" : who) : GREETING[role],
    intro: c.instruction,
    facts,
    note,
    cta: { label: "Open request", href },
    nextSteps: nextStepsFor(event, claim, ctx),
    contactEmail,
  });
  return { subject: `[${org}] ${c.subject}`, html, text };
}

/* ───────────────────────── entry point ───────────────────────── */

export async function notifyCstep(event: CstepNotifyEvent, request: any, ctx: CstepNotifyCtx): Promise<CstepNotifyResult> {
  const skip = (reason: string): CstepNotifyResult => {
    logger.info("[CSTEP notify] skipped", { event, requestId: String(request?._id || ""), reason });
    return { status: "SKIPPED", reason };
  };
  try {
    if (!cstepNotificationsEnabled()) return skip("CSTEP_NOTIFICATIONS_ENABLED is off");
    if (DISABLE_EMAILS) return skip("emails disabled");
    if (!request?._id || !request?.workspaceId || !ctx?.logEntryId) return skip("missing request or log entry");

    const ws: any = await CustomerWorkspace.findById(request.workspaceId)
      .select("config.features.cstepEnabled companyName name")
      .lean();
    if (ws?.config?.features?.cstepEnabled !== true) return skip("workspace is not cstepEnabled");

    const transport = await resolveCstepTransport(request.workspaceId);
    if (transport.ok === false) return skip(transport.reason);

    const traveller: any = await TravellerProfile.findOne({
      _id: request.travelerProfileId,
      workspaceId: request.workspaceId,
    })
      .select("firstName lastName email claimedBy tourApproverId officialUserId financeUserId")
      .lean();

    const role = RECIPIENT[event];
    const recipients = await resolveRecipients(role, traveller, request, transport.settings, ctx);
    if (!recipients.length) return skip(`no ${role.toLowerCase()} email mapped`);

    const { subject, html, text } = renderCstepEmail(event, request, traveller, ctx, transport.orgLabel, transport.contactEmail);
    const queued: Array<{ recipient: string; id: string; status: string }> = [];
    for (const recipient of recipients) {
      let claim: any;
      try {
        claim = await CstepNotification.create({
          workspaceId: request.workspaceId,
          requestId: request._id,
          logEntryId: ctx.logEntryId,
          event,
          recipient,
        });
      } catch (err: any) {
        if (err?.code === 11000) {
          logger.info("[CSTEP notify] skipped", { event, requestId: String(request._id), reason: `already notified ${recipient} for this log entry` });
          continue;
        }
        throw err;
      }

      const r = await enqueueEmail({
        event: `cstep_${event.toLowerCase()}`,
        kind: "NOTIFICATIONS",
        transport: "CSTEP",
        workspaceId: request.workspaceId,
        from: transport.from,
        replyTo: transport.replyTo,
        to: [recipient],
        subject,
        html,
        text,
        requestId: request._id,
        caseCode: request.claimReference || "",
        customerName: ws?.companyName || ws?.name || "",
        onSent: null,
        onFailed: null,
      });
      await CstepNotification.updateOne(
        { _id: claim._id, workspaceId: request.workspaceId },
        { $set: { status: r.status, outboxId: new mongoose.Types.ObjectId(r.id) } },
      );
      queued.push({ recipient, id: r.id, status: r.status });
    }
    if (!queued.length) return skip(`already notified ${recipients.join(", ")} for this log entry`);
    return {
      status: "QUEUED",
      recipient: queued[0].recipient,
      recipients: queued.map((q) => q.recipient),
      outboxId: queued[0].id,
      outboxStatus: queued[0].status,
    };
  } catch (err: any) {
    logger.error("[CSTEP notify] failed", { event, requestId: String(request?._id || ""), error: err?.message });
    return { status: "SKIPPED", reason: `error: ${err?.message}` };
  }
}
