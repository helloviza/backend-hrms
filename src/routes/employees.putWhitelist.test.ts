// apps/backend/src/routes/employees.putWhitelist.test.ts
//
// Privilege audit F2 (docs/audits/privilege-role-assignment-audit.md):
// PUT /api/employees/:id copied the body onto the User with a short
// blacklist, so any admin could write the reset-token hash (account
// takeover), their own demo-impersonation rights, the login closure, the
// WhatsApp identity, SBT / billing flags … It is now a whitelist.
//
// These tests pin it:
//   • a full /profile/team-shaped payload still saves every form field;
//   • every sensitive field is ignored (unchanged in the DB);
//   • the two exploit chains (reset-token takeover, demo self-grant) fail;
//   • employeeCode is unique per workspace;
//   • HR editing a Super Admin's profile still works (F1 regression).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import crypto from "crypto";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:1/employees-put-whitelist-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE_ID = "69679a7628330a58d29f2254";
const TENANT_ID = "66aa000000000000000000aa";
const OTHER_TENANT_ID = "66aa000000000000000000bb";

// The caller for the current test, copied onto req.user by every auth mock.
let caller: any = null;

vi.mock("../middleware/auth.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    req.user = { ...caller };
    next();
  };
  return { requireAuth: inject, default: inject };
});
vi.mock("../middleware/authenticate.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    req.user = { ...caller };
    next();
  };
  return { authenticate: inject, default: inject };
});
vi.mock("../middleware/requireWorkspace.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requireWorkspace: (req: any, _res: any, next: any) => {
      req.workspaceObjectId = new mongoose.Types.ObjectId(caller.workspaceId);
      req.workspaceId = caller.workspaceId;
      next();
    },
  };
});
vi.mock("../utils/mailer.js", () => ({ sendMail: () => Promise.resolve() }));
vi.mock("../utils/credentialsEmail.js", () => ({ sendCredentialsEmail: vi.fn(() => Promise.resolve()) }));
vi.mock("../services/email.service.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, sendEmployeeInvite: vi.fn(() => Promise.resolve()) };
});

const { default: User } = await import("../models/User.js");
const { default: employeesRouter } = await import("./employees.js");
const { default: authRouter } = await import("./auth.js");
const { default: adminDemoRouter } = await import("./admin.demo.js");

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

function app() {
  const a = express();
  a.use(express.json());
  a.use("/api/employees", employeesRouter);
  a.use("/api/auth", authRouter);
  a.use("/api/admin/demo", adminDemoRouter);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: err?.message }));
  return a;
}

async function makeUser(email: string, roles: string[], ws: string, extra: Record<string, any> = {}) {
  return User.create({
    email,
    officialEmail: email,
    name: email.split("@")[0],
    passwordHash: "x".repeat(60),
    roles,
    hrmsAccessRole: roles[0],
    workspaceId: new mongoose.Types.ObjectId(ws),
    status: "ACTIVE",
    ...extra,
  } as any);
}

function signInAs(u: any) {
  caller = {
    _id: String(u._id),
    id: String(u._id),
    sub: String(u._id),
    email: u.email,
    roles: [...u.roles],
    workspaceId: String(u.workspaceId),
  };
}

const put = (id: any, body: any) => request(app()).put(`/api/employees/${id}`).send(body);
const raw = async (id: any) => (await User.findById(id).lean()) as any;

/* What /profile/team sends, field for field: the editable fields of
 * TeamProfiles.tsx (updateField / form.* keys) that are User paths, with the
 * value each input would hold. Pinned here independently of the route's list. */
const TEAM_PROFILES_FORM: Record<string, any> = {
  firstName: "Asha", middleName: "K", lastName: "Rao", name: "Asha K Rao",
  department: "Operations", designation: "Travel Consultant", employeeType: "Permanent",
  employmentStatus: "Active", jobLocation: "Mumbai",
  reportingL1: "Ravi Menon", reportingL2: "Neha Shah", reportingL3: "Sana Kapoor", managerName: "Ravi Menon",
  phone: "+91 90000 00001", personalContact: "+91 90000 00002", photoUrl: "https://example.test/p.jpg",
  dateOfBirth: "1994-05-06", gender: "Female", maritalStatus: "Single", nationality: "Indian", bloodGroup: "O+",
  permanentAddress: "1 Permanent Rd, Pune", currentAddress: "2 Current St, Mumbai",
  emergencyContactName: "K Rao", emergencyContactNumber: "+91 90000 00003", emergencyContactRelation: "Father",
  pan: "ABCDE1234F", aadhaar: "1234 5678 9012", passportNumber: "Z1234567", passportExpiry: "2031-01-01",
  voterId: "VOT1234", disabilityStatus: "None",
  dateOfJoining: "2021-04-01", dateOfConfirmation: "2021-10-01", shiftDetails: "General", probationPeriod: "6 months",
  contractStartDate: "2021-04-01", contractEndDate: "2026-03-31", exitDate: "", exitReason: "", supervisorDetails: "Ravi",
  bankName: "HDFC", bankAccountNumber: "50100012345678", bankIfsc: "HDFC0000001",
  taxPan: "ABCDE1234F", pfNumber: "MH/BAN/0001", esiNumber: "ESI-1", uanNumber: "100200300400",
  salaryPaymentMode: "Bank transfer", taxRegimePreference: "OLD",
  attendanceNotes: "ok", leaveEntitlements: "24 days", leaveHistoryNotes: "none", wfhRecords: "Fridays",
  shiftPatterns: "9-6", timesheetDetails: "weekly", holidayCalendarReference: "MH-2026",
  educationalQualifications: "B.Com", professionalCertifications: "IATA", trainingHistory: "GDS",
  skills: "Amadeus", performanceAppraisals: "A", promotionsTransfers: "-", disciplinaryRecords: "-",
  rewardsRecognition: "Star 2025", employmentContracts: "signed", ndaOrNonCompete: "NDA",
  backgroundVerification: "clear", medicalHealthRecords: "-", workPermits: "-", legalNotices: "-",
  companyAssets: "Laptop", assetReturnRecords: "-", employeeNotes: "note", portalAccessDetails: "-",
  bankLoanDetails: "-", travelExpenseRecords: "-", exitInterviewDetails: "-", documentRepository: "s3://docs",
};

/* The rest of what the form PUTs back without editing: the GET /employees row
 * it was loaded from (Employee-doc keys, the User mirrors, badges). None of
 * these may land on the User — today they are dropped or stripped. */
const ROUND_TRIP_NOISE: Record<string, any> = {
  _id: "000000000000000000000000", fullName: "Asha K Rao", employeeId: "E1", location: "Mumbai",
  jobTitle: "Consultant", joiningDate: "2021-04-01", ownerId: "000000000000000000000001",
  roles: ["EMPLOYEE"], status: "ACTIVE", isActive: true, hasLogin: true, inviteStatus: "accepted",
  lastLoginAt: "2026-11-01T00:00:00.000Z", managerUserId: "", managerL2UserId: "", managerL3UserId: "",
  accountManager: "AM", escalationManager: "EM", supportContact: "SC", officeEmail: "", workEmail: "", official_email: "",
};

beforeEach(async () => {
  caller = null;
  await User.deleteMany({});
});

describe("a full /profile/team save still saves every field", () => {
  for (const [label, ws, roles] of [
    ["HOUSE HR", HOUSE_ID, ["HR"]],
    ["tenant admin", TENANT_ID, ["TENANT_ADMIN"]],
  ] as const) {
    it(`${label}: every form field lands exactly as sent; email / personalEmail / employeeCode too`, async () => {
      const admin = await makeUser(`admin-${ws}@plumtrips.com`, [...roles], ws);
      const emp = await makeUser(`asha-${ws}@plumtrips.com`, ["EMPLOYEE"], ws, { employeeCode: "PT000100" });
      signInAs(admin);

      const res = await put(emp._id, {
        ...ROUND_TRIP_NOISE,
        ...TEAM_PROFILES_FORM,
        officialEmail: emp.email,
        email: emp.email,
        personalEmail: "asha.personal@example.test",
        employeeCode: "PT000101",
        relationshipManager: "RM",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);

      const after = await raw(emp._id);
      for (const [k, v] of Object.entries(TEAM_PROFILES_FORM)) {
        expect(after[k], k).toEqual(v);
      }
      expect(after.personalEmail).toBe("asha.personal@example.test");
      expect(after.employeeCode).toBe("PT000101");
      expect(after.email).toBe(emp.email);
      expect(after.roles).toEqual(["EMPLOYEE"]);
      expect(after.status).toBe("ACTIVE");
      // The response no longer hands out the reset-token hash.
      expect(res.body).not.toHaveProperty("resetTokenHash");
    });
  }

  it("the remaining HR-data fields (not on the form today) still save", async () => {
    const admin = await makeUser("hr@plumtrips.com", ["HR"], HOUSE_ID);
    const emp = await makeUser("e@plumtrips.com", ["EMPLOYEE"], HOUSE_ID);
    signInAs(admin);
    const extra = {
      salaryStructure: "CTC-A", payGrade: "P3", ctc: 900000, bankBranch: "Andheri",
      tanOrTdsDetails: "TAN", professionalTaxNumber: "PT-1", salaryComponents: "Basic+HRA", payrollCycle: "Monthly",
      bonusDetails: "-", overtimeDetails: "-", leaveEncashmentPolicy: "-", deductions: "-",
      investmentDeclarationsLegacy: "-", taxFormRecords: "-", highestDegree: "MBA", institution: "IIM",
      address: { line1: "L1", line2: "L2", city: "Mumbai", state: "MH", zip: "400001", country: "IN" },
    };
    const res = await put(emp._id, extra);
    expect(res.status).toBe(200);
    const after = await raw(emp._id);
    for (const [k, v] of Object.entries(extra)) expect(after[k], k).toEqual(v);
  });

  it("a second save of the PUT response (the full User doc) changes nothing it shouldn't", async () => {
    const admin = await makeUser("hr2@plumtrips.com", ["HR"], HOUSE_ID);
    const emp = await makeUser("e2@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { sbtEnabled: true, bandNumber: 3 });
    signInAs(admin);
    const first = await put(emp._id, { designation: "Lead" });
    expect(first.status).toBe(200);
    const second = await put(emp._id, { ...first.body, designation: "Senior Lead" });
    expect(second.status).toBe(200);
    const after = await raw(emp._id);
    expect(after.designation).toBe("Senior Lead");
    expect(after.sbtEnabled).toBe(true);
    expect(after.bandNumber).toBe(3);
  });
});

describe("sensitive fields are ignored by PUT /employees/:id", () => {
  const SENSITIVE: Record<string, any> = {
    resetTokenHash: "f".repeat(64),
    resetTokenExpiry: "2099-01-01T00:00:00.000Z",
    isDemoUser: true,
    demoAccess: { enabled: true, mappedSeedUsers: ["66aa000000000000000000cc"] },
    loginDisabled: false,
    loginDisabledAt: "2026-01-01T00:00:00.000Z",
    loginDisabledBy: "attacker",
    loginDisabledReason: "re-opened",
    waId: "919999999999",
    sbtEnabled: true,
    sbtBookingType: "flight",
    sbtRole: "L2",
    sbtAssignedBookerId: "66aa000000000000000000dd",
    canRaiseRequest: false,
    canViewBilling: true,
    canManageUsers: true,
    bandNumber: 9,
    tempPassword: true,
    activatedByAdmin: false,
    activatedAt: "2020-01-01T00:00:00.000Z",
    hrOwnerId: "66aa000000000000000000ee",
    avatarKey: "avatars/someone-else.jpg",
    avatarUrl: "https://evil.test/a.jpg",
    documents: [{ key: "PAN", name: "planted" }],
    lastSeenAt: "2020-01-01T00:00:00.000Z",
    createdAt: "2000-01-01T00:00:00.000Z",
    investmentDeclarations: { hra: 999999 },
    salaryEffectiveDate: "2020-01-01T00:00:00.000Z",
    uiThemePreset: "dark",
    mySpaceAccent: "plum",
    visibleNavGroups: ["Admin"],
    status: "INACTIVE",
    roles: ["ADMIN"],
    role: "ADMIN",
    passwordHash: "planted",
    onboardingSnapshot: { x: 1 },
  };
  const SEED = {
    loginDisabled: true,
    loginDisabledAt: new Date("2026-06-01T00:00:00.000Z"),
    loginDisabledBy: "ops@plumtrips.com",
    loginDisabledReason: "closed on purpose",
    activatedByAdmin: true,
    tempPassword: false,
    bandNumber: 2,
    canRaiseRequest: true,
  };

  for (const [label, ws, roles] of [
    ["HOUSE ADMIN", HOUSE_ID, ["ADMIN"]],
    ["HOUSE HR", HOUSE_ID, ["HR"]],
    ["tenant admin", TENANT_ID, ["TENANT_ADMIN"]],
    ["Super Admin", HOUSE_ID, ["SUPERADMIN"]],
  ] as const) {
    for (const target of ["self", "other"] as const) {
      it(`${label} (${target}): every sensitive field is left unchanged; an allowed field beside them still saves`, async () => {
        const admin = await makeUser(`admin-${label.replace(/\s/g, "")}@plumtrips.com`, [...roles], ws, SEED);
        const other = await makeUser("victim@plumtrips.com", ["EMPLOYEE"], ws, SEED);
        const t = target === "self" ? admin : other;
        signInAs(admin);

        const before = await raw(t._id);
        const res = await put(t._id, { ...SENSITIVE, designation: "Changed" });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const after = await raw(t._id);

        expect(after.designation).toBe("Changed");
        for (const k of Object.keys(SENSITIVE)) {
          expect(JSON.stringify(after[k] ?? null), k).toBe(JSON.stringify(before[k] ?? null));
        }
      });
    }
  }

  it("tenant admin: workspaceId / customerId / businessId / vendorId / accountType / userType are ignored", async () => {
    const admin = await makeUser("tadmin@cust.test", ["TENANT_ADMIN"], TENANT_ID);
    const emp = await makeUser("temp@cust.test", ["EMPLOYEE"], TENANT_ID);
    signInAs(admin);
    const before = await raw(emp._id);
    const res = await put(emp._id, {
      workspaceId: HOUSE_ID, customerId: "C-HOUSE", businessId: "B-HOUSE", vendorId: "V-1",
      accountType: "STAFF", userType: "STAFF", designation: "x",
    });
    expect(res.status).toBe(200);
    const after = await raw(emp._id);
    for (const k of ["workspaceId", "customerId", "businessId", "vendorId", "accountType", "userType"]) {
      expect(String(after[k] ?? ""), k).toBe(String(before[k] ?? ""));
    }
  });

  for (const [label, roles] of [["HOUSE ADMIN", ["ADMIN"]], ["HOUSE HR", ["HR"]]] as const) {
    it(`${label} cannot move a user: the company / persona fields are ignored`, async () => {
      const admin = await makeUser(`h-${roles[0]}@plumtrips.com`, [...roles], HOUSE_ID);
      const emp = await makeUser("hemp@plumtrips.com", ["EMPLOYEE"], HOUSE_ID);
      signInAs(admin);
      const before = await raw(emp._id);
      const res = await put(emp._id, {
        workspaceId: TENANT_ID, customerId: "C-1", businessId: "B-1", vendorId: "V-1",
        accountType: "CUSTOMER", userType: "CUSTOMER", designation: "x",
      });
      expect(res.status).toBe(200);
      const after = await raw(emp._id);
      expect(after.designation).toBe("x");
      for (const k of ["workspaceId", "customerId", "businessId", "vendorId", "accountType", "userType"]) {
        expect(String(after[k] ?? ""), k).toBe(String(before[k] ?? ""));
      }
    });
  }

  it("a Super Admin can still move a user and change the persona fields", async () => {
    const sa = await makeUser("sa-mover@plumtrips.com", ["SUPERADMIN"], HOUSE_ID);
    const emp = await makeUser("moved@plumtrips.com", ["EMPLOYEE"], HOUSE_ID);
    signInAs(sa);
    const res = await put(emp._id, {
      workspaceId: TENANT_ID, customerId: "C-1", businessId: "B-1", vendorId: "V-1",
      accountType: "EMPLOYEE", userType: "EMPLOYEE",
    });
    expect(res.status).toBe(200);
    const after = await raw(emp._id);
    expect(String(after.workspaceId)).toBe(TENANT_ID);
    expect(after.customerId).toBe("C-1");
    expect(after.businessId).toBe("B-1");
    expect(after.vendorId).toBe("V-1");
    expect(after.accountType).toBe("EMPLOYEE");
    expect(after.userType).toBe("EMPLOYEE");
  });
});

describe("the two exploit chains are closed", () => {
  it("account takeover: plant a reset-token hash via PUT, then /auth/reset-password with that token → 400", async () => {
    const admin = await makeUser("hr-attacker@plumtrips.com", ["HR"], HOUSE_ID);
    const victim = await makeUser("owner@plumtrips.com", ["SUPERADMIN"], HOUSE_ID);
    signInAs(admin);

    const token = crypto.randomBytes(32).toString("hex");
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    const plant = await put(victim._id, {
      resetTokenHash: hash,
      resetTokenExpiry: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(plant.status).toBe(200);
    expect((await raw(victim._id)).resetTokenHash).toBeUndefined();

    const passwordBefore = (await raw(victim._id)).passwordHash;
    const reset = await request(app()).post("/api/auth/reset-password").send({ token, newPassword: "Taken0ver!pass" });
    expect(reset.status).toBe(400);
    expect((await raw(victim._id)).passwordHash).toBe(passwordBefore);
  });

  it("demo self-grant: PUT own demoAccess, then /api/admin/demo/start-session → refused", async () => {
    const seed = await makeUser("seed@demo.test", ["EMPLOYEE"], OTHER_TENANT_ID, { isDemoUser: true });
    for (const [ws, roles] of [[TENANT_ID, ["TENANT_ADMIN"]], [HOUSE_ID, ["ADMIN"]]] as const) {
      const admin = await makeUser(`self-${ws}@plumtrips.com`, [...roles], ws);
      signInAs(admin);
      const grant = await put(admin._id, {
        isDemoUser: false,
        demoAccess: { enabled: true, mappedSeedUsers: [String(seed._id)] },
      });
      expect(grant.status).toBe(200);
      expect((await raw(admin._id)).demoAccess?.enabled).not.toBe(true);

      const start = await request(app())
        .post("/api/admin/demo/start-session")
        .send({ targetUserId: String(seed._id), reason: "test" });
      expect(start.status).toBe(403);
      expect(start.body?.error).toBe("demo_access_not_granted");
    }
  });
});

describe("employeeCode is unique within the workspace", () => {
  it("refuses a code another person in the same company already holds → 409, nothing written", async () => {
    const admin = await makeUser("hr3@plumtrips.com", ["HR"], HOUSE_ID);
    await makeUser("holder@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { employeeCode: "PT000500" });
    const emp = await makeUser("mover@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { employeeCode: "PT000501" });
    signInAs(admin);
    const res = await put(emp._id, { employeeCode: "PT000500", designation: "x" });
    expect(res.status).toBe(409);
    expect(res.body?.code).toBe("EMPLOYEE_CODE_TAKEN");
    const after = await raw(emp._id);
    expect(after.employeeCode).toBe("PT000501");
    expect(after.designation).toBeUndefined();
  });

  it("re-sending the person's own code is fine, even when a legacy duplicate exists", async () => {
    const admin = await makeUser("hr4@plumtrips.com", ["HR"], HOUSE_ID);
    await makeUser("dup1@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { employeeCode: "PT000600" });
    const emp = await makeUser("dup2@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { employeeCode: "PT000600" });
    signInAs(admin);
    const res = await put(emp._id, { employeeCode: "PT000600", designation: "y" });
    expect(res.status).toBe(200);
    expect((await raw(emp._id)).designation).toBe("y");
  });

  it("the same code in ANOTHER company is not a clash", async () => {
    await makeUser("elsewhere@cust.test", ["EMPLOYEE"], OTHER_TENANT_ID, { employeeCode: "PT000700" });
    const admin = await makeUser("tadmin2@cust.test", ["TENANT_ADMIN"], TENANT_ID);
    const emp = await makeUser("temp2@cust.test", ["EMPLOYEE"], TENANT_ID, { employeeCode: "PT000701" });
    signInAs(admin);
    const res = await put(emp._id, { employeeCode: "PT000700" });
    expect(res.status).toBe(200);
    expect((await raw(emp._id)).employeeCode).toBe("PT000700");
  });
});

describe("F1 regression: HR editing a Super Admin's profile", () => {
  it("saves the profile fields and leaves the Super Admin's roles alone", async () => {
    const hr = await makeUser("hr5@plumtrips.com", ["HR"], HOUSE_ID);
    const sa = await makeUser("sa@plumtrips.com", ["SUPERADMIN"], HOUSE_ID);
    signInAs(hr);
    const res = await put(sa._id, {
      ...ROUND_TRIP_NOISE,
      roles: ["SUPERADMIN"],
      role: "SUPERADMIN",
      officialEmail: sa.email,
      email: sa.email,
      designation: "Platform Owner",
      bankName: "ICICI",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = await raw(sa._id);
    expect(after.designation).toBe("Platform Owner");
    expect(after.bankName).toBe("ICICI");
    expect(after.roles).toEqual(["SUPERADMIN"]);
  });

  it("but still cannot give SUPERADMIN through hrmsAccessRole / hrmsAccessLevel", async () => {
    const hr = await makeUser("hr6@plumtrips.com", ["HR"], HOUSE_ID);
    const emp = await makeUser("e6@plumtrips.com", ["EMPLOYEE"], HOUSE_ID);
    signInAs(hr);
    expect((await put(emp._id, { hrmsAccessRole: "SUPERADMIN" })).status).toBe(403);
    expect((await put(emp._id, { hrmsAccessLevel: "SUPERADMIN" })).status).toBe(403);
    expect((await raw(emp._id)).roles).toEqual(["EMPLOYEE"]);
  });
});
