// apps/backend/src/scripts/migrateTravelerIds.ts
//
// RETIRED (2026-12-05). This filled blank member ids from the members' own
// highest number, ignoring traveller profiles — the two-series split behind
// docs/audits/request-workflow-audit.md §22. Member and profile ids now come
// from one counter per company (utils/travelerId.ts), and blank member ids
// are filled by the reviewed realign:
//
//   pnpm -C apps/backend tsx src/scripts/realign-traveller-ids.ts --expect-db=<db>
console.error("migrateTravelerIds is retired. Use src/scripts/realign-traveller-ids.ts (dry run first).");
process.exit(1);
