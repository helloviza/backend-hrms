// apps/backend/src/services/emailLayout.ts
//
// The branded email layout from the approved design (Plumtrips Travel
// Workspace Invitation), revised: a white header with the full
// helloviza.ai × Plumtrips logo, the tagline and a plane photo fading into
// white, a thin coral rule, a coral tag, a two-line heading with a coral
// underline, greeting and body, one navy button, a photo beside the text, an
// info strip, four feature tiles, a "Button not working?" link box and an
// ice-blue footer with the logo, the tagline and a navy line skyline. Navy
// and coral are accents only.
// The invite email uses it first; the approval emails
// (services/approvalEmails/layout.ts) can move onto it later.
//
// Email-safe by construction:
//   - 600px nested tables, inline styles, Arial fallback fonts, no web fonts,
//     no SVG, no background images; the button is a VML roundrect for
//     Outlook desktop and a padded link everywhere else;
//   - every colour block is a bgcolor, and heading, body, role, button and
//     info strip are live text, so the email reads with images off;
//   - images are static files in apps/frontend/public/email-assets (made by
//     src/scripts/gen-invite-email-assets.ts), at 2x, each with width/height
//     and alt text; the same base URL as the approval emails' images;
//   - below 620px: the photo stacks under the text, the strip stacks, the
//     four features become 2×2, the header logo centres and its plane photo
//     is dropped.
//
// Text arguments are PLAIN text: the layout escapes them.
import { escapeHtml } from "../routes/approvals.email.js";
import { FONT, asset } from "./approvalEmails/layout.js";

export { FONT as EMAIL_FONT };

export const EMAIL_COLORS = {
  page: "#eef2f7",
  card: "#ffffff",
  navy: "#00477f",
  ink: "#0f2a4a",
  body: "#334155",
  muted: "#5b6b80",
  line: "#dfe6ee",
  coral: "#b9452b", // text: 4.5:1+ on the pale tints below
  coralTint: "#fbebe4",
  strip: "#e8f0f8",
  coralRule: "#d06549", // the logo's coral, decorative only
  foot: "#eef3f9", // ice blue, a lighter step of the logo's map colour
};
const C = EMAIL_COLORS;

/** Feature-tile icons (inv-f-<key>.png); the generator draws one per key. */
export const FEATURE_ICON_KEYS = ["requests", "approvals", "bookings", "history", "inbox", "route", "invite", "rules", "profiles", "overview"] as const;
export type FeatureIcon = (typeof FEATURE_ICON_KEYS)[number];

/** The tagline under the logo, header and footer. */
export const BRAND_TAGLINE = "Visas | Flights | Hotels | Transfers | Group Booking";

/** Every image the branded layout can reference (and what the tests check against). */
export const BRAND_EMAIL_ASSETS = [
  "inv-logo.png",
  "inv-logo-footer.png",
  "inv-plane.jpg",
  "inv-hero.jpg",
  "inv-skyline.png",
  "inv-underline.png",
  "inv-tag-mail.png",
  "inv-link.png",
  "inv-s-workspace.png",
  "inv-s-role.png",
  "inv-s-date.png",
  ...FEATURE_ICON_KEYS.map((k) => `inv-f-${k}.png`),
];

export type StripItem = { icon: "workspace" | "role" | "date"; label: string; value: string };
export type Feature = { icon: FeatureIcon; title: string; text: string };

export type BrandedEmail = {
  /** <title>, plain text. */
  title: string;
  /** Inbox preview text. */
  preheader: string;
  /** The coral tag above the heading, e.g. "Workspace invitation". */
  tag: string;
  /** Two heading lines; the second gets the coral underline. */
  heading: [string, string];
  /** "Hi Rhea Requester," — omitted when there is no name. */
  greeting?: string;
  /** Body paragraphs. */
  paragraphs: string[];
  button: { label: string; url: string };
  strip?: StripItem[];
  features?: Feature[];
  /** Shows the "Button not working?" box with this link. */
  fallbackUrl?: string;
  /** Footer lines (navy on ice blue). */
  footer: string[];
};

const e = escapeHtml;

function img(file: string, w: number, h: number, alt: string, extra = "") {
  return `<img src="${asset(file)}" width="${w}" height="${h}" alt="${e(alt)}" style="display:block;width:${w}px;height:${h}px;max-width:100%;border:0;outline:none;text-decoration:none;${extra}" />`;
}

/** Bulletproof button: VML for Outlook desktop, a padded link elsewhere. */
export function brandButton(label: string, url: string, width = 260) {
  const href = e(url);
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" class="btn-wrap"><tr><td>
<!--[if mso]>
<v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${href}" style="height:52px;v-text-anchor:middle;width:${width}px;" arcsize="16%" stroke="f" fillcolor="${C.navy}">
<w:anchorlock/>
<center style="color:#ffffff;font-family:Arial,sans-serif;font-size:17px;font-weight:bold;">${e(label)} &rarr;</center>
</v:roundrect>
<![endif]--><!--[if !mso]><!-- --><a href="${href}" style="display:inline-block;background:${C.navy};border-radius:8px;color:#ffffff;font-family:${FONT};font-size:17px;line-height:52px;font-weight:700;text-align:center;text-decoration:none;padding:0 28px;mso-hide:all;">${e(label)}&nbsp;&nbsp;<span style="color:#f3a48c;">&rarr;</span></a><!--<![endif]-->
</td></tr></table>`;
}

const tagline = (size: number) =>
  `<div class="tagline" style="font-family:${FONT};font-size:${size}px;line-height:${size + 6}px;color:${C.navy};">${BRAND_TAGLINE.split(" | ").map((w) => e(w).replace(/ /g, "&nbsp;")).join('&nbsp;<span style="color:#9fb3c8;">|</span> ')}</div>`;

function header() {
  return `<tr><td class="hdr" bgcolor="${C.card}" style="background:${C.card};padding:0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td valign="middle" class="hdr-l" width="336" style="width:336px;padding:18px 0 14px 24px;">
      ${img("inv-logo.png", 300, 146, "helloviza.ai × Plumtrips", `font-family:${FONT};font-size:22px;font-weight:bold;line-height:30px;color:${C.navy};`)}
      <div style="padding:4px 0 0 4px;">${tagline(13)}</div>
    </td>
    <td valign="middle" align="right" class="hide-sm" width="264" style="width:264px;padding:0;">${img("inv-plane.jpg", 264, 82, "", "margin-left:auto;")}</td>
  </tr></table>
</td></tr>
<tr><td bgcolor="${C.coralRule}" height="3" style="background:${C.coralRule};height:3px;font-size:0;line-height:0;">&nbsp;</td></tr>`;
}

function intro(m: BrandedEmail) {
  const tag = `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td bgcolor="${C.coralTint}" style="background:${C.coralTint};border-radius:8px;padding:7px 14px 7px 12px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td valign="middle" style="padding-right:8px;">${img("inv-tag-mail.png", 20, 20, "")}</td>
        <td valign="middle" style="font-family:${FONT};font-size:13px;line-height:18px;font-weight:bold;letter-spacing:.5px;text-transform:uppercase;color:${C.coral};">${e(m.tag)}</td>
      </tr></table>
    </td></tr></table>`;
  const heading = `<h1 class="h1" style="margin:18px 0 0 0;font-family:${FONT};font-size:27px;line-height:34px;font-weight:bold;color:${C.ink};">${e(m.heading[0])}<br />${e(m.heading[1])}</h1>
    <div style="padding:4px 0 0 0;">${img("inv-underline.png", 200, 12, "")}</div>`;
  const greeting = m.greeting
    ? `<p style="margin:20px 0 0 0;font-family:${FONT};font-size:19px;line-height:26px;font-weight:bold;color:${C.ink};">${e(m.greeting)}</p>`
    : "";
  const paras = m.paragraphs
    .map((p, i) => `<p style="margin:${i || m.greeting ? 8 : 20}px 0 0 0;font-family:${FONT};font-size:16px;line-height:25px;color:${C.body};">${e(p)}</p>`)
    .join("");
  return `<tr><td class="px" style="padding:26px 0 0 28px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td valign="top" class="stack intro-l" width="314" style="width:314px;padding:0 0 0 0;">
      ${tag}${heading}${greeting}${paras}
      <div style="padding:24px 0 0 0;">${brandButton(m.button.label, m.button.url)}</div>
    </td>
    <td valign="top" align="right" class="stack hero-r" width="258" style="width:258px;padding:0;">
      ${img("inv-hero.jpg", 230, 235, "A suitcase and a sun hat by an airport window, a plane taking off outside", `margin-left:auto;font-family:${FONT};font-size:13px;line-height:18px;color:${C.muted};`)}
    </td>
  </tr></table>
</td></tr>`;
}

function strip(items: StripItem[]) {
  const icons = { workspace: "inv-s-workspace.png", role: "inv-s-role.png", date: "inv-s-date.png" } as const;
  const cells = items
    .map((it, i) => `<td valign="middle" class="stack strip-cell${i ? " strip-div" : ""}" width="${items.length === 3 ? [30, 30, 40][i] : Math.floor(100 / items.length)}%" style="padding:16px 12px 16px ${i ? 14 : 18}px;${i ? `border-left:1px solid #c9d8e8;` : ""}">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td valign="middle" width="42" style="width:42px;min-width:42px;padding-right:10px;">${img(icons[it.icon], 32, 32, "", "min-width:32px;")}</td>
        <td valign="middle" style="font-family:${FONT};">
          <div style="font-size:13px;line-height:17px;color:${C.muted};">${e(it.label)}</div>
          <div style="font-size:16px;line-height:22px;font-weight:bold;color:${C.coral};${it.icon === "date" ? "white-space:nowrap;" : ""}">${e(it.value)}</div>
        </td>
      </tr></table>
    </td>`)
    .join("");
  return `<tr><td class="px" style="padding:26px 28px 0 28px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.strip}" style="background:${C.strip};border-radius:12px;"><tr>${cells}</tr></table>
</td></tr>`;
}

function features(list: Feature[]) {
  const cell = (f: Feature, divider: boolean) => `<td valign="top" align="center" width="50%" class="feat${divider ? " feat-div" : ""}" style="width:50%;padding:4px 8px 6px 8px;${divider ? `border-left:1px solid ${C.line};` : ""}">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td align="center">${img(`inv-f-${f.icon}.png`, 44, 44, "")}</td></tr></table>
      <div style="padding:10px 0 0 0;font-family:${FONT};font-size:15px;line-height:20px;font-weight:bold;color:${C.ink};">${e(f.title)}</div>
      <div style="padding:4px 0 0 0;font-family:${FONT};font-size:13px;line-height:18px;color:${C.muted};">${e(f.text)}</div>
    </td>`;
  // Two halves of two: side by side on desktop (one row of four), stacked on a phone (2×2).
  const half = (a: Feature, b: Feature | undefined, first: boolean) => `<td valign="top" width="50%" class="stack half${first ? "" : " half-2"}" style="width:50%;${first ? "" : `border-left:1px solid ${C.line};`}">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cell(a, false)}${b ? cell(b, true) : ""}</tr></table>
    </td>`;
  return `<tr><td class="px" style="padding:26px 20px 0 20px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    ${half(list[0], list[1], true)}${list[2] ? half(list[2], list[3], false) : ""}
  </tr></table>
</td></tr>`;
}

function fallback(url: string) {
  return `<tr><td class="px" style="padding:24px 28px 0 28px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr><td style="border-top:1px solid ${C.line};font-size:0;line-height:0;height:1px;">&nbsp;</td></tr>
    <tr><td style="padding:18px 0 8px 0;font-family:${FONT};font-size:14px;line-height:20px;color:${C.body};">Button not working? Copy and paste this link into your browser:</td></tr>
    <tr><td bgcolor="${C.coralTint}" style="background:${C.coralTint};border-radius:8px;padding:10px 14px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td valign="top" width="28" style="width:28px;padding-top:1px;">${img("inv-link.png", 20, 20, "")}</td>
        <td valign="top" style="font-family:${FONT};font-size:13px;line-height:20px;word-break:break-all;"><a href="${e(url)}" style="color:${C.coral};text-decoration:none;">${e(url)}</a></td>
      </tr></table>
    </td></tr>
  </table>
</td></tr>`;
}

function footer(lines: string[]) {
  return `<tr><td bgcolor="${C.foot}" style="background:${C.foot};padding:0;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td valign="middle" class="stack foot-l" width="262" style="width:262px;padding:20px 0 18px 24px;">
      ${img("inv-logo-footer.png", 220, 107, "helloviza.ai × Plumtrips", `font-family:${FONT};font-size:17px;font-weight:bold;line-height:24px;color:${C.navy};`)}
      <div style="padding:4px 0 0 4px;">${tagline(11)}</div>
    </td>
    <td valign="middle" class="stack foot-mid" style="padding:22px 24px 14px 12px;font-family:${FONT};">
      <div class="foot-rule" style="border-left:1px solid #c9d8e4;padding-left:18px;">
        ${lines.map((l) => `<div style="font-size:14px;line-height:21px;color:${C.navy};">${e(l)}</div>`).join("")}
      </div>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right" class="foot-sky"><tr><td style="padding:12px 0 0 0;">${img("inv-skyline.png", 162, 60, "", "margin-left:auto;")}</td></tr></table>
    </td>
  </tr></table>
</td></tr>`;
}

/** The shared reset + phone rules; `phoneMax` = the widest viewport that gets the phone layout. */
export const emailBaseStyle = (phoneMax = 620) => `
  body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}
  table,td{mso-table-lspace:0pt;mso-table-rspace:0pt;}
  img{-ms-interpolation-mode:bicubic;}
  a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important;}
  @media screen and (max-width:${phoneMax}px){
    .container{width:100%!important;max-width:100%!important;}
    .px{padding-left:20px!important;padding-right:20px!important;}
    .stack{display:block!important;width:100%!important;max-width:100%!important;box-sizing:border-box;}
    .hide-sm{display:none!important;}
    .hdr-l{display:block!important;width:100%!important;box-sizing:border-box;padding:14px 20px 10px 20px!important;text-align:center!important;}
    .hdr-l img{margin:0 auto!important;width:200px!important;height:97px!important;}
    .tagline{text-align:center!important;}
    .h1{font-size:25px!important;line-height:31px!important;}
    .intro-l{padding-right:0!important;}
    .hero-r{padding:22px 0 0 0!important;text-align:center!important;}
    .hero-r img{margin:0 auto!important;width:260px!important;height:266px!important;}
    .strip-cell{padding:12px 16px!important;}
    .strip-div{border-left:0!important;border-top:1px solid #c9d8e8!important;}
    .half-2{border-left:0!important;padding-top:20px!important;}
    .foot-l{padding:22px 20px 0 20px!important;text-align:center!important;}
    .foot-l img{margin:0 auto!important;}
    .foot-mid{padding:14px 20px 16px 20px!important;}
    .foot-rule{border-left:0!important;padding-left:0!important;text-align:center!important;}
    .foot-sky{float:none!important;margin:0 auto!important;}
  }
`;
export const EMAIL_BASE_STYLE = emailBaseStyle();

export function renderBrandedEmail(m: BrandedEmail): string {
  return renderEmailShell(
    { title: m.title, preheader: m.preheader },
    `${header()}
${intro(m)}
${m.strip?.length ? strip(m.strip) : ""}
${m.features?.length ? features(m.features) : ""}
${m.fallbackUrl ? fallback(m.fallbackUrl) : ""}
<tr><td height="28" style="height:28px;font-size:0;line-height:0;">&nbsp;</td></tr>
${footer(m.footer)}`,
  );
}

/**
 * The email document every branded email shares: doctype, head (Outlook
 * fixes, the base + any extra media CSS), the hidden preheader, and the 600px
 * card that `rows` (a run of <tr>…</tr>) fill. renderBrandedEmail (the invite)
 * and the booking ticket / voucher email (services/bookingEmails/template.ts)
 * are both built on it.
 */
/**
 * The email document. Default: a fixed 600px card (every approval email).
 * `width` + `fluid`: the card is width 100% up to `width` px, centred, and
 * Outlook desktop (MSO) gets a fixed `width` px table; `phoneMax` moves the
 * phone breakpoint of the shared rules.
 */
export function renderEmailShell(
  meta: { title: string; preheader: string; extraStyle?: string; width?: number; fluid?: boolean; phoneMax?: number },
  rows: string,
): string {
  const m = meta;
  const w = m.width ?? 600;
  const card = m.fluid
    ? `width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.card}" style="width:100%;max-width:${w}px;margin:0 auto;`
    : `width="${w}" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.card}" style="width:${w}px;max-width:${w}px;`;
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="x-apple-disable-message-reformatting" />
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no" />
<meta name="color-scheme" content="light" />
<meta name="supported-color-schemes" content="light" />
<title>${e(m.title)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
<style>table,td,div,p,a,h1{font-family:Arial,sans-serif!important;}</style><![endif]-->
<style>${m.phoneMax ? emailBaseStyle(m.phoneMax) : EMAIL_BASE_STYLE}${m.extraStyle || ""}</style>
</head>
<body style="margin:0;padding:0;width:100%;background:${C.page};" bgcolor="${C.page}">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${C.page};opacity:0;">${e(m.preheader)}&nbsp;&#8199;&#65279;&nbsp;&#8199;&#65279;&nbsp;&#8199;&#65279;&nbsp;&#8199;&#65279;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.page}" style="background:${C.page};">
<tr><td align="center" style="padding:24px 8px;">
<!--[if mso]><table role="presentation" width="${w}" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
<table role="presentation" class="container" ${card}background:${C.card};border-radius:14px;overflow:hidden;border-collapse:separate;">
${rows}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}
