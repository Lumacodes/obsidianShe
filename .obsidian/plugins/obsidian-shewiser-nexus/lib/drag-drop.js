"use strict";

/**
 * Universal macOS-first Text Drag & Drop for Obsidian (Live Preview + Source + Vim + Reading View).
 * - Uses native DataTransfer (`text/plain`, `Text`, and `text/uri-list` for URLs) — never overwrites user clipboard.
 * - Solves Chromium/Electron's macOS limitation where holding Command (⌘) during `mousedown` on
 *   `contenteditable` text selects text instead of starting an OS drag:
 *   When text is selected and the copy-drag modifier (`Cmd` / `Option`) is held, a lightweight
 *   transparent `draggable="true"` shield layer (`-webkit-user-drag: element`) aligns over the
 *   selected lines. Grabbing and dragging anywhere on that shield triggers a genuine OS-level
 *   `dragstart` that drops cleanly into Safari's search bar, Claude, Terminal, Notes, or Obsidian.
 * - Plain drag (no modifier) remains 100% native move/drag with `text/plain` + `effectAllowed = "all"`.
 * - Executes atomic CM6 `dispatch` transactions for intra-/cross-pane drops, preserving undo/redo & Vim state.
 */

function isCopyModifierHeld(event, mode = "cmd-or-alt") {
  if (!event) return false;
  const cmd = Boolean(event.metaKey);
  const alt = Boolean(event.altKey);
  switch (mode) {
    case "cmd":
      return cmd;
    case "alt":
      return alt;
    case "cmd-alt":
      return cmd && alt;
    case "cmd-or-alt":
    default:
      return cmd || alt;
  }
}

function isShieldModifierKey(event, mode = "cmd-or-alt") {
  if (!event) return false;
  const key = event.key;
  if (mode === "cmd") return key === "Meta";
  if (mode === "alt") return key === "Alt";
  if (mode === "cmd-alt") return key === "Meta" || key === "Alt";
  return key === "Meta" || key === "Alt";
}

function isSingleHttpUrl(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function populateDragDataTransfer(dataTransfer, rawText) {
  if (!dataTransfer || !rawText) return;
  try {
    dataTransfer.setData("text/plain", rawText);
    dataTransfer.setData("Text", rawText);
    if (isSingleHttpUrl(rawText)) {
      dataTransfer.setData("text/uri-list", rawText.trim());
    }
    // Advertise "all" so macOS modifier combos (Cmd, Option, plain drag) are
    // accepted by every external drop target (Safari search bar, Claude, Terminal, etc.).
    dataTransfer.effectAllowed = "all";
  } catch {
    // ignore restricted DataTransfer implementations
  }
}

function createDragGhost(text, isCopy) {
  const el = document.createElement("div");
  el.className = "nexus-drag-ghost";
  const lines = text.split(/\r?\n/);
  const previewRaw = lines[0].trim() || "(whitespace)";
  const preview = previewRaw.length > 42 ? previewRaw.slice(0, 41) + "…" : previewRaw;

  const badge = document.createElement("span");
  badge.className = `nexus-drag-ghost-badge ${isCopy ? "is-copy" : "is-move"}`;
  badge.textContent = isCopy ? "COPY" : "MOVE";

  const meta = document.createElement("span");
  meta.className = "nexus-drag-ghost-meta";
  meta.textContent = lines.length > 1 ? `${lines.length}L · ${text.length}c` : `${text.length}c`;

  const snippet = document.createElement("span");
  snippet.className = "nexus-drag-ghost-text";
  snippet.textContent = preview;

  el.append(badge, meta, snippet);
  document.body.appendChild(el);
  return el;
}

/**
 * Intersects a rect with a viewport clip rect; returns null if empty.
 */
function intersectRect(rect, clip) {
  if (!rect) return null;
  const left = clip ? Math.max(rect.left, clip.left) : rect.left;
  const top = clip ? Math.max(rect.top, clip.top) : rect.top;
  const right = clip ? Math.min(rect.right, clip.right) : rect.right;
  const bottom = clip ? Math.min(rect.bottom, clip.bottom) : rect.bottom;
  if (right - left < 2 || bottom - top < 2) return null;
  return { left, top, right, bottom };
}

/**
 * Merges fragmented horizontal client rects on the same visual line into continuous grab strips.
 */
function mergeLineRects(rawRects, clip = null, maxRects = 80) {
  const clipped = [];
  for (const r of rawRects || []) {
    if (!r || r.width < 1 || r.height < 1) continue;
    const rect = {
      left: r.left,
      top: r.top,
      right: r.right != null ? r.right : r.left + r.width,
      bottom: r.bottom != null ? r.bottom : r.top + r.height
    };
    const hit = intersectRect(rect, clip);
    if (hit) clipped.push(hit);
  }
  if (!clipped.length) return [];

  clipped.sort((a, b) => (Math.abs(a.top - b.top) < 3 ? a.left - b.left : a.top - b.top));

  const merged = [];
  for (const cur of clipped) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.top - cur.top) < 4 &&
      Math.abs(prev.bottom - cur.bottom) < 4
    ) {
      prev.left = Math.min(prev.left, cur.left);
      prev.right = Math.max(prev.right, cur.right);
      prev.top = Math.min(prev.top, cur.top);
      prev.bottom = Math.max(prev.bottom, cur.bottom);
    } else {
      merged.push({ ...cur });
    }
    if (merged.length >= maxRects) break;
  }
  return merged;
}

function collectEditorSelectionRects(view, sel) {
  const clip = view.scrollDOM?.getBoundingClientRect?.() || null;
  const contentRect = view.contentDOM?.getBoundingClientRect?.() || clip;

  // Prefer the browser's exact layout rects when window.getSelection() belongs to this editor
  if (typeof window !== "undefined") {
    const winSel = window.getSelection?.();
    if (
      winSel &&
      !winSel.isCollapsed &&
      winSel.rangeCount > 0 &&
      view.contentDOM?.contains?.(winSel.anchorNode)
    ) {
      try {
        const range = winSel.getRangeAt(0);
        const rects = mergeLineRects(Array.from(range.getClientRects()), clip);
        if (rects.length) return rects;
      } catch {
        // fall through to CM6 coordsAtPos fallback
      }
    }
  }

  // Fallback for Vim visual mode / virtual selections where native DOM range may be collapsed
  const raw = [];
  try {
    const doc = view.state.doc;
    const startLine = doc.lineAt(sel.from).number;
    const endLine = Math.min(doc.lineAt(sel.to).number, startLine + 80);
    for (let ln = startLine; ln <= endLine; ln++) {
      const line = doc.line(ln);
      const from = Math.max(sel.from, line.from);
      const to = Math.min(sel.to, line.to);
      if (from >= to && ln !== startLine && ln !== endLine) continue;
      const a = view.coordsAtPos(from);
      const b = view.coordsAtPos(to);
      if (!a && !b) continue;
      if (a && b && Math.abs(a.top - b.top) < 4) {
        const left = Math.min(a.left, b.left);
        const right = Math.max(a.right, b.right);
        raw.push({
          left,
          top: Math.min(a.top, b.top),
          right: right > left + 2 ? right : left + 12,
          bottom: Math.max(a.bottom, b.bottom)
        });
      } else if (a && b && contentRect) {
        // Soft-wrapped line fallback
        raw.push({
          left: contentRect.left,
          top: Math.min(a.top, b.top),
          right: contentRect.right,
          bottom: Math.max(a.bottom, b.bottom)
        });
      } else {
        const only = a || b;
        raw.push({
          left: contentRect ? contentRect.left : only.left,
          top: only.top,
          right: contentRect ? contentRect.right : only.right + 12,
          bottom: only.bottom
        });
      }
    }
  } catch {
    // ignore layout errors
  }

  return mergeLineRects(raw, clip);
}

/**
 * Core cross-editor move/copy transaction helper (unit-testable without DOM).
 */
function executeCrossEditorDrop({ sourceView, targetView, from, to, text, dropPos, copyMode }) {
  if (!sourceView || !targetView || dropPos == null || !text) return false;
  if (targetView.state.readOnly) return false;

  const sourceMatches = sourceView.state.sliceDoc(from, to) === text;
  if (!copyMode && (!sourceMatches || sourceView.state.readOnly)) {
    return false;
  }

  targetView.dispatch({
    changes: { from: dropPos, insert: text },
    selection: { anchor: dropPos, head: dropPos + text.length },
    userEvent: "input.drop"
  });

  if (!copyMode && sourceMatches && !sourceView.state.readOnly) {
    sourceView.dispatch({
      changes: { from, to, insert: "" },
      userEvent: "move.drop"
    });
  }

  if (typeof targetView.focus === "function") {
    targetView.focus();
  }
  return true;
}

/**
 * Shared DOM draggable shield helper. Only one shield exists at a time.
 */
function mountDragShield({ rects, getText, onDragStart, onDragEnd, onClick }) {
  if (typeof document === "undefined" || !rects || !rects.length) return null;

  const container = document.createElement("div");
  container.className = "nexus-drag-shield";

  let dragStarted = false;
  let pointerHideTimer = null;

  for (const rect of rects) {
    const item = document.createElement("div");
    item.className = "nexus-drag-shield-item";
    item.draggable = true;
    item.style.left = `${Math.round(rect.left - 1)}px`;
    item.style.top = `${Math.round(rect.top - 1)}px`;
    item.style.width = `${Math.max(8, Math.round(rect.right - rect.left + 2))}px`;
    item.style.height = `${Math.max(12, Math.round(rect.bottom - rect.top + 2))}px`;

    item.addEventListener("dragstart", (event) => {
      const text = typeof getText === "function" ? getText() : "";
      if (!text) {
        event.preventDefault();
        return;
      }
      dragStarted = true;
      event.stopPropagation();

      if (typeof onDragStart === "function") {
        onDragStart(event, text);
      }

      // Never remove the dragged node synchronously during dragstart (Chromium aborts the OS drag).
      // Instead disable pointer events on the next macrotask so drops land seamlessly underneath.
      pointerHideTimer = setTimeout(() => {
        container.classList.add("is-dragging");
      }, 0);
    });

    item.addEventListener("dragend", (event) => {
      clearTimeout(pointerHideTimer);
      pointerHideTimer = null;
      if (typeof onDragEnd === "function") {
        onDragEnd(event);
      }
    });

    item.addEventListener("click", (event) => {
      if (dragStarted) {
        dragStarted = false;
        return;
      }
      if (typeof onClick === "function") {
        onClick(event);
      }
    });

    container.appendChild(item);
  }

  document.body.appendChild(container);

  return {
    el: container,
    isDragging() {
      return dragStarted;
    },
    destroy() {
      clearTimeout(pointerHideTimer);
      pointerHideTimer = null;
      container.remove();
    }
  };
}

function createDragDropExtension(
  { EditorView, ViewPlugin, Decoration, StateEffect, StateField },
  getConfig
) {
  const resolveCfg = () => {
    const cfg = typeof getConfig === "function" ? getConfig() : {};
    return {
      enabled: cfg?.enabled !== false,
      modifierMode: cfg?.modifierMode || "cmd-or-alt"
    };
  };

  const setDragSource = StateEffect.define();

  const dragSourceField = StateField.define({
    create() {
      return Decoration.none;
    },
    update(deco, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setDragSource)) {
          if (!eff.value) return Decoration.none;
          return Decoration.set([
            Decoration.mark({ class: "nexus-drag-source" }).range(eff.value.from, eff.value.to)
          ]);
        }
      }
      return tr.docChanged ? deco.map(tr.changes) : deco;
    },
    provide: (f) => EditorView.decorations.from(f)
  });

  let activeDrag = null;
  let activeGhost = null;
  let activeMarkRaf = null;
  const trackedTargetDoms = new Set();

  function cleanupDragUi() {
    if (activeMarkRaf != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(activeMarkRaf);
      activeMarkRaf = null;
    }
    if (activeGhost) {
      activeGhost.remove();
      activeGhost = null;
    }
    for (const dom of trackedTargetDoms) {
      dom.classList.remove("nexus-drop-target");
      delete dom.dataset.dropMode;
    }
    trackedTargetDoms.clear();
    if (activeDrag?.sourceView?.dom?.isConnected) {
      try {
        activeDrag.sourceView.dispatch({ effects: setDragSource.of(null) });
      } catch {
        // view destroyed
      }
    }
    activeDrag = null;
  }

  function scheduleSourceHighlight(view, from, to, expectedDrag) {
    if (typeof requestAnimationFrame !== "function") return;
    activeMarkRaf = requestAnimationFrame(() => {
      activeMarkRaf = null;
      if (activeDrag !== expectedDrag || !view?.dom?.isConnected) return;
      try {
        view.dispatch({ effects: setDragSource.of({ from, to }) });
      } catch {
        // ignore if view closed
      }
    });
  }

  function beginActiveDrag({ view, from, to, rawText, copyLocked, fromShield, dataTransfer }) {
    cleanupDragUi();
    const drag = {
      sourceView: view,
      from,
      to,
      text: rawText,
      copyLocked,
      fromShield: Boolean(fromShield)
    };
    activeDrag = drag;

    if (dataTransfer) {
      populateDragDataTransfer(dataTransfer, rawText);
      try {
        activeGhost = createDragGhost(rawText, copyLocked);
        dataTransfer.setDragImage(activeGhost, -12, -12);
      } catch {
        // ignore if setDragImage unsupported
      }
    }

    // Defer CM6 decoration dispatch past synchronous dragstart so Chromium never aborts the drag.
    scheduleSourceHighlight(view, from, to, drag);
  }

  // Native CM6 facet controlling whether intra-editor drag deletes source on drop
  const dragMovesFacet = EditorView.dragMovesSelection.of((event) => {
    const { enabled, modifierMode } = resolveCfg();
    if (!enabled) return !event.altKey;
    const copyHeld = Boolean(activeDrag?.copyLocked || isCopyModifierHeld(event, modifierMode));
    return !copyHeld;
  });

  // ViewPlugin handles both:
  // 1) Bubble-phase dragstart for plain native drags inside CM6
  // 2) Draggable Cmd/Option shield over active selection for seamless OS drag-out (Safari, Claude, etc.)
  const bubbleDragPlugin = ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.view = view;
        this.shield = null;
        this.isPointerDown = false;

        this.hideShield = ({ force = false } = {}) => {
          if (!this.shield) return;
          if (!force && this.shield.isDragging()) return;
          this.shield.destroy();
          this.shield = null;
        };

        this.tryArmShield = (event) => {
          if (this.isPointerDown) return;
          const { enabled, modifierMode } = resolveCfg();
          if (!enabled || !isCopyModifierHeld(event, modifierMode)) {
            this.hideShield();
            return;
          }
          if (!view.hasFocus) {
            this.hideShield();
            return;
          }
          const sel = view.state.selection.main;
          if (sel.empty) {
            this.hideShield();
            return;
          }
          const rawText = view.state.sliceDoc(sel.from, sel.to);
          if (!rawText) {
            this.hideShield();
            return;
          }

          if (this.shield) {
            if (this.shield.isDragging()) return;
            this.hideShield({ force: true });
          }

          const rects = collectEditorSelectionRects(view, sel);
          if (!rects.length) return;

          this.shield = mountDragShield({
            rects,
            getText: () => {
              const cur = view.state.selection.main;
              return cur.empty ? rawText : view.state.sliceDoc(cur.from, cur.to) || rawText;
            },
            onDragStart: (dragEvent, text) => {
              const cur = view.state.selection.main;
              beginActiveDrag({
                view,
                from: cur.empty ? sel.from : cur.from,
                to: cur.empty ? sel.to : cur.to,
                rawText: text,
                copyLocked: true,
                fromShield: true,
                dataTransfer: dragEvent.dataTransfer
              });
            },
            onDragEnd: () => {
              this.hideShield({ force: true });
              cleanupDragUi();
            },
            onClick: (clickEvent) => {
              this.hideShield({ force: true });
              const pos = view.posAtCoords({ x: clickEvent.clientX, y: clickEvent.clientY }, false);
              if (pos != null) {
                view.dispatch({ selection: { anchor: pos } });
                view.focus();
              }
            }
          });
        };

        this.onPointerDown = () => {
          this.isPointerDown = true;
        };

        this.onPointerUp = (event) => {
          this.isPointerDown = false;
          const { enabled, modifierMode } = resolveCfg();
          if (enabled && isCopyModifierHeld(event, modifierMode)) {
            this.tryArmShield(event);
          }
        };

        this.onKeyDown = (event) => {
          const { enabled, modifierMode } = resolveCfg();
          if (!enabled) {
            this.hideShield();
            return;
          }
          if (isShieldModifierKey(event, modifierMode)) {
            if (!event.repeat) {
              this.tryArmShield(event);
            }
          } else {
            // Non-modifier key pressed (e.g., Cmd+C, Cmd+X, Cmd+P) -> disarm shield silently
            this.hideShield();
          }
        };

        this.onKeyUp = (event) => {
          const { modifierMode } = resolveCfg();
          if (!isCopyModifierHeld(event, modifierMode)) {
            this.hideShield();
          }
        };

        this.onBlur = () => {
          this.isPointerDown = false;
          this.hideShield({ force: true });
        };

        this.onScroll = () => {
          this.hideShield();
        };

        this.onDragStartBubble = (event) => {
          if (activeDrag?.fromShield) return;
          const { enabled, modifierMode } = resolveCfg();
          if (!enabled) return;
          if (event.target?.closest?.(".cm-gutters, .nexus-selection-toolbar")) {
            event.preventDefault();
            return;
          }

          const sel = view.state.selection.main;
          if (sel.empty) return;
          const rawText = view.state.sliceDoc(sel.from, sel.to);
          if (!rawText) return;

          const copyLocked = isCopyModifierHeld(event, modifierMode);
          beginActiveDrag({
            view,
            from: sel.from,
            to: sel.to,
            rawText,
            copyLocked,
            fromShield: false,
            dataTransfer: event.dataTransfer
          });
        };

        this.onDragEnd = () => {
          this.hideShield({ force: true });
          cleanupDragUi();
        };

        view.dom.addEventListener("mousedown", this.onPointerDown);
        window.addEventListener("mouseup", this.onPointerUp);
        window.addEventListener("keydown", this.onKeyDown, true);
        window.addEventListener("keyup", this.onKeyUp, true);
        window.addEventListener("blur", this.onBlur);
        view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
        view.dom.addEventListener("dragstart", this.onDragStartBubble);
        view.dom.addEventListener("dragend", this.onDragEnd);
      }

      update(update) {
        if (update.docChanged || update.focusChanged) {
          this.hideShield();
        } else if (update.selectionSet && update.view.state.selection.main.empty) {
          this.hideShield();
        }
      }

      destroy() {
        this.hideShield({ force: true });
        this.view.dom.removeEventListener("mousedown", this.onPointerDown);
        window.removeEventListener("mouseup", this.onPointerUp);
        window.removeEventListener("keydown", this.onKeyDown, true);
        window.removeEventListener("keyup", this.onKeyUp, true);
        window.removeEventListener("blur", this.onBlur);
        this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
        this.view.dom.removeEventListener("dragstart", this.onDragStartBubble);
        this.view.dom.removeEventListener("dragend", this.onDragEnd);
        if (activeDrag?.sourceView === this.view) {
          cleanupDragUi();
        }
      }
    }
  );

  const handlers = EditorView.domEventHandlers({
    dragover(event, view) {
      const { enabled, modifierMode } = resolveCfg();
      if (!enabled) return false;
      const types = event.dataTransfer?.types;
      const hasText = activeDrag || (types && (types.includes("text/plain") || types.includes("Text")));
      if (!hasText || view.state.readOnly) return false;

      const copyMode = Boolean(activeDrag?.copyLocked || isCopyModifierHeld(event, modifierMode));
      view.dom.classList.add("nexus-drop-target");
      view.dom.dataset.dropMode = copyMode ? "copy" : "move";
      if (event.dataTransfer) {
        try {
          event.dataTransfer.dropEffect = copyMode ? "copy" : "move";
        } catch {
          // ignore
        }
      }
      trackedTargetDoms.add(view.dom);
      return false;
    },

    dragleave(event, view) {
      if (!view.dom.contains(event.relatedTarget)) {
        view.dom.classList.remove("nexus-drop-target");
        delete view.dom.dataset.dropMode;
        trackedTargetDoms.delete(view.dom);
      }
      return false;
    },

    drop(event, view) {
      const { enabled, modifierMode } = resolveCfg();
      const dragSnapshot = activeDrag;
      if (!enabled || !dragSnapshot) {
        cleanupDragUi();
        return false;
      }

      const copyMode = Boolean(dragSnapshot.copyLocked || isCopyModifierHeld(event, modifierMode));

      // Intra-editor drop
      if (dragSnapshot.sourceView === view) {
        // Shield-initiated drags did not go through CM6's native dragstart, so apply directly.
        if (dragSnapshot.fromShield) {
          const dropPos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
          cleanupDragUi();
          if (dropPos == null || view.state.readOnly) return false;
          // Dropping right back onto the selected range itself is a safe no-op
          if (dropPos >= dragSnapshot.from && dropPos <= dragSnapshot.to) {
            event.preventDefault();
            event.stopPropagation();
            return true;
          }
          view.dispatch({
            changes: { from: dropPos, insert: dragSnapshot.text },
            selection: { anchor: dropPos, head: dropPos + dragSnapshot.text.length },
            userEvent: "input.drop"
          });
          if (typeof view.focus === "function") view.focus();
          event.preventDefault();
          event.stopPropagation();
          return true;
        }

        // Native intra-editor drag: delegate to CM6 which honors dragMovesSelection facet
        queueMicrotask(() => cleanupDragUi());
        return false;
      }

      // Cross-editor drop inside Obsidian
      const dropPos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
      if (dropPos == null) {
        cleanupDragUi();
        return false;
      }

      const applied = executeCrossEditorDrop({
        sourceView: dragSnapshot.sourceView,
        targetView: view,
        from: dragSnapshot.from,
        to: dragSnapshot.to,
        text: dragSnapshot.text,
        dropPos,
        copyMode
      });

      cleanupDragUi();
      if (applied) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      return false;
    }
  });

  return [dragSourceField, dragMovesFacet, bubbleDragPlugin, handlers];
}

/**
 * Attaches the same draggable Cmd/Option shield for Reading View (non-CM6) selections.
 * Returns a cleanup function for plugin `onunload`.
 */
function attachReadingViewDragShield(getConfig) {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};

  const resolveCfg = () => {
    const cfg = typeof getConfig === "function" ? getConfig() : {};
    return {
      enabled: cfg?.enabled !== false,
      modifierMode: cfg?.modifierMode || "cmd-or-alt"
    };
  };

  let shield = null;
  let ghost = null;
  let isPointerDown = false;

  const hideShield = ({ force = false } = {}) => {
    if (!shield) return;
    if (!force && shield.isDragging()) return;
    shield.destroy();
    shield = null;
  };

  const cleanupGhost = () => {
    if (ghost) {
      ghost.remove();
      ghost = null;
    }
  };

  const tryArm = (event) => {
    if (isPointerDown) return;
    const { enabled, modifierMode } = resolveCfg();
    if (!enabled || !isCopyModifierHeld(event, modifierMode)) {
      hideShield();
      return;
    }
    const winSel = window.getSelection?.();
    if (!winSel || winSel.isCollapsed || winSel.rangeCount === 0) {
      hideShield();
      return;
    }
    const anchorEl = winSel.anchorNode?.nodeType === 1 ? winSel.anchorNode : winSel.anchorNode?.parentElement;
    if (!anchorEl) return;
    // CM6 editor selections are handled by createDragDropExtension
    if (anchorEl.closest?.(".cm-editor")) return;
    const previewRoot = anchorEl.closest?.(".markdown-preview-view");
    if (!previewRoot) return;

    const rawText = winSel.toString();
    if (!rawText) return;

    const clip = previewRoot.getBoundingClientRect?.() || null;
    let rects = [];
    try {
      rects = mergeLineRects(Array.from(winSel.getRangeAt(0).getClientRects()), clip);
    } catch {
      return;
    }
    if (!rects.length) return;

    hideShield({ force: true });
    shield = mountDragShield({
      rects,
      getText: () => window.getSelection?.()?.toString?.() || rawText,
      onDragStart: (dragEvent, text) => {
        if (dragEvent.dataTransfer) {
          populateDragDataTransfer(dragEvent.dataTransfer, text);
          try {
            cleanupGhost();
            ghost = createDragGhost(text, true);
            dragEvent.dataTransfer.setDragImage(ghost, -12, -12);
          } catch {
            // ignore
          }
        }
      },
      onDragEnd: () => {
        cleanupGhost();
        hideShield({ force: true });
      },
      onClick: () => {
        hideShield({ force: true });
        try { window.getSelection?.()?.removeAllRanges?.(); } catch {}
      }
    });
  };

  const onMouseDown = () => { isPointerDown = true; };
  const onMouseUp = (e) => {
    isPointerDown = false;
    const { enabled, modifierMode } = resolveCfg();
    if (enabled && isCopyModifierHeld(e, modifierMode)) tryArm(e);
  };
  const onKeyDown = (e) => {
    const { enabled, modifierMode } = resolveCfg();
    if (!enabled) { hideShield(); return; }
    if (isShieldModifierKey(e, modifierMode)) {
      if (!e.repeat) tryArm(e);
    } else {
      hideShield();
    }
  };
  const onKeyUp = (e) => {
    const { modifierMode } = resolveCfg();
    if (!isCopyModifierHeld(e, modifierMode)) hideShield();
  };
  const onBlur = () => {
    isPointerDown = false;
    cleanupGhost();
    hideShield({ force: true });
  };
  const onScroll = () => hideShield();

  document.addEventListener("mousedown", onMouseDown, true);
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", onBlur);
  document.addEventListener("scroll", onScroll, true);

  return () => {
    cleanupGhost();
    hideShield({ force: true });
    document.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("scroll", onScroll, true);
  };
}

module.exports = {
  isCopyModifierHeld,
  isShieldModifierKey,
  isSingleHttpUrl,
  populateDragDataTransfer,
  mergeLineRects,
  createDragDropExtension,
  attachReadingViewDragShield,
  executeCrossEditorDrop
};
