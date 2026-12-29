"use strict";

const { computeContentHash, validateVaultRelativePath, computeLineDiff, applySafeFilePatch } = require("./knowledge-ops");
const { listMarkdownSections, planSectionInsertion } = require("./daily-note-target");
const { showNexusMenu } = require("./popup-menu");

function applyEditorTransaction(editor, { from, to, text, mode = "replace", expectedDocHash = null, expectedSelectionText = null }) {
  if (!editor || text == null) return { ok: false, stale: false, error: "Missing editor or text." };

  if (expectedDocHash && typeof editor.getValue === "function") {
    const currentHash = computeContentHash(editor.getValue());
    if (currentHash !== expectedDocHash) {
      return {
        ok: false,
        stale: true,
        error: "Note changed after proposal was generated. Regenerate before applying."
      };
    }
  }
  if (expectedSelectionText != null && typeof editor.getRange === "function" && from && to) {
    const currentRange = editor.getRange(from, to);
    if (currentRange !== expectedSelectionText) {
      return {
        ok: false,
        stale: true,
        error: "Selected text changed after proposal was generated. Regenerate before applying."
      };
    }
  }

  if (mode === "insert-below") {
    const lineEnd = editor.getLine(to.line).length;
    const insertPos = { line: to.line, ch: lineEnd };
    editor.transaction({
      changes: [{ from: insertPos, to: insertPos, text: "\n\n" + text }]
    });
    return { ok: true, stale: false, error: null };
  }

  editor.transaction({
    changes: [{ from, to, text }]
  });
  return { ok: true, stale: false, error: null };
}

function renderDiffInto(containerEl, originalText, proposedText) {
  containerEl.empty();
  const ops = computeLineDiff(originalText, proposedText);
  for (const op of ops) {
    const lineEl = containerEl.createDiv({ cls: `nexus-diff-line is-${op.type}` });
    const prefix = op.type === "add" ? "+ " : op.type === "remove" ? "- " : "  ";
    lineEl.textContent = prefix + op.text;
  }
}

function createPreviewModals({ Modal, Notice, MarkdownRenderer, Component, Menu = null }) {
  class ApplyEditPreviewModal extends Modal {
    constructor(app, {
      title,
      originalText,
      proposedText,
      editor,
      from,
      to,
      sourcePath = "",
      baseDocHash = null,
      onRegenerate = null,
      onAnimateApply = null
    }) {
      super(app);
      this.titleText = title || "Preview AI Edit";
      this.originalText = originalText || "";
      this.proposedText = proposedText || "";
      this.editor = editor;
      this.from = from;
      this.to = to;
      this.sourcePath = sourcePath;
      this.baseDocHash = baseDocHash || (editor && typeof editor.getValue === "function" ? computeContentHash(editor.getValue()) : null);
      this.onRegenerate = onRegenerate;
      this.onAnimateApply = onAnimateApply;
      this.renderComponent = new Component();
    }

    onOpen() {
      this.renderComponent.load();
      const { contentEl, modalEl } = this;
      modalEl.addClass("nexus-preview-modal");
      contentEl.empty();

      contentEl.createEl("h3", { text: this.titleText, cls: "nexus-modal-title" });
      contentEl.createEl("p", {
        text: "Review the diff and proposed change. Target content hash is revalidated on approval.",
        cls: "nexus-modal-subtitle"
      });

      const staleBanner = contentEl.createDiv({ cls: "nexus-stale-banner" });
      staleBanner.style.display = "none";

      const grid = contentEl.createDiv({ cls: "nexus-diff-grid" });
      if (this.originalText) {
        const diffPane = grid.createDiv({ cls: "nexus-diff-pane" });
        diffPane.createEl("div", { text: "Line Diff", cls: "nexus-diff-label" });
        this.diffContainerEl = diffPane.createDiv({ cls: "nexus-diff-lines" });
        renderDiffInto(this.diffContainerEl, this.originalText, this.proposedText);
      }

      const propPane = grid.createDiv({ cls: "nexus-diff-pane" });
      propPane.createEl("div", { text: "Proposed Output (Editable)", cls: "nexus-diff-label" });
      const textarea = propPane.createEl("textarea", { cls: "nexus-diff-textarea" });
      textarea.value = this.proposedText;

      const previewLabel = contentEl.createEl("div", { text: "Rendered Preview", cls: "nexus-diff-label" });
      previewLabel.style.marginTop = "10px";
      const previewEl = contentEl.createDiv({ cls: "nexus-diff-rendered" });
      const renderPreview = (val) => {
        if (this.diffContainerEl) {
          renderDiffInto(this.diffContainerEl, this.originalText, val);
        }
        previewEl.empty();
        MarkdownRenderer.render(this.app, val, previewEl, this.sourcePath, this.renderComponent);
      };
      renderPreview(this.proposedText);
      textarea.addEventListener("input", () => renderPreview(textarea.value));

      const actions = contentEl.createDiv({ cls: "nexus-modal-actions" });

      if (this.editor && this.from && this.to) {
        const validateStale = () => {
          if (this.baseDocHash && typeof this.editor.getValue === "function") {
            if (computeContentHash(this.editor.getValue()) !== this.baseDocHash) {
              return "Note changed after proposal was generated. Regenerate before applying.";
            }
          }
          if (this.originalText && typeof this.editor.getRange === "function") {
            if (this.editor.getRange(this.from, this.to) !== this.originalText) {
              return "Selected text changed after proposal was generated. Regenerate before applying.";
            }
          }
          return null;
        };

        const applyWithMode = (mode) => {
          const res = applyEditorTransaction(this.editor, {
            from: this.from,
            to: this.to,
            text: textarea.value,
            mode,
            expectedDocHash: this.baseDocHash,
            expectedSelectionText: this.originalText || null
          });
          if (!res.ok) {
            staleBanner.textContent = res.error;
            staleBanner.style.display = "block";
            new Notice(res.error);
            return;
          }
          new Notice(mode === "insert-below" ? "Inserted AI output below selection." : "Applied AI edit (undoable with u / Cmd+Z).");
          this.close();
        };

        if (typeof this.onAnimateApply === "function") {
          const animBtn = actions.createEl("button", {
            text: this.originalText ? "Replace (Animated)" : "Type into Note (Animated)",
            cls: "mod-cta"
          });
          animBtn.addEventListener("click", () => {
            const staleErr = validateStale();
            if (staleErr) {
              staleBanner.textContent = staleErr;
              staleBanner.style.display = "block";
              new Notice(staleErr);
              return;
            }
            this.close();
            this.onAnimateApply({
              editor: this.editor,
              from: this.from,
              to: this.to,
              text: textarea.value,
              originalText: this.originalText
            });
          });
        }

        const replaceBtn = actions.createEl("button", {
          text: this.originalText ? "Replace Instantly" : "Insert Instantly",
          cls: typeof this.onAnimateApply === "function" ? "" : "mod-cta"
        });
        replaceBtn.addEventListener("click", () => applyWithMode("replace"));

        if (this.originalText) {
          const insertBtn = actions.createEl("button", { text: "Insert Below" });
          insertBtn.addEventListener("click", () => applyWithMode("insert-below"));
        }
      }

      if (typeof this.onRegenerate === "function") {
        const regenBtn = actions.createEl("button", { text: "Regenerate" });
        regenBtn.addEventListener("click", () => {
          this.close();
          this.onRegenerate();
        });
      }

      const copyBtn = actions.createEl("button", { text: "Copy" });
      copyBtn.addEventListener("click", async () => {
        await navigator.clipboard.writeText(textarea.value);
        new Notice("Copied output to clipboard.");
      });

      const cancelBtn = actions.createEl("button", { text: "Cancel" });
      cancelBtn.addEventListener("click", () => this.close());
    }

    onClose() {
      this.renderComponent.unload();
      this.contentEl.empty();
    }
  }

  class PatchFilePreviewModal extends Modal {
    constructor(app, {
      title,
      file,
      originalContent,
      proposedContent,
      expectedHash,
      sectionContext = null,
      onPostWrite = null,
      onAnimateSection = null,
      onAnimatePatch = null
    }) {
      super(app);
      this.titleText = title || "Preview File Patch";
      this.file = file;
      this.originalContent = originalContent;
      this.proposedContent = proposedContent;
      this.expectedHash = expectedHash || computeContentHash(originalContent);
      this.sectionContext = sectionContext; // { rawPayload, sectionHint, fallbackNewHeading }
      this.onPostWrite = onPostWrite;
      this.onAnimateSection = onAnimateSection;
      this.onAnimatePatch = onAnimatePatch;
      this.currentPlan = sectionContext
        ? planSectionInsertion(originalContent, sectionContext.rawPayload, {
            sectionHint: sectionContext.sectionHint,
            fallbackNewHeading: sectionContext.fallbackNewHeading || "## Tasks"
          })
        : null;
    }

    onOpen() {
      const { contentEl, modalEl } = this;
      modalEl.addClass("nexus-preview-modal");
      contentEl.empty();

      contentEl.createEl("h3", { text: this.titleText, cls: "nexus-modal-title" });
      contentEl.createEl("p", {
        text: `Destination: ${this.file.path}${this.currentPlan ? ` → ## ${this.currentPlan.targetHeading}` : ""} · Revalidates SHA-256 hash before writing.`,
        cls: "nexus-modal-subtitle"
      });

      const staleBanner = contentEl.createDiv({ cls: "nexus-stale-banner" });
      staleBanner.style.display = "none";

      let payloadEditor = null;
      if (this.sectionContext) {
        const { sections } = listMarkdownSections(this.originalContent);
        const secLabel = contentEl.createEl("div", { text: "Target Section Heading", cls: "nexus-diff-label" });
        const appendLabel = `+ Append new ${this.sectionContext.fallbackNewHeading || "## Tasks"} section`;
        let selectedHeading =
          this.currentPlan && !this.currentPlan.createdHeading
            ? this.currentPlan.targetHeading
            : "__END__";

        const headingOptions = [
          ...sections.map((s) => ({
            value: s.heading,
            label: `${"#".repeat(s.level)} ${s.heading}`
          })),
          { value: "__END__", label: appendLabel }
        ];

        const getLabelFor = (val) => headingOptions.find((o) => o.value === val)?.label || appendLabel;
        const selectBtn = contentEl.createEl("button", {
          type: "button",
          cls: "nexus-section-select nexus-picker-btn"
        });
        const labelSpan = selectBtn.createSpan({ text: getLabelFor(selectedHeading), cls: "nexus-picker-label" });
        selectBtn.createSpan({ text: "▾", cls: "nexus-picker-caret" });

        contentEl.createEl("div", { text: "Text to Insert (Editable)", cls: "nexus-diff-label" });
        payloadEditor = contentEl.createEl("textarea", { cls: "nexus-diff-textarea" });
        payloadEditor.style.minHeight = "110px";
        payloadEditor.style.marginBottom = "10px";
        payloadEditor.value = this.sectionContext.rawPayload;

        const recompute = () => {
          this.currentPlan = planSectionInsertion(this.originalContent, payloadEditor.value, {
            sectionHint: this.sectionContext.sectionHint,
            explicitHeading: selectedHeading,
            fallbackNewHeading: this.sectionContext.fallbackNewHeading || "## Tasks"
          });
          this.proposedContent = this.currentPlan.nextContent;
          renderDiffInto(diffBox, this.originalContent, this.proposedContent);
          if (fullTextarea) fullTextarea.value = this.proposedContent;
        };

        selectBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          showNexusMenu({
            anchorEl: selectBtn,
            items: headingOptions.map((opt) => ({
              title: opt.label,
              checked: opt.value === selectedHeading,
              onClick: () => {
                selectedHeading = opt.value;
                labelSpan.textContent = opt.label;
                recompute();
              }
            }))
          });
        });

        payloadEditor.addEventListener("input", recompute);
        secLabel.title = "Choose where in the target note the new content should be placed.";
      }

      const grid = contentEl.createDiv({ cls: "nexus-diff-grid" });
      const diffPane = grid.createDiv({ cls: "nexus-diff-pane" });
      diffPane.createEl("div", { text: "Line Diff", cls: "nexus-diff-label" });
      const diffBox = diffPane.createDiv({ cls: "nexus-diff-lines" });
      renderDiffInto(diffBox, this.originalContent, this.proposedContent);

      const editPane = grid.createDiv({ cls: "nexus-diff-pane" });
      editPane.createEl("div", { text: "Resulting Note Preview (Editable)", cls: "nexus-diff-label" });
      const fullTextarea = editPane.createEl("textarea", { cls: "nexus-diff-textarea" });
      fullTextarea.value = this.proposedContent;
      fullTextarea.addEventListener("input", () => renderDiffInto(diffBox, this.originalContent, fullTextarea.value));

      const actions = contentEl.createDiv({ cls: "nexus-modal-actions" });

      if (this.sectionContext && typeof this.onAnimateSection === "function") {
        const animBtn = actions.createEl("button", { text: "Insert (Animated)", cls: "mod-cta" });
        animBtn.addEventListener("click", async () => {
          const current = await this.app.vault.read(this.file);
          if (computeContentHash(current) !== this.expectedHash) {
            const msg = "Target note changed since this proposal was generated. Regenerate before applying.";
            staleBanner.textContent = msg;
            staleBanner.style.display = "block";
            new Notice(msg);
            return;
          }
          const plan = this.currentPlan;
          this.close();
          await this.onAnimateSection({
            file: this.file,
            plan,
            expectedHash: this.expectedHash
          });
        });
      } else if (typeof this.onAnimatePatch === "function") {
        const animPatchBtn = actions.createEl("button", { text: "Apply (Animated)", cls: "mod-cta" });
        animPatchBtn.addEventListener("click", async () => {
          const current = await this.app.vault.read(this.file);
          if (computeContentHash(current) !== this.expectedHash) {
            const msg = "Target note changed since this proposal was generated. Regenerate before applying.";
            staleBanner.textContent = msg;
            staleBanner.style.display = "block";
            new Notice(msg);
            return;
          }
          const nextContent = fullTextarea.value;
          this.close();
          await this.onAnimatePatch({
            file: this.file,
            originalContent: current,
            proposedContent: nextContent,
            expectedHash: this.expectedHash
          });
        });
      }

      const hasAnimateBtn =
        (this.sectionContext && typeof this.onAnimateSection === "function") ||
        typeof this.onAnimatePatch === "function";

      const applyBtn = actions.createEl("button", {
        text: this.sectionContext ? "Insert Instantly" : "Approve & Save Patch",
        cls: hasAnimateBtn ? "" : "mod-cta"
      });
      applyBtn.addEventListener("click", async () => {
        const res = await applySafeFilePatch(this.app, this.file, {
          expectedHash: this.expectedHash,
          proposedContent: fullTextarea.value
        });
        if (!res.ok) {
          staleBanner.textContent = res.error;
          staleBanner.style.display = "block";
          new Notice(res.error);
          return;
        }
        const heading = this.currentPlan?.targetHeading || null;
        new Notice(heading ? `Inserted into ${this.file.path} → ## ${heading}` : `Patched ${this.file.path}`);
        this.close();
        if (typeof this.onPostWrite === "function") {
          await this.onPostWrite({ file: this.file, plan: this.currentPlan });
        }
      });

      const cancelBtn = actions.createEl("button", { text: "Cancel" });
      cancelBtn.addEventListener("click", () => this.close());
    }

    onClose() {
      this.contentEl.empty();
    }
  }

  class CreateNotePreviewModal extends Modal {
    constructor(app, { defaultPath, content, onCreated = null }) {
      super(app);
      this.defaultPath = defaultPath || `00 - Inbox/Nexus Draft ${new Date().toISOString().slice(0, 10)}.md`;
      this.noteContent = content || "";
      this.onCreated = onCreated;
      this.renderComponent = new Component();
    }

    onOpen() {
      this.renderComponent.load();
      const { contentEl, modalEl } = this;
      modalEl.addClass("nexus-preview-modal");
      contentEl.empty();

      contentEl.createEl("h3", { text: "Create Note from AI Output", cls: "nexus-modal-title" });
      contentEl.createEl("p", {
        text: "Confirm the vault-relative path and edit content if needed before creating the file.",
        cls: "nexus-modal-subtitle"
      });

      const pathRow = contentEl.createDiv({ cls: "nexus-path-row" });
      pathRow.createEl("label", { text: "Vault path", cls: "nexus-diff-label" });
      const pathInput = pathRow.createEl("input", { type: "text", cls: "nexus-path-input" });
      pathInput.value = this.defaultPath;

      const statusEl = contentEl.createDiv({ cls: "nexus-path-status" });
      const actions = contentEl.createDiv({ cls: "nexus-modal-actions" });
      const createBtn = actions.createEl("button", { text: "Create Note", cls: "mod-cta" });

      const updateValidity = () => {
        const check = validateVaultRelativePath(pathInput.value);
        if (!check.ok) {
          statusEl.textContent = check.error;
          statusEl.classList.add("is-warning");
          createBtn.disabled = true;
          return;
        }
        const exists = Boolean(this.app.vault.getAbstractFileByPath(check.path));
        statusEl.textContent = exists
          ? "Warning: A file already exists at this path. Choose a new path to avoid overwriting."
          : `Ready to create ${check.path}`;
        statusEl.classList.toggle("is-warning", exists);
        createBtn.disabled = exists;
      };

      const editorLabel = contentEl.createEl("div", { text: "Markdown Content", cls: "nexus-diff-label" });
      editorLabel.style.marginTop = "10px";
      const textarea = contentEl.createEl("textarea", { cls: "nexus-diff-textarea" });
      textarea.value = this.noteContent;
      contentEl.appendChild(actions);

      createBtn.addEventListener("click", async () => {
        const check = validateVaultRelativePath(pathInput.value);
        if (!check.ok) {
          new Notice(check.error);
          return;
        }
        if (this.app.vault.getAbstractFileByPath(check.path)) {
          new Notice("File already exists. Choose a different path.");
          return;
        }
        const folder = check.path.includes("/") ? check.path.slice(0, check.path.lastIndexOf("/")) : "";
        if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
          await this.app.vault.createFolder(folder);
        }
        const file = await this.app.vault.create(check.path, textarea.value);
        await this.app.workspace.getLeaf(false).openFile(file);
        new Notice(`Created ${check.path}`);
        this.close();
        if (typeof this.onCreated === "function") await this.onCreated(file);
      });

      const cancelBtn = actions.createEl("button", { text: "Cancel" });
      cancelBtn.addEventListener("click", () => this.close());

      pathInput.addEventListener("input", updateValidity);
      updateValidity();
    }

    onClose() {
      this.renderComponent.unload();
      this.contentEl.empty();
    }
  }

  class ConfirmBrowserActionModal extends Modal {
    constructor(app, { toolName, args, risk, resolveDecision }) {
      super(app);
      this.toolName = toolName;
      this.args = args || {};
      this.risk = risk || { level: "stateful", summary: toolName };
      this.resolveDecision = resolveDecision;
      this.resolved = false;
    }

    onOpen() {
      const { contentEl, modalEl } = this;
      modalEl.addClass("nexus-preview-modal");
      contentEl.empty();

      contentEl.createEl("h3", { text: "Confirm Browser Action", cls: "nexus-modal-title" });
      contentEl.createEl("p", {
        text: "Nexus requires explicit approval before running state-changing browser actions.",
        cls: "nexus-modal-subtitle"
      });

      if (this.risk.level === "high") {
        const warn = contentEl.createDiv({ cls: "nexus-stale-banner" });
        warn.style.display = "block";
        warn.textContent = "High-impact action detected (potential form submission, auth, or purchase). Review carefully.";
      }

      contentEl.createEl("pre", {
        text: JSON.stringify({ tool: this.toolName, arguments: this.args }, null, 2),
        cls: "nexus-diff-pre"
      });

      const actions = contentEl.createDiv({ cls: "nexus-modal-actions" });
      const approveBtn = actions.createEl("button", { text: "Approve Action", cls: "mod-cta" });
      approveBtn.addEventListener("click", () => {
        this.resolved = true;
        this.close();
        this.resolveDecision(true);
      });
      const denyBtn = actions.createEl("button", { text: "Deny" });
      denyBtn.addEventListener("click", () => {
        this.resolved = true;
        this.close();
        this.resolveDecision(false);
      });
    }

    onClose() {
      this.contentEl.empty();
      if (!this.resolved) {
        this.resolveDecision(false);
      }
    }
  }

  return { ApplyEditPreviewModal, PatchFilePreviewModal, CreateNotePreviewModal, ConfirmBrowserActionModal };
}

module.exports = {
  createPreviewModals,
  applyEditorTransaction
};
