/** The family the v3 templates use; deliberately not "Manrope". */
export declare const VOUCHER_FONT_FAMILY = "PlumtripsVoucherSans";
/** Weights embedded (italic is synthesised from these). */
export declare const VOUCHER_FONT_WEIGHTS: readonly [400, 600, 700, 800];
/** One @font-face per weight × subset; the latin-ext faces hold U+20B9 (₹). */
export declare const VOUCHER_FONT_FACES: readonly {
    weight: number;
    subset: "latin" | "latin-ext";
    unicodeRange: string;
    woff2Base64: string;
}[];
export declare const VOUCHER_FONT_CSS: string;
