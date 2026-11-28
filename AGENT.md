# Agent Guide: Unified Flight Integration

## Authority

The unified flight flow is the provider-neutral boundary for self-booking flights:

- Search: `POST /api/sbt/flights/unified/search`
- Next page: `POST /api/sbt/flights/unified/next`
- Fare quote: `POST /api/sbt/flights/unified/quote`
- Seat/meal/baggage: `POST /api/sbt/flights/unified/ssr`
- Booking: `POST /api/sbt/flights/unified/book`

Provider-specific route modules may remain for legacy or direct operations, but unified UI flows must not choose TBO or Bonton in the browser.

## Server Ownership

`UnifiedFlightSearchSession` owns:

- `searchId`
- selected `resultId` references
- provider context
- provider quote context
- expiry

Never send a supplier result index/detail ID from the browser as the authority for a booking. Resolve it from the owned session and quote.

## Provider Adapters

Implement `UnifiedFlightProviderAdapter` in `src/services/unifiedFlightProviders.ts`.

Each adapter provides:

- `quote`
- `ssr`
- `book`

Register the adapter by provider name. Search normalization, fare normalization, ranking, wallet balance, and pagination should remain generic when possible.

## TBO Rules

- GDS one-way/return is book + ticket.
- LCC is normally ticket-LCC directly.
- Preserve TraceId through Search, FareQuote, SSR, and Ticket.
- Stored FareQuote/SBTQuote remains the server authority for net fare and passenger fare nodes.
- Payment and checkout remain server-side; never trust browser amounts.

## Bonton Rules

- Native fare detail ID comes from the fare quote.
- Direct booking uses `/flightapi/book`.
- Seat and meal/baggage use `/flightapi/ssr-seat` and `/flightapi/ssr-meal-baggage`.
- Bonton response shapes must be normalized before reaching shared UI state.

## UI Rules

- Search cards show normalized flights, not supplier names.
- Carry `searchId`, `resultId`, and `quoteId` through navigation state.
- Use unified quote/SSR routes in unified flows.
- Keep legacy TBO/reissue/multi-city routes only when their journeys are not unified.
- SSR and passenger payloads must be provider-neutral at the UI boundary.

## Validation

Backend:

```powershell
npx tsc -p tsconfig.json --noEmit
npx vitest run src/services/unifiedFlightSearch.test.ts
```

Frontend:

```powershell
npm run build
```
