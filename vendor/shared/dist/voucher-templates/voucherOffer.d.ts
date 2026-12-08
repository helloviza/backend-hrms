export interface VoucherOffer {
    title: string;
    description: string;
    /** The offer's image as a data:image/… URI, already fetched; anything else is ignored. */
    image?: string | null;
}
/** What /admin/sbt/offers holds for the chosen offer; imageUrl is fetched by the backend, never printed. */
export interface PickedVoucherOffer {
    title: string;
    description: string;
    imageUrl: string | null;
}
/** A data:image/… URI the strip may print; anything else (a URL, a script) → null. */
export declare function offerImageDataUri(image: string | null | undefined): string | null;
/** The first enabled offer in `list` that has something to print, or null. */
export declare function pickVoucherOffer(list: unknown): PickedVoucherOffer | null;
