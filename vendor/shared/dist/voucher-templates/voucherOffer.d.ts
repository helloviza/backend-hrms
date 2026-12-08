export interface VoucherOffer {
    title: string;
    description: string;
}
/** The first enabled offer in `list` that has something to print, or null. */
export declare function pickVoucherOffer(list: unknown): VoucherOffer | null;
