"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const FALLBACK_AGY_MODELS = [
  { name: "gemini-helium-high", displayName: "Gemini Helium (High)", details: { family: "gemini", parameter_size: "High" } },
  { name: "gemini-helium-xhigh", displayName: "Gemini Helium (XHigh)", details: { family: "gemini", parameter_size: "XHigh" } },
  { name: "gemini-helium-medium", displayName: "Gemini Helium (Medium)", details: { family: "gemini", parameter_size: "Medium" } },
  { name: "gemini-helium-low", displayName: "Gemini Helium (Low)", details: { family: "gemini", parameter_size: "Low" } },
  { name: "gemini-4-hydrogen-high", displayName: "Gemini Hydrogen (High)", details: { family: "gemini", parameter_size: "High" } },
  { name: "gemini-4-hydrogen-xhigh", displayName: "Gemini Hydrogen (XHigh)", details: { family: "gemini", parameter_size: "XHigh" } },
  { name: "gemini-4-hydrogen-medium", displayName: "Gemini Hydrogen (Medium)", details: { family: "gemini", parameter_size: "Medium" } },
  { name: "gemini-4-hydrogen-low", displayName: "Gemini Hydrogen (Low)", details: { family: "gemini", parameter_size: "Low" } }
];

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

function buildChildEnv() {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin"
  ];
  const existing = (process.env.PATH || "").split(":").filter(Boolean);
  const merged = Array.from(new Set([...extraDirs, ...existing]));
  return {
    ...process.env,
    PATH: merged.join(":"),
    NO_COLOR: "1",
    TERM: "dumb"
  };
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves the `agy` CLI executable even inside macOS GUI apps (Obsidian/Electron),
 * where `process.env.PATH` typically omits `~/.local/bin` and Homebrew paths.
 */
function resolveAgyBinary(configuredPath = "") {
  const trimmed = String(configuredPath || "").trim();
  if (trimmed) {
    const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
    if (isExecutableFile(expanded)) return expanded;
  }

  const candidates = [
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/usr/bin/agy"
  ];
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }

  const pathDirs = (process.env.PATH || "").split(":").filter(Boolean);
  for (const d of pathDirs) {
    const candidate = path.join(d, "agy");
    if (isExecutableFile(candidate)) return candidate;
  }

  return trimmed || "agy";
}

/**
 * Parses `agy models` stdout into Nexus/Ollama-compatible model descriptors.
 */
function parseAgyModelsOutput(raw) {
  const clean = String(raw || "").replace(ANSI_RE, "");
  const lines = clean.split(/\r?\n/);
  const models = [];
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /Fetching available models/i.test(line)) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._-]*)(?:\t+|\s{2,})(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (seen.has(id)) continue;
    seen.add(id);

    const effortMatch = label.match(/\(([^)]+)\)\s*$/);
    models.push({
      name: id,
      displayName: label,
      details: {
        family: id.includes("claude") ? "claude" : "gemini",
        parameter_size: effortMatch ? effortMatch[1] : ""
      }
    });
  }
  return models;
}

function summarizeToolStep(step) {
  const name = step?.tool_name || step?.tool_info?.name || "tool";
  const params = step?.tool_info?.parameters || {};
  const argRaw =
    params.Path ||
    params.path ||
    params.TargetFile ||
    params.query ||
    params.Query ||
    params.CommandLine ||
    params.url ||
    params.Url ||
    params.DirectoryPath ||
    params.SearchPath ||
    "";
  let argLabel = "";
  if (argRaw) {
    const str = String(argRaw).replace(/\s+/g, " ").trim();
    argLabel = str.length > 68 ? `${str.slice(0, 65)}…` : str;
  }
  const hasErr = Boolean(step?.tool_info?.error);
  const dur =
    typeof step?.duration_seconds === "number" && step.duration_seconds > 0
      ? ` ${step.duration_seconds.toFixed(1)}s`
      : "";
  const status = step?.state === "ACTIVE" ? "running" : hasErr ? "error" : "done";
  const suffix =
    status === "running"
      ? " …"
      : status === "error"
      ? ` [error: ${String(step.tool_info.error.message || step.tool_info.error.type || "failed").slice(0, 60)}]`
      : dur
      ? ` [${dur.trim()}]`
      : "";
  return `- \`${name}\`${argLabel ? ` (${argLabel})` : ""}${suffix}`;
}

function formatAgyCombinedOutput({ toolTrace = [], content = "", activeToolLine = "" } = {}) {
  const parts = [];
  const allTrace = [...toolTrace];
  if (activeToolLine) allTrace.push(activeToolLine);
  if (allTrace.length > 0) {
    const open = activeToolLine ? " open" : "";
    parts.push(
      `<details class="nexus-thinking"${open}><summary>Antigravity actions (${allTrace.length})</summary>\n\n${allTrace.join("\n")}\n\n</details>`
    );
  }
  if (content) {
    parts.push(content);
  }
  return parts.join("\n\n");
}

/**
 * Formats chat messages into a single prompt string for `agy` stream-json stdin.
 * When `resuming` is true (warm session or `--conversation`), only sends system override
 * (if explicitly changed) and the latest user turn so history is never duplicated.
 */
function buildAgyPromptFromMessages(messages = [], { resuming = false } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return "";

  const systemParts = [];
  const turns = [];
  for (const m of list) {
    if (!m || !m.role) continue;
    const text = String(m.content || "").trim();
    if (!text) continue;
    if (m.role === "system") {
      systemParts.push(text);
    } else {
      turns.push({ role: m.role, content: text });
    }
  }

  if (resuming) {
    const lastUser = [...turns].reverse().find((t) => t.role === "user");
    return lastUser ? lastUser.content : (turns[turns.length - 1]?.content || "");
  }

  const sections = [];
  if (systemParts.length) {
    sections.push(`<nexus_instructions>\n${systemParts.join("\n\n")}\n</nexus_instructions>`);
  }

  if (turns.length === 1) {
    sections.push(turns[0].content);
  } else if (turns.length > 1) {
    const prior = turns.slice(0, -1);
    const latest = turns[turns.length - 1];
    const transcript = prior
      .map((t) => `${t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User"}: ${t.content}`)
      .join("\n\n");
    sections.push(`<prior_conversation>\n${transcript}\n</prior_conversation>`);
    sections.push(latest.content);
  }

  return sections.join("\n\n").trim();
}

function classifyAgyError(err, model) {
  if (!err) return "Unknown Antigravity error.";
  if (err.name === "AbortError") {
    return err.reason === "timeout"
      ? "Antigravity request timed out. Increase the Antigravity timeout in Settings or use a lighter model (e.g. gemini-helium-low)."
      : "Generation stopped.";
  }
  const msg = String(err.message || err);
  if (err.code === "ENOENT" || /ENOENT|not found|spawn .*agy/i.test(msg)) {
    return "Antigravity CLI (`agy`) was not found. Check the `agy` binary path in Nexus Settings or install `agy`.";
  }
  if (/authentication required|not signed in|login|oauth|unauthenticated/i.test(msg)) {
    return "Antigravity CLI is not authenticated. Run `agy login` in a terminal and retry.";
  }
  if (/quota|rate.?limit|429|resource.?exhausted/i.test(msg)) {
    return `Antigravity quota/rate limit reached for "${model || "selected model"}". Try another model or wait for quota reset.`;
  }
  return msg;
}

function runSubprocessOnce(cmd, args, { cwd, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let proc;
    try {
      proc = spawn(cmd, args, {
        cwd: cwd || undefined,
        env: buildChildEnv(),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (err) {
      reject(err);
      return;
    }

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { proc.kill("SIGTERM"); } catch {}
          setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 800);
          resolve({ code: -1, stdout, stderr: stderr || "Timed out", timedOut: true });
        }, timeoutMs)
      : null;

    proc.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    proc.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    proc.once("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

class AntigravityClient {
  constructor(getSettings, getVaultPath = () => process.cwd()) {
    this.getSettings = getSettings;
    this.getVaultPath = getVaultPath;
    this._cachedModels = null;
    this._modelsFetchedAt = 0;
    this._warm = null; // { sessionKey, configKey, proc, stdoutBuffer, conversationId, busy, pendingTurn, turnCount }
    this._activeOneShots = new Set();
  }

  getBinaryPath() {
    const s = this.getSettings() || {};
    return resolveAgyBinary(s.agyPath || "");
  }

  getCwd() {
    const p = typeof this.getVaultPath === "function" ? this.getVaultPath() : "";
    if (p && fs.existsSync(p)) return p;
    return os.homedir();
  }

  _buildAgyArgs({ model, conversationId = null, ephemeral = false } = {}) {
    const s = this.getSettings() || {};
    const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
    const cwd = this.getCwd();
    if (cwd) {
      args.push("--add-dir", cwd);
    }
    if (model) {
      args.push("--model", model);
    }
    const effort = String(s.agyEffort || "low").toLowerCase();
    if (["none", "low", "medium", "high", "xhigh", "max"].includes(effort)) {
      args.push("--effort", effort);
    }
    const mode = s.agyMode || "auto";
    if (["auto", "accept-edits", "plan"].includes(mode)) {
      args.push("--mode", mode);
    }
    if (s.agySandbox) {
      args.push("--sandbox");
    }
    if (s.agySkipPermissions && !ephemeral) {
      args.push("--dangerously-skip-permissions");
    }
    if (conversationId && !ephemeral) {
      args.push("--conversation", conversationId);
    }
    return args;
  }

  _configFingerprint({ model, sessionKey, conversationId }) {
    const s = this.getSettings() || {};
    return JSON.stringify({
      bin: this.getBinaryPath(),
      cwd: this.getCwd(),
      model: model || "",
      effort: s.agyEffort || "low",
      mode: s.agyMode || "auto",
      sandbox: Boolean(s.agySandbox),
      skipPerms: Boolean(s.agySkipPermissions),
      sessionKey: sessionKey || "",
      conversationId: conversationId || ""
    });
  }

  async testConnection({ forceRefresh = false } = {}) {
    const start = Date.now();
    const bin = this.getBinaryPath();
    try {
      const loginRes = await runSubprocessOnce(bin, ["login", "--status"], {
        cwd: this.getCwd(),
        timeoutMs: 8000
      });
      if (loginRes.code !== 0) {
        const errMsg = (loginRes.stderr || loginRes.stdout || "").trim() || "Not signed in. Run `agy login` in a terminal.";
        return {
          ok: false,
          models: [],
          latencyMs: Date.now() - start,
          error: errMsg,
          account: null,
          binaryPath: bin
        };
      }
      const accountLine = (loginRes.stdout || "").trim().split(/\r?\n/)[0] || "Signed in";
      const models = await this.listModels({ forceRefresh }).catch(() => this._cachedModels || FALLBACK_AGY_MODELS);
      return {
        ok: true,
        models,
        latencyMs: Date.now() - start,
        error: null,
        account: accountLine,
        binaryPath: bin
      };
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - start,
        error: classifyAgyError(err),
        account: null,
        binaryPath: bin
      };
    }
  }

  async listModels({ forceRefresh = false } = {}) {
    if (!forceRefresh && this._cachedModels && Date.now() - this._modelsFetchedAt < 5 * 60 * 1000) {
      return this._cachedModels;
    }
    const bin = this.getBinaryPath();
    const res = await runSubprocessOnce(bin, ["models"], {
      cwd: this.getCwd(),
      timeoutMs: 25000
    });
    const parsed = parseAgyModelsOutput(res.stdout);
    if (parsed.length > 0) {
      this._cachedModels = parsed;
      this._modelsFetchedAt = Date.now();
      return parsed;
    }
    if (this._cachedModels?.length) return this._cachedModels;
    return FALLBACK_AGY_MODELS;
  }

  async inspectModel(modelName) {
    if (!modelName) return null;
    const models = this._cachedModels || FALLBACK_AGY_MODELS;
    const match = models.find((m) => m.name === modelName);
    return {
      name: modelName,
      family: match?.details?.family || "gemini",
      parameterSize: match?.details?.parameter_size || "",
      quantization: "cloud",
      capabilities: ["completion", "tools", "web", "files", "thinking"],
      contextLength: 200000
    };
  }

  async listRunningModels() {
    if (this._warm?.proc && this._warm.proc.exitCode === null) {
      return [{ name: this._warm.model }];
    }
    return [];
  }

  hasWarmSession() {
    return Boolean(this._warm?.proc && this._warm.proc.exitCode === null);
  }

  async unloadModel() {
    const hadWarm = this.hasWarmSession();
    const model = this._warm?.model || this.getSettings()?.model || null;
    this.shutdownWarmSession();
    for (const proc of Array.from(this._activeOneShots)) {
      this._killProcess(proc);
    }
    this._activeOneShots.clear();
    return { ok: hadWarm, model };
  }

  shutdownWarmSession() {
    const w = this._warm;
    this._warm = null;
    if (!w) return;
    if (w.pendingTurn) {
      w.pendingTurn.abort("user");
      w.pendingTurn = null;
    }
    this._killProcess(w.proc);
  }

  _killProcess(proc) {
    if (!proc || proc.exitCode !== null) return;
    try { proc.stdin?.end(); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
    const killTimer = setTimeout(() => {
      if (proc.exitCode === null) {
        try { proc.kill("SIGKILL"); } catch {}
      }
    }, 1200);
    if (typeof killTimer.unref === "function") killTimer.unref();
  }

  _spawnStreamProcess({ model, conversationId = null, ephemeral = false }) {
    const bin = this.getBinaryPath();
    const args = this._buildAgyArgs({ model, conversationId, ephemeral });
    const proc = spawn(bin, args, {
      cwd: this.getCwd(),
      env: buildChildEnv(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"]
    });
    return proc;
  }

  _ensureWarmSession({ sessionKey, model, conversationId }) {
    const wantedKey = this._configFingerprint({ model, sessionKey, conversationId: "" });
    const existing = this._warm;
    if (
      existing &&
      existing.proc &&
      existing.proc.exitCode === null &&
      existing.configKey === wantedKey &&
      !existing.busy &&
      (!conversationId || existing.conversationId === conversationId)
    ) {
      return { session: existing, reused: true };
    }

    this.shutdownWarmSession();

    const proc = this._spawnStreamProcess({ model, conversationId, ephemeral: false });
    const session = {
      sessionKey,
      configKey: wantedKey,
      model,
      proc,
      stdoutBuffer: "",
      stderrTail: "",
      conversationId: conversationId || null,
      busy: false,
      pendingTurn: null,
      turnCount: conversationId ? 1 : 0
    };
    this._warm = session;

    proc.stderr.on("data", (chunk) => {
      session.stderrTail = (session.stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    proc.stdout.on("data", (chunk) => {
      session.stdoutBuffer += chunk.toString("utf8");
      const lines = session.stdoutBuffer.split(/\r?\n/);
      session.stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (ev.event === "init" && ev.conversation_id) {
          session.conversationId = ev.conversation_id;
        }
        if (session.pendingTurn) {
          session.pendingTurn.onEvent(ev);
        }
      }
    });

    proc.once("error", (err) => {
      if (this._warm === session) this._warm = null;
      if (session.pendingTurn) {
        const pt = session.pendingTurn;
        session.pendingTurn = null;
        pt.onExit(err);
      }
    });

    proc.once("close", (code) => {
      if (this._warm === session) this._warm = null;
      if (session.pendingTurn) {
        const pt = session.pendingTurn;
        session.pendingTurn = null;
        const msg = session.stderrTail.trim() || `Antigravity process exited (code ${code ?? "null"})`;
        pt.onExit(new Error(msg));
      }
    });

    return { session, reused: false };
  }

  /**
   * Streams a turn through `agy --input-format stream-json --output-format stream-json`.
   * Matches Nexus's OllamaClient.streamChat return contract cleanly.
   */
  async streamChat({
    model,
    messages,
    signal = null,
    onToken,
    onDone,
    sessionKey = null,
    conversationId = null,
    ephemeral = false,
    onConversationId = null
  }) {
    const s = this.getSettings() || {};
    const targetModel = model || s.agyModel || s.model || "gemini-helium-low";
    const timeoutMs = Math.max(15000, Number(s.agyTimeoutMs) || 180000);

    if (ephemeral || !sessionKey) {
      return await this._runEphemeralTurn({
        model: targetModel,
        messages,
        signal,
        timeoutMs,
        onToken,
        onDone
      });
    }

    const { session, reused } = this._ensureWarmSession({
      sessionKey,
      model: targetModel,
      conversationId
    });
    const resuming = reused || Boolean(conversationId);
    const promptText = buildAgyPromptFromMessages(messages, { resuming });
    if (!promptText) {
      throw new Error("Empty prompt.");
    }

    session.busy = true;
    try {
      const result = await this._runTurnOnSession({
        session,
        promptText,
        signal,
        timeoutMs,
        onToken,
        onConversationId
      });
      session.turnCount += 1;
      if (onDone) onDone(result);
      return result;
    } catch (err) {
      if (err?.name === "AbortError") {
        // Kill warm process on abort so no stale output leaks into the next turn
        this.shutdownWarmSession();
      }
      throw err;
    } finally {
      if (this._warm === session) session.busy = false;
    }
  }

  _runTurnOnSession({ session, promptText, signal, timeoutMs, onToken, onConversationId }) {
    return new Promise((resolve, reject) => {
      let fullContent = "";
      const toolTrace = [];
      const activeToolIndex = new Map();
      let settled = false;
      let timer = null;

      const formatCombined = (activeLine = "") =>
        formatAgyCombinedOutput({ toolTrace, content: fullContent, activeToolLine: activeLine });

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) signal.removeEventListener("abort", onAbort);
        if (session.pendingTurn) session.pendingTurn = null;
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const abort = (reason = "user") => {
        const abortErr = new Error(reason === "timeout" ? "Timed out" : "Aborted");
        abortErr.name = "AbortError";
        abortErr.reason = reason;
        abortErr.partialContent = formatCombined();
        fail(abortErr);
      };

      const onAbort = () => abort(signal?.reason || "user");
      if (signal) {
        if (signal.aborted) {
          abort(signal.reason || "user");
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => abort("timeout"), timeoutMs);
      }

      session.pendingTurn = {
        abort,
        onExit: (err) => {
          if (settled) return;
          fail(err);
        },
        onEvent: (ev) => {
          if (settled) return;
          if (ev.event === "init") {
            const cid = ev.conversation_id || ev.init?.conversation_id;
            if (cid) {
              session.conversationId = cid;
              if (typeof onConversationId === "function") onConversationId(cid);
            }
            return;
          }

          if (ev.event === "step_update" && ev.step_update) {
            const step = ev.step_update;
            if (step.conversation_id && step.conversation_id !== session.conversationId) {
              session.conversationId = step.conversation_id;
              if (typeof onConversationId === "function") onConversationId(step.conversation_id);
            }

            if (step.step_type === "tool") {
              const line = summarizeToolStep(step);
              const idx = step.step_index;
              if (activeToolIndex.has(idx)) {
                toolTrace[activeToolIndex.get(idx)] = line;
              } else {
                activeToolIndex.set(idx, toolTrace.length);
                toolTrace.push(line);
              }
              if (onToken) {
                onToken("", formatCombined(), { content: fullContent, thinking: "", toolTrace });
              }
              return;
            }

            if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta.length > 0) {
              fullContent += step.text_delta;
              if (onToken) {
                onToken(step.text_delta, formatCombined(), { content: fullContent, thinking: "", toolTrace });
              }
              return;
            }
            return;
          }

          if (ev.event === "result" && ev.result) {
            const r = ev.result;
            if (r.conversation_id) {
              session.conversationId = r.conversation_id;
              if (typeof onConversationId === "function") onConversationId(r.conversation_id);
            }
            if (r.status === "ERROR") {
              const errMsg = r.error || r.response || "Antigravity returned an error.";
              fail(new Error(errMsg));
              return;
            }
            const finalText = fullContent || String(r.response || "").trimEnd();
            const combined = formatAgyCombinedOutput({ toolTrace, content: finalText });
            finish({
              content: finalText,
              thinking: "",
              combined,
              toolCalls: [],
              toolTrace,
              conversationId: session.conversationId,
              stats: r
            });
          }
        }
      };

      const payload = JSON.stringify({ event: "user", message: { content: promptText } }) + "\n";
      try {
        session.proc.stdin.write(payload, "utf8");
      } catch (err) {
        fail(err);
      }
    });
  }

  _runEphemeralTurn({ model, messages, signal, timeoutMs, onToken, onDone }) {
    const promptText = buildAgyPromptFromMessages(messages, { resuming: false });
    if (!promptText) return Promise.reject(new Error("Empty prompt."));

    return new Promise((resolve, reject) => {
      const proc = this._spawnStreamProcess({ model, ephemeral: true });
      this._activeOneShots.add(proc);

      let stdoutBuffer = "";
      let stderrTail = "";
      let fullContent = "";
      const toolTrace = [];
      const activeToolIndex = new Map();
      let settled = false;
      let timer = null;

      const cleanup = () => {
        this._activeOneShots.delete(proc);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (onDone) onDone(payload);
        resolve(payload);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        this._killProcess(proc);
        reject(err);
      };

      const abort = (reason = "user") => {
        const abortErr = new Error(reason === "timeout" ? "Timed out" : "Aborted");
        abortErr.name = "AbortError";
        abortErr.reason = reason;
        abortErr.partialContent = formatAgyCombinedOutput({ toolTrace, content: fullContent });
        fail(abortErr);
      };

      const onAbort = () => abort(signal?.reason || "user");
      if (signal) {
        if (signal.aborted) {
          abort(signal.reason || "user");
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => abort("timeout"), timeoutMs);
      }

      proc.stderr.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
      });

      proc.stdout.on("data", (chunk) => {
        stdoutBuffer += chunk.toString("utf8");
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let ev;
          try { ev = JSON.parse(trimmed); } catch { continue; }

          if (ev.event === "step_update" && ev.step_update) {
            const step = ev.step_update;
            if (step.step_type === "tool") {
              const tLine = summarizeToolStep(step);
              const idx = step.step_index;
              if (activeToolIndex.has(idx)) toolTrace[activeToolIndex.get(idx)] = tLine;
              else {
                activeToolIndex.set(idx, toolTrace.length);
                toolTrace.push(tLine);
              }
              if (onToken) onToken("", formatAgyCombinedOutput({ toolTrace, content: fullContent }), { content: fullContent, thinking: "", toolTrace });
            } else if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta.length > 0) {
              fullContent += step.text_delta;
              if (onToken) onToken(step.text_delta, formatAgyCombinedOutput({ toolTrace, content: fullContent }), { content: fullContent, thinking: "", toolTrace });
            }
          } else if (ev.event === "result" && ev.result) {
            const r = ev.result;
            if (r.status === "ERROR") {
              fail(new Error(r.error || r.response || "Antigravity returned an error."));
              return;
            }
            const finalText = fullContent || String(r.response || "").trimEnd();
            const combined = formatAgyCombinedOutput({ toolTrace, content: finalText });
            finish({
              content: finalText,
              thinking: "",
              combined,
              toolCalls: [],
              toolTrace,
              conversationId: r.conversation_id || null,
              stats: r
            });
          }
        }
      });

      proc.once("error", (err) => fail(err));
      proc.once("close", (code) => {
        if (!settled) {
          if (fullContent) {
            finish({
              content: fullContent,
              thinking: "",
              combined: formatAgyCombinedOutput({ toolTrace, content: fullContent }),
              toolCalls: [],
              toolTrace,
              conversationId: null,
              stats: null
            });
          } else {
            fail(new Error(stderrTail.trim() || `Antigravity exited unexpectedly (code ${code ?? "null"})`));
          }
        }
      });

      const payload = JSON.stringify({ event: "user", message: { content: promptText } }) + "\n";
      try {
        proc.stdin.write(payload, "utf8");
        proc.stdin.end();
      } catch (err) {
        fail(err);
      }
    });
  }
}

module.exports = {
  AntigravityClient,
  FALLBACK_AGY_MODELS,
  resolveAgyBinary,
  parseAgyModelsOutput,
  buildAgyPromptFromMessages,
  formatAgyCombinedOutput,
  classifyAgyError
};
