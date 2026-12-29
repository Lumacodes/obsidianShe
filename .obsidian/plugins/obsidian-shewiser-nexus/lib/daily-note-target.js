"use strict";

const { parseFrontmatterAndBody } = require("./retrieval");

/**
 * Deterministic Daily Note Targeting & Section Insertion Planner.
 * - Detects natural requests targeting today's Daily Note / journal.
 * - Resolves active note vs configured Daily Notes path without silent file creation.
 * - Inspects existing Markdown headings (`## Tasks`, `## Focus`, `## To-do`, `## Notes`, etc.)
 *   and computes exact safe insertion offsets.
 */

function formatTodayYMD(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getDailyNotesConfig(app) {
  const pluginOpts = app?.internalPlugins?.getPluginById?.("daily-notes")?.instance?.options;
  return {
    folder: (pluginOpts?.folder || "04 - Daily").replace(/^\/+|\/+$/g, ""),
    format: pluginOpts?.format || "YYYY-MM-DD",
    template: (pluginOpts?.template || "99 - Templates/Daily Note").replace(/\.md$/i, "")
  };
}

function buildDailyNotePath(cfg, now = new Date()) {
  const ymd = formatTodayYMD(now);
  const name = (cfg?.format || "YYYY-MM-DD")
    .replace("YYYY", ymd.slice(0, 4))
    .replace("MM", ymd.slice(5, 7))
    .replace("DD", ymd.slice(8, 10));
  const folder = cfg?.folder ? `${cfg.folder}/` : "";
  return `${folder}${name}.md`;
}

/**
 * Recognizes natural user requests intended for today's Daily Note / Journal.
 */
function detectDailyNoteIntent(userText) {
  const text = String(userText || "").trim();
  if (!text) return { isDailyIntent: false, isWriteIntent: false, sectionHint: null };
  const low = text.toLowerCase();

  const dailyRef =
    /\b(?:today'?s?\s+(?:daily\s*note|daily|journal|diary|note)|my\s+(?:daily\s*note|daily|journal)|daily\s*note)\b/i.test(low);
  const writeVerb =
    /\b(?:add|put|insert|append|write|save|log|record|create|generate|draft)\b/i.test(low);

  let sectionHint = null;
  if (/\b(?:task|tasks|to-do|todo|todos|checklist|action items?)\b/i.test(low)) {
    sectionHint = "tasks";
  } else if (/\b(?:focus|goals?|priorit(?:y|ies))\b/i.test(low)) {
    sectionHint = "focus";
  } else if (/\b(?:log|diary|journal|reflection)\b/i.test(low)) {
    sectionHint = "log";
  } else if (/\b(?:notes?)\b/i.test(low)) {
    sectionHint = "notes";
  }

  return {
    isDailyIntent: dailyRef,
    isWriteIntent: dailyRef && writeVerb,
    sectionHint
  };
}

function isFileTodayDailyNote(file, expectedPath, todayYMD, cache = null) {
  if (!file) return false;
  if (file.path === expectedPath) return true;
  if (file.basename === todayYMD) return true;
  const fm = cache?.frontmatter;
  if (fm && String(fm.date || "").slice(0, 10) === todayYMD && String(fm.type || "").toLowerCase() === "daily") {
    return true;
  }
  return false;
}

/**
 * Resolves destination note for Daily Note operations.
 * Returns:
 * - { status: "resolved", file, isActive, reason }
 * - { status: "ambiguous", candidates, expectedPath }
 * - { status: "missing", expectedPath, templatePath }
 */
function resolveDailyNoteTarget(app, now = new Date()) {
  const cfg = getDailyNotesConfig(app);
  const todayYMD = formatTodayYMD(now);
  const expectedPath = buildDailyNotePath(cfg, now);
  const activeFile = app.workspace?.getActiveFile?.() || null;

  if (activeFile) {
    const activeCache = app.metadataCache?.getFileCache?.(activeFile) || null;
    if (isFileTodayDailyNote(activeFile, expectedPath, todayYMD, activeCache)) {
      return {
        status: "resolved",
        file: activeFile,
        isActive: true,
        expectedPath,
        reason: "Active file is today's Daily Note"
      };
    }
  }

  const allMd = app.vault?.getMarkdownFiles?.() || [];
  const exact = allMd.find((f) => f.path === expectedPath);
  const matches = allMd.filter((f) => {
    const c = app.metadataCache?.getFileCache?.(f) || null;
    return isFileTodayDailyNote(f, expectedPath, todayYMD, c);
  });

  if (matches.length > 1 && !exact) {
    return {
      status: "ambiguous",
      candidates: matches,
      expectedPath
    };
  }

  if (exact) {
    return {
      status: "resolved",
      file: exact,
      isActive: activeFile?.path === exact.path,
      expectedPath,
      reason: "Matched configured Daily Note path"
    };
  }

  if (matches.length === 1) {
    return {
      status: "resolved",
      file: matches[0],
      isActive: activeFile?.path === matches[0].path,
      expectedPath,
      reason: "Matched today's Daily Note metadata"
    };
  }

  return {
    status: "missing",
    expectedPath,
    templatePath: cfg.template ? `${cfg.template}.md` : null
  };
}

/**
 * Parses Markdown headings and computes exact insertion line/offset inside the best matching section.
 */
function listMarkdownSections(content) {
  const text = String(content || "");
  const lines = text.split(/\r?\n/);
  const { body } = parseFrontmatterAndBody(text);
  const fmLines = text.length > body.length ? text.slice(0, text.length - body.length).split(/\r?\n/).length - 1 : 0;

  const sections = [];
  for (let i = Math.max(0, fmLines); i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (m) {
      sections.push({
        level: m[1].length,
        heading: m[2].trim(),
        headingLine: i,
        endLine: lines.length - 1
      });
    }
  }

  for (let i = 0; i < sections.length - 1; i++) {
    sections[i].endLine = sections[i + 1].headingLine - 1;
  }

  return { lines, sections };
}

const SECTION_SYNONYMS = {
  tasks: ["tasks", "task", "to-do", "todo", "todos", "action items", "focus"],
  focus: ["focus", "tasks", "to-do", "todo", "priorities", "goals"],
  notes: ["notes", "note", "thoughts", "capture"],
  log: ["log", "journal", "diary", "events"]
};

function findBestMatchingSection(sections, sectionHint = "tasks") {
  if (!sections.length) return null;
  const candidates = SECTION_SYNONYMS[sectionHint] || [sectionHint || "tasks", "tasks", "to-do", "focus", "notes"];

  // Pass 1: exact heading match (case-insensitive)
  for (const cand of candidates) {
    const exact = sections.find((s) => s.heading.toLowerCase() === cand);
    if (exact) return exact;
  }
  // Pass 2: substring heading match (e.g. "Python Tasks", "Today's Focus")
  for (const cand of candidates) {
    const sub = sections.find((s) => s.heading.toLowerCase().includes(cand));
    if (sub) return sub;
  }
  return null;
}

/**
 * Computes exact character offset and updated content for inserting into a chosen heading
 * (or appending a new heading cleanly if none exists).
 */
function planSectionInsertion(originalContent, insertPayload, { sectionHint = "tasks", explicitHeading = null, fallbackNewHeading = "## Tasks" } = {}) {
  const cleanPayload = String(insertPayload || "").trim();
  const content = String(originalContent || "");
  const { lines, sections } = listMarkdownSections(content);

  let targetSection = null;
  if (explicitHeading === "__END__") {
    targetSection = null;
  } else if (explicitHeading) {
    targetSection = sections.find((s) => s.heading === explicitHeading) || null;
  } else {
    targetSection = findBestMatchingSection(sections, sectionHint);
  }

  if (targetSection) {
    // Find last non-empty line inside this section so we append right below existing items
    let insertAfterLine = targetSection.headingLine;
    for (let i = targetSection.endLine; i > targetSection.headingLine; i--) {
      if (lines[i].trim() !== "") {
        insertAfterLine = i;
        break;
      }
    }

    // Calculate character offset right after `insertAfterLine`
    let offset = 0;
    for (let i = 0; i <= insertAfterLine; i++) {
      offset += lines[i].length + (i < lines.length - 1 ? 1 : 0);
    }

    // If inserting directly after heading line and next line is blank, keep clean spacing
    const needsLeadingBlank = insertAfterLine === targetSection.headingLine && lines[insertAfterLine + 1]?.trim() !== "";
    const textToInsert = (insertAfterLine < lines.length - 1 ? "" : "\n") + (needsLeadingBlank ? "\n" : "") + cleanPayload + (insertAfterLine < lines.length - 1 ? "\n" : "");
    const nextContent = content.slice(0, offset) + textToInsert + content.slice(offset);

    return {
      targetHeading: targetSection.heading,
      createdHeading: false,
      insertOffset: offset,
      insertedText: textToInsert,
      insertLine: insertAfterLine + 1,
      nextContent
    };
  }

  // No matching section exists: append clean new heading section at end of document
  const sep = content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : content.length > 0 ? "\n\n" : "";
  const block = `${sep}${fallbackNewHeading}\n\n${cleanPayload}\n`;
  return {
    targetHeading: fallbackNewHeading.replace(/^#+\s*/, ""),
    createdHeading: true,
    insertOffset: content.length,
    insertedText: block,
    insertLine: lines.length,
    nextContent: content + block
  };
}

module.exports = {
  formatTodayYMD,
  getDailyNotesConfig,
  buildDailyNotePath,
  detectDailyNoteIntent,
  resolveDailyNoteTarget,
  listMarkdownSections,
  findBestMatchingSection,
  planSectionInsertion
};
