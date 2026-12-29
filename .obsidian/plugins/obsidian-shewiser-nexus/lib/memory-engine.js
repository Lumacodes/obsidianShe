"use strict";

const { parseFrontmatterAndBody, tokenize, safeSliceUnicode } = require("./retrieval");

/**
 * Phase 3 Personal Knowledge & Evolving Personality Engine.
 * Layer A: Multi-layer memory (episodic, semantic, preference, project, reflective, decision) + Tasks.
 * Layer B: Evidence-backed evolving personality model derived strictly from accumulated vault records.
 * Controlled pipeline: Observe -> Classify -> Validate -> Propose -> Approve -> Store -> Retrieve -> Reevaluate.
 */

function makeStableId(prefix, key) {
  let h = 2166136261;
  const s = String(key || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}-${(h >>> 0).toString(36)}`;
}

function extractNoteDate(path, frontmatter, stat) {
  const pathMatch = String(path || "").match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (pathMatch) return pathMatch[1];
  const fmMatch = String(frontmatter?.date || frontmatter?.created || "").match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (fmMatch) return fmMatch[1];
  if (stat?.mtime) {
    try {
      return new Date(stat.mtime).toISOString().slice(0, 10);
    } catch {}
  }
  return new Date().toISOString().slice(0, 10);
}

function parseExplicitDueDate(text) {
  const iso = String(text || "").match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso) return iso[1];
  const named = String(text || "").match(
    /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+20\d{2}\b/i
  );
  if (named) {
    const parsed = Date.parse(named[0]);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

/**
 * Extracts formal and informal decisions from Markdown prose without relying on explicit labels.
 * Distinguishes tentative choices vs confirmed decisions vs abandoned/revised approaches.
 */
function extractDecisionsFromNote({ path, title, body, date }) {
  const decisions = [];
  const sentences = String(body || "")
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 18 && s.length <= 420);

  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    const low = s.toLowerCase();

    // Ignore pure questions or hypotheticals without commitment/reasoning
    if (s.endsWith("?") && !/\bdecided\b|\bchose\b/i.test(low)) continue;

    const explicitMatch = /\b(?:decided to|decision:|chose to|going with|switched to|migrated to|moved to|we will use|i will use|i'll use|opting for|settled on)\b/i.test(low);
    const contrastWithReason =
      /\b(?:tried|used|tested|considered)\b/i.test(low) &&
      /\b(?:move to|switch to|switched to|chose|choosing|instead of|rather than|prefer)\b/i.test(low) &&
      /\b(?:but|however|instead|because|since|so i|therefore)\b/i.test(low);
    const multiSentenceContrast =
      i > 0 &&
      /\b(?:tried|considered|used)\b/i.test(sentences[i - 1].toLowerCase()) &&
      /\b(?:move to|switch to|use|choose|prefer)\b/i.test(low) &&
      /\b(?:because|since|gives me|simpler|faster|control|better)\b/i.test(low);

    if (!explicitMatch && !contrastWithReason && !multiSentenceContrast) continue;

    // Avoid turning casual "I think maybe..." into a confirmed decision
    const tentative = /\b(?:i think|maybe|might|considering|probably|tentative|for now)\b/i.test(low);
    const abandoned = /\b(?:abandoned|dropped|reverted|stopped using)\b/i.test(low);

    const contextSnippet = multiSentenceContrast ? `${sentences[i - 1]} ${s}` : s;
    const altMatch = contextSnippet.match(/\b(?:tried|used|instead of|over|rather than|from)\s+(?:using\s+)?([A-Za-z0-9_. -]{2,40}?)(?=[,.;]|\s+(?:but|because|to|for|gives))/i);
    const reasonMatch = contextSnippet.match(/\b(?:because|since|so that)\s+([^.!?]{6,140})/i);

    decisions.push({
      id: makeStableId("dec", `${path}:${contextSnippet.slice(0, 80)}`),
      choice: safeSliceUnicode(s, 180),
      alternatives: altMatch ? [altMatch[1].trim()] : [],
      reason: reasonMatch ? reasonMatch[1].trim() : "",
      constraints: [],
      tradeOffs: "",
      date,
      project: title,
      sourcePath: path,
      excerpt: safeSliceUnicode(contextSnippet, 260),
      status: abandoned ? "abandoned" : tentative ? "tentative" : "confirmed",
      outcomeKnown: false
    });
  }

  return decisions;
}

/**
 * Extracts tasks deterministically from checkboxes, TODOs, deadlines, and natural-language commitments.
 */
function extractTasksFromNote({ path, title, body, date }) {
  const tasks = [];
  const lines = String(body || "").split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let status = null;
    let desc = "";

    const cb = trimmed.match(/^[-*]\s+\[([ xX/-])\]\s+(.+)$/);
    if (cb) {
      const mark = cb[1].toLowerCase();
      status = mark === "x" ? "completed" : mark === "-" ? "abandoned" : mark === "/" ? "in_progress" : "planned";
      desc = cb[2].trim();
    } else {
      const todo = trimmed.match(/^(?:TODO|FIXME|ACTION|NEXT)\s*:\s*(.+)$/i);
      if (todo) {
        status = "planned";
        desc = todo[1].trim();
      } else {
        const nl = trimmed.match(
          /^(?:[-*]\s+)?(?:i need to|need to|i will finish|working on|blocked by|postponed)\s+(.+)$/i
        );
        if (nl && trimmed.length <= 200) {
          const low = trimmed.toLowerCase();
          status = low.includes("blocked")
            ? "blocked"
            : low.includes("postponed")
            ? "postponed"
            : low.includes("working on")
            ? "in_progress"
            : "mentioned";
          desc = trimmed.replace(/^[-*]\s+/, "");
        }
      }
    }

    if (!desc || desc.length < 4) continue;
    const dueDate = parseExplicitDueDate(desc);
    tasks.push({
      id: makeStableId("task", `${path}:${desc.toLowerCase()}`),
      description: safeSliceUnicode(desc, 200),
      sourcePath: path,
      project: title,
      createdDate: date,
      dueDate,
      lastMentionedDate: date,
      status,
      snoozedUntil: null,
      dismissed: false
    });
  }

  return tasks;
}

const DOMAIN_SIGNALS = [
  {
    domain: "software & systems",
    terms: ["code", "coding", "programming", "python", "rust", "javascript", "typescript", "nvim", "neovim", "linux", "algorithm", "automata", "compiler", "database", "api", "git", "debug", "architecture", "retrieval", "bm25", "ollama", "llm"],
    observation: "Explores software engineering, tooling, and system internals"
  },
  {
    domain: "music & sound",
    terms: ["music", "audio", "synth", "mix", "mixing", "mastering", "daw", "ableton", "fl studio", "chord", "melody", "beat", "sound design", "track", "vocal", "eq", "reverb", "compressor", "stem"],
    observation: "Works with music production, sound design, and creative audio experiments"
  },
  {
    domain: "college & learning",
    terms: ["college", "exam", "semester", "lecture", "assignment", "course", "syllabus", "study", "chapter", "theorem", "proof", "notes", "revision"],
    observation: "Maintains academic coursework, deadlines, and structured study notes"
  },
  {
    domain: "personal reflection",
    terms: ["diary", "journal", "today", "felt", "feeling", "thinking", "realized", "reflect", "grateful", "anxious", "focused", "goal", "habit", "decision"],
    observation: "Uses writing for chronological reflection, tracking thoughts, and decision-making"
  }
];

const STYLE_SIGNALS = [
  {
    id: "mechanisms_over_surface",
    terms: ["why", "mechanism", "under the hood", "architecture", "internals", "first principles", "trade-off", "tradeoff", "proof", "benchmark"],
    observation: "Prefers understanding underlying mechanisms, trade-offs, and evidence over surface instructions"
  },
  {
    id: "keyboard_minimalist",
    terms: ["vim", "neovim", "keymap", "shortcut", "hotkey", "minimal", "terminal", "tmux", "ghostty", "cli"],
    observation: "Favors keyboard-first, minimal, low-friction tools and workflows"
  },
  {
    id: "local_privacy_first",
    terms: ["local", "offline", "privacy", "ollama", "gguf", "localhost", "self-hosted", "open source"],
    observation: "Values local-first control, privacy, and running tools on own hardware"
  }
];

/**
 * Extracts Layer A memories, decisions, tasks, and candidate Layer B observations from one note.
 */
function analyzeNoteContent({ path, title, rawContent, stat = {}, cache = null }) {
  const { meta, body } = parseFrontmatterAndBody(rawContent);
  const date = extractNoteDate(path, cache?.frontmatter || {}, stat);
  const lowBody = `${title} ${body}`.toLowerCase();
  const tokens = tokenize(lowBody);
  const tokenSet = new Set(tokens);

  const memories = [];
  const observations = [];

  // Episodic memory: dated notes / daily journals / reflections
  const isDated = /\b20\d{2}-\d{2}-\d{2}\b/.test(path) || meta.tags.includes("daily") || /diary|journal/i.test(path);
  if (isDated && body.trim().length >= 20) {
    memories.push({
      id: makeStableId("mem", `episodic:${path}`),
      layer: "episodic",
      summary: safeSliceUnicode(body.replace(/\s+/g, " ").trim(), 220),
      sourcePath: path,
      title,
      date,
      explicit: true,
      confidence: 0.9,
      status: "approved" // grounded directly in dated vault entry
    });
  }

  // Semantic & domain signals
  for (const sig of DOMAIN_SIGNALS) {
    const matched = sig.terms.filter((t) => (t.includes(" ") ? lowBody.includes(t) : tokenSet.has(t)));
    if (matched.length >= 2) {
      observations.push({
        key: `domain:${sig.domain}`,
        domain: sig.domain,
        observation: sig.observation,
        explicitVsInference: "inference",
        sourcePath: path,
        title,
        date,
        excerpt: `Matched terms (${matched.slice(0, 4).join(", ")}) in [[${title}]]`
      });
      memories.push({
        id: makeStableId("mem", `semantic:${sig.domain}:${path}`),
        layer: "semantic",
        summary: `${sig.domain}: ${title} (${matched.slice(0, 4).join(", ")})`,
        sourcePath: path,
        title,
        date,
        explicit: false,
        confidence: Math.min(0.85, 0.4 + matched.length * 0.1),
        status: "approved"
      });
    }
  }

  // Style / preference signals -> ALWAYS proposed first, strengthened across multiple notes
  for (const st of STYLE_SIGNALS) {
    const matched = st.terms.filter((t) => (t.includes(" ") ? lowBody.includes(t) : tokenSet.has(t)));
    if (matched.length >= 2) {
      observations.push({
        key: `style:${st.id}`,
        domain: "interaction_preference",
        observation: st.observation,
        explicitVsInference: "inference",
        sourcePath: path,
        title,
        date,
        excerpt: `Observed (${matched.slice(0, 3).join(", ")}) in [[${title}]]`
      });
      memories.push({
        id: makeStableId("mem", `pref:${st.id}:${path}`),
        layer: "preference",
        summary: st.observation,
        sourcePath: path,
        title,
        date,
        explicit: false,
        confidence: 0.45,
        status: "proposed" // controlled pipeline: requires multi-note or user approval
      });
    }
  }

  // Explicit preference sentences ("I prefer X", "I like Y", "I dislike Z") -> proposed for review
  for (const line of body.split(/\r?\n/)) {
    const pref = line.trim().match(/^(?:[-*]\s+)?(?:i prefer|i like|i love|i dislike|i hate|my goal is|i want to build)\s+(.{6,160})$/i);
    if (pref) {
      const text = pref[0].replace(/^[-*]\s+/, "").trim();
      const isGoal = /\bgoal|want to build\b/i.test(text);
      memories.push({
        id: makeStableId("mem", `${isGoal ? "project" : "pref"}:${path}:${text.slice(0, 50)}`),
        layer: isGoal ? "project" : "preference",
        summary: text,
        sourcePath: path,
        title,
        date,
        explicit: true,
        confidence: 0.7,
        status: "proposed"
      });
    }
  }

  // Project / Goal detection from frontmatter or headings
  if (meta.tags.some((t) => /project|goal|coding|college/.test(t)) || /\bproject|roadmap|milestone\b/i.test(title)) {
    memories.push({
      id: makeStableId("mem", `project:${path}`),
      layer: "project",
      summary: `Project / goal note [[${title}]] (${meta.tags.join(", ") || "active"})`,
      sourcePath: path,
      title,
      date,
      explicit: true,
      confidence: 0.8,
      status: "approved"
    });
  }

  const decisions = extractDecisionsFromNote({ path, title, body, date });
  for (const d of decisions) {
    memories.push({
      id: makeStableId("mem", `decision:${d.id}`),
      layer: "decision",
      summary: `${d.choice}${d.reason ? ` — because ${d.reason}` : ""}`,
      sourcePath: path,
      title,
      date,
      explicit: d.status === "confirmed",
      confidence: d.status === "confirmed" ? 0.82 : 0.55,
      status: "approved"
    });
  }

  const tasks = extractTasksFromNote({ path, title, body, date });
  return { memories, decisions, tasks, observations, date };
}

const { isProtectedPath, DEFAULT_LOCKED_FOLDERS } = require("./vault-lock");

class PersonalIntelligenceEngine {
  constructor(initialState = null, getProtectedFolders = () => DEFAULT_LOCKED_FOLDERS) {
    this.getProtectedFolders = getProtectedFolders;
    this.memories = new Map();     // id -> memory record
    this.decisions = new Map();    // id -> decision record
    this.tasks = new Map();        // id -> task record
    this.observations = new Map(); // key -> evolving personality observation
    this.noteChecksums = new Map(); // path -> lastAnalyzedMtime
    this.lastConsolidatedAt = 0;

    if (initialState) {
      this.load(initialState);
    }
  }

  _isProtected(filePath) {
    const folders = typeof this.getProtectedFolders === "function"
      ? this.getProtectedFolders()
      : DEFAULT_LOCKED_FOLDERS;
    return isProtectedPath(filePath, folders);
  }

  purgeProtectedPaths() {
    let removed = 0;
    for (const p of Array.from(this.noteChecksums.keys())) {
      if (this._isProtected(p)) {
        this.handleDeletedPath(p);
        this.noteChecksums.delete(p);
        removed++;
      }
    }
    for (const [id, m] of Array.from(this.memories.entries())) {
      if (m?.sourcePath && this._isProtected(m.sourcePath)) {
        this.memories.delete(id);
        removed++;
      }
    }
    for (const [id, d] of Array.from(this.decisions.entries())) {
      if (d?.sourcePath && this._isProtected(d.sourcePath)) {
        this.decisions.delete(id);
        removed++;
      }
    }
    for (const [id, t] of Array.from(this.tasks.entries())) {
      if (t?.sourcePath && this._isProtected(t.sourcePath)) {
        this.tasks.delete(id);
        removed++;
      }
    }
    return removed;
  }

  load(raw) {
    if (!raw || typeof raw !== "object") return false;
    this.memories.clear();
    this.decisions.clear();
    this.tasks.clear();
    this.observations.clear();
    this.noteChecksums.clear();

    if (Array.isArray(raw.memories)) {
      for (const m of raw.memories) {
        if (m && m.id && m.summary) this.memories.set(m.id, m);
      }
    }
    if (Array.isArray(raw.decisions)) {
      for (const d of raw.decisions) {
        if (d && d.id && d.choice) this.decisions.set(d.id, d);
      }
    }
    if (Array.isArray(raw.tasks)) {
      for (const t of raw.tasks) {
        if (t && t.id && t.description) this.tasks.set(t.id, t);
      }
    }
    if (Array.isArray(raw.observations)) {
      for (const o of raw.observations) {
        if (o && o.key && o.observation) this.observations.set(o.key, o);
      }
    }
    if (raw.noteChecksums && typeof raw.noteChecksums === "object") {
      for (const [k, v] of Object.entries(raw.noteChecksums)) {
        this.noteChecksums.set(k, v);
      }
    }
    this.lastConsolidatedAt = raw.lastConsolidatedAt || 0;
    return true;
  }

  serialize() {
    return {
      schemaVersion: 1,
      lastConsolidatedAt: this.lastConsolidatedAt,
      memories: Array.from(this.memories.values()),
      decisions: Array.from(this.decisions.values()),
      tasks: Array.from(this.tasks.values()),
      observations: Array.from(this.observations.values()),
      noteChecksums: Object.fromEntries(this.noteChecksums)
    };
  }

  /**
   * Processes a note incrementally without wiping user approvals, rejections, or historical decisions.
   */
  ingestNote({ path, title, rawContent, stat = {}, cache = null }) {
    if (this._isProtected(path)) return { skipped: true, reason: "protected" };
    const analyzed = analyzeNoteContent({ path, title, rawContent, stat, cache });
    this.noteChecksums.set(path, stat.mtime || Date.now());

    // Update memories from this path, preserving explicit user rejection/approval decisions
    for (const m of analyzed.memories) {
      const prev = this.memories.get(m.id);
      if (prev) {
        if (prev.status === "rejected" || prev.status === "deleted") continue;
        this.memories.set(m.id, {
          ...m,
          status: prev.userEdited ? prev.status : prev.status === "approved" ? "approved" : m.status,
          summary: prev.userEdited ? prev.summary : m.summary
        });
      } else {
        this.memories.set(m.id, m);
      }
    }

    // Preserve historical decisions; record revisions rather than overwriting
    for (const d of analyzed.decisions) {
      if (!this.decisions.has(d.id)) {
        // Check if an older decision in same project conflicts / supersedes
        for (const existing of this.decisions.values()) {
          if (existing.sourcePath !== path && existing.project === d.project && existing.status === "confirmed") {
            existing.revisions = existing.revisions || [];
            if (!existing.revisions.some((r) => r.newDecisionId === d.id)) {
              existing.revisions.push({ date: d.date, newDecisionId: d.id, note: d.choice });
            }
          }
        }
        this.decisions.set(d.id, d);
      }
    }

    // Reconcile tasks from this path while keeping user snooze/dismiss state
    const activeIdsForPath = new Set(analyzed.tasks.map((t) => t.id));
    for (const t of analyzed.tasks) {
      const prev = this.tasks.get(t.id);
      if (prev) {
        this.tasks.set(t.id, {
          ...prev,
          status: prev.userConfirmedStatus || t.status,
          dueDate: t.dueDate || prev.dueDate,
          lastMentionedDate: t.lastMentionedDate
        });
      } else {
        this.tasks.set(t.id, t);
      }
    }
    // If a previously open task line disappeared from this note, mark needs_confirmation rather than deleting history
    for (const existing of this.tasks.values()) {
      if (existing.sourcePath === path && !activeIdsForPath.has(existing.id) && existing.status !== "completed" && existing.status !== "abandoned") {
        existing.status = "needs_confirmation";
      }
    }

    // Evolve Layer B observations strictly from accumulated evidence
    for (const obs of analyzed.observations) {
      this._observePattern(obs);
    }

    this.lastConsolidatedAt = Date.now();
    return analyzed;
  }

  _observePattern(obs) {
    const prev = this.observations.get(obs.key);
    if (!prev) {
      this.observations.set(obs.key, {
        key: obs.key,
        domain: obs.domain,
        observation: obs.observation,
        explicitVsInference: obs.explicitVsInference,
        evidence: [{ path: obs.sourcePath, title: obs.title, excerpt: obs.excerpt, date: obs.date }],
        frequency: 1,
        confidence: 0.3, // Single note NEVER creates a strong permanent trait
        status: "emerging",
        firstSeen: obs.date,
        lastSeen: obs.date,
        userCorrected: false,
        history: [{ date: obs.date, confidence: 0.3, event: "first_observed", path: obs.sourcePath }]
      });
      return;
    }

    if (prev.status === "rejected" || prev.userCorrected) {
      // Respect user correction; record historical sighting without overriding user stance
      return;
    }

    const alreadyCited = prev.evidence.some((e) => e.path === obs.sourcePath);
    if (!alreadyCited) {
      prev.evidence.push({ path: obs.sourcePath, title: obs.title, excerpt: obs.excerpt, date: obs.date });
      if (prev.evidence.length > 12) prev.evidence = prev.evidence.slice(-12);
      prev.frequency = prev.evidence.length;
    }
    if (obs.date > prev.lastSeen) prev.lastSeen = obs.date;

    const distinctDays = new Set(prev.evidence.map((e) => e.date)).size;
    const nextConfidence = Number(Math.min(0.92, 0.25 + prev.frequency * 0.14 + (distinctDays > 1 ? 0.12 : 0)).toFixed(2));
    const nextStatus = prev.frequency >= 3 ? "recurring" : prev.frequency === 2 ? "developing" : "emerging";

    if (nextConfidence !== prev.confidence || nextStatus !== prev.status) {
      prev.confidence = nextConfidence;
      prev.status = nextStatus;
      prev.history.push({
        date: obs.date,
        confidence: nextConfidence,
        event: `strengthened_${nextStatus}`,
        path: obs.sourcePath
      });
      if (prev.history.length > 20) prev.history = prev.history.slice(-20);
    }
  }

  /**
   * Re-evaluates staleness/contradictions when notes are deleted, renamed, or missing.
   */
  handleDeletedPath(deletedPath) {
    this.noteChecksums.delete(deletedPath);
    for (const m of this.memories.values()) {
      if (m.sourcePath === deletedPath) {
        m.missingSource = true;
      }
    }
    for (const d of this.decisions.values()) {
      if (d.sourcePath === deletedPath) {
        d.missingSource = true;
      }
    }
    for (const t of this.tasks.values()) {
      if (t.sourcePath === deletedPath && t.status !== "completed") {
        t.missingSource = true;
        t.status = "needs_confirmation";
      }
    }
    for (const o of this.observations.values()) {
      const before = o.evidence.length;
      o.evidence = o.evidence.filter((e) => e.path !== deletedPath);
      if (o.evidence.length !== before) {
        o.frequency = o.evidence.length;
        if (o.frequency === 0) {
          o.status = "weakening";
          o.confidence = 0.1;
          o.history.push({
            date: new Date().toISOString().slice(0, 10),
            confidence: 0.1,
            event: "source_deleted",
            path: deletedPath
          });
        }
      }
    }
  }

  handleRenamedPath(oldPath, newPath, newTitle) {
    const c = this.noteChecksums.get(oldPath);
    if (c !== undefined) {
      this.noteChecksums.delete(oldPath);
      this.noteChecksums.set(newPath, c);
    }
    for (const m of this.memories.values()) {
      if (m.sourcePath === oldPath) {
        m.sourcePath = newPath;
        if (newTitle) m.title = newTitle;
        m.missingSource = false;
      }
    }
    for (const d of this.decisions.values()) {
      if (d.sourcePath === oldPath) {
        d.sourcePath = newPath;
        d.missingSource = false;
      }
    }
    for (const t of this.tasks.values()) {
      if (t.sourcePath === oldPath) {
        t.sourcePath = newPath;
        t.missingSource = false;
      }
    }
    for (const o of this.observations.values()) {
      for (const e of o.evidence) {
        if (e.path === oldPath) {
          e.path = newPath;
          if (newTitle) e.title = newTitle;
        }
      }
    }
  }

  // User control API (Approve / Reject / Edit / Delete / Task transitions)
  approveMemory(id) {
    const m = this.memories.get(id);
    if (!m) return false;
    m.status = "approved";
    m.confidence = Math.max(m.confidence || 0.5, 0.85);
    return true;
  }

  rejectMemory(id) {
    const m = this.memories.get(id);
    if (!m) return false;
    m.status = "rejected";
    return true;
  }

  editMemory(id, nextSummary) {
    const m = this.memories.get(id);
    if (!m || !nextSummary) return false;
    m.summary = String(nextSummary).trim();
    m.userEdited = true;
    m.status = "approved";
    return true;
  }

  deleteMemory(id) {
    return this.memories.delete(id);
  }

  correctObservation(key, { action, newText = null }) {
    const o = this.observations.get(key);
    if (!o) return false;
    const today = new Date().toISOString().slice(0, 10);
    if (action === "reject") {
      o.status = "rejected";
      o.confidence = 0;
      o.userCorrected = true;
      o.history.push({ date: today, confidence: 0, event: "user_rejected" });
    } else if (action === "edit" && newText) {
      o.observation = String(newText).trim();
      o.userCorrected = true;
      o.explicitVsInference = "user_corrected";
      o.status = "recurring";
      o.confidence = 0.95;
      o.history.push({ date: today, confidence: 0.95, event: "user_corrected" });
    } else if (action === "delete") {
      return this.observations.delete(key);
    }
    return true;
  }

  updateTaskStatus(id, status, { snoozeDays = 0, dismissed = false } = {}) {
    const t = this.tasks.get(id);
    if (!t) return false;
    if (status) {
      t.status = status;
      t.userConfirmedStatus = status;
    }
    if (snoozeDays > 0) {
      t.snoozedUntil = Date.now() + snoozeDays * 86400 * 1000;
    }
    if (dismissed) {
      t.dismissed = true;
    }
    return true;
  }

  /**
   * Builds Layer B personality summary strictly from observations with >= 2 evidence sources
   * or explicit user correction/approval — never from a single isolated note!
   */
  getPersonalityProfilePrompt() {
    const activeObs = Array.from(this.observations.values())
      .filter((o) => o.status !== "rejected" && o.status !== "weakening" && (o.frequency >= 2 || o.userCorrected))
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, 6);

    const approvedPrefs = Array.from(this.memories.values())
      .filter((m) => m.layer === "preference" && m.status === "approved" && !m.missingSource)
      .slice(0, 4);

    if (!activeObs.length && !approvedPrefs.length) {
      return "";
    }

    const lines = [];
    for (const o of activeObs) {
      lines.push(`- [${o.status}, conf ${o.confidence}, ${o.frequency} notes] ${o.observation}`);
    }
    for (const p of approvedPrefs) {
      lines.push(`- [approved preference, [[${p.title}]]] ${p.summary}`);
    }
    return lines.join("\n");
  }

  /**
   * Retrieves relevant memories & decisions across layers for a given query.
   */
  queryMemories(query, { maxMemories = 4, maxDecisions = 3 } = {}) {
    const qTokens = new Set(tokenize(query));
    const scoredMem = [];

    for (const m of this.memories.values()) {
      if (m.status !== "approved" || m.missingSource) continue;
      const mTokens = tokenize(`${m.summary} ${m.title} ${m.layer}`);
      let overlap = 0;
      for (const t of mTokens) {
        if (qTokens.has(t)) overlap++;
      }
      if (overlap === 0 && qTokens.size > 0) continue;
      scoredMem.push({ ...m, score: overlap + (m.confidence || 0.5) });
    }
    scoredMem.sort((a, b) => b.score - a.score);

    const scoredDec = [];
    for (const d of this.decisions.values()) {
      if (d.missingSource) continue;
      const dTokens = tokenize(`${d.choice} ${d.reason} ${d.project} ${d.alternatives.join(" ")}`);
      let overlap = 0;
      for (const t of dTokens) {
        if (qTokens.has(t)) overlap++;
      }
      if (overlap === 0 && qTokens.size > 0) continue;
      scoredDec.push({ ...d, score: overlap + (d.status === "confirmed" ? 1 : 0.4) });
    }
    scoredDec.sort((a, b) => b.score - a.score);

    return {
      memories: scoredMem.slice(0, maxMemories),
      decisions: scoredDec.slice(0, maxDecisions)
    };
  }

  /**
   * Returns deterministic continuity candidates (approaching deadlines or stale unfinished tasks).
   */
  getProactiveTasks({ nowMs = Date.now(), staleDays = 2, maxItems = 3 } = {}) {
    const todayStr = new Date(nowMs).toISOString().slice(0, 10);
    const items = [];

    for (const t of this.tasks.values()) {
      if (t.dismissed || t.missingSource) continue;
      if (t.status === "completed" || t.status === "abandoned") continue;
      if (t.snoozedUntil && t.snoozedUntil > nowMs) continue;

      const createdMs = Date.parse(t.lastMentionedDate || t.createdDate || todayStr) || nowMs;
      const ageDays = Math.floor((nowMs - createdMs) / 86400000);
      let urgency = 0;
      let reason = "";

      if (t.dueDate) {
        const daysToDue = Math.ceil((Date.parse(t.dueDate) - nowMs) / 86400000);
        if (daysToDue <= 0) {
          urgency = 100;
          reason = `Deadline ${t.dueDate} passed/today`;
        } else if (daysToDue <= 14) {
          urgency = 70 - daysToDue;
          reason = `Due ${t.dueDate} (${daysToDue}d left)`;
        }
      }
      if (!reason && ageDays >= staleDays) {
        urgency = 30 + Math.min(20, ageDays);
        reason = `Open for ${ageDays} day(s) in [[${t.project}]]`;
      }

      if (urgency > 0) {
        items.push({ ...t, urgency, reason });
      }
    }

    items.sort((a, b) => b.urgency - a.urgency);
    return items.slice(0, maxItems);
  }
}

module.exports = {
  PersonalIntelligenceEngine,
  analyzeNoteContent,
  extractDecisionsFromNote,
  extractTasksFromNote,
  parseExplicitDueDate
};
