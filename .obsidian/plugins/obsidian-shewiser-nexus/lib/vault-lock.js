"use strict";

const crypto = require("crypto");
const path = require("path");
const { VaultCryptoSession } = require("./vault-crypto");

const DEFAULT_LOCKED_FOLDERS = ["Vault"];

function normalizeVaultPath(filePath) {
  return String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function parseLockedFolders(rawFolders) {
  if (Array.isArray(rawFolders)) {
    return rawFolders.map(normalizeVaultPath).filter(Boolean);
  }
  if (typeof rawFolders === "string") {
    return rawFolders
      .split(/[,\n]+/)
      .map(normalizeVaultPath)
      .filter(Boolean);
  }
  return [...DEFAULT_LOCKED_FOLDERS];
}

/**
 * Returns true if `filePath` is a protected folder itself or lives inside one.
 * Always matches case-insensitively on macOS paths.
 */
function isProtectedPath(filePath, lockedFolders = DEFAULT_LOCKED_FOLDERS) {
  const norm = normalizeVaultPath(filePath).toLowerCase();
  if (!norm) return false;
  // Always block Obsidian config, plugin secrets, and sensitive personal profile from AI auto-indexing/context
  if (
    norm === ".obsidian" ||
    norm.startsWith(".obsidian/") ||
    norm.endsWith("/data.json") ||
    norm === "data.json" ||
    norm === "personality.md"
  ) {
    return true;
  }
  const folders = parseLockedFolders(lockedFolders);
  for (const folder of folders) {
    const f = folder.toLowerCase();
    if (!f) continue;
    if (norm === f || norm.startsWith(`${f}/`)) {
      return true;
    }
  }
  return false;
}

function hashPasscode(passcode) {
  const clean = String(passcode || "");
  if (!clean) throw new Error("Passcode cannot be empty.");
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(clean, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPasscode(passcode, storedHash) {
  if (!storedHash || typeof storedHash !== "string") return false;
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(passcode || ""), salt, 32);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Manages Obsidian leaf-level locking & File Explorer lock indicators for protected folders.
 * Unlock state lives strictly in memory and resets on reload, manual lock, or idle timeout.
 */
class VaultLockManager {
  constructor(app, getSettings, persistSettings, Notice, getVaultBasePath = null) {
    this.app = app;
    this.getSettings = getSettings;
    this.persistSettings = persistSettings;
    this.Notice = Notice;
    this.getVaultBasePath = getVaultBasePath;
    this.crypto = new VaultCryptoSession();
    this.unlocked = false;
    this._idleTimer = null;
    this._lastActivityAt = 0;
    this._hadOpenProtectedLeaf = false;
    this._unlockGraceUntil = 0;
    this._overlays = new WeakMap();
    this._explorerObserver = null;
    this._decorateTimer = null;
    this._isDecorating = false;
    this._lifecycleCleanup = null;
  }

  _isEncryptionEnabled() {
    const s = this.getSettings() || {};
    return s.vaultEncryptAtRest !== false;
  }

  _getProtectedAbsFolders() {
    const base = typeof this.getVaultBasePath === "function" ? this.getVaultBasePath() : "";
    if (!base) return [];
    return this.getLockedFolders().map((f) => path.join(base, f));
  }

  getEncryptionStats() {
    let encrypted = 0;
    let plaintext = 0;
    let hiddenNames = 0;
    let hasManifest = false;
    let total = 0;
    for (const absDir of this._getProtectedAbsFolders()) {
      const c = this.crypto.countEncryptedFilesSync(absDir);
      encrypted += c.encrypted;
      plaintext += c.plaintext;
      hiddenNames += c.hiddenNames || 0;
      hasManifest = hasManifest || Boolean(c.hasManifest);
      total += c.total;
    }
    return { encrypted, plaintext, hiddenNames, hasManifest, total };
  }

  getLockedFolders() {
    const s = this.getSettings() || {};
    return parseLockedFolders(s.protectedFolders ?? DEFAULT_LOCKED_FOLDERS);
  }

  isEnabled() {
    const s = this.getSettings() || {};
    return s.vaultLockEnabled !== false;
  }

  hasPasscode() {
    const s = this.getSettings() || {};
    return Boolean(s.vaultLockHash && typeof s.vaultLockHash === "string" && s.vaultLockHash.includes(":"));
  }

  isPathProtected(filePath) {
    return isProtectedPath(filePath, this.getLockedFolders());
  }

  isLocked() {
    if (!this.isEnabled()) return false;
    return !this.unlocked;
  }

  _getIdleTimeoutMs() {
    const s = this.getSettings() || {};
    const mins = Number(s.vaultLockAutoLockMinutes);
    const effectiveMins = Number.isFinite(mins) && mins >= 1 ? mins : 5;
    return effectiveMins * 60 * 1000;
  }

  hasOpenProtectedLeaf() {
    const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
    return leaves.some((leaf) => this.isPathProtected(leaf?.view?.file?.path || ""));
  }

  async setPasscode(newPasscode) {
    const s = this.getSettings();
    const stats = this.getEncryptionStats();
    // Never overwrite the passcode while encrypted files exist and are locked,
    // otherwise those files would be stranded under the old passcode.
    if (stats.encrypted > 0 && !this.unlocked) {
      throw new Error(
        `Unlock Vault/ first before changing your passcode (${stats.encrypted} encrypted note(s) would become unrecoverable).`
      );
    }
    s.vaultLockHash = hashPasscode(newPasscode);
    s.vaultLockEnabled = true;
    const saltB64 = this.crypto.unlockWithPasscode(newPasscode, "");
    s.vaultEncSalt = saltB64;
    await this.persistSettings();
    this.unlocked = true;
    this._hadOpenProtectedLeaf = this.hasOpenProtectedLeaf();
    this._resetIdleTimer();
    this.refreshAllLeaves();
    this.decorateFileExplorer();
  }

  tryUnlock(passcode) {
    const s = this.getSettings() || {};
    if (!this.hasPasscode()) return false;
    if (!verifyPasscode(passcode, s.vaultLockHash)) return false;

    // Remember which opaque encrypted tabs are open BEFORE renaming them back on disk,
    // so we can seamlessly reopen their restored original filenames without auto-relocking.
    const leavesToReopen = [];
    const mdLeaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
    for (const leaf of mdLeaves) {
      const p = leaf?.view?.file?.path || "";
      if (p && this.isPathProtected(p)) {
        leavesToReopen.push({ leaf, oldPath: p });
      }
    }

    const saltB64 = this.crypto.unlockWithPasscode(passcode, s.vaultEncSalt || "");
    if (!s.vaultEncSalt) {
      s.vaultEncSalt = saltB64;
      Promise.resolve(this.persistSettings?.()).catch(() => {});
    }

    const globalRenameMap = {};
    if (this._isEncryptionEnabled()) {
      let failedCount = 0;
      const base = typeof this.getVaultBasePath === "function" ? this.getVaultBasePath() : "";
      for (const folder of this.getLockedFolders()) {
        const absDir = base ? path.join(base, folder) : "";
        if (!absDir) continue;
        const res = this.crypto.decryptFolderSync(absDir, passcode);
        failedCount += res.failed.length;
        for (const [encRel, origRel] of Object.entries(res.fileRenameMap || {})) {
          globalRenameMap[`${folder}/${encRel}`] = `${folder}/${origRel}`;
        }
      }
      if (failedCount > 0 && this.Notice) {
        new this.Notice(`Warning: ${failedCount} note(s) could not be decrypted and were left untouched.`);
      }
    }

    // Hold off close-based auto-lock briefly while Obsidian's file watcher indexes the restored names.
    this._unlockGraceUntil = Date.now() + 2500;
    this.unlocked = true;
    this._hadOpenProtectedLeaf = leavesToReopen.length > 0 || this.hasOpenProtectedLeaf();
    this._resetIdleTimer();
    this.refreshAllLeaves();
    this.decorateFileExplorer();

    // Seamlessly reopen any tab whose opaque filename was just restored to its real title.
    for (const entry of leavesToReopen) {
      const newPath = globalRenameMap[entry.oldPath];
      if (!newPath || newPath === entry.oldPath) continue;
      this._reopenRestoredFile(entry.leaf, newPath);
    }

    return true;
  }

  _reopenRestoredFile(leaf, targetPath, attempt = 0) {
    if (!this.unlocked) return;
    const f = this.app?.vault?.getAbstractFileByPath?.(targetPath);
    if (f && typeof leaf?.openFile === "function") {
      Promise.resolve(leaf.openFile(f))
        .then(() => {
          if (this.hasOpenProtectedLeaf()) {
            this._hadOpenProtectedLeaf = true;
          }
          this.refreshAllLeaves();
        })
        .catch(() => {});
      return;
    }
    if (attempt < 15) {
      setTimeout(() => this._reopenRestoredFile(leaf, targetPath, attempt + 1), 120);
    }
  }

  lock({ notify = true, reason = "manual" } = {}) {
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    const wasUnlocked = this.unlocked;

    let encryptedNow = 0;
    let renamedFilesNow = 0;
    let renamedDirsNow = 0;
    let failedCount = 0;
    if (this._isEncryptionEnabled() && this.crypto.hasSessionKey()) {
      for (const absDir of this._getProtectedAbsFolders()) {
        const res = this.crypto.encryptFolderSync(absDir, { encryptNames: true });
        encryptedNow += res.encrypted;
        renamedFilesNow += res.renamedFiles || 0;
        renamedDirsNow += res.renamedDirs || 0;
        failedCount += res.failed.length;
      }
    }
    // Always wipe derived AES-256 keys from memory on lock
    this.crypto.clear();

    this.unlocked = false;
    this._hadOpenProtectedLeaf = false;
    this._unlockGraceUntil = 0;
    this._lastActivityAt = 0;
    this.refreshAllLeaves();
    this.decorateFileExplorer();
    if (notify && (wasUnlocked || reason === "manual") && this.Notice) {
      const parts = [];
      if (encryptedNow > 0) parts.push(`${encryptedNow} note(s) encrypted`);
      if (renamedFilesNow > 0 || renamedDirsNow > 0) parts.push("titles & folders hidden");
      const encSuffix = parts.length ? ` · ${parts.join(" · ")} (AES-256-GCM).` : "";
      const warnSuffix = failedCount > 0 ? ` (${failedCount} failed!)` : "";
      const msg = reason === "closed"
        ? `Protected folder auto-locked (closed)${encSuffix}${warnSuffix}`
        : reason === "idle"
        ? `Protected folder auto-locked (idle timeout)${encSuffix}${warnSuffix}`
        : `Protected folder locked${encSuffix}${warnSuffix}`;
      new this.Notice(msg);
    }
  }

  checkIdleExpired() {
    if (!this.unlocked || !this._lastActivityAt) return false;
    if (Date.now() - this._lastActivityAt >= this._getIdleTimeoutMs()) {
      this.lock({ notify: true, reason: "idle" });
      return true;
    }
    return false;
  }

  reconcileOpenLeaves() {
    if (!this.isEnabled()) {
      this._hadOpenProtectedLeaf = false;
      this.refreshAllLeaves();
      return;
    }
    if (this.checkIdleExpired()) {
      return;
    }
    const hasOpen = this.hasOpenProtectedLeaf();
    if (this.unlocked && this._hadOpenProtectedLeaf && !hasOpen) {
      // During the short post-unlock grace window, Obsidian's file watcher is still
      // replacing the deleted opaque `.enc.md` tab with the restored original filename.
      if (Date.now() < this._unlockGraceUntil) {
        this.refreshAllLeaves();
        return;
      }
      // Last open protected tab was closed or navigated away -> auto-lock immediately!
      this.lock({ notify: true, reason: "closed" });
      return;
    }
    if (this.unlocked && hasOpen) {
      this._hadOpenProtectedLeaf = true;
    }
    this.refreshAllLeaves();
  }

  touchActivity({ leaf = null } = {}) {
    if (!this.unlocked) return;
    if (this.checkIdleExpired()) return;
    // Only reset the idle timer when interacting with a protected note itself.
    if (leaf) {
      const p = leaf?.view?.file?.path || "";
      if (!this.isPathProtected(p)) return;
    }
    this._resetIdleTimer();
  }

  _resetIdleTimer() {
    clearTimeout(this._idleTimer);
    this._lastActivityAt = Date.now();
    this._idleTimer = setTimeout(() => {
      if (this.unlocked) {
        this.lock({ notify: true, reason: "idle" });
      }
    }, this._getIdleTimeoutMs());
  }

  startLifecycleListeners() {
    if (this._lifecycleCleanup || typeof window === "undefined" || typeof document === "undefined") return;
    const onFocusOrVisibility = () => {
      this.checkIdleExpired();
    };
    const onActiveInteraction = () => {
      if (!this.unlocked) return;
      const activeFile = this.app?.workspace?.getActiveFile?.();
      if (activeFile && this.isPathProtected(activeFile.path)) {
        this.touchActivity();
      }
    };
    const onBeforeUnload = () => {
      if (this.unlocked) {
        this.lock({ notify: false });
      }
    };
    window.addEventListener("focus", onFocusOrVisibility);
    document.addEventListener("visibilitychange", onFocusOrVisibility);
    document.addEventListener("keydown", onActiveInteraction, true);
    document.addEventListener("mousedown", onActiveInteraction, true);
    window.addEventListener("beforeunload", onBeforeUnload);
    this._lifecycleCleanup = () => {
      window.removeEventListener("focus", onFocusOrVisibility);
      document.removeEventListener("visibilitychange", onFocusOrVisibility);
      document.removeEventListener("keydown", onActiveInteraction, true);
      document.removeEventListener("mousedown", onActiveInteraction, true);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }

  refreshAllLeaves() {
    const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
    for (const leaf of leaves) {
      this.applyToLeaf(leaf);
    }
    this.decorateFileExplorer();
  }

  applyToLeaf(leaf) {
    const view = leaf?.view;
    if (!view || !view.containerEl) return;
    const filePath = view.file?.path || "";
    const shouldLock = this.isEnabled() && this.isPathProtected(filePath) && !this.unlocked;

    const existing = this._overlays.get(view.containerEl);
    if (!shouldLock) {
      view.containerEl.classList.remove("nexus-leaf-locked");
      if (existing) {
        existing.remove();
        this._overlays.delete(view.containerEl);
      }
      return;
    }

    view.containerEl.classList.add("nexus-leaf-locked");
    if (existing && existing.isConnected) {
      return;
    }

    const overlay = this._buildOverlay(filePath);
    view.containerEl.appendChild(overlay);
    this._overlays.set(view.containerEl, overlay);
  }

  _buildOverlay(filePath) {
    const wrap = document.createElement("div");
    wrap.className = "nexus-lock-overlay";

    const card = document.createElement("div");
    card.className = "nexus-lock-card";

    const icon = document.createElement("div");
    icon.className = "nexus-lock-icon";
    icon.textContent = "LOCKED";

    const title = document.createElement("div");
    title.className = "nexus-lock-title";
    title.textContent = this.hasPasscode() ? "Protected Folder" : "Set Passcode for Vault/";

    const sub = document.createElement("div");
    sub.className = "nexus-lock-sub";
    const stats = this.getEncryptionStats();
    const encLine = this._isEncryptionEnabled()
      ? stats.encrypted > 0 || stats.hasManifest
        ? `AES-256-GCM encrypted at rest (${stats.encrypted} encrypted${stats.hiddenNames ? `, ${stats.hiddenNames} titles hidden` : ""}${stats.plaintext ? `, ${stats.plaintext} pending` : ""}).`
        : "AES-256-GCM encryption enabled (contents, titles & subfolders encrypt on lock/close)."
      : "UI lock only (encryption disabled in settings).";
    sub.textContent = this.hasPasscode()
      ? `Enter passcode to unlock & decrypt. ${encLine} AI & Antigravity never read this folder.`
      : `Create a passcode to lock & encrypt ${this.getLockedFolders().join(", ")}/. ${encLine}`;

    const form = document.createElement("form");
    form.className = "nexus-lock-form";

    const input1 = document.createElement("input");
    input1.type = "password";
    input1.className = "nexus-lock-input";
    input1.placeholder = this.hasPasscode() ? "Enter passcode…" : "New passcode (min 4 chars)…";
    input1.autocomplete = "off";

    let input2 = null;
    if (!this.hasPasscode()) {
      input2 = document.createElement("input");
      input2.type = "password";
      input2.className = "nexus-lock-input";
      input2.placeholder = "Confirm passcode…";
      input2.autocomplete = "off";
    }

    const errEl = document.createElement("div");
    errEl.className = "nexus-lock-error";

    const btn = document.createElement("button");
    btn.type = "submit";
    btn.className = "nexus-btn nexus-btn-send nexus-lock-btn";
    btn.textContent = this.hasPasscode() ? "Unlock" : "Set Passcode & Unlock";

    form.appendChild(input1);
    if (input2) form.appendChild(input2);
    form.appendChild(errEl);
    form.appendChild(btn);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const v1 = input1.value;
      if (!this.hasPasscode()) {
        if (!v1 || v1.length < 4) {
          errEl.textContent = "Passcode must be at least 4 characters.";
          return;
        }
        if (v1 !== input2.value) {
          errEl.textContent = "Passcodes do not match.";
          return;
        }
        await this.setPasscode(v1);
        if (this.Notice) new this.Notice("Folder passcode set and unlocked.");
        return;
      }

      if (this.tryUnlock(v1)) {
        if (this.Notice) new this.Notice("Protected folder unlocked (auto-locks after idle).");
      } else {
        errEl.textContent = "Incorrect passcode.";
        input1.value = "";
        input1.focus();
      }
    });

    card.append(icon, title, sub, form);
    wrap.appendChild(card);

    // Stop clicks/keystrokes from leaking to the hidden editor underneath
    for (const evtName of ["keydown", "keyup", "keypress", "mousedown", "click", "contextmenu"]) {
      wrap.addEventListener(evtName, (ev) => {
        if (evtName === "keydown" && ev.key === "Escape") return;
        ev.stopPropagation();
      });
    }

    setTimeout(() => {
      try { input1.focus(); } catch {}
    }, 30);

    return wrap;
  }

  decorateFileExplorer() {
    if (this._isDecorating) return;
    this._isDecorating = true;
    try {
      const folders = this.getLockedFolders();
      const enabled = this.isEnabled();
      const locked = this.isLocked() && enabled;
      const nodes = document.querySelectorAll?.(".nav-folder-title[data-path]") || [];
      for (const el of nodes) {
        const p = el.getAttribute("data-path") || "";
        const isTarget = folders.some((f) => f.toLowerCase() === normalizeVaultPath(p).toLowerCase());
        if (!isTarget) continue;

        let badge = el.querySelector(".nexus-folder-lock-badge");
        if (!enabled) {
          if (badge) badge.remove();
          if (el.classList.contains("nexus-folder-is-locked")) {
            el.classList.remove("nexus-folder-is-locked");
          }
          continue;
        }
        const desiredText = locked ? "locked" : "unlocked";
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "nexus-folder-lock-badge";
          badge.textContent = desiredText;
          if (!locked) badge.classList.add("is-unlocked");
          el.appendChild(badge);
        } else {
          if (badge.textContent !== desiredText) {
            badge.textContent = desiredText;
          }
          const hasUnlocked = badge.classList.contains("is-unlocked");
          if (hasUnlocked !== !locked) {
            badge.classList.toggle("is-unlocked", !locked);
          }
        }
        if (el.classList.contains("nexus-folder-is-locked") !== locked) {
          el.classList.toggle("nexus-folder-is-locked", locked);
        }
      }
    } finally {
      this._isDecorating = false;
    }
  }

  _scheduleDecorate() {
    if (this._isDecorating || this._decorateTimer) return;
    this._decorateTimer = setTimeout(() => {
      this._decorateTimer = null;
      this.decorateFileExplorer();
    }, 150);
  }

  startExplorerObserver() {
    if (this._explorerObserver || typeof MutationObserver === "undefined") return;
    this._explorerObserver = new MutationObserver((mutations) => {
      if (this._isDecorating) return;
      // Ignore mutations caused purely by our own lock badge nodes
      const hasExternal = mutations.some((m) => {
        const target = m.target;
        if (target?.classList?.contains?.("nexus-folder-lock-badge")) return false;
        for (const n of m.addedNodes || []) {
          if (!n?.classList?.contains?.("nexus-folder-lock-badge")) return true;
        }
        for (const n of m.removedNodes || []) {
          if (!n?.classList?.contains?.("nexus-folder-lock-badge")) return true;
        }
        return false;
      });
      if (hasExternal) {
        this._scheduleDecorate();
      }
    });
    const explorer = document.querySelector?.(".workspace-leaf-content[data-type='file-explorer']");
    if (explorer) {
      this._explorerObserver.observe(explorer, { childList: true, subtree: true });
    }
    this.decorateFileExplorer();
  }

  destroy() {
    if (this._lifecycleCleanup) {
      this._lifecycleCleanup();
      this._lifecycleCleanup = null;
    }
    // Re-encrypt protected notes & wipe session keys immediately on reload/unload
    if (this.unlocked || this.crypto.hasSessionKey()) {
      this.lock({ notify: false });
    }
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    clearTimeout(this._decorateTimer);
    this._decorateTimer = null;
    if (this._explorerObserver) {
      this._explorerObserver.disconnect();
      this._explorerObserver = null;
    }
    const leaves = this.app?.workspace?.getLeavesOfType?.("markdown") || [];
    for (const leaf of leaves) {
      const view = leaf?.view;
      if (!view?.containerEl) continue;
      view.containerEl.classList.remove("nexus-leaf-locked");
      const ov = this._overlays.get(view.containerEl);
      if (ov) {
        ov.remove();
        this._overlays.delete(view.containerEl);
      }
    }
  }
}

module.exports = {
  DEFAULT_LOCKED_FOLDERS,
  normalizeVaultPath,
  parseLockedFolders,
  isProtectedPath,
  hashPasscode,
  verifyPasscode,
  VaultLockManager
};
