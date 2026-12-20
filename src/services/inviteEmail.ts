// apps/backend/src/services/inviteEmail.ts
//
// The ONE invite email (audit docs/audits/request-workflow-audit.md §23.1).
// Every "you're invited" path sends it: Admin › User Creation (create, reinvite,
// bulk), the Permissions-page invite, the Team tab / Team Profiles (/join) and
// a traveller given sign-in access. Before this, five paths sent a plain
// "You're invited to PlumTrips HRMS" with no client, role or reply-to, and the
// Team tab sent a different "Plumtrips HRMS" email from another mailbox.
//
//   Subject   "<Client> invited you to Plumtrips"
//   From      "<Client> via Plumtrips" <onboarding@…>   (our address, their name),
//             or the published workflow's email.sender.displayName when set
//   Reply-to  the published workflow's email.sender.replyTo when set, else the
//             workspace's Workspace Leader (never the invitee themselves)
//   Body      the branded layout (services/emailLayout.ts, the approved design):
//             "Workspace invitation" tag, "You're invited to join / <Client>'s
//             travel workspace", greeting when a name is saved, one sentence
//             with the inviter and the role in plain words, one button, the
//             strip Workspace | Your role | Valid till, four feature tiles,
//             the "Button not working?" link box, and a footer naming who a
//             reply reaches (only when there is a reply-to).
//   <Client>  the short name: Customer.name when set, else the workspace's
//             company name, without "Pvt Ltd / Private Limited / LLP / Ltd".
//
// A CSTEP workspace keeps the email it has today (legacyInviteHtml): its
// people are onboarded on their own branding, and this change must not move it.
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Customer from "../models/Customer.js";
import CustomerMember from "../models/CustomerMember.js";
import User from "../models/User.js";
import { sendMail, mailFromAddress } from "../utils/mailer.js";
import { renderBrandedEmail, type Feature } from "./emailLayout.js";
import { personName, isStaffEmail } from "./actorNames.js";
import { activeWorkflowFor } from "./approvalWorkflow/store.js";

/** How long an invite link lasts: set-password links sent by invite, and /join. */
export const INVITE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const str = (v: any) => (v === null || v === undefined ? "" : String(v).trim());
const lower = (v: any) => str(v).toLowerCase();

/* ── Role wording ─────────────────────────────────────────────────────────── */

// What the person can do, in plain words; it finishes "…has added you so you can ___."
const ROLE_COPY: Record<string, { label: string; article: string; line: (client: string) => string }> = {
  REQUESTER: {
    label: "requester",
    article: "a",
    line: () => "raise travel requests and track them through approval and booking",
  },
  APPROVER: {
    label: "approver",
    article: "an",
    line: () => "review and approve your team's travel requests",
  },
  WORKSPACE_LEADER: {
    label: "Workspace Leader",
    article: "a",
    line: () => "manage your company's travel workspace and approvals",
  },
};

// The four tiles under the strip: what this role does day to day. Nothing here
// promises self-booking — the travel desk books for workflow clients.
const FEATURES: Record<"REQUESTER" | "APPROVER" | "WORKSPACE_LEADER", Feature[]> = {
  REQUESTER: [
    { icon: "requests", title: "Raise requests", text: "Create a travel request in a few clicks" },
    { icon: "approvals", title: "Track approvals", text: "See where each request stands" },
    { icon: "bookings", title: "Your bookings", text: "Tickets and vouchers in one place" },
    { icon: "history", title: "Trip history", text: "Past and upcoming trips" },
  ],
  APPROVER: [
    { icon: "inbox", title: "Approval inbox", text: "Requests waiting for you, in one list" },
    { icon: "route", title: "Full details", text: "Traveller, trip and dates on each request" },
    { icon: "approvals", title: "Approve or decline", text: "In one click, with a note if needed" },
    { icon: "history", title: "Your decisions", text: "What you approved and when" },
  ],
  WORKSPACE_LEADER: [
    { icon: "invite", title: "Invite your team", text: "Add people and give them roles" },
    { icon: "rules", title: "Team approvals", text: "Every pending request across the team" },
    { icon: "profiles", title: "Traveller profiles", text: "Keep traveller details up to date" },
    { icon: "overview", title: "Travel overview", text: "Bookings and spend at a glance" },
  ],
};

/** The feature tiles for a role; any other role gets the requester's. */
export function inviteFeatures(role: string): Feature[] {
  const key = str(role).toUpperCase().replace(/[s-]+/g, "_");
  if (key === "APPROVER") return FEATURES.APPROVER;
  if (key === "WORKSPACE_LEADER" || key === "WORKSPACELEADER") return FEATURES.WORKSPACE_LEADER;
  return FEATURES.REQUESTER;
}

/** "a requester" / "an approver" / "a Workspace Leader", and what it lets them do. */
export function inviteRoleCopy(role: string, clientName: string): { phrase: string; label: string; line: string } {
  const key = str(role).toUpperCase().replace(/[\s-]+/g, "_");
  const known = ROLE_COPY[key] || (key === "WORKSPACELEADER" ? ROLE_COPY.WORKSPACE_LEADER : null);
  if (known) return { phrase: `${known.article} ${known.label}`, label: known.label, line: known.line(clientName) };
  // Team-tab roles outside the travel flow (EMPLOYEE, MANAGER, …): no promise
  // about what they do, just the role's name.
  const label = key ? key.toLowerCase().replace(/_/g, " ") : "member";
  return { phrase: `${/^[aeiou]/.test(label) ? "an" : "a"} ${label}`, label, line: `use ${clientName}'s travel workspace` };
}

/**
 * The name a person knows the client by: never the full legal name.
 * "StatusNeo Technology Consulting Pvt Ltd" → "StatusNeo Technology Consulting".
 */
export function shortClientName(name: string): string {
  let n = str(name).replace(/\s+/g, " ");
  const suffix = /[\s,]*\(?\s*(?:(?:pvt|private)\.?\)?\s*(?:ltd|limited)\.?|l\.?l\.?p\.?|ltd\.?|limited)\s*\)?\s*$/i;
  for (let i = 0; i < 2 && suffix.test(n); i++) n = n.replace(suffix, "").trim();
  return n || str(name);
}

/* ── Who, for whom ────────────────────────────────────────────────────────── */

export type InviteContext = {
  clientName: string;
  /** CSTEP workspace: keep its current email (see legacyInviteHtml). */
  cstep: boolean;
  /**
   * The client-side person who invited them ("Wanda Leader"); "" when it was
   * Plumtrips staff (never named) or nobody can be named.
   */
  inviterName: string;
  /**
   * The published workflow's email.sender.replyTo, else the first active
   * Workspace Leader; never the invitee; "" when none.
   */
  replyTo: string;
  replyToName: string;
  /** The published workflow's email.sender.displayName; "" = "<Client> via Plumtrips". */
  senderName?: string;
};

async function workspaceFor(p: { customerId?: string; workspaceId?: any }): Promise<any> {
  if (p.workspaceId && mongoose.isValidObjectId(String(p.workspaceId))) {
    const ws = await CustomerWorkspace.findById(p.workspaceId).select("customerId companyName config.features.cstepEnabled").lean();
    if (ws) return ws;
  }
  if (p.customerId) {
    return CustomerWorkspace.findOne({ customerId: str(p.customerId) }).select("customerId companyName config.features.cstepEnabled").lean();
  }
  return null;
}

async function inviterDisplayName(inviter: { email?: string; userId?: any } | undefined): Promise<string> {
  if (!inviter) return "";
  const email = lower(inviter.email);
  let user: any = null;
  if (inviter.userId && mongoose.isValidObjectId(String(inviter.userId))) {
    user = await User.findById(inviter.userId).select("name firstName lastName fullName email roles accountType").lean();
  }
  if (!user && email) user = await User.findOne({ email }).select("name firstName lastName fullName email roles accountType").lean();
  const name = user ? personName(user) : "";
  if (!name) return "";
  const staff =
    isStaffEmail(user?.email || email) ||
    (Array.isArray(user?.roles) && user.roles.some((r: any) => ["SUPERADMIN", "ADMIN", "HR", "OPS"].includes(str(r).toUpperCase()))) ||
    str(user?.accountType).toUpperCase() === "STAFF";
  return staff ? "" : name;
}

export async function inviteContext(p: {
  customerId?: string;
  workspaceId?: any;
  inviteeEmail: string;
  inviter?: { email?: string; userId?: any };
}): Promise<InviteContext> {
  const ws: any = await workspaceFor(p);
  const customerId = str(p.customerId || ws?.customerId);
  // Short name first (Customer.name), then the workspace's company name, then
  // the legal name; the legal suffix comes off whichever is used.
  const c: any = mongoose.isValidObjectId(customerId)
    ? await Customer.findById(customerId).select("legalName name companyName").lean()
    : null;
  let clientName = shortClientName(str(c?.name) || str(ws?.companyName) || str(c?.companyName) || str(c?.legalName));
  if (!clientName) clientName = "your company";

  let replyTo = "";
  let replyToName = "";
  let senderName = "";
  // The client's own sender, as its approval emails use it (Workflow
  // Settings › email). Only a published, enabled workflow counts. CSTEP keeps
  // its legacy email, which uses none of this.
  if (ws?._id && ws?.config?.features?.cstepEnabled !== true) {
    const sender: any = (await activeWorkflowFor(ws._id))?.email?.sender;
    senderName = str(sender?.displayName);
    const wfReplyTo = lower(sender?.replyTo);
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(wfReplyTo) && wfReplyTo !== lower(p.inviteeEmail)) {
      replyTo = wfReplyTo;
      // A person's name when the address is someone's; a shared mailbox stays an address.
      const m: any = customerId ? await CustomerMember.findOne({ customerId, email: wfReplyTo }).select("name").lean() : null;
      replyToName = str(m?.name);
    }
  }
  if (!replyTo && customerId) {
    const leaders: any[] = await CustomerMember.find({ customerId, role: "WORKSPACE_LEADER", isActive: { $ne: false } })
      .select("email name createdAt")
      .sort({ createdAt: 1 })
      .lean();
    const leader = leaders.find((l) => lower(l.email) && lower(l.email) !== lower(p.inviteeEmail));
    if (leader) {
      replyTo = lower(leader.email);
      replyToName = str(leader.name);
    }
  }

  return {
    clientName,
    cstep: ws?.config?.features?.cstepEnabled === true,
    inviterName: await inviterDisplayName(p.inviter),
    replyTo,
    replyToName,
    senderName,
  };
}

/* ── The email ────────────────────────────────────────────────────────────── */

function fmtDate(d: Date): string {
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
}

/** A display name safe inside "…" <addr>. */
function displayName(v: string): string {
  return str(v).replace(/["\\\r\n<>]/g, "").slice(0, 80);
}

export type InviteEmail = { subject: string; from: string; replyTo?: string; html: string; text: string };

export function buildInviteEmail(p: {
  ctx: InviteContext;
  inviteeName?: string;
  role: string;
  url: string;
  expiresAt: Date;
  /** "Set your password" (a login exists) or "Accept invitation" (/join). */
  action: "SET_PASSWORD" | "JOIN";
}): InviteEmail {
  const client = p.ctx.clientName;
  const role = inviteRoleCopy(p.role, client);
  const invitee = str(p.inviteeName);
  const button = p.action === "JOIN" ? "Accept invitation" : "Set your password";
  const headingLines: [string, string] = ["You've been invited to", "join a travel workspace"];
  const heading = headingLines.join(" ");
  // The role, named once, with what it lets them do. Plumtrips staff are never named.
  const added = p.ctx.inviterName ? `${p.ctx.inviterName} has added you` : "You've been added";
  const sentence = `${added} as ${role.phrase}, so you can ${role.line}.`;
  const validTill = fmtDate(p.expiresAt);
  const roleTitle = role.label.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
  const sentBy = `Sent by Plumtrips for ${client}.`;
  const reach = p.ctx.replyTo ? `Reply to this email to reach ${p.ctx.replyToName || p.ctx.replyTo}.` : "";

  const html = renderBrandedEmail({
    title: heading,
    preheader: sentence,
    tag: "Workspace invitation",
    heading: headingLines,
    greeting: invitee ? `Hi ${invitee},` : undefined,
    paragraphs: [sentence],
    button: { label: button, url: p.url },
    strip: [
      { icon: "workspace", label: "Workspace", value: client },
      { icon: "role", label: "Your role", value: roleTitle },
      { icon: "date", label: "Valid till", value: validTill },
    ],
    features: inviteFeatures(p.role),
    fallbackUrl: p.url,
    footer: [sentBy, ...(reach ? [reach] : [])],
  });
  const text = [
    heading,
    invitee ? `Hi ${invitee},` : "",
    sentence,
    `${button}: ${p.url}`,
    `Workspace: ${client}\nYour role: ${roleTitle}\nValid till: ${validTill}`,
    [sentBy, reach].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    subject: `${client} invited you to Plumtrips`,
    from: `"${displayName(str(p.ctx.senderName) || `${client} via Plumtrips`)}" <${mailFromAddress("ONBOARDING")}>`,
    replyTo: p.ctx.replyTo || undefined,
    html,
    text,
  };
}

/** Send it. Throws on a mail error (callers already treat that as "not sent"). */
export async function sendInviteEmail(to: string, email: InviteEmail): Promise<void> {
  const r: any = await sendMail({
    template: "invite",
    kind: "ONBOARDING",
    to,
    from: email.from,
    replyTo: email.replyTo,
    subject: email.subject,
    html: email.html,
    text: email.text,
  });
  if (r && r.ok === false) throw new Error(r.error || "mail failed");
}

/**
 * CSTEP workspaces: the invite exactly as it was before §23.1, byte for byte,
 * apart from the link it carries.
 */
export function legacyInviteHtml(inviteeName: string | undefined, url: string): { subject: string; html: string } {
  const subject = "You're invited to PlumTrips HRMS";
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.5">
      <p>Hi ${inviteeName ? str(inviteeName) : "there"},</p>
      <p>Your Plumtrips workspace access is ready. Set your password to sign in:</p>
      <p><a href="${url}" target="_blank" rel="noreferrer">${url}</a></p>
      <p>This link expires in 72 hours. If it expires, use Forgot password on the sign-in page.</p>
      <p style="color:#666;font-size:12px">If you didn’t expect this email, you can ignore it.</p>
    </div>
  `;
  return { subject, html };
}
