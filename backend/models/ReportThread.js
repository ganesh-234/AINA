"use strict";
const mongoose = require("mongoose");

// A follow-up conversation attached to one report. The report itself is the
// "memory": every follow-up answer is grounded in the report plus its sources
// (and optionally live web results). One thread per report per user.
const messageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ["user", "assistant"], required: true },
    content: { type: String, default: "" },
    citations: { type: Array, default: [] },
    web: { type: Array, default: [] },
    usedWeb: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const reportThreadSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    reportId: { type: mongoose.Schema.Types.ObjectId, ref: "Report", required: true, index: true },
    messages: { type: [messageSchema], default: [] },
  },
  { timestamps: true }
);

reportThreadSchema.index({ userId: 1, reportId: 1 }, { unique: true });

module.exports = mongoose.model("ReportThread", reportThreadSchema);
