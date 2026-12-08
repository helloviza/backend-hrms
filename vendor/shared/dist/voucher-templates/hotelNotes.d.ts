/** Printed on page 2 when the source voucher gave no terms of its own. */
export declare const HOTEL_FALLBACK_TERMS: readonly string[];
export interface HotelNoteSplit {
    checkIn: string[];
    terms: string[];
    cancellation: string[];
}
export declare function splitHotelNotes(notes: readonly (string | null | undefined)[] | null | undefined): HotelNoteSplit;
