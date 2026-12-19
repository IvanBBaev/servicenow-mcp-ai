import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ServiceNowError } from "../core/errors.js";
import { readString } from "../core/settings-manifest.js";
import { currentRuntime, defineRuntimePart } from "../core/runtime.js";
import { cspInvalid, isPlainObject, parseStrictJson } from "./csp-json.js";
import {
  CRAFT_FILE,
  CSP_SPEC,
  FILE_MAX_BYTES,
  MANIFEST_FILE,
  MANIFEST_MAX_BYTES,
  acceptIndex,
  formatCraftUri,
  isCraftId,
  isTombstone,
  isUserUri,
  parseCraftUri,
  parseManifest,
  validateIndex,
  verifyRevision,
  versionUnsupported,
  type CraftIndex,
  type CraftTombstone,
  type LifecycleState,
  type Publication,
  type RevisionFile,
  type VerifiedRevision,
} from "./csp-model.js";
import { acceptedEntry, auditVerdict, recordAccepted } from "./csp-state.js";

/**
 * N-165 — the read-only CSP client over stores in the standard file layout
 * (`<location>/.csp_store/`, spec §5.2). A store is configured by the user
 * in SN_CSP_STORES — that registration is the trust decision; nothing is
 * fetched from the network and no third-party backend is started. A Git
 * checkout of a GitHub store is read as a local mirror of its canonical
 * `csp+https://github.com/<owner>/<repo>` URI, so pins stay portable.
 *
 * Every revision is verified (csp-model.ts) before its metadata is shown;
 * every index entry is checked against the last accepted one (csp-state.ts).
 */

export const STORE_DIR = ".csp_store";
const NO_EXEC_BITS = process.platform === "win32";
const STORE_FILE = "csp_store.json";
const INDEX_FILE = "craft_index.json";
const STORE_MAX_BYTES = 1_048_576;
const INDEX_MAX_BYTES = 4_194_304;
/** Crafts read per store in one search; the rest are reported as skipped. */
export const MAX_CRAFTS_PER_STORE = 2000;

export interface StoreConfig {
  /** Canonical StoreUri. */
  uri: string;
  /** Directory holding `.csp_store/`. */
  location: string;
}

function configError(message: string): ServiceNowError {
  return new ServiceNowError(message, undefined, undefined, {
    code: "INVALID_INPUT",
    hint: "SN_CSP_STORES takes comma-separated absolute paths or csp+file:/// URIs, or <csp+https store URI>=<absolute path of its local checkout>.",
  });
}

const UNRESERVED = /[A-Za-z0-9\-._~]/;

function encodeSegment(segment: string): string {
  let out = "";
  for (const byte of Buffer.from(segment, "utf8")) {
    const c = String.fromCharCode(byte);
    out +=
      byte < 0x80 && UNRESERVED.test(c)
        ? c
        : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** The canonical `csp+file` StoreUri of an absolute directory. */
export function fileStoreUri(dir: string): string {
  // Windows accepts both separators; on POSIX a backslash is a name byte.
  const segments = dir
    .split(sep === "\\" ? /[\\/]/ : "/")
    .filter((s) => s !== "");
  return `csp+file:///${segments.map(encodeSegment).join("/")}`;
}

/** Normalize a `csp+https` StoreUri (spec §2.1 "StoreUri normalization"). */
export function httpsStoreUri(input: string): string {
  const m = /^csp\+https:\/\/([^/?#]+)(\/[^?#]*)$/i.exec(input);
  if (!m) throw configError(`Not a csp+https store URI: ${input}`);
  const authority = m[1] ?? "";
  const path = m[2] ?? "/";
  if (authority.includes("@"))
    throw configError(`A store URI has no userinfo: ${input}`);
  const hp = /^([A-Za-z0-9.-]+)(?::(\d+))?$/.exec(authority);
  const hostPart = hp?.[1];
  if (!hp || !hostPart || hostPart.endsWith("."))
    throw configError(`Unsupported store host: ${input}`);
  const port = hp[2];
  if (
    port !== undefined &&
    (!/^[1-9]\d*$/.test(port) || Number(port) > 65535)
  ) {
    throw configError(`Invalid store port: ${input}`);
  }
  if (path !== "/" && path.endsWith("/"))
    throw configError(`A store URI has no trailing slash: ${input}`);
  for (const segment of path.split("/").slice(1)) {
    if (path === "/") break;
    if (segment === "" || /^(?:\.|%2e){1,2}$/i.test(segment)) {
      throw configError(`Invalid store path segment in ${input}`);
    }
    if (/%(?:2f|5c|00)/i.test(segment))
      throw configError(`Invalid escape in ${input}`);
  }
  const host = hostPart.toLowerCase();
  const normPath = path.replace(/%[0-9a-f]{2}/gi, (e) => e.toUpperCase());
  return `csp+https://${host}${port && port !== "443" ? `:${port}` : ""}${normPath}`;
}

function realDir(path: string, entry: string): string {
  if (!isAbsolute(path))
    throw configError(`Store path must be absolute: ${entry}`);
  try {
    return realpathSync(path);
  } catch {
    throw configError(`Store directory not found: ${path}`);
  }
}

/** The stores SN_CSP_STORES registers. */
export function configuredStores(): StoreConfig[] {
  const raw = readString("SN_CSP_STORES") ?? "";
  const out: StoreConfig[] = [];
  for (const entry of raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    const eq = entry.indexOf("=");
    if (/^csp\+https:/i.test(entry)) {
      if (eq < 0) {
        throw configError(
          `${entry} needs =<absolute path of its local checkout>`,
        );
      }
      out.push({
        uri: httpsStoreUri(entry.slice(0, eq)),
        location: realDir(entry.slice(eq + 1), entry),
      });
      continue;
    }
    let path = entry;
    if (/^csp\+file:/i.test(entry)) {
      let url: URL;
      try {
        url = new URL(entry.slice(4));
      } catch {
        throw configError(`Invalid csp+file URI: ${entry}`);
      }
      if (url.host !== "" && url.host !== "localhost") {
        throw configError(`A csp+file store must be local: ${entry}`);
      }
      path = fileURLToPath(`file://${url.pathname}`);
    }
    const location = realDir(path, entry);
    out.push({ uri: fileStoreUri(location), location });
  }
  return out;
}

// --- safe file access (spec §7.1.1) ----------------------------------------------

function notFound(what: string): ServiceNowError {
  return cspInvalid(`${what} is missing.`);
}

/**
 * Read `segments` beneath `root` without following a symbolic link at any
 * level, verifying the opened file itself (fstat) and stopping at `max`
 * bytes. Node has no openat(2), so each directory is checked with lstat
 * first; the final component is opened with O_NOFOLLOW and must be the
 * regular file lstat saw.
 */
export function readBeneath(
  root: string,
  segments: string[],
  max: number,
): RevisionFile {
  const what = segments.join("/");
  let dir = root;
  for (const segment of segments.slice(0, -1)) {
    dir = join(dir, segment);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      throw notFound(what);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw cspInvalid(`${what}: a path component is a link or not a folder.`);
    }
  }
  const path = join(dir, segments[segments.length - 1] ?? "");
  let before;
  try {
    before = lstatSync(path);
  } catch {
    throw notFound(what);
  }
  if (!before.isFile()) throw cspInvalid(`${what} is not a regular file.`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw cspInvalid(`${what} cannot be opened safely.`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.ino !== before.ino || st.dev !== before.dev) {
      throw cspInvalid(`${what} changed while it was opened.`);
    }
    if (st.size > max) throw cspInvalid(`${what} exceeds ${max} bytes.`);
    const buf = Buffer.alloc(Math.min(st.size, max) + 1);
    let n = 0;
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > max) throw cspInvalid(`${what} exceeds ${max} bytes.`);
      if (n === buf.length) break;
    }
    return {
      bytes: buf.subarray(0, n),
      // Windows has no executable bits: the manifest value stands (spec §7.1).
      executable: NO_EXEC_BITS ? null : (st.mode & 0o111) !== 0,
    };
  } finally {
    closeSync(fd);
  }
}

// --- stores ----------------------------------------------------------------------

export interface OpenStore {
  uri: string;
  root: string;
  name: string;
  description: string;
  curator: string;
}

/** Read and validate a configured store's `csp_store.json`. */
export function openStore(config: StoreConfig): OpenStore {
  const root = join(config.location, STORE_DIR);
  let st;
  try {
    st = lstatSync(root);
  } catch {
    throw cspInvalid(`No ${STORE_DIR}/ folder in ${config.location}.`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw cspInvalid(
      `${STORE_DIR} in ${config.location} is a link or not a folder.`,
    );
  }
  const meta = parseStrictJson(
    readBeneath(root, [STORE_FILE], STORE_MAX_BYTES).bytes,
    STORE_MAX_BYTES,
    STORE_FILE,
  );
  for (const key of Object.keys(meta)) {
    if (
      ![
        "csp_spec",
        "uri",
        "name",
        "description",
        "guidelines",
        "tags",
        "curator",
      ].includes(key)
    ) {
      throw cspInvalid(`${STORE_FILE} has an unknown member "${key}".`);
    }
  }
  if (meta.csp_spec !== CSP_SPEC)
    throw versionUnsupported(`Store ${config.uri}`, meta.csp_spec);
  if (meta.uri !== config.uri) {
    throw cspInvalid(
      `${STORE_FILE} names ${String(meta.uri)}, not the configured ${config.uri}.`,
    );
  }
  const curator = meta.curator;
  if (
    typeof meta.name !== "string" ||
    typeof meta.description !== "string" ||
    typeof meta.guidelines !== "string" ||
    !Array.isArray(meta.tags) ||
    !isPlainObject(curator) ||
    !isUserUri(curator.uri)
  ) {
    throw cspInvalid(`${STORE_FILE} lacks a required field.`);
  }
  return {
    uri: config.uri,
    root,
    name: meta.name,
    description: meta.description,
    curator: curator.uri,
  };
}

/** The Craft IDs a store holds (folders under `crafts/`). */
export function listCraftIds(store: OpenStore): {
  ids: string[];
  truncated: boolean;
} {
  const dir = join(store.root, "crafts");
  let entries;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory())
      return { ids: [], truncated: false };
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // swallowed: a store with no crafts/ folder has no published Crafts (valid)
    return { ids: [], truncated: false };
  }
  const ids = entries
    .filter((e) => e.isDirectory() && isCraftId(e.name))
    .map((e) => e.name)
    .sort();
  return {
    ids: ids.slice(0, MAX_CRAFTS_PER_STORE),
    truncated: ids.length > MAX_CRAFTS_PER_STORE,
  };
}

/**
 * Read a Craft's index entry, validate it and accept it against the last
 * accepted entry (a rollback is a store fault, never silently used).
 */
export function currentIndex(
  store: OpenStore,
  id: string,
): CraftIndex | CraftTombstone {
  const bytes = readBeneath(
    store.root,
    ["crafts", id, INDEX_FILE],
    INDEX_MAX_BYTES,
  ).bytes;
  const entry = validateIndex(
    parseStrictJson(bytes, INDEX_MAX_BYTES, INDEX_FILE),
    id,
    store.uri,
  );
  const accepted = acceptIndex(acceptedEntry(store.uri, id), entry);
  recordAccepted(store.uri, id, accepted);
  return accepted.entry;
}

/** Verified revisions are immutable by digest, so one cache serves the process. */
const revisionCachePart = defineRuntimePart(
  "csp-revisions",
  () => new Map<string, VerifiedRevision>(),
  undefined,
  { scope: "process" },
);
const CACHE_MAX = 500;

/**
 * Read and verify one revision: its manifest and CRAFT.md (assets stay
 * unfetched — a partial retrieval). Verified revisions are immutable by
 * digest, so they are cached per process.
 */
export function readRevision(
  store: OpenStore,
  id: string,
  digest: string,
): VerifiedRevision {
  const revisionCache = currentRuntime().get(revisionCachePart);
  const key = formatCraftUri(store.uri, id, digest);
  const hit = revisionCache.get(key);
  if (hit) return hit;
  const base = ["crafts", id, "revisions", digest.slice("sha256:".length)];
  const manifest = readBeneath(
    store.root,
    [...base, MANIFEST_FILE],
    MANIFEST_MAX_BYTES,
  );
  const declared = parseManifest(manifest.bytes).craft_document.size;
  const doc = readBeneath(
    store.root,
    [...base, CRAFT_FILE],
    Math.min(declared, FILE_MAX_BYTES),
  );
  const revision = verifyRevision(
    new Map([
      [MANIFEST_FILE, manifest],
      [CRAFT_FILE, doc],
    ]),
    digest,
    false,
  );
  if (revision.metadata.id !== id) {
    throw cspInvalid(
      `CRAFT.md names Craft ${revision.metadata.id}, not ${id}.`,
    );
  }
  if (revisionCache.size >= CACHE_MAX) {
    revisionCache.delete(revisionCache.keys().next().value!);
  }
  revisionCache.set(key, revision);
  return revision;
}

// --- presentation ------------------------------------------------------------------

/** Discovery preview: no controls or invisible format characters, ≤ `max` code points. */
export function preview(text: string, max = 1024): string {
  const clean = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  const points = [...clean];
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : clean;
}

function lifecycleView(state: LifecycleState) {
  return {
    at: state.at,
    by: state.by,
    reason: preview(state.reason, 512),
    ...(state.replaced_by ? { replaced_by: state.replaced_by } : {}),
  };
}

// --- search ------------------------------------------------------------------------

export interface CraftHit {
  craft_uri: string;
  name: string;
  kinds: string[];
  description: string;
  applicability_contexts?: string[];
  tags?: string[];
  store: string;
  deprecated?: ReturnType<typeof lifecycleView>;
  audited: boolean;
}

export interface SearchResult {
  hits: CraftHit[];
  stores: { uri: string; name: string; crafts: number; truncated?: boolean }[];
  /** Stores or Crafts that failed verification — never shown as hits. */
  faults: { where: string; error: string; code: string }[];
}

function terms(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 1),
    ),
  ];
}

function score(rev: VerifiedRevision, words: string[]): number {
  const m = rev.metadata;
  const fields: [string, number][] = [
    [m.name.replace(/[-_]+/g, " "), 3],
    [m.description, 2],
    [(m.applicability_contexts ?? []).join(" "), 1],
    [(m.tags ?? []).join(" "), 1],
    [m.kinds.join(" "), 1],
  ];
  let total = 0;
  for (const word of words) {
    for (const [text, weight] of fields) {
      if (text.toLowerCase().includes(word)) total += weight;
    }
  }
  return total;
}

function faultOf(where: string, error: unknown) {
  return {
    where,
    error: error instanceof Error ? error.message : String(error),
    code:
      error instanceof ServiceNowError
        ? (error.code ?? "CRAFT_INVALID")
        : "CRAFT_INVALID",
  };
}

/**
 * Search the configured stores' default revisions. A revoked or deleted
 * default hides the Craft (client requirements, "Search and use"); a
 * deprecated Craft is labelled and ranked below the others. Scores reflect
 * relevance only.
 */
export function searchCrafts(opts: {
  query: string;
  store?: string;
  limit: number;
}): SearchResult {
  const words = terms(opts.query);
  const result: SearchResult = { hits: [], stores: [], faults: [] };
  const scored: { hit: CraftHit; score: number }[] = [];
  const configs = configuredStores().filter(
    (c) => !opts.store || c.uri === opts.store,
  );
  if (opts.store && configs.length === 0) {
    throw configError(
      `Store ${opts.store} is not configured in SN_CSP_STORES.`,
    );
  }
  for (const config of configs) {
    let store: OpenStore;
    try {
      store = openStore(config);
    } catch (error) {
      result.faults.push(faultOf(config.uri, error));
      continue;
    }
    const { ids, truncated } = listCraftIds(store);
    result.stores.push({
      uri: store.uri,
      name: store.name,
      crafts: ids.length,
      ...(truncated ? { truncated } : {}),
    });
    for (const id of ids) {
      const where = formatCraftUri(store.uri, id);
      try {
        const index = currentIndex(store, id);
        if (isTombstone(index)) continue;
        const digest = index.default_revision_digest;
        const pub = index.revisions[digest];
        if (!pub || pub.revoked || pub.deleted) continue;
        const rev = readRevision(store, id, digest);
        const s = score(rev, words);
        if (words.length > 0 && s === 0) continue;
        scored.push({ hit: hitOf(store, id, digest, rev, index), score: s });
      } catch (error) {
        result.faults.push(faultOf(where, error));
      }
    }
  }
  scored.sort(
    (a, b) =>
      Number(!!a.hit.deprecated) - Number(!!b.hit.deprecated) ||
      b.score - a.score ||
      a.hit.name.localeCompare(b.hit.name),
  );
  result.hits = scored.slice(0, opts.limit).map((s) => s.hit);
  return result;
}

function hitOf(
  store: OpenStore,
  id: string,
  digest: string,
  rev: VerifiedRevision,
  index: CraftIndex,
): CraftHit {
  const m = rev.metadata;
  return {
    craft_uri: formatCraftUri(store.uri, id, digest),
    name: m.name,
    kinds: m.kinds.map((k) => preview(k, 128)),
    description: preview(m.description),
    ...(m.applicability_contexts
      ? {
          applicability_contexts: m.applicability_contexts
            .slice(0, 5)
            .map((c) => preview(c, 512)),
        }
      : {}),
    ...(m.tags?.length
      ? { tags: m.tags.slice(0, 10).map((t) => preview(t, 64)) }
      : {}),
    store: store.uri,
    ...(index.deprecated
      ? { deprecated: lifecycleView(index.deprecated) }
      : {}),
    audited: auditVerdict(digest) !== undefined,
  };
}

// --- fetch -------------------------------------------------------------------------

export interface FetchedCraft {
  store: OpenStore;
  uri: string;
  id: string;
  digest: string;
  /** True when the URI named no digest and the store's default was used. */
  defaulted: boolean;
  revision: VerifiedRevision;
  publication: Publication;
  index: CraftIndex;
  deprecated?: ReturnType<typeof lifecycleView>;
}

function revoked(message: string, hint: string): ServiceNowError {
  return new ServiceNowError(message, undefined, undefined, {
    code: "CRAFT_REVOKED",
    hint,
  });
}

/**
 * Resolve a CraftUri against the configured stores, apply the lifecycle
 * rules (a revoked or deleted revision is refused, a deleted Craft too) and
 * return the verified revision.
 */
export function fetchCraft(craftUri: string): FetchedCraft {
  const parsed = parseCraftUri(craftUri);
  const config = configuredStores().find((c) => c.uri === parsed.store);
  if (!config) {
    throw configError(
      `Store ${parsed.store} is not configured in SN_CSP_STORES.`,
    );
  }
  const store = openStore(config);
  const index = currentIndex(store, parsed.id);
  if (isTombstone(index)) {
    throw revoked(
      `Craft ${parsed.id} was deleted from ${store.uri}.`,
      "A deleted Craft cannot be used; its ID stays reserved.",
    );
  }
  const digest = parsed.digest ?? index.default_revision_digest;
  const publication = index.revisions[digest];
  if (!publication) {
    throw new ServiceNowError(
      `Revision ${digest} is not published for ${parsed.id} in ${store.uri}.`,
      undefined,
      undefined,
      { code: "NOT_FOUND", hint: "Search again for the current revision." },
    );
  }
  if (publication.deleted) {
    throw revoked(
      `Revision ${digest} was deleted from ${store.uri}.`,
      "Use the Craft's current default revision.",
    );
  }
  if (publication.revoked) {
    const r = lifecycleView(publication.revoked);
    throw revoked(
      `Revision ${digest} is revoked: "${r.reason}"${r.replaced_by ? ` Replaced by: ${r.replaced_by.join(", ")}.` : ""}`,
      "A revoked revision must not be used or loaded into an agent's context.",
    );
  }
  const revision = readRevision(store, parsed.id, digest);
  return {
    store,
    uri: formatCraftUri(store.uri, parsed.id, digest),
    id: parsed.id,
    digest,
    defaulted: parsed.digest === undefined,
    revision,
    publication,
    index,
    ...(index.deprecated
      ? { deprecated: lifecycleView(index.deprecated) }
      : {}),
  };
}
