// apps/backend/src/services/travelDeskUploads.ts
//
// "Booked by us" files (§24.3 b): the multipart parser and the S3 store, one
// copy for the in-app route (routes/approvals.ts) and the one-time action
// link (routes/actionLinks.ts). Callers refuse before storing anything.
import path from "path";
import multer from "multer";
import { DESK_FILE_TYPES, MAX_DESK_FILE_BYTES, MAX_DESK_FILES } from "./travelDeskPhase.js";

type AnyObj = Record<string, any>;

const deskUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DESK_FILE_BYTES, files: MAX_DESK_FILES },
  fileFilter: (_req, file, cb) => cb(null, DESK_FILE_TYPES.includes(String(file.mimetype || "").toLowerCase())),
});

/** Express middleware: up to MAX_DESK_FILES "files" (PDF / JPEG / PNG, 10 MB each) into req.files. */
export function deskUploadMiddleware(req: AnyObj, res: any, next: any) {
  return deskUpload.array("files", MAX_DESK_FILES)(req as any, res, (err: any) => {
    if (!err) return next();
    const msg =
      err?.code === "LIMIT_FILE_SIZE"
        ? "Each file must be 10 MB or smaller."
        : err?.code === "LIMIT_FILE_COUNT" || err?.code === "LIMIT_UNEXPECTED_FILE"
        ? `Attach at most ${MAX_DESK_FILES} files.`
        : "Upload failed.";
    return res.status(400).json({ ok: false, error: msg, code: "UPLOAD_REFUSED" });
  });
}

export type DeskFile = { filename: string; s3Key: string; contentType: string; size: number };

/** Store the uploaded files under approvals/travel-desk/<request id>. */
export async function storeDeskFiles(ar: AnyObj, files: any[] | undefined, createdBy: string): Promise<DeskFile[]> {
  const out: DeskFile[] = [];
  if (!Array.isArray(files) || !files.length) return out;
  const { uploadBufferToS3 } = await import("../utils/s3Upload.js");
  for (const f of files) {
    const up = await uploadBufferToS3({
      buffer: f.buffer,
      mime: f.mimetype,
      originalName: f.originalname,
      customerId: String(ar.customerId || ""),
      createdBy: createdBy || "travel-desk",
      keyPrefix: `approvals/travel-desk/${String(ar._id)}`,
    });
    out.push({ filename: path.basename(String(f.originalname || "document")).slice(0, 120), s3Key: up.key, contentType: f.mimetype, size: f.size });
  }
  return out;
}

/* §25 B: the per-service split — up to 10 files, each named by a service key (fileKeys). */
const splitUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DESK_FILE_BYTES, files: 10 },
  fileFilter: (_req, file, cb) => cb(null, DESK_FILE_TYPES.includes(String(file.mimetype || "").toLowerCase())),
});

export function deskSplitUploadMiddleware(req: AnyObj, res: any, next: any) {
  return splitUpload.array("files", 10)(req as any, res, (err: any) => {
    if (!err) return next();
    const msg =
      err?.code === "LIMIT_FILE_SIZE"
        ? "Each file must be 10 MB or smaller."
        : err?.code === "LIMIT_FILE_COUNT" || err?.code === "LIMIT_UNEXPECTED_FILE"
        ? "Attach at most 10 files in all."
        : "Upload failed.";
    return res.status(400).json({ ok: false, error: msg, code: "UPLOAD_REFUSED" });
  });
}

/** The split body: items (JSON string or array), fileKeys (JSON string or array), note. Null when unreadable. */
export function splitBody(b: AnyObj): { items: any[]; fileKeys: string[]; note: string } | null {
  try {
    const items = typeof b?.items === "string" ? JSON.parse(b.items) : b?.items;
    const fileKeys = b?.fileKeys === undefined || b?.fileKeys === "" ? [] : typeof b.fileKeys === "string" ? JSON.parse(b.fileKeys) : b.fileKeys;
    if (!Array.isArray(items) || !Array.isArray(fileKeys)) return null;
    return { items, fileKeys: fileKeys.map((k: any) => String(k ?? "")), note: typeof b?.note === "string" ? b.note : "" };
  } catch {
    return null;
  }
}
