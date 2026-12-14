export class SupplierWriteDisabledError extends Error {
  readonly code = "SUPPLIER_WRITE_DISABLED";

  constructor() {
    super("Supplier writes are disabled in test mode");
    this.name = "SupplierWriteDisabledError";
  }
}

export function isSupplierWriteTestMode(): boolean {
  return process.env.NODE_ENV === "test"
    || process.env.BONTON_SUPPLIER_TEST_MODE?.toLowerCase() === "true";
}

export function assertSupplierWriteAllowed(): void {
  if (isSupplierWriteTestMode()) throw new SupplierWriteDisabledError();
}

export function isSupplierWriteDisabledError(error: unknown): error is SupplierWriteDisabledError {
  return error instanceof SupplierWriteDisabledError
    || (typeof error === "object" && error !== null
      && (error as { code?: unknown }).code === "SUPPLIER_WRITE_DISABLED");
}
