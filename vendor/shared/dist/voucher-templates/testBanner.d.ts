/** Is this booking a TEST-mode booking (simulated, nothing charged)? */
export declare function isTestBooking(b: {
    testSimulated?: unknown;
    isTest?: unknown;
} | null | undefined): boolean;
/** The voucher HTML with the TEST banner + watermark added. */
export declare function withTestBanner(html: string): string;
