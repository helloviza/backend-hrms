/**
 * Was a TBO booking call (Book / Ticket / …) actually sent during this piece of
 * work? services/tbo.flight.service.ts post() sets the flag immediately before
 * it sends one. services/sbtFulfil.ts wraps each fulfilment handler with
 * trackBookingDispatch and marks a TraceId spent only when the flag is set: a
 * failure before dispatch (a validation throw such as missing GST, or any
 * crash) cannot have created a booking, so the TraceId stays usable.
 *
 * Its own module, so tests that mock the TBO flight service keep the real flag.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<{ dispatched: boolean }>();

/** Called by post() right before a booking call goes out. No-op outside a tracked scope. */
export function noteBookingDispatched(): void {
  const store = scope.getStore();
  if (store) store.dispatched = true;
}

/** Run fn; report whether it sent a TBO booking call. A throw propagates. */
export async function trackBookingDispatch<T>(fn: () => Promise<T>): Promise<{ value: T; dispatched: boolean }> {
  const store = { dispatched: false };
  const value = await scope.run(store, fn);
  return { value, dispatched: store.dispatched };
}
