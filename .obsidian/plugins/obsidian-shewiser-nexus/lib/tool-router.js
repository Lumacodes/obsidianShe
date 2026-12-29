"use strict";

const WEB_INTENT_RE = /\b(browse|browser|website|webpage|web page|web search|search the web|search online|look up online|research this|research online|fetch url|open url|visit|scrape|check online|what does the site|documentation online|latest news)\b/i;
const INTERACTION_CUE_RE = /\b(click|press button|fill|type into|submit form|scroll|screenshot|accessibility tree|axtree|extract selector)\b/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s)>\]"']+/i;

const VAULT_INTENT_RE = /\b(vault|my notes?|in my notes|search (?:my )?notes|find notes?|list (?:all )?(?:notes|files|folders)|what notes?|read note|open note|backlinks?|outgoing links?|linked to|links from|folder|across my|study notes?|college notes?|daily notes?)\b/i;
const TASKS_INTENT_RE = /\b(open tasks?|pending\s+(?:tasks?|tassk|items?)|today'?s\s+(?:tasks?|tassk|plan|pending|focus)|what'?s\s+left\s+today|todo|to-do|todos|checklist|checkbox|unfinished tasks?|what (?:do i|should i) (?:have to do|do today|focus on|study today))\b/i;
const CALC_INTENT_RE = /\b(calculate|compute|evaluate|math|sum of|product of|percent|percentage|square root|sqrt|log\(|ln\()\b|\d+\s*(?:\+|-|\*|\/|%|\^|×|÷)\s*\d+/i;
const DATETIME_INTENT_RE = /\b(today'?s date|what date|what day is|current time|what time|right now|tomorrow'?s date|yesterday'?s date|this week|day of the week|timezone)\b/i;
const WRITE_INTENT_RE = /\b(add to (?:my )?daily|append to|log (?:this|it) (?:in|to)|ma+k+e (?:a )?(?:new )?(?:daily|note|file|folder)|create (?:a )?(?:new )?(?:daily|note|file|folder)|new daily|save (?:as|to) (?:a )?note|put (?:the )?(?:pending|math|it|this)|carry over|roll ?over|reminder|mark .+ done|is done|are done|propose (?:an? )?edit|replace .+ in|update .+ note)\b/i;

/**
 * Determines which tool categories are relevant to the user's message.
 * Keeps irrelevant schemas out of smaller local models' context windows.
 */
function detectToolUsageIntent(userText, { activeSkill = null } = {}) {
  const text = String(userText || "").trim();
  if (!text) {
    return {
      wantsTools: false,
      wantsWeb: false,
      wantsInteraction: false,
      wantsVault: false,
      wantsTasks: false,
      wantsCalc: false,
      wantsDatetime: false,
      wantsWrite: false
    };
  }

  if (activeSkill?.slug === "browse" || activeSkill?.mode === "browser") {
    return {
      wantsTools: true,
      wantsWeb: true,
      wantsInteraction: INTERACTION_CUE_RE.test(text),
      wantsVault: false,
      wantsTasks: false,
      wantsCalc: false,
      wantsDatetime: false,
      wantsWrite: false
    };
  }

  const hasUrl = URL_IN_TEXT_RE.test(text);
  const wantsWeb = hasUrl || WEB_INTENT_RE.test(text);
  const wantsInteraction = INTERACTION_CUE_RE.test(text);
  const wantsTasks = TASKS_INTENT_RE.test(text);
  const wantsVault = wantsTasks || VAULT_INTENT_RE.test(text);
  const wantsCalc = CALC_INTENT_RE.test(text);
  const wantsDatetime = DATETIME_INTENT_RE.test(text);
  const wantsWrite = WRITE_INTENT_RE.test(text);

  return {
    wantsTools: wantsWeb || wantsInteraction || wantsVault || wantsCalc || wantsDatetime || wantsWrite,
    wantsWeb,
    wantsInteraction,
    wantsVault,
    wantsTasks,
    wantsCalc,
    wantsDatetime,
    wantsWrite
  };
}

/**
 * Ranks and filters candidate tools (built-in vault/utility + browser + custom MCP)
 * so both small local models and larger cloud API models get the exact tools they need.
 */
function selectRelevantTools(userText, allSpecs = [], { activeSkill = null, maxTools = 6, allowGeneralCloudTools = false } = {}) {
  if (!Array.isArray(allSpecs) || allSpecs.length === 0) return [];
  const intent = detectToolUsageIntent(userText, { activeSkill });

  const lower = String(userText || "").toLowerCase();
  const queryWords = lower.split(/[^a-z0-9_-]+/).filter((w) => w.length >= 3);

  const customMatches = allSpecs.filter(
    (t) =>
      t.name.startsWith("mcp__") &&
      queryWords.some((w) => t.name.toLowerCase().includes(w) || (t.description || "").toLowerCase().includes(w))
  );

  if (!intent.wantsTools && customMatches.length === 0 && !allowGeneralCloudTools) {
    return [];
  }

  const scored = allSpecs.map((spec) => {
    let score = 0;
    const name = spec.name.toLowerCase();
    const desc = (spec.description || "").toLowerCase();

    // Web / browser tools
    if (intent.wantsWeb) {
      if (name === "browser_search") score += 12;
      if (name === "browser_read_page") score += URL_IN_TEXT_RE.test(userText) ? 14 : 11;
      if (name === "browser_get_links") score += 6;
      if (name === "browser_get_page_metadata") score += 5;
      if (name === "browser_navigate" && intent.wantsInteraction) score += 7;
    }

    if (intent.wantsInteraction) {
      if (name === "browser_click" && /\bclick\b/i.test(lower)) score += 12;
      if (name === "browser_type" && /\b(type|fill|enter|search box)\b/i.test(lower)) score += 12;
      if (name === "browser_scroll" && /\bscroll\b/i.test(lower)) score += 10;
      if (name === "browser_screenshot" && /\bscreenshot\b/i.test(lower)) score += 12;
      if (name === "browser_get_accessibility_tree" && /\baccessibility\b/i.test(lower)) score += 12;
      if (name === "browser_extract_content" && /\b(extract|selector|css)\b/i.test(lower)) score += 11;
    }

    // Built-in Vault tools
    if (intent.wantsVault) {
      if (name === "vault_search") score += 13;
      if (name === "vault_read_note") score += 12;
      if (name === "vault_list_files") score += /\b(list|files|folders|all notes|overview)\b/i.test(lower) ? 13 : 8;
      if (name === "vault_get_links") score += /\b(link|backlink|connected|graph)\b/i.test(lower) ? 14 : 5;
    }
    if (intent.wantsTasks && name === "vault_get_open_tasks") {
      score += 16;
    }

    // Utility tools
    if (intent.wantsCalc && name === "calculate") score += 15;
    if (intent.wantsDatetime && name === "get_datetime") score += 15;

    // Safe write-proposal tools
    if (intent.wantsWrite) {
      if (name === "vault_propose_append_daily" && /\b(daily|log|task|todo|reminder|pending)\b/i.test(lower)) score += 16;
      if (name === "vault_propose_create_note" && /\b(create|ma+k+e|new (?:daily|note|file|folder)|save as|roll ?over|carry over)\b/i.test(lower)) score += 16;
      if (name === "vault_propose_edit_note" && /\b(edit|replace|update|fix|done|complete|mark)\b/i.test(lower)) score += 15;
      if (name === "vault_read_note") score += 12;
      if (name === "vault_list_files") score += 11;
      if (name === "vault_get_open_tasks") score += 12;
      if (name === "get_datetime") score += 10;
    }

    // General baseline tools for cloud/OpenRouter models so multi-step queries can discover notes/date/math cleanly
    if (allowGeneralCloudTools) {
      if (name === "vault_search") score += 4;
      if (name === "vault_read_note") score += 3;
      if (name === "get_datetime") score += 2;
      if (name === "calculate") score += 2;
    }

    for (const w of queryWords) {
      if (name.includes(w)) score += 5;
      if (desc.includes(w)) score += 2;
    }
    return { spec, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored
    .filter((x) => x.score > 0)
    .slice(0, maxTools)
    .map((x) => x.spec);
}

/**
 * Converts normalized specs into Ollama / OpenAI-compatible `tools` JSON schema.
 */
function toOllamaToolsSchema(toolSpecs = []) {
  return toolSpecs.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description || t.name,
      parameters: t.parameters || { type: "object", properties: {} }
    }
  }));
}

function extractJsonToolObjects(rawText, allowedNames = null) {
  const text = String(rawText || "");
  const out = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("{", i);
    if (start === -1) break;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && inStr) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break;
    const slice = text.slice(start, end + 1);
    try {
      const parsed = JSON.parse(slice);
      if (parsed && typeof parsed.name === "string" && parsed.arguments !== undefined) {
        if (!allowedNames || allowedNames.has(parsed.name)) {
          const args = typeof parsed.arguments === "object" && parsed.arguments ? parsed.arguments : {};
          out.push({ name: parsed.name, arguments: args });
        }
      }
    } catch {
      // ignore non-JSON braces
    }
    i = end + 1;
  }
  return out;
}

/**
 * Extracts, validates, preserves `id`, and deduplicates tool calls from either
 * structured `message.tool_calls` (Ollama & OpenAI/OpenRouter), `<tool_call>` tags, or raw JSON.
 */
function parseOllamaToolCalls(msg, { allowedNames = null, maxCallsPerStep = 4, stepIndex = 0 } = {}) {
  const rawList = [];
  const allowSet = allowedNames ? new Set(allowedNames) : null;

  if (Array.isArray(msg?.toolCalls) && msg.toolCalls.length > 0) {
    msg.toolCalls.forEach((tc, idx) => {
      const fn = tc?.function || tc;
      if (!fn?.name) return;
      if (allowSet && !allowSet.has(fn.name)) return;
      let args = fn.arguments ?? {};
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      rawList.push({
        id: tc.id || `call_${stepIndex}_${idx}`,
        name: fn.name,
        arguments: args && typeof args === "object" ? args : {}
      });
    });
  } else {
    const text = String(msg?.content || "");
    const tagged = [];
    let tIdx = 0;
    for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)) {
      try {
        const parsed = JSON.parse(m[1]);
        if (parsed?.name && (!allowSet || allowSet.has(parsed.name))) {
          tagged.push({
            id: `call_${stepIndex}_${tIdx++}`,
            name: parsed.name,
            arguments: typeof parsed.arguments === "object" && parsed.arguments ? parsed.arguments : {}
          });
        }
      } catch {
        // ignore malformed tag
      }
    }
    if (tagged.length > 0) {
      rawList.push(...tagged);
    } else {
      extractJsonToolObjects(text, allowSet).forEach((obj, idx) => {
        rawList.push({ id: `call_${stepIndex}_${idx}`, ...obj });
      });
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const c of rawList) {
    const sig = `${c.name}:${JSON.stringify(c.arguments || {})}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(c);
    if (deduped.length >= maxCallsPerStep) break;
  }
  return deduped;
}

/**
 * Formats the assistant's tool-call turn cleanly per provider API contract:
 * - OpenAI-compatible (OpenRouter, OpenAI, Groq, DeepSeek, LM Studio): requires `id`, `type: "function"`,
 *   and JSON-STRINGIFIED `function.arguments`.
 * - Ollama: expects object `function.arguments`.
 */
function formatAssistantToolCallsForApi(content, calls, isOpenAiCompat = false) {
  if (isOpenAiCompat) {
    return {
      role: "assistant",
      content: content ? String(content) : null,
      tool_calls: calls.map((c, idx) => ({
        id: c.id || `call_${idx}`,
        type: "function",
        function: {
          name: c.name,
          arguments: JSON.stringify(c.arguments || {})
        }
      }))
    };
  }
  return {
    role: "assistant",
    content: String(content || ""),
    tool_calls: calls.map((c) => ({
      function: {
        name: c.name,
        arguments: c.arguments || {}
      }
    }))
  };
}

/**
 * Formats a tool execution result message accurately per provider API contract:
 * - OpenAI-compatible requires `tool_call_id` matching the assistant call's `id`.
 * - Ollama uses `tool_name`.
 */
function formatToolResultMessage(call, outputText, isOpenAiCompat = false) {
  if (isOpenAiCompat) {
    return {
      role: "tool",
      tool_call_id: call.id || "call_0",
      name: call.name,
      content: String(outputText || "")
    };
  }
  return {
    role: "tool",
    tool_name: call.name,
    content: String(outputText || "")
  };
}

module.exports = {
  detectToolUsageIntent,
  selectRelevantTools,
  toOllamaToolsSchema,
  parseOllamaToolCalls,
  formatAssistantToolCallsForApi,
  formatToolResultMessage
};
