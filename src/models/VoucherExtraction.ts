// apps/backend/src/models/VoucherExtraction.ts
import mongoose, { Schema } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";

export type VoucherStatus = "PROCESSING" | "SUCCESS" | "FAILED";

/**
 * S3 object pointer
 * - bucket/key = source of truth for signed URL generation
 * - url = optional public/console url captured at upload time (not necessarily signed)
 */
const S3Schema = new Schema(
  {
    bucket: { type: String, required: true },
    key: { type: String, required: true },
    url: { type: String, required: true },
  },
  { _id: false }
);

const FileSchema = new Schema(
  {
    originalName: { type: String, required: true },
    mime: { type: String, required: true },
    size: { type: Number, required: true },
  },
  { _id: false }
);

const VoucherExtractionSchema = new Schema(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    customerId: { type: String, index: true }, // legacy
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    /**
     * ✅ Uploaded source file (what user uploaded)
     */
    s3: { type: S3Schema, required: true },
    file: { type: FileSchema, required: true },

    docType: {
      type: String,
      enum: ["hotel", "flight"],
      required: true,
      index: true,
    },

    status: {
      type: String,
      enum: ["PROCESSING", "SUCCESS", "FAILED"],
      default: "PROCESSING",
      index: true,
    },

    // Keep undefined when empty (cleaner than null)
    error: { type: String, default: undefined },

    // Final normalized voucher (schema-safe)
    extractedJson: { type: Schema.Types.Mixed, default: undefined },

    // Raw model output + debug snippets (may be large)
    rawModelResponse: { type: Schema.Types.Mixed, default: undefined },

    // Structured debug (stage, missing fields, timings, etc.)
    errorDetails: { type: Schema.Types.Mixed, default: undefined },

    // Optional analytics metadata (does not break existing routes)
    meta: { type: Schema.Types.Mixed, default: undefined },

    /**
     * ✅ Regenerated PDF artifact (NEW)
     * This is the thing you want to "Open Rendered PDF"
     */
    renderedS3: { type: S3Schema, default: undefined },

    /**
     * Render tracking (NEW)
     * - renderedAt/renderedBy: audit trail
     * - renderedTemplateVersion: tracks PDF template ("v1", "v2"...)
     * - renderedRevision: increments on every render/re-render
     * - renderError: rendering failures should NOT flip extraction to FAILED
     */
    renderedAt: { type: Date, default: undefined },
    renderedBy: { type: Schema.Types.ObjectId, ref: "User", default: undefined },

    renderedTemplateVersion: { type: String, default: "v1" },
    renderedRevision: { type: Number, default: 0 }, // 0 = never rendered, 1..n = render attempts
    renderError: { type: String, default: undefined },

    correctedBy: { type: Schema.Types.ObjectId, ref: "User", default: undefined },
    correctedAt: { type: Date, default: undefined },

    /**
     * Retention (services/voucherRetention.ts). A PDF replaced by a re-render,
     * a correction or a fresh extraction is listed in supersededRenders until
     * the retention run deletes it (deletedAt). The *DeletedAt / rawPurgedAt
     * stamps record what retention removed and when; `s3` stays as the
     * pointer to a deleted source (the schema requires it), renderedS3 is
     * cleared when the PDF is removed.
     */
    supersededRenders: {
      type: [
        new Schema(
          {
            bucket: { type: String },
            key: { type: String, required: true },
            supersededAt: { type: Date, required: true },
            deletedAt: { type: Date, default: undefined },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    sourceDeletedAt: { type: Date, default: undefined },
    renderDeletedAt: { type: Date, default: undefined },
    rawPurgedAt: { type: Date, default: undefined },

    /** Set when a record stuck in PROCESSING was failed with "Timed out" (F-05). */
    timedOutAt: { type: Date, default: undefined },

    /**
     * Hotel and flight: the client-facing price ops typed in ("Display price"),
     * printed on the rendered voucher (on a flight ticket: the fare of the
     * whole booking — every passenger, every leg; computed.roomCharges is
     * then the fare). Deliberately NOT inside extractedJson:
     * it is never read from or prefilled by the source document (a supplier
     * voucher's price is usually our cost), and a correction or re-extraction
     * of extractedJson never touches it. Absent/null = no price printed.
     *
     * Two shapes (the route validates which; the schema only stores):
     *   - single amount { amount, currency, inclusiveOfTaxes } — any currency
     *     for older records, non-INR only for new ones;
     *   - GST price (INR) { kind: "GST", currency: "INR", actualPrice,
     *     quotedPrice, gstMode, gstRate, showGstAmount, computed } — computed
     *     by @plumtrips/shared computeVoucherGst on the server, never taken
     *     from the client. actualPrice is our cost: it never prints, and only
     *     GET /:id (and the display-price routes' reply) return it.
     */
    displayPrice: {
      type: new Schema(
        {
          kind: { type: String, enum: ["GST"] },
          amount: { type: Number },
          currency: { type: String, enum: ["INR", "USD", "AED", "EUR", "GBP", "SGD", "THB"], required: true },
          inclusiveOfTaxes: { type: Boolean },
          actualPrice: { type: Number },
          quotedPrice: { type: Number },
          gstMode: { type: String, enum: ["MARKUP", "FULL"] },
          gstRate: { type: Number, enum: [0, 5, 12, 18] },
          showGstAmount: { type: Boolean },
          computed: {
            roomCharges: { type: Number },
            serviceFee: { type: Number },
            gst: { type: Number },
            total: { type: Number },
            margin: { type: Number },
          },
          setBy: { type: Schema.Types.ObjectId, ref: "User" },
          setAt: { type: Date },
        },
        { _id: false },
      ),
      default: undefined,
    },

    // Demo Platform — captured at extraction time from req.user.isDemoUser so the
    // voucher render path can watermark output without a downstream DB lookup.
    isDemo: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

VoucherExtractionSchema.plugin(workspaceScopePlugin);
VoucherExtractionSchema.index({ workspaceId: 1, bookingId: 1 });
// The voucher queue: every list and count is workspace-pinned, newest first.
VoucherExtractionSchema.index({ workspaceId: 1, createdAt: -1 });

// Helpful compound index for listing + filtering
VoucherExtractionSchema.index({ customerId: 1, createdAt: -1 });
VoucherExtractionSchema.index({
  customerId: 1,
  docType: 1,
  status: 1,
  createdAt: -1,
});

// For admins auditing rendered vs non-rendered
VoucherExtractionSchema.index({ customerId: 1, renderedAt: -1 });

export default mongoose.model("VoucherExtraction", VoucherExtractionSchema);