"use strict";

const { McpClient } = require("./mcp-client");
const { validateBrowserUrl, wrapUntrustedWebData } = require("./browser-security");

const BLOOD_TO_NORMALIZED = {
  search: "browser_search",
  goto: "browser_navigate",
  markdown: "browser_read_page",
  html: "browser_read_page",
  extract: "browser_extract_content",
  click: "browser_click",
  fill: "browser_type",
  scroll: "browser_scroll",
  links: "browser_get_links",
  structured_data: "browser_get_page_metadata",
  screenshot: "browser_screenshot",
  tree: "browser_get_accessibility_tree"
};

/**
 * Optional Blood Browser MCP Backend (github.com/context-dot-dev/blood-browser).
 * Connects over stdio or Streamable HTTP `/mcp` when a compatible runtime is configured.
 * Exposes ONLY tools dynamically discovered from `tools/list`.
 */
class BloodMcpBackend {
  constructor(getSettings) {
    this.id = "blood-mcp";
    this.name = "Blood Browser (MCP)";
    this.getSettings = typeof getSettings === "function" ? getSettings : () => getSettings || {};
    this.client = null;
    this.sessionHandles = new Map(); // local sessionId -> opaque `browser` handle (HTTP mode)
    this.lastError = null;
  }

  _buildClient() {
    const s = this.getSettings();
    const transport = s.bloodMcpTransport === "http" ? "http" : "stdio";
    const rawArgs = String(s.bloodMcpArgs || "mcp").trim();
    const args = rawArgs ? rawArgs.split(/\s+/) : ["mcp"];
    return new McpClient({
      id: "blood-mcp",
      name: "Blood Browser MCP",
      transport,
      command: s.bloodMcpCommand || "blood-browser",
      args,
      url: s.bloodMcpHttpUrl || "http://127.0.0.1:9222/mcp",
      token: s.bloodMcpToken || ""
    });
  }

  async connect({ timeoutMs = 10000 } = {}) {
    await this.closeAll();
    this.lastError = null;
    this.client = this._buildClient();
    try {
      const res = await this.client.connect({ timeoutMs });
      return res;
    } catch (err) {
      this.lastError = err.message;
      this.client = null;
      throw err;
    }
  }

  isConnected() {
    return Boolean(this.client?.connected);
  }

  getSupportedCapabilities() {
    if (!this.isConnected()) return [];
    const caps = new Set();
    for (const tool of this.client.tools) {
      const mapped = BLOOD_TO_NORMALIZED[tool.name];
      if (mapped) caps.add(mapped);
    }
    if (caps.size > 0) caps.add("browser_close_session");
    return Array.from(caps);
  }

  getStatus() {
    return {
      backend: this.id,
      name: this.name,
      available: this.isConnected(),
      transport: this.getSettings().bloodMcpTransport || "stdio",
      discoveredTools: (this.client?.tools || []).map((t) => t.name),
      activeSessions: this.sessionHandles.size,
      lastError: this.lastError
    };
  }

  _hasRemoteTool(name) {
    return Boolean(this.client?.tools?.some((t) => t.name === name));
  }

  async execute(toolName, args = {}, { sessionId = "default", timeoutMs = 30000, signal = null } = {}) {
    if (!this.isConnected()) {
      throw new Error("Blood Browser MCP is not connected. Verify Docker or local Blood binary in Settings.");
    }

    if (toolName === "browser_close_session") {
      this.sessionHandles.delete(sessionId);
      return { ok: true, closedSession: sessionId };
    }

    const allowPrivate = Boolean(this.getSettings().allowPrivateBrowserNetworks);
    const browserHandle = this.sessionHandles.get(sessionId);
    const withHandle = (extra) => (browserHandle ? { browser: browserHandle, ...extra } : extra);

    let mcpTool = null;
    let mcpArgs = null;

    switch (toolName) {
      case "browser_search":
        if (!this._hasRemoteTool("search")) throw new Error("Blood MCP server does not expose `search`.");
        mcpTool = "search";
        mcpArgs = withHandle({ query: String(args.query || "") });
        break;
      case "browser_navigate": {
        if (!this._hasRemoteTool("goto")) throw new Error("Blood MCP server does not expose `goto`.");
        const check = await validateBrowserUrl(args.url, { allowPrivateNetworks: allowPrivate });
        if (!check.ok) throw new Error(check.error);
        mcpTool = "goto";
        mcpArgs = withHandle({ url: check.url });
        break;
      }
      case "browser_read_page":
        if (args.url) {
          const check = await validateBrowserUrl(args.url, { allowPrivateNetworks: allowPrivate });
          if (!check.ok) throw new Error(check.error);
          if (this._hasRemoteTool("goto")) {
            const navRes = await this.client.callTool("goto", withHandle({ url: check.url }), { timeoutMs, signal });
            this._captureHandle(sessionId, navRes.text);
          }
        }
        mcpTool = this._hasRemoteTool("markdown") ? "markdown" : this._hasRemoteTool("html") ? "html" : null;
        if (!mcpTool) throw new Error("Blood MCP server does not expose `markdown` or `html`.");
        mcpArgs = withHandle({ ...(args.selector ? { selector: args.selector } : {}) });
        break;
      case "browser_extract_content":
        if (this._hasRemoteTool("extract") && args.schema) {
          mcpTool = "extract";
          mcpArgs = withHandle({ schema: args.schema, ...(args.selector ? { selector: args.selector } : {}) });
        } else if (this._hasRemoteTool("markdown")) {
          mcpTool = "markdown";
          mcpArgs = withHandle({ ...(args.selector ? { selector: args.selector } : {}) });
        } else {
          throw new Error("Blood MCP server lacks `extract`/`markdown`.");
        }
        break;
      case "browser_get_links":
        mcpTool = "links";
        mcpArgs = withHandle({});
        break;
      case "browser_get_page_metadata":
        mcpTool = "structured_data";
        mcpArgs = withHandle({});
        break;
      case "browser_get_accessibility_tree":
        mcpTool = "tree";
        mcpArgs = withHandle({});
        break;
      case "browser_click":
        mcpTool = "click";
        mcpArgs = withHandle({ ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}), ...(args.text ? { text: args.text } : {}) });
        break;
      case "browser_type":
        mcpTool = "fill";
        mcpArgs = withHandle({ ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}), value: String(args.value ?? args.text ?? "") });
        break;
      case "browser_scroll":
        mcpTool = "scroll";
        mcpArgs = withHandle({ x: Number(args.x) || 0, y: Number(args.y) || 600 });
        break;
      case "browser_screenshot":
        mcpTool = "screenshot";
        mcpArgs = withHandle({});
        break;
      default:
        throw new Error(`Tool "${toolName}" is not supported by Blood Browser MCP.`);
    }

    const res = await this.client.callTool(mcpTool, mcpArgs, { timeoutMs, signal });
    this._captureHandle(sessionId, res.text);
    return {
      ok: res.ok,
      error: res.error,
      images: res.images,
      text: wrapUntrustedWebData({ url: args.url || "", title: `Blood MCP (${mcpTool})`, content: res.text || "" })
    };
  }

  _captureHandle(sessionId, text) {
    const m = String(text || "").match(/\bbrowser=([A-Za-z0-9_.:-]+)/);
    if (m) {
      this.sessionHandles.set(sessionId, m[1]);
    }
  }

  async closeAll() {
    this.sessionHandles.clear();
    if (this.client) {
      await this.client.disconnect().catch(() => {});
      this.client = null;
    }
  }
}

module.exports = {
  BloodMcpBackend,
  BLOOD_TO_NORMALIZED
};
