#!/usr/bin/env node
"use strict";
// Prints the self-improvement issue digest and writes it to self-improve/DIGEST.md
// at the repo root. Run from the backend folder:  node scripts/self-improve-digest.js
const fs = require("fs");
const path = require("path");
const issueLog = require("../services/issueLogService");

const md = issueLog.digestMarkdown();
process.stdout.write(md + "\n");

try {
  const outDir = path.resolve(__dirname, "../../self-improve");
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "DIGEST.md"), md);
  console.error("\n[self-improve] wrote", path.join(outDir, "DIGEST.md"));
} catch (e) {
  console.error("[self-improve] could not write DIGEST.md:", e.message);
}
