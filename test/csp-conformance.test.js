// N-165 — the CSP 0.19.0 conformance corpus (test/fixtures/csp, copied from
// the specification repository, Apache-2.0) run against the client's own
// operations. Every case of every suite copied here runs; none is skipped.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { baselineEnv } from "./helpers.js";
import {
  canonicalDigest,
  canonicalJson,
  decodeUtf8,
  parseStrictJson,
} from "../build/api/csp-json.js";
import {
  encodeCraftDocument,
  parseYamlMapping,
} from "../build/api/csp-yaml.js";
import {
  acceptIndex,
  validateIndex,
  validateMetadata,
  verifyRevision,
} from "../build/api/csp-model.js";

baselineEnv();

const ROOT = join(import.meta.dirname, "fixtures", "csp");
const CASES = join(ROOT, "cases");

function bytesOf(input) {
  if (input.source !== undefined) return readFileSync(join(ROOT, input.source));
  return Buffer.from(input.hex.split(" ").map((h) => parseInt(h, 16)));
}

function filesOf(files) {
  return new Map(
    files.map((f) => [
      f.path,
      { bytes: bytesOf(f.bytes), executable: f.executable },
    ]),
  );
}

/** Each operation: run the case and throw when the input is invalid. */
const OPERATIONS = {
  canonical_json: ({ value, expected_serialization }) => {
    const out = canonicalJson(value);
    if (expected_serialization) {
      assert.equal(out, bytesOf(expected_serialization).toString("utf8"));
    }
  },
  index_digest: ({
    store,
    id,
    index,
    expected_serialization,
    expected_digest,
  }) => {
    validateIndex(index, id, store);
    const out = canonicalJson(index);
    if (out !== bytesOf(expected_serialization).toString("utf8")) {
      throw new Error("serialization differs");
    }
    if (canonicalDigest(index) !== expected_digest)
      throw new Error("digest differs");
  },
  canonical_craft_document: ({ metadata, body, expected_serialization }) => {
    assert.equal(
      encodeCraftDocument(metadata, body),
      bytesOf(expected_serialization).toString("utf8"),
    );
  },
  parse_object: ({ encoding, bytes, limit }) => {
    const raw = bytesOf(bytes);
    if (encoding === "json") parseStrictJson(raw, limit, "input");
    else parseYamlMapping(decodeUtf8(raw, limit, "input"));
  },
  metadata: ({ bytes }) => {
    validateMetadata(
      parseYamlMapping(decodeUtf8(bytesOf(bytes), 65536, "metadata")),
    );
  },
  revision: ({ files, expected_digest }) => {
    verifyRevision(filesOf(files), expected_digest, true);
  },
  content: ({ files, expected_digest }) => {
    verifyRevision(filesOf(files), expected_digest, false);
  },
  index_history: ({ store, id, entries }) => {
    let accepted;
    for (const entry of entries) {
      accepted = acceptIndex(accepted, validateIndex(entry, id, store));
    }
  },
};

const suites = readdirSync(CASES)
  .filter((f) => f.endsWith(".json"))
  .sort();

test("CSP conformance: every copied suite has a supported format and operation", () => {
  assert.ok(suites.length >= 9);
  for (const file of suites) {
    const suite = JSON.parse(readFileSync(join(CASES, file), "utf8"));
    assert.equal(suite.format_version, 1, file);
    assert.equal(suite.spec_version, "0.19.0", file);
    assert.ok(OPERATIONS[suite.operation], `${file}: ${suite.operation}`);
  }
});

for (const file of suites) {
  const suite = JSON.parse(readFileSync(join(CASES, file), "utf8"));
  for (const c of suite.tests) {
    test(`CSP conformance ${suite.operation}: ${c.id} (${c.valid ? "valid" : "invalid"})`, () => {
      const run = () => OPERATIONS[suite.operation](c.input);
      if (c.valid) run();
      else assert.throws(run);
    });
  }
}
