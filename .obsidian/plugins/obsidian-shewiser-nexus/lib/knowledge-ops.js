"use strict";

const crypto = require("crypto");

/**
 * Computes a deterministic SHA-256 hex digest for stale-write revalidation.
 */
function computeContentHash(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

/**
 * Validates and normalizes vault-relative note creation paths.
 * Blocks path traversal, absolute paths, NUL bytes, and `.obsidian/` internals.
 */
function validateVaultRelativePath(rawPath) {
  const input = String(rawPath || "").trim();
  if (!input) {
    return { ok: false, path: "", error: "Path cannot be empty." };
  }
  if (input.includes("\0") || input.includes("\\")) {
    return { ok: false, path: "", error: "Invalid characters in path." };
  }
  if (input.startsWith("/")) {
    return { ok: false, path: "", error: "Absolute paths are not permitted; use a vault-relative path." };
  }

  const segments = input.split("/").filter((s) => s.length > 0);
  if (!segments.length) {
    return { ok: false, path: "", error: "Invalid vault path." };
  }
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      return { ok: false, path: "", error: "Path traversal segments ('.' or '..') are blocked." };
    }
  }
  if (segments[0] === ".obsidian" || segments[0].startsWith(".")) {
    return { ok: false, path: "", error: "Cannot write inside hidden configuration folders (e.g. .obsidian)." };
  }

  let normalized = segments.join("/");
  if (!normalized.toLowerCase().endsWith(".md")) {
    normalized += ".md";
  }
  return { ok: true, path: normalized, error: null };
}

/**
 * Line-level LCS diff for clear before/after review.
 * Falls back cleanly on very large inputs to keep UI responsive.
 */
function computeLineDiff(originalText, proposedText) {
  const a = String(originalText || "").split(/\r?\n/);
  const b = String(proposedText || "").split(/\r?\n/);

  if (a.length * b.length > 40000) {
    return [
      ...a.map((text) => ({ type: "remove", text })),
      ...b.map((text) => ({ type: "add", text }))
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: "context", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: "remove", text: a[i] });
      i++;
    } else {
      ops.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < m) ops.push({ type: "remove", text: a[i++] });
  while (j < n) ops.push({ type: "add", text: b[j++] });
  return ops;
}

/**
 * Safely merges proposed tags into YAML frontmatter without altering unrelated
 * frontmatter keys, note body, headings, or wikilinks.
 */
function mergeTagsIntoNote(originalContent, rawTagsInput) {
  const cleanTags = Array.from(
    new Set(
      (Array.isArray(rawTagsInput) ? rawTagsInput : String(rawTagsInput || "").split(/[\s,\n]+/))
        .map((t) => t.trim().replace(/^[-*]\s*/, "").replace(/^#/, "").toLowerCase())
        .filter((t) => /^[a-z0-9/_-]{2,40}$/.test(t))
    )
  );
  if (!cleanTags.length) return originalContent;

  const text = String(originalContent || "");
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/);
  if (!fmMatch) {
    const tagLines = cleanTags.map((t) => `  - ${t}`).join("\n");
    return `---\ntags:\n${tagLines}\n---\n\n${text}`;
  }

  const yamlLines = fmMatch[1].split(/\r?\n/);
  const existing = new Set();
  let tagsStart = -1;
  let tagsEnd = -1;

  for (let i = 0; i < yamlLines.length; i++) {
    const kv = yamlLines[i].match(/^tags?\s*:\s*(.*)$/i);
    if (kv) {
      tagsStart = i;
      const inline = kv[1].trim();
      if (inline.startsWith("[") && inline.endsWith("]")) {
        for (const item of inline.slice(1, -1).split(",")) {
          const v = item.trim().replace(/^["'#]|["']$/g, "").toLowerCase();
          if (v) existing.add(v);
        }
        tagsEnd = i + 1;
      } else if (inline) {
        for (const item of inline.split(/[\s,]+/)) {
          const v = item.trim().replace(/^["'#]|["']$/g, "").toLowerCase();
          if (v) existing.add(v);
        }
        tagsEnd = i + 1;
      } else {
        let j = i + 1;
        while (j < yamlLines.length && /^\s*-\s+/.test(yamlLines[j])) {
          const v = yamlLines[j].replace(/^\s*-\s+/, "").trim().replace(/^["'#]|["']$/g, "").toLowerCase();
          if (v) existing.add(v);
          j++;
        }
        tagsEnd = j;
      }
      break;
    }
  }

  for (const t of cleanTags) existing.add(t);
  const mergedList = Array.from(existing).map((t) => `  - ${t}`);

  let nextYamlLines;
  if (tagsStart === -1) {
    nextYamlLines = [...yamlLines, "tags:", ...mergedList];
  } else {
    nextYamlLines = [
      ...yamlLines.slice(0, tagsStart),
      "tags:",
      ...mergedList,
      ...yamlLines.slice(tagsEnd)
    ];
  }

  const body = text.slice(fmMatch[0].length);
  return `---\n${nextYamlLines.join("\n")}\n---${fmMatch[2] || "\n"}${body}`;
}

/**
 * Revalidates content hash before writing a file modification.
 * Rejects stale proposals if the file changed after proposal generation.
 */
async function applySafeFilePatch(app, file, { expectedHash, proposedContent }) {
  if (!app || !file) {
    return { ok: false, stale: false, error: "Invalid target file." };
  }
  const current = await app.vault.read(file);
  const currentHash = computeContentHash(current);
  if (expectedHash && currentHash !== expectedHash) {
    return {
      ok: false,
      stale: true,
      error: "Target note changed since this proposal was generated. Regenerate before applying."
    };
  }
  await app.vault.modify(file, proposedContent);
  return { ok: true, stale: false, error: null };
}

module.exports = {
  computeContentHash,
  validateVaultRelativePath,
  computeLineDiff,
  mergeTagsIntoNote,
  applySafeFilePatch
};
