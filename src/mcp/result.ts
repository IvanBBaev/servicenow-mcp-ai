import {
  IntegrationError,
  errorCodeOf,
  errorSourceOf,
  type ErrorSource,
  type ServiceNowErrorOptions,
  type ToolErrorCode,
} from "../core/errors.js";
import { getMaxResultChars, resultPretty } from "../core/settings.js";
import { redactRecords } from "./redact.js";
import { csvRowEnds } from "./result-cap.js";
import { redactValue } from "../core/redaction.js";
import type { SnRecord } from "../api/table.js";

/** A text content block — what every handler returns. */
export type TextBlock = { type: "text"; text: string };

/**
 * N-65: a link to a file the result wrote to the docs store, added after the
 * text block by runSpec (file-link.ts); the client reads it as a resource.
 */
export type ResourceLinkBlock = {
  type: "resource_link";
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
};

/** The shape every tool handler returns to the MCP client. */
export type ToolResult = {
  content: (TextBlock | ResourceLinkBlock)[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** MCP result metadata (H-11: `environment` of a marked profile). */
  _meta?: Record<string, unknown>;
};

/** Compact by default; SN_RESULT_PRETTY=true switches to indented output. */
function stringify(data: unknown): string {
  return resultPretty() ? JSON.stringify(data, null, 2) : JSON.stringify(data);
}

function asText(data: unknown): ToolResult {
  return {
    content: [{ type: "text", text: stringify(data) }],
  };
}

/**
 * H-5 — the one redaction boundary for every tool result. `SN_REDACT_FIELDS`
 * and `SN_REDACT_PII` are applied (deep) to whatever a handler returns through
 * ok()/okStructured()/fail(), not only to query_table records. N-21: secret
 * columns (OOTB names, dictionary-typed columns and their values the call
 * read) are masked here always.
 */
function safe<T>(data: T): T {
  return redactValue(data).value;
}

/** Success result carrying a JSON payload. */
export function ok(data: unknown): ToolResult {
  return asText(safe(data));
}

/**
 * Success result that also carries structuredContent — only for tools that
 * declare an outputSchema (the duplication costs tokens, so it is opt-in).
 */
export function okStructured(data: Record<string, unknown>): ToolResult {
  const masked = safe(data);
  return { ...asText(masked), structuredContent: masked };
}

/** Pull the useful part out of an upstream error body, if present. */
function upstreamDetail(detail: unknown): unknown {
  if (detail && typeof detail === "object" && "error" in detail) {
    return (detail as { error?: unknown }).error;
  }
  return undefined;
}

/**
 * M-2 — the error payload of every failed tool result (error contract v2, B3).
 * `error` is the message; `code` is always present (ToolErrorCode);
 * `source` says who failed (`servicenow` | `server` | `policy`); `status` is
 * the HTTP status when one applies; `hint` is the fix in one sentence; and
 * `detail` is the instance's own error object (its `{message, detail}`) when
 * it sent one.
 */
export interface ErrorPayload {
  error: string;
  code: ToolErrorCode;
  source: ErrorSource;
  status?: number;
  hint?: string;
  detail?: unknown;
}

/** M-2: the payload a failure maps to — the one place the shape is built. */
export function errorPayload(error: unknown): ErrorPayload {
  const message = error instanceof Error ? error.message : String(error);
  const payload: ErrorPayload = {
    error: message,
    code: errorCodeOf(error),
    source: errorSourceOf(error),
  };
  if (error instanceof IntegrationError) {
    if (error.status !== undefined) payload.status = error.status;
    if (error.hint) payload.hint = error.hint;
    const detail = upstreamDetail(error.detail);
    if (detail !== undefined) payload.detail = detail;
  }
  return payload;
}

/**
 * Error result. Every failure carries a stable `code` and a `source` next to
 * the message (M-2), so the model can react to POLICY_DENIED, PLAN_REQUIRED,
 * INSTANCE_HTTP_401 and so on instead of parsing a flat string. A string
 * argument becomes the message; `options` give it a code and a hint (a bare
 * string without a code maps to INTERNAL_ERROR — call sites always pass one).
 */
export function fail(
  error: unknown,
  options?: ServiceNowErrorOptions,
): ToolResult {
  const err =
    typeof error === "string"
      ? new IntegrationError(error, undefined, undefined, {
          code: "INTERNAL_ERROR",
          ...options,
        })
      : error;
  return {
    content: [{ type: "text", text: stringify(safe(errorPayload(err))) }],
    isError: true,
  };
}

/**
 * Serialise query results, truncating the record set if it would exceed
 * SN_MAX_RESULT_CHARS so a large table read cannot overwhelm the client. The
 * truncation is never silent: the payload says `truncated: true`, how many
 * records were kept, and that `format:"file"` delivers the full set (S-11).
 *
 * `capped` propagates the QueryResult.truncated signal (a fetchAll that stopped
 * at SN_MAX_RECORDS): the returned set is then a *partial* read of the matching
 * rows, so it is flagged explicitly — a caller must never treat the capped set
 * as the whole table (the ARCH-3 completeness signal, carried to the primary
 * query path, not just snapshot/compare).
 */
/** Extra completeness facts from a `fetchAll` read (see QueryResult). */
export interface QueryCompleteness {
  truncatedReason?: "cap" | "scan_limit";
  /** Rows counted by the instance but withheld (ACLs / data filters). */
  filtered?: number;
}

/**
 * The completeness fields for a query payload: `truncated` + a `note` that
 * names the real cause (H-8 C-1) — the SN_MAX_RECORDS cap, the scan budget,
 * or rows the instance withheld — plus `filtered` when rows were withheld.
 * Shared by the JSON and CSV output paths.
 */
export function queryCompleteness(
  returned: number,
  total: number | undefined,
  capped: boolean | undefined,
  info: QueryCompleteness = {},
): Record<string, unknown> {
  const filtered = info.filtered ?? 0;
  const withheld =
    filtered > 0
      ? ` The instance withheld ${filtered} matching row(s) it counted (row-level ACLs or data filters): X-Total-Count includes rows this user cannot read.`
      : "";
  if (capped) {
    const note =
      info.truncatedReason === "scan_limit"
        ? `Stopped after scanning ${String(returned + filtered)} row positions: the instance withheld most matching rows (row-level ACLs), so ${returned} of ${total ?? "more"} counted records were read. Narrow the query to rows this user can read.${withheld}`
        : `Stopped at the SN_MAX_RECORDS cap: ${returned} of ${total ?? "more"} matching records. Narrow the query or raise SN_MAX_RECORDS to read the rest.${withheld}`;
    return {
      truncated: true as const,
      note,
      ...(filtered > 0 ? { filtered } : {}),
    };
  }
  if (filtered > 0) {
    return {
      filtered,
      note: `Complete read of the rows this user can see: ${returned} returned.${withheld}`,
    };
  }
  return {};
}

/**
 * Where a paged read started (`offset`), so a size-truncated page can say
 * where the next call should continue (N-40). Left out for a `fetchAll` read,
 * whose rows do not follow the offset order.
 */
export interface QueryPaging {
  offset: number;
}

/** Keep the largest complete prefix that fits, including its paging note. */
function fittingPage(
  count: number,
  max: number,
  render: (kept: number) => string,
): string {
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (render(mid).length <= max) lo = mid;
    else hi = mid - 1;
  }
  return render(lo);
}

/**
 * N-40: cap a tabular read by whole records before the generic cap can
 * shorten columns or individual cells. Only offset pages can resume by
 * position. A fetchAll read can follow a keyset cursor instead.
 */
export function okTabularQueryResult(
  data: Record<string, unknown> &
    ({ rows: unknown[] } | { rows: number; content: string }),
  paging?: QueryPaging,
): ToolResult {
  const full = stringify(safe(data));
  const max = getMaxResultChars();
  const count = typeof data.rows === "number" ? data.rows : data.rows.length;
  if (full.length <= max || !count) {
    return { content: [{ type: "text", text: full }] };
  }
  const csv = typeof data.content === "string" ? data.content : undefined;
  const ends = csv === undefined ? [] : csvRowEnds(csv);
  const prior = typeof data.note === "string" ? `${data.note} ` : "";
  const text = fittingPage(count, max, (kept) => {
    const next = paging ? paging.offset + kept : undefined;
    const resume = next === undefined ? "" : `, continue with offset:${next}`;
    return stringify(
      safe({
        ...data,
        rows: Array.isArray(data.rows) ? data.rows.slice(0, kept) : kept,
        ...(csv === undefined ? {} : { content: csv.slice(0, ends[kept]) }),
        returned: kept,
        truncated: true,
        ...(next === undefined ? {} : { next_offset: next }),
        note: `${prior}Result too large (${full.length} chars > ${max}); kept ${csv === undefined ? "rows" : "content"}: ${kept} of ${count} rows. Narrow the request (filters, fields, limit)${resume} or pass format:"file" to write the full result to a file under SN_DOCS_DIR.`,
      }),
    );
  });
  return { content: [{ type: "text", text }] };
}

export function okQueryResult(
  records: SnRecord[],
  total?: number,
  capped?: boolean,
  info?: QueryCompleteness,
  extra: Record<string, unknown> = {},
  paging?: QueryPaging,
): ToolResult {
  // DF-5: mask sensitive values before anything is serialised for the model.
  const redaction = redactRecords(records);
  records = redaction.records;
  const maxChars = getMaxResultChars();
  const meta = {
    ...(total === undefined ? {} : { total }),
    ...(redaction.redacted > 0 ? { redacted: redaction.redacted } : {}),
  };
  const capInfo = queryCompleteness(records.length, total, capped, info);
  const fullText = stringify({
    count: records.length,
    ...meta,
    ...capInfo,
    ...extra,
    records,
  });
  if (fullText.length <= maxChars) {
    return { content: [{ type: "text", text: fullText }] };
  }

  // N-61: binary search on the row count keeps the most rows that fit (the
  // old halving loop could keep half as many as fit).
  // N-40: a paged read continues right after the kept rows. If the instance
  // withheld rows inside the page, this offset is at or before the true
  // position, so the next page may repeat a row but never skips one.
  const truncatedText = (kept: number): string =>
    stringify({
      count: records.length,
      ...meta,
      returned: kept,
      truncated: true,
      ...extra,
      ...(paging ? { next_offset: paging.offset + kept } : {}),
      note: `Result too large (${fullText.length} chars > ${maxChars}). Showing the first ${kept} of ${records.length} records.${capped ? (info?.truncatedReason === "scan_limit" ? " The full set was itself partial (scan limit reached)." : " The full set was itself capped at SN_MAX_RECORDS.") : ""} Narrow the query, select fewer fields, or lower the limit${paging ? `, continue with offset:${paging.offset + kept}` : ""} — or pass format:"file" to write the full result to a file under SN_DOCS_DIR.`,
      records: records.slice(0, kept),
    });
  const text = fittingPage(records.length, maxChars, truncatedText);
  if (text.length <= maxChars) {
    return { content: [{ type: "text", text }] };
  }

  // Even the envelope does not fit: keep the shape, with an empty record set.
  return ok({
    count: records.length,
    ...meta,
    returned: 0,
    truncated: true,
    ...extra,
    ...(paging ? { next_offset: paging.offset } : {}),
    note: 'Result too large to display. Narrow the query or select fewer fields — or pass format:"file" to write the full result to a file under SN_DOCS_DIR.',
    records: [],
  });
}
