// The flight suppliers a NEW workspace starts with: SBTConfig "flightSuppliers"
// value.defaults, edited in Workspace Manager (routes/superadmin.flightSuppliers.ts).
// Applied by the CustomerWorkspace model itself, so every way of creating a
// workspace gets them. Changing a default never touches an existing workspace.
import SBTConfig from "../../models/SBTConfig.js";
import { sbtLogger } from "../../utils/logger.js";
import { FLIGHT_SUPPLIERS, switchesOf, type SupplierSwitches } from "./registry.js";

export const FLIGHT_SUPPLIERS_KEY = "flightSuppliers";

export async function readSupplierDefaults(): Promise<SupplierSwitches> {
  const doc = (await SBTConfig.findOne({ key: FLIGHT_SUPPLIERS_KEY }).select("value").lean()) as { value?: any } | null;
  return switchesOf(doc?.value?.defaults, (d) => d.newWorkspaceDefault);
}

/** What to store on a new workspace. Never throws: unreadable defaults never block a signup. */
export async function newWorkspaceSuppliers(isDemo: boolean): Promise<SupplierSwitches> {
  let on: SupplierSwitches;
  try {
    on = await readSupplierDefaults();
  } catch (err: any) {
    sbtLogger.warn("[flight-suppliers] defaults not read — built-in ones used", { err: err?.message });
    on = switchesOf(null, (d) => d.newWorkspaceDefault);
  }
  if (isDemo) for (const d of FLIGHT_SUPPLIERS) if (!d.demoAllowed) on[d.id] = false;
  // At least one on (a demo workspace when the defaults have only suppliers it can't use).
  if (!Object.values(on).some(Boolean)) on.TBO = true;
  return on;
}
