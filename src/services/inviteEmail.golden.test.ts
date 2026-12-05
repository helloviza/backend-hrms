// Golden file for the ONE invite email (services/inviteEmail.ts, audit §23.1).
// Pure rendering: fixed context, link and dates, no database. Re-record only
// on purpose: UPDATE_GOLDEN=1 vitest run src/services/inviteEmail.golden.test.ts
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.MAIL_FROM_ONBOARDING = "Plumtrips Onboarding <onboarding@plumtrips.com>";
delete process.env.SMTP_FROM;
delete process.env.EMAIL_ASSET_BASE; // images from the production asset base

const { buildInviteEmail, inviteRoleCopy, shortClientName } = await import("./inviteEmail.js");
const { BRAND_EMAIL_ASSETS } = await import("./emailLayout.js");

const GOLDEN = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "inviteEmail.golden.json");
const EXPIRES = new Date("2026-12-13T10:00:00.000Z");
const statusNeo = {
  clientName: "StatusNeo",
  cstep: false,
  inviterName: "Wanda Leader",
  replyTo: "wl.leader@statusneo.example",
  replyToName: "Wanda Leader",
};

const cases: Record<string, Parameters<typeof buildInviteEmail>[0]> = {
  "statusneo requester (User Creation)": {
    ctx: statusNeo, inviteeName: "Riya Requester", role: "REQUESTER",
    url: "https://plumbox.plumtrips.com/reset-password?token=T1", expiresAt: EXPIRES, action: "SET_PASSWORD",
  },
  "statusneo approver (Permissions invite, no name saved)": {
    ctx: statusNeo, inviteeName: "", role: "APPROVER",
    url: "https://plumbox.plumtrips.com/reset-password?token=T2", expiresAt: EXPIRES, action: "SET_PASSWORD",
  },
  "statusneo workspace leader (reinvite by Plumtrips staff, no other leader)": {
    ctx: { ...statusNeo, inviterName: "", replyTo: "", replyToName: "" }, // staff are never named
    inviteeName: "Wanda Leader", role: "WORKSPACE_LEADER",
    url: "https://plumbox.plumtrips.com/reset-password?token=T3", expiresAt: EXPIRES, action: "SET_PASSWORD",
  },
  "normal workspace, Team tab (/join), EMPLOYEE": {
    ctx: { clientName: "Acme Corp", cstep: false, inviterName: "Ann Admin", replyTo: "", replyToName: "" },
    inviteeName: "Tom Teamtab", role: "EMPLOYEE",
    url: "https://plumbox.plumtrips.com/join?token=T4", expiresAt: EXPIRES, action: "JOIN",
  },
};

describe("invite email golden", () => {
  it("renders exactly the recorded emails", () => {
    const got: Record<string, any> = {};
    for (const [k, c] of Object.entries(cases)) got[k] = buildInviteEmail(c);
    if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(GOLDEN, JSON.stringify(got, null, 2) + "\n");
    const want = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    expect(got).toEqual(want);
  });

  it("never greets 'there', always names client and role, and the From is our address", () => {
    for (const c of Object.values(cases)) {
      const m = buildInviteEmail(c);
      expect(m.html).not.toMatch(/Hi there/);
      expect(m.text).not.toMatch(/Hi there/);
      expect(m.subject).toBe(`${c.ctx.clientName} invited you to Plumtrips`);
      expect(m.from).toBe(`"${c.ctx.clientName} via Plumtrips" <onboarding@plumtrips.com>`);
      expect(m.html).toContain(c.url);
      expect(m.text).toContain(c.url);
      expect(m.html).not.toMatch(/HRMS/);
    }
  });

  it("a workflow sender name replaces '<Client> via Plumtrips'; the address stays ours", () => {
    const m = buildInviteEmail({ ...cases["statusneo requester (User Creation)"], ctx: { ...statusNeo, senderName: 'StatusNeo "Travel" via Plumtrips' } });
    expect(m.from).toBe('"StatusNeo Travel via Plumtrips" <onboarding@plumtrips.com>');
    expect(m.subject).toBe("StatusNeo invited you to Plumtrips");
  });

  it("the branded layout: email-safe, and everything that matters is live text", () => {
    for (const c of Object.values(cases)) {
      const m = buildInviteEmail(c);
      // 600px tables, Outlook VML button + ghost table, no SVG / background images / web fonts.
      expect(m.html).toContain('class="container" width="600"');
      expect(m.html).toMatch(/<v:roundrect[^>]*href="/);
      expect(m.html).not.toMatch(/<svg|\.svg|background(-image)?\s*:\s*url\(|@font-face|fonts\.googleapis|----_NmP|Part_1|Crafted for/i);
      // Every image: an asset from the shared base, with width, height and alt.
      for (const tag of m.html.match(/<img\b[^>]*>/g) || []) {
        expect(tag).toMatch(/src="https:\/\/plumbox\.plumtrips\.com\/email-assets\/inv-[a-z-]+\.(png|jpg)"/);
        expect(tag).toMatch(/\swidth="\d+"/);
        expect(tag).toMatch(/\sheight="\d+"/);
        expect(tag).toMatch(/\salt="/);
      }
      // Live text: tag, heading, button, strip, link box, footer.
      expect(m.html).toContain("Workspace invitation");
      expect(m.html).toContain("You&#39;ve been invited to<br />join a travel workspace");
      expect(m.text.startsWith("You've been invited to join a travel workspace\n\n")).toBe(true);
      expect(m.html).toContain("Visas&nbsp;<span");
      expect(m.html).toContain('bgcolor="#eef3f9"'); // ice-blue footer
      expect(m.html).toContain(c.action === "JOIN" ? "Accept invitation" : "Set your password");
      expect(m.html).toContain(`>${c.ctx.clientName}</div>`);
      expect(m.html).toContain(">13 December 2026</div>");
      expect(m.html).toContain("Button not working? Copy and paste this link into your browser:");
      expect(m.html.match(/<a href=/g)).toHaveLength(2); // the button + the link box
      expect(m.html).toContain(`Sent by Plumtrips for ${c.ctx.clientName}.`);
      expect(m.html).not.toMatch(/helloviza\.com/);
    }
  });

  it("feature tiles follow the role", () => {
    const titles = (c: (typeof cases)[string]) => [...buildInviteEmail(c).html.matchAll(/font-size:15px;line-height:20px;font-weight:bold;color:#0f2a4a;">([^<]+)</g)].map((x) => x[1]);
    expect(titles(cases["statusneo requester (User Creation)"])).toEqual(["Raise requests", "Track approvals", "Your bookings", "Trip history"]);
    expect(titles(cases["statusneo approver (Permissions invite, no name saved)"])).toEqual(["Approval inbox", "Full details", "Approve or decline", "Your decisions"]);
    expect(titles(cases["statusneo workspace leader (reinvite by Plumtrips staff, no other leader)"])).toEqual(["Invite your team", "Team approvals", "Traveller profiles", "Travel overview"]);
  });

  it("every image the layout can use is committed, at 2x, under 120 KB", async () => {
    const sharp = (await import("sharp")).default;
    const dir = path.resolve(path.dirname(GOLDEN), "../../../frontend/public/email-assets");
    for (const file of BRAND_EMAIL_ASSETS) {
      const p = path.join(dir, file);
      expect(fs.existsSync(p), file).toBe(true);
      expect(fs.statSync(p).size, file).toBeLessThan(120 * 1024);
    }
    for (const c of Object.values(cases)) {
      for (const tag of buildInviteEmail(c).html.match(/<img\b[^>]*>/g) || []) {
        const file = path.basename(tag.match(/src="([^"]+)"/)![1]);
        expect(BRAND_EMAIL_ASSETS).toContain(file);
        const meta = await sharp(path.join(dir, file)).metadata();
        expect(meta.width, file).toBe(2 * Number(tag.match(/\swidth="(\d+)"/)![1]));
      }
    }
  });

  it("the strip names the role as a label", () => {
    expect(buildInviteEmail(cases["statusneo requester (User Creation)"]).html).toContain(">Requester</div>");
    expect(buildInviteEmail(cases["statusneo approver (Permissions invite, no name saved)"]).html).toContain(">Approver</div>");
    expect(buildInviteEmail(cases["statusneo workspace leader (reinvite by Plumtrips staff, no other leader)"]).html).toContain(">Workspace Leader</div>");
  });

  it("the role is named once, in plain words; a client inviter is named, Plumtrips staff never", () => {
    const sentence = (k: string) => buildInviteEmail(cases[k]).text.split("\n\n").find((l) => /has added you|You've been added/.test(l));
    expect(sentence("statusneo requester (User Creation)")).toBe("Wanda Leader has added you as a requester, so you can raise travel requests and track them through approval and booking.");
    expect(sentence("statusneo approver (Permissions invite, no name saved)")).toBe("Wanda Leader has added you as an approver, so you can review and approve your team's travel requests.");
    expect(sentence("statusneo workspace leader (reinvite by Plumtrips staff, no other leader)")).toBe("You've been added as a Workspace Leader, so you can manage your company's travel workspace and approvals.");
    for (const c of Object.values(cases)) {
      const m = buildInviteEmail(c);
      // The sentence names the role once (the strip then shows it as a label).
      const line = m.text.split("\n\n").find((l) => /has added you|You've been added/.test(l)) || "";
      expect((line.match(/requester|approver|Workspace Leader|employee/g) || []).length).toBe(1);
      expect(m.html).not.toMatch(/at Plumtrips has/);
    }
  });

  it("the footer names who a reply reaches, only when there is a reply-to", () => {
    expect(buildInviteEmail(cases["statusneo requester (User Creation)"]).text).toContain("Sent by Plumtrips for StatusNeo. Reply to this email to reach Wanda Leader.");
    const wl = buildInviteEmail(cases["statusneo workspace leader (reinvite by Plumtrips staff, no other leader)"]).text;
    expect(wl).toContain("Sent by Plumtrips for StatusNeo.");
    expect(wl).not.toContain("Reply to this email");
  });

  it("the client's short name: never the full legal name", () => {
    expect(shortClientName("StatusNeo Technology Consulting Pvt Ltd")).toBe("StatusNeo Technology Consulting");
    expect(shortClientName("Acme Travels QC Pvt. Ltd.")).toBe("Acme Travels QC");
    expect(shortClientName("Center For Study Private Limited")).toBe("Center For Study");
    expect(shortClientName("Northwind Advisors LLP")).toBe("Northwind Advisors");
    expect(shortClientName("Globex (Pvt) Ltd")).toBe("Globex");
    expect(shortClientName("Initech Ltd")).toBe("Initech");
    expect(shortClientName("StatusNeo")).toBe("StatusNeo");
    expect(shortClientName("Limited")).toBe("Limited"); // nothing left: keep it
  });

  it("role lines", () => {
    expect(inviteRoleCopy("REQUESTER", "X").phrase).toBe("a requester");
    expect(inviteRoleCopy("approver", "X").phrase).toBe("an approver");
    expect(inviteRoleCopy("WORKSPACE_LEADER", "X").phrase).toBe("a Workspace Leader");
    expect(inviteRoleCopy("EMPLOYEE", "X").phrase).toBe("an employee");
  });
});
