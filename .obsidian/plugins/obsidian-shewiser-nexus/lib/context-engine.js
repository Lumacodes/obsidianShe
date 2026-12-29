"use strict";

const { safeSliceUnicode } = require("./retrieval");

/**
 * Deterministic Tiered Context Assembly Engine (Tiers 1–4) + Rolling Summaries.
 * Tier 1: Active context (Selection, Active Note, Recent Verbatim Conversation + Rolling Summary)
 * Tier 2: Working memory (Active Tasks, Recent Decisions, Direct Links/Backlinks)
 * Tier 3: Long-term memory (BM25 Retrieved Notes, Episodic/Semantic Memories, Historical Decisions)
 * Tier 4: Consolidated profile (Layer B derived personality observations — placed in system Layer B)
 */

const SOURCE_PRIORITY = {
  selection: 100,
  note: 85,
  decision: 72,
  task: 68,
  linked: 62,
  backlink: 58,
  memory: 48,
  retrieved: 42,
  history: 20
};

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 3.5);
}

function sanitizeUntrustedText(raw, maxChars = null) {
  let clean = String(raw || "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\[\/?(?:VAULT CONTEXT|VAULT SELECTION|SYSTEM|INST|ACTIVE SKILL)[^\]]*\]/gi, "[ESCAPED-MARKER]")
    .replace(/<\/?(?:vault_data|memory_context|web_data|system|edited_note)\b[^>]*>/gi, "[escaped-tag]")
    .replace(/<\|im_(?:start|end)\|>/g, "")
    .replace(/<\|(?:endoftext|system|user|assistant)\|>/g, "");
  if (typeof maxChars === "number" && maxChars > 0 && clean.length > maxChars) {
    clean = safeSliceUnicode(clean, maxChars) + "\n… [truncated for context budget]";
  }
  return clean;
}

function deduplicateContextItems(items) {
  const sorted = [...items].sort(
    (a, b) => (SOURCE_PRIORITY[b.kind] || 0) - (SOURCE_PRIORITY[a.kind] || 0)
  );
  const seenKeys = new Set();
  const seenNotePaths = new Set();
  const result = [];

  for (const item of sorted) {
    if (!item || !item.content) continue;
    const key = item.kind === "selection"
      ? `selection:${item.path || "editor"}`
      : `${item.kind}:${item.path || item.id}:${item.heading || ""}`;

    if (seenKeys.has(key)) continue;
    if ((item.kind === "retrieved" || item.kind === "linked" || item.kind === "backlink") && seenNotePaths.has(item.path)) {
      continue;
    }

    seenKeys.add(key);
    if (item.kind === "note" && item.path) {
      seenNotePaths.add(item.path);
    }
    result.push(item);
  }
  return result;
}

/**
 * Deterministic rolling conversation compactor:
 * Keeps recent turns verbatim and compresses older turns into a structured rolling summary
 * preserving decisions, tasks, constraints, user corrections, and cited notes.
 */
function compactConversationHistory(messages = [], existingSummary = "", { keepRecent = 6, maxSummaryChars = 1400 } = {}) {
  if (!Array.isArray(messages) || messages.length <= keepRecent) {
    return {
      rollingSummary: existingSummary || "",
      recentMessages: Array.isArray(messages) ? messages : [],
      compactedCount: 0
    };
  }

  const cutoff = messages.length - keepRecent;
  const older = messages.slice(0, cutoff);
  const recentMessages = messages.slice(cutoff);

  const lines = [];
  if (existingSummary) {
    lines.push(existingSummary);
  }

  for (const m of older) {
    const clean = String(m.content || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/\s+/g, " ").trim();
    if (!clean || m.error) continue;
    const tag = m.role === "user" ? "User" : `Assistant(${m.model || "local"})`;
    const sources = m.contextSources?.length ? ` [sources: ${m.contextSources.slice(0, 3).join(", ")}]` : "";
    lines.push(`- ${tag}${sources}: ${safeSliceUnicode(clean, 180)}`);
  }

  let rollingSummary = lines.join("\n");
  if (rollingSummary.length > maxSummaryChars) {
    // Keep newest summary lines while respecting ceiling
    const kept = [];
    let len = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (len + lines[i].length + 1 > maxSummaryChars && kept.length > 0) break;
      kept.unshift(lines[i]);
      len += lines[i].length + 1;
    }
    rollingSummary = kept.join("\n");
  }

  return {
    rollingSummary,
    recentMessages,
    compactedCount: older.length
  };
}

/**
 * Computes effective input context budget from the active model's capacity,
 * reserving room for system prompt and generated output tokens.
 */
function computeDynamicContextBudget({
  modelContextLength = null,
  configuredNumCtx = 4096,
  maxOutputTokens = 1024,
  systemPromptTokens = 260,
  configuredCapTokens = 2600
}) {
  const effectiveWindow = modelContextLength
    ? Math.min(modelContextLength, configuredNumCtx || modelContextLength)
    : configuredNumCtx || 4096;
  const available = Math.max(600, effectiveWindow - (maxOutputTokens || 512) - systemPromptTokens - 120);
  return Math.min(configuredCapTokens || available, available);
}

function assembleContext({
  userInstruction = "",
  selectionItem = null,
  activeNoteItem = null,
  relationshipItems = [],
  retrievedItems = [],
  memoryItems = [],
  decisionItems = [],
  taskItems = [],
  explicitItems = [],
  historyMessages = [],
  rollingSummary = "",
  maxContextTokens = 2600
}) {
  const candidates = [];
  if (selectionItem) candidates.push(selectionItem);
  if (activeNoteItem) candidates.push(activeNoteItem);
  for (const r of relationshipItems) candidates.push(r);
  for (const d of decisionItems) candidates.push(d);
  for (const t of taskItems) candidates.push(t);
  for (const m of memoryItems) candidates.push(m);
  for (const r of retrievedItems) candidates.push(r);
  for (const e of explicitItems) candidates.push(e);

  const deduped = deduplicateContextItems(candidates);
  const maxContextChars = Math.max(800, Math.floor(maxContextTokens * 3.5));

  const userTokens = estimateTokens(userInstruction);
  const summaryText = rollingSummary ? `[ROLLING CONVERSATION SUMMARY]\n${sanitizeUntrustedText(rollingSummary)}\n[/ROLLING SUMMARY]` : "";
  const summaryTokens = estimateTokens(summaryText);

  const historyBudgetTokens = Math.min(720, Math.floor(maxContextTokens * 0.28));
  const selectedHistory = [];
  let histTokens = 0;
  for (let i = historyMessages.length - 1; i >= 0; i--) {
    const m = historyMessages[i];
    const t = estimateTokens(m.content);
    if (histTokens + t > historyBudgetTokens && selectedHistory.length > 0) break;
    selectedHistory.unshift({ role: m.role, content: sanitizeUntrustedText(m.content) });
    histTokens += t;
    if (selectedHistory.length >= 6) break;
  }

  let dataBudgetChars = Math.max(550, maxContextChars - Math.floor((userTokens + histTokens + summaryTokens) * 3.5));
  const included = [];
  const omitted = [];
  const blocks = [];
  const tierBreakdown = { tier1_active: 0, tier2_working: 0, tier3_longterm: 0 };
  let usedChars = 0;

  if (summaryText) {
    blocks.push(summaryText);
    tierBreakdown.tier1_active += summaryTokens;
  }

  for (const item of deduped) {
    const clean = sanitizeUntrustedText(item.content);
    const label = item.kind === "selection"
      ? `selection | ${item.path || "Current Editor"}`
      : `${item.kind} | ${item.path || item.title || "memory"}${item.heading ? ` | § ${item.heading}` : ""}${item.date ? ` | ${item.date}` : ""}`;
    const tag = item.kind === "memory" || item.kind === "decision" || item.kind === "task" ? "memory_context" : "vault_data";
    const openTag = `<${tag} source="${label}" trusted="false">`;
    const closeTag = `</${tag}>`;
    const fullBlock = `${openTag}\n${clean}\n${closeTag}`;

    const recordTier = (tokens) => {
      if (item.kind === "selection" || item.kind === "note") tierBreakdown.tier1_active += tokens;
      else if (item.kind === "task" || item.kind === "decision" || item.kind === "linked" || item.kind === "backlink") tierBreakdown.tier2_working += tokens;
      else tierBreakdown.tier3_longterm += tokens;
    };

    if (usedChars + fullBlock.length <= dataBudgetChars) {
      blocks.push(fullBlock);
      usedChars += fullBlock.length;
      const tok = estimateTokens(clean);
      recordTier(tok);
      included.push({ ...item, chars: clean.length, tokens: tok });
    } else if (included.length === 0 || (item.kind === "selection" && dataBudgetChars - usedChars >= 280)) {
      const avail = Math.max(200, dataBudgetChars - usedChars - openTag.length - closeTag.length - 24);
      const sliced = safeSliceUnicode(clean, avail) + "\n… [truncated to token budget]";
      const block = `${openTag}\n${sliced}\n${closeTag}`;
      blocks.push(block);
      usedChars += block.length;
      const tok = estimateTokens(sliced);
      recordTier(tok);
      included.push({ ...item, chars: sliced.length, tokens: tok, truncated: true });
    } else {
      omitted.push(item);
    }
  }

  return {
    formattedContext: blocks.join("\n\n"),
    included,
    omitted,
    history: selectedHistory,
    summaryUsed: Boolean(summaryText),
    tierBreakdown,
    tokenEstimate: estimateTokens(blocks.join("\n\n")) + userTokens + histTokens
  };
}

module.exports = {
  SOURCE_PRIORITY,
  estimateTokens,
  sanitizeUntrustedText,
  deduplicateContextItems,
  compactConversationHistory,
  computeDynamicContextBudget,
  assembleContext
};
