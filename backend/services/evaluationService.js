"use strict";
/**
 * evaluationService — scores a generated report on three axes that match the
 * project's evaluation framing:
 *   1. structural quality  — schema conformance against the template sections
 *   2. content quality     — citation coverage (deterministic) + faithfulness
 *                            (LLM-as-judge, grounded in the evidence)
 *   3. efficiency          — generation time (measured by the caller/benchmark)
 *
 * The deterministic parts (schema, citations, readability) need no model call.
 * Faithfulness uses an LLM judge; the prompt/parser live here so the controller
 * stays thin and the logic is unit-testable.
 */

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Extract the '##'/'###' headings from a markdown report.
function headings(content) {
  return (String(content || "").match(/^#{2,3}\s+(.+)$/gm) || [])
    .map((h) => h.replace(/^#{2,3}\s+/, "").trim());
}

// Structural quality: how many required template sections are present.
function schemaConformance(content, sections) {
  const have = headings(content).map(norm);
  const required = (sections || []).map((s) => ({ raw: s, n: norm(s) }));
  const missing = [];
  let matched = 0;
  for (const sec of required) {
    const hit = have.some((h) => h === sec.n || h.includes(sec.n) || sec.n.includes(h));
    if (hit) matched += 1; else missing.push(sec.raw);
  }
  const total = required.length || 1;
  return { total: required.length, matched, missing, score: Math.round((matched / total) * 100) };
}

// Content grounding (deterministic): citation references and whether they resolve.
function citationMetrics(content, citations) {
  const text = String(content || "");
  const refs = (text.match(/\[Source\s+\d+\]/gi) || []).map((m) => parseInt(m.replace(/[^\d]/g, ""), 10));
  const distinct = [...new Set(refs)];
  const available = new Set((citations || []).map((c) => Number(c.citationNumber)));
  const unresolved = distinct.filter((n) => available.size && !available.has(n));
  const words = (text.match(/\b[\w'-]+\b/g) || []).length || 1;
  // A section counts as "uncited" if its body has no [Source N] before the next heading.
  // Split on headings; blocks[0] is any preamble before the first heading, so
  // only blocks[1..] are real sections. Count those with no [Source N].
  const blocks = text.split(/^#{2,3}\s+.+$/gm).slice(1);
  const uncitedSections = blocks.filter((b) => b.trim() && !/\[Source\s+\d+\]/i.test(b)).length;
  return {
    refCount: refs.length,
    distinctRefs: distinct.length,
    availableCitations: (citations || []).length,
    unresolvedRefs: unresolved,
    density: +((refs.length / words) * 1000).toFixed(2), // refs per 1000 words
    uncitedSections,
  };
}

function overallScore({ schema, faithfulness }) {
  // Blend when faithfulness is available, else schema-only.
  if (typeof faithfulness === "number") return Math.round(0.5 * schema + 0.5 * faithfulness);
  return schema;
}

/* ----------------------- faithfulness (LLM judge) ----------------------- */
const FAITHFULNESS_SYSTEM =
  "You are a strict evaluation judge. You are given a REPORT and the EVIDENCE it was supposed to be grounded in. " +
  "Judge ONLY whether the report's factual claims are supported by the evidence — not whether they are true in general. " +
  "Pick the main factual claims (up to 15). For each, decide: 'supported' (evidence clearly backs it), " +
  "'partial' (partly backed or overstated), or 'unsupported' (not in the evidence / contradicted). " +
  "Return ONLY valid JSON, no prose, no code fences, in exactly this shape: " +
  '{"claims":[{"claim":"...","verdict":"supported|partial|unsupported","reason":"..."}],' +
  '"supported":0,"partial":0,"unsupported":0}';

function buildFaithfulnessPrompt(reportContent, evidence) {
  const report = String(reportContent || "").slice(0, 12000);
  const ev = String(evidence || "").slice(0, 14000);
  return `REPORT:\n${report}\n\nEVIDENCE:\n${ev}`;
}

function parseJudge(raw) {
  const text = String(raw || "");
  let obj = null;
  try { obj = JSON.parse(text); } catch { /* try to extract */ }
  if (!obj) {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch { /* give up */ } }
  }
  if (!obj || typeof obj !== "object") return null;
  const claims = Array.isArray(obj.claims) ? obj.claims : [];
  const count = (v) => claims.filter((c) => String(c.verdict).toLowerCase() === v).length;
  const supported = Number.isFinite(obj.supported) ? obj.supported : count("supported");
  const partial = Number.isFinite(obj.partial) ? obj.partial : count("partial");
  const unsupported = Number.isFinite(obj.unsupported) ? obj.unsupported : count("unsupported");
  const total = supported + partial + unsupported || claims.length || 0;
  const score = total ? Math.round(((supported + 0.5 * partial) / total) * 100) : null;
  return {
    score,
    supported, partial, unsupported, total,
    claims: claims.slice(0, 15).map((c) => ({
      claim: String(c.claim || "").slice(0, 300),
      verdict: String(c.verdict || "").toLowerCase(),
      reason: String(c.reason || "").slice(0, 300),
    })),
  };
}

module.exports = {
  headings,
  schemaConformance,
  citationMetrics,
  overallScore,
  buildFaithfulnessPrompt,
  parseJudge,
  FAITHFULNESS_SYSTEM,
};
