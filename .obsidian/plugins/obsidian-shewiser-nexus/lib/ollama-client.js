"use strict";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Validates that an Ollama endpoint is strictly local-only so vault notes
 * are never transmitted to remote servers.
 */
function validateLocalOllamaUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL((rawUrl || "").trim() || "http://localhost:11434");
  } catch {
    throw new Error("Invalid Ollama URL. Expected http://localhost:11434");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}". Use http://localhost:11434`);
  }
  if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Blocked non-local Ollama host "${parsed.hostname}". Local-only policy permits localhost, 127.0.0.1, or [::1].`
    );
  }
  return parsed.origin;
}

/**
 * Maps network/HTTP failures into actionable user-facing messages without
 * leaking sensitive payloads.
 */
function classifyOllamaError(err, model) {
  if (!err) return "Unknown Ollama error.";
  if (err.name === "AbortError") {
    return err.reason === "timeout"
      ? "Ollama request timed out. Increase timeout or use a smaller context window."
      : "Generation stopped.";
  }
  const msg = String(err.message || err);
  if (/ECONNREFUSED|Failed to fetch|NetworkError|fetch failed/i.test(msg)) {
    return "Ollama is unreachable at the configured local endpoint. Start Ollama (e.g. `ollama serve`) and retry.";
  }
  if (err.status === 404 || /model .* not found/i.test(msg)) {
    return `Model "${model || "selected"}" is not installed locally. Run \`ollama pull ${model || "<model>"}\` or pick an installed model.`;
  }
  return msg;
}

class OllamaClient {
  constructor(getSettings, fetchImpl) {
    this.getSettings = getSettings;
    this.fetchImpl = fetchImpl || globalThis.fetch.bind(globalThis);
  }

  getBaseUrl() {
    const s = this.getSettings();
    return validateLocalOllamaUrl(s.ollamaUrl || "http://localhost:11434");
  }

  async _fetchWithTimeout(url, init = {}, timeoutMs = 8000, externalSignal = null) {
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

    try {
      return await this.fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    } catch (err) {
      if (timedOut) {
        const tErr = new Error("Request timed out");
        tErr.name = "AbortError";
        tErr.reason = "timeout";
        throw tErr;
      }
      // macOS Ollama listens on IPv4 127.0.0.1:11434 only, whereas Chromium/Electron may resolve
      // `localhost` to IPv6 `::1` and throw Failed to fetch / ECONNREFUSED; retry cleanly via 127.0.0.1.
      const fallbackUrl = typeof url === "string" ? url.replace(/^(https?:\/\/)localhost(?=(?::\d+)?(?:\/|$))/i, "$1127.0.0.1") : url;
      if (
        fallbackUrl !== url &&
        err?.name !== "AbortError" &&
        /ECONNREFUSED|Failed to fetch|NetworkError|fetch failed/i.test(String(err?.message || err))
      ) {
        return await this.fetchImpl(fallbackUrl, { ...init, redirect: "error", signal: controller.signal });
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  async testConnection() {
    const start = Date.now();
    try {
      const base = this.getBaseUrl();
      const res = await this._fetchWithTimeout(`${base}/api/tags`, { method: "GET" }, 5000);
      if (!res.ok) {
        return { ok: false, models: [], latencyMs: Date.now() - start, error: `HTTP ${res.status}` };
      }
      const data = await res.json();
      const models = Array.isArray(data?.models) ? data.models : [];
      return { ok: true, models, latencyMs: Date.now() - start, error: null };
    } catch (err) {
      return { ok: false, models: [], latencyMs: Date.now() - start, error: classifyOllamaError(err) };
    }
  }

  async listModels() {
    const base = this.getBaseUrl();
    const res = await this._fetchWithTimeout(`${base}/api/tags`, { method: "GET" }, 6000);
    if (!res.ok) {
      const err = new Error(`Failed to list models (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    return Array.isArray(data?.models) ? data.models : [];
  }

  async inspectModel(modelName) {
    if (!modelName) return null;
    const base = this.getBaseUrl();
    const res = await this._fetchWithTimeout(
      `${base}/api/show`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: modelName })
      },
      6000
    );
    if (!res.ok) {
      const err = new Error(`Model "${modelName}" not found`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const modelInfo = data?.model_info || {};
    let contextLength = null;
    for (const [k, v] of Object.entries(modelInfo)) {
      if (k.endsWith(".context_length") && typeof v === "number") {
        contextLength = v;
        break;
      }
    }
    return {
      name: modelName,
      family: data?.details?.family || "unknown",
      parameterSize: data?.details?.parameter_size || "",
      quantization: data?.details?.quantization_level || "",
      capabilities: Array.isArray(data?.capabilities) ? data.capabilities : [],
      contextLength
    };
  }

  /**
   * Streams NDJSON chat completions from Ollama `/api/chat`.
   * Preserves UTF-8 boundaries across arbitrary chunks and cleans up timers/abort listeners.
   */
  async streamChat({ model, messages, options = {}, tools = null, signal = null, stream = true, think = null, onToken, onDone }) {
    if (!model) {
      throw new Error("No Ollama model selected. Open settings or run Switch Ollama Model.");
    }
    const settings = this.getSettings();
    const base = this.getBaseUrl();
    const timeoutMs = Math.max(5000, Number(settings.timeoutMs) || 60000);
    const useThinking = typeof think === "boolean" ? think : Boolean(settings.enableThinking);

    const payload = {
      model,
      messages,
      stream: Boolean(stream),
      think: useThinking,
      keep_alive: options.keep_alive ?? settings.keepAlive ?? "2m",
      ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
      options: {
        temperature: options.temperature ?? settings.temperature ?? 0.3,
        num_ctx: options.num_ctx ?? settings.numCtx ?? 4096,
        num_predict: options.num_predict ?? settings.maxTokens ?? 1024
      }
    };

    const res = await this._fetchWithTimeout(
      `${base}/api/chat`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      },
      timeoutMs,
      signal
    );

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body?.error) detail = body.error;
      } catch {
        // ignore non-json body
      }
      const err = new Error(detail);
      err.status = res.status;
      throw err;
    }

    if (!stream || !res.body || typeof res.body.getReader !== "function") {
      const data = await res.json();
      if (data?.error) throw new Error(data.error);
      const thinking = data?.message?.thinking || "";
      const content = data?.message?.content || "";
      const toolCalls = Array.isArray(data?.message?.tool_calls) ? data.message.tool_calls : [];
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
    let toolCalls = [];
    let finalFrame = null;

    const formatCombined = () => {
      if (!fullThinking) return fullContent;
      if (!fullContent) return `<think>\n${fullThinking}`;
      return `<think>\n${fullThinking}\n</think>\n\n${fullContent}`;
    };

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let frame;
      try {
        frame = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (frame.error) {
        throw new Error(frame.error);
      }
      const thinkChunk = frame?.message?.thinking || "";
      const contentChunk = frame?.message?.content || frame?.response || "";
      if (Array.isArray(frame?.message?.tool_calls) && frame.message.tool_calls.length > 0) {
        toolCalls = toolCalls.concat(frame.message.tool_calls);
      }
      if (thinkChunk) fullThinking += thinkChunk;
      if (contentChunk) fullContent += contentChunk;
      if ((thinkChunk || contentChunk) && onToken) {
        onToken(contentChunk || thinkChunk, formatCombined(), {
          content: fullContent,
          thinking: fullThinking
        });
      }
      if (frame.done) {
        finalFrame = frame;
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
    if (onDone) onDone({ content: fullContent, thinking: fullThinking, combined, toolCalls, stats: finalFrame });
    return { content: fullContent, thinking: fullThinking, combined, toolCalls, stats: finalFrame };
  }

  /**
   * Lists models currently loaded in Ollama RAM/CPU (`/api/ps`).
   */
  async listRunningModels() {
    const base = this.getBaseUrl();
    const res = await this._fetchWithTimeout(`${base}/api/ps`, { method: "GET" }, 3000);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.models) ? data.models : [];
  }

  /**
   * Tells local Ollama to immediately unload model weights from RAM/CPU (`keep_alive: 0`).
   */
  async unloadModel(modelName = null) {
    const settings = this.getSettings();
    const target = modelName || settings.model;
    if (!target) return { ok: false, model: null };
    const base = this.getBaseUrl();
    const res = await this._fetchWithTimeout(
      `${base}/api/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: target, prompt: "", keep_alive: 0, stream: false })
      },
      5000
    );
    return { ok: res.ok, model: target };
  }
}

module.exports = {
  OllamaClient,
  validateLocalOllamaUrl,
  classifyOllamaError
};
