// apps/backend/src/services/travellerAutoCapture.ts
//
// Phase 4 of Traveller Profiles. Called from
// POST /workspace/travellers/auto-capture at passenger/guest-step submit (see
// routes/workspace.travellers.ts) for both flights (SBTPassengers.tsx) and
// hotels (SBTHotelGuests.tsx), NOT after ticketing/booking — a completed trip
// is no longer required. The checkbox that gates this promises "save for
// next time," not "save if this booking completes," and the SBT session's
// ~13min TTL makes losing entered data (not a stray profile) the worse
// failure mode. Accepted trade-off: a passenger from an abandoned booking
// can persist — it's editable/deletable in Travellers. Runs each submitted
// passenger through the SAME dedup rule bulk import uses
// (utils/travellerMatch.ts) — no second implementation of "does this match
// an existing profile":
//   - Tier 1 (email) or Tier 2 (name + DOB, past the conflict guard) →
//     link to the existing profile and apply any changed fields.
//   - Anything weaker → create a new profile, source: "BOOKING_AUTOCAPTURE".
//
// "Left unmodified" detection: there is no client-side "was this selected
// from the typeahead" flag to trust — the frontend never marks a passenger
// as linked, and a spoofed/buggy flag would defeat the point. Instead this
// re-discovers the match independently and applies the same
// non-blank-only field rule bulk import uses (applyTravellerFields), then
// checks the Mongoose document's own dirty-tracking (doc.isModified()).
// Mongoose's schema-level setters (trim/lowercase) already run before that
// comparison, so re-submitting a value unchanged — including one that only
// differs by stray whitespace — never marks the document modified, and the
// write is skipped entirely. This also correctly handles a passenger typed
// fresh (never touched the typeahead) whose details happen to already
// match a stored profile exactly: same outcome, no write, no special case
// needed for "was it selected."
//
// Never lets a capture failure affect passenger-step navigation: the route
// handler fires this without awaiting it (see workspace.travellers.ts), and
// every passenger is captured inside its own try/catch so one bad row can't
// stop the rest.
import TravellerProfile from "../models/TravellerProfile.js";
import { findMatchingTraveller, applyTravellerFields, type TravellerFieldCandidate } from "../utils/travellerMatch.js";
import { assignNewProfileTravellerId } from "../utils/travelerId.js";
import { sbtLogger } from "../utils/logger.js";
import { isMaskedIdentityValue } from "../utils/piiMask.js";

export interface BookingPassengerForCapture {
  Title?: string;
  FirstName?: string;
  MiddleName?: string;
  LastName?: string;
  DateOfBirth?: string; // TBO ISO, e.g. "1990-01-01T00:00:00"
  Gender?: number; // 1 male, 2 female (SBTPassengers.tsx / SBTReview.tsx convention)
  Nationality?: string;
  PassportNo?: string;
  PassportExpiry?: string;
  PassportIssueCountryCode?: string;
  PassportIssueDate?: string;
  ContactNo?: string;
  Email?: string;
  // Explicit opt-IN, set by SBTPassengers.tsx's checkbox — default OFF, the
  // user must actively tick it. Explicit `!== true` (not falsy-check-the-
  // other-way) so an absent field — an old cached frontend bundle that
  // predates the checkbox, or any other caller that doesn't send it — fails
  // CLOSED: no capture, rather than assuming consent that was never given.
  // This is the inverse of the field's original design (used to default
  // capture ON, skip only on explicit false) — flipped because capture no
  // longer requires a completed ticket as evidence the person really
  // travelled; without that evidence, defaulting on would leave a profile
  // behind for every abandoned booking. Linked passengers (selected via the
  // typeahead) are exempt from this gate entirely — SBTPassengers.tsx sets
  // this true automatically when linking, since that sync is a different,
  // still-unconditional feature (see the linked-edit note in
  // SBTPassengers.tsx), not the one this flag is opting into.
  SaveToTravellers?: boolean;
}

// TBO dates arrive as "YYYY-MM-DDT00:00:00" — keep only the date part, per
// the plain-date-string convention already used for TravellerProfile
// (never a Date/datetime — see the timezone-shift history noted on the
// schema).
function tboDateOnly(v?: string): string | undefined {
  if (!v) return undefined;
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : undefined;
}

function toCandidate(p: BookingPassengerForCapture): TravellerFieldCandidate & { _firstName: string; _lastName: string } {
  // A masked passport number (utils/piiMask.ts) is one the booker was shown,
  // not one they know: never captured, never matched, never saved.
  const passportNo = isMaskedIdentityValue(p.PassportNo) ? undefined : p.PassportNo;
  return {
    _firstName: String(p.FirstName || "").trim(),
    _lastName: String(p.LastName || "").trim(),
    title: p.Title,
    firstName: p.FirstName,
    middleName: p.MiddleName,
    lastName: p.LastName,
    gender: p.Gender === 2 ? "Female" : p.Gender === 1 ? "Male" : undefined,
    dob: tboDateOnly(p.DateOfBirth),
    nationality: p.Nationality,
    passportNo,
    passportExpiry: tboDateOnly(p.PassportExpiry),
    passportIssueCountry: p.PassportIssueCountryCode,
    passportIssueDate: tboDateOnly(p.PassportIssueDate),
    mobile: p.ContactNo,
    email: p.Email,
  };
}

export async function autoCaptureTravellersFromBooking(params: {
  workspaceId: any;
  customerId: any;
  createdBy: string;
  passengers: BookingPassengerForCapture[] | undefined | null;
  // CSTEP workspace (resolved by the route): a new profile is created with a
  // BLANK travelerId instead of a minted <CODE>-NNN — there the id is the
  // employee id, which only an admin can assign. Absent → minted, as before.
  cstep?: boolean;
}): Promise<void> {
  const { workspaceId, customerId, createdBy, passengers } = params;
  if (!workspaceId || !Array.isArray(passengers) || !passengers.length) return;

  for (const raw of passengers) {
    try {
      // Explicit opt-in — checked once, before any lookup, so a passenger
      // who never ticked the box is never matched against (and never
      // silently updates) an existing profile either. See
      // BookingPassengerForCapture.SaveToTravellers.
      if (raw.SaveToTravellers !== true) continue;

      const candidate = toCandidate(raw);
      if (!candidate._firstName || !candidate._lastName) continue; // shouldn't happen — form requires these

      const match = await findMatchingTraveller(workspaceId, {
        email: candidate.email,
        firstName: candidate._firstName,
        lastName: candidate._lastName,
        dob: candidate.dob,
        nationality: candidate.nationality,
        passportIssueCountry: candidate.passportIssueCountry,
      });

      if (match) {
        const doc: any = match.profile;
        applyTravellerFields(doc, candidate);
        if (doc.isModified()) {
          await doc.save();
          sbtLogger.info("[auto-capture] updated traveller profile", { travelerId: doc.travelerId, tier: match.tier });
        }
        // else: matched (whether selected from the typeahead or typed
        // fresh) with no field actually different — nothing to write.
        continue;
      }

      // Non-CSTEP: one id per person — the member's (same email, same company)
      // else the company's next number — and the member link (utils/travelerId.ts).
      const assign = () => assignNewProfileTravellerId({ workspaceId, customerId, email: candidate.email });
      let travelerId = "";
      let linkedMemberId: any = null;
      if (!params.cstep) ({ travelerId, linkedMemberId } = await assign());
      const doc: any = {
        workspaceId,
        travelerId,
        ...(linkedMemberId ? { linkedMemberId } : {}),
        title: candidate.title || undefined,
        firstName: candidate._firstName,
        middleName: candidate.middleName || undefined,
        lastName: candidate._lastName,
        gender: candidate.gender || undefined,
        dob: candidate.dob || undefined,
        nationality: candidate.nationality || undefined,
        passportNo: candidate.passportNo || undefined,
        passportExpiry: candidate.passportExpiry || undefined,
        passportIssueCountry: candidate.passportIssueCountry || undefined,
        passportIssueDate: candidate.passportIssueDate || undefined,
        mobile: candidate.mobile || undefined,
        email: candidate.email || undefined,
        frequentFlyer: [],
        createdBy,
        source: "BOOKING_AUTOCAPTURE",
      };
      let created: any;
      try {
        created = await TravellerProfile.create(doc);
      } catch (err: any) {
        if (params.cstep || err?.code !== 11000) throw err;
        doc.travelerId = (await assign()).travelerId; // taken meanwhile: the next free id
        created = await TravellerProfile.create(doc);
      }
      sbtLogger.info("[auto-capture] created traveller profile", { travelerId: created.travelerId });
    } catch (err: any) {
      // One bad passenger must never stop capture for the rest of the
      // booking, and must never be allowed to matter to the caller — the
      // ticket has already been issued and responded to the client by the
      // time this function is even invoked (see sbt.flights.ts).
      sbtLogger.warn("[auto-capture] failed for one passenger — skipping", { error: err?.message });
    }
  }
}
