"use strict";
/**
 * webSearchService — optional live web search for the follow-up assistant.
 * Supports Tavily (TAVILY_API_KEY) and Brave (BRAVE_API_KEY). If neither key is
 * configured it returns { configured:false, results:[] } so the caller can
 * gracefully fall back to source-only answers and tell the user.
 *
 * Uses the global fetch available in Node 18+.
 */

const TIMEOUT_MS = parseInt(process.env.WEB_SEARCH_TIMEOUT_MS || "9000", 10);

function isConfigured() {
  return Boolean(process.env.TAVILY_API_KEY || process.env.BRAVE_API_KEY);
}

async function withTimeout(promiseFactory) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await promiseFactory(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function tavilySearch(query, limit) {
  const r = await withTimeout((signal) =>
    fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: process.env.TAVILY_API_KEY,
        query,
        max_results: limit,
        search_depth: "basic",
        include_answer: false,
      }),
      signal,
    })
  );
  if (!r.ok) throw new Error(`Tavily HTTP ${r.status}`);
  const j = await r.json();
  return (j.results || []).slice(0, limit).map((x) => ({
    title: x.title || x.url,
    url: x.url,
    snippet: (x.content || "").slice(0, 500),
  }));
}

async function braveSearch(query, limit) {
  const u = new URL("https://api.search.brave.com/res/v1/web/search");
  u.searchParams.set("q", query);
  u.searchParams.set("count", String(limit));
  const r = await withTimeout((signal) =>
    fetch(u, {
      headers: { Accept: "application/json", "X-Subscription-Token": process.env.BRAVE_API_KEY },
      signal,
    })
  );
  if (!r.ok) throw new Error(`Brave HTTP ${r.status}`);
  const j = await r.json();
  const web = (j.web && j.web.results) || [];
  return web.slice(0, limit).map((x) => ({
    title: x.title,
    url: x.url,
    snippet: (x.description || "").replace(/<[^>]+>/g, "").slice(0, 500),
  }));
}

/**
 * webSearch(query, { limit }) → { configured, provider, results, error? }
 */
async function webSearch(query, { limit = 5 } = {}) {
  const q = String(query || "").trim();
  if (!q) return { configured: isConfigured(), provider: null, results: [] };
  if (!isConfigured()) return { configured: false, provider: null, results: [] };
  try {
    if (process.env.TAVILY_API_KEY) {
      return { configured: true, provider: "tavily", results: await tavilySearch(q, limit) };
    }
    return { configured: true, provider: "brave", results: await braveSearch(q, limit) };
  } catch (e) {
    return { configured: true, provider: process.env.TAVILY_API_KEY ? "tavily" : "brave", results: [], error: e.message };
  }
}

module.exports = { webSearch, isConfigured };
