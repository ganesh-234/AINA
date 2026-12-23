"use strict";
/**
 * embeddingService.js
 * Semantic embeddings for RAG retrieval and claim grounding.
 *
 * Providers (tried in EMBED_POOL order):
 *   - local      : on-device sentence-transformer via @xenova/transformers
 *                  (default Xenova/all-MiniLM-L6-v2, 384-dim). No API key, no
 *                  quota, no rate limit, and no text leaves the machine — this
 *                  is the dependable default and the right choice for private
 *                  or clinical text.
 *   - gemini     : Gemini native batchEmbedContents (gemini-embedding-001) with
 *                  task types. High quality but the free tier is capped at ~100
 *                  embed requests/min, so it fails on large documents.
 *   - hf         : Hugging Face Inference feature-extraction (uses HF_API_KEY).
 *   - openrouter : OpenAI-compatible embeddings (kept for completeness; note the
 *                  older NVIDIA Nemotron embed models have been retired).
 *
 * Returns null when no provider succeeds, so callers fall back to keyword search.
 * IMPORTANT: a source's chunks and the query/sentence vectors must be produced
 * by the SAME model (callers store `embedModel` and compare like-with-like), so
 * keep EMBED_POOL stable — do not ingest under one provider and ground under
 * another, or every claim will read as unsupported on a dimension mismatch.
 */

const localModelName = () => process.env.LOCAL_EMBED_MODEL?.trim() || "Xenova/all-MiniLM-L6-v2";
const geminiModel = () => process.env.GEMINI_EMBED_MODEL?.trim() || "gemini-embedding-001";
const hfModel = () => process.env.HF_EMBED_MODEL?.trim() || "sentence-transformers/all-MiniLM-L6-v2";
const openrouterModel = () => process.env.OPENROUTER_EMBED_MODEL?.trim() || "openai/text-embedding-3-small";
// Matryoshka dimension reduction keeps Gemini vectors compact (default 768) so
// even large documents stay well under MongoDB's 16MB per-document limit.
const embedDims = () => parseInt(process.env.EMBED_DIMS || "768", 10);

function embedPool() {
  const order = (process.env.EMBED_POOL || "local,gemini")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return order.filter(
    (k) =>
      k === "local" ||
      (k === "gemini" && process.env.GEMINI_API_KEY?.trim()) ||
      (k === "hf" && process.env.HF_API_KEY?.trim()) ||
      (k === "openrouter" && process.env.OPENROUTER_API_KEY?.trim())
  );
}

const clip = (t) => String(t || "").slice(0, 8000);

// fetch with retry on transient 429/503.
async function fetchRetry(url, init, retries = 2) {
  let attempt = 0;
  while (true) {
    const r = await fetch(url, init);
    if ((r.status === 429 || r.status === 503) && attempt < retries) {
      const ra = parseInt(r.headers.get("retry-after") || "0", 10);
      await new Promise((res) => setTimeout(res, Math.min(ra ? ra * 1000 : 400 * Math.pow(2, attempt), 6000)));
      attempt += 1;
      continue;
    }
    return r;
  }
}

// ---------------------------------------------------------------------------
// Local on-device embeddings (@xenova/transformers). Lazy-loaded and cached so
// the model is downloaded/initialised once per process.
// ---------------------------------------------------------------------------
let _localPipePromise = null;
async function getLocalPipe() {
  if (!_localPipePromise) {
    _localPipePromise = (async () => {
      let mod;
      try {
        mod = await import("@xenova/transformers");
      } catch (e) {
        throw new Error(
          "local embeddings need @xenova/transformers — run `npm install @xenova/transformers` (" + e.message + ")"
        );
      }
      mod.env.allowLocalModels = false; // pull from the HF hub cache
      return mod.pipeline("feature-extraction", localModelName());
    })();
  }
  return _localPipePromise;
}

async function localEmbed(texts) {
  const pipe = await getLocalPipe();
  const vectors = [];
  for (const t of texts) {
    const out = await pipe(clip(t), { pooling: "mean", normalize: true });
    vectors.push(Array.from(out.data));
  }
  return { model: localModelName(), vectors };
}

async function geminiEmbed(texts, taskType) {
  const key = process.env.GEMINI_API_KEY.trim();
  const model = geminiModel();
  const vectors = [];
  for (let i = 0; i < texts.length; i += 100) {
    const slice = texts.slice(i, i + 100);
    const body = {
      requests: slice.map((t) => ({
        model: "models/" + model,
        content: { parts: [{ text: clip(t) }] },
        taskType,
        outputDimensionality: embedDims(),
      })),
    };
    const r = await fetchRetry(`https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error?.message || "gemini embed HTTP " + r.status);
    (j.embeddings || []).forEach((e) => vectors.push(e.values));
  }
  return { model, vectors };
}

async function hfEmbed(texts) {
  let InferenceClient;
  try {
    ({ InferenceClient } = await import("@huggingface/inference"));
  } catch (e) {
    throw new Error("hf embeddings need @huggingface/inference (" + e.message + ")");
  }
  const client = new InferenceClient(process.env.HF_API_KEY.trim());
  const model = hfModel();
  const vectors = [];
  // Embed in modest batches; the serverless API accepts an array of inputs.
  for (let i = 0; i < texts.length; i += 32) {
    const slice = texts.slice(i, i + 32).map(clip);
    const out = await client.featureExtraction({ model, inputs: slice });
    for (const row of out) {
      // row is either a vector (number[]) or a token matrix (number[][]).
      vectors.push(Array.isArray(row[0]) ? meanPool(row) : row);
    }
  }
  return { model, vectors };
}

function meanPool(matrix) {
  const n = matrix.length, d = matrix[0].length;
  const out = new Array(d).fill(0);
  for (const row of matrix) for (let j = 0; j < d; j++) out[j] += row[j];
  for (let j = 0; j < d; j++) out[j] /= n;
  return out;
}

async function openrouterEmbed(texts) {
  const key = process.env.OPENROUTER_API_KEY.trim();
  const model = openrouterModel();
  const r = await fetchRetry("https://openrouter.ai/api/v1/embeddings", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: texts.map(clip) }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || "openrouter embed HTTP " + r.status);
  const vectors = (j.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0)).map((d) => d.embedding);
  return { model, vectors };
}

// kind: "document" | "query"
async function embedMany(texts, kind) {
  if (!texts || !texts.length) return { model: "none", vectors: [] };
  const taskType = kind === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";
  for (const p of embedPool()) {
    try {
      let res;
      if (p === "local") res = await localEmbed(texts);
      else if (p === "gemini") res = await geminiEmbed(texts, taskType);
      else if (p === "hf") res = await hfEmbed(texts);
      else res = await openrouterEmbed(texts);
      if (res.vectors.length === texts.length) return res;
      console.warn(`[embed] ${p} returned ${res.vectors.length}/${texts.length} vectors`);
    } catch (e) {
      console.warn(`[embed] ${p} failed: ${e.message}`);
    }
  }
  return null;
}

async function embedDocuments(texts) {
  return embedMany(texts, "document");
}

async function embedQuery(text) {
  const res = await embedMany([text], "query");
  return res && res.vectors.length ? { model: res.model, vector: res.vectors[0] } : null;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const den = Math.sqrt(na) * Math.sqrt(nb);
  return den ? dot / den : -1;
}

function getEmbeddingStatus() {
  return {
    pool: embedPool(),
    localModel: localModelName(),
    geminiModel: geminiModel(),
    hfModel: hfModel(),
    openrouterModel: openrouterModel(),
  };
}

module.exports = { embedDocuments, embedQuery, embedMany, cosine, getEmbeddingStatus };
