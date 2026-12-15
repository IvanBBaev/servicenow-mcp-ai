import { createHash } from "node:crypto";
import { ServiceNowError } from "../core/errors.js";

/**
 * N-165 — the JSON layer of the Craft Sharing Protocol (CSP 0.19.0) client:
 * a strict parser for store files (manifests, Craft indexes, store metadata)
 * and the RFC 8785 (JCS) serialization the protocol hashes. No dependency:
 * `JSON.parse` keeps the last of two duplicate members silently, and the
 * spec requires rejecting them before values are lost.
 */

/** A CSP format failure; the message names the rule that failed. */
export function cspInvalid(message: string): ServiceNowError {
  return new ServiceNowError(message, undefined, undefined, {
    code: "CRAFT_INVALID",
    hint: "The store content does not verify against CSP 0.19.0; nothing from it was delivered. Report it to the store's curator.",
  });
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decode strict UTF-8 without a byte order mark, within `limit` bytes. */
export function decodeUtf8(bytes: Uint8Array, limit: number, what: string) {
  if (bytes.length > limit) {
    throw cspInvalid(`${what} exceeds ${limit} bytes.`);
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw cspInvalid(`${what} starts with a byte order mark.`);
  }
  try {
    return UTF8.decode(bytes);
  } catch {
    throw cspInvalid(`${what} is not valid UTF-8.`);
  }
}

/** Set a member without invoking the `__proto__` setter. */
export function setMember(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
// eslint-disable-next-line no-control-regex -- JSON forbids raw control characters in strings
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

class JsonReader {
  private pos = 0;

  constructor(
    private readonly text: string,
    private readonly what: string,
  ) {}

  parse(): unknown {
    const value = this.value(0);
    this.ws();
    if (this.pos !== this.text.length) this.fail("trailing data");
    return value;
  }

  private fail(why: string): never {
    throw cspInvalid(`${this.what} is not valid JSON (${why} at ${this.pos}).`);
  }

  private ws(): void {
    while (this.pos < this.text.length) {
      const c = this.text[this.pos];
      if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") return;
      this.pos++;
    }
  }

  private value(depth: number): unknown {
    if (depth > 64) this.fail("nesting too deep");
    this.ws();
    const c = this.text[this.pos];
    if (c === "{") return this.object(depth);
    if (c === "[") return this.array(depth);
    if (c === '"') return this.string();
    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (this.text.startsWith(word, this.pos)) {
        this.pos += word.length;
        return value;
      }
    }
    NUMBER.lastIndex = this.pos;
    const m = NUMBER.exec(this.text);
    if (!m) this.fail("unexpected token");
    this.pos += m[0].length;
    const n = Number(m[0]);
    if (!Number.isFinite(n)) this.fail("number out of range");
    return n;
  }

  private string(): string {
    STRING.lastIndex = this.pos;
    const m = STRING.exec(this.text);
    if (!m) this.fail("invalid string");
    this.pos += m[0].length;
    return JSON.parse(m[0]) as string;
  }

  private object(depth: number): Record<string, unknown> {
    this.pos++;
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    this.ws();
    if (this.text[this.pos] === "}") {
      this.pos++;
      return out;
    }
    for (;;) {
      this.ws();
      if (this.text[this.pos] !== '"') this.fail("expected a member name");
      const key = this.string();
      if (seen.has(key)) this.fail(`duplicate member "${key}"`);
      seen.add(key);
      this.ws();
      if (this.text[this.pos] !== ":") this.fail("expected ':'");
      this.pos++;
      setMember(out, key, this.value(depth + 1));
      this.ws();
      const c = this.text[this.pos++];
      if (c === "}") return out;
      if (c !== ",") this.fail("expected ',' or '}'");
    }
  }

  private array(depth: number): unknown[] {
    this.pos++;
    const out: unknown[] = [];
    this.ws();
    if (this.text[this.pos] === "]") {
      this.pos++;
      return out;
    }
    for (;;) {
      out.push(this.value(depth + 1));
      this.ws();
      const c = this.text[this.pos++];
      if (c === "]") return out;
      if (c !== ",") this.fail("expected ',' or ']'");
    }
  }
}

/**
 * Parse `bytes` as strict JSON: UTF-8 without a BOM, within `limit` bytes,
 * no duplicate member names, and (by default) an object root.
 */
export function parseStrictJson(
  bytes: Uint8Array,
  limit: number,
  what: string,
): Record<string, unknown> {
  const value = new JsonReader(decodeUtf8(bytes, limit, what), what).parse();
  if (!isPlainObject(value)) throw cspInvalid(`${what} is not a JSON object.`);
  return value;
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `s` has no unpaired surrogate. */
export function wellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * RFC 8785 (JCS): members sorted by UTF-16 code units, ECMAScript number
 * and string serialization. Rejects an unpaired surrogate, a non-finite
 * number and anything outside the JSON data model.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw cspInvalid("A non-finite number cannot be serialized.");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (!wellFormed(value)) {
      throw cspInvalid(
        "A string with an unpaired surrogate cannot be serialized.",
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((k) => `${canonicalJson(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  throw cspInvalid(`A ${typeof value} value is outside the JSON data model.`);
}

/** Lowercase hex SHA-256 of `data`. */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** `sha256:` + the SHA-256 of the RFC 8785 serialization (index digest). */
export function canonicalDigest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}
