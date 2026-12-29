"use strict";

const { compactConversationHistory } = require("./context-engine");

/**
 * Persistent multi-layer store (Schema v2) separating:
 * 1. Settings & model preferences
 * 2. Conversations + rolling summaries + per-message model attribution + generation status
 * 3. Active session state (activeConversationId, drafts with monotonic timestamps, pending attachments metadata)
 * 4. Personal intelligence state (handled cleanly via PersonalIntelligenceEngine)
 *
 * Crash-safe: recovers interrupted streaming turns, prevents duplicate messages,
 * migrates v1 schemas non-destructively, and preserves backup if migration encounters corruption.
 */

const CURRENT_SCHEMA_VERSION = 2;

const DEFAULT_SETTINGS = {
  provider: "antigravity",
  agyPath: "",
  agyModel: "gemini-helium-low",
  agyEffort: "low",
  agyMode: "auto",
  agySandbox: false,
  agySkipPermissions: false,
  agyTimeoutMs: 180000,
  vaultLockEnabled: true,
  vaultEncryptAtRest: true,
  vaultEncSalt: "",
  protectedFolders: ["Vault"],
  vaultLockHash: "",
  vaultLockAutoLockMinutes: 5,
  ollamaUrl: "http://localhost:11434",
  model: "",
  openrouterApiKey: "",
  openrouterBaseUrl: "https://openrouter.ai/api/v1",
  openrouterModel: "",
  localOpenAiUrl: "http://localhost:1234/v1",
  localOpenAiApiKey: "",
  localOpenAiModel: "",
  customApiName: "Custom API",
  customApiBaseUrl: "",
  customApiKey: "",
  customApiModel: "",
  apiTimeoutMs: 90000,
  temperature: 0.3,
  numCtx: 4096,
  maxTokens: 1024,
  keepAlive: "2m",
  timeoutMs: 60000,
  stream: true,
  enableThinking: false,
  autoContext: true,
  truthSeekingMode: true,
  proactiveContinuity: true,
  assistantTone: "grounded",
  userPersona: "",
  maxRetrievedNotes: 4,
  maxContextTokens: 2600,
  maxContextChars: 12000,
  enhanceDragDrop: true,
  copyDragModifier: "cmd-or-alt",
  showSelectionToolbar: true,
  animateTyping: true,
  typingSpeedCps: 120,
  autoIncludeActiveNote: false,
  enableBuiltinTools: true,
  enableWriteProposalTools: true,
  maxToolSteps: 8,
  enableBrowserTools: true,
  browserBackend: "brave-cdp",
  braveExecutablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  bloodMcpTransport: "stdio",
  bloodMcpCommand: "blood-browser",
  bloodMcpArgs: "mcp",
  bloodMcpHttpUrl: "http://127.0.0.1:9222/mcp",
  bloodMcpToken: "",
  allowPrivateBrowserNetworks: false,
  confirmConsequentialBrowserActions: true,
  mcpServers: []
};

function makeId(prefix = "conv") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function createEmptyConversation(title = "New Session") {
  return {
    id: makeId("conv"),
    title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    model: "",
    agyConversationId: null,
    rollingSummary: "",
    messages: []
  };
}

class ConversationStore {
  constructor(initialData = null) {
    this.settings = { ...DEFAULT_SETTINGS };
    this.conversations = [];
    this.activeConversationId = null;
    this.drafts = {}; // convId -> { text, updatedAt }
    this.sessionMeta = {
      lastSavedAt: 0,
      lastIndexSyncAt: 0,
      lastNotePath: "",
      restoredFromInterruption: false,
      interruptedCount: 0,
      migrationWarning: null
    };
    this.recoveryBackup = null;
    this.load(initialData);
  }

  load(raw) {
    if (raw && typeof raw === "object") {
      try {
        if (raw.settings && typeof raw.settings === "object") {
          this.settings = { ...DEFAULT_SETTINGS, ...raw.settings };
        }
        if (Array.isArray(raw.conversations)) {
          this.conversations = raw.conversations
            .filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages))
            .slice(0, 40)
            .map((c) => ({
              ...c,
              agyConversationId: typeof c.agyConversationId === "string" ? c.agyConversationId : null,
              rollingSummary: typeof c.rollingSummary === "string" ? c.rollingSummary : "",
              messages: this._dedupeAndNormalizeMessages(c.messages)
            }));
        }
        if (typeof raw.activeConversationId === "string") {
          this.activeConversationId = raw.activeConversationId;
        }
        if (raw.drafts && typeof raw.drafts === "object") {
          for (const [cid, d] of Object.entries(raw.drafts)) {
            if (d && typeof d.text === "string" && d.text.length > 0) {
              this.drafts[cid] = { text: d.text, updatedAt: Number(d.updatedAt) || 0 };
            }
          }
        }
        if (raw.sessionMeta && typeof raw.sessionMeta === "object") {
          this.sessionMeta = { ...this.sessionMeta, ...raw.sessionMeta };
        }
      } catch (err) {
        // Non-destructive crash backup if payload shape failed mid-migration
        this.recoveryBackup = raw;
        this.sessionMeta.migrationWarning = `Recovered cleanly from partial persistence (${err.message}).`;
      }
    }

    if (this.conversations.length === 0) {
      const first = createEmptyConversation("Session 1");
      this.conversations.push(first);
      this.activeConversationId = first.id;
    } else if (!this.conversations.some((c) => c.id === this.activeConversationId)) {
      this.activeConversationId = this.conversations[0].id;
    }

    this.reconcileInterruptedTurns();
  }

  _dedupeAndNormalizeMessages(messages) {
    const seenIds = new Set();
    const out = [];
    for (const m of messages) {
      if (!m || typeof m.role !== "string") continue;
      const id = typeof m.id === "string" ? m.id : makeId("msg");
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      out.push({
        id,
        role: m.role,
        content: String(m.content || ""),
        timestamp: Number(m.timestamp) || Date.now(),
        model: m.model || "",
        contextSources: Array.isArray(m.contextSources) ? m.contextSources : [],
        apiContent: typeof m.apiContent === "string" ? m.apiContent : null,
        systemPrompt: typeof m.systemPrompt === "string" ? m.systemPrompt : null,
        status: m.status || (m.aborted ? "interrupted" : m.error ? "error" : "completed"),
        aborted: Boolean(m.aborted),
        error: m.error || null,
        ...(m.dailyTargetHint ? { dailyTargetHint: m.dailyTargetHint } : {}),
        ...(m.isWebResearch ? { isWebResearch: true } : {}),
        ...(m.pendingPatch && typeof m.pendingPatch === "object" ? { pendingPatch: m.pendingPatch } : {})
      });
    }
    return out;
  }

  /**
   * Converts any uncompleted `streaming` message left behind by a crash/reload into `interrupted`.
   * Prevents silent partial answers from posing as complete or triggering duplicate sends.
   */
  reconcileInterruptedTurns() {
    let interrupted = 0;
    for (const conv of this.conversations) {
      for (const msg of conv.messages) {
        if (msg.status === "streaming") {
          msg.status = "interrupted";
          msg.aborted = true;
          if (!msg.content.trim()) {
            msg.content = "_Generation interrupted before completion (reload/restart)._";
          }
          interrupted++;
        }
      }
    }
    this.sessionMeta.restoredFromInterruption = interrupted > 0;
    this.sessionMeta.interruptedCount = interrupted;
    return interrupted;
  }

  serialize() {
    this.sessionMeta.lastSavedAt = Date.now();
    return {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      settings: this.settings,
      activeConversationId: this.activeConversationId,
      conversations: this.conversations.slice(0, 40),
      drafts: this.drafts,
      sessionMeta: this.sessionMeta,
      ...(this.recoveryBackup ? { recoveryBackup: this.recoveryBackup } : {})
    };
  }

  getActiveConversation() {
    return this.conversations.find((c) => c.id === this.activeConversationId) || this.conversations[0];
  }

  newConversation(title) {
    const conv = createEmptyConversation(title || `Session ${this.conversations.length + 1}`);
    conv.model = this.settings.model || "";
    this.conversations.unshift(conv);
    if (this.conversations.length > 40) {
      this.conversations = this.conversations.slice(0, 40);
    }
    this.activeConversationId = conv.id;
    return conv;
  }

  switchConversation(id) {
    const found = this.conversations.find((c) => c.id === id);
    if (found) {
      this.activeConversationId = found.id;
    }
    return found || null;
  }

  clearActiveConversation() {
    const conv = this.getActiveConversation();
    conv.messages = [];
    conv.rollingSummary = "";
    conv.agyConversationId = null;
    conv.updatedAt = Date.now();
    return conv;
  }

  deleteConversation(id = null) {
    const targetId = id || this.activeConversationId;
    const idx = this.conversations.findIndex((c) => c.id === targetId);
    if (idx === -1) {
      return { deletedId: null, nextActiveId: this.activeConversationId, remainingCount: this.conversations.length };
    }

    this.conversations.splice(idx, 1);
    delete this.drafts[targetId];

    if (this.conversations.length === 0) {
      const fresh = createEmptyConversation("Session 1");
      fresh.model = this.settings.model || "";
      this.conversations.push(fresh);
      this.activeConversationId = fresh.id;
    } else if (this.activeConversationId === targetId) {
      const next = this.conversations[Math.min(idx, this.conversations.length - 1)] || this.conversations[0];
      this.activeConversationId = next.id;
    }

    return {
      deletedId: targetId,
      nextActiveId: this.activeConversationId,
      remainingCount: this.conversations.length
    };
  }

  deleteEmptyConversations({ preserveActive = true } = {}) {
    const activeId = this.activeConversationId;
    let removed = 0;
    this.conversations = this.conversations.filter((c) => {
      const isEmpty = c.messages.length === 0 && !(this.drafts[c.id]?.text || "").trim();
      if (isEmpty && !(preserveActive && c.id === activeId)) {
        delete this.drafts[c.id];
        removed++;
        return false;
      }
      return true;
    });
    if (this.conversations.length === 0) {
      const fresh = createEmptyConversation("Session 1");
      fresh.model = this.settings.model || "";
      this.conversations.push(fresh);
      this.activeConversationId = fresh.id;
    } else if (!this.conversations.some((c) => c.id === this.activeConversationId)) {
      this.activeConversationId = this.conversations[0].id;
    }
    return removed;
  }

  renameConversation(id, nextTitle) {
    const clean = String(nextTitle || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!clean) return false;
    const conv = this.conversations.find((c) => c.id === (id || this.activeConversationId));
    if (!conv) return false;
    conv.title = clean;
    conv.updatedAt = Date.now();
    return true;
  }

  setDraft(convId, text, updatedAt = Date.now()) {
    const cid = convId || this.activeConversationId;
    if (!cid) return false;
    const prev = this.drafts[cid];
    if (prev && updatedAt < prev.updatedAt) {
      return false; // Prevent older asynchronous saves from overwriting newer drafts
    }
    const val = String(text || "");
    if (!val) {
      delete this.drafts[cid];
    } else {
      this.drafts[cid] = { text: val, updatedAt };
    }
    return true;
  }

  getDraft(convId = null) {
    const cid = convId || this.activeConversationId;
    return this.drafts[cid]?.text || "";
  }

  appendMessage(role, content, meta = {}) {
    const conv = this.getActiveConversation();
    const msg = {
      id: meta.id || makeId("msg"),
      role,
      content: String(content || ""),
      timestamp: Date.now(),
      model: meta.model || "",
      contextSources: Array.isArray(meta.contextSources) ? meta.contextSources : [],
      apiContent: typeof meta.apiContent === "string" ? meta.apiContent : null,
      systemPrompt: typeof meta.systemPrompt === "string" ? meta.systemPrompt : null,
      status: meta.status || (meta.aborted ? "interrupted" : meta.error ? "error" : "completed"),
      aborted: Boolean(meta.aborted),
      error: meta.error || null,
      ...(meta.dailyTargetHint ? { dailyTargetHint: meta.dailyTargetHint } : {}),
      ...(meta.isWebResearch ? { isWebResearch: true } : {}),
      ...(meta.pendingPatch && typeof meta.pendingPatch === "object" ? { pendingPatch: meta.pendingPatch } : {})
    };
    conv.messages.push(msg);

    if (conv.messages.length === 1 && role === "user" && /^Session \d+$|^New Session$/.test(conv.title)) {
      const cleanTitle = msg.content.replace(/\s+/g, " ").trim().slice(0, 36);
      if (cleanTitle) conv.title = cleanTitle;
    }

    // Compact older turns into rollingSummary if conversation grows large
    if (conv.messages.length > 14 && msg.status !== "streaming") {
      const compacted = compactConversationHistory(conv.messages, conv.rollingSummary, { keepRecent: 8 });
      conv.rollingSummary = compacted.rollingSummary;
      conv.messages = compacted.recentMessages;
    }

    conv.updatedAt = Date.now();
    return msg;
  }

  updateMessageById(msgId, patch = {}) {
    for (const conv of this.conversations) {
      const target = conv.messages.find((m) => m.id === msgId);
      if (target) {
        Object.assign(target, patch);
        conv.updatedAt = Date.now();
        return target;
      }
    }
    return null;
  }

  popLastAssistantForRegenerate() {
    const conv = this.getActiveConversation();
    while (conv.messages.length > 0 && conv.messages[conv.messages.length - 1].role === "assistant") {
      conv.messages.pop();
    }
    const lastUser = [...conv.messages].reverse().find((m) => m.role === "user");
    conv.updatedAt = Date.now();
    return lastUser || null;
  }
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SETTINGS,
  ConversationStore
};
