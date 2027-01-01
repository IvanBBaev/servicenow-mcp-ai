// P-4 — SDK release tracking (scripts/sdk-drift.mjs). Every test runs on
// fixtures: the network is injected (or `fetch` is stubbed), so the drift
// check never touches npm or the docs site from `npm run check`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DIST_TAGS_URL,
  GUIDE_COVERAGE,
  LLMS_URL,
  compareVersions,
  computeDrift,
  httpGet,
  main,
  parseLlmsApis,
  parseLlmsGuides,
  renderMarkdown,
  runDrift,
  toolsToReview,
} from "../scripts/sdk-drift.mjs";
import { resolveArtifactTypes } from "../build/api/artifact-snapshot.js";
import { writableArtifactType } from "../build/api/upsert-artifact.js";
import * as liveRegistry from "../build/core/artifacts/registry.js";
import { baselineEnv, jsonResponse, withFetch } from "./helpers.js";

baselineEnv();

const here = import.meta.dirname;
const LLMS = readFileSync(path.join(here, "fixtures", "sdk-llms.txt"), "utf8");
const NEXT_TAGS = { latest: "4.12.2", next: "4.13.0" };
// The fixtures model the 4.12.2 baseline with 4.13.0 on `next`, so the drift
// tests run against that snapshot of the registry: DatabaseView back on the
// next-only list and the 4.13 Interceptor type not yet registered.
const SDK_413 = ["DatabaseView", "Interceptor"];
const registry = {
  SDK_BASELINE: "4.12.2",
  SDK_APIS: liveRegistry.SDK_APIS.filter((a) => !SDK_413.includes(a)),
  SDK_NEXT_APIS: ["DatabaseView"],
  ARTIFACT_TYPES: liveRegistry.ARTIFACT_TYPES.filter(
    (t) => t.sdkApi !== "Interceptor",
  ),
};

const fixtureDeps = (distTags = NEXT_TAGS, llmsText = LLMS) => ({
  fetchJson: async (url) => {
    assert.equal(url, DIST_TAGS_URL);
    return distTags;
  },
  fetchText: async (url) => {
    assert.equal(url, LLMS_URL);
    return llmsText;
  },
  registry,
});

const base = (over = {}) => ({
  baseline: registry.SDK_BASELINE,
  sdkApis: [...registry.SDK_APIS],
  nextApis: [...registry.SDK_NEXT_APIS],
  types: registry.ARTIFACT_TYPES,
  distTags: NEXT_TAGS,
  llmsText: LLMS,
  ...over,
});

test("acceptance: the 4.13.0 next tag reports DatabaseView as a known verified type", async () => {
  const report = await runDrift(fixtureDeps());
  assert.equal(report.baseline, "4.12.2");
  assert.deepEqual(report.versions.latest, {
    version: "4.12.2",
    status: "same",
    newMajor: false,
  });
  assert.equal(report.versions.next.status, "newer");
  const dbView = report.nextOnly.find((n) => n.api === "DatabaseView");
  assert.ok(dbView, "DatabaseView is a known next-only API");
  assert.equal(dbView.known, true);
  assert.deepEqual(dbView.descriptors, [
    { type: "database_view", verified: true, generate: false },
  ]);
  assert.equal(dbView.inDocs, false);
  assert.ok(report.findings.some((f) => /npm next is 4\.13\.0/.test(f)));
  // Every docs page maps to a registry API; the two include APIs have none.
  assert.deepEqual(report.docs.newInDocs, []);
  assert.deepEqual(report.docs.missingFromDocs, ["JsInclude", "CssInclude"]);
  assert.equal(report.drift, true);
  const md = renderMarkdown(report, new Date("2026-09-24T00:00:00Z"));
  assert.match(md, /^# SDK drift tracking/);
  assert.match(md, /on 2026-09-24\. Baseline: \*\*4\.12\.2\*\*/);
  assert.match(md, /\| next \| 4\.13\.0 \| newer \|/);
  assert.match(
    md,
    /- DatabaseView: `database_view` \(verified:true\); not listed/,
  );
});

test("parseLlmsApis reads only the API Reference section, drops helpers and sub-APIs", () => {
  const apis = parseLlmsApis(LLMS);
  const slugs = apis.map((a) => a.slug);
  assert.ok(slugs.includes("acl"));
  assert.ok(slugs.includes("riskassessment"));
  assert.ok(slugs.includes("playbook"));
  assert.ok(slugs.includes("custom-action"));
  for (const helper of ["action", "trigger", "flow-stages", "wfa"]) {
    assert.ok(!slugs.includes(helper), `${helper} is a helper page`);
  }
  assert.ok(!apis.some((a) => /\/(columns|variables)\//.test(a.path)));
  assert.ok(!slugs.includes("table-guide"), "guides are parsed separately");
  assert.ok(!slugs.includes("now-config"), "the next section ends the scan");
  assert.equal(parseLlmsApis("# nothing here"), null);
  assert.deepEqual(
    parseLlmsApis(
      [
        "## API Reference",
        "prose line",
        "- [broken](not-a-url)",
        "* [Foo-API](https://x.test/api/foo-api)",
      ].join("\n"),
    ),
    [{ slug: "foo", path: "/api/foo-api" }],
  );
});

test("SDK pages ignore fenced examples and respect section boundaries", () => {
  const example = "- [Example](https://x.test/example)";
  const text = [
    "````markdown",
    "## API Reference",
    "```",
    example,
    "````",
    "  ## API Reference ##",
    "~~~",
    "## Guides",
    example,
    "    ~~~",
    example,
    "~~~~",
    "### Core",
    "- [Table-API](https://x.test/api/table)",
    " ## Guides",
    "- [Table-Guide](https://x.test/guides/table)",
    "# Appendix",
    example,
  ].join("\r\n");
  assert.deepEqual(parseLlmsApis(text), [
    { slug: "table", path: "/api/table" },
  ]);
  assert.deepEqual(parseLlmsGuides(text), [
    { slug: "table-guide", path: "/guides/table" },
  ]);
  assert.equal(parseLlmsGuides("~~~\n## Guides\n" + example), null);
});

test("indented SDK examples cannot conceal an absent API or guide", () => {
  const report = computeDrift({
    baseline: "4.13.6",
    distTags: { latest: "4.13.6" },
    sdkApis: ["Table", "JsInclude"],
    types: liveRegistry.ARTIFACT_TYPES,
    guideCoverage: { "table-guide": [], "include-guide": [] },
    llmsText: [
      "## API Reference",
      "",
      "    - [JsInclude-API](https://x.test/api/jsinclude)",
      "\t* [Example-API](https://x.test/api/example)",
      "",
      "   - [Table-API](https://x.test/api/table)",
      "## Guides",
      "",
      "  \t- [Include-Guide](https://x.test/guides/include)",
      "",
      "* [Table-Guide](https://x.test/guides/table)",
    ].join("\r\n"),
  });
  assert.equal(report.docs.listed, 1);
  assert.deepEqual(report.docs.matched, ["Table"]);
  assert.deepEqual(report.docs.missingFromDocs, ["JsInclude"]);
  assert.equal(report.guides.listed, 1);
  assert.deepEqual(report.guides.missingGuides, ["include-guide"]);
  assert.deepEqual(
    report.toolReview.map((row) => row.api),
    ["JsInclude"],
  );
  assert.match(renderMarkdown(report), /JsInclude.*sp_js_include/);
});

test("nested SDK fences hide sample pages and headings only inside the list", () => {
  for (const opening of [
    ["- Core", "", "    ~~~md"],
    ["- Core", "\t~~~md"],
    ["- ~~~md"],
  ]) {
    const text = [
      "## API Reference",
      ...opening,
      "    - [Fake-API](https://x.test/api/fake)",
      "  ## Guides",
      "    - [Sample](https://x.test/sample)",
      "    ~~~",
      "    - [Table-API](https://x.test/api/table)",
      "## Guides",
      "1. Snippets",
      "    ```md",
      "    - [Example](https://x.test/example)",
      "- [Real](https://x.test/guide)",
    ].join("\n");
    assert.deepEqual(parseLlmsApis(text), [
      { slug: "table", path: "/api/table" },
    ]);
    assert.deepEqual(parseLlmsGuides(text), [{ slug: "real", path: "/guide" }]);
  }
});

test("nested headings cannot start or end an SDK index section", () => {
  const text = [
    "1. Examples",
    "   ## API Reference",
    "   - [Sample-API](https://x.test/api/sample)",
    "## API Reference",
    "- Core",
    "  ## Guides",
    "  - [Table-API](https://x.test/api/table)",
    " ## Guides",
    "- [Real](https://x.test/guide)",
  ].join("\n");
  assert.deepEqual(parseLlmsApis(text), [
    { slug: "table", path: "/api/table" },
  ]);
  assert.deepEqual(parseLlmsGuides(text), [{ slug: "real", path: "/guide" }]);
});

test("an SDK index can nest real pages under list groups", () => {
  const text = [
    "## Guides",
    "- Core",
    "",
    "      - [Example](https://x.test/example)",
    "",
    "    - [First](https://x.test/first)",
    "\t- [Second](https://x.test/second)",
    "1. More",
    "    * [Third](https://x.test/third)",
    "### Appendix",
    "",
    "    - [Example](https://x.test/example)",
  ].join("\n");
  assert.deepEqual(parseLlmsGuides(text), [
    { slug: "first", path: "/first" },
    { slug: "second", path: "/second" },
    { slug: "third", path: "/third" },
  ]);
});

test("SDK page matches use the same markers as nested list groups", () => {
  const report = computeDrift({
    baseline: "4.13.6",
    distTags: { latest: "4.13.6" },
    sdkApis: ["Table", "JsInclude", "CssInclude"],
    guideCoverage: { "table-guide": [], "include-guide": [] },
    llmsText: [
      "## API Reference",
      "+ [Table-API](https://x.test/api/table)",
      "1. Includes",
      "    1) [JsInclude-API](https://x.test/api/jsinclude)",
      "    2)\t[CssInclude-API](https://x.test/api/cssinclude)",
      "## Guides",
      "1. [Table-Guide](https://x.test/guides/table)",
      "   +    [Include-Guide](https://x.test/guides/include)",
    ].join("\n"),
  });
  assert.deepEqual(report.docs.matched, ["CssInclude", "JsInclude", "Table"]);
  assert.equal(report.guides.mapped, 2);
  assert.deepEqual(report.toolReview, []);
  assert.equal(report.drift, false);
});

test("code after a marker and prose cannot hide missing SDK pages", () => {
  const report = computeDrift({
    baseline: "4.13.6",
    distTags: { latest: "4.13.6" },
    sdkApis: ["Table", "JsInclude"],
    types: liveRegistry.ARTIFACT_TYPES,
    guideCoverage: { "table-guide": [] },
    llmsText: [
      "## API Reference",
      "-     [JsInclude-API](https://x.test/api/jsinclude)",
      "      - [Fake-API](https://x.test/api/fake)",
      "-[JsInclude-API](https://x.test/api/jsinclude)",
      "-    [Table-API](https://x.test/api/table)",
      "## Guides",
      "*\t\t[Table-Guide](https://x.test/guides/table)",
    ].join("\n"),
  });
  assert.equal(report.docs.listed, 1);
  assert.deepEqual(report.docs.missingFromDocs, ["JsInclude"]);
  assert.deepEqual(report.guides.missingGuides, ["table-guide"]);
  assert.match(renderMarkdown(report), /JsInclude.*sp_js_include/);
});

test("SDK API and guide indexes count an embedded page once per section", () => {
  const page = "https://x.test/shared";
  const report = computeDrift({
    baseline: "4.13.6",
    distTags: { latest: "4.13.6" },
    sdkApis: [],
    guideCoverage: {},
    llmsText: [
      "## API Reference",
      `- [Widget-API](${page}?embed=true)`,
      `- [widget](${page})`,
      `- [Widget](${page})`,
      "## Guides",
      `- [Widget](${page})`,
      `- [widget](${page}?embed=true)`,
      "- [Widget](https://x.test/other)",
    ].join("\n"),
  });
  assert.equal(report.docs.listed, 1);
  assert.deepEqual(report.docs.newInDocs, [
    { slug: "widget", path: "/shared" },
  ]);
  assert.equal(report.guides.listed, 2);
  assert.deepEqual(report.guides.newGuides, [
    { slug: "widget", path: "/shared" },
    { slug: "widget", path: "/other" },
  ]);
  assert.equal(report.findings.length, 3);
  const md = renderMarkdown(report);
  assert.equal(md.match(/New API page in the docs/g).length, 1);
  assert.equal(md.match(/New guide in the docs/g).length, 2);
});

test("SDK totals count distinct pages matching the same registry API", () => {
  const report = computeDrift({
    baseline: "4.13.6",
    distTags: { latest: "4.13.6" },
    sdkApis: ["Table"],
    guideCoverage: {},
    llmsText: [
      "## API Reference",
      "- [Table-API](https://x.test/api/table)",
      "- [Table](https://x.test/api/table?embed=true)",
      "- [Table](https://x.test/api/other-table)",
      "- [Widget](https://x.test/api/widget)",
    ].join("\n"),
  });
  assert.equal(report.docs.listed, 3);
  assert.deepEqual(report.docs.matched, ["Table"]);
  assert.deepEqual(report.docs.newInDocs, [
    { slug: "widget", path: "/api/widget" },
  ]);
  assert.equal(report.findings.length, 1);
  assert.match(renderMarkdown(report), /Docs index: 3 API pages, 2 matched/);
});

test("SDK page identity preserves query variants, origins, fragments and labels", () => {
  const text = [
    "## Guides",
    "- [Widget](https://x.test/doc?version=a&embed=true&lang=en)",
    "- [Widget](https://x.test/doc?version=a&lang=en)",
    "- [Widget](https://x.test/doc?version=b&lang=en)",
    "- [Widget](https://x.test/doc?version=a&version=b&lang=en)",
    "- [Widget](https://x.test/doc?version=b&version=a&lang=en)",
    "- [Widget](https://x.test/doc?version=a&lang=en&embed=false)",
    "- [Widget](https://x.test/doc?version=a&lang=en#details)",
    "- [Widget](https://y.test/doc?version=a&lang=en)",
    "- [Other](https://x.test/doc?version=a&lang=en)",
  ].join("\n");
  const pages = parseLlmsGuides(text);
  assert.equal(pages.length, 8);
  assert.ok(pages.every((entry) => entry.path === "/doc"));
  assert.equal(pages.at(-1).slug, "other");
});

test("page aliases require a registry target and retain its spelling", () => {
  const input = {
    baseline: "4.12.2",
    distTags: { latest: "4.12.2" },
    guideCoverage: {},
    llmsText: [
      "## API Reference",
      "- [Table-API](https://x.test/table-api)",
      "- [playbook-api](https://x.test/playbook-api)",
      "- [custom-action-api](https://x.test/custom-action-api)",
    ].join("\n"),
  };
  const absent = computeDrift({ ...input, sdkApis: ["Table"] });
  assert.deepEqual(absent.docs.matched, ["Table"]);
  assert.deepEqual(absent.docs.newInDocs, [
    { slug: "playbook", path: "/playbook-api" },
    { slug: "custom-action", path: "/custom-action-api" },
  ]);
  assert.equal(absent.drift, true);
  assert.match(renderMarkdown(absent), /3 API pages, 1 matched/);

  const registered = computeDrift({
    ...input,
    sdkApis: ["Table", "playbookDefinition"],
    nextApis: ["ACTION"],
    types: [{ type: "action", sdkApi: "ACTION", verified: false }],
  });
  assert.deepEqual(registered.docs.matched, [
    "ACTION",
    "Table",
    "playbookDefinition",
  ]);
  assert.deepEqual(registered.docs.newInDocs, []);
  assert.deepEqual(registered.docs.missingFromDocs, []);
  assert.equal(registered.nextOnly[0].inDocs, true);
  assert.match(renderMarkdown(registered), /move it to SDK_APIS/);
});

test("the fixture's guides are all mapped in GUIDE_COVERAGE: no guide drift", () => {
  const guides = parseLlmsGuides(LLMS);
  assert.equal(guides.length, Object.keys(GUIDE_COVERAGE).length);
  assert.ok(guides.some((g) => g.slug === "interceptor-guide"));
  assert.equal(parseLlmsGuides("## API Reference\n"), null);
  const report = computeDrift(base({ distTags: { latest: "4.12.2" } }));
  assert.deepEqual(report.guides, {
    listed: guides.length,
    mapped: guides.length,
    newGuides: [],
    missingGuides: [],
  });
  assert.match(
    renderMarkdown(report),
    new RegExp(`Guides: ${guides.length} pages, ${guides.length} mapped`),
  );
});

test("losing only the Guides heading reports one format change", () => {
  const input = {
    baseline: "4.12.2",
    sdkApis: ["Table"],
    distTags: { latest: "4.12.2" },
    guideCoverage: { "alias-guide": ["SRV-9"] },
    llmsText: [
      "## Guides",
      "- [alias-guide](https://x.test/guides/alias-guide)",
      "## API Reference",
      "- [table-api](https://x.test/api/table-api)",
    ].join("\n"),
  };
  const clean = computeDrift(input);
  assert.equal(clean.drift, false);
  const report = computeDrift({
    ...input,
    llmsText: input.llmsText.replace("## Guides", "## Tutorials"),
  });
  assert.equal(report.drift, true);
  assert.deepEqual(report.docs, clean.docs);
  assert.equal(report.guides, null);
  assert.equal(report.findings.length, 1);
  assert.match(report.findings[0], /no `## Guides` section/);
  const md = renderMarkdown(report);
  assert.match(md, /no `## Guides` section/);
  assert.doesNotMatch(md, /No drift|Mapped guides without a docs page/);
});

test("computeDrift flags an unmapped guide and a mapped guide without a page", () => {
  const report = computeDrift(
    base({
      distTags: { latest: "4.12.2" },
      llmsText: LLMS.replace(
        "- [alias-guide](https://servicenow.github.io/sdk/guides/alias-guide?embed=true)\n",
        "- [widget-guide](https://servicenow.github.io/sdk/guides/widget-guide?embed=true)\n",
      ),
    }),
  );
  assert.equal(report.drift, true);
  assert.deepEqual(report.guides.newGuides, [
    { slug: "widget-guide", path: "/sdk/guides/widget-guide" },
  ]);
  assert.deepEqual(report.guides.missingGuides, ["alias-guide"]);
  assert.ok(
    report.findings.some((f) =>
      /New guide in the docs: `widget-guide`/.test(f),
    ),
  );
  assert.ok(
    report.findings.includes(
      "Mapped guides without a docs page: alias-guide (renamed or removed?).",
    ),
  );
});

test("every GUIDE_COVERAGE row id is a row of SDK-PARITY §4; n/a entries give a reason", () => {
  const parity = readFileSync(
    path.join(here, "..", "project", "SDK-PARITY.md"),
    "utf8",
  );
  const rows = new Set(
    [...parity.matchAll(/^\|\s*([A-Z]+-\d+)\s*\|/gm)].map((m) => m[1]),
  );
  for (const [slug, cover] of Object.entries(GUIDE_COVERAGE)) {
    if (typeof cover === "string") {
      assert.match(cover, /^n\/a: \S/, `${slug} needs a reason`);
      continue;
    }
    assert.ok(cover.length > 0, `${slug} maps to no row`);
    for (const id of cover)
      assert.ok(rows.has(id), `${slug}: ${id} is not a §4 row`);
  }
});

test("compareVersions orders numerically and puts pre-releases first", () => {
  assert.equal(compareVersions("4.13.0", "4.12.2"), 1);
  assert.equal(compareVersions("4.9.0", "4.12.2"), -1);
  assert.equal(compareVersions("4.12.2", "4.12.2"), 0);
  assert.equal(compareVersions("4.13.0-beta.1", "4.13.0"), -1);
  assert.equal(compareVersions("4.13.0", "4.13.0-beta.1"), 1);
  assert.equal(compareVersions("5", "4.99.99"), 1);
});

test("the next track reports only previews ahead of latest", () => {
  for (const [latest, next, ahead] of [
    ["4.13.0-beta.2", "4.13.0-beta.10", true],
    ["4.13.0-beta.10", "4.13.0-beta.2", false],
    ["4.13.0-beta.2", "4.13.0-beta.2+ci.7", false],
    ["4.13.0-beta", "4.13.0-beta.1", true],
    ["4.13.0-beta.1", "4.13.0-beta", false],
    ["4.13.0-beta.9", "4.13.0-beta.rc", true],
    ["4.13.0-rc-a", "4.13.0-rc-b", true],
    ["4.13.0+build-1", "4.13.0-rc.3", false],
  ]) {
    const report = computeDrift(base({ distTags: { latest, next } }));
    const note = `npm next is ${next} `;
    const announced = report.findings.some((f) => f.startsWith(note));
    assert.equal(announced, ahead);
    assert.equal(renderMarkdown(report).includes(note), ahead);
  }
  assert.equal(compareVersions("4.13.6+build-2", "4.13.6"), 0);
  assert.equal(
    compareVersions("4.13.0-9007199254740993", "4.13.0-9007199254740992"),
    1,
  );
});

test("computeDrift flags a newer latest, a new major and new doc pages", () => {
  const minor = computeDrift(base({ distTags: { latest: "4.13.0" } }));
  assert.equal(minor.versions.next.status, "absent");
  assert.ok(
    minor.findings.includes(
      "npm latest is 4.13.0, ahead of the baseline 4.12.2.",
    ),
  );
  const major = computeDrift(
    base({
      distTags: { latest: "5.0.0", next: "5.0.0" },
      llmsText: `${LLMS}\n`.replace(
        "## Configuration",
        "- [widget-api](https://servicenow.github.io/sdk/api/widget-api?embed=true)\n\n## Configuration",
      ),
    }),
  );
  assert.equal(major.versions.latest.newMajor, true);
  assert.ok(major.findings.some((f) => /new MAJOR/.test(f)));
  assert.ok(
    !major.findings.some((f) => /npm next is/.test(f)),
    "next equal to latest is not reported",
  );
  assert.deepEqual(major.docs.newInDocs, [
    { slug: "widget", path: "/sdk/api/widget-api" },
  ]);
  assert.ok(major.findings.some((f) => /`widget`/.test(f)));
  assert.match(
    renderMarkdown(major),
    /\| latest \| 5\.0\.0 \| newer \(new major\) \|/,
  );
});

test("SDK page changes suggest registered tools without promoting an API", () => {
  const report = computeDrift({
    baseline: "4.13.6",
    sdkApis: ["Table", "JsInclude", "CssInclude"],
    types: liveRegistry.ARTIFACT_TYPES,
    guideCoverage: {},
    distTags: { latest: "4.15.0" },
    llmsText: [
      "## API Reference",
      "- [table-api](https://sdk.test/api/table-api)",
      "- [uimacro-api](https://sdk.test/api/uimacro-api)",
      "- [uimacro-api](https://sdk.test/api/uimacro-api?embed=true)",
      "- [future-api](https://sdk.test/api/future-api)",
    ].join("\n"),
  });
  assert.equal(report.drift, true);
  assert.deepEqual(report.docs.matched, ["Table"]);
  assert.equal(report.docs.listed, 3);
  assert.deepEqual(
    report.docs.newInDocs.map((page) => page.slug),
    ["uimacro", "future"],
  );
  assert.deepEqual(report.docs.missingFromDocs, ["JsInclude", "CssInclude"]);
  const [js, css, macro, other] = report.toolReview;
  assert.equal(report.toolReview.length, 4);
  assert.deepEqual(js.types, ["sp_js_include"]);
  assert.deepEqual(css.types, ["sp_css_include"]);
  assert.equal(js.change, "missing");
  assert.deepEqual(js.tools, css.tools);
  assert.ok(js.tools.includes("servicenow_explain_portal"));
  assert.ok(!macro.tools.includes("servicenow_explain_portal"));
  assert.ok(js.tools.includes("servicenow_upsert_artifact"));
  assert.ok(!js.tools.includes("servicenow_search_code"));
  assert.equal(macro.change, "new");
  assert.deepEqual(macro.types, ["ui_macro"]);
  for (const row of [js, css, macro]) {
    assert.ok(row.tools.includes("servicenow_snapshot_instance"));
    assert.ok(row.tools.includes("servicenow_compare_instances"));
  }
  assert.ok(macro.tools.includes("servicenow_check_code_health"));
  assert.ok(!macro.tools.includes("servicenow_lint_script"));
  assert.ok(!js.tools.includes("servicenow_check_code_health"));
  assert.ok(macro.tools.includes("servicenow_search_code"));
  assert.ok(macro.tools.includes("servicenow_where_used"));
  assert.ok(macro.tools.includes("servicenow_get_artifact"));
  assert.deepEqual(other, {
    api: "future",
    change: "new",
    types: [],
    tools: [],
  });
  const manifest = JSON.parse(
    readFileSync(path.join(here, "fixtures", "tools-manifest.json"), "utf8"),
  );
  const registered = new Set(manifest.tools.map((tool) => tool.name));
  for (const { tools } of report.toolReview) {
    assert.equal(new Set(tools).size, tools.length);
    for (const tool of tools) assert.ok(registered.has(tool), tool);
  }
  const md = renderMarkdown(report);
  assert.match(md, /## Tools to review/);
  assert.match(md, /JsInclude.*sp_js_include.*servicenow_get_artifact/);
  assert.match(md, /uimacro.*ui_macro.*servicenow_search_code/);
  assert.match(md, /uimacro.*servicenow_check_code_health/);
  assert.match(md, /JsInclude.*servicenow_compare_instances/);
  assert.match(md, /CssInclude.*servicenow_snapshot_instance/);
  assert.match(md, /JsInclude.*servicenow_explain_portal/);
  assert.match(md, /CssInclude.*servicenow_explain_portal/);
  assert.equal(md.match(/servicenow_explain_portal/g)?.length, 2);
  assert.match(md, /future.*no known registry mapping/);
});

test("SDK review follows inventory and lint coverage for registry types", () => {
  const docs = { missingFromDocs: ["Example"], newInDocs: [] };
  const snapshot = new Set(resolveArtifactTypes(["all"]));
  for (const type of liveRegistry.ARTIFACT_TYPES) {
    const [row] = toolsToReview(docs, [{ ...type, sdkApi: "Example" }]);
    for (const tool of ["snapshot_instance", "compare_instances"]) {
      assert.equal(
        row.tools.includes(`servicenow_${tool}`),
        snapshot.has(type.type),
        type.type,
      );
    }
  }
  for (const [name, canLint, tableLogic, tableLint] of [
    ["business_rule", true, true, true],
    ["client_script", true, true, true],
    ["ui_policy", true, true, true],
    ["ui_action", true, true, false],
    ["acl", true, true, false],
    ["ui_page", true, false, false],
    ["uib_client_script", true, false, false],
    ["ui_macro", false, false, false],
  ]) {
    const type = liveRegistry.ARTIFACT_TYPES.find((t) => t.type === name);
    assert.ok(type, name);
    const [row] = toolsToReview(docs, [{ ...type, sdkApi: "Example" }]);
    assert.ok(row.tools.includes("servicenow_check_code_health"), name);
    assert.equal(row.tools.includes("servicenow_lint_script"), canLint, name);
    assert.equal(
      row.tools.includes("servicenow_describe_table_logic"),
      tableLogic,
      name,
    );
    assert.equal(row.tools.includes("servicenow_lint_table"), tableLint, name);
  }
});

test("the review lists upsert only for types accepted by the write guard", () => {
  const docs = { missingFromDocs: ["Example"], newInDocs: [] };
  for (const type of liveRegistry.ARTIFACT_TYPES) {
    let allowed = true;
    try {
      writableArtifactType(type.type, { flowToggle: type.type === "flow" });
    } catch (error) {
      assert.equal(error.code, "NOT_WRITABLE_TYPE", type.type);
      allowed = false;
    }
    const [row] = toolsToReview(docs, [{ ...type, sdkApi: "Example" }]);
    assert.ok(row.tools.includes("servicenow_get_artifact"), type.type);
    assert.equal(
      row.tools.includes("servicenow_upsert_artifact"),
      allowed,
      type.type,
    );
  }
});

test("a documented preview collects tools for every matching descriptor once", () => {
  const page = "- [draft-api](https://sdk.test/api/draft-api)";
  const report = computeDrift({
    baseline: "4.13.6",
    sdkApis: [],
    nextApis: ["Draft", "Hidden"],
    types: [
      { type: "zeta", sdkApi: "Draft", verified: false },
      {
        type: "alpha",
        sdkApi: "Draft",
        verified: false,
        scriptToolsOptIn: true,
        baseQuery: "active=true",
      },
    ],
    guideCoverage: {},
    distTags: { latest: "4.13.6" },
    llmsText: ["## API Reference", page, page].join("\n"),
  });
  assert.equal(report.toolReview.length, 1);
  const [row] = report.toolReview;
  assert.equal(row.change, "preview");
  assert.deepEqual(row.types, ["alpha", "zeta"]);
  assert.ok(row.tools.includes("servicenow_upsert_artifact"));
  assert.ok(row.tools.includes("servicenow_search_code"));
  assert.ok(row.tools.includes("servicenow_where_used"));
  assert.deepEqual(row.tools, [...new Set(row.tools)].sort());
  assert.match(renderMarkdown(report), /Draft.*preview page.*alpha.*zeta/);
});

test("tool review avoids guesses for missing docs and version-only drift", () => {
  for (const llmsText of [
    "no sections",
    "## API Reference\n- [table-api](https://sdk.test/api/table-api)",
  ]) {
    const report = computeDrift({
      baseline: "4.13.6",
      sdkApis: ["Table"],
      guideCoverage: {},
      distTags: { latest: "4.15.0" },
      llmsText,
    });
    assert.equal(report.drift, true);
    assert.deepEqual(report.toolReview, []);
    assert.doesNotMatch(renderMarkdown(report), /## Tools to review/);
  }
});

test("computeDrift reports a missing latest, an unparsable index and next-only rule breaches", () => {
  const report = computeDrift({
    baseline: "4.12.2",
    sdkApis: ["Table"],
    nextApis: ["DatabaseView", "Ghost", "Early"],
    types: [
      { type: "database_view", sdkApi: "DatabaseView", verified: true },
      { type: "early", sdkApi: "Early", verified: false, tiers: ["G"] },
    ],
    distTags: { next: "4.11.0" },
    llmsText: "no index",
  });
  assert.equal(report.versions.latest.status, "absent");
  assert.equal(report.versions.next.status, "older");
  assert.equal(report.docs, null);
  assert.deepEqual(report.findings, [
    "npm has no `latest` dist-tag for @servicenow/sdk.",
    "The docs index has no `## API Reference` section — its format changed.",
    "next-only API DatabaseView has a verified or G-tier descriptor (SDK-PARITY §2 rule 4).",
    "next-only API Ghost has no registry descriptor.",
    "next-only API Early has a verified or G-tier descriptor (SDK-PARITY §2 rule 4).",
  ]);
  const md = renderMarkdown(report);
  assert.match(md, /\| latest \| — \| absent \|/);
  assert.match(md, /- Ghost: no descriptor; not listed/);
  assert.match(md, /`early` \(verified:false, G tier\)/);
  assert.doesNotMatch(md, /Docs index:/);
});

test("computeDrift: a next-only API that reaches the docs asks for promotion; no drift renders cleanly", () => {
  const promoted = computeDrift({
    baseline: "4.12.2",
    sdkApis: ["Table"],
    nextApis: ["DatabaseView"],
    types: [{ type: "database_view", sdkApi: "DatabaseView", verified: false }],
    distTags: { latest: "4.12.2" },
    llmsText: [
      "## API Reference",
      "- [table-api](https://x.test/api/table/table-api)",
      "- [databaseview-api](https://x.test/api/databaseview-api)",
    ].join("\n"),
  });
  assert.equal(promoted.nextOnly[0].inDocs, true);
  assert.ok(promoted.findings.some((f) => /move it to SDK_APIS/.test(f)));
  assert.match(renderMarkdown(promoted), /; listed in the docs index\./);

  const clean = computeDrift({
    baseline: "4.12.2",
    sdkApis: ["Table"],
    distTags: { latest: "4.12.2" },
    guideCoverage: {},
    llmsText: "## API Reference\n- [table-api](https://x.test/api/table-api)",
  });
  assert.equal(clean.drift, false);
  assert.deepEqual(clean.nextOnly, []);
  const md = renderMarkdown(clean);
  assert.match(md, /No drift\./);
  assert.match(md, /## Known next-only APIs\n\nNone\./);
  assert.equal(computeDrift({ baseline: "1.0.0", sdkApis: [] }).drift, true);
});

test("runDrift tolerates a registry without SDK_NEXT_APIS", async () => {
  const report = await runDrift({
    ...fixtureDeps({ latest: "4.12.2" }),
    registry: {
      SDK_BASELINE: "4.12.2",
      SDK_APIS: ["Table"],
      ARTIFACT_TYPES: [],
    },
  });
  assert.deepEqual(report.nextOnly, []);
});

test("main writes Markdown or JSON, to stdout or --out, and sets GITHUB_OUTPUT", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sdk-drift-"));
  try {
    const printed = [];
    const report = await main([], {
      ...fixtureDeps(),
      env: {},
      write: (text) => printed.push(text),
    });
    assert.equal(report.drift, true);
    assert.match(printed.join(""), /^# SDK drift tracking/);

    const out = path.join(dir, "report.json");
    const ghOut = path.join(dir, "gh-output");
    await main(["--json", "--out", out], {
      ...fixtureDeps(),
      env: { GITHUB_OUTPUT: ghOut },
    });
    const json = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(json.versions.next.version, "4.13.0");
    assert.deepEqual(json.toolReview, report.toolReview);
    assert.equal(readFileSync(ghOut, "utf8"), "drift=true\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main's default network path uses fetch and fails loudly on HTTP errors", async () => {
  await withFetch(
    (url) =>
      url === DIST_TAGS_URL
        ? jsonResponse(200, NEXT_TAGS)
        : new Response(LLMS, { status: 200 }),
    async (calls) => {
      const printed = [];
      const report = await main([], {
        registry,
        env: {},
        write: (text) => printed.push(text),
      });
      assert.equal(report.versions.next.version, "4.13.0");
      assert.deepEqual(
        calls.map((c) => c.url).sort(),
        [DIST_TAGS_URL, LLMS_URL].sort(),
      );
      assert.match(calls[0].init.headers["user-agent"], /sdk-drift/);
    },
  );
  await withFetch(
    () => new Response("nope", { status: 503 }),
    async () => {
      await assert.rejects(httpGet(LLMS_URL, "text"), /HTTP 503/);
    },
  );
});
