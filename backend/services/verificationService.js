"use strict";
/**
 * verificationService.js — claim-level grounding.
 *
 * For a finished report, this splits the body into sentences and scores each
 * one against the report's own source chunks using embedding cosine similarity
 * (the chunk vectors are already stored, so this costs ONE embedding batch for
 * the report's sentences — no extra text generation, which keeps it cheap on
 * the free provider tiers). Each sentence is labelled:
 *     supported  — strong match to a source passage
 *     partial    — a weak/indirect match worth a human check
 *     unsupported— no good match in the evidence
 * Headings, list scaffolding, and the "Sources Used" section are not graded.
 *
 * If embeddings are unavailable it falls back to keyword overlap so the feature
 * still returns something rather than failing.
 */

const { embedMany, cosine } = require("./embeddingService");

const SUPPORTED_MIN = parseFloat(process.env.GROUND_SUPPORTED_MIN || "0.68");
const PARTIAL_MIN = parseFloat(process.env.GROUND_PARTIAL_MIN || "0.52");
const MAX_SENTENCES = parseInt(process.env.GROUND_MAX_SENTENCES || "90", 10);

// Split a markdown report into ordered items: headings (not graded) and
// gradeable text sentences. The "Sources Used" / "References" tail is dropped.
function splitClaims(content) {
  let text = String(content || "").replace(/\r\n/g, "\n");
  // Drop the bibliography tail — it is not a factual claim to ground.
  text = text.replace(/\n#{1,6}\s*(sources used|references|bibliography)[\s\S]*$/i, "\n");

  const items = [];
  let order = 0;
  const lines = text.split("\n");
  let para = [];

  const flushPara = () => {
    const joined = para.join(" ").replace(/\s+/g, " ").trim();
    para = [];
    if (!joined) return;
    // Sentence split (keep it simple; abbreviations may over-split, which is harmless here).
    const sentences = joined.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [joined];
    for (const raw of sentences) {
      const s = raw.replace(/^[\s\-*•\d.)]+/, "").trim(); // strip list/number scaffolding
      if (s.replace(/[^a-zA-Z0-9]/g, "").length < 15) continue; // skip tiny fragments
      items.push({ order: order++, type: "text", text: s });
    }
  };

  for (const line of lines) {
    const l = line.trim();
    const h = l.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      flushPara();
      items.push({ order: order++, type: "heading", text: h[1].trim() });
      continue;
    }
    if (!l) { flushPara(); continue; }
    para.push(l);
  }
  flushPara();
  return items;
}

const kw = (t) => new Set(String(t).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
function keywordScore(sentence, chunks) {
  const q = kw(sentence);
  if (!q.size) return 0;
  let best = 0;
  for (const c of chunks) {
    const set = kw(c.text);
    let hit = 0;
    for (const w of q) if (set.has(w)) hit += 1;
    best = Math.max(best, hit / q.size);
  }
  return best;
}

function verdictFor(score) {
  if (score >= SUPPORTED_MIN) return "supported";
  if (score >= PARTIAL_MIN) return "partial";
  return "unsupported";
}

/**
 * groundReport({ content, sources }) → { sentences, summary, method }
 * `sources` must be the report's source docs (with chunk embeddings already
 * populated by the caller via ensureEmbeddings).
 */
async function groundReport({ content, sources }) {
  const items = splitClaims(content);
  const textItems = items.filter((it) => it.type === "text").slice(0, MAX_SENTENCES);

  // Gather the source chunks (with any stored embeddings).
  const chunks = [];
  for (const s of sources || []) {
    for (const c of s.chunks || []) {
      if (c && String(c.text || "").trim()) {
        chunks.push({ text: c.text, embedding: c.embedding, embedModel: s.embedModel, sourceTitle: s.title });
      }
    }
  }

  let method = "embedding";
  let queryVecs = null;
  const embedded = chunks.some((c) => c.embedding && c.embedding.length);
  if (embedded && textItems.length) {
    const res = await embedMany(textItems.map((t) => t.text), "query").catch(() => null);
    if (res && res.vectors.length === textItems.length) {
      queryVecs = { model: res.model, vectors: res.vectors };
    }
  }
  if (!queryVecs) method = "keyword";

  const graded = new Map();
  textItems.forEach((it, idx) => {
    let score = 0, bestSource = "";
    if (queryVecs) {
      const v = queryVecs.vectors[idx];
      for (const c of chunks) {
        if (!c.embedding || !c.embedding.length || c.embedModel !== queryVecs.model) continue;
        const sim = cosine(v, c.embedding);
        if (sim > score) { score = sim; bestSource = c.sourceTitle; }
      }
    } else {
      // keyword fallback
      let best = 0, bs = "";
      for (const c of chunks) {
        const q = kw(it.text); let hit = 0;
        const set = kw(c.text);
        for (const w of q) if (set.has(w)) hit += 1;
        const sc = q.size ? hit / q.size : 0;
        if (sc > best) { best = sc; bs = c.sourceTitle; }
      }
      score = best; bestSource = bs;
    }
    graded.set(it.order, { verdict: verdictFor(score), score: Math.round(score * 100) / 100, bestSource });
  });

  const sentences = items.map((it) => {
    if (it.type !== "text" || !graded.has(it.order)) return { ...it, verdict: "na" };
    return { ...it, ...graded.get(it.order) };
  });

  const counts = { supported: 0, partial: 0, unsupported: 0, na: 0 };
  for (const s of sentences) counts[s.verdict] = (counts[s.verdict] || 0) + 1;
  const graded_total = counts.supported + counts.partial + counts.unsupported || 1;
  const summary = {
    ...counts,
    gradedTotal: counts.supported + counts.partial + counts.unsupported,
    supportedPct: Math.round((counts.supported / graded_total) * 100),
    method,
    thresholds: { supported: SUPPORTED_MIN, partial: PARTIAL_MIN },
  };
  return { sentences, summary, method };
}

module.exports = { groundReport, splitClaims };
