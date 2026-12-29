"use strict";

/**
 * Smooth Character-by-Character (Grapheme-Safe) CM6 Typing Animator.
 * - Uses CodeMirror 6 incremental transactions (`dispatch`) rather than synthetic keyboard events.
 * - Preserves Unicode combining marks (Bengali/Hindi) and emoji via `Intl.Segmenter`.
 * - Decorates active typing line (`#002c38`) and leading character (`#34c5b9`) matching Neovim AgyTyping.
 * - Supports Pause, Resume, Cancel (preserving inserted text), Instant Finish, and concurrent-edit safety.
 */

const GRAPHEME_SEG = typeof Intl !== "undefined" && Intl.Segmenter
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function splitGraphemes(text) {
  const s = String(text || "");
  if (!s) return [];
  if (GRAPHEME_SEG) {
    return Array.from(GRAPHEME_SEG.segment(s), (seg) => seg.segment);
  }
  return Array.from(s);
}

function createTypingExtension({ EditorView, Decoration, StateEffect, StateField }) {
  const setTypingCursor = StateEffect.define();

  const typingField = StateField.define({
    create() {
      return Decoration.none;
    },
    update(deco, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setTypingCursor)) {
          const val = eff.value;
          if (!val || val.pos == null || val.pos < 0 || val.pos > tr.newDoc.length) {
            return Decoration.none;
          }
          const items = [];
          const line = tr.newDoc.lineAt(val.pos);
          items.push(Decoration.line({ class: "nexus-typing-line" }).range(line.from));
          if (val.charFrom != null && val.charFrom >= 0 && val.charTo <= tr.newDoc.length && val.charFrom < val.charTo) {
            items.push(Decoration.mark({ class: "nexus-typing-char" }).range(val.charFrom, val.charTo));
          }
          return Decoration.set(items, true);
        }
      }
      return tr.docChanged ? deco.map(tr.changes) : deco;
    },
    provide: (f) => EditorView.decorations.from(f)
  });

  return { typingField, setTypingCursor };
}

class TypingAnimatorManager {
  constructor({ setTypingCursor, isolateHistory = null, Notice }) {
    this.setTypingCursor = setTypingCursor;
    this.isolateHistory = isolateHistory;
    this.Notice = Notice;
    this.activeSession = null;
    this.controlEl = null;
  }

  isRunning() {
    return Boolean(this.activeSession && this.activeSession.status !== "done" && this.activeSession.status !== "cancelled");
  }

  /**
   * Starts smooth grapheme-by-grapheme insertion at `insertPos` inside `editorView`.
   * When `replaceTo > insertPos`, replaces that range cleanly first (matching minimal diff animation).
   */
  start({ editorView, insertPos, replaceTo = null, text, speedCps = 120, onComplete = null, onCancel = null }) {
    this.cancel();

    const graphemes = splitGraphemes(text);
    const hasDeletion = typeof replaceTo === "number" && replaceTo > insertPos;
    if (!editorView || (!graphemes.length && !hasDeletion)) {
      if (onComplete) onComplete({ startPos: insertPos, endPos: insertPos });
      return null;
    }

    const session = {
      editorView,
      startPos: insertPos,
      cursorPos: insertPos,
      graphemes,
      index: 0,
      speedCps: Math.max(20, Math.min(600, Number(speedCps) || 120)),
      status: "running", // running | paused | done | cancelled
      timer: null,
      isSelfDispatch: false,
      historyIsolated: false,
      onComplete,
      onCancel
    };
    this.activeSession = session;

    if (hasDeletion && editorView.dom?.isConnected && !editorView.state?.readOnly) {
      const annotations = this.isolateHistory ? [this.isolateHistory.of("before")] : [];
      session.isSelfDispatch = true;
      try {
        editorView.dispatch({
          changes: { from: insertPos, to: replaceTo, insert: "" },
          selection: { anchor: insertPos },
          scrollIntoView: true,
          userEvent: "input.type",
          annotations
        });
        session.historyIsolated = true;
      } finally {
        session.isSelfDispatch = false;
      }
      if (!graphemes.length) {
        this.finish();
        return session;
      }
    }

    this._mountControls();
    this._scheduleNextTick(session);
    return session;
  }

  _scheduleNextTick(session) {
    if (this.activeSession !== session || session.status !== "running") return;
    const intervalMs = 24;
    const charsPerTick = Math.max(1, Math.round((session.speedCps * intervalMs) / 1000));
    session.timer = setTimeout(() => {
      if (this.activeSession !== session || session.status !== "running") return;
      if (!session.editorView?.dom?.isConnected || session.editorView.state?.readOnly) {
        this.cancel("Editor closed or became read-only.");
        return;
      }

      const slice = session.graphemes.slice(session.index, session.index + charsPerTick);
      if (!slice.length) {
        this.finish();
        return;
      }
      const chunk = slice.join("");
      const prevPos = session.cursorPos;
      const nextPos = prevPos + chunk.length;
      const lastG = slice[slice.length - 1];
      const charFrom = lastG === "\n" ? null : nextPos - lastG.length;
      const charTo = lastG === "\n" ? null : nextPos;

      const annotations = [];
      if (!session.historyIsolated && this.isolateHistory) {
        annotations.push(this.isolateHistory.of("before"));
        session.historyIsolated = true;
      }

      session.isSelfDispatch = true;
      try {
        session.editorView.dispatch({
          changes: { from: prevPos, to: prevPos, insert: chunk },
          selection: { anchor: nextPos },
          scrollIntoView: true,
          userEvent: "input.type",
          annotations,
          effects: this.setTypingCursor.of({ pos: nextPos, charFrom, charTo })
        });
      } finally {
        session.isSelfDispatch = false;
      }

      session.cursorPos = nextPos;
      session.index += slice.length;
      this._updateControls();

      if (session.index >= session.graphemes.length) {
        this.finish();
      } else {
        this._scheduleNextTick(session);
      }
    }, intervalMs);
  }

  /**
   * Called from an EditorView.updateListener so concurrent user edits map `startPos`/`cursorPos` safely
   * or pause if the user edits directly inside the active insertion range.
   */
  handleExternalUpdate(update) {
    const s = this.activeSession;
    if (!s || s.editorView !== update.view || s.isSelfDispatch || !update.docChanged) return;
    if (s.status === "done" || s.status === "cancelled") return;

    let editedInsideSpan = false;
    update.changes.iterChangedRanges((fromA, toA) => {
      if (fromA > s.startPos && toA < s.cursorPos) {
        editedInsideSpan = true;
      }
    });

    s.startPos = update.changes.mapPos(s.startPos, 1);
    s.cursorPos = update.changes.mapPos(s.cursorPos, 1);

    if (editedInsideSpan && s.status === "running") {
      this.pause("Paused typing animation due to edit inside active block.");
    }
  }

  pause(noticeMsg = null) {
    const s = this.activeSession;
    if (!s || s.status !== "running") return;
    clearTimeout(s.timer);
    s.timer = null;
    s.status = "paused";
    this._updateControls();
    if (noticeMsg && this.Notice) new this.Notice(noticeMsg);
  }

  resume() {
    const s = this.activeSession;
    if (!s || s.status !== "paused") return;
    s.status = "running";
    this._updateControls();
    this._scheduleNextTick(s);
  }

  finishInstantly() {
    const s = this.activeSession;
    if (!s || s.status === "done" || s.status === "cancelled") return;
    clearTimeout(s.timer);
    s.timer = null;

    const remaining = s.graphemes.slice(s.index).join("");
    if (remaining && s.editorView?.dom?.isConnected && !s.editorView.state?.readOnly) {
      const prevPos = s.cursorPos;
      const nextPos = prevPos + remaining.length;
      s.isSelfDispatch = true;
      try {
        s.editorView.dispatch({
          changes: { from: prevPos, to: prevPos, insert: remaining },
          selection: { anchor: nextPos },
          scrollIntoView: true,
          userEvent: "input.type",
          effects: this.setTypingCursor.of(null)
        });
      } finally {
        s.isSelfDispatch = false;
      }
      s.cursorPos = nextPos;
      s.index = s.graphemes.length;
    }
    this.finish();
  }

  finish() {
    const s = this.activeSession;
    if (!s) return;
    clearTimeout(s.timer);
    s.timer = null;
    s.status = "done";
    if (s.editorView?.dom?.isConnected) {
      s.isSelfDispatch = true;
      try {
        s.editorView.dispatch({
          selection: { anchor: s.startPos, head: s.cursorPos },
          scrollIntoView: true,
          effects: this.setTypingCursor.of(null)
        });
      } finally {
        s.isSelfDispatch = false;
      }
    }
    const cb = s.onComplete;
    const result = { startPos: s.startPos, endPos: s.cursorPos };
    this.activeSession = null;
    this._unmountControls();
    if (cb) cb(result);
  }

  cancel(noticeMsg = null) {
    const s = this.activeSession;
    if (!s) return;
    clearTimeout(s.timer);
    s.timer = null;
    s.status = "cancelled";
    if (s.editorView?.dom?.isConnected) {
      s.isSelfDispatch = true;
      try {
        s.editorView.dispatch({
          effects: this.setTypingCursor.of(null)
        });
      } catch {} finally {
        s.isSelfDispatch = false;
      }
    }
    const cb = s.onCancel;
    const partial = { startPos: s.startPos, endPos: s.cursorPos, insertedCount: s.index };
    this.activeSession = null;
    this._unmountControls();
    if (noticeMsg && this.Notice) new this.Notice(noticeMsg);
    if (cb) cb(partial);
  }

  _mountControls() {
    if (typeof document === "undefined") return;
    this._unmountControls();
    const el = document.createElement("div");
    el.className = "nexus-typing-pill";

    const label = document.createElement("span");
    label.className = "nexus-typing-label";
    el.appendChild(label);

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "nexus-mini-btn";
    pauseBtn.addEventListener("click", () => {
      if (!this.activeSession) return;
      if (this.activeSession.status === "running") this.pause();
      else if (this.activeSession.status === "paused") this.resume();
    });
    el.appendChild(pauseBtn);

    const instantBtn = document.createElement("button");
    instantBtn.type = "button";
    instantBtn.className = "nexus-mini-btn";
    instantBtn.textContent = "Instant";
    instantBtn.addEventListener("click", () => this.finishInstantly());
    el.appendChild(instantBtn);

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "nexus-mini-btn nexus-btn-danger";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => this.cancel("Typing animation cancelled (inserted text kept)."));
    el.appendChild(cancelBtn);

    document.body.appendChild(el);
    this.controlEl = { el, label, pauseBtn };
    this._updateControls();
  }

  _updateControls() {
    if (!this.controlEl || !this.activeSession) return;
    const s = this.activeSession;
    const pct = s.graphemes.length ? Math.round((s.index / s.graphemes.length) * 100) : 100;
    this.controlEl.label.textContent = s.status === "paused" ? `Paused · ${pct}%` : `Typing · ${pct}%`;
    this.controlEl.pauseBtn.textContent = s.status === "paused" ? "Resume" : "Pause";
  }

  _unmountControls() {
    if (this.controlEl?.el) {
      this.controlEl.el.remove();
      this.controlEl = null;
    }
  }
}

module.exports = {
  splitGraphemes,
  createTypingExtension,
  TypingAnimatorManager
};
