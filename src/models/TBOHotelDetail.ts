// apps/backend/src/models/TBOHotelDetail.ts
//
// Stored TBO HotelDetails content (Stage 2 of the hotel search work, see
// docs/audits/hotel-area-search-audit.md §5.3). Filled by the budgeted job in
// services/hotelDetailsSync.ts and, one hotel at a time, when a hotel's
// details page is opened. NOTHING in search reads these collections yet
// (Stage 3 will: locality, coordinates, static content).
//
// Three collections:
//   tbohoteldetails           — one row per hotel (no room details)
//   tbohoteldetailscities     — the job's per-city queue / progress
//   tbohoteldetailssyncruns   — one row per run (log), plus the run lock
import mongoose, { Schema, model } from "mongoose";

const hotelDetailSchema = new Schema(
  {
    hotelCode: { type: String, required: true, unique: true },
    hotelName: { type: String, default: "" },
    // normalizeSearch() of the name / of address + city + country (Stage 3
    // area search; same names as the MR !120 rows, whose text index uses them)
    searchName: { type: String, default: "" },
    localitySearchName: { type: String, default: "" },
    cityCode: { type: String, default: "", index: true },
    cityName: { type: String, default: "" },
    countryCode: { type: String, default: "" },
    countryName: { type: String, default: "" },
    description: { type: String, default: "" }, // TBO HTML, as sent
    facilities: { type: [String], default: [] },
    attractions: { type: [String], default: [] },
    images: { type: [String], default: [] }, // first IMAGE_CAP URLs
    imageCount: { type: Number, default: 0 }, // how many TBO sent
    address: { type: String, default: "" },
    pinCode: { type: String, default: "" },
    phone: { type: String, default: "" },
    rating: { type: String, default: "" },
    // GeoJSON [lng, lat]; absent when TBO has no usable coordinates.
    location: {
      type: { type: String, enum: ["Point"] },
      coordinates: { type: [Number], default: undefined },
    },
    checkInTime: { type: String, default: "" },
    checkOutTime: { type: String, default: "" },
    source: { type: String, enum: ["sync", "on-demand"], default: "sync" },
    fetchedAt: { type: Date, default: Date.now },
  },
  { collection: "tbohoteldetails", timestamps: false },
);
hotelDetailSchema.index({ location: "2dsphere" }, { sparse: true });

export const TBOHotelDetail =
  (mongoose.models["TBOHotelDetail"] as ReturnType<typeof model>) ??
  model("TBOHotelDetail", hotelDetailSchema);

// Per-city queue. priority: 0 = a city we have a hotel booking in,
// 1 = curated (shared/cities.ts, via tbohotelmasters), 2 = rest of the world.
// A city is due when doneAt is missing or older than the refresh interval;
// a failed city waits retryAfter before it is tried again.
const cityProgressSchema = new Schema(
  {
    cityCode: { type: String, required: true, unique: true },
    countryCode: { type: String, default: "" },
    cityName: { type: String, default: "" },
    priority: { type: Number, default: 2 },
    status: { type: String, enum: ["pending", "done", "failed"], default: "pending" },
    hotelCount: { type: Number, default: 0 },
    storedCount: { type: Number, default: 0 },
    missingCount: { type: Number, default: 0 }, // asked for, TBO sent nothing
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
    lastRunAt: { type: Date, default: null },
    doneAt: { type: Date, default: null },
    retryAfter: { type: Date, default: null },
    areasBuiltAt: { type: Date, default: null }, // tbohotelareas rebuilt for this city (Stage 3)
    areasVersion: { type: Number, default: 0 }, // AREA_RULES_VERSION those areas were built with
  },
  { collection: "tbohoteldetailscities", timestamps: false },
);
cityProgressSchema.index({ priority: 1, doneAt: 1 });

export const TBOHotelDetailsCity =
  (mongoose.models["TBOHotelDetailsCity"] as ReturnType<typeof model>) ??
  model("TBOHotelDetailsCity", cityProgressSchema);

// Stage 3 area search: each city's areas, derived from the addresses of its
// stored hotels (services/hotelAreaSearch.ts rebuildAreasForCity). A derived
// cache: a city's rows are replaced each time that city is rebuilt.
const hotelAreaSchema = new Schema(
  {
    key: { type: String, required: true, unique: true }, // cityCode|searchName
    name: { type: String, default: "" },
    searchName: { type: String, default: "" },
    words: { type: [String], default: [] },
    cityCode: { type: String, default: "", index: true },
    cityName: { type: String, default: "" },
    countryCode: { type: String, default: "" },
    hotelCount: { type: Number, default: 0 },
    location: {
      type: { type: String, enum: ["Point"] },
      coordinates: { type: [Number], default: undefined },
    },
    radiusKm: { type: Number, default: 3 },
    builtAt: { type: Date, default: Date.now },
  },
  { collection: "tbohotelareas", timestamps: false },
);
hotelAreaSchema.index({ words: 1 });

export const TBOHotelArea =
  (mongoose.models["TBOHotelArea"] as ReturnType<typeof model>) ??
  model("TBOHotelArea", hotelAreaSchema);

const syncRunSchema = new Schema(
  {
    triggeredBy: { type: String, enum: ["cron", "manual"], default: "cron" },
    scope: { type: String, default: "curated" },
    status: { type: String, enum: ["running", "complete", "partial", "failed"], default: "running" },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
    stopReason: { type: String, default: "" }, // "queue-empty" | "city-budget" | "call-budget" | "time-budget" | "error"
    citiesDone: { type: Number, default: 0 },
    citiesFailed: { type: Number, default: 0 },
    hotelsAsked: { type: Number, default: 0 },
    hotelsStored: { type: Number, default: 0 },
    hotelsMissing: { type: Number, default: 0 },
    hotelsSkippedFresh: { type: Number, default: 0 },
    tboCalls: { type: Number, default: 0 },
    errorCount: { type: Number, default: 0 },
    errors: { type: [String], default: [] }, // first 50
  },
  { collection: "tbohoteldetailssyncruns", timestamps: false },
);
syncRunSchema.index({ startedAt: -1 });

export const TBOHotelDetailsSyncRun =
  (mongoose.models["TBOHotelDetailsSyncRun"] as ReturnType<typeof model>) ??
  model("TBOHotelDetailsSyncRun", syncRunSchema);

// One document, _id "lock": which run holds the job and until when. Stops two
// App Runner instances (both run every cron at a deploy overlap) from running
// at once; the lease ends by itself if an instance dies mid-run.
const syncLockSchema = new Schema(
  {
    _id: { type: String },
    runId: { type: String, default: "" },
    lockedUntil: { type: Date, default: null },
  },
  { collection: "tbohoteldetailssynclock", timestamps: false },
);

export const TBOHotelDetailsSyncLock =
  (mongoose.models["TBOHotelDetailsSyncLock"] as ReturnType<typeof model>) ??
  model("TBOHotelDetailsSyncLock", syncLockSchema);
