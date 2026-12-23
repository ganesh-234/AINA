"use strict";

const crypto = require("crypto");
const Source = require("../models/Source");
const Report = require("../models/Report");
const { generateResponse, generateResponseStream, getProviderStatus, checkProviders, getSystemHealth } = require("../services/llmService");
const { extractFromBuffer, extractFromUrl } = require("../services/extractService");
const { parseBibliography, MAX_REFERENCES_PER_IMPORT } = require("../services/referenceImportService");
const { resolveTemplate, listTemplates } = require("../services/reportTemplates");
const { generateChainedReport } = require("../services/promptChainService");
const { analyzeSources, buildSynthesisPrompt } = require("../services/parallelReportService");
const { markdownToHtml, markdownToDocx, markdownToPdf } = require("../services/exportService");
const { embedDocuments, embedQuery, cosine, getEmbeddingStatus } = require("../services/embeddingService");
const { buildDocumentIntelligence, chunkStructuredDocument } = require("../services/documentIntelligenceService");
const { analyze, keywordFrequencies, phraseFrequencies, textStats } = require("../services/analysisService");
const { webSearch, isConfigured: webSearchConfigured } = require("../services/webSearchService");
const ReportThread = require("../models/ReportThread");
const issueLog = require("../services/issueLogService");
const evalSvc = require("../services/evaluationService");
const { groundReport: groundReportSvc } = require("../services/verificationService");

/* In-memory cache for "Ask your documents" answers, keyed by question + source set. */
const ASK_CACHE = new Map();
const ASK_CACHE_TTL = parseInt(process.env.ASK_CACHE_TTL_MS || "600000", 10);
const ASK_CACHE_MAX = parseInt(process.env.ASK_CACHE_MAX || "200", 10);
const askCacheKey = (q, ids) => [...ids].sort().join(",") + "::" + String(q).toLowerCase().replace(/\s+/g, " ").trim();
function askCacheGet(k) { const h = ASK_CACHE.get(k); if (!h) return null; if (Date.now() - h.t > ASK_CACHE_TTL) { ASK_CACHE.delete(k); return null; } return h.v; }
function askCacheSet(k, v) { if (ASK_CACHE.size >= ASK_CACHE_MAX) ASK_CACHE.delete(ASK_CACHE.keys().next().value); ASK_CACHE.set(k, { t: Date.now(), v }); }

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */
const MAX_SOURCE_CHARS = 2_000_000;
const MAX_UPLOAD_TOTAL_BYTES = parseInt(process.env.REPORT_UPLOAD_MAX_TOTAL_BYTES || String(50 * 1024 * 1024), 10);
const MAX_EVIDENCE_CHARS = 14_000; // context budget handed to the model when using RAG retrieval
// If the combined source text fits within this budget, feed it ALL to the model
// (long-context mode, no retrieval loss). Above it, fall back to semantic RAG.
const ADAPTIVE_MAX_CHARS = 120_000;

function chunkText(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p, i) => (p.match(/[\s\S]{1,900}(?:\s|$)/g) || []).map((t, j) => ({ index: i * 1000 + j, text: t.trim() })))
    .filter((c) => c.text);
}

const keywords = (text) => new Set(String(text).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
const round3 = (n) => (typeof n === "number" ? Math.round(n * 1000) / 1000 : null);
const snippet = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 240);
const excerpt = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 1400);

function sourceEvidenceItems(source, matchType = "full-context") {
  const stored = (source.chunks || []).filter((chunk) => chunk && String(chunk.text || "").trim());
  const chunks = stored.length ? stored : chunkText(source.content || "");
  return chunks.map((chunk, i) => ({
    sourceId: source._id,
    sourceTitle: source.title,
    chunkIndex: Number.isFinite(Number(chunk.index)) ? Number(chunk.index) : i,
    page: Number(chunk.page) || 0,
    section: String(chunk.section || "").trim(),
    text: String(chunk.text || "").trim(),
    embedding: chunk.embedding,
    embedModel: source.embedModel,
    matchType,
  })).filter((item) => item.text);
}

function evidenceMatch(item) {
  if (item.matchType === "semantic") {
    if (item.score >= 0.75) return "Strong semantic match";
    if (item.score >= 0.45) return "Related semantic match";
    return "Review semantic match";
  }
  if (item.matchType === "keyword") return "Keyword match";
  if (item.matchType === "source-level") return "Source-level parallel analysis";
  return "Provided evidence";
}

// Rank chunks across all selected sources by keyword overlap with the query.
function retrieve(sources, query, limit) {
  const q = keywords(query);
  const scored = sources.flatMap((s) =>
    sourceEvidenceItems(s, "keyword").map((item) => ({
      ...item,
      score: [...q].reduce((n, w) => n + (item.text.toLowerCase().includes(w) ? 1 : 0), 0),
    }))
  );
  // If nothing matched (e.g. very short query), fall back to leading chunks.
  const ranked = scored.some((x) => x.score > 0)
    ? scored.sort((a, b) => b.score - a.score)
    : scored;
  return ranked.slice(0, limit || 12);
}

function buildEvidence(items, maxChars = MAX_EVIDENCE_CHARS) {
  let out = [];
  let citations = [];
  let used = 0;
  let n = 0;
  for (const x of items) {
    const location = [x.section, x.page ? "page " + x.page : ""].filter(Boolean).join(" · ");
    const block = "[Source " + (n + 1) + ": " + x.sourceTitle + (location ? " — " + location : "") + "]\n" + x.text;
    if (used + block.length > maxChars && n > 0) break;
    out.push(block);
    used += block.length;
    n += 1;
    citations.push({
      citationNumber: n,
      sourceId: x.sourceId,
      sourceTitle: x.sourceTitle,
      chunkIndex: x.chunkIndex,
      page: x.page || 0,
      section: x.section || "",
      snippet: snippet(x.text),
      excerpt: excerpt(x.text),
      score: round3(x.score),
      evidenceMatch: evidenceMatch(x),
    });
  }
  return { context: out.join("\n\n"), citations };
}

function sourceLevelCitations(sources) {
  return sources.map((source, index) => {
    const evidence = sourceEvidenceItems(source, "source-level")[0] || {
      sourceId: source._id,
      sourceTitle: source.title,
      chunkIndex: null,
      page: 0,
      section: "",
      text: String(source.content || ""),
      matchType: "source-level",
    };
    return {
      citationNumber: index + 1,
      sourceId: evidence.sourceId,
      sourceTitle: evidence.sourceTitle,
      chunkIndex: evidence.chunkIndex,
      page: evidence.page || 0,
      section: evidence.section || "",
      snippet: snippet(evidence.text),
      excerpt: excerpt(evidence.text),
      score: null,
      evidenceMatch: evidenceMatch(evidence),
    };
  });
}

// Ensure every selected source has chunk embeddings; embed + persist any that
// are missing (e.g. sources created before RAG was added). Mutates in place.
async function ensureEmbeddings(sources) {
  for (const s of sources) {
    const chunks = s.chunks || [];
    if (!chunks.length) continue;
    const missing = chunks.some((c) => !c.embedding || !c.embedding.length);
    if (!missing) continue;
    try {
      const res = await embedDocuments(chunks.map((c) => c.text));
      if (res && res.vectors.length === chunks.length) {
        chunks.forEach((c, i) => { c.embedding = res.vectors[i]; });
        s.embedModel = res.model;
        await Source.updateOne({ _id: s._id }, { $set: { chunks, embedModel: res.model } });
      }
    } catch (e) {
      console.warn("[reports] lazy embedding backfill failed for", String(s._id), e.message);
    }
  }
}

// Semantic retrieval: rank chunks by cosine similarity to the embedded query.
// Falls back to keyword scoring when embeddings are unavailable.
async function semanticRetrieve(sources, query, limit) {
  const q = await embedQuery(query).catch(() => null);
  const flat = sources.flatMap((s) => sourceEvidenceItems(s, "semantic"));
  const usable = q && flat.some((c) => c.embedding && c.embedding.length && c.embedModel === q.model);
  if (!usable) return retrieve(sources, query, limit); // keyword fallback

  return flat
    .map((c) => ({
      ...c,
      score: c.embedding && c.embedModel === q.model ? cosine(q.vector, c.embedding) : -1,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// Clean up common model artifacts so the saved report reads as a finished document:
// unwrap an outer code fence, drop a dangling unterminated fence, and strip
// scratchpad / meta-commentary lines that occasionally leak in.
function sanitizeReport(md) {
  let t = String(md || "").trim();

  // Unwrap a single code fence that wraps the whole document.
  const whole = t.match(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i);
  if (whole) t = whole[1].trim();

  // Drop any preamble before the first heading when it reads as the model
  // narrating or acknowledging the instructions rather than report content.
  const hIdx = t.search(/^#{1,3}\s+\S/m);
  if (hIdx > 0) {
    const pre = t.slice(0, hIdx);
    if (/->|\bI will\b|\bI have (added|included|ensured|noted)\b|\bI've\b|instructions?|pure markdown|code fences?|as requested|as instructed/i.test(pre)) {
      t = t.slice(hIdx);
    }
  }

  // Remove obvious scratchpad asides, reasoning leaks, and rule-echo lines.
  t = t
    .split("\n")
    .filter((line) => {
      const l = line.trim();
      if (/^\*{0,2}note on .*(pars|format|table).*/i.test(l)) return false;
      if (/^\**(let me|let'?s|i will|i'?ll|i need to|first,? i|now i)\b/i.test(l) && l.length < 200) return false;
      if (/->\s*(i will|i have|i've|added|done|noted|this)\b/i.test(l)) return false;
      if (/^\s*\*?\s*".*"\s*->/i.test(l)) return false; // "quoted rule" -> acknowledgment
      return true;
    })
    .join("\n");

  // If code fences are unbalanced, drop the trailing dangling fence.
  if (((t.match(/```/g) || []).length) % 2 === 1) {
    t = t.replace(/```[^\n]*\s*$/, "").trim();
  }

  return t.replace(/\n{3,}/g, "\n\n").trim();
}

// Build the evidence context + citation list for a query, using the adaptive strategy.
async function buildContext(sources, query) {
  const totalChars = sources.reduce((n, s) => n + (s.content ? s.content.length : 0), 0);
  if (totalChars <= ADAPTIVE_MAX_CHARS) {
    const all = buildEvidence(sources.flatMap((source) => sourceEvidenceItems(source)), ADAPTIVE_MAX_CHARS);
    return { ...all, retrievalMode: "long-context" };
  }
  await ensureEmbeddings(sources);
  const selected = await semanticRetrieve(sources, query, 16);
  return { ...buildEvidence(selected), retrievalMode: "semantic-rag" };
}

function reportUserPrompt(tpl, title, objective, context) {
  const sectionList = tpl.sections.map((s, i) => `${i + 1}. ${s}`).join("\n");
  return (
    `Write a complete, well-structured ${tpl.label} titled "${title}".\n` +
    `Objective: ${objective}\n\n` +
    `Cover these sections in order, each as a '##' Markdown heading:\n${sectionList}\n\n` +
    `Requirements:\n` +
    `- Ground every claim in the evidence below and cite as [Source N].\n` +
    `- State clearly when the evidence does not cover a section instead of inventing content.\n` +
    `- Use Markdown tables for structured comparisons where helpful.\n` +
    `- End with a "## Sources Used" section listing each cited source by its title.\n\n` +
    `Begin your response directly with the first '##' section heading. Do not restate, acknowledge, or comment on these instructions.\n\n` +
    `Evidence:\n${context}`
  );
}

// Output budget for report generation. Scales with the number of sources so a
// multi-document report is not truncated mid-section, capped at REPORT_MAX_TOKENS.
const REPORT_MAX_TOKENS = parseInt(process.env.REPORT_MAX_TOKENS || "8000", 10);
const reportTokenBudget = (n) => Math.min(REPORT_MAX_TOKENS, 4000 + 1500 * Math.max(1, n || 1));

const REPORT_GEN_OPTS = (tpl) => ({
  systemPrompt: tpl.system,
  maxTokens: REPORT_MAX_TOKENS,
  temperature: 0.5,
  preserveNewlines: true,
  throwOnFailure: true,
  taskType: "report-generation",
  preferLongContext: true,
  preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
});

// Resolve a boolean flag from the request body, falling back to an env default.
// Accepts true/false, "true"/"false", "on"/"off", 1/0.
function flag(value, envName, envDefault) {
  if (value !== undefined && value !== null && value !== "") {
    if (typeof value === "boolean") return value;
    const v = String(value).toLowerCase();
    if (["true", "on", "1", "yes"].includes(v)) return true;
    if (["false", "off", "0", "no"].includes(v)) return false;
  }
  return (process.env[envName] || envDefault).toLowerCase() !== "off";
}

const isFallbackModelResponse = (text) =>
  /^I.m here to help, but I don.t currently have a connected AI service\./.test(String(text || ""));

function requireLiveModel(text) {
  if (isFallbackModelResponse(text)) {
    throw new Error("No configured AI provider is currently available. Check the Provider health panel and try again.");
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* Source ingestion                                                    */
/* ------------------------------------------------------------------ */
async function persistSource(userId, { title, text, meta }) {
  const content = String(text || "").slice(0, MAX_SOURCE_CHARS);
  let intelligence;
  let chunks;
  try {
    intelligence = buildDocumentIntelligence({ title, text: content, meta: meta || {} });
    chunks = chunkStructuredDocument(intelligence);
  } catch (e) {
    // Source ingestion must remain available for unusual or malformed files.
    console.warn("[reports] document intelligence failed; using plain chunks:", e.message);
    chunks = chunkText(content);
  }
  if (!chunks.length && content) chunks = chunkText(content);

  // Compute semantic embeddings for each chunk (RAG). Non-fatal on failure —
  // retrieval falls back to keyword search when embeddings are absent.
  let embedModel = "";
  try {
    const res = await embedDocuments(chunks.map((c) => c.text));
    if (res && res.vectors.length === chunks.length) {
      chunks.forEach((c, i) => { c.embedding = res.vectors[i]; });
      embedModel = res.model;
    }
  } catch (e) {
    console.warn("[reports] embedding on ingest failed:", e.message);
  }

  const source = await Source.create({
    userId,
    title: (title || "Untitled source").slice(0, 240),
    content,
    chunks,
    embedModel,
    documentType: intelligence?.classification || "other",
    documentMetadata: intelligence?.metadata || {},
    sections: intelligence?.sections || [],
    evidence: intelligence?.evidence || [],
    sourceType: (meta && meta.kind) || "paste",
    originalName: (meta && meta.originalName) || "",
    url: (meta && meta.url) || "",
    pages: (meta && meta.pages) || 0,
    charCount: content.length,
  });
  return {
    _id: source._id,
    title: source.title,
    sourceType: source.sourceType,
    chunkCount: chunks.length,
    charCount: content.length,
    pages: source.pages,
    url: source.url,
    createdAt: source.createdAt,
  };
}

// Paste text
async function createSource(req, res) {
  try {
    const title = String(req.body.title || "").trim();
    const content = String(req.body.content || "").trim();
    if (!title || !content) return res.status(400).json({ error: "A source title and content are required." });
    if (content.length > MAX_SOURCE_CHARS) return res.status(400).json({ error: "Source is too large." });
    const source = await persistSource(req.user.id, { title, text: content, meta: { kind: "paste" } });
    res.status(201).json({ source });
  } catch (e) {
    console.error("[reports] createSource", e);
    res.status(500).json({ error: "Unable to save source." });
  }
}

// File upload (PDF / DOCX / TXT), one or many
async function uploadSources(req, res) {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: "No files were uploaded." });
    const totalBytes = files.reduce((sum, file) => sum + (file.size || file.buffer?.length || 0), 0);
    if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      return res.status(413).json({ error: "The combined upload is too large. Upload fewer or smaller files." });
    }
    const mode = ["ai", "fast", "auto"].includes(req.body.mode) ? req.body.mode : "auto";
    const created = [];
    const failed = [];
    for (const f of files) {
      try {
        const extracted = await extractFromBuffer(f.buffer, { mimetype: f.mimetype, originalName: f.originalname, mode });
        created.push(await persistSource(req.user.id, extracted));
      } catch (err) {
        failed.push({ name: f.originalname, error: err.message });
      }
    }
    if (!created.length) {
      return res.status(422).json({ error: "None of the files could be read.", failed });
    }
    res.status(201).json({ sources: created, failed });
  } catch (e) {
    console.error("[reports] uploadSources", e);
    res.status(500).json({ error: "Unable to process the uploaded files." });
  }
}

// URL / link ingestion
async function addSourceFromUrl(req, res) {
  try {
    const url = String(req.body.url || "").trim();
    if (!url) return res.status(400).json({ error: "A URL is required." });
    const extracted = await extractFromUrl(url);
    if (req.body.title) extracted.title = String(req.body.title).trim();
    const source = await persistSource(req.user.id, extracted);
    res.status(201).json({ source });
  } catch (e) {
    console.error("[reports] addSourceFromUrl", e.message);
    res.status(422).json({ error: e.message || "Unable to read that URL." });
  }
}

// Bibliography ingestion: turn a pasted list of DOI/arXiv/link references into
// independent evidence sources. We never search by title alone because the
// resulting source would be ambiguous and unsuitable for grounded reports.
async function importReferences(req, res) {
  try {
    const bibliography = String(req.body.bibliography || "").trim();
    if (!bibliography) return res.status(400).json({ error: "Paste one or more references first." });
    const references = parseBibliography(bibliography);
    if (!references.length) return res.status(400).json({ error: "No references were found." });
    const created = [];
    const failed = [];
    for (const reference of references.slice(0, MAX_REFERENCES_PER_IMPORT)) {
      if (!reference.url) {
        failed.push({ number: reference.number, title: reference.title, error: "No DOI, arXiv ID, or public link found." });
        continue;
      }
      try {
        const extracted = await extractFromUrl(reference.url);
        if (reference.title && reference.title !== "Untitled reference") extracted.title = reference.title;
        extracted.meta = { ...extracted.meta, referenceNumber: reference.number, referenceKind: reference.kind };
        created.push(await persistSource(req.user.id, extracted));
      } catch (error) {
        failed.push({ number: reference.number, title: reference.title, error: error.message || "Could not retrieve this reference." });
      }
    }
    if (!created.length) {
      return res.status(422).json({ error: "None of the references could be imported.", failed });
    }
    res.status(201).json({ sources: created, failed, detected: references.length });
  } catch (e) {
    console.error("[reports] importReferences", e.message);
    res.status(500).json({ error: "Unable to import the references." });
  }
}

async function listSources(req, res) {
  const sources = await Source.find({ userId: req.user.id })
    .sort({ createdAt: -1 })
    .select("title chunks sourceType documentType originalName url pages charCount folder tags createdAt")
    .lean();
  res.json({
    sources: sources.map((s) => ({
      _id: s._id,
      title: s.title,
      sourceType: s.sourceType,
      documentType: s.documentType || "other",
      chunkCount: (s.chunks || []).length,
      charCount: s.charCount || 0,
      pages: s.pages || 0,
      url: s.url || "",
      collection: s.folder || "",
      tags: s.tags || [],
      createdAt: s.createdAt,
    })),
  });
}

async function updateSource(req, res) {
  try {
    const update = {};
    if (req.body.collection !== undefined) update.folder = String(req.body.collection || "").trim().slice(0, 80);
    if (req.body.title !== undefined) {
      const t = String(req.body.title || "").trim();
      if (t) update.title = t.slice(0, 300);
    }
    if (req.body.tags !== undefined) {
      const tags = Array.isArray(req.body.tags) ? req.body.tags : String(req.body.tags || "").split(",");
      update.tags = [...new Set(tags.map((x) => String(x).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
    }
    if (!Object.keys(update).length) return res.status(400).json({ error: "Nothing to update." });
    const source = await Source.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { $set: update },
      { new: true }
    ).select("title folder tags").lean();
    if (!source) return res.status(404).json({ error: "Source not found." });
    res.json({ ok: true, source: { _id: source._id, title: source.title, collection: source.folder || "", tags: source.tags || [] } });
  } catch (e) {
    console.error("[reports] updateSource", e.message);
    res.status(500).json({ error: e.message || "Unable to update the source." });
  }
}

async function deleteSource(req, res) {
  const r = await Source.deleteOne({ _id: req.params.id, userId: req.user.id });
  if (!r.deletedCount) return res.status(404).json({ error: "Source not found." });
  res.json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Report reads + templates                                            */
/* ------------------------------------------------------------------ */
async function listReports(req, res) {
  res.json({
    reports: await Report.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .select("title objective template templateLabel generationMode status batchId createdAt updatedAt")
      .lean(),
  });
}

async function getReport(req, res) {
  const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
  if (!report) return res.status(404).json({ error: "Report not found." });
  res.json({ report });
}

function getTemplates(_req, res) {
  res.json({ templates: listTemplates() });
}

function getProviders(_req, res) {
  res.json({ providers: getProviderStatus(), embedding: getEmbeddingStatus() });
}

async function getProvidersHealth(_req, res) {
  try {
    res.json({ providers: await checkProviders() });
  } catch (e) {
    res.status(500).json({ error: "Health check failed." });
  }
}

// Run items through an async worker with bounded concurrency (preserves order).
async function runWithConcurrency(items, worker, concurrency) {
  const results = new Array(items.length);
  let cursor = 0;
  async function lane() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, lane);
  await Promise.all(lanes);
  return results;
}

/* ------------------------------------------------------------------ */
/* Report generation                                                   */
/* ------------------------------------------------------------------ */
async function generateOneReport(userId, { title, objective, template, sourceIds, batchId, chain, refine, parallel }) {
  const tpl = resolveTemplate(template);
  const sources = await Source.find({ _id: { $in: sourceIds }, userId }).lean();
  if (!sources.length) throw new Error("No matching sources were found for this report.");

  const { context, retrievalMode, citations: contextCitations } = await buildContext(sources, title + " " + objective);

  const opts = REPORT_GEN_OPTS(tpl);
  opts.maxTokens = reportTokenBudget(sources.length);
  const gen = async (msg, o) => requireLiveModel(await generateResponse([], msg, { ...opts, ...o }));
  const useChain = flag(chain, "REPORT_CHAINING", "on");
  const useParallel = flag(parallel, "REPORT_PARALLEL", "off") && sources.length >= 2;

  let content = "";
  let brief = "";
  let generationMode = "single-pass";
  // Map-reduce reports cite whole per-source analyses; make that distinction
  // explicit instead of pretending a synthesis citation identifies one chunk.
  let citations = contextCitations;

  if (useParallel) {
    const providers = getProviderStatus().filter((p) => p.configured).map((p) => p.key);
    const analyses = await analyzeSources({ tpl, objective, sources, generate: gen, providers });
    content = sanitizeReport(await gen(buildSynthesisPrompt(tpl, title, objective, analyses), {}));
    brief = sanitizeReport(analyses.map((a) => "### " + a.title + "\n" + a.analysis).join("\n\n")).slice(0, 8000);
    generationMode = "parallel-map-reduce";
    citations = sourceLevelCitations(sources);
  } else if (useChain) {
    const r = await generateChainedReport({
      tpl, title, objective, context, opts,
      draftGenerate: gen, auxGenerate: gen,
      refine: flag(refine, "CHAIN_VERIFY", "on"),
    });
    content = sanitizeReport(r.content);
    brief = sanitizeReport(r.brief || "");
    generationMode = r.mode;
  } else {
    content = sanitizeReport(await gen(reportUserPrompt(tpl, title, objective, context), {}));
  }
  console.log(`[reports] "${title}" using ${retrievalMode} / ${generationMode}`);

  const report = await Report.create({
    userId,
    title,
    objective,
    template: tpl.key,
    templateLabel: tpl.label,
    outline: brief,
    content,
    citations,
    retrievalMode,
    generationMode,
    sourceIds: sources.map((s) => s._id),
    sourceTitles: sources.map((s) => s.title),
    status: "complete",
    batchId: batchId || "",
  });
  return report;
}

async function generateReport(req, res) {
  try {
    const title = String(req.body.title || "").trim();
    const objective = String(req.body.objective || "").trim();
    const template = req.body.template || "generic";
    const sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
    if (!title || !objective || !sourceIds.length) {
      return res.status(400).json({ error: "Title, objective, and at least one source are required." });
    }
    const report = await generateOneReport(req.user.id, {
      title, objective, template, sourceIds,
      chain: req.body.chain, refine: req.body.refine, parallel: req.body.parallel,
    });
    res.status(201).json({ report });
  } catch (e) {
    console.error("[reports] generateReport", e.message);
    res.status(500).json({ error: e.message || "Unable to generate the report." });
  }
}

// Batch generation.
// Body A: { jobs: [{title, objective, template, sourceIds}] }
// Body B: { perSource: true, objective, template, sourceIds:[...] }  -> one report per source
async function generateBatch(req, res) {
  try {
    let jobs = Array.isArray(req.body.jobs) ? req.body.jobs : [];

    if (!jobs.length && req.body.perSource) {
      const objective = String(req.body.objective || "").trim();
      const template = req.body.template || "generic";
      const sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
      if (!objective || !sourceIds.length) {
        return res.status(400).json({ error: "An objective and at least one source are required." });
      }
      const sources = await Source.find({ _id: { $in: sourceIds }, userId: req.user.id }).select("title").lean();
      jobs = sources.map((s) => ({
        title: s.title,
        objective,
        template,
        sourceIds: [String(s._id)],
      }));
    }

    if (!jobs.length) return res.status(400).json({ error: "Provide jobs or perSource with sources." });
    if (jobs.length > 50) return res.status(400).json({ error: "A batch is limited to 50 reports at a time." });

    const batchId = crypto.randomUUID();
    // Parallel across the provider pool. Concurrency defaults to the number of
    // configured providers so each in-flight report tends to land on a
    // different provider (round-robin), multiplying throughput.
    const providerCount = getProviderStatus().filter((p) => p.configured).length || 1;
    const concurrency = parseInt(process.env.LLM_BATCH_CONCURRENCY || String(Math.max(2, providerCount)), 10);

    const results = await runWithConcurrency(
      jobs,
      async (job) => {
        const title = String(job.title || "").trim();
        const objective = String(job.objective || "").trim();
        const sourceIds = Array.isArray(job.sourceIds) ? job.sourceIds : [];
        if (!title || !objective || !sourceIds.length) {
          return { title: title || "(untitled)", status: "failed", error: "Missing title, objective, or sources." };
        }
        try {
          const report = await generateOneReport(req.user.id, {
            title,
            objective,
            template: job.template || "generic",
            sourceIds,
            batchId,
            chain: job.chain !== undefined ? job.chain : req.body.chain,
            refine: job.refine !== undefined ? job.refine : req.body.refine,
            parallel: job.parallel !== undefined ? job.parallel : req.body.parallel,
          });
          return { reportId: report._id, title: report.title, status: "complete" };
        } catch (err) {
          return { title, status: "failed", error: err.message };
        }
      },
      concurrency
    );

    res.status(201).json({ batchId, count: results.length, concurrency, results });
  } catch (e) {
    console.error("[reports] generateBatch", e.message);
    res.status(500).json({ error: e.message || "Unable to run the batch." });
  }
}

// Streaming BATCH generation via Server-Sent Events: emits one progress
// event as each report in the batch finishes, so the client can show live
// "N of M done" instead of waiting for the whole batch.
async function generateBatchStream(req, res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (res.flushHeaders) res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  try {
    let jobs = Array.isArray(req.body.jobs) ? req.body.jobs : [];
    if (!jobs.length && req.body.perSource) {
      const objective = String(req.body.objective || "").trim();
      const template = req.body.template || "generic";
      const sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
      if (!objective || !sourceIds.length) {
        send("error", { error: "An objective and at least one source are required." });
        return res.end();
      }
      const sources = await Source.find({ _id: { $in: sourceIds }, userId: req.user.id }).select("title").lean();
      jobs = sources.map((sMeta) => ({ title: sMeta.title, objective, template, sourceIds: [String(sMeta._id)] }));
    }
    if (!jobs.length) { send("error", { error: "Provide jobs or perSource with sources." }); return res.end(); }
    if (jobs.length > 50) { send("error", { error: "A batch is limited to 50 reports at a time." }); return res.end(); }

    const batchId = crypto.randomUUID();
    const providerCount = getProviderStatus().filter((p) => p.configured).length || 1;
    const concurrency = parseInt(process.env.LLM_BATCH_CONCURRENCY || String(Math.max(2, providerCount)), 10);

    send("start", { total: jobs.length, batchId, concurrency });

    let done = 0;
    const results = await runWithConcurrency(
      jobs,
      async (job) => {
        const title = String(job.title || "").trim();
        const objective = String(job.objective || "").trim();
        const sourceIds = Array.isArray(job.sourceIds) ? job.sourceIds : [];
        let out;
        if (!title || !objective || !sourceIds.length) {
          out = { title: title || "(untitled)", status: "failed", error: "Missing title, objective, or sources." };
        } else {
          try {
            const report = await generateOneReport(req.user.id, {
              title, objective, template: job.template || "generic", sourceIds, batchId,
              chain: job.chain !== undefined ? job.chain : req.body.chain,
              refine: job.refine !== undefined ? job.refine : req.body.refine,
              parallel: job.parallel !== undefined ? job.parallel : req.body.parallel,
            });
            out = { reportId: report._id, title: report.title, status: "complete" };
          } catch (err) {
            out = { title, status: "failed", error: err.message };
          }
        }
        done += 1;
        send("progress", { done, total: jobs.length, reportId: out.reportId || null, title: out.title, status: out.status, error: out.error || null });
        return out;
      },
      concurrency
    );

    const completed = results.filter((r) => r.status === "complete");
    send("done", {
      batchId,
      count: results.length,
      completed: completed.length,
      failed: results.length - completed.length,
      firstReportId: (completed[0] && completed[0].reportId) || null,
      results,
    });
    res.end();
  } catch (e) {
    console.error("[reports] generateBatchStream", e.message);
    try { send("error", { error: e.message || "Unable to run the batch." }); } catch { /* client gone */ }
    res.end();
  }
}

// Streaming report generation via Server-Sent Events.
async function generateReportStream(req, res) {
  const title = String(req.body.title || "").trim();
  const objective = String(req.body.objective || "").trim();
  const template = req.body.template || "generic";
  const sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
  if (!title || !objective || !sourceIds.length) {
    return res.status(400).json({ error: "Title, objective, and at least one source are required." });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (res.flushHeaders) res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  try {
    const tpl = resolveTemplate(template);
    const sources = await Source.find({ _id: { $in: sourceIds }, userId: req.user.id }).lean();
    if (!sources.length) {
      send("error", { error: "No matching sources were found." });
      return res.end();
    }
    const { context, retrievalMode, citations: contextCitations } = await buildContext(sources, title + " " + objective);
    send("meta", { retrievalMode });

    const opts = REPORT_GEN_OPTS(tpl);
    opts.maxTokens = reportTokenBudget(sources.length);
    // Non-streaming call used by the analyze/verify steps of the chain.
    const gen = async (msg, o) => {
      const t = await generateResponse([], msg, { ...opts, ...o });
      if (isFallbackModelResponse(t)) throw new Error("The AI provider is unavailable.");
      return t;
    };
    // Streaming call used for the visible draft step.
    const streamDraft = async (msg, o) => {
      const t = await generateResponseStream([], msg, { ...opts, ...o }, (delta) => send("token", { t: delta }));
      if (isFallbackModelResponse(t)) throw new Error("The AI provider is unavailable.");
      return t;
    };

    const useChain = flag(req.body.chain, "REPORT_CHAINING", "on");
    // For the streamed path, verification is off by default so that what the
    // user watches being written is exactly what is saved (the analyze step
    // still runs and grounds the draft). Opt in with refine / CHAIN_VERIFY_STREAM.
    const refine = flag(req.body.refine, "CHAIN_VERIFY_STREAM", "off");
    const useParallel = flag(req.body.parallel, "REPORT_PARALLEL", "off") && sources.length >= 2;

    let finalText = "";
    let brief = "";
    let generationMode = "single-pass";
    let citations = contextCitations;

    if (useParallel) {
      const providers = getProviderStatus().filter((p) => p.configured).map((p) => p.key);
      const analyses = await analyzeSources({ tpl, objective, sources, generate: gen, providers, onStep: (l) => send("step", { label: l }) });
      send("step", { label: "Synthesising report" });
      finalText = sanitizeReport(await streamDraft(buildSynthesisPrompt(tpl, title, objective, analyses), {}));
      brief = sanitizeReport(analyses.map((a) => "### " + a.title + "\n" + a.analysis).join("\n\n")).slice(0, 8000);
      generationMode = "parallel-map-reduce";
      citations = sourceLevelCitations(sources);
    } else if (useChain) {
      const r = await generateChainedReport({
        tpl, title, objective, context, opts,
        draftGenerate: streamDraft, auxGenerate: gen, refine,
        onStep: (name, info) => send("step", { name, ...(info || {}) }),
      });
      finalText = sanitizeReport(r.content);
      brief = sanitizeReport(r.brief || "");
      generationMode = r.mode;
      // If a verify pass rewrote the streamed draft, tell the client to swap in
      // the corrected text before it renders the final report.
      if (generationMode.includes("verified")) send("final", { content: finalText });
    } else {
      finalText = sanitizeReport(await streamDraft(reportUserPrompt(tpl, title, objective, context), {}));
    }

    const report = await Report.create({
      userId: req.user.id,
      title,
      objective,
      template: tpl.key,
      templateLabel: tpl.label,
      outline: brief,
      content: finalText,
      citations,
      retrievalMode,
      generationMode,
      sourceIds: sources.map((s) => s._id),
      sourceTitles: sources.map((s) => s.title),
      status: "complete",
    });
    send("done", { reportId: report._id, citations, retrievalMode, generationMode });
    res.end();
  } catch (e) {
    console.error("[reports] generateReportStream", e.message);
    send("error", { error: e.message || "Generation failed." });
    res.end();
  }
}

/* ------------------------------------------------------------------ */
/* Ask / Chat with documents (RAG Q&A)                                 */
/* ------------------------------------------------------------------ */
async function askDocuments(req, res) {
  try {
    const question = String(req.body.question || "").trim();
    const sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
    if (!question || !sourceIds.length) {
      return res.status(400).json({ error: "A question and at least one source are required." });
    }
    const ckey = askCacheKey(question, sourceIds);
    const cachedAns = askCacheGet(ckey);
    if (cachedAns) return res.json({ ...cachedAns, cached: true });
    const sources = await Source.find({ _id: { $in: sourceIds }, userId: req.user.id }).lean();
    if (!sources.length) return res.status(404).json({ error: "No matching sources were found." });

    await ensureEmbeddings(sources);
    const selected = await semanticRetrieve(sources, question, 8);
    const evidence = buildEvidence(selected);
    const context = evidence.context;
    const system =
      "You are AINA, answering questions strictly from the supplied evidence about the user's own documents. " +
      "Cite supporting claims as [Source N]. If the evidence does not contain the answer, say so plainly instead of guessing. " +
      "Be concise and accurate. Answer directly — do not restate, acknowledge, or comment on these instructions, and do not wrap your answer in code fences.";
    const answer = sanitizeReport(
      requireLiveModel(
        await generateResponse([], `Question: ${question}\n\nEvidence:\n${context}`, {
          systemPrompt: system,
          maxTokens: 1500,
          temperature: 0.3,
          preserveNewlines: true,
          throwOnFailure: true,
          preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
        })
      )
    );
    const citations = evidence.citations.slice(0, 6);
    askCacheSet(ckey, { answer, citations });
    res.json({ answer, citations });
  } catch (e) {
    console.error("[reports] askDocuments", e.message);
    res.status(500).json({ error: e.message || "Unable to answer that question." });
  }
}

/* ------------------------------------------------------------------ */
/* Report management                                                   */
/* ------------------------------------------------------------------ */
async function renameReport(req, res) {
  const title = String(req.body.title || "").trim();
  if (!title) return res.status(400).json({ error: "A title is required." });
  const report = await Report.findOneAndUpdate(
    { _id: req.params.id, userId: req.user.id },
    { $set: { title: title.slice(0, 240) } },
    { new: true }
  ).lean();
  if (!report) return res.status(404).json({ error: "Report not found." });
  res.json({ report });
}

async function deleteReport(req, res) {
  const r = await Report.deleteOne({ _id: req.params.id, userId: req.user.id });
  if (!r.deletedCount) return res.status(404).json({ error: "Report not found." });
  res.json({ ok: true });
}

async function duplicateReport(req, res) {
  const src = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
  if (!src) return res.status(404).json({ error: "Report not found." });
  const copy = await Report.create({
    userId: req.user.id,
    title: (src.title || "Report") + " (copy)",
    objective: src.objective,
    template: src.template,
    templateLabel: src.templateLabel,
    outline: src.outline,
    content: src.content,
    citations: src.citations,
    retrievalMode: src.retrievalMode,
    sourceIds: src.sourceIds,
    sourceTitles: src.sourceTitles,
    status: src.status,
    batchId: "",
  });
  res.status(201).json({ report: copy });
}

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */
function safeFilename(title) {
  return (String(title || "report").replace(/[^\w\d-]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "") || "report").slice(0, 80);
}

// Old reports can contain the same saved follow-up more than once (for
// example after a double click). Keep stored content intact, but make every
// new export concise by omitting repeated substantial Markdown blocks.
function cleanExportMarkdown(markdown) {
  const text = String(markdown || "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  const seen = new Set();
  return text.split(/(\n\s*\n+)/).filter((part) => {
    const normalized = part.replace(/\s+/g, " ").trim().toLowerCase();
    if (normalized.length < 160 || /^#{1,6}\s/.test(normalized)) return true;
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  }).join("");
}

// Build the markdown that gets exported — optionally augmented with a
// statistical-analysis section and the follow-up Q&A thread.
async function buildExportMarkdown(report, { includeAnalysis, includeQA, userId }) {
  let md = cleanExportMarkdown(report.content || "");

  if (includeAnalysis) {
    const content = report.content || "";
    const st = textStats(content);
    const kw = keywordFrequencies(content, 15);
    const ph = phraseFrequencies(content, 10);
    let a = "\n\n---\n\n## Statistical Analysis\n\n";
    a += `**Words:** ${st.words.toLocaleString()} · **Sentences:** ${st.sentences.toLocaleString()} · `;
    a += `**Unique terms:** ${st.uniqueTerms.toLocaleString()} · **Avg words/sentence:** ${st.avgWordsPerSentence} · `;
    a += `**Lexical diversity:** ${st.lexicalDiversity}% · **Reading time:** ${st.readingTimeMin} min\n\n`;
    if (kw.length) {
      a += "### Top keywords\n\n| Keyword | Count | Share |\n| --- | --- | --- |\n";
      a += kw.map((k) => `| ${k.term} | ${k.count} | ${k.pct}% |`).join("\n") + "\n\n";
    }
    if (ph.length) {
      a += "### Key phrases\n\n" + ph.map((p) => `- ${p.term} (×${p.count})`).join("\n") + "\n";
    }
    md += a;
  }

  if (includeQA) {
    try {
      const thread = await ReportThread.findOne({ userId, reportId: report._id }).lean();
      // Export at most the last four exchanges. A full long-running chat is
      // available separately as Markdown and should not turn a report export
      // into dozens of pages.
      const msgs = ((thread && thread.messages) || []).slice(-8);
      if (msgs.length) {
        let q = "\n\n---\n\n## Follow-up Questions & Answers\n\n";
        for (const m of msgs) {
          if (m.role === "user") q += `**Q: ${m.content}**\n\n`;
          else {
            const answer = cleanExportMarkdown(m.content || "");
            const boundedAnswer = answer.length > 8000 ? `${answer.slice(0, 8000).trim()}\n\n_[Answer shortened for this report export. Export the follow-up thread for the full response.]_` : answer;
            q += `${boundedAnswer}\n\n`;
            if (m.web && m.web.length) {
              q += "_Web sources:_\n" + m.web.map((w, i) => `- [${w.title}](${w.url})`).join("\n") + "\n\n";
            }
          }
        }
        md += q;
      }
    } catch { /* non-fatal */ }
  }
  return cleanExportMarkdown(md);
}

async function exportReport(req, res) {
  try {
    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!report) return res.status(404).json({ error: "Report not found." });

    const format = String(req.query.format || "pdf").toLowerCase();
    const meta = {
      title: report.title,
      template: report.templateLabel || report.template,
      objective: report.objective,
      generatedAt: new Date(report.createdAt || Date.now()).toISOString().slice(0, 10),
    };
    const base = safeFilename(report.title);
    const includeAnalysis = req.query.analysis === "1" || req.query.analysis === "true";
    const includeQA = req.query.qa === "1" || req.query.qa === "true";
    const outMd = await buildExportMarkdown(report, { includeAnalysis, includeQA, userId: req.user.id });

    if (format === "pdf") {
      const buf = await markdownToPdf(outMd, meta);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${base}.pdf"`);
      return res.send(buf);
    }
    if (format === "docx") {
      const buf = await markdownToDocx(outMd, meta);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      res.setHeader("Content-Disposition", `attachment; filename="${base}.docx"`);
      return res.send(Buffer.from(buf));
    }
    if (format === "html") {
      const html = markdownToHtml(outMd, meta);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${base}.html"`);
      return res.send(html);
    }
    if (format === "md" || format === "markdown") {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${base}.md"`);
      return res.send(outMd);
    }
    return res.status(400).json({ error: "Unsupported format. Use pdf, docx, html, or md." });
  } catch (e) {
    console.error("[reports] exportReport", e.message);
    res.status(500).json({ error: "Unable to export the report." });
  }
}


/* ------------------------------------------------------------------ */
/* Statistical / keyword analysis                                      */
/* ------------------------------------------------------------------ */
async function analyzeReports(req, res) {
  try {
    const scope = ["report", "library", "compare"].includes(req.body.scope) ? req.body.scope : "library";
    if (scope === "report") {
      const reportId = String(req.body.reportId || "");
      if (!reportId) return res.status(400).json({ error: "A reportId is required for report analysis." });
      const report = await Report.findOne({ _id: reportId, userId: req.user.id }).lean();
      if (!report) return res.status(404).json({ error: "Report not found." });
      const ids = (report.sourceIds || []).map(String);
      const sources = ids.length ? await Source.find({ _id: { $in: ids }, userId: req.user.id }).select("title content documentType").lean() : [];
      return res.json({ analysis: analyze({ scope, report, sources }) });
    }
    // library or compare
    let sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
    const query = sourceIds.length
      ? { _id: { $in: sourceIds }, userId: req.user.id }
      : { userId: req.user.id };
    const sources = await Source.find(query).select("title content documentType").lean();
    if (!sources.length) return res.status(404).json({ error: "No sources to analyse. Add sources first." });
    if (scope === "compare" && sources.length < 2) {
      return res.status(400).json({ error: "Select at least two sources to compare." });
    }
    return res.json({ analysis: analyze({ scope, sources }) });
  } catch (e) {
    console.error("[reports] analyzeReports", e.message);
    res.status(500).json({ error: e.message || "Unable to run the analysis." });
  }
}

/* ------------------------------------------------------------------ */
/* Follow-up assistant (report-as-memory, RAG + optional live web)     */
/* ------------------------------------------------------------------ */
const SUGGEST_CACHE = new Map();

async function getReportSuggestions(req, res) {
  try {
    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!report) return res.status(404).json({ error: "Report not found." });
    const cacheKey = String(report._id) + ":" + (report.updatedAt || "");
    if (SUGGEST_CACHE.has(cacheKey)) return res.json({ suggestions: SUGGEST_CACHE.get(cacheKey), cached: true });

    const basis = (report.content || "").slice(0, 6000);
    let suggestions = [];
    try {
      const raw = requireLiveModel(
        await generateResponse([], `Report title: ${report.title}\nObjective: ${report.objective}\n\nReport:\n${basis}`, {
          systemPrompt:
            "You are AINA. From the report above, propose 5 short, specific follow-up questions a reader would naturally ask next " +
            "to explore related information. Return ONLY a JSON array of 5 strings, no prose, no code fences.",
          maxTokens: 400,
          temperature: 0.5,
          throwOnFailure: true,
          preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
        })
      );
      const m = raw.match(/\[[\s\S]*\]/);
      suggestions = JSON.parse(m ? m[0] : raw);
      suggestions = (Array.isArray(suggestions) ? suggestions : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 5);
    } catch {
      suggestions = [
        "What are the main limitations of these findings?",
        "How do these results compare with other studies?",
        "What are the practical implications?",
        "What further research is suggested?",
        "Are there any conflicting results among the sources?",
      ];
    }
    SUGGEST_CACHE.set(cacheKey, suggestions);
    if (SUGGEST_CACHE.size > 200) SUGGEST_CACHE.delete(SUGGEST_CACHE.keys().next().value);
    res.json({ suggestions });
  } catch (e) {
    console.error("[reports] getReportSuggestions", e.message);
    res.status(500).json({ error: e.message || "Unable to generate suggestions." });
  }
}

async function getReportThread(req, res) {
  try {
    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).select("_id").lean();
    if (!report) return res.status(404).json({ error: "Report not found." });
    const thread = await ReportThread.findOne({ userId: req.user.id, reportId: req.params.id }).lean();
    res.json({ messages: (thread && thread.messages) || [], webConfigured: webSearchConfigured() });
  } catch (e) {
    console.error("[reports] getReportThread", e.message);
    res.status(500).json({ error: e.message || "Unable to load the thread." });
  }
}

// Streaming follow-up answer. The report is the memory/context; answers are
// grounded in the report + its sources, plus optional live web results.
async function followupStream(req, res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (res.flushHeaders) res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  try {
    const question = String(req.body.question || "").trim();
    const useWeb = req.body.useWeb === true || req.body.useWeb === "true";
    if (!question) { send("error", { error: "A question is required." }); return res.end(); }

    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!report) { send("error", { error: "Report not found." }); return res.end(); }

    // Report-as-memory: a trimmed copy of the report is always in context.
    const memory = (report.content || "").slice(0, 8000);

    // Multi-turn memory: replay the last few turns of this report's thread.
    let history = [];
    try {
      const prior = await ReportThread.findOne({ userId: req.user.id, reportId: report._id }).lean();
      const msgs = (prior && prior.messages) || [];
      history = msgs.slice(-6).map((m) => ({
        role: m.role === "user" ? "user" : "assistant",
        content: String(m.content || "").slice(0, 1500),
      }));
    } catch { /* non-fatal */ }

    // RAG over the report's own sources.
    const ids = (report.sourceIds || []).map(String);
    let sourceContext = "", citations = [];
    if (ids.length) {
      const sources = await Source.find({ _id: { $in: ids }, userId: req.user.id }).lean();
      if (sources.length) {
        await ensureEmbeddings(sources);
        const selected = await semanticRetrieve(sources, question, 6);
        const evidence = buildEvidence(selected);
        sourceContext = evidence.context;
        citations = (evidence.citations || []).slice(0, 6);
      }
    }

    // Optional live web search.
    let web = [], webNote = null;
    if (useWeb) {
      send("step", { label: "Searching the web…" });
      const ws = await webSearch(question + " " + report.title, { limit: 5 });
      if (!ws.configured) webNote = "Web search is not configured on the server (set TAVILY_API_KEY or BRAVE_API_KEY). Answered from your sources only.";
      else if (ws.error) webNote = "Web search was unavailable; answered from your sources only.";
      web = ws.results || [];
      if (web.length) send("web", { results: web });
    }

    const webContext = web.length
      ? "\n\nLive web results (may be newer than the sources; cite as [Web N]):\n" +
        web.map((w, i) => `[Web ${i + 1}] ${w.title}\n${w.url}\n${w.snippet}`).join("\n\n")
      : "";

    const system =
      "You are AINA, a research assistant helping the user explore a report they just generated. " +
      "The report is provided as your memory. Answer the follow-up question using the report, the source evidence, " +
      "and any live web results. Cite source evidence as [Source N] and web results as [Web N]. " +
      "Clearly distinguish what comes from the user's sources versus the web. If you are unsure or the material does not " +
      "cover it, say so plainly instead of guessing. Be concise and accurate. Do not restate these instructions or use code fences.";

    const prompt =
      `REPORT (memory) — "${report.title}":\n${memory}\n\n` +
      (sourceContext ? `SOURCE EVIDENCE:\n${sourceContext}\n` : "") +
      webContext +
      `\n\nFOLLOW-UP QUESTION: ${question}`;

    send("step", { label: "Thinking…" });
    let acc = "";
    try {
      await generateResponseStream(history, prompt, {
        systemPrompt: system,
        maxTokens: 1500,
        temperature: 0.3,
        preserveNewlines: true,
        throwOnFailure: true,
        preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
      }, (delta) => { acc += delta; send("token", { t: delta }); });
    } catch (err) {
      // Non-streaming fallback.
      acc = requireLiveModel(await generateResponse(history, prompt, {
        systemPrompt: system, maxTokens: 1500, temperature: 0.3, preserveNewlines: true,
        throwOnFailure: true, preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
      }));
      send("final", { content: acc });
    }
    const answer = sanitizeReport(acc);

    // Persist both turns to the thread (best-effort).
    try {
      await ReportThread.findOneAndUpdate(
        { userId: req.user.id, reportId: report._id },
        { $push: { messages: {
          $each: [
            { role: "user", content: question, usedWeb: useWeb, createdAt: new Date() },
            { role: "assistant", content: answer, citations, web, usedWeb: useWeb, createdAt: new Date() },
          ],
        } } },
        { upsert: true, new: true }
      );
    } catch (e) { console.error("[reports] thread persist", e.message); }

    send("done", { citations, web, note: webNote });
    res.end();
  } catch (e) {
    console.error("[reports] followupStream", e.message);
    try { send("error", { error: e.message || "Unable to answer that follow-up." }); } catch { /* client gone */ }
    res.end();
  }
}


// Append a follow-up answer (or any markdown block) into the report body.
async function appendToReport(req, res) {
  try {
    const content = String(req.body.content || "").trim();
    const heading = String(req.body.heading || "").trim();
    if (!content) return res.status(400).json({ error: "Nothing to append." });
    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id });
    if (!report) return res.status(404).json({ error: "Report not found." });

    // Saving a follow-up is intentionally idempotent. A double-click, a slow
    // network retry, or reopening the report must not append the same answer
    // more than once. Whitespace is normalized only for comparison; the first
    // saved version keeps its original Markdown formatting.
    const normalized = (value) => String(value || "").replace(/\s+/g, " ").trim();
    if (normalized(report.content).includes(normalized(content))) {
      return res.json({ ok: true, alreadySaved: true, content: report.content });
    }
    const block = (heading ? `\n\n## ${heading}\n\n` : "\n\n---\n\n") + content + "\n";
    report.content = (report.content || "") + block;
    await report.save();
    res.json({ ok: true, alreadySaved: false, content: report.content });
  } catch (e) {
    console.error("[reports] appendToReport", e.message);
    res.status(500).json({ error: e.message || "Unable to update the report." });
  }
}


/* ------------------------------------------------------------------ */
/* Library dashboard overview                                          */
/* ------------------------------------------------------------------ */
async function getOverview(req, res) {
  try {
    const [sources, reports] = await Promise.all([
      Source.find({ userId: req.user.id }).select("title content documentType charCount createdAt").lean(),
      Report.find({ userId: req.user.id }).sort({ createdAt: -1 }).select("title generationMode template templateLabel createdAt").lean(),
    ]);
    const byTypeMap = {};
    let totalWords = 0, totalChars = 0;
    for (const s of sources) {
      byTypeMap[s.documentType || "other"] = (byTypeMap[s.documentType || "other"] || 0) + 1;
      totalChars += s.charCount || (s.content ? s.content.length : 0);
      totalWords += textStats(s.content || "").words;
    }
    const allText = sources.map((s) => s.content || "").join("\n\n");
    const topThemes = keywordFrequencies(allText, 15);
    res.json({
      overview: {
        sourceCount: sources.length,
        reportCount: reports.length,
        totalWords,
        totalChars,
        byType: Object.entries(byTypeMap).map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
        topThemes,
        recentReports: reports.slice(0, 6).map((r) => ({
          _id: r._id, title: r.title, generationMode: r.generationMode,
          template: r.templateLabel || r.template, createdAt: r.createdAt,
        })),
      },
    });
  } catch (e) {
    console.error("[reports] getOverview", e.message);
    res.status(500).json({ error: e.message || "Unable to build the overview." });
  }
}

/* ------------------------------------------------------------------ */
/* Cross-report synthesis (a report of reports)                        */
/* ------------------------------------------------------------------ */
async function synthesizeReports(req, res) {
  try {
    const reportIds = Array.isArray(req.body.reportIds) ? req.body.reportIds : [];
    if (reportIds.length < 2) return res.status(400).json({ error: "Select at least two reports to synthesize." });
    if (reportIds.length > 12) return res.status(400).json({ error: "You can synthesize up to 12 reports at once." });

    const reports = await Report.find({ _id: { $in: reportIds }, userId: req.user.id })
      .select("title objective content sourceIds").lean();
    if (reports.length < 2) return res.status(404).json({ error: "Could not find at least two of those reports." });

    const title = String(req.body.title || "").trim() || `Synthesis of ${reports.length} reports`;
    const objective = String(req.body.objective || "").trim() ||
      "Integrate the key findings, agreements, disagreements, and gaps across the selected reports into one coherent synthesis.";

    // Each report is trimmed so the combined prompt stays bounded.
    const perReportChars = Math.max(1500, Math.floor(24000 / reports.length));
    const corpus = reports.map((r, i) =>
      `=== REPORT ${i + 1}: ${r.title} ===\nObjective: ${r.objective}\n\n${(r.content || "").slice(0, perReportChars)}`
    ).join("\n\n");

    const system =
      "You are AINA, writing a synthesis across several reports the user already generated. Produce a well-structured " +
      "markdown report that integrates them: a short overview, the main themes that recur, points of agreement, points of " +
      "disagreement or tension, notable gaps, and a concluding synthesis. Attribute claims to reports as [Report N] where it " +
      "helps. Be accurate and do not invent findings that are not in the material. Do not use code fences.";
    const prompt = `Task: ${objective}\n\nTitle: ${title}\n\nSOURCE REPORTS:\n${corpus}`;

    const content = sanitizeReport(requireLiveModel(
      await generateResponse([], prompt, {
        systemPrompt: system, maxTokens: REPORT_MAX_TOKENS, temperature: 0.4,
        preserveNewlines: true, throwOnFailure: true,
        preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
      })
    ));

    const unionSources = Array.from(new Set(reports.flatMap((r) => (r.sourceIds || []).map(String))));
    const doc = await Report.create({
      userId: req.user.id,
      title, objective,
      template: "generic",
      templateLabel: "Cross-report synthesis",
      content,
      status: "complete",
      generationMode: "synthesis",
      sourceIds: unionSources,
      retrievalMode: "synthesis",
      citations: [],
    });
    res.status(201).json({ report: doc.toObject() });
  } catch (e) {
    console.error("[reports] synthesizeReports", e.message);
    res.status(500).json({ error: e.message || "Unable to synthesize the reports." });
  }
}


/* ------------------------------------------------------------------ */
/* Evaluation harness                                                  */
/* ------------------------------------------------------------------ */
async function evaluateReport(req, res) {
  try {
    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!report) return res.status(404).json({ error: "Report not found." });
    const tpl = resolveTemplate(report.template);
    const schema = evalSvc.schemaConformance(report.content, tpl.sections);
    const citations = evalSvc.citationMetrics(report.content, report.citations);
    const stats = textStats(report.content || "");

    const wantFaithful = req.body.faithfulness !== false && String(req.body.faithfulness) !== "false";
    let faithfulness = null, faithNote = null;
    const ids = (report.sourceIds || []).map(String);
    if (wantFaithful && ids.length) {
      try {
        const sources = await Source.find({ _id: { $in: ids }, userId: req.user.id }).lean();
        if (sources.length) {
          const { context } = await buildContext(sources, report.title + " " + report.objective);
          const raw = requireLiveModel(await generateResponse([], evalSvc.buildFaithfulnessPrompt(report.content, context), {
            systemPrompt: evalSvc.FAITHFULNESS_SYSTEM, maxTokens: 1600, temperature: 0,
            throwOnFailure: true, preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
          }));
          faithfulness = evalSvc.parseJudge(raw);
          if (!faithfulness) faithNote = "The judge response could not be parsed; showing deterministic scores only.";
        }
      } catch (e) { faithNote = "Faithfulness check unavailable: " + e.message; }
    } else if (wantFaithful && !ids.length) {
      faithNote = "No linked sources, so faithfulness could not be judged.";
    }

    const overall = evalSvc.overallScore({ schema: schema.score, faithfulness: faithfulness ? faithfulness.score : undefined });
    res.json({
      evaluation: {
        overall, schema, citations, stats, faithfulness, note: faithNote,
        generationMode: report.generationMode, retrievalMode: report.retrievalMode,
      },
    });
  } catch (e) {
    console.error("[reports] evaluateReport", e.message);
    res.status(500).json({ error: e.message || "Unable to evaluate the report." });
  }
}

// Benchmark: generate the SAME report under several pipeline modes using the
// SAME evidence (a fair comparison), timing and scoring each. Results are NOT
// persisted — this is an experiment, not report creation. Streamed over SSE.
const BENCH_MODES = ["single", "chained", "verified", "parallel"];
async function benchmarkGeneration(req, res) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (res.flushHeaders) res.flushHeaders();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  try {
    const objective = String(req.body.objective || "").trim();
    const title = String(req.body.title || "Benchmark report").trim();
    const template = req.body.template || "generic";
    const sourceIds = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
    const wantFaithful = req.body.faithfulness === true || String(req.body.faithfulness) === "true";
    let modes = Array.isArray(req.body.modes) ? req.body.modes.filter((m) => BENCH_MODES.includes(m)) : [];
    if (!modes.length) modes = ["single", "chained", "verified"];
    if (!objective) { send("error", { error: "An objective is required." }); return res.end(); }
    if (!sourceIds.length) { send("error", { error: "Select at least one source." }); return res.end(); }
    if (sourceIds.length > 8) { send("error", { error: "Benchmark is limited to 8 sources." }); return res.end(); }

    const sources = await Source.find({ _id: { $in: sourceIds }, userId: req.user.id }).lean();
    if (!sources.length) { send("error", { error: "No matching sources found." }); return res.end(); }
    const parallelOk = sources.length >= 2;
    modes = modes.filter((m) => m !== "parallel" || parallelOk);

    const tpl = resolveTemplate(template);
    // Build evidence ONCE so every mode is scored against the same context.
    const { context, retrievalMode } = await buildContext(sources, title + " " + objective);
    const opts = REPORT_GEN_OPTS(tpl);
    opts.maxTokens = reportTokenBudget(sources.length);
    const gen = async (msg, o) => requireLiveModel(await generateResponse([], msg, { ...opts, ...o }));

    send("start", { modes, retrievalMode, sourceCount: sources.length });
    const results = [];
    for (const mode of modes) {
      send("step", { label: `Running ${mode}…`, mode });
      const t0 = Date.now();
      let content = "", err = null;
      try {
        if (mode === "single") {
          content = sanitizeReport(await gen(reportUserPrompt(tpl, title, objective, context), {}));
        } else if (mode === "chained" || mode === "verified") {
          const r = await generateChainedReport({
            tpl, title, objective, context, opts,
            draftGenerate: gen, auxGenerate: gen, refine: mode === "verified",
          });
          content = sanitizeReport(r.content);
        } else if (mode === "parallel") {
          const analyses = await analyzeSources({ tpl, objective, sources, generate: gen });
          content = sanitizeReport(await gen(buildSynthesisPrompt(tpl, title, objective, analyses), {}));
        }
      } catch (e) { err = e.message; }
      const ms = Date.now() - t0;

      let row = { mode, ms, error: err };
      if (content) {
        const schema = evalSvc.schemaConformance(content, tpl.sections);
        const cites = evalSvc.citationMetrics(content, []);
        const st = textStats(content);
        let faithScore = null;
        if (wantFaithful) {
          try {
            const raw = requireLiveModel(await generateResponse([], evalSvc.buildFaithfulnessPrompt(content, context), {
              systemPrompt: evalSvc.FAITHFULNESS_SYSTEM, maxTokens: 1200, temperature: 0,
              throwOnFailure: true, preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
            }));
            const j = evalSvc.parseJudge(raw);
            faithScore = j ? j.score : null;
          } catch { /* leave null */ }
        }
        row = { ...row, content, schemaScore: schema.score, missing: schema.missing.length, refCount: cites.refCount, words: st.words, faithfulness: faithScore };
      }
      results.push(row);
      send("result", row);
    }
    send("done", { results });
    res.end();
  } catch (e) {
    console.error("[reports] benchmarkGeneration", e.message);
    try { send("error", { error: e.message || "Benchmark failed." }); } catch { /* client gone */ }
    res.end();
  }
}


// Claim-level grounding: score each sentence of a report against its sources.
async function groundReportHandler(req, res) {
  try {
    const report = await Report.findOne({ _id: req.params.id, userId: req.user.id }).lean();
    if (!report) return res.status(404).json({ error: "Report not found." });
    const ids = (report.sourceIds || []).map(String);
    if (!ids.length) return res.status(400).json({ error: "This report has no linked sources to check against." });
    const sources = await Source.find({ _id: { $in: ids }, userId: req.user.id }).lean();
    if (!sources.length) return res.status(404).json({ error: "Linked sources were not found." });
    await ensureEmbeddings(sources);
    const grounding = await groundReportSvc({ content: report.content, sources });
    res.json({ grounding });
  } catch (e) {
    console.error("[reports] groundReportHandler", e.message);
    res.status(500).json({ error: e.message || "Unable to check grounding." });
  }
}


// System health + self-healing + adaptive tuning snapshot (no model calls).
function getSystemHealthStatus(_req, res) {
  try {
    res.json({ health: getSystemHealth() });
  } catch (e) {
    console.error("[reports] getSystemHealthStatus", e.message);
    res.status(500).json({ error: "Unable to read system health." });
  }
}


// Self-improvement issue digest: grouped recurring problems the app logged, for
// a human to hand to a coding agent. Read-only; applies no changes.
function getIssueDigest(_req, res) {
  try {
    res.json({ digest: issueLog.buildDigest(), markdown: issueLog.digestMarkdown() });
  } catch (e) {
    console.error("[reports] getIssueDigest", e.message);
    res.status(500).json({ error: "Unable to build the issue digest." });
  }
}


// AI content insights: read the source material and extract grounded,
// human-meaningful insights (key findings, causes/risk factors, limitations)
// plus the main themes, with a count of how many documents discuss each theme
// so the UI can draw a graph. Grounded in the supplied content only.
function parseInsightsJson(raw) {
  let obj = null;
  try { obj = JSON.parse(raw); } catch { const m = String(raw).match(/\{[\s\S]*\}/); if (m) { try { obj = JSON.parse(m[0]); } catch { /* */ } } }
  if (!obj || typeof obj !== "object") return null;
  const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 12) : []);
  const nums = Array.isArray(obj.keyNumbers) ? obj.keyNumbers.filter((n) => n && n.label != null && n.value != null).slice(0, 12).map((n) => ({
    label: String(n.label).slice(0, 80),
    value: String(n.value).slice(0, 40),
    unit: String(n.unit || "").slice(0, 24),
  })) : [];
  const series = Array.isArray(obj.series) ? obj.series.filter((ss) => ss && Array.isArray(ss.points) && ss.points.length >= 2).slice(0, 4).map((ss) => ({
    title: String(ss.title || "Series").slice(0, 80),
    xLabel: String(ss.xLabel || "").slice(0, 40),
    yLabel: String(ss.yLabel || "").slice(0, 40),
    points: ss.points.filter((p) => p && p.y != null && isFinite(Number(p.y))).slice(0, 24).map((p) => ({
      x: String(p.x != null ? p.x : "").slice(0, 24),
      y: Number(p.y),
    })),
  })).filter((ss) => ss.points.length >= 2) : [];
  return {
    topic: String(obj.topic || "").slice(0, 120),
    keyFindings: arr(obj.keyFindings),
    causesOrRiskFactors: arr(obj.causesOrRiskFactors),
    limitations: arr(obj.limitations),
    mainThemes: arr(obj.mainThemes),
    keyNumbers: nums,
    series,
  };
}

function themeMentions(themes, sources) {
  const docs = sources.map((s) => String(s.content || "").toLowerCase());
  return themes.map((theme) => {
    const t = theme.toLowerCase();
    const words = t.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
    let mentions = 0;
    for (const d of docs) {
      if (d.includes(t) || (words.length && words.every((w) => d.includes(w)))) mentions += 1;
    }
    return { term: theme, count: mentions };
  }).sort((a, b) => b.count - a.count);
}

async function extractInsights(req, res) {
  try {
    const scope = ["report", "sources"].includes(req.body.scope) ? req.body.scope : "sources";
    let sources = [];
    let objective = "";
    if (scope === "report") {
      const report = await Report.findOne({ _id: req.body.reportId, userId: req.user.id }).lean();
      if (!report) return res.status(404).json({ error: "Report not found." });
      objective = report.objective || "";
      const ids = (report.sourceIds || []).map(String);
      sources = ids.length ? await Source.find({ _id: { $in: ids }, userId: req.user.id }).select("title content documentType").lean() : [];
      if (!sources.length && report.content) sources = [{ title: report.title, content: report.content }];
    } else {
      const ids = Array.isArray(req.body.sourceIds) ? req.body.sourceIds : [];
      const query = ids.length ? { _id: { $in: ids }, userId: req.user.id } : { userId: req.user.id };
      sources = await Source.find(query).select("title content documentType").lean();
    }
    if (!sources.length) return res.status(400).json({ error: "No content to analyse. Add or select sources first." });

    // Bounded corpus so the prompt stays within budget.
    const perDoc = Math.max(1500, Math.floor(16000 / sources.length));
    const corpus = sources.map((s, i) => `[Document ${i + 1}: ${s.title}]\n${String(s.content || "").slice(0, perDoc)}`).join("\n\n");

    const system =
      "You are AINA, extracting structured insights from the user's own documents. Use ONLY the supplied content; do not add outside knowledge. " +
      "Return ONLY valid JSON, no prose, no code fences, in exactly this shape: " +
      '{"topic":"short label","keyFindings":["..."],"causesOrRiskFactors":["..."],"limitations":["..."],"mainThemes":["short phrase",...]}. ' +
      "keyFindings: the most important results or conclusions. causesOrRiskFactors: factors, causes, or risks the content associates with the topic (empty if none). " +
      "limitations: weaknesses, caveats, or gaps the content notes (empty if none). mainThemes: 6 to 10 short topic phrases (2-4 words each) that the documents discuss, suitable as chart labels. " +
      "keyNumbers: up to 12 important quantitative figures actually stated in the content, each as {\"label\":\"what it is\",\"value\":\"the number\",\"unit\":\"unit or %\"} (e.g. sample size, percentages, p-values, measurements); empty if none. " +
      "series: ONLY if the content contains a numeric series suitable for a line or scatter plot (a value across time points, doses, or groups), return up to 4 as {\"title\":\"...\",\"xLabel\":\"...\",\"yLabel\":\"...\",\"points\":[{\"x\":\"label or number\",\"y\":number}]} with at least 2 points each; otherwise return an empty array. Never invent numbers not in the content. Keep every item short and specific.";

    const raw = requireLiveModel(await generateResponse([], `Content:\n${corpus}`, {
      systemPrompt: system, maxTokens: 1800, temperature: 0.2,
      throwOnFailure: true, preferProvider: process.env.REPORT_PREFER_PROVIDER || "gemini",
    }));
    const insights = parseInsightsJson(raw);
    if (!insights) return res.status(502).json({ error: "Could not read the insights response. Try again." });

    const themesChart = themeMentions(insights.mainThemes, sources);
    const typeMap = {};
    for (const src of sources) { const t = src.documentType || "other"; typeMap[t] = (typeMap[t] || 0) + 1; }
    const typeDistribution = Object.entries(typeMap).map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count);
    res.json({ insights, themesChart, typeDistribution, sourceCount: sources.length });
  } catch (e) {
    console.error("[reports] extractInsights", e.message);
    res.status(500).json({ error: e.message || "Unable to extract insights." });
  }
}

module.exports = {
  extractInsights,
  getIssueDigest,
  getSystemHealthStatus,
  updateSource,
  groundReportHandler,
  evaluateReport,
  benchmarkGeneration,
  getOverview,
  synthesizeReports,
  appendToReport,
  analyzeReports,
  getReportSuggestions,
  getReportThread,
  followupStream,
  createSource,
  uploadSources,
  addSourceFromUrl,
  importReferences,
  listSources,
  deleteSource,
  listReports,
  getReport,
  getTemplates,
  getProviders,
  getProvidersHealth,
  generateReport,
  generateReportStream,
  generateBatch,
  generateBatchStream,
  askDocuments,
  renameReport,
  deleteReport,
  duplicateReport,
  exportReport,
  // Pure evidence helpers exposed for deterministic unit coverage.
  __test: { buildEvidence, sourceEvidenceItems, sourceLevelCitations },
};
