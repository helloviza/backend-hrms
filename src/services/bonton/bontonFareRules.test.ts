// Layouts as Bonton sent them live (tags and wording); the fares are examples.
import { describe, it, expect } from "vitest";
import { parseBontonFareRules, noRuleKind } from "./bontonFareRules.js";

const tr = (...c: string[]) => `<tr>${c.map((x) => `<td style="padding:4px">${x}</td>`).join("")}</tr>`;
const table = (...r: string[]) => `<table class="t"><tbody>${r.join("")}</tbody></table>`;
const short = (html: string) => parseBontonFareRules(html, "DEL-BOM").map((r) => `${r.Type} ${r.From}-${r.To} ${r.Unit} = ${r.Details}`.replace(/\s+/g, " "));

const amounts = (a: string, b: string, c = "4059", r = "3060") =>
  table(tr("<b>Cancellation</b>"), tr("", "Amount"), tr(`Cancel before hours: ${a}`, c), tr(`Cancel within and before: ${b}`, "5059"))
  + table(tr("<b>Reschedule</b>"), tr("", "Amount"), tr(`Reschedule before: ${a}`, r), tr(`Reschedule within and before: ${b}`, "3560"))
  + table(tr("<b>Baggage</b>"), tr("Cabin Baggage: 7KG"), tr("Checkin Baggage: 15KG"));
const policy = (title: string, cols: string[], ...rows: string[]) => table(tr("", table(tr(`<b>${title}</b>`), tr(...cols))), ...rows);
const COLS = ["Policy", "Amount/Percentage"];
const percent = (...rows: string[]) => policy("Cancellation Charges", COLS, ...rows) + "<br/>" + policy("Reschedule Charges", COLS, ...rows)
  + "<br/>" + policy("Baggage", ["Check In Baggage", "Hand Baggage"], tr("<b>Adult</b>", "15 KG", "7 KG"));
const text = (cancel: string, change: string) => "<h3>Fare Rules Normal</h3>" + table(
  "<tr><th>Type</th><th>Cancellation Fee</th><th>Date Changes Fee</th><th>No Show</th><th>Seat Chargeable</th><th>Meal Chargeable</th></tr>",
  tr("All", cancel, change, "Non-refundable", "Chargeable", "NA"));
const INDIGO = "INR 4999 + INR 100 + 18% Gst<br>Cancellation permitted 04 Hrs before scheduled departure<br>Within 04-26 hrs Rs 4999 + 100 + 18% Gst<br>Before 26 hrs Rs 3999+100 + 18% Gst";

describe("Bonton fare rules → flat rules", () => {
  it("amount per time window", () => {
    expect(short(amounts("72HRS", "72HRS-4HRS"))).toEqual([
      "Cancellation 72- Hours = INR 4,059", "Cancellation 4-72 Hours = INR 5,059",
      "Reissue 72- Hours = INR 3,060", "Reissue 4-72 Hours = INR 3,560"]);
    expect(parseBontonFareRules(amounts("72HRS", "72HRS-4HRS"), "DEL-BOM")[0].JourneyPoints).toBe("DEL-BOM");
  });
  it("Anytime: no window, the same charge listed once", () => {
    expect(short(amounts("Anytime", "Anytime", "5059", "3560"))).toEqual(["Cancellation - = INR 5,059", "Reissue - = INR 3,560"]);
  });
  it("percentage policy: the adult row; baggage never read as a charge", () => {
    expect(short(percent(tr("<b>Adult</b>", "0 Day - 365 Day", "100 Percentage - Per Passenger"), tr("<b>Child</b>", "0 Day - 365 Day", "50 Percentage - Per Passenger"))))
      .toEqual(["Cancellation - = 100% of fare", "Reissue - = 100% of fare"]);
  });
  it("policy rows in hours up to 365 days", () => {
    const rows = [tr("<b>Adult</b>", "0 Hr - 2 Hr", "100 Percentage - Per Passenger"), tr("", "2 Hr - 72 Hr", "4200 Amount - Per Passenger"), tr("", "72 Hr - 365 Day", "3675 Amount - Per Passenger")];
    expect(short(policy("Cancellation Charges", COLS, ...rows))).toEqual([
      "Cancellation 0-2 Hours = 100% of fare", "Cancellation 2-72 Hours = INR 4,200", "Cancellation 72- Hours = INR 3,675"]);
  });
  it("policy table without rows: nothing", () => expect(short(percent())).toEqual([]));
  it("free-text row: airline and agency amounts added, GST kept, windows read", () => {
    expect(short(text(INDIGO, "INR 2999+ INR 100 + 18% Gst<br>Change permitted 04 Hrs before scheduled departure"))).toEqual([
      "Cancellation 4-26 Hours = INR 5,099 + 18% GST", "Cancellation 26- Hours = INR 4,099 + 18% GST",
      "Reissue 4- Hours = INR 3,099 + 18% GST"]);
  });
  it("free text: Non-refundable", () => expect(short(text("Non-refundable", "Non-refundable"))[0]).toBe("Cancellation - = Non-refundable"));
  it("the whole reply is \"Non Refundable\"", () => expect(short(" <p>Non Refundable</p>")).toEqual(["Cancellation - = Non Refundable"]));
  it("not understood: no charge at all for that kind, never a guess", () => {
    expect(short("")).toEqual([]);
    expect(short("<p>Cancellation as per airline, INR 500 may apply</p>")).toEqual([]);
    expect(short(amounts("72HRS", "72HRS-4HRS", "as applicable")).every((r) => r.startsWith("Reissue"))).toBe(true);
    expect(short(text(`${INDIGO}<br>Between 2 to 4 hrs Rs 7000`, "ask airline"))).toEqual([]);
  });
});

// Texts as logged live (Dec 2026, "[bonton] fare rules not understood"), tags stripped.
const BANDED_6E = " NO SHOW If Cancelled within 5 hrs of scheduled departure only statutory taxes will be Refunded. Before 0 hrs To 5 hrs DATE CHANGE 3667 INR + Fare Difference if any Before 5 hrs To 8760 hrs CANCELLATION 5167 INR Before 5 hrs To 74 hrs 4467 INR Before 74 hrs To 8760 hrs ";
const BANDED_AI = " DATE CHANGE - Non Changeable Before 0 hrs To 2 hrs 3668 INR Before 2 hrs To 8760 hrs CANCELLATION - Not Refundable Before 0 hrs To 2 hrs 5168 INR Before 2 hrs To 8760 hrs ";
const INDIGO_LISTS = " Cancellation Reissue INR 4999 from 3 HOURS To 1 DAYS before dept INR 4999 from 1 DAYS To 3 DAYS before dept INR 4299 from 3 DAYS & above before dept INR 3499 from 3 HOURS To 3 DAYS before dept INR 3499 from 3 DAYS & above before dept The FareBasisCode is: RCIP ";

describe("layouts read from the reply's text (Dec 2026 logs)", () => {
  it("charge before its window; NO SHOW left out; 8760 hrs = no upper end", () => {
    expect(short(BANDED_6E)).toEqual([
      "Cancellation 5-74 Hours = INR 5,167", "Cancellation 74- Hours = INR 4,467",
      "Reissue 5- Hours = INR 3,667 + fare difference"]);
  });
  it("the same layout inside table cells reads the same", () => {
    const html = table(tr("NO SHOW", "If Cancelled within 5 hrs of scheduled departure only statutory taxes will be Refunded.", "Before 0 hrs To 5 hrs"),
      tr("DATE CHANGE", "3667 INR + Fare Difference if any", "Before 5 hrs To 8760 hrs"),
      tr("CANCELLATION", "5167 INR", "Before 5 hrs To 74 hrs"), tr("", "4467 INR", "Before 74 hrs To 8760 hrs"));
    expect(short(html)).toEqual(short(BANDED_6E));
  });
  it("\"- Not Refundable\" / \"- Non Changeable\" bands", () => {
    expect(short(BANDED_AI)).toEqual([
      "Cancellation 0-2 Hours = Not Refundable", "Cancellation 2- Hours = INR 5,168",
      "Reissue 0-2 Hours = Non Changeable", "Reissue 2- Hours = INR 3,668"]);
  });
  it("a kind cut short or with words left over is not read; the other kind still is", () => {
    const cut = " DATE CHANGE 467 INR + Fare Difference if any Before 4 hrs To 76 hrs - + Fare Difference if any Before 76 hrs To 8760 hrs CANCELLATION 967 INR Before 5 hrs To 26 hrs 667 INR Before 2";
    expect(short(cut)).toEqual(["Reissue 4-76 Hours = INR 467 + fare difference", "Reissue 76- Hours = Fare difference only"]);
    const vague = " DATE CHANGE 1268 INR + Difference in Fare + Taxes Before 4 hrs To 8760 hrs CANCELLATION - Refundable subject to cancellation penalty__nls__Please Note: Fare rules are subject to change without any notice Before 4 hrs To 8760 hrs";
    expect(short(vague)).toEqual(["Reissue 4- Hours = INR 1,268 + fare difference"]);
  });
  it("one kind listed twice with different charges (two sectors): not guessed", () => {
    expect(short(`${BANDED_6E} CANCELLATION 3000 INR Before 5 hrs To 8760 hrs`).filter((r) => r.startsWith("Cancellation"))).toEqual([]);
  });
  it("IndiGo's two lists: cancellation, then reissue; hours-to-days read in hours", () => {
    expect(short(INDIGO_LISTS)).toEqual([
      "Cancellation 3-24 Hours = INR 4,999", "Cancellation 1-3 Days = INR 4,999", "Cancellation 3- Days = INR 4,299",
      "Reissue 3-72 Hours = INR 3,499", "Reissue 3- Days = INR 3,499"]);
  });
  it("IndiGo lists: one list only, or other words in it → nothing", () => {
    expect(short(" Cancellation Reissue INR 4999 from 3 HOURS To 1 DAYS before dept INR 4299 from 3 DAYS & above before dept")).toEqual([]);
    expect(short(INDIGO_LISTS.replace("The FareBasisCode", "Plus INR 500 agency fee. The FareBasisCode"))).toEqual([]);
  });
  it("policy \"0 Hr - 365 Day\" = any time (6E 100% fares)", () => {
    expect(short(policy("Cancellation Charges", COLS, tr("<b>Adult</b>", "0 Hr - 365 Day", "100 Percentage - Per Passenger"))))
      .toEqual(["Cancellation - = 100% of fare"]);
  });
  it("short replies that say it plainly, with no figure", () => {
    expect(short(" FlyMeOut Inventory Rules: Non-Refundable, Non-Changeable as per Series Fare policy. ")).toEqual(["Cancellation - = Non-refundable", "Reissue - = Non-changeable"]);
    expect(short(" Special Non refundable fares / No show No Refund")).toEqual(["Cancellation - = Non-refundable"]);
    expect(short(" Cancellations: Feel free to connect us for minimum applicable charges for all feasible cancelations. ")).toEqual([]);
  });
  it("why no rule, for the log", () => {
    expect(noRuleKind("Response is null. Flight not found")).toBe("error_reply");
    expect(noRuleKind("")).toBe("error_reply");
    expect(noRuleKind('{"data":" 6E:DEL-BOM The FareBasisCode is: RCIP ","long_fare_rules_available":false}')).toBe("no_figures");
    expect(noRuleKind(" Cancellation Charges Policy Amount/Percentage Reschedule Charges Policy Amount/Percentage Baggage Check In Baggage Hand Baggage Adult 15 Kg 7 Kg ")).toBe("no_figures");
    expect(noRuleKind(" Cancellation fee INR 3500 within 2 hrs, ask the airline")).toBe("unread");
  });
});
