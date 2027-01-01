import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  docsList,
  docsManifest,
  docsRead,
  docsSearch,
  docsWrite,
} from "../build/api/docs.js";
import { ServiceNowError } from "../build/core/errors.js";
import { baselineEnv } from "./helpers.js";

// Each test file runs in its own process, so a per-file temp docs dir is safe.
const DOCS_DIR = path.join(os.tmpdir(), `servicenow-mcp-docs-${process.pid}`);
process.env.SN_DOCS_DIR = DOCS_DIR;
baselineEnv();

test.before(async () => {
  await fs.rm(DOCS_DIR, { recursive: true, force: true });
});

test.after(async () => {
  await fs.rm(DOCS_DIR, { recursive: true, force: true });
});

test("docsWrite creates a file and regenerates index.md", async () => {
  const result = await docsWrite("tables/incident.md", "# Incident\n\nNotes.");
  assert.equal(result.path, "tables/incident.md");
  assert.ok(result.bytes > 0);

  const onDisk = await fs.readFile(
    path.join(DOCS_DIR, "tables", "incident.md"),
    "utf8",
  );
  assert.match(onDisk, /# Incident/);

  const index = await fs.readFile(path.join(DOCS_DIR, "index.md"), "utf8");
  assert.match(index, /\[tables\/incident\.md\]\(tables\/incident\.md\)/);
});

test("index links preserve literal paths and labels", async () => {
  const file = "Team #1/雪] (100%20).md";
  await docsWrite(file, "# Notes");

  const index = await fs.readFile(path.join(DOCS_DIR, "index.md"), "utf8");
  const label = "Team #1/雪\\] (100%20).md";
  const target = "Team%20%231/%E9%9B%AA%5D%20%28100%2520%29.md";
  assert.ok(index.includes(`- [${label}](${target}) — Notes`));
  const entries = await docsManifest();
  assert.ok(entries.some((entry) => entry.path === file));
  assert.equal((await docsRead(file)).content, "# Notes");
});

test("the manifest links generated JSON siblings with mixed-case extensions", async () => {
  const dir = path.join(DOCS_DIR, "companions");
  await fs.mkdir(dir, { recursive: true });
  const generated = JSON.stringify({ sn_generated: true });
  await fs.writeFile(path.join(dir, "table.JsOn"), generated);
  await fs.writeFile(path.join(dir, "Other.JSON"), generated);
  await fs.writeFile(path.join(dir, "export.JSON"), "{}");
  await docsWrite("companions/table.MD", "# Table");
  await docsWrite("companions/other.md", "# Other");
  await docsWrite("companions/export.md", "# Export");

  const files = new Map((await docsManifest()).map((e) => [e.path, e]));
  const sibling = files.get("companions/table.MD").companion;
  assert.equal(sibling, "companions/table.JsOn");
  assert.equal((await docsRead(sibling)).content, generated);
  assert.equal(files.get(sibling).companion, undefined);
  assert.equal(files.get("companions/other.md").companion, undefined);
  assert.equal(files.get("companions/export.md").companion, undefined);
  assert.equal(files.has("companions/export.JSON"), false);
});

test("docsRead returns written content", async () => {
  await docsWrite("notes.md", "hello world");
  const { content } = await docsRead("notes.md");
  assert.equal(content, "hello world");
});

test("docsList enumerates markdown files", async () => {
  await docsWrite("a.md", "a");
  await docsWrite("sub/b.md", "b");
  const { files } = await docsList();
  assert.ok(files.includes("a.md"));
  assert.ok(files.includes("sub/b.md"));
});

test("docsSearch finds a substring with a line number", async () => {
  await docsWrite("search.md", "line one\nfind me here\nline three");
  const { matches } = await docsSearch("find me");
  const match = matches.find((m) => m.path === "search.md");
  assert.ok(match);
  assert.equal(match.line, 2);
  assert.match(match.snippet, /find me/);
});

test("docsSearch shows the literal hit in long Unicode lines", async () => {
  const file = "long-lines.md";
  const hit = "Go.[x]";
  const lines = [
    "  " + "İ".repeat(250) + hit + "z".repeat(400),
    "a".repeat(300) + hit,
    hit + "b".repeat(193) + "📄",
    "📄".repeat(150) + hit + "c".repeat(300),
  ];
  await docsWrite(file, lines.join("\n"));
  const { matches } = await docsSearch("go.[X]");
  const results = matches.filter((m) => m.path === file);
  assert.deepEqual(
    results.map((m) => m.line),
    [1, 2, 3, 4],
  );
  for (const { line, snippet } of results) {
    assert.ok(snippet.includes(hit));
    assert.ok(lines[line - 1].includes(snippet));
    assert.ok(snippet.length <= 200);
    assert.equal(Buffer.from(snippet).toString(), snippet);
  }
});

test("docsRead rejects path traversal", async () => {
  await assert.rejects(
    () => docsRead("../escape.md"),
    (err) => {
      assert.ok(err instanceof ServiceNowError);
      assert.equal(err.status, 400);
      return true;
    },
  );
});

test("docsWrite rejects a non-markdown extension", async () => {
  await assert.rejects(
    () => docsWrite("evil.sh", "rm -rf"),
    (err) => {
      assert.ok(err instanceof ServiceNowError);
      assert.equal(err.status, 400);
      return true;
    },
  );
});

test("docsRead reports a missing document as 404", async () => {
  await assert.rejects(
    () => docsRead("does-not-exist.md"),
    (err) => {
      assert.ok(err instanceof ServiceNowError);
      assert.equal(err.status, 404);
      return true;
    },
  );
});

test("a whitespace-only document path is rejected as a 400 (QA-15)", async () => {
  for (const bad of ["   ", "\t", ""]) {
    await assert.rejects(
      () => docsRead(bad),
      (err) =>
        err instanceof ServiceNowError &&
        err.status === 400 &&
        /document path is required/.test(err.message),
    );
  }
});

test("indented code cannot open or close a Markdown fence", async () => {
  const file = "indented-code.md";
  await docsWrite(
    file,
    [
      "    ```example",
      "",
      "# Guide",
      "",
      "\t~~~example",
      "",
      "## Start",
      "   ~~~text",
      "    ~~~",
      "# First indent-hit",
      "\t~~~",
      "# Second indent-hit",
      "   ~~~",
      "## End",
      "Last indent-hit",
    ].join("\n"),
  );
  const entry = (await docsManifest()).find((e) => e.path === file);
  assert.equal(entry.title, "Guide");
  assert.deepEqual(entry.headings, ["Guide", "Start", "End"]);
  const { matches } = await docsSearch("indent-hit");
  assert.deepEqual(
    matches.filter((m) => m.path === file).map((m) => m.heading),
    ["Start", "Start", "End"],
  );
});

test("concurrent docsWrite calls all land in index.md (DEV-3)", async () => {
  // Without serialized regeneration, an interleaved walk() drops some of these
  // entries; serialization guarantees the last rebuild sees every file.
  const names = Array.from({ length: 12 }, (_, i) => `concurrent/doc-${i}.md`);
  await Promise.all(names.map((n) => docsWrite(n, `# ${n}\n`)));
  const index = await fs.readFile(path.join(DOCS_DIR, "index.md"), "utf8");
  for (const n of names) {
    assert.match(
      index,
      new RegExp(`\\[${n}\\]\\(${n}\\)`),
      `index must list ${n}`,
    );
  }
});
