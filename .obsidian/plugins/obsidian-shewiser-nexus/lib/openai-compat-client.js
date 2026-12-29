"use strict";

/**
 * OpenAI-Compatible Chat Completions Client for Shewiser Nexus.
 * Supports:
 * - OpenRouter (`https://openrouter.ai/api/v1`)
 * - Local OpenAI-compatible servers (LM Studio `:1234/v1`, llama.cpp `:8080/v1`, vLLM `:8000/v1`, MLX, Ollama `/v1`)
 * - Any custom OpenAI-compatible API (OpenAI, Groq, DeepSeek, Together, Mistral, LiteLLM proxy, etc.)
 *
 * Implements the same interface as OllamaClient & AntigravityClient:
 *   testConnection(), listModels(), inspectModel(), listRunningModels(), unloadModel(), streamChat()
 */

const { redactSecrets } = require("./secret-vault");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const API_PRESETS = {
  openai: {
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    modelPlaceholder: "gpt-4o-mini"
  },
  groq: {
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    modelPlaceholder: "llama-3.3-70b-versatile"
  },
  deepseek: {
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    modelPlaceholder: "deepseek-chat"
  },
  together: {
    name: "Together",
    baseUrl: "https://api.together.xyz/v1",
    modelPlaceholder: "meta-llama/Llama-3.3-70B-Instruct-Turbo"
  },
  mistral: {
    name: "Mistral",
    baseUrl: "https://api.mistral.ai/v1",
    modelPlaceholder: "mistral-small-latest"
  },
  lmstudio: {
    name: "LM Studio",
    baseUrl: "http://localhost:1234/v1",
    modelPlaceholder: "local-model"
  },
  llamacpp: {
    name: "llama.cpp",
    baseUrl: "http://localhost:8080/v1",
    modelPlaceholder: "local-model"
  },
  vllm: {
    name: "vLLM",
    baseUrl: "http://localhost:8000/v1",
    modelPlaceholder: "local-model"
  },
  ollamaV1: {
    name: "Ollama (/v1)",
    baseUrl: "http://localhost:11434/v1",
    modelPlaceholder: "llama3.2"
  }
};

function normalizeBaseUrl(rawUrl, { requireLocal = false, fallback = "" } = {}) {
  const input = String(rawUrl || "").trim() || fallback;
  if (!input) {
    throw new Error("Base URL is required. Set it in Settings → Shewiser Nexus.");
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid API Base URL "${input}". Expected an http(s) URL (e.g. https://openrouter.ai/api/v1).`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}". Use http:// or https://.`);
  }
  if (requireLocal && !LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Blocked non-local host "${parsed.hostname}" for Local OpenAI-Compatible mode. Use localhost, 127.0.0.1, [::1], or switch to Custom API.`
    );
  }
  // Keep path prefix (e.g. /api/v1, /openai/v1, /v1) and strip trailing slashes / chat/completions
  let cleanPath = parsed.pathname.replace(/\/+$/, "");
  cleanPath = cleanPath.replace(/\/chat\/completions$/i, "");
  return `${parsed.origin}${cleanPath}`;
}

function redactSecret(text, apiKey) {
  return redactSecrets(text, apiKey ? [apiKey] : []);
}

function classifyOpenAiError(err, model, providerLabel = "API", apiKey = "") {
  if (!err) return `Unknown ${providerLabel} error.`;
  if (err.name === "AbortError") {
    return err.reason === "timeout"
      ? `${providerLabel} request timed out. Increase timeout in Settings or use a faster model.`
      : "Generation stopped.";
  }
  const msg = redactSecret(err.message || err, apiKey);
  const detailSuffix = msg && !/^HTTP\s+\d+$/i.test(msg.trim()) ? ` (${msg.trim().slice(0, 220)})` : "";
  if (err.status === 401 || /invalid.*api.?key|unauthorized|authentication/i.test(msg)) {
    return `${providerLabel} rejected the API key (401). Check your key in Settings → Shewiser Nexus.${detailSuffix}`;
  }
  if (err.status === 402 || /insufficient.*credit|payment required/i.test(msg)) {
    return `${providerLabel} reports insufficient credits (402). Top up your account or switch to a free model.${detailSuffix}`;
  }
  if (err.status === 403) {
    return `${providerLabel} denied access (403). Verify key permissions, region/endpoint, or model access.${detailSuffix}`;
  }
  if (err.status === 404 || /model .* not found|does not exist/i.test(msg)) {
    return `Model "${model || "selected"}" was not found on ${providerLabel}. Check the exact model ID in Settings.${detailSuffix}`;
  }
  if (err.status === 429 || /rate.?limit/i.test(msg)) {
    return `${providerLabel} rate limit reached (429). Wait briefly or switch models.${detailSuffix}`;
  }
  if (/ECONNREFUSED|Failed to fetch|NetworkError|fetch failed/i.test(msg)) {
    return `Could not reach ${providerLabel}. Check the Base URL and verify the server/internet is available.`;
  }
  return msg;
}

function parseModelList(payload) {
  const raw = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
    ? payload.models
    : Array.isArray(payload)
    ? payload
    : [];

  return raw
    .map((m) => {
      if (typeof m === "string") {
        return { name: m, displayName: m, contextLength: null, details: {} };
      }
      const id = m?.id || m?.name;
      if (!id || typeof id !== "string") return null;
      const ctx =
        typeof m.context_length === "number"
          ? m.context_length
          : typeof m.top_provider?.context_length === "number"
          ? m.top_provider.context_length
          : null;
      return {
        name: id,
        displayName: m.name && m.name !== id ? `${m.name}` : id,
        contextLength: ctx,
        details: {
          parameter_size: ctx ? `${Math.round(ctx / 1000)}k ctx` : ""
        }
      };
    })
    .filter(Boolean);
}

class OpenAiCompatClient {
  constructor(getConfig, fetchImpl) {
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl || globalThis.fetch.bind(globalThis);
    this._modelMetaCache = new Map();
  }

  _cfg() {
    const c = (typeof this.getConfig === "function" ? this.getConfig() : {}) || {};
    return {
      label: c.label || "Custom API",
      baseUrl: c.baseUrl || "",
      apiKey: String(c.apiKey || "").trim(),
      model: String(c.model || "").trim(),
      requireLocal: Boolean(c.requireLocal),
      defaultBaseUrl: c.defaultBaseUrl || "",
      extraHeaders: c.extraHeaders || {},
      timeoutMs: Math.max(5000, Number(c.timeoutMs) || 90000),
      temperature: c.temperature ?? 0.3,
      maxTokens: c.maxTokens ?? 1024,
      stream: c.stream !== false
    };
  }

  getBaseUrl() {
    const c = this._cfg();
    const base = normalizeBaseUrl(c.baseUrl, {
      requireLocal: c.requireLocal,
      fallback: c.defaultBaseUrl
    });
    if (c.apiKey) {
      const parsed = new URL(base);
      if (parsed.protocol === "http:" && !LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
        throw new Error(
          `Blocked sending API key over unencrypted http:// to "${parsed.hostname}". Use https:// instead.`
        );
      }
    }
    return base;
  }

  _buildHeaders({ json = false } = {}) {
    const c = this._cfg();
    const headers = { ...c.extraHeaders };
    if (json) headers["Content-Type"] = "application/json";
    if (c.apiKey) headers["Authorization"] = `Bearer ${c.apiKey}`;
    return headers;
  }

  async _fetchWithTimeout(url, init = {}, timeoutMs = 10000, externalSignal = null) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort("timeout");
        }, timeoutMs)
      : null;

    const onExternalAbort = () => controller.abort(externalSignal?.reason || "user");
    if (externalSignal) {
      if (externalSignal.aborted) {
        if (timer) clearTimeout(timer);
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        abortErr.reason = externalSignal.reason || "user";
        throw abortErr;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const hasAuth = Boolean(init?.headers?.Authorization || init?.headers?.authorization);
    const fetchInit = hasAuth ? { ...init, redirect: "error", signal: controller.signal } : { ...init, signal: controller.signal };
    try {
      return await this.fetchImpl(url, fetchInit);
    } catch (err) {
      if (timedOut) {
        const tErr = new Error("Request timed out");
        tErr.name = "AbortError";
        tErr.reason = "timeout";
        throw tErr;
      }
      // Match macOS Electron IPv4 localhost retry for local servers (LM Studio / llama.cpp / vLLM)
      const fallbackUrl = typeof url === "string"
        ? url.replace(/^(https?:\/\/)localhost(?=(?::\d+)?(?:\/|$))/i, "$1127.0.0.1")
        : url;
      if (
        fallbackUrl !== url &&
        err?.name !== "AbortError" &&
        /ECONNREFUSED|Failed to fetch|NetworkError|fetch failed/i.test(String(err?.message || err))
      ) {
        return await this.fetchImpl(fallbackUrl, fetchInit);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  async testConnection() {
    const start = Date.now();
    const cfg = this._cfg();
    try {
      const base = this.getBaseUrl();
      const res = await this._fetchWithTimeout(
        `${base}/models`,
        { method: "GET", headers: this._buildHeaders() },
        8000
      );
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const body = await res.json();
          if (body?.error?.message) detail = body.error.message;
          else if (typeof body?.error === "string") detail = body.error;
        } catch {
          // ignore
        }
        const err = new Error(detail);
        err.status = res.status;
        return {
          ok: false,
          models: [],
          latencyMs: Date.now() - start,
          error: classifyOpenAiError(err, cfg.model, cfg.label, cfg.apiKey)
        };
      }
      const data = await res.json();
      const models = parseModelList(data);
      this._modelMetaCache.clear();
      for (const m of models) {
        this._modelMetaCache.set(m.name, m);
      }
      return { ok: true, models, latencyMs: Date.now() - start, error: null };
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - start,
        error: classifyOpenAiError(err, cfg.model, cfg.label, cfg.apiKey)
      };
    }
  }

  async listModels() {
    const res = await this.testConnection();
    if (!res.ok) {
      throw new Error(res.error || "Failed to fetch models.");
    }
    return res.models;
  }

  async inspectModel(modelName) {
    if (!modelName) return null;
    const cached = this._modelMetaCache.get(modelName);
    if (!cached) return null;
    return {
      name: cached.name,
      family: this._cfg().label,
      parameterSize: "",
      quantization: "",
      capabilities: ["completion", "tools"],
      contextLength: cached.contextLength || null
    };
  }

  async listRunningModels() {
    return [];
  }

  async unloadModel() {
    return { ok: false, model: null };
  }

  async streamChat({ model, messages, options = {}, tools = null, signal = null, stream = true, onToken, onDone }) {
    const cfg = this._cfg();
    const targetModel = model || cfg.model;
    if (!targetModel) {
      throw new Error(`No ${cfg.label} model selected. Configure a model in Settings → Shewiser Nexus.`);
    }
    const base = this.getBaseUrl();
    const useStream = Boolean(stream);

    const payload = {
      model: targetModel,
      messages,
      stream: useStream,
      temperature: options.temperature ?? cfg.temperature ?? 0.3,
      max_tokens: options.num_predict ?? options.max_tokens ?? cfg.maxTokens ?? 1024
    };
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
    }

    const res = await this._fetchWithTimeout(
      `${base}/chat/completions`,
      {
        method: "POST",
        headers: this._buildHeaders({ json: true }),
        body: JSON.stringify(payload)
      },
      cfg.timeoutMs,
      signal
    );

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error?.message) detail = body.error.message;
        else if (typeof body?.error === "string") detail = body.error;
        else if (body?.message) detail = body.message;
      } catch {
        // ignore non-json error body
      }
      const err = new Error(redactSecret(detail, cfg.apiKey));
      err.status = res.status;
      throw err;
    }

    if (!useStream || !res.body || typeof res.body.getReader !== "function") {
      const data = await res.json();
      if (data?.error) {
        throw new Error(redactSecret(data.error.message || data.error, cfg.apiKey));
      }
      const msg = data?.choices?.[0]?.message || {};
      const thinking = msg.reasoning_content || msg.reasoning || "";
      const content = typeof msg.content === "string" ? msg.content : "";
      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const combined = thinking ? `<think>\n${thinking}\n</think>\n\n${content}` : content;
      if (combined && onToken) onToken(combined, combined, { content, thinking });
      if (onDone) onDone({ content, thinking, combined, toolCalls, stats: data });
      return { content, thinking, combined, toolCalls, stats: data };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullContent = "";
    let fullThinking = "";
    const toolCallMap = new Map();
    let finalFrame = null;

    const formatCombined = () => {
      if (!fullThinking) return fullContent;
      if (!fullContent) return `<think>\n${fullThinking}`;
      return `<think>\n${fullThinking}\n</think>\n\n${fullContent}`;
    };

    const finalizeToolCalls = () => {
      return Array.from(toolCallMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, tc]) => {
          let args = tc.function.arguments;
          if (typeof args === "string") {
            try { args = JSON.parse(args || "{}"); } catch { args = {}; }
          }
          return {
            id: tc.id,
            type: tc.type || "function",
            function: { name: tc.function.name, arguments: args }
          };
        });
    };

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(":")) return;
      const dataStr = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
      if (!dataStr || dataStr === "[DONE]") return;

      let frame;
      try {
        frame = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (frame.error) {
        throw new Error(redactSecret(frame.error.message || frame.error, cfg.apiKey));
      }

      finalFrame = frame;
      const delta = frame?.choices?.[0]?.delta || frame?.choices?.[0]?.message || {};
      const thinkChunk = delta.reasoning_content || delta.reasoning || "";
      const contentChunk = typeof delta.content === "string" ? delta.content : "";

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === "number" ? tc.index : 0;
          if (!toolCallMap.has(idx)) {
            toolCallMap.set(idx, {
              id: tc.id || `call_${idx}`,
              type: tc.type || "function",
              function: { name: "", arguments: "" }
            });
          }
          const entry = toolCallMap.get(idx);
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.function.name += tc.function.name;
          if (typeof tc.function?.arguments === "string") {
            entry.function.arguments += tc.function.arguments;
          }
        }
      }

      if (thinkChunk) fullThinking += thinkChunk;
      if (contentChunk) fullContent += contentChunk;
      if ((thinkChunk || contentChunk) && onToken) {
        onToken(contentChunk || thinkChunk, formatCombined(), {
          content: fullContent,
          thinking: fullThinking
        });
      }
    };

    try {
      while (true) {
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          abortErr.reason = signal.reason || "user";
          abortErr.partialContent = formatCombined();
          throw abortErr;
        }
        const { value, done } = await reader.read();
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          abortErr.reason = signal.reason || "user";
          abortErr.partialContent = formatCombined();
          throw abortErr;
        }
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          processLine(line);
        }
      }
    } catch (err) {
      if (err && (err.name === "AbortError" || signal?.aborted)) {
        const abortErr = err.name === "AbortError" ? err : new Error("Aborted");
        abortErr.name = "AbortError";
        abortErr.reason = abortErr.reason || signal?.reason || "user";
        abortErr.partialContent = abortErr.partialContent ?? formatCombined();
        throw abortErr;
      }
      throw err;
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      processLine(buffer);
    }

    const combined = formatCombined();
    const toolCalls = finalizeToolCalls();
    if (onDone) onDone({ content: fullContent, thinking: fullThinking, combined, toolCalls, stats: finalFrame });
    return { content: fullContent, thinking: fullThinking, combined, toolCalls, stats: finalFrame };
  }
}

module.exports = {
  API_PRESETS,
  OpenAiCompatClient,
  normalizeBaseUrl,
  parseModelList,
  classifyOpenAiError
};
