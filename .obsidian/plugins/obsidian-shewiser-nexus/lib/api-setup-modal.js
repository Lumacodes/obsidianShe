"use strict";

const { API_PRESETS, OpenAiCompatClient, normalizeBaseUrl } = require("./openai-compat-client");

/**
 * Pure helper returning whether a provider has the required configuration to chat.
 * - `openrouter`: requires Base URL, API key, and Model ID.
 * - `local-openai`: requires local Base URL and Model ID (API key optional).
 * - `custom-api`: requires Base URL and Model ID (API key optional for keyless proxies).
 * - `ollama` / `antigravity`: checked dynamically by their existing local clients.
 */
function getProviderSetupGap(provider, settings = {}, secretVault = null) {
  const s = settings || {};
  const hasKey = (keyName) => {
    if (secretVault && typeof secretVault.has === "function" && secretVault.has(keyName)) return true;
    return Boolean(String(s[keyName] || "").trim());
  };
  if (provider === "openrouter") {
    const missing = [];
    const base = String(s.openrouterBaseUrl || "https://openrouter.ai/api/v1").trim();
    const model = String(s.openrouterModel || "").trim();
    if (!base) missing.push("baseUrl");
    if (!hasKey("openrouterApiKey")) missing.push("apiKey");
    if (!model) missing.push("model");
    if (!missing.length) return { ok: true, missing: [], reason: "" };
    const labels = missing.map((m) => (m === "apiKey" ? "API key" : m === "model" ? "model" : "Base URL"));
    return {
      ok: false,
      missing,
      reason: `OpenRouter needs ${formatMissingList(labels)} before you can chat.`
    };
  }

  if (provider === "local-openai") {
    const missing = [];
    const base = String(s.localOpenAiUrl || "http://localhost:1234/v1").trim();
    const model = String(s.localOpenAiModel || "").trim();
    if (!base) missing.push("baseUrl");
    if (!model) missing.push("model");
    if (!missing.length) return { ok: true, missing: [], reason: "" };
    const labels = missing.map((m) => (m === "model" ? "model ID" : "server URL"));
    return {
      ok: false,
      missing,
      reason: `Local OpenAI-Compatible server needs a ${formatMissingList(labels)}.`
    };
  }

  if (provider === "custom-api") {
    const missing = [];
    const name = String(s.customApiName || "Custom API").trim() || "Custom API";
    const base = String(s.customApiBaseUrl || "").trim();
    const model = String(s.customApiModel || "").trim();
    if (!base) missing.push("baseUrl");
    if (!model) missing.push("model");
    if (!missing.length) return { ok: true, missing: [], reason: "" };
    const labels = missing.map((m) => (m === "baseUrl" ? "Base URL" : "model ID"));
    return {
      ok: false,
      missing,
      reason: `${name} needs a ${formatMissingList(labels)} before you can chat.`
    };
  }

  return { ok: true, missing: [], reason: "" };
}

function formatMissingList(labels) {
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

function createApiSetupModal({ Modal, Notice }) {
  return class ApiProviderSetupModal extends Modal {
    constructor(app, plugin, { provider, reason = "", onSaved = null, onCancel = null } = {}) {
      super(app);
      this.plugin = plugin;
      this.provider = provider || plugin.getActiveProvider();
      this.reason = reason;
      this.onSaved = onSaved;
      this.onCancel = onCancel;
      this._closed = false;
      this._saved = false;
      this.discoveredModels = [];
      this.filterText = "";

      const s = plugin.store.settings;
      const sv = plugin.secretVault || null;
      if (this.provider === "openrouter") {
        this.keyName = "openrouterApiKey";
        this.draftName = "OpenRouter";
        this.draftBaseUrl = s.openrouterBaseUrl || "https://openrouter.ai/api/v1";
        this.hasStoredKey = Boolean(sv?.has?.("openrouterApiKey") || String(s.openrouterApiKey || "").trim());
        this.draftApiKey = "";
        this.draftModel = s.openrouterModel || "";
        this.requireLocal = false;
        this.apiKeyRequired = true;
      } else if (this.provider === "local-openai") {
        this.keyName = "localOpenAiApiKey";
        this.draftName = "Local OpenAI-Compatible";
        this.draftBaseUrl = s.localOpenAiUrl || "http://localhost:1234/v1";
        this.hasStoredKey = Boolean(sv?.has?.("localOpenAiApiKey") || String(s.localOpenAiApiKey || "").trim());
        this.draftApiKey = "";
        this.draftModel = s.localOpenAiModel || "";
        this.requireLocal = true;
        this.apiKeyRequired = false;
      } else {
        this.keyName = "customApiKey";
        this.draftName = s.customApiName || "Custom API";
        this.draftBaseUrl = s.customApiBaseUrl || "";
        this.hasStoredKey = Boolean(sv?.has?.("customApiKey") || String(s.customApiKey || "").trim());
        this.draftApiKey = "";
        this.draftModel = s.customApiModel || "";
        this.requireLocal = false;
        this.apiKeyRequired = false;
      }
    }

    onOpen() {
      this._closed = false;
      this.modalEl.addClass("nexus-api-setup-modal");
      this.render();
    }

    onClose() {
      this._closed = true;
      this.contentEl.empty();
      if (!this._saved && typeof this.onCancel === "function") {
        this.onCancel();
      }
    }

    render() {
      const { contentEl } = this;
      contentEl.empty();

      const titleText =
        this.provider === "openrouter"
          ? "Connect OpenRouter"
          : this.provider === "local-openai"
          ? "Connect Local LLM Server"
          : `Connect ${this.draftName || "Custom API"}`;
      contentEl.createEl("h3", { text: titleText, cls: "nexus-modal-title" });

      if (this.reason) {
        const banner = contentEl.createDiv({ cls: "nexus-setup-banner" });
        banner.textContent = this.reason;
      }

      if (this.provider === "openrouter" || this.provider === "custom-api") {
        const privacy = contentEl.createDiv({ cls: "nexus-privacy-note" });
        const secure = this.plugin.secretVault?.isSecure?.();
        privacy.textContent = secure
          ? `Stored encrypted in ${this.plugin.secretVault.backendName()} (never written plaintext to data.json or prompts). Protected folders (Vault/) and .obsidian/ stay strictly blocked.`
          : "API keys are never injected into prompts, logs, or errors. Protected folders (Vault/) and .obsidian/ stay strictly blocked.";
      }

      // One-click presets for Local OpenAI-Compatible & Custom API
      if (this.provider === "local-openai" || this.provider === "custom-api") {
        const presetKeys = this.provider === "local-openai"
          ? ["lmstudio", "llamacpp", "vllm", "ollamaV1"]
          : ["openai", "groq", "deepseek", "together", "mistral"];
        const row = contentEl.createDiv({ cls: "nexus-preset-row" });
        row.createSpan({ text: "Presets:", cls: "nexus-preset-label" });
        for (const k of presetKeys) {
          const preset = API_PRESETS[k];
          if (!preset) continue;
          const b = row.createEl("button", { type: "button", text: preset.name, cls: "nexus-mini-btn" });
          b.addEventListener("click", () => {
            if (this.provider === "custom-api") {
              this.draftName = preset.name;
            }
            this.draftBaseUrl = preset.baseUrl;
            if (!this.draftModel) {
              this.draftModel = preset.modelPlaceholder;
            }
            this.discoveredModels = [];
            this.render();
          });
        }
      }

      const form = contentEl.createDiv({ cls: "nexus-setup-form" });
      let statusEl = null;
      let modelListWrap = null;
      let modelInputEl = null;

      const makeField = (label, { placeholder = "", value = "", type = "text", hint = "", onInput, withToggle = false } = {}) => {
        const group = form.createDiv({ cls: "nexus-setup-field" });
        const lblRow = group.createDiv({ cls: "nexus-setup-label-row" });
        lblRow.createEl("label", { text: label, cls: "nexus-setup-label" });
        if (hint) lblRow.createSpan({ text: hint, cls: "nexus-setup-hint" });

        const inputRow = group.createDiv({ cls: "nexus-setup-input-row" });
        const input = inputRow.createEl("input", {
          type,
          cls: "nexus-setup-input",
          attr: { placeholder, autocomplete: "off", spellcheck: "false" }
        });
        input.value = value;
        input.addEventListener("input", () => onInput(input.value));
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            saveAndConnect();
          }
        });

        if (withToggle) {
          const tBtn = inputRow.createEl("button", { type: "button", text: "Show", cls: "nexus-mini-btn" });
          tBtn.addEventListener("click", () => {
            const reveal = input.type === "password";
            input.type = reveal ? "text" : "password";
            tBtn.textContent = reveal ? "Hide" : "Show";
          });
        }
        return input;
      };

      if (this.provider === "custom-api") {
        makeField("Provider Name", {
          placeholder: "e.g. Groq, OpenAI, DeepSeek, LiteLLM",
          value: this.draftName,
          onInput: (v) => { this.draftName = v; }
        });
      }

      const baseUrlInput = makeField(
        this.provider === "local-openai" ? "Local Server URL" : "API Base URL",
        {
          placeholder: this.provider === "openrouter" ? "https://openrouter.ai/api/v1" : this.provider === "local-openai" ? "http://localhost:1234/v1" : "https://api.openai.com/v1",
          value: this.draftBaseUrl,
          hint: this.provider === "local-openai" ? "localhost only" : "/v1 endpoint",
          onInput: (v) => { this.draftBaseUrl = v; }
        }
      );

      const keyHint = this.hasStoredKey
        ? `saved in ${this.plugin.secretVault?.isSecure?.() ? this.plugin.secretVault.backendName() : "memory"} · leave blank to keep`
        : this.apiKeyRequired
        ? "required · openrouter.ai/keys"
        : "optional for keyless servers";
      const apiKeyInput = makeField("API Key", {
        type: "password",
        placeholder: this.hasStoredKey
          ? "•••••••••••• (leave blank to keep saved key)"
          : this.provider === "openrouter"
          ? "sk-or-v1-…"
          : this.provider === "local-openai"
          ? "Optional token"
          : "sk-… (or blank if proxy is keyless)",
        value: this.draftApiKey,
        hint: keyHint,
        withToggle: true,
        onInput: (v) => { this.draftApiKey = v; }
      });

      const modelPlaceholder =
        this.provider === "openrouter"
          ? "anthropic/claude-sonnet-4 or google/gemini-2.5-flash"
          : this.provider === "local-openai"
          ? "loaded-model-id"
          : "gpt-4o-mini";
      modelInputEl = makeField("Model ID", {
        placeholder: modelPlaceholder,
        value: this.draftModel,
        hint: "exact slug or pick below",
        onInput: (v) => { this.draftModel = v; }
      });

      const testRow = form.createDiv({ cls: "nexus-setup-test-row" });
      const testBtn = testRow.createEl("button", {
        type: "button",
        text: "Test & Fetch Models",
        cls: "nexus-mini-btn"
      });
      statusEl = testRow.createSpan({ cls: "nexus-setup-status", text: "" });

      modelListWrap = form.createDiv({ cls: "nexus-setup-models" });

      const setStatus = (text, kind = "info") => {
        if (!statusEl || this._closed) return;
        statusEl.textContent = text;
        statusEl.className = `nexus-setup-status is-${kind}`;
      };

      const renderModelPicker = () => {
        if (!modelListWrap || this._closed) return;
        modelListWrap.empty();
        if (!this.discoveredModels.length) return;

        const filterInput = modelListWrap.createEl("input", {
          type: "text",
          cls: "nexus-setup-input nexus-setup-filter",
          attr: { placeholder: `Filter ${this.discoveredModels.length} model(s)… (e.g. claude, gemini, free, llama)` }
        });
        filterInput.value = this.filterText;

        const listEl = modelListWrap.createDiv({ cls: "nexus-setup-model-list" });
        const drawList = () => {
          listEl.empty();
          const q = this.filterText.trim().toLowerCase();
          const matches = q
            ? this.discoveredModels.filter((m) =>
                m.name.toLowerCase().includes(q) || (m.displayName || "").toLowerCase().includes(q)
              )
            : this.discoveredModels;
          const visible = matches.slice(0, 40);
          if (!visible.length) {
            listEl.createDiv({ text: "No matching models.", cls: "nexus-muted-copy" });
            return;
          }
          for (const m of visible) {
            const opt = listEl.createEl("button", {
              type: "button",
              cls: `nexus-setup-model-opt${m.name === this.draftModel.trim() ? " is-selected" : ""}`
            });
            opt.createSpan({ text: m.name, cls: "nexus-setup-model-id" });
            if (m.details?.parameter_size) {
              opt.createSpan({ text: m.details.parameter_size, cls: "nexus-setup-model-meta" });
            }
            opt.addEventListener("click", () => {
              this.draftModel = m.name;
              if (modelInputEl) modelInputEl.value = m.name;
              drawList();
            });
          }
          if (matches.length > 40) {
            listEl.createDiv({
              text: `Showing 40 of ${matches.length} — refine filter above.`,
              cls: "nexus-muted-copy"
            });
          }
        };

        filterInput.addEventListener("input", () => {
          this.filterText = filterInput.value;
          drawList();
        });
        drawList();
      };

      const resolveEffectiveKey = () => {
        const typed = this.draftApiKey.trim();
        if (typed) return typed;
        if (this.hasStoredKey) {
          return this.plugin.secretVault?.get?.(this.keyName) || this.plugin.store.settings[this.keyName] || "";
        }
        return "";
      };

      const makeDraftClient = () => {
        const cleanBase = normalizeBaseUrl(this.draftBaseUrl, {
          requireLocal: this.requireLocal,
          fallback: this.provider === "openrouter" ? "https://openrouter.ai/api/v1" : ""
        });
        return new OpenAiCompatClient(() => ({
          label: this.draftName || "API",
          baseUrl: cleanBase,
          apiKey: resolveEffectiveKey(),
          model: this.draftModel.trim(),
          requireLocal: this.requireLocal,
          extraHeaders: this.provider === "openrouter"
            ? { "HTTP-Referer": "https://obsidian.md", "X-Title": "Shewiser Nexus" }
            : {}
        }));
      };

      testBtn.addEventListener("click", async () => {
        let client;
        try {
          if (this.apiKeyRequired && !resolveEffectiveKey()) {
            setStatus("Enter your API key first.", "error");
            apiKeyInput.focus();
            return;
          }
          client = makeDraftClient();
        } catch (err) {
          setStatus(err?.message || String(err), "error");
          baseUrlInput.focus();
          return;
        }

        testBtn.disabled = true;
        setStatus("Testing connection & fetching models…", "info");
        try {
          const res = await client.testConnection();
          if (this._closed) return;
          testBtn.disabled = false;
          if (!res.ok) {
            setStatus(res.error || "Connection failed.", "error");
            return;
          }
          this.discoveredModels = res.models || [];
          if (!this.draftModel.trim() && this.discoveredModels.length > 0) {
            this.draftModel = this.discoveredModels[0].name;
            if (modelInputEl) modelInputEl.value = this.draftModel;
          }
          setStatus(`Connected — ${this.discoveredModels.length} model(s) (${res.latencyMs}ms)`, "ok");
          renderModelPicker();
        } catch (err) {
          if (this._closed) return;
          testBtn.disabled = false;
          setStatus(err?.message || String(err), "error");
        }
      });

      const actions = contentEl.createDiv({ cls: "nexus-modal-actions" });
      const cancelBtn = actions.createEl("button", { type: "button", text: "Cancel" });
      cancelBtn.addEventListener("click", () => this.close());

      const saveBtn = actions.createEl("button", { type: "button", text: "Save & Connect", cls: "mod-cta" });

      const saveAndConnect = async () => {
        let cleanBase;
        try {
          cleanBase = normalizeBaseUrl(this.draftBaseUrl, {
            requireLocal: this.requireLocal,
            fallback: this.provider === "openrouter" ? "https://openrouter.ai/api/v1" : ""
          });
        } catch (err) {
          setStatus(err?.message || String(err), "error");
          baseUrlInput.focus();
          return;
        }

        const typedKey = this.draftApiKey.trim();
        const effectiveKey = resolveEffectiveKey();
        const cleanModel = this.draftModel.trim();
        if (this.apiKeyRequired && !effectiveKey) {
          setStatus("API key is required for OpenRouter.", "error");
          apiKeyInput.focus();
          return;
        }
        if (!cleanModel) {
          setStatus("Enter a Model ID (or click Test & Fetch Models to pick one).", "error");
          modelInputEl.focus();
          return;
        }

        const s = this.plugin.store.settings;
        if (typedKey) {
          try {
            if (this.plugin.secretVault?.isSecure?.()) {
              this.plugin.secretVault.set(this.keyName, typedKey);
              s[this.keyName] = "";
            } else {
              s[this.keyName] = typedKey;
            }
          } catch (err) {
            setStatus(err?.message || String(err), "error");
            return;
          }
        }
        if (this.provider === "openrouter") {
          s.openrouterBaseUrl = cleanBase;
          s.openrouterModel = cleanModel;
        } else if (this.provider === "local-openai") {
          s.localOpenAiUrl = cleanBase;
          s.localOpenAiModel = cleanModel;
        } else {
          s.customApiName = this.draftName.trim() || "Custom API";
          s.customApiBaseUrl = cleanBase;
          s.customApiModel = cleanModel;
        }

        if (this.discoveredModels.length > 0 && this.plugin.getActiveProvider() === this.provider) {
          this.plugin.availableModels = this.discoveredModels;
        }
        this.plugin.connectionStatus = "online";
        await this.plugin.persistStore();
        this.plugin.refreshView();
        this._saved = true;
        this.close();

        if (Notice) {
          new Notice(`Saved ${this.provider === "openrouter" ? "OpenRouter" : this.draftName || "API"} (${cleanModel}).`);
        }
        if (typeof this.onSaved === "function") {
          await this.onSaved({ baseUrl: cleanBase, model: cleanModel });
        } else {
          await this.plugin.refreshModels({ silent: true });
        }
      };

      saveBtn.addEventListener("click", saveAndConnect);

      // Focus the first missing field automatically
      setTimeout(() => {
        if (this._closed) return;
        if (!this.draftBaseUrl.trim()) baseUrlInput.focus();
        else if (this.apiKeyRequired && !this.hasStoredKey && !this.draftApiKey.trim()) apiKeyInput.focus();
        else if (!this.draftModel.trim()) modelInputEl.focus();
        else apiKeyInput.focus();
      }, 20);
    }
  };
}

module.exports = {
  getProviderSetupGap,
  createApiSetupModal
};
