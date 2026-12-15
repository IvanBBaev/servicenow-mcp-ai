import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readString } from "../core/settings-manifest.js";
import { ServiceNowError } from "../core/errors.js";
import { logger } from "../core/logging.js";
import { isPlainObject, parseStrictJson, setMember } from "./csp-json.js";
import type { AcceptedEntry } from "./csp-model.js";

/**
 * N-165 — what the CSP consumer must remember between runs (spec §6.1
 * "Freshness", client-requirements "Adoption and updates"):
 *
 * - the newest Craft index entry accepted per store and Craft, so a store
 *   that rolls an entry back (or rewrites publication facts) is a store
 *   fault, and known revocations stay enforced;
 * - the user's audit verdicts, each bound to the one revision digest the
 *   user approved and never reused for another digest.
 *
 * One JSON file, written atomically with mode 0600: `SN_CSP_STATE_FILE`, by
 * default `servicenow-mcp-ai/csp-state.json` in the XDG config directory.
 */

export interface AuditVerdict {
  store: string;
  craft: string;
  name: string;
  verdict: "pass";
  at: string;
  /** How the verdict was given: the user through an elicitation prompt. */
  by: "user";
}

interface StateFile {
  v: 1;
  /** store URI → Craft ID → accepted entry. */
  accepted: Record<string, Record<string, AcceptedEntry>>;
  /** revision digest → the user's verdict. */
  audits: Record<string, AuditVerdict>;
}

const STATE_MAX_BYTES = 16 * 1024 * 1024;

export function cspStatePath(): string {
  const explicit = readString("SN_CSP_STATE_FILE");
  if (explicit) return resolve(explicit);
  const base = readString("XDG_CONFIG_HOME") ?? join(homedir(), ".config");
  return join(base, "servicenow-mcp-ai", "csp-state.json");
}

function empty(): StateFile {
  return { v: 1, accepted: {}, audits: {} };
}

function load(): StateFile {
  let bytes: Buffer;
  try {
    bytes = readFileSync(cspStatePath());
  } catch {
    // swallowed: no state file yet is a fresh consumer state
    return empty();
  }
  let raw: Record<string, unknown> | undefined;
  try {
    raw = parseStrictJson(bytes, STATE_MAX_BYTES, "csp-state.json");
  } catch {
    // swallowed: reported (fail closed) by the layout check below
    raw = undefined;
  }
  if (
    raw?.v !== 1 ||
    !isPlainObject(raw.accepted) ||
    !isPlainObject(raw.audits)
  ) {
    // Fail closed: starting over would forget accepted entries and known
    // revocations, and overwriting the file would make that permanent.
    logger.warn("CSP state file unreadable", { path: cspStatePath() });
    throw new ServiceNowError(
      `The CSP state file ${cspStatePath()} is unreadable.`,
      undefined,
      undefined,
      {
        code: "CRAFT_INVALID",
        hint: "Restore it from a backup, or delete it to start over (previous audits and accepted index entries are then forgotten).",
      },
    );
  }
  return raw as unknown as StateFile;
}

function save(state: StateFile): void {
  const path = cspStatePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function acceptedEntry(
  store: string,
  craft: string,
): AcceptedEntry | undefined {
  return load().accepted[store]?.[craft];
}

export function recordAccepted(
  store: string,
  craft: string,
  entry: AcceptedEntry,
): void {
  const state = load();
  const current = state.accepted[store];
  if (current?.[craft]?.digest === entry.digest) return;
  const forStore = current ?? {};
  setMember(forStore, craft, entry);
  setMember(state.accepted, store, forStore);
  save(state);
}

export function auditVerdict(digest: string): AuditVerdict | undefined {
  const verdict = load().audits[digest];
  return verdict?.verdict === "pass" ? verdict : undefined;
}

export function recordAudit(digest: string, verdict: AuditVerdict): void {
  const state = load();
  setMember(state.audits, digest, verdict);
  save(state);
}
