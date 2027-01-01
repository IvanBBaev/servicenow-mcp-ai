import { promises as fs } from "node:fs";
import path from "node:path";
import { ServiceNowError } from "../core/errors.js";
import {
  getDocsDir,
  getDocsMaxFileBytes,
  getDocsSearchMax,
  getDocsStaleDays,
} from "../core/settings.js";
import {
  type DocFields,
  fieldsOf,
  FRONTMATTER_RE,
  isGenerated,
  parseFrontmatter,
  readHead,
} from "./docs-frontmatter.js";
import {
  resolveDocPath,
  resolveDocsProfile,
  scoped,
  walk,
} from "./docs-paths.js";

/**
 * Docs store reads: document inspection, list_docs, read_doc and search_docs.
 */

interface DocInfo {
  bytes: number;
  fields?: DocFields;
  title?: string;
  headings: string[];
}

const MAX_HEADINGS = 50;

export const LIST_HEAD_BYTES = 8192;

/** A closing fence must match the opener's character and be at least as long. */
function nextFence(line: string, open?: string): string | undefined {
  // Four spaces or a tab indicate indented code, not a fence delimiter.
  const token = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!token) return open;
  const marker = token[1]!;
  const rest = line.slice(token[0].length);
  if (open) return marker.startsWith(open) && !rest.trim() ? undefined : open;
  // A backtick fence cannot have a backtick in its info string.
  return marker[0] === "`" && rest.includes("`") ? undefined : marker;
}

/** In an ATX heading only a space or tab can separate closing hashes from the text. */
function atxHeading(line: string) {
  const marker = /^ {0,3}(#{1,6})(?=[ \t])/.exec(line);
  if (!marker) return undefined;
  const text = line
    .slice(marker[0].length)
    .trimEnd()
    .replace(/[ \t]#+$/, "")
    .trim();
  return text ? { level: marker[1]!.length, text } : undefined;
}

/** Headings (h1–h3) outside code fences; the first h1 is the title. */
function outline(body: string): { title?: string; headings: string[] } {
  let title: string | undefined;
  const headings: string[] = [];
  let fence: string | undefined;
  for (const line of body.split("\n")) {
    fence = nextFence(line, fence);
    if (fence) continue;
    const h = atxHeading(line);
    if (!h || h.level > 3) continue;
    if (h.level === 1 && title === undefined) title = h.text;
    if (headings.length < MAX_HEADINGS) headings.push(h.text);
  }
  return { title, headings };
}

/** Parsed documents, keyed by path and invalidated by size + mtime. */
const infoCache = new Map<string, { key: string; info: DocInfo }>();

export async function inspect(
  abs: string,
  headBytes: number,
): Promise<DocInfo | undefined> {
  const head = await readHead(abs, headBytes);
  if (!head) return undefined;
  const key = `${head.size}:${head.mtimeMs}:${headBytes}`;
  const hit = infoCache.get(abs);
  if (hit?.key === key) return hit.info;
  let info: DocInfo;
  if (path.extname(abs).toLowerCase() === ".json") {
    // Both the read limit and file size are bytes. A complete UTF-8 document
    // can contain fewer UTF-16 code units than bytes.
    const fields =
      head.size <= headBytes
        ? fieldsOf(head.text, ".json")
        : jsonHeadFields(head.text);
    info = { bytes: head.size, fields, headings: [] };
  } else {
    const { fields, body } = parseFrontmatter(head.text);
    info = { bytes: head.size, fields, ...outline(body) };
  }
  infoCache.set(abs, { key, info });
  return info;
}

/**
 * The leading top-level `sn_*` fields of a generated JSON document that is
 * too large to parse whole: withJsonFields writes them first, two-space
 * indented, so the head of the file is enough.
 */
function jsonHeadFields(head: string): DocFields | undefined {
  const fields: DocFields = {};
  for (const m of head.matchAll(
    /^ {2}"(sn_[A-Za-z0-9_]+)": ("(?:[^"\\]|\\.)*"|true|false|-?\d+(?:\.\d+)?)/gm,
  )) {
    let value = m[2]!;
    try {
      value = String(JSON.parse(value));
    } catch {
      // swallowed: not a JSON string; the raw text is kept
    }
    fields[m[1]!] = value;
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** One row of list_docs. */
export interface DocEntry {
  path: string;
  bytes: number;
  generated: boolean;
  generator?: string;
  generated_at?: string;
  profile?: string;
  kind?: string;
  /** Generated and older than SN_DOCS_STALE_DAYS. */
  stale?: boolean;
}

function toEntry(file: string, info: DocInfo, now: number): DocEntry {
  const f = info.fields;
  if (!isGenerated(f)) {
    return { path: file, bytes: info.bytes, generated: false };
  }
  const at = Date.parse(f.sn_generated_at ?? "");
  return {
    path: file,
    bytes: info.bytes,
    generated: true,
    generator: f.sn_generator,
    generated_at: f.sn_generated_at,
    profile: f.sn_profile,
    kind: f.sn_kind,
    stale: Number.isFinite(at)
      ? now - at > getDocsStaleDays() * 86_400_000
      : true,
  };
}

export interface DocsListOptions {
  /** `current`, a profile name, or omitted for the whole store. */
  profile?: string;
  /** Clock for `stale` (tests). */
  now?: Date;
}

/** List the Markdown documents under the docs directory, with their metadata. */
export async function docsList(opts: DocsListOptions = {}): Promise<{
  dir: string;
  count: number;
  files: string[];
  entries: DocEntry[];
}> {
  const root = getDocsDir();
  const all: string[] = [];
  await walk(root, root, all);
  const prefix =
    opts.profile === undefined ? "" : `${resolveDocsProfile(opts.profile)}/`;
  const files = all.filter((f) => f.startsWith(prefix)).sort();
  const now = (opts.now ?? new Date()).getTime();
  const entries: DocEntry[] = [];
  for (const file of files) {
    const info = await inspect(path.join(root, file), LIST_HEAD_BYTES);
    if (info) entries.push(toEntry(file, info, now));
  }
  return { dir: root, count: files.length, files, entries };
}

/**
 * N-65: the media types of the files a file delivery writes (S-11 exports
 * and diagrams), by extension — readable through the docs resource.
 */
export const DELIVERY_MIME = {
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".csv": "text/csv",
  ".mmd": "text/plain",
} as const;

/** The media type of a readable docs file (ID-21, N-65). */
export type DocMimeType =
  | "text/markdown"
  | (typeof DELIVERY_MIME)[keyof typeof DELIVERY_MIME];

/**
 * Read one Markdown document or JSON companion (ID-21). A file over
 * SN_DOCS_MAX_FILE_BYTES is returned truncated to that many bytes, flagged
 * `truncated: true` with its full size in `bytes`. With `profile`, the path
 * is relative to `<profile>/`. With `deliveries`, the files a file delivery
 * writes (`.jsonl`, `.csv`, `.mmd`) are readable too (N-65).
 */
export async function docsRead(
  relPath: string,
  opts: { profile?: string; deliveries?: boolean } = {},
): Promise<{
  path: string;
  content: string;
  mimeType: DocMimeType;
  truncated?: true;
  bytes?: number;
}> {
  const rel = scoped(relPath, opts.profile);
  const abs = resolveDocPath(
    rel,
    opts.deliveries ? [".md", ...Object.keys(DELIVERY_MIME)] : [".md", ".json"],
  );
  const ext = path.extname(abs).toLowerCase();
  const mimeType: DocMimeType =
    ext === ".md"
      ? "text/markdown"
      : DELIVERY_MIME[ext as keyof typeof DELIVERY_MIME];
  const max = getDocsMaxFileBytes();
  const head = await readHead(abs, max);
  if (!head) throw new ServiceNowError(`Document not found: ${rel}`, 404);
  return head.size <= max
    ? { path: rel, content: head.text, mimeType }
    : {
        path: rel,
        content: head.text,
        mimeType,
        truncated: true,
        bytes: head.size,
      };
}

export interface DocMatch {
  path: string;
  line: number;
  snippet: string;
  /** Nearest heading above the match. */
  heading?: string;
}

export interface DocsSearchOptions {
  profile?: string;
  /** Only generated documents of this kind. */
  kind?: string;
  /** Only generated (true) or hand-written (false) documents. */
  generated?: boolean;
}

/** Keep the first literal hit in view without splitting a UTF-16 pair. */
function searchSnippet(line: string, lower: string): string | undefined {
  const folded = line.toLowerCase();
  let hit = folded.indexOf(lower);
  if (hit < 0) return undefined;
  const limit = 200;
  if (line.length <= limit) return line;
  // Lowercasing can expand a character (e.g. İ). Translate the offset
  // back to the original line before selecting the surrounding text.
  let at = hit;
  if (line.length !== folded.length) {
    at = 0;
    for (const char of line) {
      hit -= char.toLowerCase().length;
      if (hit < 0) break;
      at += char.length;
    }
  }
  const before = Math.max(0, Math.floor((limit - lower.length) / 2));
  let start =
    at + lower.length <= limit ? 0 : Math.min(at - before, line.length - limit);
  const first = line.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  const last = line.charCodeAt(start + limit - 1);
  const split = last >= 0xd800 && last <= 0xdbff;
  return line.slice(start, start + limit - (split ? 1 : 0));
}

/**
 * Search the docs for a literal substring, returning a snippet (and the
 * nearest heading) per match. Frontmatter is not searched. Files over
 * SN_DOCS_MAX_FILE_BYTES are not read; they are listed in `skipped` so the
 * caller knows the search was partial. At most SN_DOCS_SEARCH_MAX matches
 * are returned (`truncated: true` past it).
 */
export async function docsSearch(
  text: string,
  opts: DocsSearchOptions = {},
): Promise<{
  count: number;
  matches: DocMatch[];
  skipped?: { path: string; bytes: number }[];
  truncated?: true;
}> {
  const needle = text?.trim();
  if (!needle) {
    throw new ServiceNowError("docsSearch requires a non-empty 'text'.", 400);
  }
  const lower = needle.toLowerCase();
  const { entries } = await docsList({ profile: opts.profile });
  const matches: DocMatch[] = [];
  const skipped: { path: string; bytes: number }[] = [];
  const max = getDocsMaxFileBytes();
  const cap = getDocsSearchMax();
  let truncated = false;
  for (const entry of entries) {
    if (truncated) break;
    if (opts.generated !== undefined && entry.generated !== opts.generated) {
      continue;
    }
    if (opts.kind !== undefined && entry.kind !== opts.kind) continue;
    const abs = resolveDocPath(entry.path);
    const { size } = await fs.stat(abs);
    if (size > max) {
      skipped.push({ path: entry.path, bytes: size });
      continue;
    }
    const content = await fs.readFile(abs, "utf8");
    const fm = FRONTMATTER_RE.exec(content);
    const lines = content.split("\n");
    const first = fm ? fm[0].split("\n").length - 1 : 0;
    let heading: string | undefined;
    let fence: string | undefined;
    for (let i = first; i < lines.length; i++) {
      const line = lines[i]!;
      fence = nextFence(line, fence);
      const h = fence ? undefined : atxHeading(line);
      if (h) heading = h.text;
      const snippet = searchSnippet(line.trim(), lower);
      if (snippet === undefined) continue;
      if (matches.length >= cap) {
        truncated = true;
        break;
      }
      const match: DocMatch = {
        path: entry.path,
        line: i + 1,
        snippet,
      };
      if (heading !== undefined) match.heading = heading;
      matches.push(match);
    }
  }
  return {
    count: matches.length,
    matches,
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(truncated ? { truncated: true as const } : {}),
  };
}
