import { ServiceNowError } from "../core/errors.js";
import {
  canonicalDigest,
  cspInvalid,
  isPlainObject,
  parseStrictJson,
  sha256Hex,
  wellFormed,
} from "./csp-json.js";
import { cspUnsupported, parseCraftDocument } from "./csp-yaml.js";

/**
 * N-165 — the CSP 0.19.0 data model as a consumer reads it: identifiers,
 * Craft metadata, integrity manifests, revision verification in the order
 * of spec §7.2, Craft index entries and their accepted history. Pure
 * functions over bytes and parsed objects; the file store (csp-store.ts)
 * feeds them.
 */

/** The one specification revision this client implements (pre-1.0: exact). */
export const CSP_SPEC = "0.19.0";

export const MANIFEST_FILE = "craft_manifest.json";
export const CRAFT_FILE = "CRAFT.md";
export const MANIFEST_MAX_BYTES = 65_536;
export const FILE_MAX_BYTES = 16_777_216;
export const REVISION_MAX_BYTES = 33_554_432;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CRAFT_NAME =
  /^[a-z][a-z0-9]*(-[a-z0-9]+)*(__[a-z][a-z0-9]*(-[a-z0-9]+)*)?$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):([0-5]\d)\.\d{3}Z$/;
const USER_URI =
  // eslint-disable-next-line no-control-regex
  /^[^/\x00-\x20\x7f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+\/[^/\x00-\x20\x7f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/;
const PREFERENCE_KEY = /^[a-z][a-z0-9_]*$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EXT_NAME = /^[A-Za-z0-9](?:[-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
// eslint-disable-next-line no-control-regex
const DESCRIPTION_BREAK = /[\n\u000b\u000c\r\u001c-\u001e\u0085\u2028\u2029]/;
const MEDIA_TYPE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const KINDS = new Set(["insight", "failure", "procedure", "intention", "note"]);
const TYPEID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** A refusal because the store speaks another CSP revision. */
export function versionUnsupported(
  what: string,
  version: unknown,
): ServiceNowError {
  return cspUnsupported(
    `${what} uses CSP ${typeof version === "string" ? version : "(no version)"}; this client implements exactly CSP ${CSP_SPEC} (pre-1.0 minors are incompatible).`,
  );
}

// --- identifiers ---------------------------------------------------------------

/** True for a TypeID `craft_…` whose suffix decodes to a UUIDv4. */
export function isCraftId(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("craft_")) return false;
  const suffix = value.slice(6);
  if (suffix.length !== 26 || !/^[0-7]/.test(suffix)) return false;
  let bits = 0n;
  for (const c of suffix) {
    const v = TYPEID_ALPHABET.indexOf(c);
    if (v < 0) return false;
    bits = (bits << 5n) | BigInt(v);
  }
  const version = (bits >> 76n) & 0xfn;
  const variant = (bits >> 62n) & 0x3n;
  return version === 4n && variant === 2n;
}

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

/** A real RFC 3339 instant in the spec's millisecond UTC form. */
export function isDateTime(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DATETIME.exec(value);
  if (!m) return false;
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0] = m.slice(1, 6).map(Number);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || d < 1) return false;
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d <= days;
}

export function isUserUri(value: unknown): value is string {
  return typeof value === "string" && USER_URI.test(value);
}

export function isExtensionKey(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const slash = value.indexOf("/");
  if (slash <= 0) return false;
  const host = value.slice(0, slash);
  const name = value.slice(slash + 1);
  return (
    host.length <= 253 &&
    host.split(".").every((l) => DNS_LABEL.test(l)) &&
    name.length <= 63 &&
    EXT_NAME.test(name)
  );
}

export interface CraftUri {
  store: string;
  id: string;
  digest?: string;
}

/**
 * Parse a CraftUri (`<store_uri>#<craft_id>[@sha256:<hex>]`). The store part
 * is returned as written; callers compare it with a configured canonical
 * StoreUri byte for byte.
 */
export function parseCraftUri(value: string): CraftUri {
  const hash = value.lastIndexOf("#");
  if (!/^csp\+[a-z][a-z0-9+.-]*:/i.test(value) || hash < 0) {
    throw new ServiceNowError(
      `Not a CraftUri: ${value.slice(0, 200)}`,
      undefined,
      undefined,
      {
        code: "INVALID_INPUT",
        hint: "Pass the craft_uri a search hit returned (csp+<scheme>://<store>#craft_<id>[@sha256:<hex>]).",
      },
    );
  }
  const store = value.slice(0, hash);
  const [id, digest, extra] = value.slice(hash + 1).split("@");
  if (
    !isCraftId(id) ||
    extra !== undefined ||
    (digest !== undefined && !isDigest(digest))
  ) {
    throw new ServiceNowError(
      `Invalid Craft ID or digest in ${value.slice(0, 200)}`,
      undefined,
      undefined,
      {
        code: "INVALID_INPUT",
        hint: "A Craft ID is craft_ + 26 base32 characters (a UUIDv4); a digest is sha256: + 64 lowercase hex.",
      },
    );
  }
  return { store, id, ...(digest ? { digest } : {}) };
}

export function formatCraftUri(
  store: string,
  id: string,
  digest?: string,
): string {
  return `${store}#${id}${digest ? `@${digest}` : ""}`;
}

// --- paths --------------------------------------------------------------------

const RESERVED_DEVICE =
  /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;
const FORBIDDEN_PATH_CHAR =
  // eslint-disable-next-line no-control-regex
  /[\\<>:"|?*\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/;

/** The shared path rules of spec §7.1 for one manifest path. */
export function checkFilePath(path: string): void {
  const bad = (why: string) =>
    cspInvalid(`Manifest path "${path.slice(0, 200)}" ${why}.`);
  if (path.length === 0) throw bad("is empty");
  if (!wellFormed(path) || path.normalize("NFC") !== path)
    throw bad("is not NFC");
  if (Buffer.byteLength(path, "utf8") > 1024) throw bad("exceeds 1024 bytes");
  for (const segment of path.split("/")) {
    if (segment === "") throw bad("has an empty segment");
    if (Buffer.byteLength(segment, "utf8") > 255)
      throw bad("has a segment over 255 bytes");
    if (segment.startsWith(".")) throw bad("has a dot-prefixed segment");
    if (/[. ]$/.test(segment))
      throw bad("has a segment ending in a dot or space");
    if (RESERVED_DEVICE.test(segment)) throw bad("uses a reserved device name");
    if (FORBIDDEN_PATH_CHAR.test(segment))
      throw bad("has a forbidden character");
  }
}

// --- manifest -----------------------------------------------------------------

export interface FileRecord {
  sha256: string;
  size: number;
  media_type: string;
  executable: boolean;
}

export interface CraftManifest {
  csp_spec: string;
  craft_document: { sha256: string; size: number };
  assets: Map<string, FileRecord>;
}

function onlyMembers(
  obj: Record<string, unknown>,
  allowed: string[],
  what: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key))
      throw cspInvalid(`${what} has an unknown member "${key}".`);
  }
}

function sizeOf(value: unknown, what: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > FILE_MAX_BYTES
  ) {
    throw cspInvalid(`${what} has an invalid size.`);
  }
  return value;
}

function hashOf(value: unknown, what: string): string {
  if (typeof value !== "string" || !HEX64.test(value)) {
    throw cspInvalid(`${what} has an invalid sha256.`);
  }
  return value;
}

/** Parse and validate a Craft manifest (shape, paths, profile, total size). */
export function parseManifest(bytes: Uint8Array): CraftManifest {
  const obj = parseStrictJson(bytes, MANIFEST_MAX_BYTES, MANIFEST_FILE);
  onlyMembers(obj, ["csp_spec", "craft_document", "assets"], "The manifest");
  if (obj.csp_spec !== CSP_SPEC)
    throw versionUnsupported("The manifest", obj.csp_spec);
  const doc = obj.craft_document;
  if (!isPlainObject(doc))
    throw cspInvalid("The manifest has no craft_document record.");
  onlyMembers(doc, ["sha256", "size"], "craft_document");
  const craft = {
    sha256: hashOf(doc.sha256, "craft_document"),
    size: sizeOf(doc.size, "craft_document"),
  };
  const assets = new Map<string, FileRecord>();
  if (obj.assets !== undefined) {
    if (!isPlainObject(obj.assets) || Object.keys(obj.assets).length === 0) {
      throw cspInvalid("The manifest's assets must be a non-empty map.");
    }
    for (const [path, entry] of Object.entries(obj.assets)) {
      checkFilePath(path);
      if (!path.includes("/")) {
        throw cspInvalid(`Asset "${path}" must be inside a folder.`);
      }
      if (!isPlainObject(entry))
        throw cspInvalid(`Asset "${path}" is not an object.`);
      onlyMembers(
        entry,
        ["sha256", "size", "media_type", "executable"],
        `Asset "${path}"`,
      );
      if (
        typeof entry.media_type !== "string" ||
        !MEDIA_TYPE.test(entry.media_type)
      ) {
        throw cspInvalid(`Asset "${path}" has an invalid media_type.`);
      }
      if (typeof entry.executable !== "boolean") {
        throw cspInvalid(`Asset "${path}" has no executable flag.`);
      }
      assets.set(path, {
        sha256: hashOf(entry.sha256, `Asset "${path}"`),
        size: sizeOf(entry.size, `Asset "${path}"`),
        media_type: entry.media_type,
        executable: entry.executable,
      });
    }
  }
  let total = craft.size;
  for (const a of assets.values()) total += a.size;
  if (total > REVISION_MAX_BYTES) {
    throw cspInvalid(
      `The listed files exceed ${REVISION_MAX_BYTES} bytes together.`,
    );
  }
  // Case-fold uniqueness (manifest and entrypoint included) and no file/dir clash.
  const folded = new Map<string, string>();
  for (const path of [MANIFEST_FILE, CRAFT_FILE, ...assets.keys()]) {
    const key = path.normalize("NFC").toLowerCase().toUpperCase().toLowerCase();
    if (folded.has(key)) {
      throw cspInvalid(
        `Paths "${folded.get(key)}" and "${path}" collide under case folding.`,
      );
    }
    folded.set(key, path);
  }
  for (const key of folded.keys()) {
    const parts = key.split("/");
    for (let n = 1; n < parts.length; n++) {
      const ancestor = parts.slice(0, n).join("/");
      if (folded.has(ancestor)) {
        throw cspInvalid(
          `Path "${folded.get(ancestor)}" is both a file and a folder.`,
        );
      }
    }
  }
  return { csp_spec: obj.csp_spec, craft_document: craft, assets };
}

// --- Craft metadata -------------------------------------------------------------

function stringList(
  value: unknown,
  what: string,
  opts: { min: number; max: number; itemMax: number },
): string[] {
  if (!Array.isArray(value)) throw cspInvalid(`${what} must be a list.`);
  if (value.length < opts.min || value.length > opts.max) {
    throw cspInvalid(`${what} must hold ${opts.min}–${opts.max} entries.`);
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.length === 0 ||
      [...item].length > opts.itemMax
    ) {
      throw cspInvalid(`${what} holds an invalid entry.`);
    }
    if (seen.has(item))
      throw cspInvalid(`${what} repeats "${item.slice(0, 80)}".`);
    seen.add(item);
  }
  return value as string[];
}

const OPTIONAL_FIELDS = [
  "applicability_contexts",
  "exclusion_contexts",
  "tags",
  "preferences",
  "effort",
  "evidence",
  "funding",
  "related_crafts",
  "extensions",
];

export interface CraftMetadata extends Record<string, unknown> {
  csp_spec: string;
  id: string;
  name: string;
  description: string;
  kinds: string[];
  applicability_contexts?: string[];
  exclusion_contexts?: string[];
  tags?: string[];
}

/**
 * Validate parsed frontmatter as Craft metadata: the required fields, the
 * fields this client reads, and the semantic rules the conformance suite
 * checks (kinds, timestamps, provenance order, effort windows, explicit
 * nulls). Unknown fields are accepted, as the spec requires.
 */
export function validateMetadata(meta: Record<string, unknown>): CraftMetadata {
  if (meta.csp_spec !== CSP_SPEC)
    throw versionUnsupported("The Craft", meta.csp_spec);
  if (!isCraftId(meta.id))
    throw cspInvalid("The Craft id is not a TypeID with a UUIDv4.");
  if (typeof meta.name !== "string" || !CRAFT_NAME.test(meta.name)) {
    throw cspInvalid("The Craft name breaks the portable name grammar.");
  }
  const d = meta.description;
  if (
    typeof d !== "string" ||
    d.length === 0 ||
    [...d].length > 1024 ||
    DESCRIPTION_BREAK.test(d)
  ) {
    throw cspInvalid(
      "The Craft description must be one line of 1–1024 characters.",
    );
  }
  if (!Array.isArray(meta.kinds) || meta.kinds.length === 0) {
    throw cspInvalid("The Craft needs at least one kind.");
  }
  const kinds = new Set<string>();
  for (const kind of meta.kinds) {
    if (
      typeof kind !== "string" ||
      (!KINDS.has(kind) && !isExtensionKey(kind))
    ) {
      throw cspInvalid(`Unknown Craft kind ${JSON.stringify(kind)}.`);
    }
    if (kinds.has(kind)) throw cspInvalid(`Craft kind "${kind}" repeats.`);
    kinds.add(kind);
  }
  if (kinds.has("intention") && kinds.size > 1) {
    throw cspInvalid("An intention Craft has no other kind.");
  }
  for (const field of OPTIONAL_FIELDS) {
    if (field in meta && meta[field] === null) {
      throw cspInvalid(`Optional field "${field}" cannot be null.`);
    }
  }
  if (meta.applicability_contexts !== undefined) {
    stringList(meta.applicability_contexts, "applicability_contexts", {
      min: 1,
      max: 32,
      itemMax: 512,
    });
  }
  if (meta.exclusion_contexts !== undefined) {
    stringList(meta.exclusion_contexts, "exclusion_contexts", {
      min: 0,
      max: 32,
      itemMax: 512,
    });
  }
  if (meta.tags !== undefined) {
    stringList(meta.tags, "tags", { min: 0, max: 64, itemMax: 64 });
  }
  validateProvenance(meta.provenance);
  validatePreferences(meta.preferences);
  validateEffort(meta.effort);
  return meta as CraftMetadata;
}

function validateProvenance(value: unknown): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw cspInvalid(
      "The Craft needs a provenance list starting with 'created'.",
    );
  }
  let last = "";
  value.forEach((event: unknown, index) => {
    const what = `Provenance event ${index + 1}`;
    if (!isPlainObject(event)) throw cspInvalid(`${what} is not an object.`);
    const expected = index === 0 ? "created" : "revised";
    if (event.action !== expected)
      throw cspInvalid(`${what} must be '${expected}'.`);
    if (!isDateTime(event.at)) throw cspInvalid(`${what} has an invalid time.`);
    if (event.at < last)
      throw cspInvalid(`${what} is out of chronological order.`);
    last = event.at;
    if (!isUserUri(event.by)) throw cspInvalid(`${what} has an invalid 'by'.`);
    if (expected === "created" ? "parent" in event : !isDigest(event.parent)) {
      throw cspInvalid(`${what} has an invalid parent.`);
    }
    const env = event.environment;
    if (
      !isPlainObject(env) ||
      typeof env["csp.client.name"] !== "string" ||
      typeof env["csp.client.version"] !== "string"
    ) {
      throw cspInvalid(`${what} needs csp.client.name and csp.client.version.`);
    }
  });
}

function validatePreferences(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw cspInvalid("preferences must be a list.");
  const keys = new Set<string>();
  for (const pref of value) {
    if (
      !isPlainObject(pref) ||
      typeof pref.key !== "string" ||
      !PREFERENCE_KEY.test(pref.key) ||
      typeof pref.acquire !== "string" ||
      pref.acquire.length === 0 ||
      [...pref.acquire].length > 512
    ) {
      throw cspInvalid(
        "A preference needs a key and a 1–512 character 'acquire'.",
      );
    }
    if (keys.has(pref.key))
      throw cspInvalid(`Preference "${pref.key}" repeats.`);
    keys.add(pref.key);
  }
}

function validateEffort(value: unknown): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) throw cspInvalid("effort must be a mapping.");
  const sources = value.sources;
  if (sources === undefined) return;
  if (!Array.isArray(sources))
    throw cspInvalid("effort.sources must be a list.");
  for (const source of sources) {
    if (!isPlainObject(source))
      throw cspInvalid("An effort source is not a mapping.");
    const { window_start: start, window_end: end } = source;
    for (const t of [start, end]) {
      if (t !== undefined && !isDateTime(t))
        throw cspInvalid("An effort window has an invalid time.");
    }
    if (typeof start === "string" && typeof end === "string" && end < start) {
      throw cspInvalid("An effort window ends before it starts.");
    }
  }
}

/** The `{{csp_pref.<key>}}` tokens of a body. */
export function preferenceTokens(body: string): string[] {
  return [
    ...new Set(
      [...body.matchAll(/\{\{csp_pref\.([^{}]*)\}\}/g)].map((m) => m[1] ?? ""),
    ),
  ];
}

/** Evidence file references and preference tokens against the revision. */
function validateReferences(
  meta: CraftMetadata,
  body: string,
  assets: ReadonlySet<string>,
): void {
  const declared = new Set(
    Array.isArray(meta.preferences)
      ? meta.preferences.map((p) => (p as { key: string }).key)
      : [],
  );
  for (const key of preferenceTokens(body)) {
    if (!declared.has(key))
      throw cspInvalid(`The body uses undeclared preference "${key}".`);
  }
  if (meta.evidence === undefined) return;
  if (!Array.isArray(meta.evidence))
    throw cspInvalid("evidence must be a list.");
  for (const entry of meta.evidence) {
    if (!isPlainObject(entry))
      throw cspInvalid("An evidence entry is not a mapping.");
    const refs = entry.references;
    if (refs === undefined) continue;
    if (!Array.isArray(refs))
      throw cspInvalid("Evidence references must be a list.");
    for (const ref of refs) {
      if (
        !isPlainObject(ref) ||
        typeof ref.value !== "string" ||
        ref.value === ""
      ) {
        throw cspInvalid("An evidence reference needs a type and a value.");
      }
      if (ref.type === "file") {
        checkFilePath(ref.value);
        if (!assets.has(ref.value)) {
          throw cspInvalid(
            `Evidence file "${ref.value.slice(0, 200)}" is not a listed asset.`,
          );
        }
      } else if (ref.type !== "url") {
        throw cspInvalid("An evidence reference type must be 'url' or 'file'.");
      }
    }
  }
}

// --- revision verification (spec §7.2) ------------------------------------------

export interface RevisionFile {
  bytes: Uint8Array;
  /**
   * The file's executable state, or null on a filesystem without executable
   * bits (Windows): the spec then keeps the manifest value and never infers it.
   */
  executable: boolean | null;
}

export interface VerifiedRevision {
  digest: string;
  manifest: CraftManifest;
  metadata: CraftMetadata;
  body: string;
  /** The verified CRAFT.md text. */
  document: string;
  /** Asset paths whose bytes were supplied and verified. */
  verifiedAssets: string[];
}

function verifyFile(
  path: string,
  file: RevisionFile,
  record: { sha256: string; size: number },
  executable: boolean,
): void {
  if (file.bytes.length !== record.size) {
    throw cspInvalid(
      `"${path}" is ${file.bytes.length} bytes; the manifest says ${record.size}.`,
    );
  }
  if (sha256Hex(file.bytes) !== record.sha256) {
    throw cspInvalid(`"${path}" does not match its manifest hash.`);
  }
  if (file.executable !== null && file.executable !== executable) {
    throw cspInvalid(`"${path}" has the wrong executable state.`);
  }
}

/**
 * Verify a Craft revision against `expectedDigest`, in the order of spec
 * §7.2. `complete` demands exactly the listed files (a whole revision);
 * otherwise the manifest and CRAFT.md are required and any supplied asset
 * must be listed and verify (a partial retrieval).
 */
export function verifyRevision(
  files: ReadonlyMap<string, RevisionFile>,
  expectedDigest: string,
  complete: boolean,
): VerifiedRevision {
  const manifestFile = files.get(MANIFEST_FILE);
  if (!manifestFile)
    throw cspInvalid("The revision has no craft_manifest.json.");
  if (manifestFile.executable === true)
    throw cspInvalid("craft_manifest.json must not be executable.");
  const manifest = parseManifest(manifestFile.bytes);
  const digest = `sha256:${sha256Hex(manifestFile.bytes)}`;
  if (digest !== expectedDigest) {
    throw cspInvalid(
      `The manifest digest ${digest} is not the selected ${expectedDigest}.`,
    );
  }
  for (const path of files.keys()) {
    if (path === MANIFEST_FILE || path === CRAFT_FILE) continue;
    checkFilePath(path);
    if (!manifest.assets.has(path))
      throw cspInvalid(
        `"${path.slice(0, 200)}" is not listed in the manifest.`,
      );
  }
  const doc = files.get(CRAFT_FILE);
  if (!doc) throw cspInvalid("The revision has no CRAFT.md.");
  if (complete) {
    for (const path of manifest.assets.keys()) {
      if (!files.has(path))
        throw cspInvalid(`Listed file "${path}" is missing.`);
    }
  }
  verifyFile(CRAFT_FILE, doc, manifest.craft_document, false);
  const verifiedAssets: string[] = [];
  for (const [path, record] of manifest.assets) {
    const file = files.get(path);
    if (!file) continue;
    verifyFile(path, file, record, record.executable);
    verifiedAssets.push(path);
  }
  const parsed = parseCraftDocument(doc.bytes);
  const metadata = validateMetadata(parsed.metadata);
  validateReferences(metadata, parsed.body, new Set(manifest.assets.keys()));
  return {
    digest,
    manifest,
    metadata,
    body: parsed.body,
    document: Buffer.from(doc.bytes).toString("utf8"),
    verifiedAssets,
  };
}

// --- Craft index ----------------------------------------------------------------

export interface LifecycleState {
  at: string;
  by: string;
  reason: string;
  replaced_by?: string[];
}

export interface Publication {
  published_at: string;
  by: string;
  source?: string;
  revoked?: LifecycleState;
  deleted?: { at: string; by: string; reason?: string };
}

export interface CraftIndex {
  csp_spec: string;
  id: string;
  default_revision_digest: string;
  updated_at: string;
  deprecated?: LifecycleState;
  revisions: Record<string, Publication>;
}

export interface CraftTombstone {
  csp_spec: string;
  id: string;
  updated_at: string;
  deleted: { at: string; by: string; reason?: string };
}

function validateState(
  value: unknown,
  what: string,
  store: string,
  self: { id: string; digest?: string },
): LifecycleState {
  if (!isPlainObject(value)) throw cspInvalid(`${what} is not an object.`);
  onlyMembers(value, ["at", "by", "reason", "replaced_by"], what);
  if (!isDateTime(value.at) || !isUserUri(value.by))
    throw cspInvalid(`${what} has an invalid at/by.`);
  if (
    typeof value.reason !== "string" ||
    value.reason.length === 0 ||
    [...value.reason].length > 2048
  ) {
    throw cspInvalid(`${what} needs a 1–2048 character reason.`);
  }
  if (value.replaced_by !== undefined) {
    const list = stringList(value.replaced_by, `${what}.replaced_by`, {
      min: 1,
      max: 1000,
      itemMax: 4096,
    });
    for (const uri of list) {
      let parsed: CraftUri;
      try {
        parsed = parseCraftUri(uri);
      } catch {
        throw cspInvalid(`${what}.replaced_by holds an invalid CraftUri.`);
      }
      const names = self.digest
        ? parsed.store === store &&
          parsed.id === self.id &&
          parsed.digest === self.digest
        : parsed.store === store && parsed.id === self.id;
      if (names) throw cspInvalid(`${what}.replaced_by names itself.`);
    }
  }
  return value as unknown as LifecycleState;
}

function validateDeletion(value: unknown, what: string): void {
  if (!isPlainObject(value)) throw cspInvalid(`${what} is not an object.`);
  onlyMembers(value, ["at", "by", "reason"], what);
  if (!isDateTime(value.at) || !isUserUri(value.by))
    throw cspInvalid(`${what} has an invalid at/by.`);
  if (
    value.reason !== undefined &&
    (typeof value.reason !== "string" ||
      value.reason === "" ||
      [...value.reason].length > 2048)
  ) {
    throw cspInvalid(`${what} has an invalid reason.`);
  }
}

/**
 * Validate a `craft_index.json` entry (or its tombstone) for Craft `id` in
 * `store`. Unknown members are rejected, as the spec requires.
 */
export function validateIndex(
  value: Record<string, unknown>,
  id: string,
  store: string,
): CraftIndex | CraftTombstone {
  if (value.csp_spec !== CSP_SPEC)
    throw versionUnsupported("The Craft index", value.csp_spec);
  if (value.id !== id)
    throw cspInvalid("The Craft index id does not match its Craft.");
  if (!isDateTime(value.updated_at))
    throw cspInvalid("The Craft index has an invalid updated_at.");
  if ("deleted" in value && !("revisions" in value)) {
    onlyMembers(
      value,
      ["csp_spec", "id", "updated_at", "deleted"],
      "The Craft tombstone",
    );
    validateDeletion(value.deleted, "The Craft tombstone's deletion");
    return value as unknown as CraftTombstone;
  }
  onlyMembers(
    value,
    [
      "csp_spec",
      "id",
      "default_revision_digest",
      "updated_at",
      "deprecated",
      "revisions",
    ],
    "The Craft index",
  );
  const revisions = value.revisions;
  if (!isPlainObject(revisions) || Object.keys(revisions).length === 0) {
    throw cspInvalid("The Craft index lists no revisions.");
  }
  for (const [digest, pub] of Object.entries(revisions)) {
    const what = `Revision ${digest.slice(0, 80)}`;
    if (!isDigest(digest)) throw cspInvalid(`${what} is not a digest.`);
    if (!isPlainObject(pub)) throw cspInvalid(`${what} is not an object.`);
    onlyMembers(
      pub,
      ["published_at", "by", "source", "revoked", "deleted"],
      what,
    );
    if (!isDateTime(pub.published_at) || !isUserUri(pub.by))
      throw cspInvalid(`${what} has an invalid publication.`);
    if (pub.source !== undefined) {
      if (typeof pub.source !== "string")
        throw cspInvalid(`${what} has an invalid source.`);
      const src = parseCraftUri(pub.source);
      if (!src.digest) throw cspInvalid(`${what} has an unpinned source.`);
    }
    if (pub.revoked !== undefined)
      validateState(pub.revoked, `${what}.revoked`, store, { id, digest });
    if (pub.deleted !== undefined) {
      validateDeletion(pub.deleted, `${what}.deleted`);
      if (pub.revoked !== undefined)
        throw cspInvalid(`${what} is both deleted and revoked.`);
    }
  }
  const def = value.default_revision_digest;
  if (!isDigest(def) || !(def in revisions)) {
    throw cspInvalid("The default revision is not a listed revision.");
  }
  if ((revisions[def] as Publication).deleted)
    throw cspInvalid("The default revision is deleted.");
  if (value.deprecated !== undefined)
    validateState(value.deprecated, "deprecated", store, { id });
  return value as unknown as CraftIndex;
}

export function isTombstone(
  entry: CraftIndex | CraftTombstone,
): entry is CraftTombstone {
  return !("revisions" in entry);
}

/** The accepted state of one Craft in one store (consumer memory). */
export interface AcceptedEntry {
  updated_at: string;
  digest: string;
  entry: CraftIndex | CraftTombstone;
}

/**
 * Accept `next` after `prev` (spec §6.1 "Freshness"): no rollback, no two
 * different entries with one timestamp, publication facts preserved and
 * never removed. Returns the new accepted state; throws a store fault.
 */
export function acceptIndex(
  prev: AcceptedEntry | undefined,
  next: CraftIndex | CraftTombstone,
): AcceptedEntry {
  const digest = canonicalDigest(next);
  const accepted = { updated_at: next.updated_at, digest, entry: next };
  if (!prev) return accepted;
  if (prev.entry.id !== next.id)
    throw cspInvalid("The Craft index changed its id.");
  if (next.updated_at < prev.updated_at) {
    throw cspInvalid(
      `Store fault: the Craft index went back to ${next.updated_at} after ${prev.updated_at} was accepted.`,
    );
  }
  if (next.updated_at === prev.updated_at) {
    if (digest !== prev.digest)
      throw cspInvalid(
        "Store fault: two different Craft index entries share one updated_at.",
      );
    return prev;
  }
  if (isTombstone(prev.entry))
    throw cspInvalid("Store fault: a deleted Craft came back.");
  if (isTombstone(next)) return accepted;
  for (const [rev, pub] of Object.entries(prev.entry.revisions)) {
    const now = next.revisions[rev];
    if (!now)
      throw cspInvalid(`Store fault: published revision ${rev} disappeared.`);
    if (
      now.published_at !== pub.published_at ||
      now.by !== pub.by ||
      now.source !== pub.source
    ) {
      throw cspInvalid(`Store fault: the publication facts of ${rev} changed.`);
    }
    if (pub.deleted && !now.deleted)
      throw cspInvalid(`Store fault: deleted revision ${rev} came back.`);
  }
  return accepted;
}
