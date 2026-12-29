"use strict";

const { BraveCdpBackend, getCuratedFallbackResults } = require("./browser-cdp-backend");
const { BloodMcpBackend } = require("./browser-blood-mcp");
const { McpClient } = require("./mcp-client");
const { classifyBrowserActionRisk, sanitizeWebText } = require("./browser-security");
const { formatTodayYMD } = require("./daily-note-target");
const { resolveNoteWriteDestination } = require("./edit-intent");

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
  return (String(text || "").match(/https?:\/\/[^\s)>\]"']+/gi) || []).map(canonicalizeUrl);
}

function extractStructuredHighlights(category, rawText, url = "", title = "") {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (category === "indian_gold_price" || category === "financial_market") {
    const hi = [];
    for (const l of lines) {
      if (
        (/(?:24k|22k|18k|gold|nifty|sensex|price|rate|close|pre-close|₹|inr|per gram|10 ?g|\^nsei)/i.test(l) &&
          /\d/.test(l) &&
          l.length <= 360) ||
        /\b\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+20\d{2}\b/i.test(l)
      ) {
        if (!hi.includes(l)) hi.push(l);
      }
      if (hi.length >= 14) break;
    }
    if (hi.length > 0) {
      return `Verified figures from ${title || url}:\n${hi.join("\n")}`;
    }
  }

  if (category === "literary_quote") {
    const quotes = lines.filter(
      (l) => l.length >= 35 && l.length <= 320 && !/^(toggle|menu|navigation|actions|tools|languages|edit|view history)/i.test(l)
    );
    if (quotes.length > 0) return quotes.slice(0, 12).join("\n");
  }

  return null;
}

const BROWSER_TOOL_SPECS = {
  browser_search: {
    name: "browser_search",
    description: "Search the web or live open market/encyclopedia APIs and return verified URLs and direct data.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text" }
      },
      required: ["query"]
    }
  },
  browser_navigate: {
    name: "browser_navigate",
    description: "Navigate an isolated browser session to a public HTTP/HTTPS URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http:// or https:// URL" }
      },
      required: ["url"]
    }
  },
  browser_read_page: {
    name: "browser_read_page",
    description: "Read clean rendered text from the current page (or open url and read it in one step).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Optional HTTP/HTTPS URL to open before reading" },
        selector: { type: "string", description: "Optional CSS selector to scope extraction" }
      }
    }
  },
  browser_extract_content: {
    name: "browser_extract_content",
    description: "Extract structured text matching a CSS selector from the current page.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "CSS selector (e.g. 'main p', 'article h2')" }
      },
      required: ["selector"]
    }
  },
  browser_get_links: {
    name: "browser_get_links",
    description: "List outbound HTTP/HTTPS links and anchor labels on the current page.",
    parameters: { type: "object", properties: {} }
  },
  browser_get_page_metadata: {
    name: "browser_get_page_metadata",
    description: "Inspect page title, canonical link, OpenGraph metadata, and meta description.",
    parameters: { type: "object", properties: {} }
  },
  browser_get_accessibility_tree: {
    name: "browser_get_accessibility_tree",
    description: "Inspect the simplified accessibility tree of interactive headings, links, and inputs.",
    parameters: { type: "object", properties: {} }
  },
  browser_click: {
    name: "browser_click",
    description: "Click a button, link, or control matched by CSS selector or visible text.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "CSS selector" },
        text: { type: "string", description: "Visible button or link text" }
      }
    }
  },
  browser_type: {
    name: "browser_type",
    description: "Enter text into an input or textarea element matched by CSS selector.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "CSS selector for input/textarea" },
        value: { type: "string", description: "Text to type into field" }
      },
      required: ["selector", "value"]
    }
  },
  browser_scroll: {
    name: "browser_scroll",
    description: "Scroll the active viewport vertically/horizontally by CSS pixels.",
    parameters: {
      type: "object",
      properties: {
        y: { type: "number", description: "Vertical pixel delta (default 600)" },
        x: { type: "number", description: "Horizontal pixel delta (default 0)" }
      }
    }
  },
  browser_screenshot: {
    name: "browser_screenshot",
    description: "Capture a PNG screenshot of the active browser viewport.",
    parameters: { type: "object", properties: {} }
  },
  browser_close_session: {
    name: "browser_close_session",
    description: "Close an isolated browser session and wipe its temporary profile.",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Optional session identifier" }
      }
    }
  }
};

/**
 * Modular Browser, MCP, & Consolidated Research Task Manager.
 * Owns tool execution, query dedup, URL allowlisting, TTL cache, session auto-reap (16 GB RAM safe),
 * and diagnostic telemetry without duplicate orchestrator subsystems.
 */
class BrowserManager {
  constructor(getSettings) {
    this.getSettings = typeof getSettings === "function" ? getSettings : () => getSettings || {};
    this.braveBackend = new BraveCdpBackend(this.getSettings);
    this.bloodBackend = new BloodMcpBackend(this.getSettings);
    this.customMcpClients = new Map();
    this.operationHistory = [];
    this.activeOperationController = null;
    this.searchCache = new Map(); // canonical query -> { tokens, query, res, ts }
    this.pageCache = new Map(); // canonical url -> { res, ts }
    this.idleTimers = new Map();
  }

  getActiveBackendId() {
    return this.getSettings().browserBackend === "blood-mcp" ? "blood-mcp" : "brave-cdp";
  }

  getActiveBackend() {
    return this.getActiveBackendId() === "blood-mcp" ? this.bloodBackend : this.braveBackend;
  }

  getSupportedBrowserToolSpecs() {
    if (this.getSettings().enableBrowserTools === false) return [];
    return this.getActiveBackend()
      .getSupportedCapabilities()
      .map((name) => BROWSER_TOOL_SPECS[name])
      .filter(Boolean);
  }

  getAllCustomMcpTools() {
    const out = [];
    for (const [serverId, entry] of this.customMcpClients) {
      if (!entry.enabled || !entry.client?.connected) continue;
      for (const tool of entry.client.tools || []) {
        out.push({
          name: `mcp__${serverId}__${tool.name}`,
          description: tool.description || `${tool.name} (${entry.client.name})`,
          parameters: tool.inputSchema || { type: "object", properties: {} },
          _mcpServerId: serverId,
          _mcpToolName: tool.name
        });
      }
    }
    return out;
  }

  async connectConfiguredMcpServers() {
    const servers = Array.isArray(this.getSettings().mcpServers) ? this.getSettings().mcpServers : [];
    const liveIds = new Set(servers.map((x) => x.id));
    for (const [id, entry] of Array.from(this.customMcpClients.entries())) {
      if (!liveIds.has(id) || !entry.enabled) {
        await entry.client.disconnect().catch(() => {});
        if (!liveIds.has(id)) this.customMcpClients.delete(id);
      }
    }

    const results = [];
    for (const srv of servers) {
      if (!srv || !srv.id) continue;
      if (srv.enabled === false) {
        const existing = this.customMcpClients.get(srv.id);
        if (existing) {
          existing.enabled = false;
          await existing.client.disconnect().catch(() => {});
        }
        results.push({ id: srv.id, ok: false, disabled: true });
        continue;
      }

      const client = new McpClient(srv);
      try {
        const res = await client.connect({ timeoutMs: 10000 });
        this.customMcpClients.set(srv.id, { client, enabled: true });
        results.push({ id: srv.id, ok: true, toolCount: res.tools.length });
      } catch (err) {
        this.customMcpClients.set(srv.id, { client, enabled: true });
        results.push({ id: srv.id, ok: false, error: err.message });
      }
    }
    return results;
  }

  /**
   * Builds a lightweight ResearchPlan + guarded execution scope directly on BrowserManager,
   * reusing `edit-intent.js` destination resolution instead of duplicating file/heading logic.
   */
  createResearchTask(userText, { app = null, activeNoteContent = "", now = new Date(), cacheTtlMs = 5 * 60 * 1000 } = {}) {
    const text = String(userText || "").trim();
    const lower = text.toLowerCase();
    const todayYMD = formatTodayYMD(now);
    const timeHM = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    let category = "general_web";
    let guidance = "Search with concise keywords, inspect verified URLs, extract real values, and cite exact URLs.";
    let defaultSearchQuery = text.replace(/^\/browse\s+/i, "").slice(0, 120);

    if (/\bgold\b|\bsilver\b|\bbullion\b/i.test(lower) && /\bindia|inr|rupee|24k|22k|10g\b/i.test(lower) && !/\b(?:stock|share|etf|mining\s+company)\b/i.test(lower)) {
      category = "indian_gold_price";
      guidance = "Retrieve physical retail gold rates in India (24K & 22K INR per gram/10g), NOT mining stocks. Include units, location, and date.";
      defaultSearchQuery = "gold rate India today 24k 22k per gram";
    } else if (/\b(?:nifty\s*50|nifty50|sensex|stock|index|pre-?close|closing|usd\s*inr|bitcoin|btc)\b/i.test(lower)) {
      category = "financial_market";
      guidance = "Extract exact numeric market/index prices (pre-close, latest/close, previous close, currency, exchange timestamp) and cite verified URLs.";
    } else if (/\bquote|quotes|saying\b/i.test(lower)) {
      category = "literary_quote";
      guidance = "Retrieve an exact verbatim quote, author, and Wikiquote/literary URL.";
    }

    const destination = resolveNoteWriteDestination(app, text, activeNoteContent, { now });
    const userUrls = extractUrlsFromText(text);
    const seedResults = category === "indian_gold_price" ? getCuratedFallbackResults("gold price india 24k 22k") : [];

    const plan = {
      originalRequest: text,
      todayYMD,
      timestampLabel: `${todayYMD} ${timeHM}`,
      category,
      guidance,
      defaultSearchQuery,
      userUrls,
      seedUrls: seedResults.map((r) => canonicalizeUrl(r.url)),
      destination,
      budget: { maxSearches: 2, maxExtractions: 3, maxFallbackSearches: 1 }
    };

    const manager = this;
    const verifiedUrls = new Set([...plan.userUrls, ...plan.seedUrls].map(canonicalizeUrl));
    const startedAt = Date.now();

    const task = {
      plan,
      searchesUsed: 0,
      extractionsUsed: 0,
      duplicatesAvoided: 0,
      actualCalls: [],
      blockedGuessedUrls: [],
      failedCalls: [],
      verifiedEvidence: [], // { url, title, text, transportState, verificationState }

      getRemainingBudget() {
        return {
          searchesRemaining: Math.max(0, plan.budget.maxSearches + plan.budget.maxFallbackSearches - task.searchesUsed),
          extractionsRemaining: Math.max(0, plan.budget.maxExtractions - task.extractionsUsed)
        };
      },

      hasVerifiedData() {
        return task.verifiedEvidence.some((e) => e.verificationState === "verified_match" || e.verificationState === "partial_data");
      },

      async runGuardedTool(toolName, args = {}, { sessionId = "nexus-chat", confirmAction = null, signal = null } = {}) {
        const t0 = Date.now();

        if (toolName === "browser_search") {
          const query = String(args.query || "").trim();
          const tokens = normalizeQueryTokens(query);

          for (const [, prev] of manager.searchCache) {
            if (Date.now() - prev.ts > cacheTtlMs) continue;
            if (prev.query.toLowerCase() === query.toLowerCase() || queryJaccard(tokens, prev.tokens) >= 0.65) {
              task.duplicatesAvoided++;
              for (const u of (prev.res.results || []).map((r) => canonicalizeUrl(r.url))) verifiedUrls.add(u);
              for (const es of prev.res.extractedSummaries || []) {
                task.verifiedEvidence.push({
                  url: canonicalizeUrl(es.url),
                  title: es.title,
                  text: prev.res.text,
                  transportState: "ok",
                  verificationState: "verified_match"
                });
              }
              return {
                ...prev.res,
                reusedCache: true,
                text: `[CACHE REUSED — equivalent search already run for "${prev.query}"]\n${prev.res.text}`
              };
            }
          }

          if (task.searchesUsed >= plan.budget.maxSearches + plan.budget.maxFallbackSearches) {
            task.duplicatesAvoided++;
            return {
              ok: false,
              resultState: "budget_exhausted",
              text: `Search budget reached. Verified URLs: ${Array.from(verifiedUrls).join(", ") || "none"}.`
            };
          }

          task.searchesUsed++;
          let res;
          try {
            res = await manager.executeTool(toolName, args, { sessionId, confirmAction, signal });
          } catch (err) {
            task.failedCalls.push({ tool: toolName, input: query, error: err.message, durationMs: Date.now() - t0 });
            throw err;
          }

          const state = res.resultState || (res.ok ? "success_verified" : "empty_extraction");
          task.actualCalls.push({ tool: toolName, input: query, state, durationMs: Date.now() - t0 });
          for (const u of (res.results || []).map((r) => canonicalizeUrl(r.url)).filter(Boolean)) verifiedUrls.add(u);
          for (const es of res.extractedSummaries || []) {
            task.verifiedEvidence.push({
              url: canonicalizeUrl(es.url),
              title: es.title,
              text: res.text,
              transportState: "ok",
              verificationState: "verified_match"
            });
          }
          manager.searchCache.set(tokens.join(" "), { query, tokens, res, ts: Date.now() });
          return res;
        }

        if (toolName === "browser_navigate" || toolName === "browser_read_page" || toolName === "browser_extract_content" || toolName === "browser_get_links") {
          const targetUrl = args.url ? canonicalizeUrl(args.url) : null;
          if (targetUrl) {
            if (!verifiedUrls.has(targetUrl)) {
              task.duplicatesAvoided++;
              task.blockedGuessedUrls.push(targetUrl);
              const suggestions = Array.from(verifiedUrls).slice(0, 4);
              return {
                ok: false,
                resultState: "invalid_result",
                text: suggestions.length
                  ? `Blocked unverified URL "${targetUrl}". Choose one of:\n${suggestions.map((u) => `- ${u}`).join("\n")}`
                  : `Blocked unverified URL "${targetUrl}". Call browser_search first.`
              };
            }

            const cachedPage = manager.pageCache.get(targetUrl);
            if (toolName === "browser_read_page" && cachedPage && Date.now() - cachedPage.ts <= cacheTtlMs) {
              task.duplicatesAvoided++;
              if (cachedPage.evidence) task.verifiedEvidence.push(cachedPage.evidence);
              return { ...cachedPage.res, reusedCache: true, text: `[CACHE REUSED]\n${cachedPage.res.text}` };
            }
          }

          if (toolName === "browser_read_page" || toolName === "browser_extract_content") {
            if (task.extractionsUsed >= plan.budget.maxExtractions) {
              task.duplicatesAvoided++;
              return { ok: false, resultState: "budget_exhausted", text: "Extraction budget reached. Synthesize from gathered evidence." };
            }
            task.extractionsUsed++;
          }

          let res;
          try {
            res = await manager.executeTool(toolName, targetUrl ? { ...args, url: targetUrl } : args, { sessionId, confirmAction, signal });
          } catch (err) {
            task.failedCalls.push({ tool: toolName, input: targetUrl, error: err.message, durationMs: Date.now() - t0 });
            throw err;
          }

          const transportState = res.resultState || (res.ok ? "success_verified" : "empty_extraction");
          task.actualCalls.push({ tool: toolName, input: targetUrl || args.selector || "", state: transportState, durationMs: Date.now() - t0 });

          if (res.links?.length) {
            for (const l of res.links) {
              if (l?.url) verifiedUrls.add(canonicalizeUrl(l.url));
            }
          }

          if (toolName === "browser_read_page") {
            const finalUrl = canonicalizeUrl(res.url || targetUrl || "");
            const highlights = extractStructuredHighlights(plan.category, res.rawContent || res.text, finalUrl, res.title);
            const enriched = highlights
              ? { ...res, highlights, text: `<web_data url="${finalUrl}" title="${res.title || ""}" trusted="false">\n${highlights}\n</web_data>` }
              : res;

            // Distinguish transport success from actual factual relevance
            const hasNumbersForFinance = (plan.category !== "indian_gold_price" && plan.category !== "financial_market") || /\d/.test(highlights || res.rawContent || "");
            const verificationState =
              transportState === "success_verified" && hasNumbersForFinance
                ? (highlights ? "verified_match" : "partial_data")
                : "unverified";

            const evidence = enriched.ok && verificationState !== "unverified"
              ? { url: finalUrl, title: res.title || finalUrl, text: enriched.text, transportState, verificationState }
              : null;

            if (evidence) {
              task.verifiedEvidence.push(evidence);
              if (finalUrl) manager.pageCache.set(finalUrl, { res: enriched, evidence, ts: Date.now() });
            }
            return enriched;
          }

          return res;
        }

        const res = await manager.executeTool(toolName, args, { sessionId, confirmAction, signal });
        task.actualCalls.push({ tool: toolName, input: String(args.url || args.query || ""), state: res.resultState || "ok", durationMs: Date.now() - t0 });
        return res;
      },

      async prefetchEvidence({ sessionId = "nexus-chat", confirmAction = null, signal = null, maxReads = 2 } = {}) {
        const traceLines = [];
        const visitedSources = [];
        const evidenceBlocks = [];

        if (plan.userUrls.length > 0) {
          for (const u of plan.userUrls.slice(0, maxReads)) {
            if (signal?.aborted) break;
            const out = await task.runGuardedTool("browser_read_page", { url: u }, { sessionId, confirmAction, signal });
            if (out?.url && !visitedSources.includes(out.url)) visitedSources.push(out.url);
            traceLines.push(`- \`browser_read_page\` (${u}) [${out?.resultState || "ok"}]`);
            if (out?.ok && out?.text) evidenceBlocks.push(out.text);
          }
          return { traceLines, visitedSources, evidenceBlocks };
        }

        let candidateUrls = [...plan.seedUrls];
        if (candidateUrls.length === 0) {
          const sRes = await task.runGuardedTool("browser_search", { query: plan.defaultSearchQuery }, { sessionId, confirmAction, signal });
          if (sRes?.url && !visitedSources.includes(sRes.url)) visitedSources.push(sRes.url);
          traceLines.push(`- \`browser_search\` (${plan.defaultSearchQuery}) [${sRes?.resultState || "ok"}]`);
          if (sRes?.text) evidenceBlocks.push(sRes.text);
          // If open discovery API already delivered full structured numeric summaries (e.g. Yahoo Finance chart),
          // skip heavy page launch unless verification needs additional scraping
          if (sRes?.extractedSummaries?.length > 0) {
            return { traceLines, visitedSources, evidenceBlocks };
          }
          candidateUrls = (sRes?.results || []).map((r) => canonicalizeUrl(r.url)).filter(Boolean);
        } else {
          traceLines.push(`- \`research_plan\` (category=${plan.category}, curated=${candidateUrls.length} sources)`);
        }

        let okReads = 0;
        for (const u of candidateUrls) {
          if (signal?.aborted || okReads >= maxReads || task.extractionsUsed >= plan.budget.maxExtractions) break;
          const out = await task.runGuardedTool("browser_read_page", { url: u }, { sessionId, confirmAction, signal });
          if (out?.url && !visitedSources.includes(out.url)) visitedSources.push(out.url);
          traceLines.push(`- \`browser_read_page\` (${u}) [${out?.resultState || "ok"}]`);
          if (out?.ok && out?.text) {
            evidenceBlocks.push(out.text);
            okReads++;
          }
        }
        return { traceLines, visitedSources, evidenceBlocks };
      },

      buildDiagnostic({ toolsSelected = [], finalStatus = "unknown", tokensEstimate = 0 } = {}) {
        return {
          originalRequest: plan.originalRequest,
          category: plan.category,
          todayYMD: plan.todayYMD,
          destinationPath: plan.destination?.targetPath || null,
          destinationHeading: plan.destination?.sectionHint || null,
          toolsSelected,
          actualCalls: task.actualCalls,
          duplicatesAvoided: task.duplicatesAvoided,
          blockedGuessedUrls: task.blockedGuessedUrls,
          failedCalls: task.failedCalls,
          verifiedSourcesCount: task.verifiedEvidence.length,
          durationMs: Date.now() - startedAt,
          tokensEstimate,
          finalStatus
        };
      }
    };

    return task;
  }

  scheduleIdleReap(sessionId = "nexus-chat", delayMs = 10000) {
    clearTimeout(this.idleTimers.get(sessionId));
    const t = setTimeout(() => {
      this.idleTimers.delete(sessionId);
      if (this.getActiveBackendId() === "brave-cdp") {
        this.braveBackend.closeSession(sessionId).catch(() => {});
      }
    }, delayMs);
    this.idleTimers.set(sessionId, t);
  }

  async executeTool(toolName, args = {}, { sessionId = "default", confirmAction = null, signal = null, timeoutMs = 30000 } = {}) {
    const started = Date.now();
    const s = this.getSettings();
    const risk = classifyBrowserActionRisk(toolName, args);

    if (risk.requiresConfirmation && s.confirmConsequentialBrowserActions !== false) {
      if (typeof confirmAction !== "function") {
        throw new Error(`Blocked stateful browser action "${toolName}" without explicit user confirmation.`);
      }
      const approved = await confirmAction({ toolName, args, risk });
      if (!approved) {
        this._recordHistory({ tool: toolName, summary: `Denied: ${risk.summary}`, ok: false, durationMs: Date.now() - started });
        return { ok: false, denied: true, resultState: "denied_by_user", text: `User cancelled browser action (${risk.summary}).` };
      }
    }

    const ctrl = new AbortController();
    this.activeOperationController = ctrl;
    const onExtAbort = () => ctrl.abort("user");
    if (signal) {
      if (signal.aborted) ctrl.abort("user");
      else signal.addEventListener("abort", onExtAbort, { once: true });
    }

    try {
      let result;
      if (toolName.startsWith("mcp__")) {
        const customSpec = this.getAllCustomMcpTools().find((t) => t.name === toolName);
        if (!customSpec) throw new Error(`Custom MCP tool "${toolName}" not found.`);
        const entry = this.customMcpClients.get(customSpec._mcpServerId);
        result = await entry.client.callTool(customSpec._mcpToolName, args, { timeoutMs, signal: ctrl.signal });
      } else {
        const backend = this.getActiveBackend();
        const supported = backend.getSupportedCapabilities();
        if (!supported.includes(toolName)) {
          throw new Error(`Tool "${toolName}" is not supported by active backend "${backend.name}".`);
        }
        result = await backend.execute(toolName, args, { sessionId, timeoutMs, signal: ctrl.signal });
      }

      this._recordHistory({
        tool: toolName,
        summary: sanitizeWebText(args.url || args.query || args.selector || toolName, 90),
        ok: Boolean(result?.ok !== false),
        durationMs: Date.now() - started
      });
      return result;
    } catch (err) {
      this._recordHistory({
        tool: toolName,
        summary: sanitizeWebText(err.message, 100),
        ok: false,
        durationMs: Date.now() - started
      });
      throw err;
    } finally {
      if (signal) signal.removeEventListener("abort", onExtAbort);
      if (this.activeOperationController === ctrl) {
        this.activeOperationController = null;
      }
    }
  }

  _recordHistory(entry) {
    this.operationHistory.unshift({
      timestamp: Date.now(),
      backend: this.getActiveBackendId(),
      ...entry
    });
    if (this.operationHistory.length > 30) {
      this.operationHistory.length = 30;
    }
  }

  abortActiveOperation() {
    if (this.activeOperationController) {
      this.activeOperationController.abort("user");
      this.activeOperationController = null;
    }
  }

  getStatusSnapshot() {
    return {
      enabled: this.getSettings().enableBrowserTools !== false,
      activeBackend: this.getActiveBackend().getStatus(),
      brave: this.braveBackend.getStatus(),
      blood: this.bloodBackend.getStatus(),
      customMcpCount: this.customMcpClients.size,
      supportedTools: this.getSupportedBrowserToolSpecs().map((t) => t.name),
      history: this.operationHistory.slice(0, 15)
    };
  }

  async shutdownAll() {
    this.abortActiveOperation();
    for (const [, t] of this.idleTimers) clearTimeout(t);
    this.idleTimers.clear();
    await this.braveBackend.closeAll().catch(() => {});
    await this.bloodBackend.closeAll().catch(() => {});
    for (const [, entry] of this.customMcpClients) {
      await entry.client.disconnect().catch(() => {});
    }
  }
}

module.exports = {
  BrowserManager,
  BROWSER_TOOL_SPECS,
  normalizeQueryTokens,
  queryJaccard,
  canonicalizeUrl,
  extractStructuredHighlights
};
