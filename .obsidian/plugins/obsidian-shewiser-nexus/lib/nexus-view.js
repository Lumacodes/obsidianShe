"use strict";

const NEXUS_VIEW_TYPE = "shewiser-nexus-view";
const { showNexusMenu, closeActiveNexusMenu } = require("./popup-menu");

/**
 * Splits `<think>...</think>` blocks cleanly (including open streaming `<think>` blocks)
 * so reasoning can collapse without cluttering the final answer.
 */
function splitReasoningSections(raw) {
  const text = String(raw || "");
  const thinkBlocks = [];
  let visible = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    const cleaned = inner.trim();
    if (cleaned) thinkBlocks.push(cleaned);
    return "";
  });

  const openIdx = visible.search(/<think>/i);
  if (openIdx !== -1) {
    const streamingThink = visible.slice(openIdx + 7).trim();
    if (streamingThink) thinkBlocks.push(streamingThink);
    visible = visible.slice(0, openIdx);
  }

  return {
    reasoning: thinkBlocks.join("\n\n"),
    answer: visible.trim()
  };
}

/**
 * Inserts dropped text at the textarea's current cursor or selection range
 * without overwriting unsent content or auto-submitting.
 */
function insertTextAtCursor(textareaEl, droppedText) {
  if (!textareaEl || !droppedText) return false;
  const val = String(textareaEl.value || "");
  const start = typeof textareaEl.selectionStart === "number" ? textareaEl.selectionStart : val.length;
  const end = typeof textareaEl.selectionEnd === "number" ? textareaEl.selectionEnd : start;
  textareaEl.value = val.slice(0, start) + droppedText + val.slice(end);
  const nextPos = start + droppedText.length;
  textareaEl.selectionStart = nextPos;
  textareaEl.selectionEnd = nextPos;
  return true;
}

function createNexusViewClass({ ItemView, MarkdownRenderer, Component, Notice, Menu = null }) {
  return class NexusView extends ItemView {
    constructor(leaf, plugin) {
      super(leaf);
      this.plugin = plugin;
      this.pendingContext = [];
      this.messageComponents = [];
      this.streamRenderTimer = null;
      this.streamingBubble = null;
      this.streamingComp = null;
      this.pendingDeleteConfirm = false;
      this.isRenamingSession = false;
    }

    getViewType() {
      return NEXUS_VIEW_TYPE;
    }

    getDisplayText() {
      return "Shewiser Nexus";
    }

    getIcon() {
      return "sparkles";
    }

    async onOpen() {
      this.render();
      this.plugin.refreshModels({ silent: true }).then(() => this.updateStatusUI());
    }

    async onClose() {
      closeActiveNexusMenu();
      this.unloadMessageComponents();
      this._unloadStreamingComp();
      clearTimeout(this.streamRenderTimer);
    }

    unloadMessageComponents() {
      for (const c of this.messageComponents) {
        try { c.unload(); } catch {}
      }
      this.messageComponents = [];
    }

    _unloadStreamingComp() {
      if (this.streamingComp) {
        try { this.streamingComp.unload(); } catch {}
        this.streamingComp = null;
      }
    }

    addContextItem(item) {
      if (!item || !item.id) return;
      const idx = this.pendingContext.findIndex((x) => x.id === item.id);
      if (idx !== -1) {
        this.pendingContext[idx] = item;
      } else {
        this.pendingContext.push(item);
      }
      this.renderContextBar();
    }

    removeContextItem(id) {
      this.pendingContext = this.pendingContext.filter((x) => x.id !== id);
      this.renderContextBar();
    }

    clearContext() {
      this.pendingContext = [];
      this.renderContextBar();
    }

    setPromptDraft(text) {
      if (this.inputEl) {
        this.inputEl.value = text;
        this.inputEl.focus();
      }
    }

    updateStatusUI() {
      if (!this.statusDotEl || !this.statusLabelEl || !this.modelSelectBtn) return;
      const status = this.plugin.connectionStatus;
      this.statusDotEl.className = `nexus-status-dot is-${this.plugin.isGenerating ? "generating" : status}`;
      this.statusLabelEl.textContent = this.plugin.isGenerating
        ? "generating"
        : status === "setup"
        ? "setup"
        : status === "offline"
        ? "offline"
        : status === "checking"
        ? "checking"
        : this.plugin.isModelLoaded
        ? "warm"
        : "idle";

      const provider = this.plugin.getActiveProvider ? this.plugin.getActiveProvider() : (this.plugin.isAntigravity() ? "antigravity" : "ollama");
      const meta = this.plugin.getProviderMeta ? this.plugin.getProviderMeta(provider) : { label: provider, shortLabel: provider, isLocal: provider === "ollama", isRemoteApi: false };
      const isAgy = provider === "antigravity";
      const isOllama = provider === "ollama";
      const current = this.plugin.getActiveModelName() || (status === "setup" ? "Setup API…" : "No model");
      const matchObj = (this.plugin.availableModels || []).find((m) => m.name === current);
      const displayLabel = matchObj?.displayName || current;
      const labelEl = this.modelSelectBtn.querySelector(".nexus-picker-label");
      if (labelEl) {
        labelEl.textContent = displayLabel;
        this.modelSelectBtn.title = `${meta.label} model: ${displayLabel} (click to switch)`;
      }

      if (this.restBtn) {
        const activeLoad = Boolean(this.plugin.isGenerating || this.plugin.isModelLoaded);
        this.restBtn.classList.toggle("is-warm", activeLoad);
        this.restBtn.textContent = isAgy ? "Reset" : isOllama ? "Sleep" : "Stop";
        this.restBtn.title = isAgy
          ? activeLoad
            ? "Stop & reset warm Antigravity session"
            : "No warm Antigravity session active"
          : isOllama
          ? activeLoad
            ? "Stop AI & unload Ollama model from RAM/CPU immediately"
            : "Unload Ollama model from RAM/CPU (already idle)"
          : "Stop active generation";
      }

      if (this.providerBadgeEl) {
        const keepLabel = this.plugin.store.settings.keepAlive || "2m";
        const effort = this.plugin.store.settings.agyEffort || "low";
        this.providerBadgeEl.textContent = isAgy
          ? `agy · ${effort}`
          : isOllama
          ? `local · ${keepLabel === "0" ? "instant unload" : `${keepLabel} keep`}`
          : provider === "local-openai"
          ? "local-api"
          : provider === "openrouter"
          ? "openrouter"
          : meta.shortLabel;
        this.providerBadgeEl.classList.toggle("is-agy", isAgy);
        this.providerBadgeEl.classList.toggle("is-api", Boolean(meta.isRemoteApi));
        this.providerBadgeEl.classList.toggle("is-local-api", provider === "local-openai");
        this.providerBadgeEl.title = `${meta.label} — click to switch AI provider`;
      }

      if (this.sendBtn && this.stopBtn) {
        this.sendBtn.style.display = this.plugin.isGenerating ? "none" : "inline-flex";
        this.stopBtn.style.display = this.plugin.isGenerating ? "inline-flex" : "none";
      }
    }

    openProviderMenu(anchorEl) {
      const activeProvider = this.plugin.getActiveProvider ? this.plugin.getActiveProvider() : "antigravity";
      const providers = this.plugin.getProviderList ? this.plugin.getProviderList() : [];
      const items = providers.map((p) => ({
        title: p.label,
        checked: p.id === activeProvider,
        onClick: async () => {
          await this.plugin.switchProvider(p.id);
        }
      }));
      showNexusMenu({ anchorEl, items });
    }

    openModelMenu(anchorEl) {
      const models = this.plugin.availableModels || [];
      const activeProvider = this.plugin.getActiveProvider ? this.plugin.getActiveProvider() : "antigravity";
      const meta = this.plugin.getProviderMeta ? this.plugin.getProviderMeta(activeProvider) : { label: activeProvider };
      const current = this.plugin.getActiveModelName();
      const sortedModels = [...models];
      if (current) {
        sortedModels.sort((a, b) => (a.name === current ? -1 : b.name === current ? 1 : 0));
      }
      const capped = sortedModels.slice(0, 40);
      const providers = this.plugin.getProviderList ? this.plugin.getProviderList() : [];
      const isApi = this.plugin.isOpenAiCompat ? this.plugin.isOpenAiCompat() : false;
      const items = [
        ...(isApi
          ? [
              {
                title: "Configure API key & model…",
                onClick: () => this.plugin.openApiSetupModal?.({ provider: activeProvider })
              },
              { type: "separator" }
            ]
          : []),
        ...providers
          .filter((p) => p.id !== activeProvider)
          .map((p) => ({
            title: `Switch to ${p.label}`,
            onClick: async () => {
              await this.plugin.switchProvider(p.id);
            }
          })),
        { type: "separator" },
        ...(!capped.length
          ? [{ title: current || `No ${meta.label} models (Settings or Refresh ↻)`, disabled: true }]
          : capped.map((m) => ({
              title: m.displayName || m.name,
              meta: m.displayName !== m.name ? "" : (m.details?.parameter_size || ""),
              checked: m.name === current,
              onClick: async () => {
                await this.plugin.setActiveModelName(m.name);
                new Notice(`Switched model to ${m.displayName || m.name}`);
              }
            }))),
        ...(models.length > 40
          ? [{ title: `… ${models.length - 40} more (use Cmd+P → Switch AI model)`, disabled: true }]
          : [])
      ];
      showNexusMenu({ anchorEl, items });
    }

    openSessionMenu(anchorEl) {
      const activeConv = this.plugin.store.getActiveConversation();
      const items = [
        ...this.plugin.store.conversations.map((c) => ({
          title: c.title,
          meta: `${c.messages.length}`,
          checked: c.id === activeConv.id,
          onClick: async () => {
            if (this.plugin.isGenerating) this.plugin.stopGeneration();
            this.plugin.agyClient?.shutdownWarmSession?.();
            this.pendingDeleteConfirm = false;
            this.isRenamingSession = false;
            this.plugin.store.switchConversation(c.id);
            await this.plugin.persistStore();
            this.render();
          }
        })),
        { type: "separator" },
        {
          title: "+ New session",
          onClick: async () => {
            if (this.plugin.isGenerating) this.plugin.stopGeneration();
            this.plugin.agyClient?.shutdownWarmSession?.();
            this.plugin.store.newConversation();
            await this.plugin.persistStore();
            this.render();
          }
        },
        {
          title: "Delete active session",
          danger: true,
          onClick: async () => {
            if (activeConv.messages.length === 0) {
              if (this.plugin.isGenerating) this.plugin.stopGeneration();
              this.plugin.agyClient?.shutdownWarmSession?.();
              this.plugin.store.deleteConversation(activeConv.id);
              await this.plugin.persistStore();
              this.render();
              new Notice("Session removed.");
            } else {
              this.pendingDeleteConfirm = true;
              this.renderSessionBar();
            }
          }
        }
      ];
      showNexusMenu({ anchorEl, items });
    }

    attachCustomContextMenu(root) {
      root.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();

        const isComposer = Boolean(this.inputEl && (ev.target === this.inputEl || this.inputEl.contains(ev.target)));
        if (isComposer) {
          const el = this.inputEl;
          const start = typeof el.selectionStart === "number" ? el.selectionStart : 0;
          const end = typeof el.selectionEnd === "number" ? el.selectionEnd : 0;
          const selected = el.value.slice(start, end);
          const items = [];

          if (selected) {
            items.push({
              title: "Cut",
              onClick: async () => {
                await navigator.clipboard.writeText(selected);
                el.value = el.value.slice(0, start) + el.value.slice(end);
                el.selectionStart = el.selectionEnd = start;
                el.dispatchEvent(new Event("input"));
              }
            });
            items.push({
              title: "Copy",
              onClick: async () => {
                await navigator.clipboard.writeText(selected);
              }
            });
          }

          items.push({
            title: "Paste",
            onClick: async () => {
              try {
                const clip = await navigator.clipboard.readText();
                if (clip) {
                  insertTextAtCursor(el, clip);
                  el.dispatchEvent(new Event("input"));
                  el.focus();
                }
              } catch {
                new Notice("Clipboard read blocked; press Cmd+V.");
              }
            }
          });
          items.push({
            title: "Select All",
            onClick: () => {
              el.focus();
              el.select();
            }
          });
          if (el.value.trim()) {
            items.push({ type: "separator" });
            items.push({
              title: "Clear Composer",
              danger: true,
              onClick: async () => {
                el.value = "";
                const convId = this.plugin.store.getActiveConversation().id;
                this.plugin.store.setDraft(convId, "", Date.now());
                await this.plugin.persistStore();
              }
            });
          }
          showNexusMenu({ event: ev, items });
          return;
        }

        const msgCard = ev.target?.closest?.(".nexus-msg");
        const selText = window.getSelection?.()?.toString?.() || "";
        const msgObj = msgCard?._nexusMsg || null;
        const items = [];

        if (selText.trim()) {
          items.push({
            title: "Copy selected text",
            onClick: async () => {
              await navigator.clipboard.writeText(selText);
              new Notice("Copied selection.");
            }
          });
          items.push({
            title: "Ask Nexus about selection",
            onClick: () => {
              this.setPromptDraft(`Explain / elaborate on this excerpt:\n> ${selText.trim().slice(0, 600)}\n\n`);
            }
          });
          items.push({
            title: "Insert selection into active note",
            onClick: () => {
              this.plugin.openApplyPreviewForText(selText, "Insert Chat Excerpt");
            }
          });
          items.push({ type: "separator" });
        }

        if (msgObj) {
          const cleanAnswer =
            msgObj.role === "assistant"
              ? splitReasoningSections(msgObj.content).answer || msgObj.content
              : msgObj.content;

          items.push({
            title: "Copy full message",
            onClick: async () => {
              await navigator.clipboard.writeText(cleanAnswer);
              new Notice("Copied message.");
            }
          });
          if (msgObj.pendingPatch?.targetPath) {
            items.push({
              title: msgObj.pendingPatch.changed ? "Preview & Apply Diff" : "Open Diff Editor",
              onClick: () => this.plugin.openPendingPatchModal(msgObj.pendingPatch)
            });
          }
          items.push({
            title: "Insert into active note (Preview)",
            onClick: () => {
              this.plugin.openApplyPreviewForText(cleanAnswer, "Insert AI Output");
            }
          });
          items.push({
            title: "Create note from message",
            onClick: () => {
              this.plugin.openCreateNoteModal(cleanAnswer);
            }
          });
          items.push({ type: "separator" });
        }

        items.push({
          title: "+ New session",
          onClick: async () => {
            if (this.plugin.isGenerating) this.plugin.stopGeneration();
            this.plugin.store.newConversation();
            await this.plugin.persistStore();
            this.render();
          }
        });
        items.push({
          title: "Clear active session",
          onClick: async () => {
            if (this.plugin.isGenerating) this.plugin.stopGeneration();
            this.plugin.store.clearActiveConversation();
            await this.plugin.persistStore();
            this.renderSessionBar();
            this.renderMessages();
          }
        });
        items.push({
          title: "Stop & Sleep AI (Free CPU)",
          onClick: () => this.plugin.restOllamaModel()
        });

        showNexusMenu({ event: ev, items });
      });
    }

    render() {
      const root = this.containerEl.children[1];
      root.empty();
      root.addClass("nexus-sidebar-root");
      if (!this._contextMenuBound) {
        this._contextMenuBound = true;
        this.attachCustomContextMenu(root);
      }

      // Row 1: Quiet Status & Model Header
      const header = root.createDiv({ cls: "nexus-header" });
      const titleWrap = header.createDiv({ cls: "nexus-title-wrap" });
      this.statusDotEl = titleWrap.createSpan({ cls: "nexus-status-dot" });
      titleWrap.createSpan({ text: "nexus", cls: "nexus-title" });
      this.statusLabelEl = titleWrap.createSpan({ cls: "nexus-status-label" });

      const headerActions = header.createDiv({ cls: "nexus-header-actions" });
      this.modelSelectBtn = headerActions.createEl("button", {
        type: "button",
        cls: "nexus-picker-btn nexus-model-select"
      });
      this.modelSelectBtn.createSpan({ text: this.plugin.store.settings.model || "No model", cls: "nexus-picker-label" });
      this.modelSelectBtn.createSpan({ text: "▾", cls: "nexus-picker-caret" });
      this.modelSelectBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openModelMenu(this.modelSelectBtn);
      });

      this.restBtn = headerActions.createEl("button", {
        text: "Sleep",
        cls: "nexus-icon-btn nexus-rest-btn",
        attr: { title: "Stop AI & unload Ollama model from RAM/CPU" }
      });
      this.restBtn.addEventListener("click", async () => {
        await this.plugin.restOllamaModel();
      });

      const reconnectBtn = headerActions.createEl("button", {
        text: "↻",
        cls: "nexus-icon-btn",
        attr: { title: "Refresh Ollama models & status" }
      });
      reconnectBtn.addEventListener("click", async () => {
        await this.plugin.refreshModels();
        this.updateStatusUI();
      });

      const inspectBtn = headerActions.createEl("button", {
        text: "◈",
        cls: "nexus-icon-btn",
        attr: { title: "Memory, Decisions & Session Inspector" }
      });
      inspectBtn.addEventListener("click", () => this.plugin.openIntelligenceInspector());

      // Row 2: Session Switcher & Management Bar
      this.convBarEl = root.createDiv({ cls: "nexus-conv-bar" });
      this.renderSessionBar();

      // Row 3: Slim Continuity Strip (hidden when nothing pending)
      this.continuityEl = root.createDiv({ cls: "nexus-continuity-bar" });
      this.renderContinuityBar();

      // Row 4: Messages Stream
      this.messagesEl = root.createDiv({ cls: "nexus-messages" });
      this.renderMessages();

      // Row 5: Minimal Context Strip + Input Dock
      this.contextWrapEl = root.createDiv({ cls: "nexus-context-wrap" });
      this.renderContextBar();

      const dock = root.createDiv({ cls: "nexus-input-dock" });
      const skillPopup = dock.createDiv({ cls: "nexus-skill-popup" });
      let skillSelectedIdx = 0;
      let filteredSkills = [];

      const closeSkillPopup = () => {
        skillPopup.removeClass("is-open");
        skillPopup.empty();
        filteredSkills = [];
        skillSelectedIdx = 0;
      };

      const pickSkill = (skill) => {
        if (!skill || !this.inputEl) return;
        const val = this.inputEl.value;
        const spaceIdx = val.search(/\s/);
        const tail = spaceIdx === -1 ? "" : val.slice(spaceIdx);
        this.inputEl.value = `/${skill.slug}${tail || " "}`;
        this.inputEl.focus();
        closeSkillPopup();
      };

      const updateSkillPopup = () => {
        const val = this.inputEl?.value || "";
        const m = val.match(/^\/([a-z0-9_-]*)$/i);
        if (!m) {
          closeSkillPopup();
          return;
        }
        const q = m[1].toLowerCase();
        filteredSkills = (this.plugin.skills || []).filter(
          (s) => s.slug.includes(q) || s.name.toLowerCase().includes(q)
        );
        if (!filteredSkills.length) {
          closeSkillPopup();
          return;
        }
        skillSelectedIdx = Math.min(skillSelectedIdx, filteredSkills.length - 1);
        skillPopup.empty();
        filteredSkills.forEach((s, i) => {
          const btn = skillPopup.createEl("button", {
            cls: `nexus-skill-item ${i === skillSelectedIdx ? "is-selected" : ""}`
          });
          btn.createSpan({ text: `/${s.slug}`, cls: "nexus-skill-slug" });
          btn.createSpan({ text: s.description || s.name, cls: "nexus-skill-desc" });
          btn.createSpan({ text: s.source === "vault" ? "md" : "core", cls: "nexus-skill-badge" });
          btn.addEventListener("mousedown", (e) => {
            e.preventDefault();
            pickSkill(s);
          });
        });
        skillPopup.addClass("is-open");
      };

      this.inputEl = dock.createEl("textarea", {
        cls: "nexus-input",
        attr: {
          placeholder: "Ask Nexus, type / for skills, or say 'edit this file…'",
          rows: "2"
        }
      });
      const activeConv = this.plugin.store.getActiveConversation();
      this.inputEl.value = this.plugin.store.getDraft(activeConv.id);
      let lastDraft = this.inputEl.value;
      let draftTimer = null;
      this.inputEl.addEventListener("input", () => {
        updateSkillPopup();
        const val = this.inputEl.value;
        if (val === lastDraft) return;
        lastDraft = val;
        const convId = this.plugin.store.getActiveConversation().id;
        this.plugin.store.setDraft(convId, val, Date.now());
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
          this.plugin.persistStore();
        }, 600);
      });

      this.inputEl.addEventListener("keydown", (e) => {
        if (skillPopup.hasClass("is-open") && filteredSkills.length > 0) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            skillSelectedIdx = (skillSelectedIdx + 1) % filteredSkills.length;
            updateSkillPopup();
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            skillSelectedIdx = (skillSelectedIdx - 1 + filteredSkills.length) % filteredSkills.length;
            updateSkillPopup();
            return;
          }
          if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
            e.preventDefault();
            pickSkill(filteredSkills[skillSelectedIdx]);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            closeSkillPopup();
            return;
          }
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          this.handleSend();
        } else if (e.key === "Escape" && this.plugin.isGenerating) {
          e.preventDefault();
          this.plugin.stopGeneration();
        }
      });

      // Universal macOS drag-and-drop destination on Nexus composer
      const clearDropHighlight = () => this.inputEl?.classList.remove("is-drop-over");
      this.inputEl.addEventListener("dragover", (e) => {
        const dt = e.dataTransfer;
        if (!dt) return;
        const hasText = dt.types?.includes("text/plain") || dt.types?.includes("Text");
        if (hasText) {
          e.preventDefault();
          dt.dropEffect = "copy";
          this.inputEl.classList.add("is-drop-over");
        } else if (dt.types?.includes("Files")) {
          e.preventDefault();
          dt.dropEffect = "none";
        }
      });
      this.inputEl.addEventListener("dragleave", (e) => {
        if (!this.inputEl.contains(e.relatedTarget)) {
          clearDropHighlight();
        }
      });
      this.inputEl.addEventListener("drop", (e) => {
        clearDropHighlight();
        const dt = e.dataTransfer;
        if (!dt) return;
        const text = dt.getData("text/plain") || dt.getData("Text");
        if (text) {
          e.preventDefault();
          e.stopPropagation();
          insertTextAtCursor(this.inputEl, text);
          this.inputEl.focus();
          return;
        }
        if (dt.files && dt.files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          new Notice("File drops into composer are not supported. Use + Note or + Search.");
        }
      });

      const controls = dock.createDiv({ cls: "nexus-input-controls" });
      this.providerBadgeEl = controls.createEl("button", {
        type: "button",
        text: this.plugin.getProviderMeta ? this.plugin.getProviderMeta().shortLabel : "agy",
        cls: "nexus-local-badge nexus-provider-badge"
      });
      this.providerBadgeEl.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openProviderMenu(this.providerBadgeEl);
      });

      const btnGroup = controls.createDiv({ cls: "nexus-btn-group" });
      this.stopBtn = btnGroup.createEl("button", { text: "Stop", cls: "nexus-btn nexus-btn-stop" });
      this.stopBtn.addEventListener("click", () => this.plugin.stopGeneration());

      this.sendBtn = btnGroup.createEl("button", { text: "Send", cls: "nexus-btn nexus-btn-send" });
      this.sendBtn.addEventListener("click", () => this.handleSend());

      this.updateStatusUI();
    }

    renderSessionBar() {
      if (!this.convBarEl) return;
      this.convBarEl.empty();

      const activeConv = this.plugin.store.getActiveConversation();

      if (this.pendingDeleteConfirm) {
        const bar = this.convBarEl.createDiv({ cls: "nexus-conv-confirm" });
        bar.createSpan({
          text: `Delete "${activeConv.title.slice(0, 22)}"?`,
          cls: "nexus-conv-confirm-text"
        });
        const yesBtn = bar.createEl("button", { text: "Delete", cls: "nexus-icon-btn nexus-btn-danger" });
        yesBtn.addEventListener("click", async () => {
          this.pendingDeleteConfirm = false;
          if (this.plugin.isGenerating) this.plugin.stopGeneration();
          this.plugin.agyClient?.shutdownWarmSession?.();
          this.plugin.store.deleteConversation(activeConv.id);
          await this.plugin.persistStore();
          this.render();
          new Notice("Session deleted.");
        });
        const noBtn = bar.createEl("button", { text: "Cancel", cls: "nexus-icon-btn" });
        noBtn.addEventListener("click", () => {
          this.pendingDeleteConfirm = false;
          this.renderSessionBar();
        });
        return;
      }

      if (this.isRenamingSession) {
        const renameRow = this.convBarEl.createDiv({ cls: "nexus-conv-row" });
        const input = renameRow.createEl("input", {
          type: "text",
          cls: "nexus-conv-rename-input",
          value: activeConv.title
        });
        const saveRename = async () => {
          this.isRenamingSession = false;
          if (this.plugin.store.renameConversation(activeConv.id, input.value)) {
            await this.plugin.persistStore();
          }
          this.renderSessionBar();
        };
        const okBtn = renameRow.createEl("button", { text: "✓", cls: "nexus-icon-btn", attr: { title: "Save session name" } });
        okBtn.addEventListener("click", saveRename);
        const cancelBtn = renameRow.createEl("button", { text: "×", cls: "nexus-icon-btn", attr: { title: "Cancel rename" } });
        cancelBtn.addEventListener("click", () => {
          this.isRenamingSession = false;
          this.renderSessionBar();
        });
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            saveRename();
          } else if (e.key === "Escape") {
            this.isRenamingSession = false;
            this.renderSessionBar();
          }
        });
        setTimeout(() => { input.focus(); input.select(); }, 10);
        return;
      }

      const row = this.convBarEl.createDiv({ cls: "nexus-conv-row" });
      this.convSelectBtn = row.createEl("button", {
        type: "button",
        cls: "nexus-picker-btn nexus-conv-select",
        attr: { title: "Switch conversation session" }
      });
      this.convSelectBtn.createSpan({
        text: `${activeConv.title} (${activeConv.messages.length})`,
        cls: "nexus-picker-label"
      });
      this.convSelectBtn.createSpan({ text: "▾", cls: "nexus-picker-caret" });
      this.convSelectBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openSessionMenu(this.convSelectBtn);
      });

      const newBtn = row.createEl("button", { text: "+", cls: "nexus-icon-btn", attr: { title: "New session" } });
      newBtn.addEventListener("click", async () => {
        if (this.plugin.isGenerating) this.plugin.stopGeneration();
        if (activeConv.messages.length === 0 && !this.inputEl?.value?.trim()) {
          this.inputEl?.focus();
          return;
        }
        this.plugin.agyClient?.shutdownWarmSession?.();
        this.plugin.store.newConversation();
        await this.plugin.persistStore();
        this.render();
      });

      const renameBtn = row.createEl("button", { text: "✎", cls: "nexus-icon-btn", attr: { title: "Rename active session" } });
      renameBtn.addEventListener("click", () => {
        this.isRenamingSession = true;
        this.renderSessionBar();
      });

      const delBtn = row.createEl("button", { text: "✕", cls: "nexus-icon-btn", attr: { title: "Delete active session" } });
      delBtn.addEventListener("click", async () => {
        if (activeConv.messages.length === 0) {
          if (this.plugin.isGenerating) this.plugin.stopGeneration();
          this.plugin.agyClient?.shutdownWarmSession?.();
          this.plugin.store.deleteConversation(activeConv.id);
          await this.plugin.persistStore();
          this.render();
          new Notice("Session removed.");
          return;
        }
        this.pendingDeleteConfirm = true;
        this.renderSessionBar();
      });

      const clearBtn = row.createEl("button", { text: "⌫", cls: "nexus-icon-btn", attr: { title: "Clear messages in current session" } });
      clearBtn.addEventListener("click", async () => {
        if (this.plugin.isGenerating) this.plugin.stopGeneration();
        this.plugin.agyClient?.shutdownWarmSession?.();
        this.plugin.store.clearActiveConversation();
        await this.plugin.persistStore();
        this.renderSessionBar();
        this.renderMessages();
      });

      const thinkBtn = row.createEl("button", {
        text: "Think",
        cls: `nexus-icon-btn nexus-think-toggle ${this.plugin.store.settings.enableThinking ? "is-on" : ""}`,
        attr: { title: "Toggle model reasoning trace (off = fast replies on CPU)" }
      });
      thinkBtn.addEventListener("click", async () => {
        this.plugin.store.settings.enableThinking = !this.plugin.store.settings.enableThinking;
        thinkBtn.classList.toggle("is-on", this.plugin.store.settings.enableThinking);
        await this.plugin.persistStore();
      });
    }

    renderContextBar() {
      if (!this.contextWrapEl) return;
      this.contextWrapEl.empty();

      const addRow = this.contextWrapEl.createDiv({ cls: "nexus-context-actions" });

      const addNoteBtn = addRow.createEl("button", { text: "+ Note", cls: "nexus-ctx-link" });
      addNoteBtn.addEventListener("click", () => this.plugin.attachActiveNoteToContext());

      const addSelBtn = addRow.createEl("button", { text: "+ Selection", cls: "nexus-ctx-link" });
      addSelBtn.addEventListener("click", () => this.plugin.attachSelectionToContext());

      const addLinkedBtn = addRow.createEl("button", { text: "+ Linked", cls: "nexus-ctx-link" });
      addLinkedBtn.addEventListener("click", () => this.plugin.attachLinkedNotesToContext());

      const addSearchBtn = addRow.createEl("button", { text: "+ Search", cls: "nexus-ctx-link" });
      addSearchBtn.addEventListener("click", () => this.plugin.attachVaultSearchForQuery(this.inputEl?.value || ""));

      if (this.pendingContext.length > 0) {
        const totalTok = this.pendingContext.reduce((acc, x) => acc + Math.ceil((x.content?.length || 0) / 3.5), 0);
        const chips = this.contextWrapEl.createDiv({ cls: "nexus-context-chips" });
        for (const item of this.pendingContext) {
          const chip = chips.createSpan({ cls: "nexus-chip" });
          const icon = item.kind === "selection" ? "✂" : item.kind === "backlink" ? "↩" : item.kind === "linked" ? "↗" : "▤";
          const detail = item.heading ? `${item.title} § ${item.heading}` : item.title;
          chip.createSpan({
            text: `${icon} ${detail} (${item.chars}c)`,
            cls: "nexus-chip-text",
            attr: { title: `${item.kind} · ${item.path}${item.score ? ` · score ${item.score}` : ""}` }
          });
          const rm = chip.createEl("button", { text: "×", cls: "nexus-chip-rm", attr: { title: "Remove context before sending" } });
          rm.addEventListener("click", () => this.removeContextItem(item.id));
        }
        chips.createSpan({
          text: `~${totalTok} tok`,
          cls: "nexus-context-budget"
        });
      }
    }

    renderMessages() {
      if (!this.messagesEl) return;
      this.unloadMessageComponents();
      this.messagesEl.empty();
      this.streamingBubble = null;

      const conv = this.plugin.store.getActiveConversation();
      if (!conv.messages.length) {
        const indexedCount = this.plugin.retriever?.index?.size?.() || 0;
        const empty = this.messagesEl.createDiv({ cls: "nexus-empty" });
        const pId = this.plugin.getActiveProvider ? this.plugin.getActiveProvider() : "antigravity";
        const meta = this.plugin.getProviderMeta ? this.plugin.getProviderMeta(pId) : { label: pId, shortLabel: pId, isRemoteApi: false };
        const heroLabel = pId === "antigravity"
          ? "n e x u s  ·  a g y"
          : pId === "openrouter"
          ? "n e x u s  ·  o p e n r o u t e r"
          : meta.isRemoteApi
          ? "n e x u s  ·  a p i"
          : "n e x u s  ·  l o c a l";
        empty.createEl("div", {
          text: heroLabel,
          cls: "nexus-empty-hero"
        });
        empty.createEl("p", {
          text: pId === "antigravity"
            ? `${indexedCount} notes indexed · Powered by Antigravity CLI with vault, web, and coding tools.`
            : this.plugin.connectionStatus === "setup"
            ? `${meta.label} needs your API key or model ID before chatting. Vault/ remains locked & excluded.`
            : pId === "openrouter"
            ? `${indexedCount} notes indexed · Connected via OpenRouter API (Vault/ remains locked & excluded).`
            : meta.isRemoteApi
            ? `${indexedCount} notes indexed · Connected via ${meta.label} API (Vault/ remains locked & excluded).`
            : indexedCount === 0
            ? `Ready locally via ${meta.label}. Open any note to edit or attach context below.`
            : `${indexedCount} notes indexed locally · Running on ${meta.label}.`
        });
        if (this.plugin.connectionStatus === "setup" && this.plugin.openApiSetupModal) {
          const setupBtn = empty.createEl("button", {
            type: "button",
            text: `Configure ${meta.label}`,
            cls: "nexus-btn nexus-btn-send"
          });
          setupBtn.style.marginTop = "10px";
          setupBtn.addEventListener("click", () => {
            const gap = this.plugin.getProviderSetupGap?.(pId, this.plugin.store.settings, this.plugin.secretVault);
            this.plugin.openApiSetupModal({ provider: pId, reason: gap?.reason || "" });
          });
        }
        return;
      }

      conv.messages.forEach((msg, idx) => {
        const isLastAssistant = msg.role === "assistant" && idx === conv.messages.length - 1;
        this.appendMessageElement(msg, isLastAssistant);
      });
      this.scrollToBottom();
    }

    appendMessageElement(msg, isLastAssistant = false) {
      const card = this.messagesEl.createDiv({
        cls: `nexus-msg is-${msg.role}${isLastAssistant ? " is-latest" : ""}`
      });
      card._nexusMsg = msg;
      const meta = card.createDiv({ cls: "nexus-msg-meta" });
      meta.createSpan({ text: msg.role === "user" ? "you" : msg.model || "ollama", cls: "nexus-msg-role" });

      const metaRight = meta.createDiv({ cls: "nexus-msg-meta-right" });
      if (msg.status === "interrupted" || msg.aborted) {
        metaRight.createSpan({ text: "interrupted", cls: "nexus-msg-interrupted" });
      }
      if (msg.contextSources?.length) {
        metaRight.createSpan({
          text: `${msg.contextSources.length} src`,
          cls: "nexus-msg-context",
          attr: { title: `Sources: ${msg.contextSources.join(", ")}` }
        });
      }

      const body = card.createDiv({ cls: "nexus-msg-body" });
      this.renderMarkdownInto(body, msg.content, msg.role === "assistant");

      if (msg.error) {
        const errEl = card.createDiv({ cls: "nexus-msg-error" });
        errEl.createSpan({ text: msg.error });
        const canConfigure = Boolean(msg.needsApiSetup || (this.plugin.isOpenAiCompat?.() && /API key|Base URL|401|not found/i.test(msg.error)));
        if (canConfigure && this.plugin.openApiSetupModal) {
          const cfgBtn = errEl.createEl("button", { text: "Configure API & Model", cls: "nexus-mini-btn is-primary" });
          cfgBtn.addEventListener("click", () => {
            this.plugin.openApiSetupModal({
              provider: this.plugin.getActiveProvider(),
              reason: msg.error
            });
          });
        }
        const retryBtn = errEl.createEl("button", { text: "Retry", cls: "nexus-mini-btn" });
        retryBtn.addEventListener("click", () => this.plugin.regenerateLastResponse());
      }

      if (msg.role === "assistant") {
        const actions = card.createDiv({
          cls: `nexus-msg-actions${msg.pendingPatch?.changed ? " has-primary" : ""}`
        });
        const cleanAnswer = splitReasoningSections(msg.content).answer || msg.content;

        if (msg.pendingPatch?.targetPath) {
          const patchName = msg.pendingPatch.targetPath.split("/").pop() || msg.pendingPatch.targetPath;
          const patchBtn = actions.createEl("button", {
            text: msg.pendingPatch.changed ? `Preview & Apply → ${patchName}` : `Open Diff → ${patchName}`,
            cls: msg.pendingPatch.changed ? "nexus-mini-btn is-primary" : "nexus-mini-btn"
          });
          patchBtn.addEventListener("click", () => {
            this.plugin.openPendingPatchModal(msg.pendingPatch);
          });
        }

        if (msg.pendingNewNote?.suggestedPath) {
          const noteName = msg.pendingNewNote.suggestedPath.split("/").pop() || msg.pendingNewNote.suggestedPath;
          const createBtn = actions.createEl("button", {
            text: `Preview & Create ${noteName}`,
            cls: "nexus-mini-btn is-primary"
          });
          createBtn.addEventListener("click", () => {
            this.plugin.openCreateNoteModal(msg.pendingNewNote.content, msg.pendingNewNote.suggestedPath);
          });
        }

        const copyBtn = actions.createEl("button", { text: "Copy", cls: "nexus-mini-btn" });
        copyBtn.addEventListener("click", async () => {
          await navigator.clipboard.writeText(cleanAnswer);
          new Notice("Copied response.");
        });

        const insertBtn = actions.createEl("button", { text: "Insert", cls: "nexus-mini-btn" });
        insertBtn.addEventListener("click", () => {
          this.plugin.openApplyPreviewForText(cleanAnswer, "Insert AI Output");
        });

        const dailyBtn = actions.createEl("button", {
          text: msg.dailyTargetHint ? `→ Daily (${msg.dailyTargetHint})` : "→ Daily",
          cls: "nexus-mini-btn"
        });
        dailyBtn.addEventListener("click", () => {
          this.plugin.openDailyNoteInsertWorkflow(cleanAnswer, msg.dailyTargetHint || "tasks");
        });

        const noteBtn = actions.createEl("button", { text: "+ Note", cls: "nexus-mini-btn" });
        noteBtn.addEventListener("click", () => {
          this.plugin.openCreateNoteModal(cleanAnswer);
        });

        if (isLastAssistant) {
          const regenBtn = actions.createEl("button", { text: "Retry", cls: "nexus-mini-btn" });
          regenBtn.addEventListener("click", () => this.plugin.regenerateLastResponse());
        }
      }

      return body;
    }

    renderMarkdownInto(container, markdownText, isAssistant = false, reuseComp = null) {
      let comp = reuseComp;
      if (!comp) {
        comp = new Component();
        comp.load();
        this.messageComponents.push(comp);
      }
      container.empty();

      if (isAssistant) {
        const { reasoning, answer } = splitReasoningSections(markdownText);
        if (reasoning) {
          const details = container.createEl("details", { cls: "nexus-thinking" });
          details.createEl("summary", { text: "Reasoning" });
          const rBody = details.createDiv({ cls: "nexus-thinking-body" });
          MarkdownRenderer.render(this.app, reasoning, rBody, "", comp);
        }
        const ansEl = container.createDiv({ cls: "nexus-answer-body" });
        MarkdownRenderer.render(this.app, answer || (reasoning ? "" : "…"), ansEl, "", comp);
        this.attachCodeCopyButtons(ansEl);
      } else {
        MarkdownRenderer.render(this.app, markdownText, container, "", comp);
      }
    }

    attachCodeCopyButtons(container) {
      const pres = container.querySelectorAll("pre");
      for (const pre of pres) {
        if (pre.querySelector(".nexus-code-copy")) continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "nexus-code-copy";
        btn.textContent = "Copy";
        btn.addEventListener("click", async () => {
          const code = pre.querySelector("code")?.innerText || pre.innerText || "";
          await navigator.clipboard.writeText(code);
          btn.textContent = "Copied";
          setTimeout(() => (btn.textContent = "Copy"), 1200);
        });
        pre.appendChild(btn);
      }
    }

    startStreamingBubble(modelName) {
      this._unloadStreamingComp();
      this.streamingComp = new Component();
      this.streamingComp.load();

      const card = this.messagesEl.createDiv({ cls: "nexus-msg is-assistant is-streaming" });
      const meta = card.createDiv({ cls: "nexus-msg-meta" });
      meta.createSpan({ text: modelName || "ollama", cls: "nexus-msg-role" });
      meta.createSpan({ text: "streaming…", cls: "nexus-msg-streaming-tag" });
      const body = card.createDiv({ cls: "nexus-msg-body" });
      body.createSpan({ text: "●", cls: "nexus-streaming-pulse" });
      this.streamingBubble = { card, body, latest: "" };
      this.scrollToBottom();
    }

    updateStreamingBubble(fullText) {
      if (!this.streamingBubble) return;
      this.streamingBubble.latest = fullText;
      if (this.streamRenderTimer) return;
      this.streamRenderTimer = setTimeout(() => {
        this.streamRenderTimer = null;
        if (!this.streamingBubble) return;
        this.renderMarkdownInto(this.streamingBubble.body, this.streamingBubble.latest, true, this.streamingComp);
        this.scrollToBottom();
      }, 200);
    }

    finishStreamingBubble() {
      clearTimeout(this.streamRenderTimer);
      this.streamRenderTimer = null;
      this.streamingBubble = null;
      this._unloadStreamingComp();
      this.renderSessionBar();
      this.renderMessages();
      this.updateStatusUI();
    }

    scrollToBottom() {
      if (this.messagesEl) {
        this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
      }
    }

    renderContinuityBar() {
      if (!this.continuityEl) return;
      this.continuityEl.empty();
      if (!this.plugin.store.settings.proactiveContinuity || !this.plugin.intelligence) {
        this.continuityEl.style.display = "none";
        return;
      }
      const due = this.plugin.intelligence.getProactiveTasks({ maxItems: 1 });
      if (!due.length) {
        this.continuityEl.style.display = "none";
        return;
      }
      this.continuityEl.style.display = "flex";
      const t = due[0];
      const textWrap = this.continuityEl.createDiv({ cls: "nexus-continuity-text", attr: { title: `${t.description} (${t.reason})` } });
      textWrap.createSpan({ text: t.description });

      const actions = this.continuityEl.createDiv({ cls: "nexus-continuity-actions" });
      const askBtn = actions.createEl("button", { text: "Ask", cls: "nexus-mini-btn" });
      askBtn.addEventListener("click", () => {
        this.setPromptDraft(`Follow up on unfinished task: "${t.description}" (${t.reason})`);
      });
      const doneBtn = actions.createEl("button", { text: "Done", cls: "nexus-mini-btn" });
      doneBtn.addEventListener("click", async () => {
        this.plugin.intelligence.updateTaskStatus(t.id, "completed");
        await this.plugin.persistStore();
        this.renderContinuityBar();
      });
      const snoozeBtn = actions.createEl("button", { text: "3d", cls: "nexus-mini-btn", attr: { title: "Snooze 3 days" } });
      snoozeBtn.addEventListener("click", async () => {
        this.plugin.intelligence.updateTaskStatus(t.id, null, { snoozeDays: 3 });
        await this.plugin.persistStore();
        this.renderContinuityBar();
      });
      const dismissBtn = actions.createEl("button", { text: "×", cls: "nexus-mini-btn", attr: { title: "Dismiss" } });
      dismissBtn.addEventListener("click", async () => {
        this.plugin.intelligence.updateTaskStatus(t.id, null, { dismissed: true });
        await this.plugin.persistStore();
        this.renderContinuityBar();
      });
    }

    async handleSend() {
      if (this.plugin.isGenerating) return;
      const text = (this.inputEl?.value || "").trim();
      if (!text) return;

      // Keep composer draft & attached context intact if the active API provider needs setup first
      if (this.plugin.ensureProviderReady) {
        const ready = this.plugin.ensureProviderReady({
          onReady: () => {
            if ((this.inputEl?.value || "").trim() === text) {
              this.handleSend();
            }
          }
        });
        if (!ready) return;
      }

      const convId = this.plugin.store.getActiveConversation().id;
      this.inputEl.value = "";
      this.plugin.store.setDraft(convId, "", Date.now());
      const ctx = [...this.pendingContext];
      this.clearContext();
      await this.plugin.sendChatMessage(text, ctx);
    }
  };
}

module.exports = {
  NEXUS_VIEW_TYPE,
  createNexusViewClass,
  splitReasoningSections,
  insertTextAtCursor
};
