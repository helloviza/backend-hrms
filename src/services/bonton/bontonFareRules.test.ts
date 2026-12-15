// Layouts as Bonton sent them live (tags and wording); the fares are examples.
import { describe, it, expect } from "vitest";
import { parseBontonFareRules } from "./bontonFareRules.js";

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
