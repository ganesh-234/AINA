"use strict";
/**
 * issueLogService — durable, append-only record of the problems AINA runs into,
 * so that a human-in-the-loop improvement cycle has real data to work from.
 *
 * The app writes issues here (provider failures and recoveries, server errors,
 * failed generations). A digest groups them into recurring patterns. The digest
 * is meant to be handed to a coding agent (Claude Code) which proposes fixes as
 * a pull request for a human to review and merge. Nothing here changes code or
 * applies anything automatically; it only records and summarizes.
 *
 * Logging is strictly best-effort: it must never throw into a request path.
 */

const fs = require("fs");
const path = require("path");

const LOG_DIR = path.resolve(__dirname, "../logs");
const LOG_FILE = path.join(LOG_DIR, "self-improve.jsonl");
const MAX_MESSAGE = 500;
const MAX_LINES_KEPT = parseInt(process.env.ISSUE_LOG_MAX_LINES || "5000", 10);

function logIssue(issue) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const rec = {
      at: new Date().toISOString(),
      kind: String(issue.kind || "error"),
      source: String(issue.source || "app").slice(0, 120),
      message: String(issue.message || "").slice(0, MAX_MESSAGE),
    };
    if (issue.meta && typeof issue.meta === "object") rec.meta = issue.meta;
    fs.appendFileSync(LOG_FILE, JSON.stringify(rec) + "\n");
  } catch { /* logging must never break the app */ }
}

function readRecent(limit = 1000) {
  try {
    if (!fs.existsSync(LOG_FILE)) return [];
    const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").filter(Boolean);
    // Opportunistic trim so the file cannot grow without bound.
    if (lines.length > MAX_LINES_KEPT) {
      try { fs.writeFileSync(LOG_FILE, lines.slice(-MAX_LINES_KEPT).join("\n") + "\n"); } catch { /* ignore */ }
    }
    return lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// Group issues into recurring patterns by normalizing numbers/ids out of the message.
function buildDigest(limit = 2000) {
  const recent = readRecent(limit);
  const groups = new Map();
  for (const r of recent) {
    const pattern = (r.source + ": " + r.message).replace(/\b\d+\b/g, "#").replace(/\s+/g, " ").slice(0, 180);
    const g = groups.get(pattern) || { pattern, count: 0, source: r.source, kind: r.kind, firstAt: r.at, lastAt: r.at, example: r.message };
    g.count += 1; g.lastAt = r.at;
    groups.set(pattern, g);
  }
  const top = [...groups.values()].sort((a, b) => b.count - a.count);
  const byKind = {};
  for (const r of recent) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  return {
    total: recent.length,
    since: recent[0] ? recent[0].at : null,
    until: recent[recent.length - 1] ? recent[recent.length - 1].at : null,
    byKind: Object.entries(byKind).map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
    groups: top,
  };
}

function digestMarkdown() {
  const d = buildDigest();
  let md = "# AINA self-improvement issue digest\n\n";
  md += `Generated ${new Date().toISOString()}. ${d.total} issue(s) logged`;
  if (d.since) md += ` from ${d.since} to ${d.until}`;
  md += ".\n\n";
  if (!d.total) { md += "No issues logged. Nothing to fix right now.\n"; return md; }
  if (d.byKind.length) {
    md += "## By kind\n\n" + d.byKind.map((k) => `- ${k.kind}: ${k.count}`).join("\n") + "\n\n";
  }
  md += "## Recurring issues (most frequent first)\n\n";
  md += "| Count | Source | Pattern | Last seen |\n| ---: | --- | --- | --- |\n";
  for (const g of d.groups.slice(0, 50)) {
    md += `| ${g.count} | ${g.source.replace(/\|/g, "/")} | ${g.pattern.replace(/\|/g, "/")} | ${g.lastAt} |\n`;
  }
  md += "\n## How to act on this\n\n";
  md += "Hand this digest to a coding agent (for example Claude Code) together with the repository, and ask it to investigate the top recurring issues and open a pull request with proposed fixes. Review and merge each pull request yourself. Do not apply changes automatically.\n";
  return md;
}

module.exports = { logIssue, readRecent, buildDigest, digestMarkdown, LOG_FILE, LOG_DIR };
