import { Schema, model } from "mongoose";

const UnifiedFlightSearchSessionSchema = new Schema(
  {
    searchId: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    workspaceId: { type: String, required: true, index: true },
    providerContexts: {
      type: [
        new Schema(
          {
            resultId: { type: String, required: true },
            provider: { type: String, required: true, trim: true, uppercase: true },
            context: { type: Schema.Types.Mixed, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    quoteContexts: {
      type: [
        new Schema(
          {
            quoteId: { type: String, required: true },
            resultId: { type: String, required: true },
            provider: { type: String, required: true, trim: true, uppercase: true },
            context: { type: Schema.Types.Mixed, required: true },
            createdAt: { type: Date, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    bontonPagination: { type: Schema.Types.Mixed, default: null },
    rankingCriteria: {
      type: [String],
      enum: ["price", "duration", "stops"],
      default: ["price", "duration", "stops"],
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

UnifiedFlightSearchSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default model("UnifiedFlightSearchSession", UnifiedFlightSearchSessionSchema);
