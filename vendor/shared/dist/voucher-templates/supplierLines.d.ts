/** Booking platforms, suppliers and "go to their site" phrasing. Edit here only. */
export declare const SUPPLIER_LINE_PATTERNS: readonly RegExp[];
/** True when the line names a booking platform/supplier or points to its app/site. */
export declare function mentionsSupplier(line: string | null | undefined): boolean;
/** The list without supplier lines (order kept). */
export declare function withoutSupplierLines<T extends string | null | undefined>(lines: readonly T[] | null | undefined): T[];
