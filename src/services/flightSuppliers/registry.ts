// The flight suppliers Plumbox can sell from. A new supplier is one more entry
// here: the Workspace Manager switches, the platform defaults, the rules and
// the audit log all read this list (its search / quote / book code is its own).
//
// A supplier is used for a workspace only when ALL of these hold:
//   1. its env master switch is on (masterOn) and it is configured,
//   2. the workspace's own switch is on (CustomerWorkspace.flightSuppliers,
//      services/flightSuppliers/settings.ts),
//   3. the workspace / login is not a Demo Platform one, unless demoAllowed.
import { bontonMasterOn, bontonConfigured } from "../bonton/bontonSwitch.js";

export type FlightSupplierId = "TBO" | "BONTON";

export interface FlightSupplierDef {
  id: FlightSupplierId;
  /** Shown to Super Admins only; never sent to a customer. */
  label: string;
  /** The env switch that turns it off everywhere; absent = it has none. */
  masterEnv?: string;
  masterOn: () => boolean;
  configured: () => boolean;
  demoAllowed: boolean;
  /** A workspace with no stored value for this supplier. */
  whenUnset: boolean;
  /** The default for new workspaces until a Super Admin sets one. */
  newWorkspaceDefault: boolean;
  /** One line under the switch. */
  about: string;
}

export const FLIGHT_SUPPLIERS: readonly FlightSupplierDef[] = [
  {
    id: "TBO",
    label: "TBO",
    masterOn: () => true,
    configured: () => true,
    demoAllowed: true,
    whenUnset: true,
    newWorkspaceDefault: true,
    about: "Every kind of trip. The only source for multi-city, international return, date changes, approval search and Pluto flights.",
  },
  {
    id: "BONTON",
    label: "Bonton",
    masterEnv: "SBT_BONTON_ENABLED",
    masterOn: () => bontonMasterOn(),
    configured: () => bontonConfigured(),
    demoAllowed: false,
    whenUnset: false,
    newWorkspaceDefault: false,
    about: "One-way and domestic return flights.",
  },
];

export type SupplierSwitches = Record<FlightSupplierId, boolean>;

export const supplierDef = (id: unknown): FlightSupplierDef | undefined => FLIGHT_SUPPLIERS.find((s) => s.id === id);

/** One boolean per supplier, from whatever is stored. */
export function switchesOf(stored: unknown, unset: (d: FlightSupplierDef) => boolean = (d) => d.whenUnset): SupplierSwitches {
  const o = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  return Object.fromEntries(FLIGHT_SUPPLIERS.map((d) => [d.id, typeof o[d.id] === "boolean" ? o[d.id] : unset(d)])) as SupplierSwitches;
}

/** Can this supplier be used at all right now (before the workspace's switch)? */
export const supplierUsable = (d: FlightSupplierDef, isDemo: boolean) => d.masterOn() && d.configured() && (d.demoAllowed || !isDemo);
