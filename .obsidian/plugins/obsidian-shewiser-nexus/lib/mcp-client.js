"use strict";

const { spawn } = require("child_process");
const { validateLocalOllamaUrl } = require("./ollama-client");

const SUPPORTED_MCP_VERSION = "2025-11-25";

/**
 * Lightweight, zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 Client.
 * Supports:
 * - Stdio child-process servers (`command`, `args`, `shell: false`, newline-delimited JSON-RPC)
 * - Streamable HTTP servers (`http://localhost:...` or `127.0.0.1` enforced by default, `Mcp-Session-Id`)
 * - Tool discovery (`tools/list`), argument schema validation, cancellation, and clean teardown.
 */
class McpClient {
  constructor(config = {}) {
    this.id = config.id || "mcp-server";
    this.name = config.name || this.id;
    this.transport = config.transport === "http" ? "http" : "stdio";
    this.command = config.command || "";
    this.args = Array.isArray(config.args) ? config.args : [];
    this.env = config.env && typeof config.env === "object" ? config.env : null;
    this.url = config.url || "";
    this.token = config.token || "";
    this.allowRemoteHttp = Boolean(config.allowRemoteHttp);

    this.proc = null;
    this.connected = false;
    this.sessionId = null;
    this.serverInfo = null;
    this.tools = [];
    this.nextRpcId = 1;
    this.pending = new Map();
    this.stdoutBuffer = "";
    this.lastError = null;
  }

  async connect({ timeoutMs = 10000 } = {}) {
    await this.disconnect();
    this.lastError = null;

    if (this.transport === "http") {
      if (!this.url) throw new Error("MCP HTTP server URL is required.");
      if (!this.allowRemoteHttp) {
        validateLocalOllamaUrl(this.url);
      }
      const initRes = await this._httpRpc(
        "initialize",
        {
          protocolVersion: SUPPORTED_MCP_VERSION,
          capabilities: {},
          clientInfo: { name: "shewiser-nexus", version: "1.0.0" }
        },
        { timeoutMs }
      );
      this.serverInfo = initRes?.serverInfo || null;
      await this._httpNotify("notifications/initialized", {}, { timeoutMs: 3000 }).catch(() => {});
      this.connected = true;
      await this.refreshTools({ timeoutMs });
      return { ok: true, serverInfo: this.serverInfo, tools: this.tools };
    }

    if (!this.command || typeof this.command !== "string") {
      throw new Error("MCP stdio command is required.");
    }

    await new Promise((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        ...(this.env ? { env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin", ...this.env } } : {})
      });
      this.proc = child;
      this.stdoutBuffer = "";

      const errChunks = [];
      let settled = false;
      const onEarlyExit = (code, signal) => {
        const msg = `MCP server exited (${code ?? signal})${errChunks.length ? `: ${errChunks.join("").trim().slice(0, 240)}` : ""}`;
        this.lastError = msg;
        this._rejectAllPending(new Error(msg));
        this.connected = false;
        this.proc = null;
        if (!settled) {
          settled = true;
          reject(new Error(msg));
        }
      };

      child.stderr.on("data", (chunk) => {
        if (errChunks.length < 12) errChunks.push(chunk.toString("utf8"));
      });
      child.once("error", (err) => {
        this.lastError = err.message;
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      child.once("exit", onEarlyExit);

      child.stdout.on("data", (chunk) => {
        this.stdoutBuffer += chunk.toString("utf8");
        const lines = this.stdoutBuffer.split("\n");
        this.stdoutBuffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let msg;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (msg.id != null && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) {
              p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
              p.resolve(msg.result);
            }
          }
        }
      });

      this._stdioRpc(
        "initialize",
        {
          protocolVersion: SUPPORTED_MCP_VERSION,
          capabilities: {},
          clientInfo: { name: "shewiser-nexus", version: "1.0.0" }
        },
        { timeoutMs }
      )
        .then(async (initRes) => {
          this.serverInfo = initRes?.serverInfo || null;
          this._stdioNotify("notifications/initialized", {});
          this.connected = true;
          await this.refreshTools({ timeoutMs });
          if (!settled) {
            settled = true;
            resolve();
          }
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
    });

    return { ok: true, serverInfo: this.serverInfo, tools: this.tools };
  }

  async refreshTools({ timeoutMs = 10000 } = {}) {
    const res =
      this.transport === "http"
        ? await this._httpRpc("tools/list", {}, { timeoutMs })
        : await this._stdioRpc("tools/list", {}, { timeoutMs });
    this.tools = Array.isArray(res?.tools) ? res.tools : [];
    return this.tools;
  }

  validateToolArguments(toolDef, args = {}) {
    const schema = toolDef?.inputSchema || {};
    const props = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (args == null || typeof args !== "object" || Array.isArray(args)) {
      return { ok: false, error: "Tool arguments must be an object." };
    }
    for (const reqKey of required) {
      if (args[reqKey] === undefined || args[reqKey] === null || args[reqKey] === "") {
        return { ok: false, error: `Missing required field "${reqKey}" for tool "${toolDef?.name}".` };
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(args)) {
        if (!(key in props)) {
          return { ok: false, error: `Unexpected field "${key}" rejected by tool schema.` };
        }
      }
    }
    return { ok: true };
  }

  async callTool(name, args = {}, { timeoutMs = 30000, signal = null } = {}) {
    if (!this.connected) {
      throw new Error(`MCP server "${this.name}" is not connected.`);
    }
    const toolDef = this.tools.find((t) => t.name === name);
    if (!toolDef) {
      throw new Error(`MCP tool "${name}" is not registered on "${this.name}".`);
    }
    const valid = this.validateToolArguments(toolDef, args);
    if (!valid.ok) {
      throw new Error(valid.error);
    }

    const result =
      this.transport === "http"
        ? await this._httpRpc("tools/call", { name, arguments: args }, { timeoutMs, signal })
        : await this._stdioRpc("tools/call", { name, arguments: args }, { timeoutMs, signal });

    return normalizeMcpToolResult(result);
  }

  async disconnect() {
    this.connected = false;
    this._rejectAllPending(new Error("MCP client disconnected."));

    if (this.transport === "http" && this.sessionId && this.url) {
      const headers = { "Mcp-Session-Id": this.sessionId };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      try {
        await fetch(this.url, { method: "DELETE", headers, redirect: "error" });
      } catch {
        // best effort cleanup
      }
      this.sessionId = null;
      return;
    }

    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.stdin?.end();
        p.kill("SIGTERM");
        await new Promise((res) => {
          const t = setTimeout(() => {
            try { p.kill("SIGKILL"); } catch {}
            res();
          }, 1200);
          p.once("exit", () => {
            clearTimeout(t);
            res();
          });
        });
      } catch {
        // ignore already exited
      }
    }
  }

  _rejectAllPending(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  _stdioNotify(method, params) {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }) + "\n");
  }

  _stdioRpc(method, params, { timeoutMs = 15000, signal = null } = {}) {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error(`MCP stdio process "${this.name}" is not running.`));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const ae = new Error("Aborted");
        ae.name = "AbortError";
        return reject(ae);
      }

      const onAbort = () => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          clearTimeout(timer);
          this._stdioNotify("notifications/cancelled", { requestId: id, reason: "user" });
          const ae = new Error("Cancelled");
          ae.name = "AbortError";
          reject(ae);
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          if (signal) signal.removeEventListener("abort", onAbort);
          this._stdioNotify("notifications/cancelled", { requestId: id, reason: "timeout" });
          reject(new Error(`MCP call "${method}" timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);

      this.pending.set(id, {
        timer,
        resolve: (val) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          if (signal) signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      });

      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async _httpNotify(method, params, { timeoutMs = 4000 } = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort("timeout"), timeoutMs);
    try {
      await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
        signal: ctrl.signal,
        redirect: "error"
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async _httpRpc(method, params, { timeoutMs = 15000, signal = null } = {}) {
    const id = this.nextRpcId++;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort("timeout"), timeoutMs);
    const onExtAbort = () => ctrl.abort("user");
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        const ae = new Error("Aborted");
        ae.name = "AbortError";
        throw ae;
      }
      signal.addEventListener("abort", onExtAbort, { once: true });
    }

    try {
      let res;
      try {
        res = await fetch(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          signal: ctrl.signal,
          redirect: "error"
        });
      } catch (err) {
        const fb = this.url.replace(/^(https?:\/\/)localhost(?=(?::\d+)?(?:\/|$))/i, "$1127.0.0.1");
        if (fb !== this.url && /ECONNREFUSED|Failed to fetch|fetch failed/i.test(String(err?.message || err))) {
          res = await fetch(fb, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
            signal: ctrl.signal,
            redirect: "error"
          });
        } else {
          throw err;
        }
      }
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`MCP HTTP ${res.status}: ${txt.slice(0, 200)}`);
      }

      const ct = res.headers.get("content-type") || "";
      if (ct.includes("text/event-stream")) {
        const rawSse = await res.text();
        let lastJson = null;
        for (const line of rawSse.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") continue;
            try {
              const parsed = JSON.parse(payload);
              if (parsed.id === id || parsed.result !== undefined || parsed.error) {
                lastJson = parsed;
              }
            } catch {}
          }
        }
        if (!lastJson) throw new Error("Empty SSE response from MCP server.");
        if (lastJson.error) throw new Error(lastJson.error.message || JSON.stringify(lastJson.error));
        return lastJson.result;
      }

      const data = await res.json();
      if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
      }
      return data.result;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExtAbort);
    }
  }
}

function normalizeMcpToolResult(result) {
  if (!result) return { ok: true, text: "", images: [], raw: result };
  const isError = Boolean(result.isError);
  const content = Array.isArray(result.content) ? result.content : [];
  const textParts = [];
  const images = [];
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
    } else if (part?.type === "image" && part.data) {
      images.push({ mimeType: part.mimeType || "image/png", data: part.data });
    }
  }
  const text = textParts.join("\n").trim();
  if (isError) {
    return { ok: false, error: text || "MCP tool returned error.", text, images, raw: result };
  }
  return { ok: true, text, images, raw: result };
}

module.exports = {
  McpClient,
  normalizeMcpToolResult,
  SUPPORTED_MCP_VERSION
};
