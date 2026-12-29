"use strict";

/**
 * Contextual floating selection toolbar for Obsidian CM6 (Live Preview + Source).
 * - Never steals editor focus until clicked.
 * - Debounced after selection settles; hides immediately on typing, scroll, or drag.
 */

function computeToolbarPosition(coords, toolbarWidth = 280, toolbarHeight = 36, viewportW = 1280, viewportH = 800) {
  const margin = 10;
  const left = Math.min(Math.max(margin, coords.left), Math.max(margin, viewportW - toolbarWidth - margin));
  const preferAbove = coords.top - toolbarHeight - 8;
  const top = preferAbove >= margin ? preferAbove : Math.min(viewportH - toolbarHeight - margin, coords.bottom + 8);
  return { left: Math.round(left), top: Math.round(top) };
}

function createSelectionToolbarExtension({ ViewPlugin }, { isEnabled, onAction, onMoreMenu }) {
  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.view = view;
        this.timer = null;
        this.isPointerDown = false;
        this.isDragging = false;
        this.toolbarEl = null;

        this.onPointerDown = () => {
          this.isPointerDown = true;
          this.hide();
        };
        this.onPointerUp = () => {
          this.isPointerDown = false;
          this.scheduleShow();
        };
        this.onDragStart = () => {
          this.isDragging = true;
          this.hide();
        };
        this.onDragEnd = () => {
          this.isDragging = false;
        };
        this.onKeyDown = () => {
          this.hide();
        };
        this.onScroll = () => {
          this.hide();
        };

        view.dom.addEventListener("mousedown", this.onPointerDown);
        window.addEventListener("mouseup", this.onPointerUp);
        view.dom.addEventListener("dragstart", this.onDragStart);
        window.addEventListener("dragend", this.onDragEnd);
        view.dom.addEventListener("keydown", this.onKeyDown);
        view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      }

      update(update) {
        if (update.docChanged) {
          this.hide();
          return;
        }
        if (update.selectionSet || update.focusChanged) {
          if (update.view.state.selection.main.empty || !update.view.hasFocus) {
            this.hide();
          } else if (!this.isPointerDown && !this.isDragging) {
            this.scheduleShow();
          }
        }
      }

      scheduleShow() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.showIfEligible(), 180);
      }

      showIfEligible() {
        if (!isEnabled() || this.isPointerDown || this.isDragging) return;
        if (!this.view.hasFocus || this.view.state.readOnly) {
          this.hide();
          return;
        }
        const sel = this.view.state.selection.main;
        if (sel.empty || sel.to - sel.from < 2) {
          this.hide();
          return;
        }

        const startCoords = this.view.coordsAtPos(sel.from);
        const endCoords = this.view.coordsAtPos(sel.to);
        const anchor = startCoords || endCoords;
        if (!anchor) {
          this.hide();
          return;
        }

        if (!this.toolbarEl) {
          this.toolbarEl = this.buildToolbar();
          document.body.appendChild(this.toolbarEl);
        }

        const rect = this.toolbarEl.getBoundingClientRect();
        const pos = computeToolbarPosition(
          {
            left: Math.min(anchor.left, (endCoords || anchor).left),
            top: Math.min(anchor.top, (endCoords || anchor).top),
            bottom: Math.max(anchor.bottom, (endCoords || anchor).bottom)
          },
          rect.width || 300,
          rect.height || 34,
          window.innerWidth,
          window.innerHeight
        );
        this.toolbarEl.style.left = `${pos.left}px`;
        this.toolbarEl.style.top = `${pos.top}px`;
        this.toolbarEl.classList.add("is-visible");
      }

      buildToolbar() {
        const el = document.createElement("div");
        el.className = "nexus-selection-toolbar";
        el.setAttribute("role", "toolbar");
        el.setAttribute("aria-label", "Shewiser Nexus AI actions");

        const preventBlur = (e) => e.preventDefault();
        el.addEventListener("mousedown", preventBlur);

        const quickActions = [
          { key: "explain", label: "Explain" },
          { key: "summarize", label: "Summarize" },
          { key: "rewrite", label: "Rewrite" },
          { key: "custom", label: "Ask" }
        ];

        for (const act of quickActions) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "nexus-sel-btn";
          btn.textContent = act.label;
          btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.hide();
            onAction(act.key);
          });
          el.appendChild(btn);
        }

        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "nexus-sel-btn nexus-sel-more";
        moreBtn.textContent = "More ▾";
        moreBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.hide();
          onMoreMenu(e);
        });
        el.appendChild(moreBtn);

        return el;
      }

      hide() {
        clearTimeout(this.timer);
        if (this.toolbarEl) {
          this.toolbarEl.classList.remove("is-visible");
        }
      }

      destroy() {
        clearTimeout(this.timer);
        this.view.dom.removeEventListener("mousedown", this.onPointerDown);
        window.removeEventListener("mouseup", this.onPointerUp);
        this.view.dom.removeEventListener("dragstart", this.onDragStart);
        window.removeEventListener("dragend", this.onDragEnd);
        this.view.dom.removeEventListener("keydown", this.onKeyDown);
        this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
        if (this.toolbarEl) {
          this.toolbarEl.remove();
          this.toolbarEl = null;
        }
      }
    }
  );
}

module.exports = {
  createSelectionToolbarExtension,
  computeToolbarPosition
};
