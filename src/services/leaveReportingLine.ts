// apps/backend/src/services/leaveReportingLine.ts
//
// A manager's reporting line for leave: everyone below them, at any depth.
// That means direct reports, their reports, and so on, read from the same
// data GET /api/leaves/team has always used: Employee.managerId, which points
// at the manager's Employee row, and Employee.ownerId, the User the row
// belongs to.
//
// The result is a set of User ids. Leave requests are keyed by userId.
// The walk is breadth-first, with a visited set, so a cycle in bad data
// (A manages B, B manages A) ends. MAX_DEPTH bounds it in any case. The
// manager is never in their own line.
import Employee from "../models/Employee.js";

const MAX_DEPTH = 25;

export async function reportingLineUserIds(managerUserId: string): Promise<Set<string>> {
  const line = new Set<string>();
  const me: any = await Employee.findOne({ ownerId: managerUserId }).select("_id").lean();
  if (!me) return line;

  const seen = new Set<string>([String(me._id)]);
  let frontier: any[] = [me._id];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
    const rows: any[] = await Employee.find({ managerId: { $in: frontier } })
      .select("_id ownerId")
      .lean();
    frontier = [];
    for (const row of rows) {
      const id = String(row._id);
      if (seen.has(id)) continue;
      seen.add(id);
      frontier.push(row._id);
      if (row.ownerId) line.add(String(row.ownerId));
    }
  }
  line.delete(String(managerUserId));
  return line;
}

/**
 * Does this user have anyone in their reporting line? Any indirect report
 * implies a direct one, so one direct report is enough. Read by
 * GET /api/permissions/my-access (`hasReports`) so the frontend can show
 * Team Approvals to a team leader without the MANAGER role.
 */
export async function hasReportingLine(userId: string): Promise<boolean> {
  if (!userId) return false;
  const me: any = await Employee.findOne({ ownerId: userId }).select("_id").lean();
  if (!me) return false;
  const report = await Employee.exists({ managerId: me._id, ownerId: { $nin: [null, userId] } });
  return !!report;
}

/** Is this leave owner somewhere in the manager's reporting line? */
export async function isInReportingLine(managerUserId: string, leaveOwnerUserId: unknown): Promise<boolean> {
  if (!leaveOwnerUserId) return false;
  const line = await reportingLineUserIds(managerUserId);
  return line.has(String(leaveOwnerUserId));
}
