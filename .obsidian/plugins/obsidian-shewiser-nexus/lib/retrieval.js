"use strict";

/**
 * Local BM25 + graph-aware vault retrieval engine.
 * - Extracts title, aliases, tags, headings, wikilinks, backlinks, and paragraph chunks.
 * - Maintains an incremental, persistent index with controlled async batching & cancellation.
 * - Strictly vault-relative paths only (never exposes OS absolute filesystem paths).
 */

function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}_-]+/u)
    .filter((t) => t.length >= 2);
}

const GRAPHEME_SEGMENTER = typeof Intl !== "undefined" && Intl.Segmenter
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/**
 * Slices string at <= maxChars without splitting grapheme clusters,
 * UTF-16 surrogate pairs, or Unicode combining marks (\p{M}).
 */
function safeSliceUnicode(str, maxChars) {
  const s = String(str || "");
  if (s.length <= maxChars) return s;
  if (maxChars <= 0) return "";

  if (GRAPHEME_SEGMENTER) {
    let out = "";
    for (const seg of GRAPHEME_SEGMENTER.segment(s)) {
      if (out.length + seg.segment.length > maxChars) break;
      out += seg.segment;
    }
    return out;
  }

  let end = maxChars;
  const lastCode = s.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  while (end > 0 && end < s.length && /^\p{M}$/u.test(s[end])) {
    end -= 1;
  }
  return s.slice(0, Math.max(0, end));
}

function parseFrontmatterAndBody(raw) {
  const text = String(raw || "");
  const meta = { tags: [], aliases: [] };
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { meta, body: text };
  }
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta, body: text };

  const yaml = match[1];
  const body = text.slice(match[0].length);
  let activeKey = null;
  for (const line of yaml.split(/\r?\n/)) {
    const listMatch = line.match(/^\s*-\s+(.+)$/);
    if (listMatch && activeKey) {
      const val = listMatch[1].trim().replace(/^["']|["']$/g, "");
      if (val) meta[activeKey].push(val);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      const key = kv[1].toLowerCase();
      const rest = kv[2].trim();
      if (key === "tags" || key === "tag" || key === "aliases" || key === "alias") {
        const target = key.startsWith("tag") ? "tags" : "aliases";
        activeKey = target;
        if (rest.startsWith("[") && rest.endsWith("]")) {
          for (const item of rest.slice(1, -1).split(",")) {
            const clean = item.trim().replace(/^["']|["']$/g, "");
            if (clean) meta[target].push(clean);
          }
          activeKey = null;
        } else if (rest) {
          for (const item of rest.split(/[\s,]+/)) {
            const clean = item.trim().replace(/^["']|["']$/g, "");
            if (clean) meta[target].push(clean);
          }
          activeKey = null;
        }
      } else {
        activeKey = null;
      }
    }
  }
  return { meta, body };
}

function stripFrontmatter(content) {
  return parseFrontmatterAndBody(content).body.trimStart();
}

function extractInlineMetadata(body, cache) {
  const headings = [];
  const tags = new Set();
  const wikilinks = new Set();

  if (cache?.headings?.length) {
    for (const h of cache.headings) {
      if (h.heading) headings.push(h.heading);
    }
  } else {
    for (const line of body.split(/\r?\n/)) {
      const hm = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
      if (hm) headings.push(hm[1].trim());
    }
  }

  if (cache?.tags?.length) {
    for (const t of cache.tags) {
      if (t.tag) tags.add(t.tag.replace(/^#/, "").toLowerCase());
    }
  } else {
    for (const m of body.matchAll(/(?:^|\s)#([\p{L}\p{M}\p{N}_/-]+)/gu)) {
      tags.add(m[1].toLowerCase());
    }
  }

  if (cache?.links?.length) {
    for (const l of cache.links) {
      if (l.link) wikilinks.add(l.link.split("#")[0].trim());
    }
  } else {
    for (const m of body.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
      const target = m[1].trim();
      if (target) wikilinks.add(target);
    }
  }

  return {
    headings,
    tags: Array.from(tags),
    wikilinks: Array.from(wikilinks)
  };
}

/**
 * Splits body into heading-scoped paragraph chunks so retrieval returns
 * focused passages instead of whole notes.
 */
function buildChunks(body, maxChunkChars = 900) {
  const lines = body.split(/\r?\n/);
  const sections = [];
  let currentHeading = "";
  let currentLines = [];

  const flushSection = () => {
    const raw = currentLines.join("\n").trim();
    if (!raw) return;
    const paragraphs = raw.split(/\n{2,}/);
    let buffer = "";
    for (const para of paragraphs) {
      if (para.length > maxChunkChars) {
        if (buffer) {
          sections.push({ heading: currentHeading, text: buffer });
          buffer = "";
        }
        // Split very long single paragraphs safely on Unicode boundaries
        let offset = 0;
        while (offset < para.length) {
          const slice = safeSliceUnicode(para.slice(offset), maxChunkChars);
          if (!slice) break;
          sections.push({ heading: currentHeading, text: slice });
          offset += slice.length;
        }
      } else if (buffer && buffer.length + para.length + 2 > maxChunkChars) {
        sections.push({ heading: currentHeading, text: buffer });
        buffer = para;
      } else {
        buffer = buffer ? `${buffer}\n\n${para}` : para;
      }
    }
    if (buffer) {
      sections.push({ heading: currentHeading, text: buffer });
    }
  };

  for (const line of lines) {
    const hm = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (hm) {
      flushSection();
      currentHeading = hm[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  flushSection();

  if (sections.length === 0 && body.trim()) {
    sections.push({ heading: "", text: safeSliceUnicode(body.trim(), maxChunkChars) });
  }
  return sections;
}

function extractBestPassage(entry, queryTokens, maxChars = 1200) {
  const chunks = entry.chunks || [];
  if (!chunks.length) {
    return { heading: entry.headings?.[0] || "", excerpt: "" };
  }

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const textLow = `${c.heading} ${c.text}`.toLowerCase();
    let score = 0;
    for (const tok of queryTokens) {
      if (textLow.includes(tok)) score += 1;
      if (c.heading && c.heading.toLowerCase().includes(tok)) score += 0.6;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  const chosen = chunks[bestIdx];
  let excerpt = chosen.text;

  // Include immediate neighboring chunk if within budget for surrounding context
  if (bestIdx + 1 < chunks.length) {
    const nextText = chunks[bestIdx + 1].text;
    if (excerpt.length + nextText.length + 2 <= maxChars) {
      excerpt = `${excerpt}\n\n${nextText}`;
    }
  }

  if (excerpt.length > maxChars) {
    // Center around first matched token if long passage
    const low = excerpt.toLowerCase();
    let hitPos = -1;
    for (const tok of queryTokens) {
      const p = low.indexOf(tok);
      if (p !== -1 && (hitPos === -1 || p < hitPos)) hitPos = p;
    }
    if (hitPos > maxChars * 0.6) {
      let start = Math.max(0, hitPos - Math.floor(maxChars * 0.35));
      while (start < excerpt.length && (/^\p{M}$/u.test(excerpt[start]) || (excerpt.charCodeAt(start) >= 0xdc00 && excerpt.charCodeAt(start) <= 0xdfff))) {
        start++;
      }
      excerpt = "…" + safeSliceUnicode(excerpt.slice(start), maxChars - 2) + "…";
    } else {
      excerpt = safeSliceUnicode(excerpt, maxChars - 1) + "…";
    }
  }

  return { heading: chosen.heading || "", excerpt };
}

function buildEntryFromContent(path, basename, rawContent, stat = {}, cache = null) {
  const { meta, body } = parseFrontmatterAndBody(rawContent);
  const inline = extractInlineMetadata(body, cache);

  const tagSet = new Set([
    ...meta.tags.map((t) => t.replace(/^#/, "").toLowerCase()),
    ...inline.tags
  ]);
  const aliases = Array.from(new Set([
    ...meta.aliases,
    ...((Array.isArray(cache?.frontmatter?.aliases) ? cache.frontmatter.aliases : []))
  ].filter(Boolean)));

  const chunks = buildChunks(body);
  const allTokens = [
    ...tokenize(basename),
    ...tokenize(aliases.join(" ")),
    ...tokenize(inline.headings.join(" ")),
    ...tokenize(Array.from(tagSet).join(" ")),
    ...tokenize(body)
  ];

  const tokenFreqs = {};
  for (const t of allTokens) {
    tokenFreqs[t] = (tokenFreqs[t] || 0) + 1;
  }

  return {
    path,
    title: basename,
    mtime: stat.mtime || 0,
    size: stat.size ?? rawContent.length,
    headings: inline.headings,
    tags: Array.from(tagSet),
    aliases,
    wikilinks: inline.wikilinks,
    chunks,
    tokenFreqs,
    docLen: allTokens.length
  };
}

const { isProtectedPath, DEFAULT_LOCKED_FOLDERS } = require("./vault-lock");

class VaultIndex {
  constructor(app, getProtectedFolders = () => DEFAULT_LOCKED_FOLDERS) {
    this.app = app;
    this.getProtectedFolders = getProtectedFolders;
    this.entries = new Map(); // path -> entry
    this.df = new Map();      // token -> doc count
    this.avgDocLen = 1;
    this.backlinks = new Map(); // targetTitleOrPath -> Set<sourcePath>
    this.isIndexing = false;
    this._buildGeneration = 0;
    this._abortController = null;
  }

  _isProtected(filePath) {
    const folders = typeof this.getProtectedFolders === "function"
      ? this.getProtectedFolders()
      : DEFAULT_LOCKED_FOLDERS;
    return isProtectedPath(filePath, folders);
  }

  purgeProtectedPaths() {
    let removed = 0;
    for (const p of Array.from(this.entries.keys())) {
      if (this._isProtected(p)) {
        this.entries.delete(p);
        removed++;
      }
    }
    if (removed > 0) this._recomputeGlobalStats();
    return removed;
  }

  size() {
    return this.entries.size;
  }

  clear() {
    this.cancelBuild();
    this.entries.clear();
    this.df.clear();
    this.backlinks.clear();
    this.avgDocLen = 1;
  }

  cancelBuild() {
    this._buildGeneration++;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this.isIndexing = false;
  }

  _recomputeGlobalStats() {
    const df = new Map();
    const backlinks = new Map();
    let totalLen = 0;

    // Map basenames and paths so wikilinks resolve cleanly even without metadataCache
    const titleToPath = new Map();
    for (const [p, entry] of this.entries) {
      titleToPath.set(entry.title.toLowerCase(), p);
      titleToPath.set(p.toLowerCase(), p);
    }

    for (const [p, entry] of this.entries) {
      totalLen += entry.docLen || 0;
      for (const tok of Object.keys(entry.tokenFreqs || {})) {
        df.set(tok, (df.get(tok) || 0) + 1);
      }
      for (const link of entry.wikilinks || []) {
        const key = link.toLowerCase();
        const resolved = titleToPath.get(key) || titleToPath.get(`${key}.md`) || link;
        if (!backlinks.has(resolved)) backlinks.set(resolved, new Set());
        backlinks.get(resolved).add(p);
      }
    }

    this.df = df;
    this.backlinks = backlinks;
    this.avgDocLen = this.entries.size > 0 ? Math.max(1, totalLen / this.entries.size) : 1;
  }

  async indexFile(file, { force = false } = {}) {
    if (!file || (file.extension && file.extension !== "md")) return false;
    if (this._isProtected(file.path)) {
      this.removePath(file.path);
      return false;
    }
    const existing = this.entries.get(file.path);
    const mtime = file.stat?.mtime || 0;
    const fsize = file.stat?.size;
    if (!force && existing && existing.mtime === mtime && (fsize == null || existing.size === fsize)) {
      return false;
    }

    let raw = "";
    try {
      raw = await this.app.vault.cachedRead(file);
    } catch {
      return false; // graceful skip for unreadable file
    }

    const cache = this.app.metadataCache?.getFileCache?.(file) || null;
    const entry = buildEntryFromContent(file.path, file.basename, raw, file.stat || {}, cache);
    this.entries.set(file.path, entry);
    this._recomputeGlobalStats();
    return true;
  }

  removePath(path) {
    if (this.entries.delete(path)) {
      this._recomputeGlobalStats();
      return true;
    }
    return false;
  }

  async renameFile(file, oldPath) {
    this.entries.delete(oldPath);
    await this.indexFile(file, { force: true });
    this._recomputeGlobalStats();
  }

  /**
   * Builds/reconciles the index in non-blocking batches with cancellation support.
   */
  async buildAll({ batchSize = 15, yieldMs = 0, signal = null } = {}) {
    this.cancelBuild();
    const gen = this._buildGeneration;
    const controller = new AbortController();
    this._abortController = controller;
    this.isIndexing = true;

    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        this.isIndexing = false;
        return { indexed: 0, skipped: 0, errors: 0, cancelled: true };
      }
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let indexed = 0;
    let skipped = 0;
    let errors = 0;

    try {
      const files = this.app.vault.getMarkdownFiles().filter((f) => !this._isProtected(f.path));
      const livePaths = new Set(files.map((f) => f.path));
      for (const p of Array.from(this.entries.keys())) {
        if (!livePaths.has(p)) this.entries.delete(p);
      }

      for (let i = 0; i < files.length; i += batchSize) {
        if (controller.signal.aborted || gen !== this._buildGeneration) {
          return { indexed, skipped, errors, cancelled: true };
        }
        const batch = files.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (file) => {
            if (controller.signal.aborted || gen !== this._buildGeneration) return;
            const existing = this.entries.get(file.path);
            const mtime = file.stat?.mtime || 0;
            const fsize = file.stat?.size;
            if (existing && existing.mtime === mtime && (fsize == null || existing.size === fsize)) {
              skipped++;
              return;
            }
            try {
              const raw = await this.app.vault.cachedRead(file);
              const cache = this.app.metadataCache?.getFileCache?.(file) || null;
              const entry = buildEntryFromContent(file.path, file.basename, raw, file.stat || {}, cache);
              this.entries.set(file.path, entry);
              indexed++;
            } catch {
              errors++;
            }
          })
        );
        if (i + batchSize < files.length) {
          await new Promise((r) => setTimeout(r, yieldMs));
        }
      }

      this._recomputeGlobalStats();
      return { indexed, skipped, errors, cancelled: false };
    } finally {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (gen === this._buildGeneration) {
        this._abortController = null;
        this.isIndexing = false;
      }
    }
  }

  getBacklinksFor(file) {
    if (!file) return [];
    const set = new Set([
      ...(this.backlinks.get(file.path) || []),
      ...(this.backlinks.get(file.basename) || [])
    ]);
    set.delete(file.path);
    return Array.from(set);
  }

  getOutgoingLinksFor(file) {
    if (!file) return [];
    const resolved = Object.keys(this.app.metadataCache?.resolvedLinks?.[file.path] || {});
    if (resolved.length) return resolved;
    const entry = this.entries.get(file.path);
    if (!entry) return [];
    const out = [];
    for (const link of entry.wikilinks || []) {
      for (const [p, e] of this.entries) {
        if (p === link || `${e.title}.md` === link || e.title.toLowerCase() === link.toLowerCase()) {
          if (p !== file.path) out.push(p);
        }
      }
    }
    return Array.from(new Set(out));
  }

  search(query, { activeFile = null, maxNotes = 4, maxCharsPerNote = 1400, excludePaths = new Set() } = {}) {
    if (this.entries.size === 0) return [];
    const queryTokens = Array.from(new Set(tokenize(query)));
    const qLow = String(query || "").trim().toLowerCase();
    const N = this.entries.size;
    const k1 = 1.5;
    const b = 0.75;

    const outgoingSet = new Set(this.getOutgoingLinksFor(activeFile));
    const backlinkSet = new Set(this.getBacklinksFor(activeFile));
    const activeEntry = activeFile ? this.entries.get(activeFile.path) : null;
    const activeTags = new Set(activeEntry?.tags || []);

    const results = [];
    for (const [path, entry] of this.entries) {
      if (excludePaths.has(path)) continue;

      let bm25 = 0;
      const matchingTerms = [];
      const titleLow = entry.title.toLowerCase();
      const aliasText = (entry.aliases || []).join(" ").toLowerCase();
      const headText = (entry.headings || []).join(" ").toLowerCase();
      const tagText = (entry.tags || []).join(" ").toLowerCase();

      for (const tok of queryTokens) {
        const tf = entry.tokenFreqs?.[tok] || 0;
        const df = this.df.get(tok) || 0;
        let hit = false;
        if (tf > 0 && df > 0) {
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
          const norm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * ((entry.docLen || 1) / this.avgDocLen)));
          bm25 += idf * norm;
          hit = true;
        }
        if (titleLow.includes(tok)) {
          bm25 += 3.0;
          hit = true;
        }
        if (aliasText.includes(tok)) {
          bm25 += 2.2;
          hit = true;
        }
        if (headText.includes(tok)) {
          bm25 += 2.0;
          hit = true;
        }
        if (tagText.includes(tok)) {
          bm25 += 1.8;
          hit = true;
        }
        if (hit) matchingTerms.push(tok);
      }

      if (qLow && (titleLow === qLow || (entry.aliases || []).some((a) => a.toLowerCase() === qLow))) {
        bm25 += 8.0;
      }
      if (queryTokens.length > 0 && matchingTerms.length > 0) {
        bm25 += (matchingTerms.length / queryTokens.length) * 2.5;
      }

      const isOutgoing = outgoingSet.has(path);
      const isBacklink = backlinkSet.has(path);
      const sharedTags = (entry.tags || []).filter((t) => activeTags.has(t));
      if (isOutgoing) bm25 += 2.5;
      if (isBacklink) bm25 += 2.2;
      if (sharedTags.length > 0 && (matchingTerms.length > 0 || !queryTokens.length)) {
        bm25 += sharedTags.length * 0.8;
      }

      const hasRel = isOutgoing || isBacklink;
      if (matchingTerms.length === 0 && !( !queryTokens.length && hasRel )) {
        continue;
      }

      const { heading, excerpt } = extractBestPassage(entry, queryTokens, maxCharsPerNote);
      results.push({
        path,
        title: entry.title,
        score: Number(bm25.toFixed(3)),
        matchingTerms,
        heading,
        excerpt,
        relationships: {
          isOutgoing,
          isBacklink,
          sharedTags
        }
      });
    }

    results.sort((a, b) => b.score - a.score);

    // 1-Hop Graph-RAG Expansion: when slots remain and top hits link to connected notes
    // (or have strong backlinks) not yet in lexical results, pull focused companion passages.
    if (results.length > 0 && results.length < maxNotes) {
      const seenPaths = new Set(results.map((r) => r.path));
      const seeds = results.slice(0, 2);
      const graphCandidates = [];

      for (const seed of seeds) {
        const seedFileLike = { path: seed.path, basename: seed.title };
        const neighborPaths = [
          ...this.getOutgoingLinksFor(seedFileLike),
          ...this.getBacklinksFor(seedFileLike)
        ];
        for (const np of neighborPaths) {
          if (seenPaths.has(np) || excludePaths.has(np)) continue;
          const nEntry = this.entries.get(np);
          if (!nEntry) continue;
          seenPaths.add(np);
          const { heading, excerpt } = extractBestPassage(nEntry, queryTokens, Math.min(900, maxCharsPerNote));
          graphCandidates.push({
            path: np,
            title: nEntry.title,
            score: Number((seed.score * 0.45).toFixed(3)),
            matchingTerms: [],
            heading,
            excerpt,
            relationships: {
              isOutgoing: outgoingSet.has(np),
              isBacklink: backlinkSet.has(np),
              sharedTags: [],
              graphHopFrom: seed.title
            }
          });
        }
      }

      graphCandidates.sort((a, b) => b.score - a.score);
      for (const gc of graphCandidates) {
        if (results.length >= maxNotes) break;
        results.push(gc);
      }
    }

    return results.slice(0, maxNotes);
  }

  findRelatedNotes(file, maxResults = 5) {
    if (!file) return [];
    const entry = this.entries.get(file.path);
    const seedQuery = entry
      ? [entry.title, ...(entry.tags || []), ...(entry.headings || []).slice(0, 4)].join(" ")
      : file.basename;
    return this.search(seedQuery, {
      activeFile: file,
      maxNotes: maxResults,
      maxCharsPerNote: 900,
      excludePaths: new Set([file.path])
    });
  }

  findPotentialDuplicates(threshold = 0.65) {
    const candidates = Array.from(this.entries.values()).filter((e) => (e.docLen || 0) >= 8);
    const pairs = [];
    for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i];
      const setA = new Set(Object.keys(a.tokenFreqs || {}));
      if (setA.size < 5) continue;
      for (let j = i + 1; j < candidates.length; j++) {
        const b = candidates[j];
        const setB = new Set(Object.keys(b.tokenFreqs || {}));
        if (setB.size < 5) continue;
        let inter = 0;
        for (const t of setA) {
          if (setB.has(t)) inter++;
        }
        const union = setA.size + setB.size - inter;
        const jaccard = union > 0 ? inter / union : 0;
        if (jaccard >= threshold) {
          pairs.push({
            a: { path: a.path, title: a.title },
            b: { path: b.path, title: b.title },
            similarity: Number(jaccard.toFixed(3))
          });
        }
      }
    }
    pairs.sort((x, y) => y.similarity - x.similarity);
    return pairs.slice(0, 10);
  }

  serialize() {
    const items = [];
    for (const entry of this.entries.values()) {
      items.push(entry);
    }
    return { schemaVersion: 1, entries: items };
  }

  loadSerialized(raw) {
    this.entries.clear();
    if (!raw || typeof raw !== "object" || raw.schemaVersion !== 1 || !Array.isArray(raw.entries)) {
      this._recomputeGlobalStats();
      return false;
    }
    for (const item of raw.entries) {
      if (
        item &&
        typeof item.path === "string" &&
        typeof item.title === "string" &&
        item.tokenFreqs &&
        typeof item.tokenFreqs === "object" &&
        Array.isArray(item.chunks) &&
        !this._isProtected(item.path)
      ) {
        this.entries.set(item.path, item);
      }
    }
    this._recomputeGlobalStats();
    return true;
  }
}

class VaultRetriever {
  constructor(app, getProtectedFolders = () => DEFAULT_LOCKED_FOLDERS) {
    this.app = app;
    this.getProtectedFolders = getProtectedFolders;
    this.index = new VaultIndex(app, getProtectedFolders);
  }

  _isProtected(filePath) {
    const folders = typeof this.getProtectedFolders === "function"
      ? this.getProtectedFolders()
      : DEFAULT_LOCKED_FOLDERS;
    return isProtectedPath(filePath, folders);
  }

  getLinkedPaths(file) {
    return this.index.getOutgoingLinksFor(file);
  }

  getBacklinkPaths(file) {
    return this.index.getBacklinksFor(file);
  }

  async ensureIndexBuilt(options = {}) {
    if (this.index.size() === 0) {
      return await this.index.buildAll(options);
    }
    return { indexed: 0, skipped: this.index.size(), errors: 0, cancelled: false };
  }

  async retrieveRelevantNotes(query, { activeFile = null, maxNotes = 4, maxCharsPerNote = 1400, excludePaths = new Set() } = {}) {
    await this.ensureIndexBuilt();
    const hits = this.index.search(query, { activeFile, maxNotes, maxCharsPerNote, excludePaths });
    return hits.filter((h) => !this._isProtected(h.path));
  }

  async buildContextItemFromFile(file, kind = "note", maxChars = 4500) {
    if (!file || this._isProtected(file.path)) {
      return null;
    }
    const raw = await this.app.vault.cachedRead(file);
    const truncated = raw.length > maxChars;
    const content = truncated ? safeSliceUnicode(raw, maxChars) + "\n… [truncated]" : raw;
    return {
      id: `${kind}:${file.path}`,
      kind,
      path: file.path,
      title: file.basename,
      chars: content.length,
      truncated,
      content,
      sourceType: kind
    };
  }
}

function formatContextPayload(contextItems = [], maxTotalChars = 12000) {
  if (!contextItems.length) return { text: "", included: [], omitted: [] };
  let total = 0;
  const blocks = [];
  const included = [];
  const omitted = [];

  for (const item of contextItems) {
    const safeContent = String(item.content || "")
      .replace(/\[\/?(?:VAULT CONTEXT|VAULT SELECTION|ACTIVE SKILL)[^\]]*\]/gi, "[ESCAPED-MARKER]")
      .replace(/<\/?(?:vault_data|memory_context|web_data|edited_note)\b[^>]*>/gi, "[escaped-tag]")
      .replace(/<\|im_(?:start|end)\|>/g, "");

    const header =
      item.kind === "selection"
        ? `[VAULT SELECTION — ${item.path || "Current Editor"}]`
        : `[VAULT CONTEXT (${item.kind}) — ${item.path}${item.heading ? ` § ${item.heading}` : ""}]`;
    const block = `${header}\n${safeContent}\n[/VAULT CONTEXT]`;

    if (total + block.length > maxTotalChars && blocks.length > 0) {
      omitted.push(item);
      continue;
    }
    const finalBlock =
      block.length > maxTotalChars
        ? `${header}\n${safeSliceUnicode(safeContent, Math.max(200, maxTotalChars - header.length - 40))}\n… [budget limit]\n[/VAULT CONTEXT]`
        : block;
    blocks.push(finalBlock);
    total += finalBlock.length;
    included.push(item);
  }

  return {
    text: blocks.join("\n\n"),
    included,
    omitted
  };
}

module.exports = {
  VaultIndex,
  VaultRetriever,
  tokenize,
  safeSliceUnicode,
  parseFrontmatterAndBody,
  stripFrontmatter,
  buildChunks,
  extractBestPassage,
  buildEntryFromContent,
  formatContextPayload
};
