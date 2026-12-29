"use strict";

const fs = require("fs");
const { execFileSync } = require("child_process");

const KEYCHAIN_SERVICE = "com.shewiser.nexus.secrets";
const SECRET_SETTING_KEYS = [
  "openrouterApiKey",
  "localOpenAiApiKey",
  "customApiKey",
  "bloodMcpToken"
];

// Common API key / bearer token patterns to scrub from errors, logs, and persisted chat records
const SECRET_PATTERNS = [
  /sk-or-v1-[A-Za-z0-9_-]{12,}/g,
  /sk-proj-[A-Za-z0-9_-]{12,}/g,
  /sk-ant-[A-Za-z0-9_-]{12,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgsk_[A-Za-z0-9_-]{16,}\b/g,
  /\bxai-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-]{16,}/gi
];

function escapeSecurityArg(value) {
  const s = String(value || "");
  if (/[\r\n\0]/.test(s)) {
    throw new Error("Secret cannot contain newline or null characters.");
  }
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function redactSecrets(text, knownSecrets = []) {
  let out = String(text || "");
  if (!out) return out;
  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED_API_KEY]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) =>
      /^Bearer\s+/i.test(match) ? "Bearer [REDACTED_API_KEY]" : "[REDACTED_API_KEY]"
    );
  }
  return out;
}

function enforcePrivateFileMode(filePath) {
  if (!filePath) return false;
  try {
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
      return true;
    }
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return false;
}

function createMacKeychainBackend(service = KEYCHAIN_SERVICE) {
  const isMac = process.platform === "darwin" && fs.existsSync("/usr/bin/security");
  return {
    name: "macOS Keychain",
    isAvailable: () => isMac,
    get(account) {
      if (!isMac) return null;
      try {
        return execFileSync(
          "/usr/bin/security",
          ["find-generic-password", "-w", "-s", service, "-a", account],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        ).replace(/\r?\n$/, "");
      } catch {
        return null;
      }
    },
    set(account, secret) {
      if (!isMac) return false;
      const clean = String(secret || "");
      if (!clean) return this.delete(account);
      // Pass secret via stdin to `security -i` so it never appears in process argv (`ps`).
      const cmd = `add-generic-password -U -s ${escapeSecurityArg(service)} -a ${escapeSecurityArg(account)} -w ${escapeSecurityArg(clean)}\n`;
      execFileSync("/usr/bin/security", ["-i"], {
        input: cmd,
        stdio: ["pipe", "pipe", "pipe"]
      });
      // `security -i` can exit 0 even when a subcommand fails; verify by readback before trusting.
      return this.get(account) === clean;
    },
    delete(account) {
      if (!isMac) return false;
      try {
        execFileSync(
          "/usr/bin/security",
          ["delete-generic-password", "-s", service, "-a", account],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
      } catch {
        // item already absent
      }
      return this.get(account) === null;
    }
  };
}

/**
 * OS-backed SecretVault keeping API keys out of plaintext `data.json`, prompts, logs, and errors.
 * Maintains an in-memory cache for synchronous reads and fast redaction.
 */
class SecretVault {
  constructor(backend = null, service = KEYCHAIN_SERVICE) {
    this.backend = backend || createMacKeychainBackend(service);
    this._cache = new Map();
    this._loaded = false;
  }

  isSecure() {
    return Boolean(this.backend?.isAvailable?.());
  }

  backendName() {
    return this.backend?.name || "Unavailable";
  }

  get(keyName) {
    return this._cache.get(keyName) || "";
  }

  has(keyName) {
    return Boolean(this.get(keyName));
  }

  set(keyName, rawValue) {
    const clean = String(rawValue || "").trim();
    if (!clean) {
      return this.delete(keyName);
    }
    if (this.isSecure()) {
      const ok = this.backend.set(keyName, clean);
      if (!ok) {
        throw new Error(`Failed to store "${keyName}" in ${this.backendName()}.`);
      }
    }
    this._cache.set(keyName, clean);
    return true;
  }

  delete(keyName) {
    if (this.isSecure()) {
      this.backend.delete(keyName);
    }
    this._cache.delete(keyName);
    return true;
  }

  /**
   * Loads existing secrets from the OS Keychain and migrates any plaintext keys found in
   * `rawSettings` (from `data.json`). Returns `{ migratedKeys, failedKeys }`.
   */
  loadAndMigrate(rawSettings = {}) {
    const migratedKeys = [];
    const failedKeys = [];
    const s = rawSettings || {};

    for (const keyName of SECRET_SETTING_KEYS) {
      const plaintext = typeof s[keyName] === "string" ? s[keyName].trim() : "";
      if (this.isSecure()) {
        if (plaintext) {
          try {
            const ok = this.backend.set(keyName, plaintext);
            if (ok) {
              this._cache.set(keyName, plaintext);
              migratedKeys.push(keyName);
            } else {
              this._cache.set(keyName, plaintext);
              failedKeys.push(keyName);
            }
          } catch {
            this._cache.set(keyName, plaintext);
            failedKeys.push(keyName);
          }
        } else {
          const stored = this.backend.get(keyName);
          if (stored) {
            this._cache.set(keyName, stored);
          }
        }
      } else if (plaintext) {
        this._cache.set(keyName, plaintext);
      }
    }

    this._loaded = true;
    return { migratedKeys, failedKeys };
  }

  /**
   * Returns a shallow copy of settings with secrets stripped when secure OS storage is active.
   */
  stripFromSettings(settings = {}) {
    const copy = { ...(settings || {}) };
    if (this.isSecure()) {
      for (const keyName of SECRET_SETTING_KEYS) {
        if (keyName in copy) {
          copy[keyName] = "";
        }
      }
    }
    return copy;
  }

  getKnownSecrets() {
    return Array.from(this._cache.values()).filter((v) => typeof v === "string" && v.length >= 6);
  }

  redact(text) {
    return redactSecrets(text, this.getKnownSecrets());
  }
}

module.exports = {
  KEYCHAIN_SERVICE,
  SECRET_SETTING_KEYS,
  SECRET_PATTERNS,
  redactSecrets,
  enforcePrivateFileMode,
  createMacKeychainBackend,
  SecretVault
};
