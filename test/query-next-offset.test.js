// N-40 — a paged query_table read names the offset of the next page
// (`next_offset`) while the instance has more rows, and a page cut by
// SN_MAX_RESULT_CHARS names the offset right after the rows it kept.
import test from "node:test";
import assert from "node:assert/strict";

import { runSpec } from "../build/mcp/define.js";
import { ALL_TOOLS } from "../build/mcp/registry.js";
import {
  baselineEnv,
  freshRuntime,
  jsonResponse,
  withEnv,
  withFetch,
} from "./helpers.js";

baselineEnv();

const queryTable = ALL_TOOLS.find((s) => s.name === "servicenow_query_table");

/** An incident table of `total` rows answering offset/limit like the Table API. */
function instance(total, seen = []) {
  return (url) => {
    const u = new URL(url);
    seen.push(u);
    const offset = Number(u.searchParams.get("sysparm_offset") ?? 0);
    const limit = Number(u.searchParams.get("sysparm_limit") ?? 10);
    const rows = [];
    for (let i = offset; i < Math.min(total, offset + limit); i++) {
      rows.push({ sys_id: String(i).padStart(32, "0"), number: `INC${i}` });
    }
    const counted = u.searchParams.get("sysparm_no_count") !== "true";
    return jsonResponse(
      200,
      { result: rows },
      counted ? { "X-Total-Count": String(total) } : {},
    );
  };
}

async function call(args, total, env = {}) {
  freshRuntime();
  const seen = [];
  const res = await withEnv(env, () =>
    withFetch(instance(total, seen), () => runSpec(queryTable, args)),
  );
  assert.ok(!res.isError, res.content[0].text);
  return { body: JSON.parse(res.content[0].text), seen };
}

test("N-40: next_offset is offset + limit while the instance has more", async () => {
  const { body, seen } = await call(
    { table: "incident", limit: 5, offset: 10 },
    30,
  );
  assert.equal(seen[0].searchParams.get("sysparm_offset"), "10");
  assert.equal(body.count, 5);
  assert.equal(body.total, 30);
  assert.equal(body.next_offset, 15);
});

test("N-40: no next_offset on the last page or a fetchAll read", async () => {
  const last = await call({ table: "incident", limit: 5, offset: 25 }, 30);
  assert.equal(last.body.count, 5);
  assert.equal("next_offset" in last.body, false);

  const short = await call({ table: "incident", limit: 10 }, 3);
  assert.equal("next_offset" in short.body, false);

  const all = await call({ table: "incident", fetchAll: true }, 12);
  assert.equal(all.body.count, 12);
  assert.equal("next_offset" in all.body, false);
});

test("N-40: without a count, only a full page names the next offset", async () => {
  const full = await call({ table: "incident", limit: 5, noCount: true }, 30);
  assert.equal(full.body.total, undefined);
  assert.equal(full.body.next_offset, 5);

  const partial = await call(
    { table: "incident", limit: 5, offset: 28, noCount: true },
    30,
  );
  assert.equal(partial.body.count, 2);
  assert.equal("next_offset" in partial.body, false);
});

test("N-40: a size-truncated page continues right after the kept rows", async () => {
  const { body } = await call(
    { table: "incident", limit: 20, offset: 40 },
    100,
    {
      SN_MAX_RESULT_CHARS: "900",
      SN_OVERSIZE_TO_FILE: "false",
    },
  );
  assert.equal(body.truncated, true);
  assert.ok(body.returned > 0 && body.returned < 20, String(body.returned));
  assert.equal(body.next_offset, 40 + body.returned);
  assert.match(
    body.note,
    new RegExp(`continue with offset:${40 + body.returned}`),
  );
});

test("N-40: next_offset rides along in the csv and table formats", async () => {
  const csv = await call({ table: "incident", limit: 5, format: "csv" }, 30);
  assert.equal(csv.body.format, "csv");
  assert.equal(csv.body.next_offset, 5);

  const table = await call(
    { table: "incident", limit: 5, format: "table" },
    30,
  );
  assert.deepEqual(table.body.columns, ["sys_id", "number"]);
  assert.equal(table.body.next_offset, 5);
});

test("N-40: a capped noCount CSV resumes by record across quoted newlines", async () => {
  freshRuntime();
  const result = Array.from({ length: 60 }, (_, i) => ({
    short_description: `Line ${i}\n"second"`,
  }));
  const res = await withEnv({ SN_MAX_RESULT_CHARS: "900" }, () =>
    withFetch(
      () => jsonResponse(200, { result }),
      () =>
        runSpec(queryTable, {
          table: "incident",
          format: "csv",
          noCount: true,
          offset: 7,
          limit: result.length,
        }),
    ),
  );
  assert.ok(!res.isError, res.content[0].text);
  const body = JSON.parse(res.content[0].text);
  assert.ok(body.returned > 0 && body.returned < result.length);
  assert.equal(body.next_offset, 7 + body.returned);
  const records = result
    .slice(0, body.returned)
    .map((_, i) => `"Line ${i}\n""second"""`);
  assert.equal(
    body.content,
    ["\uFEFFshort_description", ...records].join("\n"),
  );
});

for (const format of ["csv", "table"]) {
  test(`N-40: a capped fetchAll ${format} keeps complete rows without an offset`, async () => {
    const { body } = await call(
      { table: "incident", format, fetchAll: true },
      60,
      { SN_MAX_RESULT_CHARS: "900" },
    );
    assert.equal(body.truncated, true);
    assert.equal(body.total, 60);
    assert.ok(body.returned > 0 && body.returned < 60);
    assert.ok(JSON.stringify(body).length <= 900);
    assert.equal("next_offset" in body, false);
    assert.doesNotMatch(body.note, /offset:/);
    const expected = Array.from({ length: body.returned }, (_, i) => [
      String(i).padStart(32, "0"),
      `INC${i}`,
    ]);
    if (format === "csv") {
      assert.equal(body.rows, expected.length);
      assert.deepEqual(body.content.split("\n"), [
        "\uFEFFsys_id,number",
        ...expected.map((row) => row.join(",")),
      ]);
    } else {
      assert.deepEqual(body.columns, ["sys_id", "number"]);
      assert.deepEqual(body.rows, expected);
    }
  });

  test(`N-40: a capped ${format} page resumes at its first omitted row`, async () => {
    const args = { table: "incident", limit: 30, offset: 40, format };
    for (const total of [70, 100]) {
      const { body } = await call(args, total, {
        SN_MAX_RESULT_CHARS: "900",
      });
      assert.equal(body.truncated, true);
      assert.ok(JSON.stringify(body).length <= 900);
      const kept =
        format === "csv"
          ? body.content.split("\n").length - 1
          : body.rows.length;
      assert.ok(kept > 0 && kept < args.limit);
      if (format === "csv") assert.equal(body.rows, kept);
      assert.equal(body.returned, kept);
      assert.equal(body.next_offset, args.offset + kept);
      assert.match(
        body.note,
        new RegExp(`continue with offset:${args.offset + kept}`),
      );
      const next = await call(
        { ...args, offset: body.next_offset, limit: 1 },
        total,
      );
      const first =
        format === "csv"
          ? next.body.content.split("\n")[1].split(",")[1]
          : next.body.rows[0][1];
      assert.equal(first, `INC${args.offset + kept}`);
    }
  });

  test(`N-40: an oversized first ${format} row does not advance the page`, async () => {
    freshRuntime();
    const result = [{ short_description: "x".repeat(2000) }];
    const res = await withEnv({ SN_MAX_RESULT_CHARS: "900" }, () =>
      withFetch(
        () => jsonResponse(200, { result }, { "X-Total-Count": "55" }),
        () =>
          runSpec(queryTable, {
            table: "incident",
            format,
            limit: 1,
            offset: 40,
          }),
      ),
    );
    assert.ok(!res.isError, res.content[0].text);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.returned, 0);
    assert.equal(body.next_offset, 40);
    if (format === "csv") assert.equal(body.content, "\uFEFFshort_description");
    else {
      assert.deepEqual(body.columns, ["short_description"]);
      assert.deepEqual(body.rows, []);
    }
  });
}

test("N-40: an oversized first fetchAll row never becomes a partial table row", async () => {
  freshRuntime();
  const result = [{ short_description: "x".repeat(2000), number: "INC0" }];
  const res = await withEnv({ SN_MAX_RESULT_CHARS: "900" }, () =>
    withFetch(
      () => jsonResponse(200, { result }, { "X-Total-Count": "1" }),
      () =>
        runSpec(queryTable, {
          table: "incident",
          format: "table",
          fetchAll: true,
        }),
    ),
  );
  assert.ok(!res.isError, res.content[0].text);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.truncated, true);
  assert.equal(body.returned, 0);
  assert.deepEqual(body.columns, ["short_description", "number"]);
  assert.deepEqual(body.rows, []);
  assert.equal("next_offset" in body, false);
  assert.match(body.note, /rows: 0 of 1 rows/);
  assert.doesNotMatch(body.note, /offset:/);
});
