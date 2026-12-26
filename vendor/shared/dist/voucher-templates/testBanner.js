// packages/shared/src/voucher-templates/testBanner.ts
//
// A TEST booking's ticket / voucher carries a red banner and a TEST watermark
// (services/houseSbt.ts TEST mode). Same markup as the SBT pages'
// withTestBanner (apps/frontend/src/components/sbt/TestBooking.tsx), so a
// server-rendered PDF reads the same as the one printed from the browser.
const RED = "#B91C1C";
/** Is this booking a TEST-mode booking (simulated, nothing charged)? */
export function isTestBooking(b) {
    return b?.testSimulated === true || b?.isTest === true;
}
/** The voucher HTML with the TEST banner + watermark added. */
export function withTestBanner(html) {
    const css = `<style data-test-booking>
  .ptb-test-banner{position:relative;z-index:10;background:${RED};color:#fff;font:700 13px/1.4 Arial,sans-serif;text-align:center;padding:8px 12px;letter-spacing:.04em;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .ptb-test-mark{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:9}
  .ptb-test-mark span{transform:rotate(-30deg);font:900 120px/1 Arial,sans-serif;color:rgba(185,28,28,.12);letter-spacing:.1em}
</style>`;
    const banner = `<div class="ptb-test-banner">TEST BOOKING — NOT A REAL TICKET · NOT VALID FOR TRAVEL · NOTHING WAS CHARGED</div><div class="ptb-test-mark"><span>TEST</span></div>`;
    let out = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${css}</head>`) : css + html;
    out = /<body[^>]*>/i.test(out) ? out.replace(/<body[^>]*>/i, (m) => `${m}${banner}`) : banner + out;
    return out;
}
