"use strict";

const { formatTodayYMD, detectDailyNoteIntent } = require("./daily-note-target");
const { resolveEditTargetFile, CURRENT_FILE_CUE_RE } = require("./edit-intent");
const { getCuratedFallbackResults } = require("./browser-cdp-backend");

const QUERY_STOPWORDS = new Set([
  "the", "a", "an", "in", "of", "for", "to", "on", "at", "by", "with", "what", "is",
  "are", "was", "today", "current", "currently", "latest", "now", "please", "find",
  "search", "research", "about", "explain", "show", "get", "me", "and", "or",
  "december", "january", "february", "march", "april", "may", "june", "july",
  "august", "september", "october", "november", "2025", "2026", "2027"
]);

function normalizeQueryTokens(query) {
  return Array.from(
    new Set(
      String(query || "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, " ")
        .split(/\s+/)
        .filter((t) => t.length >= 2 && !QUERY_STOPWORDS.has(t))
    )
  );
}

function queryJaccard(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function canonicalizeUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    u.hash = "";
    for (const p of Array.from(u.searchParams.keys())) {
      if (/^(?:utm_|fbclid|gclid|ref|source)/i.test(p)) {
        u.searchParams.delete(p);
      }
    }
    const str = u.toString();
    return str.endsWith("/") && u.pathname !== "/" ? str.slice(0, -1) : str;
  } catch {
    return String(rawUrl || "").trim();
  }
}

function extractUrlsFromText(text) {
  const matches = String(text || "").match(/https?:\/\/[^\s)>\]"']+/gi) || [];
  return matches.map(canonicalizeUrl);
}

/**
 * Classifies note destination & exact heading hint from a combined research+write prompt
 * like "Search what is the current price of gold in India today and put it near log here."
 */
function detectResearchDestination(userText, app = null, { now = new Date() } = {}) {
  const text = String(userText || "").trim();
  const hasWriteCue =
    /\b(?:put|add|write|insert|save|append|log|record|update)\b/i.test(text) &&
    /\b(?:here|this\s+(?:file|note)|daily|journal|log|notes?|focus|tasks?|near|under|below|after|section)\b/i.test(text);

  if (!hasWriteCue) return null;

  let sectionHint = null;
  const nearMatch = text.match(/\b(?:near|under|in|to|below|after)\s+(?:the\s+)?([a-z0-9 _-]{2,32}?)(?:\s+(?:section|heading|here|in\s+this|of\s+this)|[.,!?]|$)/i);
  if (nearMatch) {
    const candidate = nearMatch[1].trim().replace(/\b(?:here|saying|this|note|file)\b/gi, "").trim();
    if (candidate && candidate.length >= 2) {
      sectionHint = candidate.toLowerCase();
    }
  }
  const daily = detectDailyNoteIntent(text);
  if (!sectionHint && daily.sectionHint) sectionHint = daily.sectionHint;
  if (!sectionHint && /\blog\b/i.test(text)) sectionHint = "log";
  if (!sectionHint && /\bnotes?\b/i.test(text)) sectionHint = "notes";
  if (!sectionHint) sectionHint = "log";

  const targetRes = app ? resolveEditTargetFile(app, text, [], { allowFallbackSources: false }) : { file: null, resolvedBy: "none" };
  return {
    file: targetRes.file || null,
    targetPath: targetRes.file?.path || targetRes.expectedPath || null,
    resolvedBy: targetRes.resolvedBy,
    sectionHint,
    todayYMD: formatTodayYMD(now)
  };
}

/**
 * Builds an explicit deterministic Research Plan BEFORE calling any browser tools.
 */
function buildResearchPlan(userText, { app = null, activeNoteContent = "", now = new Date() } = {}) {
  const text = String(userText || "").trim();
  const lower = text.toLowerCase();
  const todayYMD = formatTodayYMD(now);
  const timeHM = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  let category = "general_web";
  let requiredFacts = ["verified facts", "source URLs", "dates/timestamps if time-sensitive"];
  let guidance = "Search with concise keywords, read top verified URL(s), extract real figures, and cite exact URLs.";
  let defaultSearchQuery = text.replace(/^\/browse\s+/i, "").slice(0, 120);

  if (/\bgold\b|\bsilver\b|\bbullion\b/i.test(lower) && /\bindia|inr|rupee|24k|22k|10g\b/i.test(lower) && !/\b(?:stock|share|etf|mining\s+company)\b/i.test(lower)) {
    category = "indian_gold_price";
    requiredFacts = [
      "24K physical retail gold price in INR (per gram / 10g)",
      "22K physical retail gold price in INR (per gram / 10g)",
      "location/market scope (India average or city)",
      "price date / timestamp"
    ];
    guidance =
      "User wants physical retail gold prices in India (24K and 22K INR per gram / 10g), NOT gold-mining stocks or equity tickers. " +
      "Extract actual INR figures, purity (24K/22K), unit, and date; cross-check with a second bullion source if available.";
    defaultSearchQuery = "gold rate India today 24k 22k per gram";
  } else if (/\bquote|quotes|saying\b/i.test(lower)) {
    category = "literary_quote";
    requiredFacts = ["exact verbatim quote", "author", "source work or Wikiquote URL"];
    guidance = "Search Wikiquote or verified literary references, quote verbatim, and cite exact URL.";
  }

  // Refine dynamic heading match against active note headings (e.g. "near hello world saying" -> "Hello World")
  const destination = detectResearchDestination(text, app, { now });
  if (destination && activeNoteContent && /\bnear\b/i.test(lower)) {
    const headings = Array.from(String(activeNoteContent).matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)).map((m) => m[1].trim());
    for (const h of headings) {
      if (h.length >= 3 && lower.includes(h.toLowerCase())) {
        destination.sectionHint = h.toLowerCase();
        break;
      }
    }
  }

  const userUrls = extractUrlsFromText(text);
  const seedResults = getCuratedFallbackResults(`${category === "indian_gold_price" ? "gold price india 24k 22k" : text}`);

  return {
    originalRequest: text,
    todayYMD,
    timestampLabel: `${todayYMD} ${timeHM}`,
    category,
    requiredFacts,
    guidance,
    defaultSearchQuery,
    userUrls,
    seedUrls: seedResults.map((r) => canonicalizeUrl(r.url)),
    destination,
    budget: {
      maxSearches: 2,
      maxExtractions: 3,
      maxFallbackSearches: 1
    }
  };
}

/**
 * Extracts concise structured bullion highlights so a small model sees clean 24K/22K INR lines
 * instead of 35KB of HTML tables or city navigation links.
 */
function extractStructuredHighlights(category, rawText, url = "", title = "") {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (category === "indian_gold_price") {
    const hi = [];
    for (const l of lines) {
      if (
        (/(?:24k|22k|18k|gold price|gold rate|₹|rs\.?|inr|per gram|10 ?g)/i.test(l) && /\d/.test(l) && l.length <= 360) ||
        /\b\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+20\d{2}\b/i.test(l)
      ) {
        if (!hi.includes(l)) hi.push(l);
      }
      if (hi.length >= 14) break;
    }
    if (hi.length > 0) {
      return `Verified bullion lines extracted from ${title || url}:\n${hi.join("\n")}`;
    }
  }

  if (category === "literary_quote") {
    const quoteLines = [];
    for (const l of lines) {
      if (l.length >= 35 && l.length <= 320 && !/^(toggle|menu|navigation|actions|tools|languages|edit|view history|in other projects)/i.test(l)) {
        quoteLines.push(l);
      }
      if (quoteLines.length >= 12) break;
    }
    if (quoteLines.length > 0) {
      return quoteLines.join("\n");
    }
  }

  return null;
}

/**
 * Stateful deterministic guard enforcing:
 * - Search query canonicalization & duplicate prevention
 * - Verified URL registry (blocks hallucinated/guessed URLs)
 * - TTL caching of search & extracted pages
 * - Per-task search/extraction budgets
 * - Detailed task diagnostics
 */
class ResearchTaskSession {
  constructor(plan, { cacheTtlMs = 5 * 60 * 1000 } = {}) {
    this.plan = plan;
    this.cacheTtlMs = cacheTtlMs;
    this.startedAt = Date.now();
    this.searchRecords = []; // { query, tokens, cachedResult, ts }
    this.verifiedUrls = new Set([...(plan.userUrls || []), ...(plan.seedUrls || [])].map(canonicalizeUrl));
    this.pageCache = new Map(); // canonicalUrl -> { result, ts }
    this.searchesUsed = 0;
    this.extractionsUsed = 0;
    this.actualCalls = [];
    this.duplicatesAvoided = 0;
    this.blockedGuessedUrls = [];
    this.failedCalls = [];
    this.extractedFacts = []; // { url, title, snippet, highlights, state }
  }

  getRemainingBudget() {
    const maxTotalSearch = this.plan.budget.maxSearches + this.plan.budget.maxFallbackSearches;
    return {
      searchesRemaining: Math.max(0, maxTotalSearch - this.searchesUsed),
      extractionsRemaining: Math.max(0, this.plan.budget.maxExtractions - this.extractionsUsed)
    };
  }

  async runGuardedTool(toolName, args = {}, executeFn) {
    const t0 = Date.now();

    if (toolName === "browser_search") {
      const query = String(args.query || "").trim();
      const tokens = normalizeQueryTokens(query);

      for (const prev of this.searchRecords) {
        if (Date.now() - prev.ts > this.cacheTtlMs) continue;
        const sim = queryJaccard(tokens, prev.tokens);
        if (prev.query.toLowerCase() === query.toLowerCase() || sim >= 0.65) {
          this.duplicatesAvoided++;
          return {
            ok: true,
            reusedCache: true,
            resultState: "success_verified",
            text:
              `[CACHE REUSED — equivalent search already completed for "${prev.query}"]\n` +
              `${prev.cachedResult.text}\n\n` +
              `INSTRUCTION: Do not repeat similar searches. Call browser_read_page on one of the URLs above.`
          };
        }
      }

      const maxTotalSearch = this.plan.budget.maxSearches + this.plan.budget.maxFallbackSearches;
      if (this.searchesUsed >= maxTotalSearch) {
        this.duplicatesAvoided++;
        return {
          ok: false,
          resultState: "budget_exhausted",
          text:
            `Search budget reached (${maxTotalSearch}). Verified URLs already found: ${Array.from(this.verifiedUrls).join(", ") || "none"}. ` +
            `Read a verified URL with browser_read_page or synthesize from gathered <web_data>.`
        };
      }

      this.searchesUsed++;
      let res;
      try {
        res = await executeFn(toolName, args);
      } catch (err) {
        this.failedCalls.push({ tool: toolName, query, error: err.message, durationMs: Date.now() - t0 });
        throw err;
      }

      this.actualCalls.push({
        tool: toolName,
        input: query,
        state: res.resultState || (res.ok ? "success_verified" : "empty_extraction"),
        durationMs: Date.now() - t0
      });

      const returnedUrls = (res.results || []).map((r) => canonicalizeUrl(r.url)).filter(Boolean);
      for (const u of returnedUrls) this.verifiedUrls.add(u);
      this.searchRecords.push({ query, tokens, cachedResult: res, ts: Date.now() });
      return res;
    }

    if (toolName === "browser_navigate" || toolName === "browser_read_page" || toolName === "browser_extract_content" || toolName === "browser_get_links") {
      const targetUrl = args.url ? canonicalizeUrl(args.url) : null;
      if (targetUrl) {
        // Guard against hallucinated / model-invented URLs
        if (!this.verifiedUrls.has(targetUrl)) {
          this.duplicatesAvoided++;
          this.blockedGuessedUrls.push(targetUrl);
          const suggestions = Array.from(this.verifiedUrls).slice(0, 4);
          return {
            ok: false,
            resultState: "invalid_result",
            text: suggestions.length
              ? `Blocked unverified URL "${targetUrl}" (not present in search results or prompt). Read one of these verified URLs instead:\n${suggestions.map((u) => `- ${u}`).join("\n")}`
              : `Blocked unverified URL "${targetUrl}". Run browser_search first to obtain real verified URLs.`
          };
        }

        const cached = this.pageCache.get(targetUrl);
        if (toolName === "browser_read_page" && cached && Date.now() - cached.ts <= this.cacheTtlMs) {
          this.duplicatesAvoided++;
          return {
            ...cached.result,
            reusedCache: true,
            text: `[CACHE REUSED — already extracted ${targetUrl}]\n${cached.result.text}`
          };
        }
      }

      if (toolName === "browser_read_page" || toolName === "browser_extract_content") {
        if (this.extractionsUsed >= this.plan.budget.maxExtractions) {
          this.duplicatesAvoided++;
          return {
            ok: false,
            resultState: "budget_exhausted",
            text: `Extraction budget reached (${this.plan.budget.maxExtractions}). Synthesize your verified answer now from gathered <web_data>.`
          };
        }
        this.extractionsUsed++;
      }

      let res;
      try {
        res = await executeFn(toolName, targetUrl ? { ...args, url: targetUrl } : args);
      } catch (err) {
        this.failedCalls.push({ tool: toolName, url: targetUrl, error: err.message, durationMs: Date.now() - t0 });
        throw err;
      }

      const state = res.resultState || (res.ok ? "success_verified" : "empty_extraction");
      this.actualCalls.push({
        tool: toolName,
        input: targetUrl || args.selector || "",
        state,
        durationMs: Date.now() - t0
      });

      if (res.links?.length) {
        for (const l of res.links) {
          if (l?.url) this.verifiedUrls.add(canonicalizeUrl(l.url));
        }
      }

      if (toolName === "browser_read_page") {
        const finalUrl = canonicalizeUrl(res.url || targetUrl || "");
        const highlights = extractStructuredHighlights(this.plan.category, res.rawContent || res.text, finalUrl, res.title);
        const enriched = highlights
          ? {
              ...res,
              highlights,
              text: `<web_data url="${finalUrl}" title="${res.title || ""}" trusted="false">\n${highlights}\n</web_data>`
            }
          : res;
        if (finalUrl && enriched.ok) {
          this.pageCache.set(finalUrl, { result: enriched, ts: Date.now() });
          this.extractedFacts.push({
            url: finalUrl,
            title: res.title || finalUrl,
            highlights: highlights || res.text,
            state
          });
        }
        return enriched;
      }

      return res;
    }

    // Other normalized/custom MCP tools pass through with latency logging
    const res = await executeFn(toolName, args);
    this.actualCalls.push({
      tool: toolName,
      input: String(args.selector || args.url || args.query || ""),
      state: res.resultState || (res.ok ? "success_verified" : "failed"),
      durationMs: Date.now() - t0
    });
    return res;
  }

  /**
   * Deterministically runs Step-1 search + top verified page extraction(s) before asking the 2B model
   * to synthesize or issue follow-up calls. Eliminates Turn-1 tool-skipping and guessed-URL loops.
   */
  async prefetchEvidence(executeFn, { maxReads = 2, signal = null } = {}) {
    const traceLines = [];
    const visitedSources = [];
    const evidenceBlocks = [];

    const readOne = async (url) => {
      if (signal?.aborted) return false;
      const out = await this.runGuardedTool("browser_read_page", { url }, executeFn);
      if (out?.url && !visitedSources.includes(out.url)) visitedSources.push(out.url);
      traceLines.push(`- \`browser_read_page\` (${url}) [${out?.resultState || (out?.ok ? "ok" : "err")}]`);
      if (out?.ok && out?.text) {
        evidenceBlocks.push(out.text);
        return true;
      }
      return false;
    };

    if (this.plan.userUrls?.length > 0) {
      for (const u of this.plan.userUrls.slice(0, maxReads)) {
        await readOne(u);
      }
    } else {
      let candidateUrls = [...(this.plan.seedUrls || [])];
      // Run search when no curated seed URLs exist OR to augment general queries
      if (candidateUrls.length === 0) {
        const sRes = await this.runGuardedTool("browser_search", { query: this.plan.defaultSearchQuery }, executeFn);
        if (sRes?.url && !visitedSources.includes(sRes.url)) visitedSources.push(sRes.url);
        traceLines.push(`- \`browser_search\` (${this.plan.defaultSearchQuery}) [${sRes?.resultState || (sRes?.ok ? "ok" : "empty")}]`);
        if (sRes?.text) evidenceBlocks.push(sRes.text);
        candidateUrls = (sRes?.results || []).map((r) => canonicalizeUrl(r.url)).filter(Boolean);
      } else {
        traceLines.push(`- \`research_plan\` (category=${this.plan.category}, curated=${candidateUrls.length} sources)`);
      }

      let successCount = 0;
      for (const u of candidateUrls) {
        if (successCount >= maxReads || this.extractionsUsed >= this.plan.budget.maxExtractions) break;
        const ok = await readOne(u);
        if (ok) successCount++;
      }
    }

    return { traceLines, visitedSources, evidenceBlocks };
  }

  hasVerifiedData() {
    return this.extractedFacts.some((f) => f.state === "success_verified" || f.state === "success_partial");
  }

  buildDiagnostic({ toolsSelected = [], finalStatus = "unknown", tokensEstimate = 0 } = {}) {
    return {
      originalRequest: this.plan.originalRequest,
      category: this.plan.category,
      todayYMD: this.plan.todayYMD,
      destinationPath: this.plan.destination?.targetPath || null,
      destinationHeading: this.plan.destination?.sectionHint || null,
      toolsSelected,
      actualCalls: this.actualCalls,
      duplicatesAvoided: this.duplicatesAvoided,
      blockedGuessedUrls: this.blockedGuessedUrls,
      failedCalls: this.failedCalls,
      verifiedSourcesCount: this.extractedFacts.length,
      durationMs: Date.now() - this.startedAt,
      tokensEstimate,
      finalStatus
    };
  }
}

module.exports = {
  normalizeQueryTokens,
  queryJaccard,
  canonicalizeUrl,
  detectResearchDestination,
  buildResearchPlan,
  extractStructuredHighlights,
  ResearchTaskSession
};
