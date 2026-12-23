"use strict";
const assert = require("assert");
const { resolveTemplate, listTemplates } = require("../services/reportTemplates");
const { cosine } = require("../services/embeddingService");
const { classifyDocument } = require("../services/documentIntelligenceService");
const { buildSynthesisPrompt } = require("../services/parallelReportService");
const { generateChainedReport } = require("../services/promptChainService");
const { __test: evidence } = require("../controllers/reportControllers");
const { parseBibliography } = require("../services/referenceImportService");

// templates
assert.equal(resolveTemplate("medical").key, "medical");
assert.equal(resolveTemplate("Research paper analysis").key, "research");
assert.equal(resolveTemplate("totally unknown").key, "generic");
assert.ok(listTemplates().length >= 3);

// cosine similarity
assert.ok(Math.abs(cosine([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
assert.ok(Math.abs(cosine([1, 0, 0], [0, 1, 0])) < 1e-9);
assert.equal(cosine([1, 2, 3], null), -1);

// document classification
assert.equal(classifyDocument("", "Abstract Methods Results doi:10.1/x randomized trial"), "research_paper");
assert.equal(classifyDocument("", "patient chief complaint diagnosis medication assessment and plan"), "medical_report");

// synthesis prompt keeps source numbering + template sections
const tpl = resolveTemplate("research");
const sp = buildSynthesisPrompt(tpl, "T", "O", [{ n: 1, title: "A", analysis: "finding x" }, { n: 2, title: "B", analysis: "finding y" }]);
assert.ok(sp.includes("[Source 1: A]") && sp.includes("[Source 2: B]"));
assert.ok(sp.includes(tpl.sections[0]));

// Evidence-map citations retain the exact source chunk and location that was
// placed in the model context, so [Source N] can be resolved in the UI.
const source = {
  _id: "507f1f77bcf86cd799439011",
  title: "Clinical trial",
  content: "unused because structured chunks are present",
  chunks: [{ index: 7, page: 4, section: "Results", text: "Treatment reduced symptom score by 24% (p = 0.02)." }],
};
const packed = evidence.buildEvidence(evidence.sourceEvidenceItems(source), 5000);
assert.ok(packed.context.includes("[Source 1: Clinical trial — Results · page 4]"));
assert.equal(packed.citations.length, 1);
assert.equal(packed.citations[0].citationNumber, 1);
assert.equal(packed.citations[0].chunkIndex, 7);
assert.equal(packed.citations[0].page, 4);
assert.equal(packed.citations[0].section, "Results");
assert.match(packed.citations[0].excerpt, /24%/);

// Bibliographies are resolved from explicit public identifiers, with arXiv
// preferred because it provides a reliable public PDF for source ingestion.
const refs = parseBibliography('[1] Lewis et al. “Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks.” arXiv:2005.11401.\n\n[2] Wu et al. “AI Chains.” doi:10.1145/3491102.3517582. arXiv:2110.01691.');
assert.equal(refs.length, 2);
assert.equal(refs[0].url, "https://arxiv.org/pdf/2005.11401.pdf");
assert.equal(refs[1].url, "https://arxiv.org/pdf/2110.01691.pdf");

// report chain with stubbed model (no network)
(async () => {
  const gen = async (msg) =>
    /EVIDENCE BRIEF/.test(msg) ? "### Findings\n- x [Source 1]"
    : /fact-checking editor/.test(msg) ? "## Summary\nverified body ".repeat(30)
    : "## Summary\ndraft body ".repeat(30);
  const r = await generateChainedReport({
    tpl, title: "T", objective: "O", context: "[Source 1: A]\nx",
    opts: { maxTokens: 50 }, draftGenerate: gen, auxGenerate: gen, refine: true,
  });
  assert.ok(r.content && r.content.length > 0);
  assert.ok(r.steps.some((s) => s.name === "draft" && s.ok));
  console.log("units.test.js: all assertions passed");
})().catch((e) => { console.error("units.test.js FAILED:", e); process.exit(1); });
