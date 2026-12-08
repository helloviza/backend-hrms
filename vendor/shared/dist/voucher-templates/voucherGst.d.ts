export declare const VOUCHER_GST_MODES: readonly ["MARKUP", "FULL"];
export type VoucherGstMode = (typeof VOUCHER_GST_MODES)[number];
export declare const VOUCHER_GST_RATES: readonly [0, 5, 12, 18];
export type VoucherGstRate = (typeof VOUCHER_GST_RATES)[number];
export declare function isVoucherGstMode(m: unknown): m is VoucherGstMode;
export declare function isVoucherGstRate(r: unknown): r is VoucherGstRate;
export interface VoucherGstInput {
    /** Actual inventory price — our cost. Never printed. */
    actual: number;
    /** Client quoted price. */
    quoted: number;
    mode: VoucherGstMode;
    rate: VoucherGstRate;
}
export interface VoucherGstResult {
    /**
     * The room charge the client sees: the quoted price (GST-inclusive in MARKUP, pre-GST in FULL).
     * For a flight ticket this is the fare (the whole booking); the name stays
     * roomCharges so stored records (displayPrice.computed.roomCharges) need no migration.
     */
    roomCharges: number;
    /** MARKUP only: the markup left after GST (the booking's basePrice). Ops-only, never printed. */
    serviceFee?: number;
    gst: number;
    /** What the client pays. */
    total: number;
    /** Our margin, as the booking's basePrice: serviceFee in MARKUP, quoted − actual in FULL. Ops-only. */
    margin: number;
}
export declare function computeVoucherGst(input: VoucherGstInput): VoucherGstResult;
