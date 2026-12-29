"use strict";

/**
 * Built-in Safe Obsidian Vault & Utility Tool Suite for Shewiser Nexus.
 *
 * Security guarantees:
 * 1. Every vault read/list/search/link/task/proposal tool strictly checks `isProtectedPath(path)`
 *    (always blocking `Vault/`, `.obsidian/`, `data.json`, and user-configured protected folders).
 * 2. Safe math uses a pure recursive-descent parser — zero `eval()` or `Function()`.
 * 3. Write tools NEVER modify files silently; they return `pendingPatch` / `pendingNewNote`
 *    previews that require explicit user approval in the diff/create modal.
 * 4. All tool outputs are scrubbed through `secretVault.redact()` when provided.
 */

const BUILTIN_TOOL_SPECS = [
  {
    name: "vault_search",
    readOnly: true,
    category: "vault",
    description: "Search non-protected Obsidian Markdown notes using BM25 and return titles, paths, and excerpts.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or question to search in vault notes" },
        folder: { type: "string", description: "Optional folder prefix to restrict search (e.g. '01 - College')" },
        maxResults: { type: "number", description: "Max notes to return (1-8, default 5)" }
      },
      required: ["query"]
    }
  },
  {
    name: "vault_read_note",
    readOnly: true,
    category: "vault",
    description: "Read the content of a non-protected Markdown note by vault-relative path or title.",
    parameters: {
      type: "object",
      properties: {
        pathOrTitle: { type: "string", description: "Vault path (e.g. '04 - Daily/2026-01-15.md') or note title" },
        maxChars: { type: "number", description: "Maximum characters to return (default 4500, max 10000)" }
      },
      required: ["pathOrTitle"]
    }
  },
  {
    name: "vault_list_files",
    readOnly: true,
    category: "vault",
    description: "List non-protected Markdown notes inside a folder (or show top-level folder overview).",
    parameters: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Optional folder prefix (leave blank for vault overview)" },
        limit: { type: "number", description: "Max entries to return (default 30, max 60)" }
      }
    }
  },
  {
    name: "vault_get_links",
    readOnly: true,
    category: "vault",
    description: "Inspect outgoing wikilinks and incoming backlinks for a non-protected note.",
    parameters: {
      type: "object",
      properties: {
        pathOrTitle: { type: "string", description: "Vault path or note title" }
      },
      required: ["pathOrTitle"]
    }
  },
  {
    name: "vault_get_open_tasks",
    readOnly: true,
    category: "vault",
    description: "Get open checkbox tasks (`- [ ] ...`). When scope='today' (or for today's pending tasks), prioritizes today's Daily Note and includes its Strategy, Notes, and Log context so you can give a prioritized, helpful brief instead of a raw task dump.",
    parameters: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["today", "all"], description: "Use 'today' for today's pending tasks/plan, 'all' for vault-wide backlog (default 'all')" },
        folder: { type: "string", description: "Optional folder prefix (e.g. '04 - Daily')" },
        limit: { type: "number", description: "Max open tasks to return (default 25, max 50)" }
      }
    }
  },
  {
    name: "get_datetime",
    readOnly: true,
    category: "utility",
    description: "Get the exact current date, day of week, local time, ISO timestamp, and timezone.",
    parameters: {
      type: "object",
      properties: {
        timezone: { type: "string", description: "Optional IANA timezone (e.g. 'Asia/Kolkata', 'UTC')" }
      }
    }
  },
  {
    name: "calculate",
    readOnly: true,
    category: "utility",
    description: "Evaluate a math expression safely (+, -, *, /, %, ^, parentheses, sqrt, abs, round, floor, ceil, ln, log, exp, sin, cos, tan, min, max, pow, pi, e).",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "Math expression (e.g. 'sqrt(144) + 15% * 200' or '2^10')" }
      },
      required: ["expression"]
    }
  },
  {
    name: "vault_propose_append_daily",
    readOnly: false,
    category: "write",
    description: "Propose appending Markdown content (e.g. tasks or log bullets) to today's Daily Note. Opens a diff preview for user approval — never writes silently.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "Markdown lines to append (e.g. '- [ ] Review Chapter 3')" },
        sectionHint: { type: "string", description: "Target section heading hint (e.g. 'Focus', 'Notes', 'Log', 'tasks')" }
      },
      required: ["content"]
    }
  },
  {
    name: "vault_propose_create_note",
    readOnly: false,
    category: "write",
    description: "Propose creating a new Markdown note outside protected folders. Returns a preview for user approval — never writes silently.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path ending in .md (e.g. '00 - Inbox/Study Plan.md')" },
        content: { type: "string", description: "Full Markdown content of the proposed note" }
      },
      required: ["path", "content"]
    }
  },
  {
    name: "vault_propose_edit_note",
    readOnly: false,
    category: "write",
    description: "Propose a targeted text replacement inside a non-protected note. Returns a diff preview for user approval — never writes silently.",
    parameters: {
      type: "object",
      properties: {
        pathOrTitle: { type: "string", description: "Vault path or note title" },
        find: { type: "string", description: "Exact text snippet to replace" },
        replace: { type: "string", description: "Replacement Markdown text" }
      },
      required: ["pathOrTitle", "find", "replace"]
    }
  }
];

const BUILTIN_TOOL_NAMES = new Set(BUILTIN_TOOL_SPECS.map((t) => t.name));

/**
 * Pure safe recursive-descent arithmetic/scientific expression evaluator (no eval/Function).
 */
function evaluateMathExpression(rawExpr) {
  let expr = String(rawExpr || "").trim();
  if (!expr) throw new Error("Expression cannot be empty.");
  if (expr.length > 240) throw new Error("Expression is too long (max 240 chars).");

  // Convenience: normalize unicode operators & percentage literals (e.g., 15% -> (15/100))
  expr = expr
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/−/g, "-")
    .replace(/(\d+(?:\.\d+)?)\s*%/g, "($1/100)");

  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let num = "";
      let dots = 0;
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        if (expr[i] === ".") dots++;
        if (dots > 1) throw new Error(`Invalid number near "${expr.slice(i, i + 6)}".`);
        num += expr[i++];
      }
      if (i < expr.length && /[eE]/.test(expr[i])) {
        num += expr[i++];
        if (i < expr.length && /[+-]/.test(expr[i])) num += expr[i++];
        while (i < expr.length && /[0-9]/.test(expr[i])) num += expr[i++];
      }
      const val = Number(num);
      if (!Number.isFinite(val)) throw new Error(`Invalid numeric literal "${num}".`);
      tokens.push({ type: "num", value: val });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let id = "";
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) id += expr[i++];
      tokens.push({ type: "id", value: id.toLowerCase() });
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    throw new Error(`Unsupported character "${ch}" in expression.`);
  }

  const CONSTS = { pi: Math.PI, e: Math.E };
  const FUNCS = {
    sqrt: (a) => Math.sqrt(a),
    abs: (a) => Math.abs(a),
    round: (a, b = 0) => {
      const p = Math.pow(10, b);
      return Math.round(a * p) / p;
    },
    floor: (a) => Math.floor(a),
    ceil: (a) => Math.ceil(a),
    log: (a) => Math.log10(a),
    ln: (a) => Math.log(a),
    exp: (a) => Math.exp(a),
    sin: (a) => Math.sin(a),
    cos: (a) => Math.cos(a),
    tan: (a) => Math.tan(a),
    min: (...args) => Math.min(...args),
    max: (...args) => Math.max(...args),
    pow: (a, b) => Math.pow(a, b)
  };

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const eat = () => tokens[pos++];

  const parseExpr = () => {
    let val = parseTerm();
    while (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = eat().value;
      const right = parseTerm();
      val = op === "+" ? val + right : val - right;
    }
    return val;
  };

  const parseTerm = () => {
    let val = parsePower();
    while (peek()?.type === "op" && (peek().value === "*" || peek().value === "/" || peek().value === "%")) {
      const op = eat().value;
      const right = parsePower();
      if ((op === "/" || op === "%") && right === 0) throw new Error("Division by zero.");
      val = op === "*" ? val * right : op === "/" ? val / right : val % right;
    }
    return val;
  };

  const parsePower = () => {
    let base = parseUnary();
    if (peek()?.type === "op" && peek().value === "^") {
      eat();
      const exp = parsePower(); // right-associative
      base = Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = () => {
    if (peek()?.type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = eat().value;
      const val = parseUnary();
      return op === "-" ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = () => {
    const tok = peek();
    if (!tok) throw new Error("Unexpected end of expression.");
    if (tok.type === "num") {
      eat();
      return tok.value;
    }
    if (tok.type === "op" && tok.value === "(") {
      eat();
      const val = parseExpr();
      if (peek()?.type !== "op" || peek().value !== ")") {
        throw new Error("Missing closing parenthesis.");
      }
      eat();
      return val;
    }
    if (tok.type === "id") {
      eat();
      if (peek()?.type === "op" && peek().value === "(") {
        const fn = FUNCS[tok.value];
        if (!fn) throw new Error(`Unknown function "${tok.value}".`);
        eat(); // '('
        const args = [];
        if (!(peek()?.type === "op" && peek().value === ")")) {
          args.push(parseExpr());
          while (peek()?.type === "op" && peek().value === ",") {
            eat();
            args.push(parseExpr());
          }
        }
        if (peek()?.type !== "op" || peek().value !== ")") {
          throw new Error(`Missing closing parenthesis for "${tok.value}".`);
        }
        eat();
        return fn(...args);
      }
      if (Object.prototype.hasOwnProperty.call(CONSTS, tok.value)) {
        return CONSTS[tok.value];
      }
      throw new Error(`Unknown identifier "${tok.value}".`);
    }
    throw new Error(`Unexpected token "${tok.value}".`);
  };

  const result = parseExpr();
  if (pos < tokens.length) {
    throw new Error(`Unexpected trailing token "${tokens[pos].value}".`);
  }
  if (!Number.isFinite(result)) {
    throw new Error("Result is not a finite number.");
  }
  // Avoid floating-point noise like 0.30000000000000004
  return Math.abs(result) < 1e15 ? Number(result.toPrecision(12)) : result;
}

function getBuiltinToolSpecs({ includeWriteProposals = true } = {}) {
  return BUILTIN_TOOL_SPECS.filter((t) => (includeWriteProposals ? true : t.readOnly));
}

function isBuiltinTool(name) {
  return BUILTIN_TOOL_NAMES.has(name);
}

function resolveVaultNoteFile(app, pathOrTitle, isProtectedPath) {
  const raw = String(pathOrTitle || "").trim().replace(/^\[\[|\]\]$/g, "").split("|")[0].trim();
  if (!raw) return { file: null, error: "Note path or title is required." };

  const norm = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (isProtectedPath?.(norm)) {
    return { file: null, blocked: true, error: `Access denied: "${norm}" is inside a protected folder.` };
  }

  const direct = app.vault.getAbstractFileByPath(norm) || app.vault.getAbstractFileByPath(norm.endsWith(".md") ? norm : `${norm}.md`);
  if (direct && direct.extension === "md") {
    if (isProtectedPath?.(direct.path)) {
      return { file: null, blocked: true, error: `Access denied: "${direct.path}" is inside a protected folder.` };
    }
    return { file: direct, error: null };
  }

  const lower = norm.toLowerCase().replace(/\.md$/i, "");
  const all = app.vault.getMarkdownFiles().filter((f) => !isProtectedPath?.(f.path));
  const exact = all.find(
    (f) => f.basename.toLowerCase() === lower || f.path.toLowerCase().replace(/\.md$/i, "") === lower
  );
  if (exact) return { file: exact, error: null };

  const partial = all.find((f) => f.basename.toLowerCase().includes(lower));
  if (partial) return { file: partial, error: null };

  return { file: null, error: `No non-protected note found matching "${raw}".` };
}

class VaultToolExecutor {
  constructor(plugin) {
    this.plugin = plugin;
  }

  _isProtected(p) {
    return Boolean(this.plugin.isProtectedPath?.(p));
  }

  _redact(text) {
    return this.plugin.secretVault ? this.plugin.secretVault.redact(text) : String(text || "");
  }

  async execute(name, args = {}) {
    const start = Date.now();
    try {
      const res = await this._dispatch(name, args || {});
      return {
        ...res,
        text: this._redact(res.text || ""),
        durationMs: Date.now() - start
      };
    } catch (err) {
      return {
        ok: false,
        readOnly: true,
        text: this._redact(`Tool error (${name}): ${err?.message || err}`),
        resultState: "error",
        durationMs: Date.now() - start
      };
    }
  }

  async _dispatch(name, args) {
    const app = this.plugin.app;

    if (name === "get_datetime") {
      const now = new Date();
      const tz = String(args.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC").trim();
      let formatted = now.toString();
      let weekday = "";
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "medium"
        }).format(now);
        weekday = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" }).format(now);
      } catch {
        // invalid timezone fallback to UTC
      }
      return {
        ok: true,
        readOnly: true,
        resultState: "ok",
        text: `Local/Requested time (${tz}): ${formatted}\nDay: ${weekday || "unknown"}\nISO UTC: ${now.toISOString()}`
      };
    }

    if (name === "calculate") {
      const expr = String(args.expression || "").trim();
      const value = evaluateMathExpression(expr);
      return {
        ok: true,
        readOnly: true,
        resultState: "ok",
        text: `${expr} = ${value}`
      };
    }

    if (name === "vault_search") {
      const query = String(args.query || "").trim();
      if (!query) return { ok: false, readOnly: true, resultState: "error", text: "Search query is required." };
      const folderFilter = String(args.folder || "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
      if (folderFilter && this._isProtected(folderFilter)) {
        return { ok: false, readOnly: true, resultState: "blocked", text: `Access denied: "${folderFilter}" is protected.` };
      }
      const maxResults = Math.max(1, Math.min(8, Number(args.maxResults) || 5));
      const hits = await this.plugin.retriever.retrieveRelevantNotes(query, {
        activeFile: app.workspace.getActiveFile(),
        maxNotes: maxResults * 2,
        maxCharsPerNote: 900
      });
      const filtered = hits
        .filter((h) => !this._isProtected(h.path))
        .filter((h) => !folderFilter || h.path.toLowerCase().startsWith(`${folderFilter}/`))
        .slice(0, maxResults);
      if (!filtered.length) {
        return { ok: true, readOnly: true, resultState: "empty", text: `No matching notes found for "${query}".` };
      }
      const lines = filtered.map((h, i) =>
        `${i + 1}. [[${h.title}]] (\`${h.path}\`${h.heading ? ` · §${h.heading}` : ""})\n${String(h.excerpt || "").slice(0, 650)}`
      );
      return {
        ok: true,
        readOnly: true,
        resultState: `${filtered.length} hit(s)`,
        sources: filtered.map((h) => h.title),
        text: `Found ${filtered.length} note(s) for "${query}":\n\n${lines.join("\n\n")}`
      };
    }

    if (name === "vault_read_note") {
      const res = resolveVaultNoteFile(app, args.pathOrTitle, (p) => this._isProtected(p));
      if (!res.file) {
        return { ok: false, readOnly: true, resultState: res.blocked ? "blocked" : "not_found", text: res.error };
      }
      const maxChars = Math.max(300, Math.min(10000, Number(args.maxChars) || 4500));
      const content = await app.vault.cachedRead(res.file);
      const truncated = content.length > maxChars;
      return {
        ok: true,
        readOnly: true,
        resultState: truncated ? "truncated" : "ok",
        sources: [res.file.basename],
        text: `Note: [[${res.file.basename}]] (\`${res.file.path}\`, ${content.length} chars)\n\n${content.slice(0, maxChars)}${truncated ? "\n\n[...truncated...]" : ""}`
      };
    }

    if (name === "vault_list_files") {
      const folder = String(args.folder || "").trim().replace(/^\/+|\/+$/g, "");
      if (folder && this._isProtected(folder)) {
        return { ok: false, readOnly: true, resultState: "blocked", text: `Access denied: "${folder}" is protected.` };
      }
      const limit = Math.max(5, Math.min(60, Number(args.limit) || 30));
      const all = app.vault.getMarkdownFiles().filter((f) => !this._isProtected(f.path));
      if (!folder) {
        const counts = new Map();
        for (const f of all) {
          const top = f.path.includes("/") ? f.path.split("/")[0] : "(root)";
          counts.set(top, (counts.get(top) || 0) + 1);
        }
        const summary = Array.from(counts.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([k, v]) => `- ${k}: ${v} note(s)`)
          .join("\n");
        const sample = all.slice(0, Math.min(limit, 20)).map((f) => `- \`${f.path}\``).join("\n");
        return {
          ok: true,
          readOnly: true,
          resultState: `${all.length} note(s)`,
          text: `Vault overview (${all.length} non-protected Markdown notes; Vault/ & .obsidian/ excluded):\n${summary}\n\nSample:\n${sample}`
        };
      }
      const lowerPrefix = `${folder.toLowerCase()}/`;
      const matches = all.filter((f) => f.path.toLowerCase().startsWith(lowerPrefix));
      const shown = matches.slice(0, limit).map((f) => `- [[${f.basename}]] (\`${f.path}\`)`).join("\n");
      return {
        ok: true,
        readOnly: true,
        resultState: `${matches.length} note(s)`,
        text: matches.length
          ? `Notes in \`${folder}/\` (${matches.length} total):\n${shown}`
          : `No non-protected notes found in \`${folder}/\`.`
      };
    }

    if (name === "vault_get_links") {
      const res = resolveVaultNoteFile(app, args.pathOrTitle, (p) => this._isProtected(p));
      if (!res.file) {
        return { ok: false, readOnly: true, resultState: res.blocked ? "blocked" : "not_found", text: res.error };
      }
      await this.plugin.retriever.ensureIndexBuilt();
      const outgoing = (this.plugin.retriever.getLinkedPaths(res.file) || []).filter((p) => !this._isProtected(p));
      const backlinks = (this.plugin.retriever.getBacklinkPaths(res.file) || []).filter((p) => !this._isProtected(p));
      return {
        ok: true,
        readOnly: true,
        resultState: `${outgoing.length} out / ${backlinks.length} in`,
        sources: [res.file.basename],
        text: [
          `Links for [[${res.file.basename}]] (\`${res.file.path}\`):`,
          `Outgoing (${outgoing.length}): ${outgoing.length ? outgoing.map((p) => `\`${p}\``).join(", ") : "none"}`,
          `Backlinks (${backlinks.length}): ${backlinks.length ? backlinks.map((p) => `\`${p}\``).join(", ") : "none"}`
        ].join("\n")
      };
    }

    if (name === "vault_get_open_tasks") {
      const scope = String(args.scope || "all").toLowerCase() === "today" ? "today" : "all";
      const folder = String(args.folder || "").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
      if (folder && this._isProtected(folder)) {
        return { ok: false, readOnly: true, resultState: "blocked", text: `Access denied: "${folder}" is protected.` };
      }
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 25));

      const extractNoteTasksAndContext = (content) => {
        const lines = String(content || "").split(/\r?\n/);
        let currentHeading = "General";
        const tasks = [];
        const contextSections = [];
        let activeCtx = null;
        const CONTEXT_HEADING_RE = /^(strategy|plan|priorit(?:y|ies)|focus|notes?|actions?(?:\s+needed)?|log|goals?|reflection)\b/i;

        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx];
          const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
          if (hMatch) {
            currentHeading = hMatch[2].trim();
            if (activeCtx) {
              if (activeCtx.lines.some((l) => l.trim())) contextSections.push(activeCtx);
              activeCtx = null;
            }
            if (CONTEXT_HEADING_RE.test(currentHeading) && !/^focus$/i.test(currentHeading)) {
              activeCtx = { heading: currentHeading, lines: [] };
            }
            continue;
          }
          const tMatch = line.match(/^\s*[-*]\s+\[\s\]\s+(.+)$/);
          if (tMatch) {
            tasks.push({ heading: currentHeading, text: tMatch[1].trim() });
          } else if (activeCtx) {
            if (line.trim()) activeCtx.lines.push(line.trim());
          }
        }
        if (activeCtx && activeCtx.lines.some((l) => l.trim())) {
          contextSections.push(activeCtx);
        }
        return { tasks, contextSections };
      };

      const sectionsOut = [];
      let todayPath = null;
      let totalCount = 0;
      const sources = [];

      // Always resolve and highlight today's Daily Note first when available
      const dailyTarget = typeof this.plugin.resolveDailyNoteTarget === "function"
        ? this.plugin.resolveDailyNoteTarget(app)
        : { status: "none", file: null };

      if (dailyTarget?.status === "resolved" && dailyTarget.file && !this._isProtected(dailyTarget.file.path)) {
        todayPath = dailyTarget.file.path;
        const content = await app.vault.cachedRead(dailyTarget.file);
        const { tasks: todayTasks, contextSections } = extractNoteTasksAndContext(content);
        sources.push(dailyTarget.file.basename);
        totalCount += todayTasks.length;

        const todayLines = [`### Today's Daily Note ([[${dailyTarget.file.basename}]])`];
        if (todayTasks.length) {
          todayLines.push(`Pending checkboxes (${todayTasks.length}):`);
          for (const t of todayTasks) {
            todayLines.push(`- ${t.text} *(section: ${t.heading})*`);
          }
        } else {
          todayLines.push("No unchecked `- [ ]` checkboxes in today's daily note.");
        }
        if (contextSections.length) {
          todayLines.push("", "Context from today's note (use this to prioritize, spot mismatches, and match pacing):");
          for (const cs of contextSections) {
            todayLines.push(`**${cs.heading}:**\n${cs.lines.join("\n").slice(0, 700)}`);
          }
        }
        sectionsOut.push(todayLines.join("\n"));
      }

      if (scope !== "today" || !todayPath) {
        const files = app.vault
          .getMarkdownFiles()
          .filter((f) => !this._isProtected(f.path))
          .filter((f) => f.path !== todayPath)
          .filter((f) => !folder || f.path.toLowerCase().startsWith(`${folder}/`))
          .sort((a, b) => (b.stat?.mtime || 0) - (a.stat?.mtime || 0))
          .slice(0, 60);

        const backlog = [];
        for (const f of files) {
          if (backlog.length >= Math.max(1, limit - totalCount)) break;
          const content = await app.vault.cachedRead(f);
          const { tasks } = extractNoteTasksAndContext(content);
          for (const t of tasks) {
            backlog.push(`- ${t.text} — [[${f.basename}]]`);
            totalCount++;
            if (totalCount >= limit) break;
          }
        }
        if (backlog.length) {
          sectionsOut.push(`### Other Open Tasks (Backlog: ${backlog.length})\n${backlog.join("\n")}`);
        }
      }

      if (!sectionsOut.length) {
        return { ok: true, readOnly: true, resultState: "empty", text: "No open tasks (`- [ ]`) found in non-protected notes." };
      }
      return {
        ok: true,
        readOnly: true,
        resultState: `${totalCount} task(s)`,
        sources,
        text: sectionsOut.join("\n\n")
      };
    }

    if (name === "vault_propose_append_daily") {
      if (this.plugin.store.settings.enableWriteProposalTools === false) {
        return { ok: false, readOnly: false, resultState: "disabled", text: "Write-proposal tools are disabled in Settings." };
      }
      const payload = String(args.content || "").trim();
      if (!payload) return { ok: false, readOnly: false, resultState: "error", text: "Content is required." };
      const target = this.plugin.resolveDailyNoteTarget(app);
      if (target.status !== "resolved" || !target.file) {
        // Today's Daily Note doesn't exist yet -> propose creating it cleanly with frontmatter & sections
        const cfg = typeof this.plugin.getDailyNotesConfig === "function"
          ? this.plugin.getDailyNotesConfig(app)
          : { folder: "04 - Daily", format: "YYYY-MM-DD" };
        const ymd = typeof this.plugin.formatTodayYMD === "function"
          ? this.plugin.formatTodayYMD()
          : new Date().toISOString().slice(0, 10);
        const suggestedPath = typeof this.plugin.buildDailyNotePath === "function"
          ? this.plugin.buildDailyNotePath(cfg, ymd)
          : `04 - Daily/${ymd}.md`;
        if (this._isProtected(suggestedPath)) {
          return { ok: false, readOnly: false, resultState: "blocked", text: "Daily note path is inside a protected folder." };
        }
        const sectionHint = String(args.sectionHint || "Focus").trim();
        const headingTitle = sectionHint[0].toUpperCase() + sectionHint.slice(1);
        const noteContent = [
          "---",
          `date: ${ymd}`,
          "type: daily",
          "tags:",
          "  - daily",
          "---",
          "",
          `# ${ymd}`,
          "",
          `## ${headingTitle}`,
          "",
          payload,
          "",
          "## Notes",
          "",
          "- ",
          "",
          "## Log",
          "",
          "- ",
          ""
        ].join("\n");
        return {
          ok: true,
          readOnly: false,
          resultState: "proposal_ready",
          pendingNewNote: { suggestedPath, content: noteContent },
          text: `Today's Daily Note does not exist yet. Prepared a new Daily Note proposal at \`${suggestedPath}\` — nothing has been written yet until the user approves the Create Note preview.`
        };
      }
      if (this._isProtected(target.file.path)) {
        return { ok: false, readOnly: false, resultState: "blocked", text: "Daily note is inside a protected folder." };
      }
      const orig = await app.vault.read(target.file);
      const sectionHint = String(args.sectionHint || "tasks").trim();
      const plan = this.plugin.planSectionInsertion(orig, payload, {
        sectionHint,
        fallbackNewHeading: `## ${sectionHint[0].toUpperCase()}${sectionHint.slice(1)}`
      });
      const pendingPatch = {
        targetPath: target.file.path,
        originalHash: this.plugin.computeContentHash(orig),
        proposedContent: plan.nextContent,
        changed: plan.nextContent !== orig
      };
      return {
        ok: true,
        readOnly: false,
        resultState: "proposal_ready",
        pendingPatch,
        sources: [target.file.basename],
        text: `Prepared Daily Note append proposal for [[${target.file.basename}]] (\`${target.file.path}\`). Nothing has been written yet — the user must approve the diff preview.`
      };
    }

    if (name === "vault_propose_create_note") {
      if (this.plugin.store.settings.enableWriteProposalTools === false) {
        return { ok: false, readOnly: false, resultState: "disabled", text: "Write-proposal tools are disabled in Settings." };
      }
      let targetPath = String(args.path || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      const content = String(args.content || "");
      if (!targetPath || !content.trim()) {
        return { ok: false, readOnly: false, resultState: "error", text: "Both path and content are required." };
      }
      if (!targetPath.toLowerCase().endsWith(".md")) targetPath += ".md";
      if (targetPath.includes("..") || this._isProtected(targetPath)) {
        return { ok: false, readOnly: false, resultState: "blocked", text: `Blocked target path "${targetPath}".` };
      }
      return {
        ok: true,
        readOnly: false,
        resultState: "proposal_ready",
        pendingNewNote: { suggestedPath: targetPath, content },
        text: `Prepared new note proposal at \`${targetPath}\` (${content.length} chars). Nothing has been written yet — the user must approve in the Create Note modal.`
      };
    }

    if (name === "vault_propose_edit_note") {
      if (this.plugin.store.settings.enableWriteProposalTools === false) {
        return { ok: false, readOnly: false, resultState: "disabled", text: "Write-proposal tools are disabled in Settings." };
      }
      const res = resolveVaultNoteFile(app, args.pathOrTitle, (p) => this._isProtected(p));
      if (!res.file) {
        return { ok: false, readOnly: false, resultState: res.blocked ? "blocked" : "not_found", text: res.error };
      }
      const find = String(args.find || "");
      const replace = String(args.replace ?? "");
      if (!find) return { ok: false, readOnly: false, resultState: "error", text: "Exact `find` text is required." };
      const orig = await app.vault.read(res.file);
      const idx = orig.indexOf(find);
      if (idx === -1) {
        return { ok: false, readOnly: false, resultState: "not_found", text: `Exact snippet not found in \`${res.file.path}\`. Read the note first with vault_read_note.` };
      }
      const proposedContent = orig.slice(0, idx) + replace + orig.slice(idx + find.length);
      const pendingPatch = {
        targetPath: res.file.path,
        originalHash: this.plugin.computeContentHash(orig),
        proposedContent,
        changed: proposedContent !== orig
      };
      return {
        ok: true,
        readOnly: false,
        resultState: "proposal_ready",
        pendingPatch,
        sources: [res.file.basename],
        text: `Prepared edit proposal for [[${res.file.basename}]] (\`${res.file.path}\`). Nothing has been written yet — the user must approve the diff preview.`
      };
    }

    return { ok: false, readOnly: true, resultState: "unknown", text: `Unknown built-in tool: ${name}` };
  }
}

module.exports = {
  BUILTIN_TOOL_SPECS,
  BUILTIN_TOOL_NAMES,
  getBuiltinToolSpecs,
  isBuiltinTool,
  evaluateMathExpression,
  resolveVaultNoteFile,
  VaultToolExecutor
};
