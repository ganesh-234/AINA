"use strict";
/**
 * analysisService — lightweight, dependency-free statistical / keyword analysis
 * over the user's sources and generated reports. No external libraries: all
 * tokenisation, frequency and TF-IDF math is done here so it runs anywhere the
 * backend runs.
 */

const STOPWORDS = new Set((
  "a about above after again against all am an and any are aren't as at be because been before being below between both but by can't cannot could couldn't did didn't do does doesn't doing don't down during each few for from further had hadn't has hasn't have haven't having he he'd he'll he's her here here's hers herself him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its itself let's me more most mustn't my myself no nor not of off on once only or other ought our ours ourselves out over own same shan't she she'd she'll she's should shouldn't so some such than that that's the their theirs them themselves then there there's these they they'd they'll they're they've this those through to too under until up very was wasn't we we'd we'll we're we've were weren't what what's when when's where where's which while who who's whom why why's with won't would wouldn't you you'd you'll you're you've your yours yourself yourselves " +
  // common filler / low-signal words in academic + medical text
  "also may using used use based study results result data using within across among however therefore thus whether given due e.g i.e et al figure table fig vs via per towards upon shown show found reported report approach method methods one two three new high low non pre post among many much often several"
).split(/\s+/).filter(Boolean));

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ""))
    .filter((w) => w.length >= 3 && w.length <= 30 && !/^\d+$/.test(w) && !STOPWORDS.has(w));
}

function keywordFrequencies(text, topN = 20) {
  const counts = new Map();
  for (const w of tokenize(text)) counts.set(w, (counts.get(w) || 0) + 1);
  const total = Array.from(counts.values()).reduce((a, b) => a + b, 0) || 1;
  return Array.from(counts.entries())
    .map(([term, count]) => ({ term, count, pct: +((count / total) * 100).toFixed(2) }))
    .sort((a, b) => b.count - a.count)
    .slice(0, topN);
}

// Bigram phrases (two-word terms) — often more meaningful than single words.
function phraseFrequencies(text, topN = 12) {
  const toks = tokenize(text);
  const counts = new Map();
  for (let i = 0; i < toks.length - 1; i++) {
    const phrase = toks[i] + " " + toks[i + 1];
    counts.set(phrase, (counts.get(phrase) || 0) + 1);
  }
  return Array.from(counts.entries())
    .filter(([, c]) => c >= 2)
    .map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, topN);
}

function textStats(text) {
  const raw = String(text || "");
  const words = (raw.match(/\b[\w'-]+\b/g) || []).length;
  const sentences = (raw.match(/[.!?]+(\s|$)/g) || []).length || (raw.trim() ? 1 : 0);
  const chars = raw.length;
  const toks = tokenize(raw);
  const unique = new Set(toks).size;
  return {
    words,
    sentences,
    chars,
    uniqueTerms: unique,
    avgWordsPerSentence: sentences ? +(words / sentences).toFixed(1) : 0,
    lexicalDiversity: toks.length ? +((unique / toks.length) * 100).toFixed(1) : 0,
    readingTimeMin: Math.max(1, Math.round(words / 200)),
  };
}

// TF-IDF across a set of documents → top distinctive terms per document.
function tfidf(docs, topN = 10) {
  const docTokens = docs.map((d) => tokenize(d.text));
  const N = docs.length || 1;
  const df = new Map();
  for (const toks of docTokens) {
    for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  }
  return docs.map((d, i) => {
    const toks = docTokens[i];
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    const len = toks.length || 1;
    const scored = Array.from(tf.entries()).map(([term, c]) => {
      const idf = Math.log(N / (df.get(term) || 1)) + 1;
      return { term, score: +(((c / len) * idf) * 1000).toFixed(2), count: c };
    });
    scored.sort((a, b) => b.score - a.score);
    return { id: d.id, title: d.title, terms: scored.slice(0, topN) };
  });
}

// Shared vs. unique terms when comparing documents.
function compareTerms(docs, topN = 15) {
  const perDoc = docs.map((d) => ({
    id: d.id,
    title: d.title,
    terms: keywordFrequencies(d.text, 60).map((k) => k.term),
  }));
  const freq = new Map();
  for (const d of perDoc) for (const t of new Set(d.terms)) freq.set(t, (freq.get(t) || 0) + 1);
  const shared = Array.from(freq.entries())
    .filter(([, n]) => n === perDoc.length && perDoc.length > 1)
    .map(([term]) => term)
    .slice(0, topN);
  const unique = perDoc.map((d) => ({
    id: d.id,
    title: d.title,
    terms: d.terms.filter((t) => freq.get(t) === 1).slice(0, topN),
  }));
  return { shared, unique };
}

/**
 * analyze — top-level entry.
 * scope: "report" | "library" | "compare"
 *  - report:  { report, sources } → stats + keywords + phrases of the report, per-source stats
 *  - library: { sources }         → aggregate top terms + per-doc stats + tfidf distinctive terms
 *  - compare: { sources }         → side-by-side keywords, shared & unique terms, tfidf
 */
function analyze({ scope, report, sources }) {
  sources = sources || [];
  if (scope === "report") {
    const content = (report && report.content) || "";
    return {
      scope,
      target: report ? { id: String(report._id), title: report.title } : null,
      stats: textStats(content),
      keywords: keywordFrequencies(content, 20),
      phrases: phraseFrequencies(content, 12),
      sources: sources.map((s) => ({
        id: String(s._id),
        title: s.title,
        documentType: s.documentType,
        stats: textStats(s.content || ""),
        keywords: keywordFrequencies(s.content || "", 10),
      })),
    };
  }

  if (scope === "compare") {
    const docs = sources.map((s) => ({ id: String(s._id), title: s.title, text: s.content || "" }));
    return {
      scope,
      docCount: docs.length,
      perDoc: docs.map((d) => ({
        id: d.id,
        title: d.title,
        stats: textStats(d.text),
        keywords: keywordFrequencies(d.text, 12),
      })),
      compare: compareTerms(docs, 15),
      tfidf: tfidf(docs, 10),
    };
  }

  // library (default)
  const docs = sources.map((s) => ({ id: String(s._id), title: s.title, text: s.content || "", documentType: s.documentType }));
  const allText = docs.map((d) => d.text).join("\n\n");
  const byType = {};
  for (const d of docs) byType[d.documentType || "other"] = (byType[d.documentType || "other"] || 0) + 1;
  return {
    scope: "library",
    docCount: docs.length,
    totals: {
      words: docs.reduce((a, d) => a + textStats(d.text).words, 0),
      chars: docs.reduce((a, d) => a + d.text.length, 0),
    },
    byType: Object.entries(byType).map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    keywords: keywordFrequencies(allText, 25),
    phrases: phraseFrequencies(allText, 15),
    perDoc: docs.map((d) => ({ id: d.id, title: d.title, documentType: d.documentType, stats: textStats(d.text) })),
    tfidf: tfidf(docs, 8),
  };
}

module.exports = { analyze, keywordFrequencies, phraseFrequencies, textStats, tfidf, compareTerms, tokenize };
