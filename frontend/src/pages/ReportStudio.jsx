import { useCallback, useEffect, useMemo, useState } from "react";
import { useSelector } from "react-redux";
import axios from "axios";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { ResponsiveContainer, BarChart as RBarChart, Bar, XAxis, YAxis, Tooltip as RTooltip, PieChart, Pie, Cell, LineChart, Line, CartesianGrid } from "recharts";

const CHART_COLORS = ["#6366f1", "#f97316", "#10b981", "#ef4444", "#8b5cf6", "#14b8a6", "#eab308", "#ec4899", "#3b82f6", "#84cc16"];
import { VoiceInput, ReadAloud } from "../components/Accessibility";

const api = import.meta.env.VITE_SERVER_URL;

const toPlain = (md) =>
  String(md || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// The backend stores a citation map for every new report. Convert only known
// [Source N] markers into in-page links; unknown markers remain plain text so
// older reports continue to render normally.
const linkCitationRefs = (markdown, citations = []) => {
  const numbers = new Set(
    citations.map((citation) => Number(citation.citationNumber)).filter((number) => Number.isInteger(number) && number > 0)
  );
  return String(markdown || "").replace(/\[Source\s+(\d+)\]/gi, (label, rawNumber) => {
    const number = Number(rawNumber);
    return numbers.has(number) ? `[${label}](#citation-${number})` : label;
  });
};

const TYPE_BADGE = {
  pdf: "PDF",
  "pdf-ai": "PDF (AI)",
  image: "Image (AI)",
  "url-pdf": "PDF link",
  docx: "DOCX",
  text: "Text",
  url: "Link",
  paste: "Pasted",
  file: "File",
};

const DOC_BADGE = {
  "research-paper": "Research",
  "clinical-trial": "Trial",
  "medical-report": "Medical",
  "review": "Review",
  "case-study": "Case study",
  guideline: "Guideline",
  dataset: "Dataset",
};

function SourceBadge({ type }) {
  return (
    <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
      {TYPE_BADGE[type] || "Source"}
    </span>
  );
}

function BarChart({ data, labelKey = "term", valueKey = "count", color = "bg-orange-500", max }) {
  if (!data || !data.length) return <p className="text-xs text-slate-400">No data.</p>;
  const top = max || Math.max(...data.map((d) => d[valueKey])) || 1;
  return (
    <div className="space-y-1.5">
      {data.map((d, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-40 shrink-0 truncate text-xs text-slate-600 dark:text-slate-300" title={d[labelKey]}>{d[labelKey]}</span>
          <div className="h-3 flex-1 overflow-hidden rounded bg-slate-100 dark:bg-slate-800">
            <div className={"h-full rounded " + color} style={{ width: `${Math.max(3, (d[valueKey] / top) * 100)}%` }} />
          </div>
          <span className="w-10 shrink-0 text-right text-xs tabular-nums text-slate-500">{d[valueKey]}</span>
        </div>
      ))}
    </div>
  );
}

function InsightCard({ title, items }) {
  return (
    <div className="rounded-lg border border-slate-200 p-3 dark:border-slate-700">
      <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h4>
      {items && items.length ? (
        <ul className="list-disc space-y-1 pl-4 text-sm text-slate-700 dark:text-slate-200">
          {items.map((x, i) => <li key={i}>{x}</li>)}
        </ul>
      ) : <p className="text-xs text-slate-400">None found in the content.</p>}
    </div>
  );
}

function StatTile({ label, value }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 text-center dark:border-slate-700 dark:bg-slate-900">
      <div className="text-lg font-bold text-slate-800 dark:text-slate-100">{value}</div>
      <div className="text-[11px] uppercase tracking-wide text-slate-400">{label}</div>
    </div>
  );
}

export default function ReportStudio() {
  const { token } = useSelector((s) => s.auth);
  const headers = useMemo(() => ({ Authorization: "Bearer " + token }), [token]);

  const [tab, setTab] = useState("upload"); // upload | link | references | paste
  const [templates, setTemplates] = useState([]);
  const [sources, setSources] = useState([]);
  const [reports, setReports] = useState([]);
  const [reportSearch, setReportSearch] = useState("");
  const [selected, setSelected] = useState([]);

  const [files, setFiles] = useState([]);
  const [aiExtract, setAiExtract] = useState(false);
  const [url, setUrl] = useState("");
  const [sourceTitle, setSourceTitle] = useState("");
  const [sourceContent, setSourceContent] = useState("");
  const [bibliography, setBibliography] = useState("");

  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [template, setTemplate] = useState("medical");
  const [perSource, setPerSource] = useState(false);

  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [providers, setProviders] = useState([]);
  const [health, setHealth] = useState({});
  const [checking, setChecking] = useState(false);
  const [useStream, setUseStream] = useState(true);
  const [chainMode, setChainMode] = useState(true);
  const [parallelMode, setParallelMode] = useState(false);
  const [chainStep, setChainStep] = useState("");
  const [streamText, setStreamText] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState(null);
  const [answerCitations, setAnswerCitations] = useState([]);
  const [answerCached, setAnswerCached] = useState(false);
  const [asking, setAsking] = useState(false);
  const [sourcesLoaded, setSourcesLoaded] = useState(false);
  const [reportsLoaded, setReportsLoaded] = useState(false);
  const [compactReport, setCompactReport] = useState(false);
  const [showTop, setShowTop] = useState(false);
  const [batchProgress, setBatchProgress] = useState(null);
  const [activeCitationNumber, setActiveCitationNumber] = useState(null);
  // Statistical analysis
  const [analysisScope, setAnalysisScope] = useState("library");
  const [analysisOpen, setAnalysisOpen] = useState(true);
  const [insights, setInsights] = useState(null);
  const [insightsBusy, setInsightsBusy] = useState(false);
  const [analysis, setAnalysis] = useState(null);
  const [analyzing, setAnalyzing] = useState(false);
  // Follow-up assistant (report as memory)
  const [thread, setThread] = useState([]);
  const [followQ, setFollowQ] = useState("");
  const [followBusy, setFollowBusy] = useState(false);
  const [followStream, setFollowStream] = useState("");
  const [followStep, setFollowStep] = useState("");
  const [savingAnswer, setSavingAnswer] = useState("");
  const [savedAnswers, setSavedAnswers] = useState(() => new Set());
  const [suggestions, setSuggestions] = useState([]);
  const [useWebFollow, setUseWebFollow] = useState(false);
  const [webConfigured, setWebConfigured] = useState(true);
  // Dashboard + synthesis + export options
  const [overview, setOverview] = useState(null);
  const [overviewOpen, setOverviewOpen] = useState(true);
  const [systemHealth, setSystemHealth] = useState(null);
  const [healthOpen, setHealthOpen] = useState(false);
  const [synthSelect, setSynthSelect] = useState([]);
  const [synthesizing, setSynthesizing] = useState(false);
  const [exportAnalysis, setExportAnalysis] = useState(false);
  const [exportQA, setExportQA] = useState(false);
  // Evaluation harness
  const [evaluation, setEvaluation] = useState(null);
  const [evaluating, setEvaluating] = useState(false);
  const [benchModes, setBenchModes] = useState(["single", "chained", "verified"]);
  const [benchFaithful, setBenchFaithful] = useState(false);
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchStep, setBenchStep] = useState("");
  const [benchResults, setBenchResults] = useState([]);
  const [benchView, setBenchView] = useState(null);
  // Claim-level grounding
  const [grounding, setGrounding] = useState(null);
  const [groundingBusy, setGroundingBusy] = useState(false);
  // Source organization
  const [sourceSearch, setSourceSearch] = useState("");
  const [collectionFilter, setCollectionFilter] = useState("");
  const [editingSourceId, setEditingSourceId] = useState(null);
  const [editCollection, setEditCollection] = useState("");
  const [editTags, setEditTags] = useState("");

  const loadTemplates = useCallback(async () => {
    try {
      const r = await axios.get(api + "/api/reports/templates", { headers });
      setTemplates(r.data.templates || []);
    } catch { /* non-fatal */ }
  }, [headers]);

  const loadSources = useCallback(async () => {
    try {
      const r = await axios.get(api + "/api/reports/sources", { headers });
      setSources(r.data.sources || []);
    } catch { setError("Could not load your source library."); }
    finally { setSourcesLoaded(true); }
  }, [headers]);

  const loadReports = useCallback(async () => {
    try {
      const r = await axios.get(api + "/api/reports", { headers });
      setReports(r.data.reports || []);
    } catch { /* non-fatal */ }
    finally { setReportsLoaded(true); }
  }, [headers]);

  const loadSystemHealth = useCallback(async () => {
    try { const r = await axios.get(api + "/api/reports/system-health", { headers }); setSystemHealth(r.data.health); }
    catch { /* non-fatal */ }
  }, [headers]);

  const downloadIssueDigest = async () => {
    try {
      const r = await axios.get(api + "/api/reports/issues", { headers });
      const md = r.data.markdown || "# AINA issue digest\n\nNo issues logged.";
      const blob = new Blob([md], { type: "text/markdown" });
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href; a.download = "AINA-issue-digest.md"; document.body.appendChild(a); a.click();
      a.remove(); URL.revokeObjectURL(href);
      flash("Issue digest downloaded. Hand it to a coding agent to propose fixes.");
    } catch { setError("Could not fetch the issue digest."); }
  };

  const loadOverview = useCallback(async () => {
    try { const r = await axios.get(api + "/api/reports/overview", { headers }); setOverview(r.data.overview); }
    catch { /* non-fatal */ }
  }, [headers]);

  const loadProviders = useCallback(async () => {
    try {
      const r = await axios.get(api + "/api/reports/providers", { headers });
      setProviders(r.data.providers || []);
    } catch { /* non-fatal */ }
  }, [headers]);

  const runHealth = useCallback(async () => {
    setChecking(true);
    try {
      const r = await axios.get(api + "/api/reports/providers/health", { headers });
      const map = {};
      (r.data.providers || []).forEach((p) => { map[p.key] = p; });
      setHealth(map);
    } catch { /* non-fatal */ } finally { setChecking(false); }
  }, [headers]);

  useEffect(() => { loadTemplates(); loadSources(); loadReports(); loadProviders(); loadOverview(); loadSystemHealth(); runHealth(); }, [loadTemplates, loadSources, loadReports, loadProviders, loadOverview, loadSystemHealth, runHealth]);

  const flash = (msg) => { setNotice(msg); setTimeout(() => setNotice(""), 4000); };

  const copyText = async (text, label) => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text || "");
      else {
        const ta = document.createElement("textarea");
        ta.value = text || ""; document.body.appendChild(ta); ta.select();
        document.execCommand("copy"); document.body.removeChild(ta);
      }
      flash((label || "Text") + " copied to clipboard.");
    } catch { setError("Could not copy to clipboard."); }
  };

  /* ------------------------- ingestion ------------------------- */
  const uploadFiles = async (e) => {
    e.preventDefault();
    if (!files.length) return;
    setBusy("upload"); setError("");
    try {
      const fd = new FormData();
      [...files].forEach((f) => fd.append("files", f));
      fd.append("mode", aiExtract ? "ai" : "auto");
      const r = await axios.post(api + "/api/reports/sources/upload", fd, {
        headers: { ...headers, "Content-Type": "multipart/form-data" },
      });
      setFiles([]);
      const failed = r.data.failed || [];
      flash(`Added ${r.data.sources.length} source(s).` + (failed.length ? ` ${failed.length} failed.` : ""));
      if (failed.length) setError(failed.map((f) => `${f.name}: ${f.error}`).join(" | "));
      await loadSources();
    } catch (err) {
      setError(err.response?.data?.error || "Upload failed.");
    } finally { setBusy(""); }
  };

  const addUrl = async (e) => {
    e.preventDefault();
    if (!url.trim()) return;
    setBusy("url"); setError("");
    try {
      await axios.post(api + "/api/reports/sources/url", { url }, { headers });
      setUrl(""); flash("Link added to your source library.");
      await loadSources();
    } catch (err) {
      setError(err.response?.data?.error || "Could not read that URL.");
    } finally { setBusy(""); }
  };

  const addPaste = async (e) => {
    e.preventDefault();
    setBusy("paste"); setError("");
    try {
      await axios.post(api + "/api/reports/sources", { title: sourceTitle, content: sourceContent }, { headers });
      setSourceTitle(""); setSourceContent(""); flash("Source saved.");
      await loadSources();
    } catch (err) {
      setError(err.response?.data?.error || "Could not save source.");
    } finally { setBusy(""); }
  };

  const importReferences = async (e) => {
    e.preventDefault();
    if (!bibliography.trim()) return;
    setBusy("references"); setError("");
    try {
      const r = await axios.post(api + "/api/reports/sources/references", { bibliography }, { headers });
      setBibliography("");
      const failed = r.data.failed || [];
      flash(`Imported ${r.data.sources.length} reference${r.data.sources.length === 1 ? "" : "s"}.` + (failed.length ? ` ${failed.length} could not be retrieved.` : ""));
      if (failed.length) setError(failed.map((item) => `[${item.number}] ${item.title}: ${item.error}`).join(" | "));
      await loadSources();
    } catch (err) {
      const failed = err.response?.data?.failed || [];
      setError(err.response?.data?.error || (failed.length ? failed.map((item) => `[${item.number}] ${item.error}`).join(" | ") : "Could not import these references."));
    } finally { setBusy(""); }
  };

  const removeSource = async (id) => {
    if (!window.confirm("Remove this source from your library? Reports already generated are not affected.")) return;
    try {
      await axios.delete(api + "/api/reports/sources/" + id, { headers });
      setSelected((x) => x.filter((v) => v !== id));
      await loadSources();
    } catch { setError("Could not delete source."); }
  };

  const toggle = (id) => setSelected((x) => (x.includes(id) ? x.filter((v) => v !== id) : [...x, id]));

  /* ------------------------- generation ------------------------ */
  const generate = async (e) => {
    e.preventDefault();
    if (!selected.length) return;
    setBusy("generate"); setError(""); setReport(null); setStreamText(""); setChainStep(""); setActiveCitationNumber(null);
    try {
      if (perSource) {
        await streamBatch();
      } else if (useStream) {
        await streamGenerate();
      } else {
        const r = await axios.post(api + "/api/reports/generate",
          { title, objective, template, sourceIds: selected, chain: chainMode, parallel: parallelMode }, { headers });
        setReport(r.data.report);
        await loadReports();
      }
    } catch (err) {
      setError(err.response?.data?.error || "Could not generate the report.");
    } finally { setBusy(""); setChainStep(""); setBatchProgress(null); }
  };

  // Keyboard shortcuts: Ctrl/Cmd+Enter generates, Esc closes an open report.
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (selected.length && !busy) { e.preventDefault(); generate({ preventDefault() {} }); }
      } else if (e.key === "Escape" && report) {
        setReport(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, busy, report]);

  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 600);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Streaming batch generation: live per-report progress over SSE.
  const streamBatch = async () => {
    setBatchProgress({ done: 0, total: selected.length });
    const resp = await fetch(api + "/api/reports/batch/stream", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ perSource: true, objective, template, sourceIds: selected, chain: chainMode, parallel: parallelMode }),
    });
    if (!resp.ok || !resp.body) {
      const j = await resp.json().catch(() => ({}));
      throw new Error(j.error || "Batch streaming failed to start.");
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "", event = "", firstId = null, summary = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          try {
            const j = JSON.parse(data);
            if (event === "start") setBatchProgress({ done: 0, total: j.total });
            else if (event === "progress") setBatchProgress({ done: j.done, total: j.total });
            else if (event === "done") { summary = j; firstId = j.firstReportId; }
            else if (event === "error") throw new Error(j.error || "Batch failed.");
          } catch (e) { if (event === "error") throw e; }
        }
      }
    }
    await loadReports();
    setBatchProgress(null);
    if (summary) flash(`Batch complete: ${summary.completed}/${summary.count} reports.`);
    if (firstId) await openReport(firstId);
  };

  // Streaming generation via fetch + SSE parsing (EventSource can't send auth headers).
  const streamGenerate = async () => {
    setStreamText("");
    const resp = await fetch(api + "/api/reports/generate/stream", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title, objective, template, sourceIds: selected, chain: chainMode, parallel: parallelMode }),
    });
    if (!resp.ok || !resp.body) {
      const j = await resp.json().catch(() => ({}));
      throw new Error(j.error || "Streaming failed to start.");
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "", acc = "", event = "", doneId = null;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
        if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          try {
            const j = JSON.parse(data);
            if (event === "token" && j.t) { acc += j.t; setStreamText(acc); }
            else if (event === "step") { setChainStep(j.label || ""); }
            else if (event === "final" && typeof j.content === "string") { acc = j.content; setStreamText(acc); }
            else if (event === "done") { doneId = j.reportId; }
            else if (event === "error") { throw new Error(j.error || "Generation failed."); }
          } catch (e) { if (event === "error") throw e; }
        }
      }
    }
    setChainStep("");
    await loadReports();
    if (doneId) { setStreamText(""); await openReport(doneId); }
  };

  /* --------------------- ask your documents -------------------- */
  const ask = async (e) => {
    e.preventDefault();
    if (!question.trim() || !selected.length) { setError("Select at least one source and type a question."); return; }
    setAsking(true); setError(""); setAnswer(null); setAnswerCitations([]); setAnswerCached(false);
    try {
      const r = await axios.post(api + "/api/reports/ask", { question, sourceIds: selected }, { headers });
      setAnswer(r.data.answer); setAnswerCitations(r.data.citations || []); setAnswerCached(!!r.data.cached);
    } catch (err) {
      setError(err.response?.data?.error || "Could not answer that question.");
    } finally { setAsking(false); }
  };

  /* --------------------- report management --------------------- */
  const renameRpt = async (id, current) => {
    const t = window.prompt("Rename report:", current || "");
    if (!t || !t.trim()) return;
    try {
      await axios.patch(api + "/api/reports/" + id, { title: t.trim() }, { headers });
      await loadReports();
      if (report && report._id === id) setReport({ ...report, title: t.trim() });
    } catch { setError("Could not rename report."); }
  };
  const duplicateRpt = async (id) => {
    try { const r = await axios.post(api + "/api/reports/" + id + "/duplicate", {}, { headers }); await loadReports(); flash("Report duplicated."); await openReport(r.data.report._id); }
    catch { setError("Could not duplicate report."); }
  };
  const deleteRpt = async (id) => {
    if (!window.confirm("Delete this report? This cannot be undone.")) return;
    try {
      await axios.delete(api + "/api/reports/" + id, { headers });
      if (report && report._id === id) setReport(null);
      await loadReports();
    } catch { setError("Could not delete report."); }
  };

  const openReport = async (id) => {
    try {
      const r = await axios.get(api + "/api/reports/" + id, { headers });
      setReport(r.data.report);
      setActiveCitationNumber(null);
      setThread([]); setSuggestions([]); setFollowStream(""); setFollowStep(""); setEvaluation(null); setGrounding(null); setSavingAnswer(""); setSavedAnswers(new Set());
      loadThread(id); loadSuggestions(id);
      window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
    } catch { setError("Could not open that report."); }
  };

  /* ----------------------- statistical analysis ----------------------- */
  const runAnalysis = async (scopeOverride) => {
    const scope = scopeOverride || analysisScope;
    setAnalyzing(true); setError("");
    try {
      const body = { scope };
      if (scope === "report") {
        if (!report) { setError("Open a report first to analyse it."); setAnalyzing(false); return; }
        body.reportId = report._id;
      } else if (scope === "compare") {
        if (selected.length < 2) { setError("Select at least two sources to compare."); setAnalyzing(false); return; }
        body.sourceIds = selected;
      } else {
        if (selected.length) body.sourceIds = selected; // else whole library
      }
      const r = await axios.post(api + "/api/reports/analyze", body, { headers });
      setAnalysis(r.data.analysis);
    } catch (err) {
      setError(err.response?.data?.error || "Could not run the analysis.");
    } finally { setAnalyzing(false); }
  };

  const extractInsights = async () => {
    setInsightsBusy(true); setError(""); setAnalysisOpen(true);
    try {
      const body = report ? { scope: "report", reportId: report._id } : { scope: "sources", sourceIds: selected };
      const r = await axios.post(api + "/api/reports/insights", body, { headers });
      setInsights(r.data);
    } catch (err) {
      setError(err.response?.data?.error || "Could not extract insights.");
    } finally { setInsightsBusy(false); }
  };

  /* ----------------------- follow-up assistant ------------------------ */
  const loadThread = async (id) => {
    try {
      const r = await axios.get(api + "/api/reports/" + id + "/thread", { headers });
      setThread(r.data.messages || []);
      if (typeof r.data.webConfigured === "boolean") setWebConfigured(r.data.webConfigured);
    } catch { /* non-fatal */ }
  };
  const loadSuggestions = async (id) => {
    try {
      const r = await axios.get(api + "/api/reports/" + id + "/suggestions", { headers });
      setSuggestions(r.data.suggestions || []);
    } catch { /* non-fatal */ }
  };

  const askFollowup = async (qArg) => {
    const q = String(qArg != null ? qArg : followQ).trim();
    if (!q || !report || followBusy) return;
    setFollowBusy(true); setFollowStream(""); setFollowStep(""); setError("");
    setThread((t) => [...t, { role: "user", content: q, usedWeb: useWebFollow }]);
    setFollowQ("");
    try {
      const resp = await fetch(api + "/api/reports/" + report._id + "/followup/stream", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ question: q, useWeb: useWebFollow }),
      });
      if (!resp.ok || !resp.body) {
        const j = await resp.json().catch(() => ({}));
        throw new Error(j.error || "Follow-up failed to start.");
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "", event = "", acc = "", citations = [], web = [], note = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
          if (line.startsWith("data:")) {
            const data = line.slice(5).trim();
            try {
              const j = JSON.parse(data);
              if (event === "token" && j.t) { acc += j.t; setFollowStream(acc); }
              else if (event === "step") setFollowStep(j.label || "");
              else if (event === "web") web = j.results || [];
              else if (event === "final" && typeof j.content === "string") { acc = j.content; setFollowStream(acc); }
              else if (event === "done") { citations = j.citations || []; web = j.web || web; note = j.note || null; }
              else if (event === "error") throw new Error(j.error || "Follow-up failed.");
            } catch (e) { if (event === "error") throw e; }
          }
        }
      }
      setThread((t) => [...t, { role: "assistant", content: acc, citations, web, usedWeb: useWebFollow }]);
      if (note) flash(note);
    } catch (err) {
      setError(err.response?.data?.error || err.message || "Could not answer that follow-up.");
      setThread((t) => t.slice(0, -1)); // roll back the user bubble on hard failure
    } finally { setFollowBusy(false); setFollowStream(""); setFollowStep(""); }
  };

  const saveAnswerToReport = async (content) => {
    if (!report || !content) return;
    const key = String(content).replace(/\s+/g, " ").trim();
    if (savedAnswers.has(key) || savingAnswer === key) return;
    setSavingAnswer(key);
    try {
      const r = await axios.post(api + "/api/reports/" + report._id + "/append", { content, heading: "Follow-up note" }, { headers });
      setReport((rep) => (rep ? { ...rep, content: r.data.content } : rep));
      setSavedAnswers((current) => new Set([...current, key]));
      flash(r.data.alreadySaved ? "This answer is already saved in the report." : "Answer saved into the report.");
    } catch { setError("Could not save that into the report."); }
    finally { setSavingAnswer(""); }
  };

  const exportThread = () => {
    if (!thread.length) return;
    const md = `# Follow-up Q&A — ${report?.title || "Report"}\n\n` + thread.map((m) =>
      m.role === "user"
        ? `**Q: ${m.content}**`
        : `${m.content}` + (m.web && m.web.length ? "\n\n_Web sources:_\n" + m.web.map((w) => `- ${w.title} (${w.url})`).join("\n") : "")
    ).join("\n\n") + "\n";
    const blob = new Blob([md], { type: "text/markdown" });
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href; a.download = "followup-thread.md"; document.body.appendChild(a); a.click();
    a.remove(); URL.revokeObjectURL(href);
  };

  const toggleSynth = (id) => setSynthSelect((x) => (x.includes(id) ? x.filter((v) => v !== id) : [...x, id]));
  const synthesize = async () => {
    if (synthSelect.length < 2) { setError("Select at least two reports to synthesize."); return; }
    setSynthesizing(true); setError("");
    try {
      const r = await axios.post(api + "/api/reports/synthesize", { reportIds: synthSelect }, { headers });
      await loadReports(); setSynthSelect([]);
      flash("Synthesis report created.");
      await openReport(r.data.report._id);
    } catch (err) {
      setError(err.response?.data?.error || "Could not synthesize those reports.");
    } finally { setSynthesizing(false); }
  };

  /* ----------------------- evaluation harness ------------------------ */
  const evaluateReport = async () => {
    if (!report) return;
    setEvaluating(true); setError("");
    try {
      const r = await axios.post(api + "/api/reports/" + report._id + "/evaluate", { faithfulness: true }, { headers });
      setEvaluation(r.data.evaluation);
    } catch (err) {
      setError(err.response?.data?.error || "Could not evaluate the report.");
    } finally { setEvaluating(false); }
  };

  const checkGrounding = async () => {
    if (!report) return;
    setGroundingBusy(true); setError("");
    try {
      const r = await axios.post(api + "/api/reports/" + report._id + "/ground", {}, { headers });
      setGrounding(r.data.grounding);
    } catch (err) {
      setError(err.response?.data?.error || "Could not check grounding.");
    } finally { setGroundingBusy(false); }
  };

  const verdictBg = {
    supported: "bg-emerald-100 dark:bg-emerald-950/60",
    partial: "bg-amber-100 dark:bg-amber-950/60",
    unsupported: "bg-red-100 dark:bg-red-950/60",
  };

  const startEditSource = (src) => {
    setEditingSourceId(src._id);
    setEditCollection(src.collection || "");
    setEditTags((src.tags || []).join(", "));
  };
  const saveSourceOrg = async (id) => {
    try {
      const tags = editTags.split(",").map((t) => t.trim()).filter(Boolean);
      const r = await axios.patch(api + "/api/reports/sources/" + id, { collection: editCollection, tags }, { headers });
      setSources((list) => list.map((x) => (x._id === id ? { ...x, collection: r.data.source.collection, tags: r.data.source.tags } : x)));
      setEditingSourceId(null); flash("Source organized.");
    } catch (err) {
      setError(err.response?.data?.error || "Could not update the source.");
    }
  };

  const toggleBenchMode = (m) =>
    setBenchModes((x) => (x.includes(m) ? x.filter((v) => v !== m) : [...x, m]));

  const runBenchmark = async () => {
    if (!selected.length) { setError("Select at least one source to benchmark."); return; }
    if (!objective.trim()) { setError("Enter an objective (in the generate form) to benchmark."); return; }
    if (!benchModes.length) { setError("Pick at least one pipeline mode."); return; }
    setBenchRunning(true); setBenchResults([]); setBenchStep(""); setError("");
    try {
      const resp = await fetch(api + "/api/reports/benchmark", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceIds: selected, objective, title: title || "Benchmark report", template, modes: benchModes, faithfulness: benchFaithful }),
      });
      if (!resp.ok || !resp.body) {
        const j = await resp.json().catch(() => ({}));
        throw new Error(j.error || "Benchmark failed to start.");
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "", event = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
          if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
          if (line.startsWith("data:")) {
            const data = line.slice(5).trim();
            try {
              const j = JSON.parse(data);
              if (event === "step") setBenchStep(j.label || "");
              else if (event === "result") setBenchResults((rows) => [...rows, j]);
              else if (event === "done") setBenchStep("");
              else if (event === "error") throw new Error(j.error || "Benchmark failed.");
            } catch (e) { if (event === "error") throw e; }
          }
        }
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || "Benchmark failed.");
    } finally { setBenchRunning(false); setBenchStep(""); }
  };

  const scoreColor = (v) =>
    v == null ? "text-slate-400" : v >= 80 ? "text-emerald-600 dark:text-emerald-400" : v >= 60 ? "text-amber-600 dark:text-amber-400" : "text-red-600 dark:text-red-400";

  const regenerate = async (rpt) => {
    const ids = (rpt.sourceIds || []).map((x) => (x && x._id ? x._id : x)).filter(Boolean).map(String);
    if (!ids.length) { setError("This report has no linked sources to regenerate from."); return; }
    setBusy("generate"); setError(""); setStreamText(""); setChainStep("");
    try {
      const r = await axios.post(api + "/api/reports/generate",
        { title: rpt.title, objective: rpt.objective, template: rpt.template, sourceIds: ids, chain: chainMode, parallel: parallelMode }, { headers });
      setReport(r.data.report);
      await loadReports();
      flash("Report regenerated.");
      window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
    } catch (err) {
      setError(err.response?.data?.error || "Could not regenerate the report.");
    } finally { setBusy(""); setChainStep(""); }
  };

  const download = async (id, format) => {
    setBusy("export-" + format);
    try {
      const qp = new URLSearchParams({ format });
      if (exportAnalysis) qp.set("analysis", "1");
      if (exportQA) qp.set("qa", "1");
      const r = await axios.get(api + "/api/reports/" + id + "/export?" + qp.toString(), {
        headers, responseType: "blob",
      });
      const blob = new Blob([r.data]);
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const cd = r.headers["content-disposition"] || "";
      const name = /filename="?([^"]+)"?/.exec(cd)?.[1] || `report.${format}`;
      a.href = href; a.download = name; document.body.appendChild(a); a.click();
      a.remove(); URL.revokeObjectURL(href);
    } catch { setError("Export failed."); }
    finally { setBusy(""); }
  };

  const sourceCollections = useMemo(
    () => [...new Set(sources.map((s) => s.collection).filter(Boolean))].sort(),
    [sources]
  );
  const filteredSources = useMemo(() => {
    const q = sourceSearch.trim().toLowerCase();
    return sources.filter((s) =>
      (!collectionFilter || (s.collection || "") === collectionFilter) &&
      (!q || (s.title + " " + (s.collection || "") + " " + (s.tags || []).join(" ")).toLowerCase().includes(q))
    );
  }, [sources, sourceSearch, collectionFilter]);

  const rendered = useMemo(
    () => (report ? DOMPurify.sanitize(marked.parse(linkCitationRefs(report.content, report.citations), { gfm: true })) : ""),
    [report]
  );
  const activeCitation = useMemo(
    () => (report?.citations || []).find((citation) => Number(citation.citationNumber) === activeCitationNumber) || null,
    [report, activeCitationNumber]
  );
  const selectCitation = (citationNumber) => {
    setActiveCitationNumber(citationNumber);
    window.setTimeout(() => document.getElementById("evidence-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 0);
  };
  const handleReportCitationClick = (event) => {
    const link = event.target?.closest?.("a[href^='#citation-']");
    if (!link) return;
    const citationNumber = Number(link.getAttribute("href")?.replace("#citation-", ""));
    if (!Number.isInteger(citationNumber)) return;
    event.preventDefault();
    selectCitation(citationNumber);
  };
  const answerRendered = useMemo(
    () => (answer ? DOMPurify.sanitize(marked.parse(answer, { gfm: true })) : ""),
    [answer]
  );
  const streamRendered = useMemo(
    () => (streamText ? DOMPurify.sanitize(marked.parse(streamText, { gfm: true })) : ""),
    [streamText]
  );

  /* ----------------------------- UI ---------------------------- */
  const inputCls = "w-full rounded border border-slate-300 p-2 dark:border-slate-700 dark:bg-slate-800";
  const tabCls = (t) =>
    "px-3 py-1.5 text-sm font-medium rounded-lg " +
    (tab === t ? "bg-orange-600 text-white" : "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300");

  return (
    <main className="min-h-screen bg-slate-50 p-6 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <div className="mx-auto max-w-7xl">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold uppercase tracking-widest text-orange-500">AINA Report Studio</p>
            <h1 className="text-3xl font-bold">Evidence-grounded reports</h1>
            <p className="mt-2 text-slate-600 dark:text-slate-300">
              Upload documents, add links, or paste text, then generate structured medical &amp; research reports and export to PDF or Word.
            </p>
          </div>
          <a href="/chat" className="rounded-lg border border-slate-300 px-4 py-2 dark:border-slate-700">Back to chat</a>
        </div>

        {/* AI provider pool status */}
        <div className="mb-5 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
          <span className="mr-1 text-xs font-semibold uppercase tracking-wide text-slate-500">AI providers</span>
          {providers.length === 0 && <span className="text-xs text-slate-400">none configured</span>}
          {providers.map((p) => {
            const h = health[p.key];
            const state = !p.configured ? "off" : checking && !h ? "checking" : h ? (h.ok ? "up" : "down") : "unknown";
            const dot = { up: "bg-emerald-500", down: "bg-red-500", checking: "bg-amber-400 animate-pulse", off: "bg-slate-300", unknown: "bg-slate-400" }[state];
            const title = !p.configured ? "No API key set" : h ? (h.ok ? `Online · ${h.ms}ms` : `Down: ${h.error || "error"}`) : "Not checked yet";
            return (
              <span key={p.key} title={title}
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs dark:border-slate-700">
                <span className={"inline-block h-2 w-2 rounded-full " + dot} />
                <span className="font-medium">{p.label}</span>
                <span className="text-slate-400">{p.model}</span>
                {h && h.ok && <span className="text-emerald-600 dark:text-emerald-400">{h.ms}ms</span>}
              </span>
            );
          })}
          <button onClick={runHealth} disabled={checking}
            className="ml-auto rounded-lg border border-slate-300 px-3 py-1 text-xs disabled:opacity-50 dark:border-slate-600">
            {checking ? "Testing…" : "Test providers"}
          </button>
        </div>

        {/* ---------------- System health & self-healing ---------------- */}
        {systemHealth && (
          <div className="mb-5 rounded-2xl border border-slate-200 bg-white p-4 shadow dark:border-slate-700 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button onClick={() => setHealthOpen((v) => !v)} className="flex items-center gap-2 text-sm font-semibold">
                System health &amp; self-healing
                {systemHealth.providers.some((p) => p.circuit === "open") && (
                  <span className="rounded bg-red-100 px-1.5 text-[10px] font-medium text-red-700 dark:bg-red-950 dark:text-red-300">provider paused</span>
                )}
                {systemHealth.providers.some((p) => p.quotaLocked && p.circuit !== "open") && (
                  <span className="rounded bg-orange-100 px-1.5 text-[10px] font-medium text-orange-700 dark:bg-orange-950 dark:text-orange-300">quota-limited</span>
                )}
                <span className="text-xs font-normal text-slate-400">{healthOpen ? "▲" : "▼"}</span>
              </button>
              <div className="flex items-center gap-3 text-xs">
                {systemHealth.recommendation && (
                  <span className="text-slate-500">Best now: <span className="font-medium text-emerald-600 dark:text-emerald-400">{systemHealth.recommendation.bestLabel}</span></span>
                )}
                <button onClick={downloadIssueDigest} className="rounded border border-slate-300 px-2 py-0.5 dark:border-slate-600" title="Download a digest of logged issues to hand to a coding agent">Download digest</button>
                <button onClick={loadSystemHealth} className="rounded border border-slate-300 px-2 py-0.5 dark:border-slate-600">Refresh</button>
              </div>
            </div>
            {healthOpen && (
              <div className="mt-3 space-y-4">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 uppercase tracking-wide text-slate-400 dark:border-slate-700">
                        <th className="py-1 pr-3">Provider</th>
                        <th className="py-1 pr-3">State</th>
                        <th className="py-1 pr-3">Health</th>
                        <th className="py-1 pr-3">Success</th>
                        <th className="py-1 pr-3">Latency</th>
                        <th className="py-1 pr-3">Calls</th>
                      </tr>
                    </thead>
                    <tbody>
                      {systemHealth.providers.map((p) => {
                        const state = !p.configured ? "off" : p.circuit === "open" ? "open" : p.quotaLocked ? "quota" : p.circuit;
                        const badge = { closed: "text-emerald-600 dark:text-emerald-400", "half-open": "text-amber-600 dark:text-amber-400", open: "text-red-600 dark:text-red-400", quota: "text-orange-600 dark:text-orange-400", off: "text-slate-400" }[state];
                        const label = { closed: "healthy", "half-open": "recovering", open: "paused", quota: "quota-limited", off: "no key" }[state];
                        return (
                          <tr key={p.key} className="border-b border-slate-100 dark:border-slate-800">
                            <td className="py-1.5 pr-3 font-medium">{p.label} <span className="text-slate-400">{p.model}</span></td>
                            <td className={"py-1.5 pr-3 font-medium " + badge}>{label}{p.consecutiveFailures > 0 && state !== "off" ? ` (${p.consecutiveFailures} fails)` : ""}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{p.health}%</td>
                            <td className="py-1.5 pr-3 tabular-nums">{p.successRate != null ? p.successRate + "%" : "—"}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{p.avgLatencyMs != null ? p.avgLatencyMs + "ms" : "—"}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{p.calls}{p.dailyLimit ? ` · ${p.dailyUsed}/${p.dailyLimit} today` : ""}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {systemHealth.incidents.length > 0 && (
                  <div>
                    <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Recent incidents</h4>
                    <ul className="max-h-40 space-y-0.5 overflow-auto text-xs">
                      {systemHealth.incidents.map((inc, i) => (
                        <li key={i} className="flex gap-2">
                          <span className="text-slate-400">{new Date(inc.at).toLocaleTimeString()}</span>
                          <span className={inc.kind === "recovered" ? "text-emerald-600 dark:text-emerald-400" : inc.kind === "circuit-open" ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400"}>{inc.kind}</span>
                          <span className="font-medium">{inc.provider}</span>
                          <span className="truncate text-slate-500">{inc.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <p className="text-[11px] text-slate-400">
                  Self-healing: a provider that fails {systemHealth.circuit.threshold} times in a row is paused for {Math.round(systemHealth.circuit.cooldownMs / 1000)}s and the pool routes around it, then it is retried automatically. Quota-aware: a model that hits its rate or quota limit is skipped until it resets, instead of being retried on every call. Routing adapts toward the provider performing best for you.
                </p>
              </div>
            )}
          </div>
        )}

        {/* ---------------- Library overview dashboard ---------------- */}
        {overview && (
          <div className="mb-5 rounded-2xl bg-white p-5 shadow dark:bg-slate-900">
            <button onClick={() => setOverviewOpen((v) => !v)} className="flex w-full items-center justify-between">
              <h2 className="text-lg font-semibold">Library overview</h2>
              <span className="text-xs text-slate-400">{overviewOpen ? "Hide ▲" : "Show ▼"}</span>
            </button>
            {overviewOpen && (
              <div className="mt-4 space-y-5">
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <StatTile label="Sources" value={overview.sourceCount} />
                  <StatTile label="Reports" value={overview.reportCount} />
                  <StatTile label="Total words" value={(overview.totalWords || 0).toLocaleString()} />
                  <StatTile label="Doc types" value={(overview.byType || []).length} />
                </div>
                <div className="grid gap-5 md:grid-cols-2">
                  {overview.byType && overview.byType.length > 0 && (
                    <div>
                      <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Documents by type</h3>
                      <BarChart data={overview.byType} labelKey="type" valueKey="count" color="bg-indigo-500" />
                    </div>
                  )}
                  {overview.topThemes && overview.topThemes.length > 0 && (
                    <div>
                      <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Top themes across your library</h3>
                      <div className="flex flex-wrap gap-1.5">
                        {overview.topThemes.map((t, i) => (
                          <span key={i} className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                            {t.term} <span className="text-slate-400">{t.count}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                {overview.recentReports && overview.recentReports.length > 0 && (
                  <div>
                    <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Recent reports</h3>
                    <div className="flex flex-wrap gap-2">
                      {overview.recentReports.map((r) => (
                        <button key={r._id} onClick={() => openReport(r._id)}
                          className="rounded-lg border border-slate-200 px-3 py-1.5 text-left text-xs hover:border-orange-400 dark:border-slate-700">
                          <span className="block max-w-[14rem] truncate font-medium">{r.title}</span>
                          <span className="text-slate-400">{r.template}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="mb-4 flex items-start justify-between gap-3 rounded-lg bg-red-100 p-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
            <span>{error}</span>
            <button onClick={() => setError("")} className="shrink-0 text-red-500 hover:text-red-700" title="Dismiss">✕</button>
          </div>
        )}
        {notice && <p className="mb-4 rounded-lg bg-emerald-100 p-3 text-sm text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">{notice}</p>}

        <div className="grid gap-6 lg:grid-cols-2">
          {/* ---------------- Source library ---------------- */}
          <section className="rounded-2xl bg-white p-5 shadow dark:bg-slate-900">
            <h2 className="text-xl font-semibold">1. Source library</h2>
            <div className="mt-1 flex gap-3 text-xs text-slate-500">
              <button type="button" onClick={() => setSelected(sources.map((s) => s._id))} className="hover:text-orange-600">Select all</button>
              <button type="button" onClick={() => setSelected([])} className="hover:text-orange-600">Clear</button>
            </div>

            <div className="mt-3 flex gap-2">
              <button onClick={() => setTab("upload")} className={tabCls("upload")}>Upload files</button>
              <button onClick={() => setTab("link")} className={tabCls("link")}>Add link</button>
              <button onClick={() => setTab("references")} className={tabCls("references")}>Import references</button>
              <button onClick={() => setTab("paste")} className={tabCls("paste")}>Paste text</button>
            </div>

            {tab === "upload" && (
              <form onSubmit={uploadFiles} className="mt-4 space-y-3">
                <input type="file" multiple accept=".pdf,.docx,.txt,.md,.csv,.png,.jpg,.jpeg,.webp"
                  onChange={(e) => setFiles(e.target.files)} className={inputCls} />
                <p className="text-xs text-slate-500">PDF, Word (.docx), text, or images. Up to 8 files, 15&nbsp;MB each.</p>
                <label className="flex items-start gap-2 rounded-lg bg-orange-50 p-2.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  <input type="checkbox" checked={aiExtract} onChange={(e) => setAiExtract(e.target.checked)} className="mt-0.5" />
                  <span><strong>High-accuracy AI extraction</strong> — best for complex tables and scanned documents. Reads the pages with AI (uses your Gemini key) instead of plain text parsing. Slower but far more accurate. Scanned PDFs and images always use this.</span>
                </label>
                <button disabled={busy === "upload" || !files.length}
                  className="rounded bg-orange-600 px-4 py-2 text-white disabled:opacity-50">
                  {busy === "upload" ? (aiExtract ? "Reading with AI…" : "Extracting…") : "Upload & extract"}
                </button>
              </form>
            )}

            {tab === "link" && (
              <form onSubmit={addUrl} className="mt-4 space-y-3">
                <input value={url} onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://… article or PDF link" className={inputCls} />
                <button disabled={busy === "url" || !url.trim()}
                  className="rounded bg-orange-600 px-4 py-2 text-white disabled:opacity-50">
                  {busy === "url" ? "Fetching…" : "Fetch & add"}
                </button>
              </form>
            )}

            {tab === "references" && (
              <form onSubmit={importReferences} className="mt-4 space-y-3">
                <textarea value={bibliography} onChange={(e) => setBibliography(e.target.value)} rows="8"
                  placeholder={'Paste numbered references with arXiv IDs, DOIs, or public links.\n\n[1] Author. “Paper title.” arXiv:2005.11401.'}
                  className={inputCls} />
                <p className="text-xs text-slate-500">AINA fetches public full text when available (up to 12 references). Each paper becomes a separate evidence source; unresolved or inaccessible items are shown clearly.</p>
                <button disabled={busy === "references" || !bibliography.trim()}
                  className="rounded bg-orange-600 px-4 py-2 text-white disabled:opacity-50">
                  {busy === "references" ? "Finding papers…" : "Fetch & add references"}
                </button>
              </form>
            )}

            {tab === "paste" && (
              <form onSubmit={addPaste} className="mt-4 space-y-3">
                <input required value={sourceTitle} onChange={(e) => setSourceTitle(e.target.value)}
                  placeholder="Source title" className={inputCls} />
                <textarea required value={sourceContent} onChange={(e) => setSourceContent(e.target.value)}
                  rows="6" placeholder="Paste notes, findings, or a transcript" className={inputCls} />
                <button disabled={busy === "paste"} className="rounded bg-orange-600 px-4 py-2 text-white disabled:opacity-50">
                  {busy === "paste" ? "Saving…" : "Add source"}
                </button>
              </form>
            )}

            {sourcesLoaded && sources.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <input value={sourceSearch} onChange={(e) => setSourceSearch(e.target.value)}
                  placeholder="Search sources, tags…"
                  className="flex-1 rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-700 dark:bg-slate-800" />
                {sourceCollections.length > 0 && (
                  <select value={collectionFilter} onChange={(e) => setCollectionFilter(e.target.value)}
                    className="rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-700 dark:bg-slate-800">
                    <option value="">All collections</option>
                    {sourceCollections.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                )}
              </div>
            )}
            <div className="mt-3 space-y-2">
              {!sourcesLoaded ? (
                [0, 1, 2].map((i) => (
                  <div key={"sk" + i} className="h-14 animate-pulse rounded border border-slate-200 bg-slate-100 dark:border-slate-700 dark:bg-slate-800" />
                ))
              ) : sources.length ? (
                filteredSources.length ? filteredSources.map((s) => (
                <div key={s._id} className="rounded border border-slate-200 p-3 dark:border-slate-700">
                  <div className="flex items-center gap-3">
                    <input type="checkbox" checked={selected.includes(s._id)} onChange={() => toggle(s._id)} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium">{s.title}</span>
                        <SourceBadge type={s.sourceType} />
                        {s.documentType && s.documentType !== "unknown" && (
                          <span className="rounded bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-600 dark:bg-indigo-950 dark:text-indigo-300">
                            {DOC_BADGE[s.documentType] || s.documentType}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500">
                        {s.chunkCount} chunks · {(s.charCount || 0).toLocaleString()} chars{s.pages ? ` · ${s.pages} pages` : ""}
                      </div>
                    </div>
                    <button onClick={() => startEditSource(s)} title="Organize (collection & tags)" className="text-xs text-slate-400 hover:text-orange-600">Organize</button>
                    <button onClick={() => removeSource(s._id)} className="text-xs text-slate-400 hover:text-red-600">Remove</button>
                  </div>
                  {(s.collection || (s.tags && s.tags.length > 0)) && (
                    <div className="mt-1.5 flex flex-wrap gap-1 pl-7">
                      {s.collection && (
                        <button onClick={() => setCollectionFilter(s.collection)} title="Filter by this collection"
                          className="rounded bg-orange-50 px-2 py-0.5 text-xs text-orange-700 hover:bg-orange-100 dark:bg-orange-950 dark:text-orange-300">📁 {s.collection}</button>
                      )}
                      {(s.tags || []).map((t) => (
                        <button key={t} onClick={() => setSourceSearch(t)} title="Search this tag"
                          className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300">#{t}</button>
                      ))}
                    </div>
                  )}
                  {editingSourceId === s._id && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 pl-7">
                      <input value={editCollection} onChange={(e) => setEditCollection(e.target.value)} placeholder="Collection / folder"
                        className="rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800" />
                      <input value={editTags} onChange={(e) => setEditTags(e.target.value)} placeholder="tags, comma, separated"
                        className="flex-1 rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800" />
                      <button onClick={() => saveSourceOrg(s._id)} className="rounded bg-orange-600 px-2 py-1 text-xs text-white">Save</button>
                      <button onClick={() => setEditingSourceId(null)} className="text-xs text-slate-500 hover:underline">Cancel</button>
                    </div>
                  )}
                </div>
                )) : <p className="text-sm text-slate-500">No sources match your search or filter.</p>
              ) : <p className="text-slate-500">No sources yet. Upload a file, add a link, import references, or paste text to begin.</p>}
            </div>
          </section>

          {/* ---------------- Generate ---------------- */}
          <section className="rounded-2xl bg-white p-5 shadow dark:bg-slate-900">
            <h2 className="text-xl font-semibold">2. Generate report</h2>
            <form onSubmit={generate} className="mt-4 space-y-3">
              {!perSource && (
                <input required={!perSource} value={title} onChange={(e) => setTitle(e.target.value)}
                  placeholder="Report title" className={inputCls} />
              )}
              <textarea required value={objective} onChange={(e) => setObjective(e.target.value)}
                rows="3" placeholder="What should this report answer?" className={inputCls} />
              <select value={template} onChange={(e) => setTemplate(e.target.value)} className={inputCls}>
                {templates.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
              </select>
              <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
                <input type="checkbox" checked={perSource} onChange={(e) => setPerSource(e.target.checked)} />
                Generate one report per selected source (batch)
              </label>
              {!perSource && (
                <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
                  <input type="checkbox" checked={useStream} onChange={(e) => setUseStream(e.target.checked)} />
                  Stream the report live as it is written
                </label>
              )}
              <label className="flex items-start gap-2 rounded-lg bg-orange-50 p-2.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <input type="checkbox" checked={chainMode} onChange={(e) => setChainMode(e.target.checked)} className="mt-0.5" />
                <span><strong>Deep reasoning (multi-step)</strong> — the model first extracts a grounded evidence brief, then drafts, then (for non-streamed reports) verifies every claim against your sources. Higher quality and fewer errors; a little slower. Turn off for the fastest single-pass draft.</span>
              </label>
              <label className="flex items-start gap-2 rounded-lg bg-orange-50 p-2.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <input type="checkbox" checked={parallelMode} onChange={(e) => setParallelMode(e.target.checked)} className="mt-0.5" />
                <span><strong>Fast parallel (multi-model)</strong> — for 2+ sources, each source is analysed at the same time on a different AI provider, then combined into one report. Faster for multi-document reports and avoids truncation. Uses more of your provider quota.</span>
              </label>
              <p className="text-xs text-slate-500">{selected.length} source(s) selected.</p>
              <button disabled={busy === "generate" || !selected.length}
                className="rounded bg-orange-600 px-4 py-2 text-white disabled:opacity-50">
                {busy === "generate" ? "Working…" : perSource ? "Generate batch" : "Generate structured report"}
              </button>
              {busy === "generate" && perSource && batchProgress && (
                <div className="space-y-1">
                  <p className="flex items-center gap-2 text-xs text-slate-500">
                    <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-orange-500" />
                    {batchProgress.done} of {batchProgress.total} report{batchProgress.total === 1 ? "" : "s"} done…
                  </p>
                  <div className="h-1.5 w-full overflow-hidden rounded bg-slate-200 dark:bg-slate-700">
                    <div className="h-full bg-orange-500 transition-all"
                      style={{ width: `${batchProgress.total ? Math.round((batchProgress.done / batchProgress.total) * 100) : 0}%` }} />
                  </div>
                </div>
              )}
            </form>

            {(!reportsLoaded || reports.length > 0) && (
              <div className="mt-6">
                <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Recent reports</h3>
                {!reportsLoaded && (
                  <div className="mt-2 space-y-1">
                    {[0, 1].map((i) => (
                      <div key={"rsk" + i} className="h-8 animate-pulse rounded border border-slate-200 bg-slate-100 dark:border-slate-700 dark:bg-slate-800" />
                    ))}
                  </div>
                )}
                <input value={reportSearch} onChange={(e) => setReportSearch(e.target.value)}
                  placeholder="Search reports…" className="mt-2 w-full rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-700 dark:bg-slate-800" />
                {synthSelect.length > 0 && (
                  <div className="mt-2 flex items-center justify-between rounded bg-orange-50 px-2 py-1 text-xs dark:bg-orange-950/40">
                    <span className="text-slate-600 dark:text-slate-300">{synthSelect.length} selected to synthesize</span>
                    <span className="flex gap-2">
                      <button onClick={synthesize} disabled={synthesizing || synthSelect.length < 2}
                        className="rounded bg-orange-600 px-2 py-1 text-white disabled:opacity-50">{synthesizing ? "Synthesizing…" : "Synthesize"}</button>
                      <button onClick={() => setSynthSelect([])} className="text-slate-500 hover:underline">Clear</button>
                    </span>
                  </div>
                )}
                <div className="mt-2 max-h-56 space-y-1 overflow-auto">
                  {reports.filter((r) => !reportSearch || ((r.title || "") + " " + (r.templateLabel || r.template || "")).toLowerCase().includes(reportSearch.toLowerCase())).map((r) => (
                    <div key={r._id} className="flex items-center gap-1 rounded border border-slate-200 px-2 py-1.5 text-sm dark:border-slate-700">
                      <input type="checkbox" checked={synthSelect.includes(r._id)} onChange={() => toggleSynth(r._id)} title="Select for cross-report synthesis" className="mr-1" />
                      <button onClick={() => openReport(r._id)} className="min-w-0 flex-1 truncate text-left hover:text-orange-600" title="Open">
                        {r.title}
                        <span className="ml-2 text-xs text-slate-400">{r.templateLabel || r.template}</span>
                        {r.generationMode && r.generationMode !== "single-pass" && (
                          <span className="ml-2 rounded bg-orange-100 px-1 text-[10px] text-orange-700 dark:bg-orange-950 dark:text-orange-300">{r.generationMode.includes("parallel") ? "parallel" : r.generationMode.includes("verified") ? "verified" : "multi-step"}</span>
                        )}
                      </button>
                      <button onClick={() => renameRpt(r._id, r.title)} title="Rename" className="rounded px-1.5 text-xs text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">✎</button>
                      <button onClick={() => duplicateRpt(r._id)} title="Duplicate" className="rounded px-1.5 text-xs text-slate-400 hover:text-slate-700 dark:hover:text-slate-200">⧉</button>
                      <button onClick={() => deleteRpt(r._id)} title="Delete" className="rounded px-1.5 text-xs text-slate-400 hover:text-red-600">🗑</button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>

        {/* ---------------- Ask your documents (RAG Q&A) ---------------- */}
        <section className="mt-6 rounded-2xl bg-white p-5 shadow dark:bg-slate-900">
          <h2 className="text-xl font-semibold">Ask your documents</h2>
          <p className="mt-1 text-sm text-slate-500">
            Ask a question and get an answer grounded in your selected sources, with citations. {selected.length} source(s) selected.
          </p>
          <form onSubmit={ask} className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input value={question} onChange={(e) => setQuestion(e.target.value)}
              placeholder="e.g. What were the main adverse events reported?" className={inputCls + " flex-1"} />
            <VoiceInput value={question} onChange={(e) => setQuestion(e.target.value)} />
            <button disabled={asking || !selected.length || !question.trim()}
              className="rounded bg-orange-600 px-4 py-2 text-white disabled:opacity-50">
              {asking ? "Thinking…" : "Ask"}
            </button>
          </form>
          {answer && (
            <div className="mt-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex-1">{answer && <ReadAloud text={toPlain(answer)} className="" />}</div>
                <div className="flex shrink-0 items-center gap-2">
                  {answerCached && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-800" title="Served from cache">cached</span>}
                  <button onClick={() => copyText(answer, "Answer")} className="rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-600">Copy</button>
                </div>
              </div>
              <div className="report-prose leading-7" dangerouslySetInnerHTML={{ __html: answerRendered }} />
              {answerCitations.length > 0 && <CitationList citations={answerCitations} />}
            </div>
          )}
        </section>

        {/* ---------------- Statistical analysis ---------------- */}
        <section className="mt-6 rounded-2xl bg-white p-5 shadow dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <button onClick={() => setAnalysisOpen((v) => !v)} className="flex items-center gap-2 text-xl font-semibold">
                Content analysis
                <span className="text-xs font-normal text-slate-400">{analysisOpen ? "▲ hide" : "▼ show"}</span>
              </button>
              <p className="mt-1 text-sm text-slate-500">
                AI insights from the content (findings, causes, limitations) plus keyword statistics.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select value={analysisScope} onChange={(e) => setAnalysisScope(e.target.value)}
                className="rounded border border-slate-300 px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-800">
                <option value="report">This report</option>
                <option value="library">Whole library{selected.length ? ` (${selected.length} selected)` : ""}</option>
                <option value="compare">Compare selected ({selected.length})</option>
              </select>
              <button onClick={extractInsights} disabled={insightsBusy}
                className="rounded bg-indigo-600 px-3 py-1.5 text-sm text-white disabled:opacity-50">
                {insightsBusy ? "Reading…" : "Extract insights (AI)"}</button>
              <button onClick={() => runAnalysis()} disabled={analyzing}
                className="rounded bg-orange-600 px-3 py-1.5 text-sm text-white disabled:opacity-50">
                {analyzing ? "Analysing…" : "Keyword stats"}
              </button>
            </div>
          </div>

          {analysisOpen && insights && (
            <div className="mt-5 space-y-6">
              {insights.insights.topic && (
                <p className="text-sm text-slate-500">Topic: <span className="font-medium text-slate-700 dark:text-slate-200">{insights.insights.topic}</span> · from {insights.sourceCount} document(s)</p>
              )}

              {insights.insights.keyNumbers && insights.insights.keyNumbers.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Key numbers</h3>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                    {insights.insights.keyNumbers.map((n, i) => (
                      <div key={i} className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
                        <div className="text-lg font-bold text-slate-800 dark:text-slate-100">{n.value}{n.unit ? " " + n.unit : ""}</div>
                        <div className="text-[11px] text-slate-400">{n.label}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid gap-5 lg:grid-cols-2">
                {insights.themesChart && insights.themesChart.length > 0 && (
                  <div>
                    <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Main themes (documents discussing each)</h3>
                    <ResponsiveContainer width="100%" height={Math.max(160, insights.themesChart.length * 28)}>
                      <RBarChart data={insights.themesChart} layout="vertical" margin={{ left: 8, right: 16 }}>
                        <XAxis type="number" allowDecimals={false} hide />
                        <YAxis type="category" dataKey="term" width={130} tick={{ fontSize: 11 }} />
                        <RTooltip />
                        <Bar dataKey="count" radius={[0, 4, 4, 0]}>
                          {insights.themesChart.map((e, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />)}
                        </Bar>
                      </RBarChart>
                    </ResponsiveContainer>
                  </div>
                )}
                {insights.typeDistribution && insights.typeDistribution.length > 0 && (
                  <div>
                    <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Documents by type</h3>
                    <ResponsiveContainer width="100%" height={240}>
                      <PieChart>
                        <Pie data={insights.typeDistribution} dataKey="count" nameKey="type" cx="50%" cy="50%" outerRadius={80} label={(e) => `${e.type} (${e.count})`}>
                          {insights.typeDistribution.map((e, i) => <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />)}
                        </Pie>
                        <RTooltip />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>

              {insights.insights.series && insights.insights.series.length > 0 ? (
                <div className="space-y-4">
                  {insights.insights.series.map((sr, si) => (
                    <div key={si}>
                      <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">{sr.title}</h3>
                      <ResponsiveContainer width="100%" height={240}>
                        <LineChart data={sr.points} margin={{ left: 8, right: 16, top: 8, bottom: 16 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.25)" />
                          <XAxis dataKey="x" tick={{ fontSize: 11 }} />
                          <YAxis tick={{ fontSize: 11 }} />
                          <RTooltip />
                          <Line type="monotone" dataKey="y" stroke="#6366f1" strokeWidth={2} />
                        </LineChart>
                      </ResponsiveContainer>
                      {(sr.xLabel || sr.yLabel) && <p className="text-center text-[11px] text-slate-400">{sr.yLabel} vs {sr.xLabel}</p>}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-400">No numeric series found in the content to plot as a line chart.</p>
              )}

              <div className="grid gap-4 md:grid-cols-3">
                <InsightCard title="Key findings" items={insights.insights.keyFindings} />
                <InsightCard title="Causes / risk factors" items={insights.insights.causesOrRiskFactors} />
                <InsightCard title="Limitations" items={insights.insights.limitations} />
              </div>
              <p className="text-[11px] text-slate-400">Insights are drawn only from your documents. Not medical advice; check them against the sources.</p>
            </div>
          )}

          {analysisOpen && analysis && (
            <div className="mt-5 space-y-6">
              {/* Stat tiles */}
              {analysis.scope === "report" && analysis.stats && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
                  <StatTile label="Words" value={analysis.stats.words.toLocaleString()} />
                  <StatTile label="Sentences" value={analysis.stats.sentences.toLocaleString()} />
                  <StatTile label="Unique terms" value={analysis.stats.uniqueTerms.toLocaleString()} />
                  <StatTile label="Words/sentence" value={analysis.stats.avgWordsPerSentence} />
                  <StatTile label="Lexical diversity" value={analysis.stats.lexicalDiversity + "%"} />
                  <StatTile label="Reading time" value={analysis.stats.readingTimeMin + " min"} />
                </div>
              )}
              {(analysis.scope === "library" || analysis.scope === "compare") && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <StatTile label="Documents" value={analysis.docCount} />
                  {analysis.totals && <StatTile label="Total words" value={analysis.totals.words.toLocaleString()} />}
                  {analysis.compare && <StatTile label="Shared terms" value={analysis.compare.shared.length} />}
                  {analysis.byType && <StatTile label="Doc types" value={analysis.byType.length} />}
                </div>
              )}

              {/* Top keywords */}
              {analysis.keywords && analysis.keywords.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Top keywords</h3>
                  <BarChart data={analysis.keywords} />
                </div>
              )}

              {/* Key phrases */}
              {analysis.phrases && analysis.phrases.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Key phrases</h3>
                  <div className="flex flex-wrap gap-2">
                    {analysis.phrases.map((p, i) => (
                      <span key={i} className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                        {p.term} <span className="text-slate-400">×{p.count}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Document type breakdown */}
              {analysis.byType && analysis.byType.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Documents by type</h3>
                  <BarChart data={analysis.byType} labelKey="type" valueKey="count" color="bg-indigo-500" />
                </div>
              )}

              {/* Compare: shared + distinctive terms */}
              {analysis.scope === "compare" && analysis.compare && (
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Shared across all</h3>
                    {analysis.compare.shared.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {analysis.compare.shared.map((t, i) => (
                          <span key={i} className="rounded bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">{t}</span>
                        ))}
                      </div>
                    ) : <p className="text-xs text-slate-400">No terms common to every selected document.</p>}
                  </div>
                  <div className="space-y-3">
                    {analysis.compare.unique.map((d) => (
                      <div key={d.id}>
                        <p className="truncate text-xs font-medium text-slate-600 dark:text-slate-300" title={d.title}>Distinctive to: {d.title}</p>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {d.terms.length ? d.terms.map((t, i) => (
                            <span key={i} className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">{t}</span>
                          )) : <span className="text-xs text-slate-400">—</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Per-document distinctive terms (library/compare tfidf) */}
              {analysis.tfidf && analysis.tfidf.length > 0 && (
                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">Distinctive terms per document (TF-IDF)</h3>
                  <div className="space-y-2">
                    {analysis.tfidf.map((d) => (
                      <div key={d.id} className="rounded border border-slate-200 p-2 dark:border-slate-700">
                        <p className="truncate text-xs font-medium text-slate-600 dark:text-slate-300" title={d.title}>{d.title}</p>
                        <div className="mt-1 flex flex-wrap gap-1.5">
                          {d.terms.map((t, i) => (
                            <span key={i} className="rounded bg-orange-50 px-2 py-0.5 text-xs text-orange-700 dark:bg-orange-950 dark:text-orange-300" title={`score ${t.score}`}>{t.term}</span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* ---------------- Benchmark pipeline modes ---------------- */}
        <section className="mt-6 rounded-2xl bg-white p-5 shadow dark:bg-slate-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold">Benchmark pipeline modes</h2>
              <p className="mt-1 text-sm text-slate-500">
                Generate the same report under different pipelines on the same evidence, and compare time and quality. Uses the objective and selected sources from the generate form. Nothing is saved.
              </p>
            </div>
            <button onClick={runBenchmark} disabled={benchRunning}
              className="rounded bg-orange-600 px-3 py-1.5 text-sm text-white disabled:opacity-50">
              {benchRunning ? "Running…" : "Run benchmark"}
            </button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
            {["single", "chained", "verified", "parallel"].map((m) => (
              <label key={m} className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
                <input type="checkbox" checked={benchModes.includes(m)} onChange={() => toggleBenchMode(m)} />
                {m === "single" ? "Single-pass" : m === "chained" ? "Chained" : m === "verified" ? "Chained+verified" : "Parallel (2+ src)"}
              </label>
            ))}
            <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300" title="Also run the faithfulness judge on each mode (slower, uses more quota)">
              <input type="checkbox" checked={benchFaithful} onChange={(e) => setBenchFaithful(e.target.checked)} />
              Judge faithfulness
            </label>
          </div>
          {benchRunning && benchStep && (
            <p className="mt-2 flex items-center gap-2 text-xs text-slate-500">
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-orange-500" /> {benchStep}
            </p>
          )}
          {benchResults.length > 0 && (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-400 dark:border-slate-700">
                    <th className="py-1 pr-3">Mode</th>
                    <th className="py-1 pr-3">Time</th>
                    <th className="py-1 pr-3">Schema</th>
                    <th className="py-1 pr-3">Faithful</th>
                    <th className="py-1 pr-3">Citations</th>
                    <th className="py-1 pr-3">Words</th>
                    <th className="py-1 pr-3">Report</th>
                  </tr>
                </thead>
                <tbody>
                  {benchResults.map((r, i) => (
                    <tr key={i} className="border-b border-slate-100 dark:border-slate-800">
                      <td className="py-1.5 pr-3 font-medium">{r.mode}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{(r.ms / 1000).toFixed(1)}s</td>
                      <td className={"py-1.5 pr-3 tabular-nums " + scoreColor(r.schemaScore)}>{r.error ? "—" : r.schemaScore + "%"}</td>
                      <td className={"py-1.5 pr-3 tabular-nums " + scoreColor(r.faithfulness)}>{r.faithfulness != null ? r.faithfulness + "%" : "—"}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{r.error ? "—" : r.refCount}</td>
                      <td className="py-1.5 pr-3 tabular-nums">{r.error ? "—" : (r.words || 0).toLocaleString()}</td>
                      <td className="py-1.5 pr-3">{!r.error && r.content ? <button onClick={() => setBenchView({ mode: r.mode, content: r.content })} className="text-xs text-orange-600 hover:underline dark:text-orange-400">View</button> : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {benchResults.some((r) => r.error) && (
                <p className="mt-2 text-xs text-red-500">Some modes failed: {benchResults.filter((r) => r.error).map((r) => r.mode + " (" + r.error + ")").join("; ")}</p>
              )}
              {benchView && (
                <div className="mt-4 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h4 className="text-sm font-semibold">Report preview — <span className="text-orange-600 dark:text-orange-400">{benchView.mode}</span></h4>
                    <div className="flex gap-2 text-xs">
                      <button onClick={() => copyText(benchView.content, "Report")} className="text-slate-500 hover:text-orange-600">Copy</button>
                      <button onClick={() => setBenchView(null)} className="text-slate-400 hover:text-slate-600">Close</button>
                    </div>
                  </div>
                  <div className="report-prose max-h-96 overflow-auto leading-7"
                    dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(benchView.content || "", { gfm: true })) }} />
                  <p className="mt-2 text-[11px] text-slate-400">This is a benchmark preview and was not saved. To keep it, Copy it or generate a report normally in that mode.</p>
                </div>
              )}
            </div>
          )}
        </section>

        {/* ---------------- Live streaming view ---------------- */}
        {busy === "generate" && useStream && !perSource && (streamText || chainStep) && (
          <article className="mt-6 rounded-2xl border-2 border-orange-200 bg-white p-6 shadow dark:border-orange-900 dark:bg-slate-900">
            <p className="mb-3 flex items-center gap-2 text-sm font-medium text-orange-600">
              <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-orange-500" /> {chainStep || "Writing report…"}
            </p>
            {streamText
              ? <div className="report-prose leading-7" dangerouslySetInnerHTML={{ __html: streamRendered }} />
              : <p className="text-sm text-slate-500">Reading your sources and preparing a grounded evidence brief…</p>}
          </article>
        )}

        {/* ---------------- Report viewer ---------------- */}
        {report && (
          <article className="mt-6 rounded-2xl bg-white p-6 shadow dark:bg-slate-900">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-700">
              <div>
                <h2 className="text-2xl font-bold">{report.title}</h2>
                <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-500">
                  <span>{report.templateLabel || report.template}</span>
                  <span className="text-slate-400">· {(report.content || "").split(/\s+/).filter(Boolean).length.toLocaleString()} words</span>
                  {report.generationMode && report.generationMode !== "single-pass" && (
                    <span className="rounded bg-orange-100 px-2 py-0.5 text-xs font-medium text-orange-700 dark:bg-orange-950 dark:text-orange-300"
                      title="Generated with the multi-step chain: evidence brief → draft → verify">
                      {report.generationMode.includes("verified") ? "Multi-step · verified" : "Multi-step"}
                    </span>
                  )}
                </p>
                {report.objective && <p className="mt-1 text-xs text-slate-400">{report.objective}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                <label className="flex items-center gap-1 text-xs text-slate-500" title="Append the statistical analysis to exports">
                  <input type="checkbox" checked={exportAnalysis} onChange={(e) => setExportAnalysis(e.target.checked)} /> +analysis
                </label>
                <label className="flex items-center gap-1 text-xs text-slate-500" title="Append the follow-up Q&A to exports">
                  <input type="checkbox" checked={exportQA} onChange={(e) => setExportQA(e.target.checked)} /> +Q&amp;A
                </label>
                <button onClick={() => download(report._id, "pdf")} disabled={busy === "export-pdf"}
                  className="rounded bg-orange-600 px-3 py-1.5 text-sm text-white disabled:opacity-50">Download PDF</button>
                <button onClick={() => download(report._id, "docx")} disabled={busy === "export-docx"}
                  className="rounded bg-slate-700 px-3 py-1.5 text-sm text-white disabled:opacity-50">Download Word</button>
                <button onClick={() => download(report._id, "md")} disabled={busy === "export-md"}
                  className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-600">Markdown</button>
                <button onClick={() => copyText(report.content, "Report")}
                  className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-600">Copy</button>
                <button onClick={() => regenerate(report)} disabled={busy === "generate"}
                  className="rounded border border-orange-300 px-3 py-1.5 text-sm text-orange-700 disabled:opacity-50 dark:border-orange-800 dark:text-orange-300">
                  {busy === "generate" ? "Regenerating…" : "Regenerate"}</button>
                <button onClick={evaluateReport} disabled={evaluating}
                  className="rounded border border-emerald-300 px-3 py-1.5 text-sm text-emerald-700 disabled:opacity-50 dark:border-emerald-800 dark:text-emerald-300">
                  {evaluating ? "Evaluating…" : "Evaluate"}</button>
                <button onClick={checkGrounding} disabled={groundingBusy}
                  className="rounded border border-sky-300 px-3 py-1.5 text-sm text-sky-700 disabled:opacity-50 dark:border-sky-800 dark:text-sky-300">
                  {groundingBusy ? "Checking…" : "Check grounding"}</button>
                <button onClick={() => setCompactReport((v) => !v)}
                  title="Toggle reading density"
                  className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-600">
                  {compactReport ? "Comfortable" : "Compact"}</button>
                <button onClick={() => setReport(null)} className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-600">Close</button>
              </div>
            </div>
            {evaluation && (
              <div className="mb-4 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-800/40">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Evaluation scorecard</h3>
                  <button onClick={() => setEvaluation(null)} className="text-xs text-slate-400 hover:text-slate-600">Hide</button>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="text-center">
                    <div className={"text-2xl font-bold " + scoreColor(evaluation.overall)}>{evaluation.overall}</div>
                    <div className="text-[11px] uppercase tracking-wide text-slate-400">Overall</div>
                  </div>
                  <div className="text-center">
                    <div className={"text-2xl font-bold " + scoreColor(evaluation.schema.score)}>{evaluation.schema.score}%</div>
                    <div className="text-[11px] uppercase tracking-wide text-slate-400">Schema ({evaluation.schema.matched}/{evaluation.schema.total})</div>
                  </div>
                  <div className="text-center">
                    <div className={"text-2xl font-bold " + scoreColor(evaluation.faithfulness ? evaluation.faithfulness.score : null)}>
                      {evaluation.faithfulness && evaluation.faithfulness.score != null ? evaluation.faithfulness.score + "%" : "—"}
                    </div>
                    <div className="text-[11px] uppercase tracking-wide text-slate-400">Faithfulness</div>
                  </div>
                  <div className="text-center">
                    <div className="text-2xl font-bold text-slate-700 dark:text-slate-200">{evaluation.citations.refCount}</div>
                    <div className="text-[11px] uppercase tracking-wide text-slate-400">Citations</div>
                  </div>
                </div>
                <div className="mt-3 space-y-1 text-xs text-slate-500">
                  {evaluation.schema.missing.length > 0 && (
                    <p><span className="font-medium text-slate-600 dark:text-slate-300">Missing sections:</span> {evaluation.schema.missing.join(", ")}</p>
                  )}
                  {evaluation.citations.uncitedSections > 0 && (
                    <p>{evaluation.citations.uncitedSections} section(s) have no citation; {evaluation.citations.density} refs per 1000 words.</p>
                  )}
                  {evaluation.citations.unresolvedRefs.length > 0 && (
                    <p className="text-amber-600 dark:text-amber-400">Unresolved citation labels: {evaluation.citations.unresolvedRefs.map((n) => "[Source " + n + "]").join(", ")}</p>
                  )}
                  {evaluation.faithfulness && (
                    <p>
                      <span className="text-emerald-600 dark:text-emerald-400">{evaluation.faithfulness.supported} supported</span>,{" "}
                      <span className="text-amber-600 dark:text-amber-400">{evaluation.faithfulness.partial} partial</span>,{" "}
                      <span className="text-red-600 dark:text-red-400">{evaluation.faithfulness.unsupported} unsupported</span> claims.
                    </p>
                  )}
                  {evaluation.note && <p className="italic">{evaluation.note}</p>}
                  <p className="text-slate-400">Mode: {evaluation.generationMode} · retrieval: {evaluation.retrievalMode || "n/a"}</p>
                </div>
                {evaluation.faithfulness && evaluation.faithfulness.claims && evaluation.faithfulness.claims.some((c) => c.verdict !== "supported") && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs font-medium text-slate-500">Flagged claims</summary>
                    <ul className="mt-1 space-y-1">
                      {evaluation.faithfulness.claims.filter((c) => c.verdict !== "supported").map((c, i) => (
                        <li key={i} className="text-xs">
                          <span className={c.verdict === "unsupported" ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400"}>[{c.verdict}]</span>{" "}
                          {c.claim}{c.reason ? <span className="text-slate-400"> — {c.reason}</span> : null}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
            {grounding && (
              <div className="mb-4 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-700 dark:bg-slate-800/40">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Claim grounding</h3>
                  <button onClick={() => setGrounding(null)} className="text-xs text-slate-400 hover:text-slate-600">Hide</button>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
                  <span className={"font-bold " + scoreColor(grounding.summary.supportedPct)}>{grounding.summary.supportedPct}% supported</span>
                  <span className="flex items-center gap-1"><span className="inline-block h-3 w-3 rounded bg-emerald-200 dark:bg-emerald-900" /> {grounding.summary.supported} supported</span>
                  <span className="flex items-center gap-1"><span className="inline-block h-3 w-3 rounded bg-amber-200 dark:bg-amber-900" /> {grounding.summary.partial} partial</span>
                  <span className="flex items-center gap-1"><span className="inline-block h-3 w-3 rounded bg-red-200 dark:bg-red-900" /> {grounding.summary.unsupported} unsupported</span>
                  <span className="text-slate-400">({grounding.summary.method === "keyword" ? "keyword match" : "semantic similarity"})</span>
                </div>
                {grounding.sentences.some((x) => x.verdict === "unsupported" || x.verdict === "partial") && (
                  <details className="mt-2" open>
                    <summary className="cursor-pointer text-xs font-medium text-slate-500">Sentences to review</summary>
                    <ul className="mt-1 space-y-1">
                      {grounding.sentences.filter((x) => x.verdict === "unsupported" || x.verdict === "partial").slice(0, 20).map((x, i) => (
                        <li key={i} className="text-xs">
                          <span className={x.verdict === "unsupported" ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400"}>[{x.verdict}]</span>{" "}
                          {x.text}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs font-medium text-slate-500">Highlighted report</summary>
                  <div className="mt-2 leading-7">
                    {grounding.sentences.map((x, i) =>
                      x.type === "heading"
                        ? <p key={i} className="mt-3 font-bold text-slate-700 dark:text-slate-200">{x.text}</p>
                        : <span key={i} className={"rounded px-0.5 " + (verdictBg[x.verdict] || "")} title={x.verdict !== "na" ? `${x.verdict}${x.bestSource ? " · " + x.bestSource : ""} (score ${x.score})` : ""}>{x.text} </span>
                    )}
                  </div>
                </details>
                <p className="mt-2 text-[11px] text-slate-400">Grounding is a similarity heuristic to guide review, not proof: check flagged sentences against the sources yourself.</p>
              </div>
            )}
            {report && <ReadAloud text={toPlain(report.content)} className="mb-4" />}
            {report.citations?.some((citation) => Number.isInteger(Number(citation.citationNumber))) && (
              <p className="mb-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                Select any <strong>[Source N]</strong> citation in the report to inspect the evidence passage used for that label.
              </p>
            )}
            <div
              onClick={handleReportCitationClick}
              className={"report-prose " + (compactReport ? "text-sm leading-6" : "leading-7")}
              dangerouslySetInnerHTML={{ __html: rendered }}
            />
            {activeCitation && (
              <aside id="evidence-panel" className="mt-5 rounded-xl border border-orange-200 bg-orange-50 p-4 dark:border-orange-900 dark:bg-orange-950/30" aria-label={`Evidence for Source ${activeCitation.citationNumber}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-orange-700 dark:text-orange-300">Evidence for Source {activeCitation.citationNumber}</p>
                    <h3 className="mt-1 font-semibold text-slate-900 dark:text-slate-100">{activeCitation.sourceTitle}</h3>
                    <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
                      {[activeCitation.section, activeCitation.page ? `Page ${activeCitation.page}` : ""].filter(Boolean).join(" · ") || "Source excerpt"}
                    </p>
                  </div>
                  <button onClick={() => setActiveCitationNumber(null)} className="rounded border border-orange-300 px-2 py-1 text-xs text-orange-700 dark:border-orange-800 dark:text-orange-300">Close evidence</button>
                </div>
                {activeCitation.evidenceMatch && (
                  <span className="mt-3 inline-flex rounded bg-white px-2 py-1 text-xs font-medium text-slate-600 dark:bg-slate-900 dark:text-slate-300">
                    {activeCitation.evidenceMatch}
                  </span>
                )}
                <blockquote className="mt-3 whitespace-pre-wrap border-l-4 border-orange-300 pl-3 text-sm leading-6 text-slate-700 dark:border-orange-700 dark:text-slate-200">
                  {activeCitation.excerpt || activeCitation.snippet}
                </blockquote>
                <p className="mt-3 text-xs text-slate-500">This is the source passage supplied to the model for this citation label. Check the original document before relying on a generated claim.</p>
              </aside>
            )}
            {report.outline && report.outline.trim() && (
              <details className="mt-6 rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700">
                <summary className="cursor-pointer font-semibold text-slate-600 dark:text-slate-300">
                  Evidence brief (facts extracted from your sources before drafting)
                </summary>
                <div className="report-prose mt-3 leading-7"
                  dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(report.outline, { gfm: true })) }} />
              </details>
            )}
            {report.citations && report.citations.length > 0 && (
              <div className="mt-6 border-t border-slate-200 pt-4 dark:border-slate-700">
                <CitationList
                  citations={report.citations}
                  mode={report.retrievalMode}
                  activeCitationNumber={activeCitationNumber}
                  onSelect={selectCitation}
                />
              </div>
            )}

            {/* ---------------- Follow-up assistant (report as memory) ---------------- */}
            <div className="mt-6 border-t border-slate-200 pt-4 dark:border-slate-700">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Ask follow-up questions</h3>
                <label className="flex items-center gap-1.5 text-xs text-slate-500" title={webConfigured ? "Also search the web" : "Web search is not configured on the server"}>
                  <input type="checkbox" checked={useWebFollow} disabled={!webConfigured}
                    onChange={(e) => setUseWebFollow(e.target.checked)} />
                  Search the web {webConfigured ? "" : "(not configured)"}
                </label>
                {thread.length > 0 && (
                  <button onClick={exportThread} className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:text-orange-600 dark:border-slate-600 dark:text-slate-300">Export thread</button>
                )}
              </div>
              <p className="mt-1 text-xs text-slate-400">This report is kept as memory; answers are grounded in it and your sources{useWebFollow ? ", plus live web results" : ""}.</p>

              {suggestions.length > 0 && thread.length === 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {suggestions.map((q, i) => (
                    <button key={i} onClick={() => askFollowup(q)} disabled={followBusy}
                      className="rounded-full border border-slate-300 px-3 py-1 text-xs text-slate-600 hover:border-orange-400 hover:text-orange-600 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300">
                      {q}
                    </button>
                  ))}
                </div>
              )}

              <div className="mt-3 space-y-3">
                {thread.map((m, i) => (
                  <div key={i} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
                    <div className={"max-w-[85%] rounded-2xl px-4 py-2 text-sm " + (m.role === "user"
                      ? "bg-orange-600 text-white"
                      : "bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100")}>
                      {m.role === "assistant"
                        ? <div className="report-prose leading-6" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(m.content || "", { gfm: true })) }} />
                        : <span>{m.content}</span>}
                      {m.role === "assistant" && m.web && m.web.length > 0 && (
                        <div className="mt-2 border-t border-slate-200 pt-2 dark:border-slate-700">
                          <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Web sources</p>
                          <ol className="mt-1 list-decimal space-y-0.5 pl-4">
                            {m.web.map((w, j) => (
                              <li key={j} className="text-xs">
                                <a href={w.url} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline dark:text-blue-400">{w.title}</a>
                              </li>
                            ))}
                          </ol>
                        </div>
                      )}
                      {m.role === "assistant" && m.content && (() => {
                        const answerKey = String(m.content).replace(/\s+/g, " ").trim();
                        const isSaved = savedAnswers.has(answerKey);
                        const isSaving = savingAnswer === answerKey;
                        return (
                        <button onClick={() => saveAnswerToReport(m.content)} disabled={isSaved || isSaving}
                          className="mt-2 text-[11px] text-orange-600 hover:underline disabled:cursor-default disabled:text-slate-400 disabled:no-underline dark:text-orange-400">
                          {isSaved ? "Saved to report" : isSaving ? "Saving…" : "+ Save into report"}
                        </button>
                        );
                      })()}
                    </div>
                  </div>
                ))}
                {followBusy && (
                  <div className="flex justify-start">
                    <div className="max-w-[85%] rounded-2xl bg-slate-100 px-4 py-2 text-sm text-slate-800 dark:bg-slate-800 dark:text-slate-100">
                      {followStep && !followStream && (
                        <p className="flex items-center gap-2 text-xs text-slate-500">
                          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-orange-500" /> {followStep}
                        </p>
                      )}
                      {followStream && <div className="report-prose leading-6" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(marked.parse(followStream, { gfm: true })) }} />}
                    </div>
                  </div>
                )}
              </div>

              <form onSubmit={(e) => { e.preventDefault(); askFollowup(); }} className="mt-3 flex flex-col gap-2 sm:flex-row">
                <input value={followQ} onChange={(e) => setFollowQ(e.target.value)}
                  placeholder="Ask anything about this report or related info…"
                  className="flex-1 rounded border border-slate-300 p-2 text-sm dark:border-slate-700 dark:bg-slate-800" />
                <button type="submit" disabled={followBusy || !followQ.trim()}
                  className="rounded bg-orange-600 px-4 py-2 text-sm text-white disabled:opacity-50">
                  {followBusy ? "Thinking…" : "Ask"}
                </button>
              </form>
            </div>
          </article>
        )}
      </div>
      {showTop && (
        <button onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
          title="Back to top"
          className="fixed bottom-6 right-6 z-40 rounded-full bg-orange-600 px-4 py-3 text-sm text-white shadow-lg hover:bg-orange-700">
          ↑ Top
        </button>
      )}
    </main>
  );
}

function CitationList({ citations, mode, activeCitationNumber, onSelect }) {
  return (
    <div>
      <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
        Evidence used{mode ? ` · ${mode === "semantic-rag" ? "semantic retrieval" : "full-document context"}` : ""}
      </h3>
      {onSelect && <p className="mt-1 text-xs text-slate-500">Select an evidence card to view its full stored excerpt.</p>}
      <div className="mt-2 space-y-2">
        {citations.map((c, i) => (
          <button
            key={c.citationNumber || i}
            id={c.citationNumber ? `citation-${c.citationNumber}` : undefined}
            type="button"
            onClick={() => c.citationNumber && onSelect?.(Number(c.citationNumber))}
            disabled={!c.citationNumber || !onSelect}
            aria-pressed={Number(c.citationNumber) === activeCitationNumber}
            className={`w-full rounded border p-2.5 text-left text-sm transition-colors ${
              Number(c.citationNumber) === activeCitationNumber
                ? "border-orange-400 bg-orange-50 dark:border-orange-700 dark:bg-orange-950/30"
                : "border-slate-200 dark:border-slate-700"
            } ${c.citationNumber && onSelect ? "hover:border-orange-300 focus:outline-none focus:ring-2 focus:ring-orange-400" : "cursor-default"}`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-slate-700 dark:text-slate-200">
                {c.citationNumber ? `Source ${c.citationNumber} · ` : ""}{c.sourceTitle}
              </span>
              {typeof c.score === "number" && (
                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-500 dark:bg-slate-800">
                  {(c.score * 100).toFixed(0)}% match
                </span>
              )}
            </div>
            {(c.section || c.page || c.evidenceMatch) && (
              <p className="mt-1 text-xs text-slate-500">
                {[c.section, c.page ? `Page ${c.page}` : "", c.evidenceMatch].filter(Boolean).join(" · ")}
              </p>
            )}
            <p className="mt-1 text-xs text-slate-500">{c.snippet}…</p>
          </button>
        ))}
      </div>
    </div>
  );
}
