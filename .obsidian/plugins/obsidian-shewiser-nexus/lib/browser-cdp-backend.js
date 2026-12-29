"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  validateBrowserUrlSync,
  validateBrowserUrl,
  sanitizeWebText,
  wrapUntrustedWebData
} = require("./browser-security");

const DEFAULT_BRAVE_PATH = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";

const CDP_SUPPORTED_TOOLS = [
  "browser_search",
  "browser_navigate",
  "browser_read_page",
  "browser_extract_content",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_get_links",
  "browser_get_page_metadata",
  "browser_screenshot",
  "browser_get_accessibility_tree",
  "browser_close_session"
];

function detectPageChallengeOrState(title, bodyText) {
  const t = String(title || "").toLowerCase();
  const b = String(bodyText || "").toLowerCase();
  if (
    t.includes("captcha") ||
    b.includes("bots use duckduckgo") ||
    b.includes("select all squares") ||
    b.includes("verify you are human") ||
    b.includes("unusual traffic") ||
    (t.includes("403") && b.includes("forbidden")) ||
    b.includes("access denied")
  ) {
    return { resultState: "blocked_request", reason: "Target site presented an anti-bot or access challenge." };
  }
  if (!b.trim()) {
    return { resultState: "empty_extraction", reason: "Page rendered empty visible text." };
  }
  return { resultState: "success_verified", reason: null };
}

/**
 * Provides verified, open-access public sources for common research categories
 * when headless search engines challenge automated browsers.
 */
function getCuratedFallbackResults(query) {
  const q = String(query || "").toLowerCase();
  const out = [];

  if (/\b(gold|silver|bullion|mcx|24k|22k)\b/.test(q) && /\bindia|inr|rupee|delhi|mumbai|kolkata|chennai|bangalore\b/.test(q)) {
    out.push(
      {
        title: "Gold Rate Today in India (24K / 22K / 18K INR per gram) — Goodreturns",
        url: "https://www.goodreturns.in/gold-rates/",
        snippet: "Daily updated physical retail 24K, 22K, and 18K gold rates in INR across Indian cities."
      },
      {
        title: "Gold Price per Gram in India (INR) — GoldPriceZ",
        url: "https://goldpricez.com/in/gram",
        snippet: "Live 24K/22K gold rates per gram and ounce in Indian Rupees."
      },
      {
        title: "Today Gold Rate in India — BankBazaar",
        url: "https://www.bankbazaar.com/gold-rate-india.html",
        snippet: "22K and 24K physical retail gold price trends across major Indian cities."
      }
    );
  }
  return out;
}

const MARKET_QUERY_RE = /\b(nifty\s*50|nifty50|sensex|stock|share|index|price|rate|market|closing|close|pre-?close|currency|usd|inr|gold|silver|btc|bitcoin|nasdaq|sp500|s&p|ticker|nse|bse)\b/i;

function extractMarketSearchTerms(query) {
  return String(query || "")
    .replace(/\b(what|is|the|current|today|before|closing|market|and|put|in|this|file|near|log|please|price|value|rate|of|check|find|search|research)\b/gi, " ")
    .replace(/\bnifty\s*50\b|\bnifty50\b/gi, "NIFTY 50")
    .replace(/\bsensex\b/gi, "SENSEX")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Queries open public JSON endpoints (Yahoo Finance Search + Intraday Chart, DuckDuckGo Instant Answer,
 * Wikipedia/Wikiquote Search) without CAPTCHA bypasses when HTML search engines block headless browsers.
 */
async function queryOpenDiscoveryApis(query, { signal = null } = {}) {
  const results = [];
  const extractedSummaries = [];
  const q = String(query || "").trim();
  if (!q) return { results, extractedSummaries };

  // 1. Live financial/market query via Yahoo Finance Search -> 5m intraday chart
  if (MARKET_QUERY_RE.test(q)) {
    const cleanTerms = extractMarketSearchTerms(q) || q;
    const candidatesToTry = Array.from(new Set([cleanTerms, cleanTerms.split(" ").slice(0, 2).join(" ")].filter(Boolean)));
    for (const term of candidatesToTry) {
      try {
        const sUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(term)}&quotesCount=3&newsCount=0`;
        const sr = await fetch(sUrl, { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "error", signal });
        if (!sr.ok) continue;
        const sj = await sr.json();
        const quotes = Array.isArray(sj?.quotes) ? sj.quotes : [];
        const top = quotes.find((x) => x.symbol) || null;
        if (!top?.symbol) continue;

        const cUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(top.symbol)}?range=1d&interval=5m`;
        const cr = await fetch(cUrl, { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "error", signal });
        if (!cr.ok) continue;
        const cj = await cr.json();
        const chartRes = cj?.chart?.result?.[0];
        const meta = chartRes?.meta || {};
        const timestamps = Array.isArray(chartRes?.timestamp) ? chartRes.timestamp : [];
        const rawCloses = Array.isArray(chartRes?.indicators?.quote?.[0]?.close) ? chartRes.indicators.quote[0].close : [];
        const validBars = [];
        for (let i = 0; i < Math.min(timestamps.length, rawCloses.length); i++) {
          if (typeof rawCloses[i] === "number" && Number.isFinite(rawCloses[i])) {
            validBars.push({ ts: timestamps[i], close: Number(rawCloses[i].toFixed(2)) });
          }
        }
        const lastBar = validBars[validBars.length - 1] || null;
        const preCloseBar = validBars.length >= 2 ? validBars[validBars.length - 2] : lastBar;
        const tz = meta.exchangeTimezoneName || "UTC";
        const fmtTime = (sec) => {
          if (!sec) return "";
          try {
            return new Date(sec * 1000).toLocaleString("en-IN", { timeZone: tz, hour12: false });
          } catch {
            return new Date(sec * 1000).toISOString();
          }
        };

        const quoteUrl = `https://finance.yahoo.com/quote/${encodeURIComponent(top.symbol)}`;
        const curr = meta.currency || "";
        const summary = [
          `Symbol: ${top.longname || top.shortname || top.symbol} (${top.symbol}, Exchange: ${meta.fullExchangeName || meta.exchangeName || "N/A"})`,
          meta.regularMarketPrice != null ? `Latest / Close Price: ${meta.regularMarketPrice} ${curr} (at ${fmtTime(meta.regularMarketTime)} ${tz})` : null,
          preCloseBar ? `Pre-Close Bar: ${preCloseBar.close} ${curr} (at ${fmtTime(preCloseBar.ts)} ${tz})` : null,
          meta.chartPreviousClose != null ? `Previous Close: ${meta.chartPreviousClose} ${curr}` : null,
          meta.regularMarketDayHigh != null ? `Day Range: ${meta.regularMarketDayLow} - ${meta.regularMarketDayHigh} ${curr}` : null
        ].filter(Boolean).join("\n");

        results.push({
          title: `${top.shortname || top.symbol} (${top.symbol}) Live Quote & Intraday Bars`,
          url: quoteUrl,
          snippet: summary.replace(/\n/g, " | ")
        });
        extractedSummaries.push({ url: quoteUrl, title: top.shortname || top.symbol, content: summary });
        break;
      } catch {
        // continue gracefully to other discovery providers
      }
    }
  }

  // 2. Physical retail Indian bullion fallback if INR gram/24K/22K gold specifically asked
  const curated = getCuratedFallbackResults(q);
  for (const c of curated) {
    if (!results.some((r) => r.url === c.url)) results.push(c);
  }

  // 3. DuckDuckGo Instant Answer + Wikimedia/Wikiquote Search JSON
  const cleanWikiQ = q
    .replace(/\b(research|find|any|quote|quotes|saying|explanation|today|current|latest|about|who|what|put|this|file|near)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim() || q;
  const wikiHost = /\bquote|quotes|saying\b/i.test(q) ? "en.wikiquote.org" : "en.wikipedia.org";
  try {
    const [ddgRes, wikiRes] = await Promise.allSettled([
      fetch(`https://api.duckduckgo.com/?q=${encodeURIComponent(cleanWikiQ)}&format=json&no_html=1&skip_disambig=1`, { redirect: "error", signal }),
      fetch(`https://${wikiHost}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanWikiQ)}&utf8=1&format=json&srlimit=4`, { redirect: "error", signal })
    ]);
    if (ddgRes.status === "fulfilled" && ddgRes.value.ok) {
      const ddg = await ddgRes.value.json();
      if (ddg?.AbstractURL && ddg?.AbstractText) {
        results.push({ title: ddg.Heading || cleanWikiQ, url: ddg.AbstractURL, snippet: ddg.AbstractText });
      }
    }
    if (wikiRes.status === "fulfilled" && wikiRes.value.ok) {
      const wk = await wikiRes.value.json();
      for (const hit of wk?.query?.search || []) {
        const wUrl = `https://${wikiHost}/wiki/${encodeURIComponent(String(hit.title || "").replace(/ /g, "_"))}`;
        const snip = String(hit.snippet || "").replace(/<[^>]+>/g, "");
        if (!results.some((r) => r.url === wUrl)) {
          results.push({ title: `${hit.title} (${wikiHost === "en.wikiquote.org" ? "Wikiquote" : "Wikipedia"})`, url: wUrl, snippet: snip });
        }
      }
    }
  } catch {
    // non-fatal
  }

  return { results, extractedSummaries };
}

/**
 * Native Brave Headless CDP Backend for Intel macOS (zero external dependencies).
 * Launches isolated temporary profiles per session and enforces SSRF/private-network
 * blocking at both pre-flight DNS lookup and live CDP Fetch interception.
 */
class BraveCdpBackend {
  constructor(getSettings) {
    this.id = "brave-cdp";
    this.name = "Brave Headless CDP (Native)";
    this.getSettings = typeof getSettings === "function" ? getSettings : () => getSettings || {};
    this.sessions = new Map(); // sessionId -> session record
    this.defaultSessionId = "default";
    this.blockedSearchHosts = new Set();
    this.lastError = null;
  }

  getExecutablePath() {
    return this.getSettings().braveExecutablePath || DEFAULT_BRAVE_PATH;
  }

  isBinaryAvailable() {
    try {
      return fs.existsSync(this.getExecutablePath());
    } catch {
      return false;
    }
  }

  getSupportedCapabilities() {
    return this.isBinaryAvailable() ? [...CDP_SUPPORTED_TOOLS] : [];
  }

  getStatus() {
    return {
      backend: this.id,
      name: this.name,
      available: this.isBinaryAvailable(),
      executablePath: this.getExecutablePath(),
      activeSessions: this.sessions.size,
      lastError: this.lastError
    };
  }

  async ensureSession(sessionId = null, { timeoutMs = 12000, signal = null } = {}) {
    const sid = sessionId || this.defaultSessionId;
    const existing = this.sessions.get(sid);
    if (existing && existing.ws && existing.ws.readyState === 1 && !existing.proc?.killed) {
      return existing;
    }
    if (existing) {
      await this.closeSession(sid);
    }
    return await this._launchSession(sid, { timeoutMs, signal });
  }

  async _launchSession(sessionId, { timeoutMs = 12000, signal = null } = {}) {
    const exe = this.getExecutablePath();
    if (!fs.existsSync(exe)) {
      throw new Error(`Brave Browser executable not found at "${exe}".`);
    }
    const WsCtor = globalThis.WebSocket;
    if (typeof WsCtor !== "function") {
      throw new Error("Built-in WebSocket is unavailable in this runtime.");
    }

    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `shewiser-cdp-${sessionId.replace(/[^a-z0-9_-]/gi, "")}-`));
    const proc = spawn(
      exe,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--metrics-recording-only",
        "--disable-gpu",
        "--mute-audio",
        "about:blank"
      ],
      { shell: false, stdio: ["ignore", "ignore", "pipe"] }
    );

    const session = {
      id: sessionId,
      proc,
      profileDir,
      port: null,
      ws: null,
      nextRpcId: 1,
      pendingRpc: new Map(),
      listeners: new Set(),
      currentUrl: "about:blank",
      currentTitle: "",
      startedAt: Date.now()
    };
    this.sessions.set(sessionId, session);

    try {
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out launching Brave headless CDP.")), timeoutMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
        };
        if (signal) {
          if (signal.aborted) return onAbort();
          signal.addEventListener("abort", onAbort, { once: true });
        }

        const stderrLines = [];
        proc.stderr.on("data", (chunk) => {
          const text = chunk.toString("utf8");
          stderrLines.push(text);
          const m = text.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//);
          if (m) {
            clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve(Number(m[1]));
          }
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(new Error(`Brave exited early (${code}): ${stderrLines.join("").slice(0, 200)}`));
        });
      });

      session.port = port;
      let pageTarget = null;
      for (let attempt = 0; attempt < 15; attempt++) {
        if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
        const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: "error" });
        const targets = await listRes.json();
        pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) || targets.find((t) => t.webSocketDebuggerUrl);
        if (pageTarget) break;
        if (attempt === 6) {
          await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT", redirect: "error" }).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      if (!pageTarget?.webSocketDebuggerUrl) {
        throw new Error("Brave CDP did not expose a debuggable page target.");
      }

      const ws = new WsCtor(pageTarget.webSocketDebuggerUrl);
      session.ws = ws;

      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("Timed out connecting to Brave CDP WebSocket.")), 6000);
        ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("Brave CDP WebSocket error.")); }, { once: true });
      });

      ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
        } catch {
          return;
        }
        if (msg.id != null && session.pendingRpc.has(msg.id)) {
          const p = session.pendingRpc.get(msg.id);
          session.pendingRpc.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method) {
          if (msg.method === "Fetch.requestPaused") {
            this._handleInterceptedRequest(session, msg.params);
          }
          for (const fn of session.listeners) {
            try { fn(msg); } catch {}
          }
        }
      });

      ws.addEventListener("close", () => {
        for (const [, p] of session.pendingRpc) {
          clearTimeout(p.timer);
          p.reject(new Error("Brave CDP socket closed."));
        }
        session.pendingRpc.clear();
      });

      await this._rpc(session, "Page.enable");
      await this._rpc(session, "Runtime.enable");
      await this._rpc(session, "Accessibility.enable").catch(() => {});
      await this._rpc(session, "Fetch.enable", {
        patterns: [{ urlPattern: "*", requestStage: "Request" }]
      });

      this.lastError = null;
      return session;
    } catch (err) {
      this.lastError = err.message;
      await this.closeSession(sessionId);
      throw err;
    }
  }

  _handleInterceptedRequest(session, params) {
    const reqId = params?.requestId;
    const reqUrl = params?.request?.url || "";
    if (!reqId) return;

    const allowPrivate = Boolean(this.getSettings().allowPrivateBrowserNetworks);
    const parsedCheck = reqUrl.startsWith("about:") || reqUrl.startsWith("data:")
      ? { ok: reqUrl === "about:blank" || reqUrl.startsWith("data:image/") }
      : validateBrowserUrlSync(reqUrl, { allowPrivateNetworks: allowPrivate });

    if (!parsedCheck.ok) {
      this._rpc(session, "Fetch.failRequest", { requestId: reqId, errorReason: "BlockedByClient" }).catch(() => {});
      return;
    }
    this._rpc(session, "Fetch.continueRequest", { requestId: reqId }).catch(() => {});
  }

  _rpc(session, method, params = {}, { timeoutMs = 15000, signal = null } = {}) {
    if (!session?.ws || session.ws.readyState !== 1) {
      return Promise.reject(new Error("Brave CDP WebSocket is not connected."));
    }
    const id = session.nextRpcId++;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      }
      const onAbort = () => {
        if (session.pendingRpc.has(id)) {
          session.pendingRpc.delete(id);
          clearTimeout(timer);
          reject(Object.assign(new Error("Cancelled"), { name: "AbortError" }));
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        if (session.pendingRpc.has(id)) {
          session.pendingRpc.delete(id);
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);

      session.pendingRpc.set(id, {
        timer,
        resolve: (v) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        reject: (e) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      });

      session.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async _eval(session, expression, { timeoutMs = 15000, signal = null } = {}) {
    const res = await this._rpc(
      session,
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      { timeoutMs, signal }
    );
    if (res?.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS evaluation failed";
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  async _navigateRaw(session, targetUrl, { timeoutMs = 20000, signal = null } = {}) {
    const allowPrivate = Boolean(this.getSettings().allowPrivateBrowserNetworks);
    const check = await validateBrowserUrl(targetUrl, { allowPrivateNetworks: allowPrivate });
    if (!check.ok) {
      throw new Error(check.error);
    }

    const loadDone = new Promise((resolve) => {
      const onEvt = (msg) => {
        if (msg.method === "Page.loadEventFired" || msg.method === "Page.frameStoppedLoading") {
          session.listeners.delete(onEvt);
          clearTimeout(t);
          resolve();
        }
      };
      const t = setTimeout(() => {
        session.listeners.delete(onEvt);
        resolve();
      }, Math.min(timeoutMs, 12000));
      session.listeners.add(onEvt);
    });

    const nav = await this._rpc(session, "Page.navigate", { url: check.url }, { timeoutMs, signal });
    if (nav?.errorText) {
      throw new Error(`Navigation failed: ${nav.errorText}`);
    }
    await loadDone;
    await new Promise((r) => setTimeout(r, 250));

    const meta = await this._eval(session, `({ url: location.href, title: document.title || "" })`, { timeoutMs: 5000, signal });
    const postCheck = await validateBrowserUrl(meta?.url || check.url, { allowPrivateNetworks: allowPrivate });
    if (!postCheck.ok) {
      await this._rpc(session, "Page.navigate", { url: "about:blank" }).catch(() => {});
      throw new Error(`Blocked post-redirect target: ${postCheck.error}`);
    }
    session.currentUrl = meta?.url || check.url;
    session.currentTitle = meta?.title || "";
    return { url: session.currentUrl, title: session.currentTitle };
  }

  async execute(toolName, args = {}, { sessionId = null, timeoutMs = 25000, signal = null } = {}) {
    const sid = sessionId || args.sessionId || this.defaultSessionId;
    if (toolName === "browser_close_session") {
      await this.closeSession(sid);
      return { ok: true, closedSession: sid };
    }

    if (toolName === "browser_search") {
      const query = String(args.query || "").trim();
      if (!query) throw new Error("Search query is required.");
      const searchProvider = this.getSettings().searchProviderUrl || "https://html.duckduckgo.com/html/?q=";
      const searchUrl = `${searchProvider}${encodeURIComponent(query)}`;
      let results = [];
      let resultState = "empty_extraction";
      let stateNote = "";
      let extractedSummaries = [];

      // Try fast non-CAPTCHA open JSON APIs first for market tickers / encyclopedic queries (0 MB browser RAM)
      const isMarketOrWiki = MARKET_QUERY_RE.test(query) || /\b(quote|quotes|saying|who is|what is|wikipedia|wikiquote)\b/i.test(query);
      if (isMarketOrWiki) {
        const openFirst = await queryOpenDiscoveryApis(query, { signal });
        if (openFirst.extractedSummaries.length > 0 || openFirst.results.length > 0) {
          results = openFirst.results;
          extractedSummaries = openFirst.extractedSummaries;
          resultState = extractedSummaries.length > 0 ? "success_verified" : "success_partial";
          stateNote = "Resolved via fast zero-CAPTCHA open discovery APIs.";
        }
      }

      let providerHost = "";
      try { providerHost = new URL(searchProvider).hostname; } catch {}

      if (results.length === 0 && (!providerHost || !this.blockedSearchHosts.has(providerHost))) {
        const session = await this.ensureSession(sid, { timeoutMs: 12000, signal });
        try {
          await this._navigateRaw(session, searchUrl, { timeoutMs, signal });
          const rawCheck = await this._eval(
            session,
            `(() => ({ title: document.title || "", text: (document.body?.innerText || "").slice(0, 600) }))()`,
            { timeoutMs: 5000, signal }
          );
          const challenge = detectPageChallengeOrState(rawCheck?.title, rawCheck?.text);
          if (challenge.resultState === "blocked_request") {
            resultState = "blocked_request";
            stateNote = challenge.reason;
            if (providerHost) this.blockedSearchHosts.add(providerHost);
          } else {
            results = await this._eval(
              session,
              `(() => {
                const out = [];
                const links = document.querySelectorAll(".result__a, a.result-link, h2 a, .b_algo h2 a");
                for (const a of links) {
                  if (out.length >= 8) break;
                  const href = a.href || "";
                  const title = (a.innerText || "").trim();
                  const parent = a.closest(".result, tr, .b_algo");
                  const snip = parent?.querySelector(".result__snippet, .result-snippet, .b_caption p")?.innerText?.trim() || "";
                  if (title && /^https?:/i.test(href)) out.push({ title, url: href, snippet: snip });
                }
                return out;
              })()`,
              { timeoutMs: 8000, signal }
            );
            if (results?.length) resultState = "success_verified";
          }
        } catch (searchErr) {
          resultState = "navigation_failure";
          stateNote = searchErr?.message || "Primary search navigation failed.";
        }
      }

      if (results.length === 0) {
        const openRes = await queryOpenDiscoveryApis(query, { signal });
        if (openRes.results.length > 0) {
          results = openRes.results;
          extractedSummaries = openRes.extractedSummaries;
          resultState = extractedSummaries.length > 0 ? "success_verified" : "success_partial";
          stateNote = `${stateNote ? `${stateNote} ` : ""}Resolved via open API discovery.`;
        }
      }

      const formatted = (results || [])
        .map((r, i) => `${i + 1}. [${r.title}](${r.url})${r.snippet ? `\n   ${r.snippet}` : ""}`)
        .join("\n");
      const directEvidence = extractedSummaries.map((e) => `\n[DIRECT DATA — ${e.title}]\n${e.content}`).join("\n");
      return {
        ok: results.length > 0,
        resultState,
        stateNote,
        url: extractedSummaries[0]?.url || searchUrl,
        title: `Search: ${query}`,
        results: results || [],
        extractedSummaries,
        text: wrapUntrustedWebData({
          url: extractedSummaries[0]?.url || searchUrl,
          title: `Search (${resultState}): ${query}`,
          content: `${stateNote ? `Status: ${resultState} — ${stateNote}\n\n` : ""}${formatted || "No results available."}${directEvidence}`
        })
      };
    }

    const session = await this.ensureSession(sid, { timeoutMs: 12000, signal });

    switch (toolName) {

      case "browser_navigate": {
        const nav = await this._navigateRaw(session, args.url, { timeoutMs, signal });
        return {
          ok: true,
          resultState: "success_verified",
          url: nav.url,
          title: nav.title,
          text: `Navigated to "${nav.title || nav.url}" (${nav.url}). Call browser_read_page to extract text.`
        };
      }

      case "browser_read_page": {
        if (args.url) {
          await this._navigateRaw(session, args.url, { timeoutMs, signal });
        }
        const page = await this._eval(
          session,
          `(() => {
            const clone = document.body ? document.body.cloneNode(true) : null;
            if (!clone) return { url: location.href, title: document.title || "", content: "" };
            const noise = [
              "script", "style", "noscript", "svg", "iframe", "nav", "footer", "aside", "select",
              "[role='navigation']", "[role='banner']", "[role='complementary']",
              ".mw-jump-link", ".vector-menu", ".vector-header-container", "#p-lang-btn", ".mw-editsection"
            ];
            for (const sel of noise) {
              for (const el of clone.querySelectorAll(sel)) el.remove();
            }
            const scopeSel = ${JSON.stringify(args.selector || "")};
            const targetEl = (scopeSel && clone.querySelector(scopeSel)) || clone.querySelector("main, article, [role='main']") || clone;
            const rawText = (targetEl.innerText || "")
              .split(/\\r?\\n/)
              .map((line) => line.replace(/[ \\t]{2,}/g, " ").trim())
              .filter((line) => line.length > 0)
              .join("\\n");
            return {
              url: location.href,
              title: document.title || "",
              content: rawText
            };
          })()`,
          { timeoutMs: 8000, signal }
        );
        const stateInfo = detectPageChallengeOrState(page?.title, page?.content);
        return {
          ok: stateInfo.resultState === "success_verified",
          resultState: stateInfo.resultState,
          stateNote: stateInfo.reason || "",
          url: page?.url || session.currentUrl,
          title: page?.title || session.currentTitle,
          rawContent: page?.content || "",
          text: wrapUntrustedWebData(
            {
              url: page?.url,
              title: page?.title,
              content: stateInfo.reason ? `[${stateInfo.resultState}] ${stateInfo.reason}\n${page?.content || ""}` : (page?.content || "")
            },
            args.maxChars || 3200
          )
        };
      }

      case "browser_extract_content": {
        const selector = String(args.selector || "main, article, body");
        const extracted = await this._eval(
          session,
          `(() => {
            const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
            return {
              url: location.href,
              title: document.title || "",
              matches: nodes.slice(0, 12).map((n) => (n.innerText || "").trim()).filter(Boolean)
            };
          })()`,
          { timeoutMs: 8000, signal }
        );
        return {
          ok: true,
          url: extracted?.url || session.currentUrl,
          title: extracted?.title || session.currentTitle,
          text: wrapUntrustedWebData({
            url: extracted?.url,
            title: extracted?.title,
            content: (extracted?.matches || []).join("\n---\n") || "(no matching elements)"
          })
        };
      }

      case "browser_get_links": {
        const links = await this._eval(
          session,
          `(() => {
            const out = [];
            const seen = new Set();
            for (const a of document.querySelectorAll("a[href]")) {
              if (out.length >= 40) break;
              const href = a.href || "";
              if (!/^https?:/i.test(href) || seen.has(href)) continue;
              seen.add(href);
              out.push({ text: (a.innerText || "").trim().slice(0, 100), url: href });
            }
            return out;
          })()`,
          { timeoutMs: 6000, signal }
        );
        const formatted = (links || []).map((l) => `- [${l.text || l.url}](${l.url})`).join("\n");
        return {
          ok: true,
          url: session.currentUrl,
          links: links || [],
          text: wrapUntrustedWebData({ url: session.currentUrl, title: `${session.currentTitle} — Links`, content: formatted || "(no links)" })
        };
      }

      case "browser_get_page_metadata": {
        const meta = await this._eval(
          session,
          `(() => {
            const getMeta = (n) => document.querySelector(\`meta[name="\${n}"], meta[property="\${n}"]\`)?.getAttribute("content") || "";
            return {
              url: location.href,
              title: document.title || "",
              canonical: document.querySelector("link[rel='canonical']")?.getAttribute("href") || "",
              description: getMeta("description") || getMeta("og:description"),
              author: getMeta("author"),
              ogTitle: getMeta("og:title")
            };
          })()`,
          { timeoutMs: 6000, signal }
        );
        return {
          ok: true,
          url: meta?.url || session.currentUrl,
          metadata: meta,
          text: wrapUntrustedWebData({ url: meta?.url, title: meta?.title, content: JSON.stringify(meta, null, 2) })
        };
      }

      case "browser_get_accessibility_tree": {
        const ax = await this._rpc(session, "Accessibility.getFullAXTree", { depth: 4 }, { timeoutMs: 8000, signal });
        const nodes = (ax?.nodes || [])
          .filter((n) => !n.ignored && (n.name?.value || ["button", "link", "textbox", "heading", "main"].includes(n.role?.value)))
          .slice(0, 80)
          .map((n) => `${n.role?.value || "node"}${n.name?.value ? `: "${sanitizeWebText(n.name.value, 80)}"` : ""}`);
        return {
          ok: true,
          url: session.currentUrl,
          text: wrapUntrustedWebData({ url: session.currentUrl, title: "Accessibility Tree", content: nodes.join("\n") || "(empty AXTree)" })
        };
      }

      case "browser_click": {
        const selector = args.selector ? String(args.selector) : "";
        const text = args.text ? String(args.text) : "";
        const res = await this._eval(
          session,
          `(() => {
            let el = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : "null"};
            if (!el && ${JSON.stringify(text)}) {
              const targetLow = ${JSON.stringify(text.toLowerCase())};
              el = Array.from(document.querySelectorAll("a, button, [role='button'], input[type='submit']"))
                .find((n) => (n.innerText || n.value || "").trim().toLowerCase().includes(targetLow));
            }
            if (!el) return { clicked: false, reason: "Element not found" };
            el.scrollIntoView({ block: "center" });
            el.click();
            return { clicked: true, tag: el.tagName, text: (el.innerText || "").trim().slice(0, 80) };
          })()`,
          { timeoutMs: 8000, signal }
        );
        if (!res?.clicked) throw new Error(res?.reason || "Click target not found.");
        await new Promise((r) => setTimeout(r, 250));
        session.currentUrl = await this._eval(session, "location.href", { timeoutMs: 3000 }).catch(() => session.currentUrl);
        return { ok: true, url: session.currentUrl, text: `Clicked <${res.tag}> "${res.text}" -> ${session.currentUrl}` };
      }

      case "browser_type": {
        const selector = String(args.selector || "input, textarea");
        const val = String(args.value ?? args.text ?? "");
        const res = await this._eval(
          session,
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return { ok: false, reason: "Input element not found" };
            el.focus();
            el.value = ${JSON.stringify(val)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true, tag: el.tagName };
          })()`,
          { timeoutMs: 8000, signal }
        );
        if (!res?.ok) throw new Error(res?.reason || "Input target not found.");
        return { ok: true, url: session.currentUrl, text: `Typed ${val.length} chars into ${selector}.` };
      }

      case "browser_scroll": {
        const x = Number(args.x) || 0;
        const y = Number(args.y) || 600;
        const pos = await this._eval(
          session,
          `(() => { window.scrollBy(${x}, ${y}); return { scrollX: window.scrollX, scrollY: window.scrollY }; })()`,
          { timeoutMs: 5000, signal }
        );
        return { ok: true, url: session.currentUrl, text: `Scrolled to (${pos?.scrollX ?? 0}, ${pos?.scrollY ?? 0}).` };
      }

      case "browser_screenshot": {
        const shot = await this._rpc(session, "Page.captureScreenshot", { format: "png" }, { timeoutMs: 10000, signal });
        return {
          ok: true,
          url: session.currentUrl,
          images: [{ mimeType: "image/png", data: shot.data }],
          text: `Captured PNG screenshot (${shot.data?.length || 0} base64 chars) of ${session.currentUrl}.`
        };
      }

      default:
        throw new Error(`Tool "${toolName}" is not supported by Brave CDP backend.`);
    }
  }

  async closeSession(sessionId = null) {
    const sid = sessionId || this.defaultSessionId;
    const session = this.sessions.get(sid);
    if (!session) return;
    this.sessions.delete(sid);

    for (const [, p] of session.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error("Browser session closed."));
    }
    session.pendingRpc.clear();

    try {
      session.ws?.close();
    } catch {}

    if (session.proc && !session.proc.killed) {
      try {
        session.proc.kill("SIGTERM");
        await new Promise((res) => {
          const t = setTimeout(() => {
            try { session.proc.kill("SIGKILL"); } catch {}
            res();
          }, 1200);
          session.proc.once("exit", () => {
            clearTimeout(t);
            res();
          });
        });
      } catch {}
    }

    if (session.profileDir) {
      try {
        fs.rmSync(session.profileDir, { recursive: true, force: true });
      } catch {}
    }
  }

  async closeAll() {
    for (const sid of Array.from(this.sessions.keys())) {
      await this.closeSession(sid);
    }
  }
}

module.exports = {
  BraveCdpBackend,
  DEFAULT_BRAVE_PATH,
  CDP_SUPPORTED_TOOLS,
  detectPageChallengeOrState,
  getCuratedFallbackResults,
  queryOpenDiscoveryApis
};
