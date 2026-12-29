"use strict";

/**
 * Tabbed Intelligence & Lifecycle Inspector Modal.
 * Gives the user transparent control over Layer A memories, Layer B personality observations,
 * chronological decisions, task lifecycle, and session/token diagnostics.
 */

function createIntelligenceModal({ Modal, Notice }) {
  return class IntelligenceInspectorModal extends Modal {
    constructor(app, plugin, initialTab = "personality") {
      super(app);
      this.plugin = plugin;
      this.activeTab = initialTab;
    }

    onOpen() {
      this.modalEl.addClass("nexus-inspector-modal");
      this.render();
    }

    onClose() {
      this.contentEl.empty();
    }

    render() {
      const { contentEl } = this;
      contentEl.empty();

      const header = contentEl.createDiv({ cls: "nexus-inspector-header" });
      header.createEl("h3", { text: "Shewiser Intelligence & Lifecycle Inspector", cls: "nexus-modal-title" });

      const tabs = contentEl.createDiv({ cls: "nexus-inspector-tabs" });
      const defs = [
        { id: "personality", label: "Personality & Memory" },
        { id: "decisions", label: "Decisions & Tasks" },
        { id: "skills", label: "Skills (.md)" },
        { id: "browser", label: "Browser & MCP" },
        { id: "lifecycle", label: "Session & Lifecycle" }
      ];
      for (const d of defs) {
        const btn = tabs.createEl("button", {
          text: d.label,
          cls: `nexus-tab-btn ${this.activeTab === d.id ? "is-active" : ""}`
        });
        btn.addEventListener("click", () => {
          this.activeTab = d.id;
          this.render();
        });
      }

      const body = contentEl.createDiv({ cls: "nexus-inspector-body" });
      if (this.activeTab === "personality") {
        this.renderPersonalityAndMemory(body);
      } else if (this.activeTab === "decisions") {
        this.renderDecisionsAndTasks(body);
      } else if (this.activeTab === "skills") {
        this.renderSkillsTab(body);
      } else if (this.activeTab === "browser") {
        this.renderBrowserTab(body);
      } else {
        this.renderLifecycle(body);
      }
    }

    renderPersonalityAndMemory(body) {
      const intel = this.plugin.intelligence;

      body.createEl("h4", { text: "Evolving Personality Observations (Layer B)", cls: "nexus-sec-title" });
      const exportRow = body.createDiv({ cls: "nexus-inspect-actions" });
      exportRow.style.marginBottom = "8px";
      const snapBtn = exportRow.createEl("button", {
        text: "Preview / Save Evolving Profile (.md)",
        cls: "nexus-mini-btn is-primary"
      });
      snapBtn.addEventListener("click", () => {
        this.close();
        this.plugin.openProfileSnapshotNote();
      });
      const obsList = Array.from(intel.observations.values());
      if (!obsList.length) {
        body.createEl("p", {
          text: "No vault patterns observed yet. As you write Markdown notes, recurring evidence-backed patterns will appear here.",
          cls: "nexus-muted-copy"
        });
      } else {
        for (const o of obsList) {
          const card = body.createDiv({ cls: "nexus-inspect-card" });
          const top = card.createDiv({ cls: "nexus-inspect-top" });
          top.createSpan({ text: o.observation, cls: "nexus-inspect-main" });
          top.createSpan({
            text: `${o.status} · conf ${o.confidence} · ${o.frequency} note(s)`,
            cls: "nexus-inspect-badge"
          });
          const src = o.evidence.map((e) => `[[${e.title}]] (${e.date})`).join(", ");
          card.createDiv({ text: `Evidence: ${src || "none"} · ${o.explicitVsInference}`, cls: "nexus-inspect-meta" });

          const row = card.createDiv({ cls: "nexus-inspect-actions" });
          const editBtn = row.createEl("button", { text: "Correct", cls: "nexus-mini-btn" });
          editBtn.addEventListener("click", async () => {
            const editorInput = card.createEl("input", { type: "text", cls: "nexus-path-input" });
            editorInput.value = o.observation;
            const saveBtn = card.createEl("button", { text: "Save Correction", cls: "nexus-mini-btn" });
            saveBtn.addEventListener("click", async () => {
              intel.correctObservation(o.key, { action: "edit", newText: editorInput.value });
              await this.plugin.persistStore();
              this.render();
            });
          });
          const rejBtn = row.createEl("button", { text: "Reject", cls: "nexus-mini-btn" });
          rejBtn.addEventListener("click", async () => {
            intel.correctObservation(o.key, { action: "reject" });
            await this.plugin.persistStore();
            this.render();
          });
          const delBtn = row.createEl("button", { text: "Delete", cls: "nexus-mini-btn" });
          delBtn.addEventListener("click", async () => {
            intel.correctObservation(o.key, { action: "delete" });
            await this.plugin.persistStore();
            this.render();
          });
        }
      }

      body.createEl("h4", { text: "Personal Memories (Layer A)", cls: "nexus-sec-title" });
      const mems = Array.from(intel.memories.values()).slice(0, 40);
      if (!mems.length) {
        body.createEl("p", { text: "No extracted memories yet.", cls: "nexus-muted-copy" });
      } else {
        for (const m of mems) {
          const card = body.createDiv({ cls: "nexus-inspect-card" });
          const top = card.createDiv({ cls: "nexus-inspect-top" });
          top.createSpan({ text: `[${m.layer}] ${m.summary}`, cls: "nexus-inspect-main" });
          top.createSpan({
            text: `${m.status}${m.missingSource ? " · missing source" : ""}`,
            cls: `nexus-inspect-badge ${m.missingSource ? "is-warn" : ""}`
          });
          card.createDiv({ text: `Source: ${m.sourcePath} · ${m.date}`, cls: "nexus-inspect-meta" });

          const row = card.createDiv({ cls: "nexus-inspect-actions" });
          if (m.status !== "approved") {
            const appBtn = row.createEl("button", { text: "Approve", cls: "nexus-mini-btn" });
            appBtn.addEventListener("click", async () => {
              intel.approveMemory(m.id);
              await this.plugin.persistStore();
              this.render();
            });
          }
          if (m.status !== "rejected") {
            const rejBtn = row.createEl("button", { text: "Reject", cls: "nexus-mini-btn" });
            rejBtn.addEventListener("click", async () => {
              intel.rejectMemory(m.id);
              await this.plugin.persistStore();
              this.render();
            });
          }
          const delBtn = row.createEl("button", { text: "Delete", cls: "nexus-mini-btn" });
          delBtn.addEventListener("click", async () => {
            intel.deleteMemory(m.id);
            await this.plugin.persistStore();
            this.render();
          });
        }
      }
    }

    renderDecisionsAndTasks(body) {
      const intel = this.plugin.intelligence;

      body.createEl("h4", { text: "Chronological Decision History", cls: "nexus-sec-title" });
      const decisions = Array.from(intel.decisions.values()).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      if (!decisions.length) {
        body.createEl("p", { text: "No recorded decisions discovered yet.", cls: "nexus-muted-copy" });
      } else {
        for (const d of decisions) {
          const card = body.createDiv({ cls: "nexus-inspect-card" });
          const top = card.createDiv({ cls: "nexus-inspect-top" });
          top.createSpan({ text: d.choice, cls: "nexus-inspect-main" });
          top.createSpan({ text: `${d.status} · ${d.date}`, cls: "nexus-inspect-badge" });
          const alts = d.alternatives?.length ? ` · Alternatives: ${d.alternatives.join(", ")}` : "";
          const reason = d.reason ? ` · Reason: ${d.reason}` : "";
          card.createDiv({ text: `Source: ${d.sourcePath}${alts}${reason}`, cls: "nexus-inspect-meta" });
        }
      }

      body.createEl("h4", { text: "Tracked Tasks & Continuity", cls: "nexus-sec-title" });
      const tasks = Array.from(intel.tasks.values());
      if (!tasks.length) {
        body.createEl("p", { text: "No tasks extracted from Markdown yet.", cls: "nexus-muted-copy" });
      } else {
        for (const t of tasks) {
          const card = body.createDiv({ cls: "nexus-inspect-card" });
          const top = card.createDiv({ cls: "nexus-inspect-top" });
          top.createSpan({ text: t.description, cls: "nexus-inspect-main" });
          top.createSpan({
            text: `${t.status}${t.dueDate ? ` · due ${t.dueDate}` : ""}`,
            cls: "nexus-inspect-badge"
          });
          card.createDiv({ text: `Source: ${t.sourcePath} · last seen ${t.lastMentionedDate}`, cls: "nexus-inspect-meta" });

          if (t.status !== "completed" && !t.dismissed) {
            const row = card.createDiv({ cls: "nexus-inspect-actions" });
            const doneBtn = row.createEl("button", { text: "Mark Done", cls: "nexus-mini-btn" });
            doneBtn.addEventListener("click", async () => {
              intel.updateTaskStatus(t.id, "completed");
              await this.plugin.persistStore();
              this.plugin.getNexusView()?.render();
              this.render();
            });
            const snoozeBtn = row.createEl("button", { text: "Snooze 3d", cls: "nexus-mini-btn" });
            snoozeBtn.addEventListener("click", async () => {
              intel.updateTaskStatus(t.id, null, { snoozeDays: 3 });
              await this.plugin.persistStore();
              this.plugin.getNexusView()?.render();
              this.render();
            });
            const disBtn = row.createEl("button", { text: "Dismiss", cls: "nexus-mini-btn" });
            disBtn.addEventListener("click", async () => {
              intel.updateTaskStatus(t.id, null, { dismissed: true });
              await this.plugin.persistStore();
              this.plugin.getNexusView()?.render();
              this.render();
            });
          }
        }
      }
    }

    renderLifecycle(body) {
      const store = this.plugin.store;
      const conv = store.getActiveConversation();
      const meta = store.sessionMeta;
      const indexCount = this.plugin.retriever?.index?.size?.() || 0;
      const lastAudit = this.plugin.lastContextAudit;

      const rows = [
        ["Active conversation", `${conv.title} (${conv.messages.length} msgs)`],
        ["Active model", store.settings.model || "(none)"],
        ["Draft saved for session", store.getDraft(conv.id) ? `${store.getDraft(conv.id).length} chars` : "none"],
        ["Last saved timestamp", meta.lastSavedAt ? new Date(meta.lastSavedAt).toLocaleString() : "not yet saved"],
        ["Last index sync", meta.lastIndexSyncAt ? new Date(meta.lastIndexSyncAt).toLocaleString() : "pending"],
        ["Indexed Markdown notes", String(indexCount)],
        ["Interrupted recovery", meta.restoredFromInterruption ? `Recovered ${meta.interruptedCount} interrupted turn(s)` : "clean"],
        ["Rolling summary", conv.rollingSummary ? `${conv.rollingSummary.length} chars` : "none yet"],
        ["Last context budget", lastAudit ? `~${lastAudit.tokenEstimate} tok (T1:${lastAudit.tierBreakdown.tier1_active} / T2:${lastAudit.tierBreakdown.tier2_working} / T3:${lastAudit.tierBreakdown.tier3_longterm}) · omitted=${lastAudit.omitted.length}` : "no turn sent yet"]
      ];

      for (const [k, v] of rows) {
        const item = body.createDiv({ cls: "nexus-inspect-card" });
        const top = item.createDiv({ cls: "nexus-inspect-top" });
        top.createSpan({ text: k, cls: "nexus-inspect-meta" });
        top.createSpan({ text: v, cls: "nexus-inspect-main" });
      }

      if (conv.rollingSummary) {
        body.createEl("h4", { text: "Active Rolling Summary", cls: "nexus-sec-title" });
        body.createEl("pre", { text: conv.rollingSummary, cls: "nexus-diff-pre" });
      }

      const actions = body.createDiv({ cls: "nexus-modal-actions" });
      const rebuildBtn = actions.createEl("button", { text: "Reconcile Vault Index Now" });
      rebuildBtn.addEventListener("click", async () => {
        await this.plugin.reconcileVaultAndIntelligence();
        new Notice("Reconciled vault index and memory sources.");
        this.render();
      });
    }

    renderSkillsTab(body) {
      const skills = this.plugin.skills || [];
      body.createEl("h4", { text: "Active Slash Skills (/skill in chat)", cls: "nexus-sec-title" });
      body.createEl("p", {
        text: "Type `/` at the start of the chat composer or define your own `.md` skills with `type: skill` in frontmatter (e.g. under `99 - Skills/`).",
        cls: "nexus-muted-copy"
      });

      const topRow = body.createDiv({ cls: "nexus-inspect-actions" });
      topRow.style.marginBottom = "8px";
      const newSkillBtn = topRow.createEl("button", { text: "+ New Vault Skill (.md)", cls: "nexus-mini-btn is-primary" });
      newSkillBtn.addEventListener("click", () => {
        this.close();
        this.plugin.openCreateSkillModal();
      });

      const reloadSkillsBtn = topRow.createEl("button", { text: "Rescan Vault Skills", cls: "nexus-mini-btn" });
      reloadSkillsBtn.addEventListener("click", async () => {
        await this.plugin.refreshSkills();
        this.render();
      });

      for (const s of skills) {
        const card = body.createDiv({ cls: "nexus-inspect-card" });
        const top = card.createDiv({ cls: "nexus-inspect-top" });
        top.createSpan({ text: `/${s.slug} — ${s.name}`, cls: "nexus-inspect-main" });
        top.createSpan({
          text: s.source === "vault" ? s.sourcePath : "built-in",
          cls: "nexus-inspect-badge"
        });
        card.createDiv({ text: s.description || "", cls: "nexus-inspect-meta" });
        const row = card.createDiv({ cls: "nexus-inspect-actions" });
        const useBtn = row.createEl("button", { text: `Use /${s.slug}`, cls: "nexus-mini-btn" });
        useBtn.addEventListener("click", async () => {
          this.close();
          const view = await this.plugin.openNexusView();
          view.setPromptDraft(`/${s.slug} `);
        });
      }
    }

    renderBrowserTab(body) {
      const bm = this.plugin.browserManager;
      if (!bm) {
        body.createEl("p", { text: "Browser manager unavailable.", cls: "nexus-muted-copy" });
        return;
      }
      const snap = bm.getStatusSnapshot();
      const customTools = bm.getAllCustomMcpTools();

      body.createEl("h4", { text: "Browser & MCP Runtime Status", cls: "nexus-sec-title" });
      const cards = [
        ["Browser tools enabled", snap.enabled ? "yes" : "disabled"],
        ["Active backend", `${snap.activeBackend.name} (${snap.activeBackend.available ? "ready" : "unavailable"})`],
        ["Brave Headless CDP", snap.brave.available ? `ready (${snap.brave.activeSessions} session(s))` : `not found (${snap.brave.executablePath})`],
        ["Blood Browser MCP", snap.blood.available ? `connected (${snap.blood.discoveredTools.length} tools)` : snap.blood.lastError || "not connected (optional)"]
      ];
      for (const [k, v] of cards) {
        const card = body.createDiv({ cls: "nexus-inspect-card" });
        const top = card.createDiv({ cls: "nexus-inspect-top" });
        top.createSpan({ text: k, cls: "nexus-inspect-meta" });
        top.createSpan({ text: v, cls: "nexus-inspect-main" });
      }

      const actions = body.createDiv({ cls: "nexus-inspect-actions" });
      actions.style.margin = "8px 0";
      const stopBtn = actions.createEl("button", { text: "Stop & Close All Browser Sessions", cls: "nexus-mini-btn nexus-btn-danger" });
      stopBtn.addEventListener("click", async () => {
        await bm.shutdownAll();
        new Notice("All browser sessions closed and temporary profiles removed.");
        this.render();
      });
      const mcpBtn = actions.createEl("button", { text: "Connect Blood MCP", cls: "nexus-mini-btn" });
      mcpBtn.addEventListener("click", async () => {
        try {
          const res = await bm.bloodBackend.connect();
          new Notice(`Connected Blood Browser MCP (${res.tools.length} tool(s)).`);
        } catch (err) {
          new Notice(`Blood MCP error: ${err?.message || err}`);
        }
        this.render();
      });

      body.createEl("h4", { text: `Available Normalized Tools (${snap.supportedTools.length + customTools.length})`, cls: "nexus-sec-title" });
      const allToolNames = [...snap.supportedTools, ...customTools.map((t) => t.name)];
      body.createEl("p", {
        text: allToolNames.length ? allToolNames.join(", ") : "None (backend unavailable or disabled).",
        cls: "nexus-muted-copy"
      });

      body.createEl("h4", { text: "Recent Browser Operations", cls: "nexus-sec-title" });
      if (!snap.history.length) {
        body.createEl("p", { text: "No browser operations recorded this session.", cls: "nexus-muted-copy" });
      } else {
        for (const h of snap.history) {
          const card = body.createDiv({ cls: "nexus-inspect-card" });
          const top = card.createDiv({ cls: "nexus-inspect-top" });
          top.createSpan({ text: `${h.tool} · ${h.summary}`, cls: "nexus-inspect-main" });
          top.createSpan({
            text: `${h.ok ? "ok" : "blocked/err"} · ${h.durationMs}ms`,
            cls: `nexus-inspect-badge ${h.ok ? "" : "is-warn"}`
          });
        }
      }

      const diag = this.plugin.lastResearchDiagnostic;
      if (diag) {
        body.createEl("h4", { text: "Last Research Task Diagnostic", cls: "nexus-sec-title" });
        const diagCard = body.createDiv({ cls: "nexus-inspect-card" });
        diagCard.createDiv({
          text: `Category: ${diag.category} · Status: ${diag.finalStatus} · Duration: ${diag.durationMs}ms · Dups avoided: ${diag.duplicatesAvoided} · Verified sources: ${diag.verifiedSourcesCount}`,
          cls: "nexus-inspect-main"
        });
        if (diag.destinationPath) {
          diagCard.createDiv({
            text: `Destination: ${diag.destinationPath}${diag.destinationHeading ? ` -> ## ${diag.destinationHeading}` : ""}`,
            cls: "nexus-inspect-meta"
          });
        }
        if (diag.blockedGuessedUrls?.length) {
          diagCard.createDiv({
            text: `Blocked guessed URLs: ${diag.blockedGuessedUrls.join(", ")}`,
            cls: "nexus-inspect-meta"
          });
        }
      }
    }
  };
}

module.exports = { createIntelligenceModal };
