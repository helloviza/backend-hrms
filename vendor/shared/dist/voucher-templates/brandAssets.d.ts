export interface BrandAsset {
    /** data: URI (PNG/JPEG today; SVG once an override is supplied). */
    src: string;
    /** width / height, so a template can size by height alone. */
    aspect: number;
    format: "png" | "svg" | "jpeg";
}
export declare const PLUMTRIPS_LOGO: BrandAsset;
export declare const PLUMTRIPS_LOGO_WHITE: BrandAsset;
export declare const HELLOVIZA_X_PLUMTRIPS: BrandAsset;
export declare const LABEL_HOTEL_CONTINUED: BrandAsset;
export declare const LABEL_FLIGHT_CONTINUED: BrandAsset;
export declare const PHOTO_HOTEL_ROOM: BrandAsset;
export declare const PHOTO_FLIGHT: BrandAsset;
