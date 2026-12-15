import { ServiceNowError } from "../core/errors.js";
import {
  canonicalJson,
  cspInvalid,
  decodeUtf8,
  isPlainObject,
  setMember,
  wellFormed,
} from "./csp-json.js";

/**
 * N-165 — the `CRAFT.md` layer of the CSP client: splitting the document
 * into frontmatter and body, a YAML 1.2.2 reader for the frontmatter, and
 * the canonical frontmatter encoding of spec §7.3 (data-model.md
 * "Publication").
 *
 * The reader is deliberately a subset, written in-house (no dependency):
 * block mappings and sequences, flow collections on one line, plain scalars
 * under the Core schema (never YAML 1.1 typing), single- and double-quoted
 * scalars. Duplicate keys, anchors, aliases, tags, merge keys and
 * directives are rejected as the spec requires; block scalars (`|`, `>`)
 * and multi-line scalars are refused as unsupported. The canonical encoding
 * every publisher must write (§7.3) is inside the subset.
 */

/** Frontmatter bytes allowed, excluding the delimiter lines. */
export const FRONTMATTER_MAX_BYTES = 65_536;

/** A YAML construct this reader does not implement. */
export function cspUnsupported(message: string): ServiceNowError {
  return new ServiceNowError(message, undefined, undefined, {
    code: "CRAFT_UNSUPPORTED",
    hint: "This client implements CSP 0.19.0 with a YAML subset; the Craft needs a compatible implementation.",
  });
}

export interface CraftDocument {
  /** The parsed frontmatter mapping. */
  metadata: Record<string, unknown>;
  /** The exact Markdown body after the closing delimiter line. */
  body: string;
  /** The frontmatter text between the delimiter lines. */
  frontmatter: string;
}

/** Split and parse a complete `CRAFT.md` (already integrity-verified). */
export function parseCraftDocument(bytes: Uint8Array): CraftDocument {
  const text = decodeUtf8(bytes, 16_777_216, "CRAFT.md");
  const open = /^---\r?\n/.exec(text);
  if (!open) {
    throw cspInvalid("CRAFT.md does not start with a '---' frontmatter line.");
  }
  let pos = open[0].length;
  let close: { start: number; end: number } | undefined;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) break;
    const line = text.slice(pos, nl).replace(/\r$/, "");
    if (line === "---") {
      close = { start: pos, end: nl + 1 };
      break;
    }
    pos = nl + 1;
  }
  if (!close) {
    throw cspInvalid(
      "CRAFT.md has no closing '---' line ending in a line break.",
    );
  }
  const frontmatter = text.slice(open[0].length, close.start);
  if (Buffer.byteLength(frontmatter, "utf8") > FRONTMATTER_MAX_BYTES) {
    throw cspInvalid(
      `CRAFT.md frontmatter exceeds ${FRONTMATTER_MAX_BYTES} bytes.`,
    );
  }
  return {
    metadata: parseYamlMapping(frontmatter),
    body: text.slice(close.end),
    frontmatter,
  };
}

// --- reader ------------------------------------------------------------------

interface Line {
  no: number;
  indent: number;
  text: string;
}

const NULLS = new Set(["null", "Null", "NULL", "~", ""]);
const TRUES = new Set(["true", "True", "TRUE"]);
const FALSES = new Set(["false", "False", "FALSE"]);
const INT10 = /^[-+]?[0-9]+$/;
const INT8 = /^0o[0-7]+$/;
const INT16 = /^0x[0-9a-fA-F]+$/;
const FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
const SPECIAL_FLOAT = /^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

/** Resolve a plain scalar under the YAML 1.2 Core schema. */
export function resolvePlain(raw: string, where: string): unknown {
  if (NULLS.has(raw)) return null;
  if (TRUES.has(raw)) return true;
  if (FALSES.has(raw)) return false;
  if (INT10.test(raw)) return Number(raw);
  if (INT8.test(raw)) return parseInt(raw.slice(2), 8);
  if (INT16.test(raw)) return parseInt(raw.slice(2), 16);
  if (FLOAT.test(raw)) return Number(raw);
  if (SPECIAL_FLOAT.test(raw)) {
    throw cspInvalid(`${where}: ${raw} is outside the JSON data model.`);
  }
  return raw;
}

const ESCAPES: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
};

class YamlReader {
  private i = 0;
  private readonly lines: Line[] = [];

  constructor(text: string) {
    const raw = text.split("\n");
    raw.forEach((value, index) => {
      const line = value.replace(/\r$/, "");
      const no = index + 1;
      if (/^\s*(#.*)?$/.test(line)) {
        if (/^ *\t/.test(line) && line.trim() !== "") this.tab(no);
        return;
      }
      const indent = /^ */.exec(line)![0].length;
      if (line[indent] === "\t") this.tab(no);
      if (indent === 0 && line.startsWith("%")) {
        throw cspInvalid(`YAML directives are not allowed (line ${no}).`);
      }
      if (indent === 0 && /^(---|\.\.\.)(\s|$)/.test(line)) {
        throw cspInvalid(`A YAML document marker is not allowed (line ${no}).`);
      }
      this.lines.push({ no, indent, text: line.slice(indent) });
    });
  }

  private tab(no: number): never {
    throw cspInvalid(`Tabs cannot indent YAML (line ${no}).`);
  }

  parseRoot(): Record<string, unknown> {
    if (this.lines.length === 0) return {};
    const first = this.lines[0];
    if (first && first.indent !== 0) {
      throw cspInvalid(
        `The frontmatter must start at column 0 (line ${first.no}).`,
      );
    }
    const value = this.block(0);
    if (this.i < this.lines.length) {
      throw cspInvalid(
        `Unexpected indentation (line ${this.lines[this.i]?.no}).`,
      );
    }
    if (!isPlainObject(value)) {
      throw cspInvalid("The frontmatter is not a YAML mapping.");
    }
    return value;
  }

  private peek(): Line | undefined {
    return this.lines[this.i];
  }

  private block(indent: number): unknown {
    const line = this.peek()!;
    return isSeqItem(line.text) ? this.sequence(indent) : this.mapping(indent);
  }

  private sequence(indent: number): unknown[] {
    const out: unknown[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent || !isSeqItem(line.text)) break;
      const rest = line.text.slice(1);
      const spaces = /^ */.exec(rest)![0].length;
      const content = rest.slice(spaces);
      if (content === "" || content.startsWith("#")) {
        this.i++;
        out.push(this.nested(indent, false));
        continue;
      }
      if (isSeqItem(content) || keyEnd(content) !== undefined) {
        // A compact nested node: re-read the item's content as a line of its own.
        this.lines[this.i] = {
          no: line.no,
          indent: indent + 1 + spaces,
          text: content,
        };
        out.push(this.block(indent + 1 + spaces));
        continue;
      }
      this.i++;
      out.push(this.inline(content, line.no));
      this.noContinuation(indent, line.no);
    }
    return out;
  }

  private mapping(indent: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const seen = new Set<string>();
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent || isSeqItem(line.text)) break;
      this.i++;
      let key: unknown;
      let rest: string;
      if (line.text === "?" || line.text.startsWith("? ")) {
        key = this.inline(line.text.slice(1).trim(), line.no);
        const colon = this.peek();
        if (
          !colon ||
          colon.indent !== indent ||
          !(colon.text === ":" || colon.text.startsWith(": "))
        ) {
          throw cspInvalid(
            `An explicit key needs its ':' line (line ${line.no}).`,
          );
        }
        this.i++;
        rest = colon.text.slice(1);
      } else {
        const end = keyEnd(line.text);
        if (end === undefined) {
          throw cspInvalid(`Expected a 'key: value' entry (line ${line.no}).`);
        }
        key = this.scalarKey(line.text.slice(0, end.keyEnd), line.no);
        rest = line.text.slice(end.valueStart);
      }
      if (typeof key !== "string") {
        throw cspInvalid(`Mapping keys must be strings (line ${line.no}).`);
      }
      if (key === "<<") {
        throw cspInvalid(`YAML merge keys are not allowed (line ${line.no}).`);
      }
      if (seen.has(key)) {
        throw cspInvalid(`Duplicate key "${key}" (line ${line.no}).`);
      }
      seen.add(key);
      const content = rest.trim();
      if (content === "" || content.startsWith("#")) {
        setMember(out, key, this.nested(indent, true));
      } else {
        setMember(out, key, this.inline(content, line.no));
        this.noContinuation(indent, line.no);
      }
    }
    return out;
  }

  /** The node under an entry whose value is on the following lines. */
  private nested(indent: number, sameIndentSeq: boolean): unknown {
    const next = this.peek();
    if (next && next.indent > indent) return this.block(next.indent);
    if (
      next &&
      sameIndentSeq &&
      next.indent === indent &&
      isSeqItem(next.text)
    ) {
      return this.sequence(indent);
    }
    return null;
  }

  private noContinuation(indent: number, no: number): void {
    const next = this.peek();
    if (next && next.indent > indent) {
      throw cspUnsupported(
        `Multi-line scalars are not supported (line ${no}).`,
      );
    }
  }

  private scalarKey(raw: string, no: number): unknown {
    const text = raw.trim();
    if (text.startsWith('"') || text.startsWith("'")) {
      const { value, end } = quoted(text, 0, no);
      if (text.slice(end).trim() !== "") {
        throw cspInvalid(`Invalid quoted key (line ${no}).`);
      }
      return value;
    }
    checkPlainStart(text, no);
    return resolvePlain(text, `line ${no}`);
  }

  private inline(text: string, no: number): unknown {
    const c = text[0];
    if (c === "[" || c === "{") {
      const flow = new FlowReader(text, no);
      const value = flow.value();
      flow.end();
      return value;
    }
    if (c === '"' || c === "'") {
      const { value, end } = quoted(text, 0, no);
      const tail = text.slice(end).trim();
      if (tail !== "" && !tail.startsWith("#")) {
        throw cspInvalid(`Unexpected text after a quoted scalar (line ${no}).`);
      }
      return value;
    }
    checkPlainStart(text, no);
    const plain = stripComment(text);
    if (keyEnd(plain) !== undefined) {
      throw cspInvalid(`A mapping value is not allowed here (line ${no}).`);
    }
    return resolvePlain(plain, `line ${no}`);
  }
}

function isSeqItem(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

/** Where a mapping key ends (`:` + space or end of line), if this is one. */
function keyEnd(
  text: string,
): { keyEnd: number; valueStart: number } | undefined {
  let pos = 0;
  if (text[0] === '"' || text[0] === "'") {
    try {
      pos = quoted(text, 0, 0).end;
    } catch {
      // swallowed: an unterminated quote is not a key; the value reader reports it
      return undefined;
    }
    while (text[pos] === " ") pos++;
    if (
      text[pos] === ":" &&
      (pos + 1 === text.length || text[pos + 1] === " ")
    ) {
      return { keyEnd: pos, valueStart: pos + 1 };
    }
    return undefined;
  }
  if (text[0] === "[" || text[0] === "{") return undefined;
  for (; pos < text.length; pos++) {
    if (text[pos] === "#" && pos > 0 && text[pos - 1] === " ") return undefined;
    if (
      text[pos] === ":" &&
      (pos + 1 === text.length || text[pos + 1] === " ")
    ) {
      return { keyEnd: pos, valueStart: pos + 1 };
    }
  }
  return undefined;
}

function stripComment(text: string): string {
  const hash = text.search(/\s#/);
  return (hash < 0 ? text : text.slice(0, hash)).trim();
}

function checkPlainStart(text: string, no: number): void {
  const c = text[0];
  if (c === "&") throw cspInvalid(`YAML anchors are not allowed (line ${no}).`);
  if (c === "*") throw cspInvalid(`YAML aliases are not allowed (line ${no}).`);
  if (c === "!") throw cspInvalid(`YAML tags are not allowed (line ${no}).`);
  if (c === "|" || c === ">") {
    throw cspUnsupported(`YAML block scalars are not supported (line ${no}).`);
  }
  if (c === "@" || c === "`" || c === "%") {
    throw cspInvalid(`A plain scalar cannot start with '${c}' (line ${no}).`);
  }
  if (
    (c === "?" || c === ":" || c === "-") &&
    (text.length === 1 || text[1] === " ")
  ) {
    throw cspInvalid(`Unexpected indicator '${c}' (line ${no}).`);
  }
  if (c === "," || c === "]" || c === "}") {
    throw cspInvalid(`Unexpected '${c}' (line ${no}).`);
  }
}

/** A single- or double-quoted scalar starting at `start`, on one line. */
function quoted(
  text: string,
  start: number,
  no: number,
): { value: string; end: number } {
  const q = text[start];
  let out = "";
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (q === "'") {
      if (c === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { value: out, end: i + 1 };
      }
      out += c;
      i++;
      continue;
    }
    if (c === '"') return { value: checked(out, no), end: i + 1 };
    if (c !== "\\") {
      out += c;
      i++;
      continue;
    }
    const e = text[i + 1];
    if (e !== undefined && e in ESCAPES) {
      out += ESCAPES[e];
      i += 2;
      continue;
    }
    const width = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0;
    const hex = text.slice(i + 2, i + 2 + width);
    if (width === 0 || !new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) {
      throw cspInvalid(
        `Invalid escape in a double-quoted scalar (line ${no}).`,
      );
    }
    const code = parseInt(hex, 16);
    if (code > 0x10ffff) {
      throw cspInvalid(
        `Invalid escape in a double-quoted scalar (line ${no}).`,
      );
    }
    out += width === 4 ? String.fromCharCode(code) : String.fromCodePoint(code);
    i += 2 + width;
  }
  throw cspUnsupported(
    `Quoted scalars must close on the same line (line ${no}).`,
  );
}

function checked(value: string, no: number): string {
  if (!wellFormed(value)) {
    throw cspInvalid(`A scalar holds an unpaired surrogate (line ${no}).`);
  }
  return value;
}

/** One flow collection (`[...]`, `{...}`) on one line. */
class FlowReader {
  private pos = 0;

  constructor(
    private readonly text: string,
    private readonly no: number,
  ) {}

  end(): void {
    const tail = this.text.slice(this.pos).trim();
    if (tail !== "" && !tail.startsWith("#")) {
      throw cspInvalid(
        `Unexpected text after a flow collection (line ${this.no}).`,
      );
    }
  }

  private ws(): void {
    while (this.text[this.pos] === " ") this.pos++;
  }

  value(depth = 0): unknown {
    if (depth > 32)
      throw cspInvalid(`Flow nesting too deep (line ${this.no}).`);
    this.ws();
    const c = this.text[this.pos];
    if (c === "[") return this.seq(depth);
    if (c === "{") return this.map(depth);
    if (c === '"' || c === "'") {
      const { value, end } = quoted(this.text, this.pos, this.no);
      this.pos = end;
      return value;
    }
    if (c === undefined) {
      throw cspUnsupported(
        `Flow collections must close on the same line (line ${this.no}).`,
      );
    }
    const m = /^[^,[\]{}]*/.exec(this.text.slice(this.pos))!;
    let raw = m[0];
    const colon = raw.search(/:(?: |$)/);
    if (colon >= 0) raw = raw.slice(0, colon);
    this.pos += raw.length;
    const plain = raw.trim();
    checkPlainStart(plain, this.no);
    if (plain.includes(" #")) {
      throw cspInvalid(
        `A comment cannot sit inside a flow collection (line ${this.no}).`,
      );
    }
    return resolvePlain(plain, `line ${this.no}`);
  }

  private expect(close: string): boolean {
    this.ws();
    const c = this.text[this.pos];
    if (c === close) {
      this.pos++;
      return true;
    }
    if (c === ",") {
      this.pos++;
      return false;
    }
    if (c === undefined) {
      throw cspUnsupported(
        `Flow collections must close on the same line (line ${this.no}).`,
      );
    }
    throw cspInvalid(`Expected ',' or '${close}' (line ${this.no}).`);
  }

  private seq(depth: number): unknown[] {
    this.pos++;
    const out: unknown[] = [];
    this.ws();
    if (this.text[this.pos] === "]") {
      this.pos++;
      return out;
    }
    for (;;) {
      out.push(this.value(depth + 1));
      if (this.expect("]")) return out;
    }
  }

  private map(depth: number): Record<string, unknown> {
    this.pos++;
    const out: Record<string, unknown> = {};
    this.ws();
    if (this.text[this.pos] === "}") {
      this.pos++;
      return out;
    }
    for (;;) {
      const key = this.value(depth + 1);
      if (typeof key !== "string") {
        throw cspInvalid(`Mapping keys must be strings (line ${this.no}).`);
      }
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw cspInvalid(`Duplicate key "${key}" (line ${this.no}).`);
      }
      this.ws();
      let value: unknown = null;
      if (this.text[this.pos] === ":") {
        this.pos++;
        value = this.value(depth + 1);
      }
      setMember(out, key, value);
      if (this.expect("}")) return out;
    }
  }
}

/** Parse YAML frontmatter text into a mapping (the subset above). */
export function parseYamlMapping(text: string): Record<string, unknown> {
  return new YamlReader(text).parseRoot();
}

// --- canonical encoding (spec §7.3) -----------------------------------------

const RESERVED_KEYS = new Set([
  "false",
  "true",
  "null",
  "y",
  "n",
  "yes",
  "no",
  "on",
  "off",
]);
const PLAIN_KEY = /^[a-z][a-z0-9_.-]*$/;
const SAFE_INTEGER_SPELLING = /^-?\d+$/;

/** An RFC 8785 string literal with the §7.3 extra escapes. */
function encodeString(value: string): string {
  return canonicalJson(value).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function encodeNumber(value: number): string {
  const text = canonicalJson(value);
  const exp = text.search(/e/);
  if (exp >= 0) {
    const mantissa = text.slice(0, exp);
    return mantissa.includes(".") ? text : `${mantissa}.0${text.slice(exp)}`;
  }
  if (SAFE_INTEGER_SPELLING.test(text) && !Number.isSafeInteger(value)) {
    return `${text}.0`;
  }
  return text;
}

function encodeScalar(value: unknown): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") return encodeNumber(value);
  if (typeof value === "string") return encodeString(value);
  if (Array.isArray(value)) return "[]";
  if (isPlainObject(value)) return "{}";
  throw cspInvalid(`A ${typeof value} value is outside the JSON data model.`);
}

function isNonEmptyCollection(value: unknown): boolean {
  return Array.isArray(value)
    ? value.length > 0
    : isPlainObject(value) && Object.keys(value).length > 0;
}

function encodeNode(value: unknown, level: number, out: string[]): void {
  const pad = "  ".repeat(level);
  const after = (child: unknown, head: string) => {
    if (isNonEmptyCollection(child)) {
      out.push(head);
      encodeNode(child, level + 1, out);
    } else {
      out.push(`${head} ${encodeScalar(child)}`);
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) after(item, `${pad}-`);
    return;
  }
  const map = value as Record<string, unknown>;
  for (const key of Object.keys(map).sort()) {
    const plain = PLAIN_KEY.test(key) && !RESERVED_KEYS.has(key);
    const encoded = plain ? key : encodeString(key);
    if (Buffer.byteLength(encoded, "utf8") > 1024) {
      out.push(`${pad}? ${encoded}`);
      after(map[key], `${pad}:`);
    } else {
      after(map[key], `${pad}${encoded}:`);
    }
  }
}

/** The canonical `CRAFT.md` bytes for `metadata` and `body` (spec §7.3). */
export function encodeCraftDocument(
  metadata: Record<string, unknown>,
  body: string,
): string {
  const lines: string[] = [];
  encodeNode(metadata, 0, lines);
  return `---\n${lines.map((l) => `${l}\n`).join("")}---\n${body}`;
}
