"use strict";

// Parse a pasted bibliography without guessing at a title-only search result.
// A reference is importable only when it contains a direct public identifier:
// an arXiv id, DOI, or http(s) URL. This keeps the report evidence traceable.
const MAX_REFERENCES_PER_IMPORT = 12;

function tidy(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function splitReferences(bibliography) {
  const text = String(bibliography || "").replace(/\r\n?/g, "\n").trim();
  if (!text) return [];
  const matches = [...text.matchAll(/(?:^|\n)\s*\[(\d{1,3})\]\s*/g)];
  if (!matches.length) return [{ number: 1, text }];
  return matches.slice(0, MAX_REFERENCES_PER_IMPORT).map((match, index) => ({
    number: Number(match[1]),
    text: text.slice(match.index + match[0].length, matches[index + 1]?.index || text.length).trim(),
  })).filter((reference) => reference.text);
}

function titleFromReference(reference) {
  const quoted = String(reference || "").match(/[\u201c\"]([^\u201d\"]{8,500})[\u201d\"]/);
  return tidy(quoted?.[1]) || "Untitled reference";
}

function cleanUrl(value) {
  return String(value || "").replace(/[),.;\]}]+$/, "");
}

function resolveReference(reference) {
  const text = tidy(reference);
  const title = titleFromReference(text);
  const arxivMatch = text.match(/(?:arXiv\s*:\s*|arxiv\.org\/(?:abs|pdf)\/)(\d{4}\.\d{4,5}(?:v\d+)?)/i)
    || text.match(/\b(\d{4}\.\d{4,5}(?:v\d+)?)\b/);
  if (arxivMatch) {
    const arxivId = arxivMatch[1];
    return { title, kind: "arxiv", identifier: arxivId, url: `https://arxiv.org/pdf/${arxivId}.pdf` };
  }

  const urlMatch = text.match(/https?:\/\/[^\s<>]+/i);
  if (urlMatch) return { title, kind: "url", identifier: cleanUrl(urlMatch[0]), url: cleanUrl(urlMatch[0]) };

  const doiMatch = text.match(/\b(?:doi\s*:\s*)?(10\.\d{4,9}\/[\w.()/:;-]+)\b/i);
  if (doiMatch) {
    const doi = cleanUrl(doiMatch[1]);
    return { title, kind: "doi", identifier: doi, url: `https://doi.org/${doi}` };
  }
  return { title, kind: "unresolved", identifier: "", url: "" };
}

function parseBibliography(bibliography) {
  return splitReferences(bibliography).map((reference) => ({
    number: reference.number,
    reference: tidy(reference.text),
    ...resolveReference(reference.text),
  }));
}

module.exports = { MAX_REFERENCES_PER_IMPORT, splitReferences, resolveReference, parseBibliography };
