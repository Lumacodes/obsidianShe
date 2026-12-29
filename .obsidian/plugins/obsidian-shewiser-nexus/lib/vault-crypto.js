"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ENC_MAGIC = "NEXUS_ENC_V1";
const MANIFEST_FILENAME = ".nexus-manifest.enc";
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;

function isEncryptedContent(content) {
  return typeof content === "string" && content.startsWith(`${ENC_MAGIC}:`);
}

function isOpaqueEncryptedFile(name) {
  return /^nx-[0-9a-f]{12}\.enc\.md$/i.test(String(name || ""));
}

function isOpaqueEncryptedDir(name) {
  return /^nxd-[0-9a-f]{12}$/i.test(String(name || ""));
}

function deriveEncryptionKey(passcode, saltBuffer) {
  const clean = String(passcode || "");
  if (!clean) throw new Error("Passcode cannot be empty.");
  if (!Buffer.isBuffer(saltBuffer) || saltBuffer.length < 8) {
    throw new Error("Invalid salt buffer.");
  }
  return crypto.scryptSync(clean, saltBuffer, KEY_LEN, SCRYPT_PARAMS);
}

/**
 * Encrypts UTF-8 text into a single-line self-contained AES-256-GCM payload:
 *   NEXUS_ENC_V1:<salt_b64>:<iv_b64>:<tag_b64>:<ciphertext_b64>
 */
function encryptText(plaintext, { key, salt }) {
  const text = String(plaintext ?? "");
  if (isEncryptedContent(text)) {
    return text;
  }
  if (!Buffer.isBuffer(key) || key.length !== KEY_LEN) {
    throw new Error("Invalid AES-256 key.");
  }
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_LEN) {
    throw new Error("Invalid encryption salt.");
  }
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = `${ENC_MAGIC}:${salt.toString("base64")}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;

  const verified = decryptTextWithKey(payload, key);
  if (verified !== text) {
    throw new Error("Encryption roundtrip verification failed; aborted write.");
  }
  return payload;
}

function parseEncryptedPayload(payload) {
  if (!isEncryptedContent(payload)) {
    throw new Error("Not a Nexus encrypted payload.");
  }
  const parts = payload.trim().split(":");
  if (parts.length !== 5 || parts[0] !== ENC_MAGIC) {
    throw new Error("Corrupted encrypted file header.");
  }
  const salt = Buffer.from(parts[1], "base64");
  const iv = Buffer.from(parts[2], "base64");
  const tag = Buffer.from(parts[3], "base64");
  const ct = Buffer.from(parts[4], "base64");
  if (salt.length !== SALT_LEN || iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error("Invalid encrypted payload parameters.");
  }
  return { salt, iv, tag, ct };
}

function decryptTextWithKey(payload, key) {
  const { iv, tag, ct } = parseEncryptedPayload(payload);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function decryptTextWithPasscode(payload, passcode, keyCache = null) {
  const { salt } = parseEncryptedPayload(payload);
  const saltKey = salt.toString("base64");
  let key = keyCache?.get?.(saltKey) || null;
  if (!key) {
    key = deriveEncryptionKey(passcode, salt);
    if (keyCache && typeof keyCache.set === "function") {
      keyCache.set(saltKey, key);
    }
  }
  return decryptTextWithKey(payload, key);
}

function atomicWritePrivateSync(absPath, content) {
  const dir = path.dirname(absPath);
  const tmpPath = path.join(dir, `.nexus-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch {}
    fs.renameSync(tmpPath, absPath);
    try { fs.chmodSync(absPath, 0o600); } catch {}
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function listEntriesSync(absRoot) {
  const dirs = [];
  const files = [];
  if (!absRoot || !fs.existsSync(absRoot)) return { dirs, files };
  const walk = (absDir, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === MANIFEST_FILENAME || ent.name.startsWith(".nexus-tmp-") || ent.name === ".DS_Store") {
        continue;
      }
      const absPath = path.join(absDir, ent.name);
      const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        dirs.push({ absPath, relPath, name: ent.name, parentRel: relPrefix });
        walk(absPath, relPath);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
        files.push({ absPath, relPath, name: ent.name, parentRel: relPrefix });
      }
    }
  };
  walk(absRoot, "");
  return { dirs, files };
}

function listMarkdownFilesSync(absFolder) {
  return listEntriesSync(absFolder).files.map((f) => f.absPath);
}

function uniqueOpaqueName(prefix, suffix, usedSet) {
  let candidate;
  do {
    candidate = `${prefix}${crypto.randomBytes(6).toString("hex")}${suffix}`;
  } while (usedSet.has(candidate));
  usedSet.add(candidate);
  return candidate;
}

/**
 * Holds the derived AES-256 session key in memory while unlocked and wipes it on lock/unload.
 * Encrypts BOTH file contents AND filenames/subfolder names using an encrypted manifest
 * (`Vault/.nexus-manifest.enc`) so titles are never visible in Finder, Spotlight, or File Explorer.
 */
class VaultCryptoSession {
  constructor() {
    this._masterSalt = null;
    this._masterKey = null;
    this._saltKeyCache = new Map();
  }

  hasSessionKey() {
    return Boolean(this._masterKey && this._masterSalt);
  }

  unlockWithPasscode(passcode, masterSaltB64 = "") {
    this.clear();
    const salt = masterSaltB64
      ? Buffer.from(masterSaltB64, "base64")
      : crypto.randomBytes(SALT_LEN);
    const validSalt = salt.length === SALT_LEN ? salt : crypto.randomBytes(SALT_LEN);
    this._masterSalt = validSalt;
    this._masterKey = deriveEncryptionKey(passcode, validSalt);
    this._saltKeyCache.set(validSalt.toString("base64"), this._masterKey);
    return validSalt.toString("base64");
  }

  clear() {
    if (this._masterKey && Buffer.isBuffer(this._masterKey)) {
      this._masterKey.fill(0);
    }
    for (const k of this._saltKeyCache.values()) {
      if (Buffer.isBuffer(k)) k.fill(0);
    }
    this._saltKeyCache.clear();
    this._masterKey = null;
    this._masterSalt = null;
  }

  _readManifestWithKey(absFolder, key) {
    const manifestPath = path.join(absFolder, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) return null;
    const raw = fs.readFileSync(manifestPath, "utf8");
    const jsonText = decryptTextWithKey(raw, key);
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      version: 1,
      dirs: Array.isArray(parsed.dirs) ? parsed.dirs : [],
      files: Array.isArray(parsed.files) ? parsed.files : []
    };
  }

  _readManifestWithPasscode(absFolder, passcode) {
    const manifestPath = path.join(absFolder, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) return null;
    const raw = fs.readFileSync(manifestPath, "utf8");
    const jsonText = decryptTextWithPasscode(raw, passcode, this._saltKeyCache);
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      version: 1,
      dirs: Array.isArray(parsed.dirs) ? parsed.dirs : [],
      files: Array.isArray(parsed.files) ? parsed.files : []
    };
  }

  _writeManifest(absFolder, manifest) {
    const manifestPath = path.join(absFolder, MANIFEST_FILENAME);
    const enc = encryptText(JSON.stringify(manifest), { key: this._masterKey, salt: this._masterSalt });
    atomicWritePrivateSync(manifestPath, enc);
  }

  /**
   * Encrypts all `.md` contents AND renames files & subfolders to opaque names,
   * storing the encrypted mapping in `Vault/.nexus-manifest.enc`.
   */
  encryptFolderSync(absFolder, { encryptNames = true } = {}) {
    if (!this.hasSessionKey() || !absFolder || !fs.existsSync(absFolder)) {
      return { encrypted: 0, alreadyEncrypted: 0, renamedFiles: 0, renamedDirs: 0, failed: [] };
    }

    let manifest = { version: 1, dirs: [], files: [] };
    const manifestPath = path.join(absFolder, MANIFEST_FILENAME);
    if (fs.existsSync(manifestPath)) {
      try {
        const existing = this._readManifestWithKey(absFolder, this._masterKey);
        if (existing) manifest = existing;
      } catch {
        // Keep existing manifest untouched if key doesn't match (never clobber recovery mapping)
        return {
          encrypted: 0,
          alreadyEncrypted: 0,
          renamedFiles: 0,
          renamedDirs: 0,
          failed: [{ file: manifestPath, error: "Existing manifest could not be decrypted with current session key." }]
        };
      }
    }

    const { dirs, files } = listEntriesSync(absFolder);
    let encrypted = 0;
    let alreadyEncrypted = 0;
    let renamedFiles = 0;
    let renamedDirs = 0;
    const failed = [];

    // Step 1: Encrypt file contents in place (atomic, roundtrip-verified, chmod 0600)
    for (const f of files) {
      try {
        const raw = fs.readFileSync(f.absPath, "utf8");
        if (isEncryptedContent(raw)) {
          try { fs.chmodSync(f.absPath, 0o600); } catch {}
          alreadyEncrypted++;
          continue;
        }
        const payload = encryptText(raw, { key: this._masterKey, salt: this._masterSalt });
        atomicWritePrivateSync(f.absPath, payload);
        encrypted++;
      } catch (err) {
        failed.push({ file: f.absPath, error: err?.message || String(err) });
      }
    }

    if (!encryptNames) {
      return { encrypted, alreadyEncrypted, renamedFiles, renamedDirs, failed };
    }

    // Track already-used opaque basenames so collisions are impossible
    const usedNames = new Set();
    for (const d of dirs) usedNames.add(d.name);
    for (const f of files) usedNames.add(f.name);

    const existingFileEncs = new Set(manifest.files.map((e) => e.encName || path.posix.basename(e.enc || "")));
    const existingDirEncs = new Set(manifest.dirs.map((e) => e.encName || path.posix.basename(e.enc || "")));

    // Step 2: Rename plaintext-named files in place inside their current parent directory
    const fileMappings = [...manifest.files];
    for (const f of files) {
      if (isOpaqueEncryptedFile(f.name) && existingFileEncs.has(f.name)) {
        continue;
      }
      if (isOpaqueEncryptedFile(f.name)) {
        continue;
      }
      const encName = uniqueOpaqueName("nx-", ".enc.md", usedNames);
      const targetAbs = path.join(path.dirname(f.absPath), encName);
      try {
        fs.renameSync(f.absPath, targetAbs);
        try { fs.chmodSync(targetAbs, 0o600); } catch {}
        fileMappings.push({
          orig: f.relPath,
          origName: f.name,
          parentRel: f.parentRel,
          encName
        });
        renamedFiles++;
      } catch (err) {
        failed.push({ file: f.absPath, error: `Rename failed: ${err?.message || err}` });
      }
    }

    // Step 3: Rename subfolders bottom-up (deepest first) so parent paths remain valid
    const dirMappings = [...manifest.dirs];
    const sortedDirs = [...dirs].sort(
      (a, b) => b.relPath.split("/").length - a.relPath.split("/").length
    );
    for (const d of sortedDirs) {
      if (isOpaqueEncryptedDir(d.name) && existingDirEncs.has(d.name)) {
        continue;
      }
      if (isOpaqueEncryptedDir(d.name)) {
        continue;
      }
      const encName = uniqueOpaqueName("nxd-", "", usedNames);
      const targetAbs = path.join(path.dirname(d.absPath), encName);
      try {
        fs.renameSync(d.absPath, targetAbs);
        dirMappings.push({
          orig: d.relPath,
          origName: d.name,
          parentRel: d.parentRel,
          encName
        });
        renamedDirs++;
      } catch (err) {
        failed.push({ file: d.absPath, error: `Folder rename failed: ${err?.message || err}` });
      }
    }

    // Step 4: Persist encrypted manifest if we have any mappings
    if (fileMappings.length > 0 || dirMappings.length > 0) {
      try {
        this._writeManifest(absFolder, {
          version: 1,
          dirs: dirMappings,
          files: fileMappings
        });
      } catch (err) {
        failed.push({ file: manifestPath, error: `Manifest write failed: ${err?.message || err}` });
      }
    }

    return { encrypted, alreadyEncrypted, renamedFiles, renamedDirs, failed };
  }

  /**
   * Decrypts the manifest, restores original folder & file names top-down,
   * and decrypts all `.md` contents back to readable Markdown (`chmod 0600`).
   */
  decryptFolderSync(absFolder, passcode) {
    if (!absFolder || !fs.existsSync(absFolder)) {
      return { decrypted: 0, plaintext: 0, renamedFiles: 0, renamedDirs: 0, fileRenameMap: {}, failed: [] };
    }

    const failed = [];
    let renamedFiles = 0;
    let renamedDirs = 0;
    const fileRenameMap = {};
    const manifestPath = path.join(absFolder, MANIFEST_FILENAME);
    let manifestFailed = false;

    // Step 1: Restore folder & file names from encrypted manifest
    if (fs.existsSync(manifestPath)) {
      let manifest;
      try {
        manifest = this._readManifestWithPasscode(absFolder, passcode);
      } catch (err) {
        return {
          decrypted: 0,
          plaintext: 0,
          renamedFiles: 0,
          renamedDirs: 0,
          fileRenameMap: {},
          failed: [{ file: manifestPath, error: `Manifest decrypt failed: ${err?.message || err}` }]
        };
      }

      if (manifest) {
        const remainingDirs = [];
        const remainingFiles = [];
        const dirEncByOrig = new Map();
        for (const d of manifest.dirs) {
          if (d.orig && d.encName) dirEncByOrig.set(d.orig, d.encName);
        }

        const buildEncRelFromOrig = (origParentRel, encLeafName) => {
          if (!origParentRel) return encLeafName;
          const parts = origParentRel.split("/");
          const encParts = [];
          let acc = "";
          for (const seg of parts) {
            acc = acc ? `${acc}/${seg}` : seg;
            encParts.push(dirEncByOrig.get(acc) || seg);
          }
          encParts.push(encLeafName);
          return encParts.join("/");
        };

        // Restore directories top-down (shallowest first) so parent paths exist when restoring children
        const sortedDirs = [...manifest.dirs].sort(
          (a, b) => String(a.orig || "").split("/").length - String(b.orig || "").split("/").length
        );
        for (const entry of sortedDirs) {
          const parentAbs = entry.parentRel ? path.join(absFolder, ...entry.parentRel.split("/")) : absFolder;
          const srcAbs = path.join(parentAbs, entry.encName || "");
          const dstAbs = path.join(parentAbs, entry.origName || "");
          if (!entry.encName || !entry.origName || !fs.existsSync(srcAbs)) {
            continue;
          }
          if (fs.existsSync(dstAbs) && srcAbs !== dstAbs) {
            failed.push({ file: srcAbs, error: `Destination folder already exists: ${entry.orig}` });
            remainingDirs.push(entry);
            manifestFailed = true;
            continue;
          }
          try {
            fs.renameSync(srcAbs, dstAbs);
            renamedDirs++;
          } catch (err) {
            failed.push({ file: srcAbs, error: `Folder restore failed: ${err?.message || err}` });
            remainingDirs.push(entry);
            manifestFailed = true;
          }
        }

        // Restore file names inside their now-restored parent directories
        for (const entry of manifest.files) {
          const parentAbs = entry.parentRel ? path.join(absFolder, ...entry.parentRel.split("/")) : absFolder;
          const srcAbs = path.join(parentAbs, entry.encName || "");
          const dstAbs = path.join(parentAbs, entry.origName || "");
          if (!entry.encName || !entry.origName || !fs.existsSync(srcAbs)) {
            continue;
          }
          if (fs.existsSync(dstAbs) && srcAbs !== dstAbs) {
            failed.push({ file: srcAbs, error: `Destination file already exists: ${entry.orig}` });
            remainingFiles.push(entry);
            manifestFailed = true;
            continue;
          }
          try {
            fs.renameSync(srcAbs, dstAbs);
            renamedFiles++;
            const encRel = buildEncRelFromOrig(entry.parentRel || "", entry.encName);
            const origRel = entry.orig || (entry.parentRel ? `${entry.parentRel}/${entry.origName}` : entry.origName);
            fileRenameMap[encRel] = origRel;
          } catch (err) {
            failed.push({ file: srcAbs, error: `File restore failed: ${err?.message || err}` });
            remainingFiles.push(entry);
            manifestFailed = true;
          }
        }

        if (!manifestFailed && remainingDirs.length === 0 && remainingFiles.length === 0) {
          try { fs.unlinkSync(manifestPath); } catch {}
        } else {
          try {
            this._writeManifest(absFolder, {
              version: 1,
              dirs: remainingDirs,
              files: remainingFiles
            });
          } catch {
            // keep original manifest intact
          }
        }
      }
    }

    // Step 2: Decrypt all `.md` file contents (including any legacy encrypted files not in manifest)
    const { files } = listEntriesSync(absFolder);
    let decrypted = 0;
    let plaintext = 0;
    for (const f of files) {
      try {
        const raw = fs.readFileSync(f.absPath, "utf8");
        if (!isEncryptedContent(raw)) {
          try { fs.chmodSync(f.absPath, 0o600); } catch {}
          plaintext++;
          continue;
        }
        const plain = decryptTextWithPasscode(raw, passcode, this._saltKeyCache);
        atomicWritePrivateSync(f.absPath, plain);
        decrypted++;
      } catch (err) {
        failed.push({ file: f.absPath, error: err?.message || String(err) });
      }
    }

    return { decrypted, plaintext, renamedFiles, renamedDirs, fileRenameMap, failed };
  }

  countEncryptedFilesSync(absFolder) {
    const { files } = listEntriesSync(absFolder);
    let encrypted = 0;
    let plaintext = 0;
    let hiddenNames = 0;
    for (const f of files) {
      if (isOpaqueEncryptedFile(f.name)) hiddenNames++;
      try {
        const head = fs.readFileSync(f.absPath, { encoding: "utf8" }).slice(0, ENC_MAGIC.length + 2);
        if (isEncryptedContent(head)) encrypted++;
        else plaintext++;
      } catch {
        // skip unreadable
      }
    }
    const hasManifest = Boolean(absFolder && fs.existsSync(path.join(absFolder, MANIFEST_FILENAME)));
    return { encrypted, plaintext, hiddenNames, hasManifest, total: files.length };
  }
}

module.exports = {
  ENC_MAGIC,
  MANIFEST_FILENAME,
  isEncryptedContent,
  isOpaqueEncryptedFile,
  isOpaqueEncryptedDir,
  deriveEncryptionKey,
  encryptText,
  parseEncryptedPayload,
  decryptTextWithKey,
  decryptTextWithPasscode,
  atomicWritePrivateSync,
  listEntriesSync,
  listMarkdownFilesSync,
  VaultCryptoSession
};
