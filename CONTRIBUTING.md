# Contributing

A personal project, but the bar is the same as for a team one: every change
lands with its tests, behind the full gate, with the docs in sync.

Before you start:

- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- Questions, setup problems and what a good bug report contains
  (`doctor --json`, `support-bundle`) are covered in [SUPPORT.md](SUPPORT.md).
- **Security vulnerabilities are reported privately**, never in an issue or a
  pull request — see [SECURITY.md](SECURITY.md).
- Pull requests follow the checklist in the
  [pull request template](.github/pull_request_template.md); every path is
  owned by the maintainer ([CODEOWNERS](.github/CODEOWNERS)).

## Dev setup

```bash
nvm use            # Node from .nvmrc (22); engines enforce >= 22.12 (engine-strict)
npm install
npm run build
```

Credentials live in a git-ignored `.env` (copy [.env.example](.env.example));
see the [README](README.md#configure-credentials) for the resolution order.

## Quality gates

```bash
npm run check      # the full gate: build, lint, format check, tests with
                   # coverage thresholds (lines 97 / branches 88 / functions 97,
                   # in .c8rc.json), eval mock drift
                   # (eval:mocks:check), tool-surface scan
                   # (scan:surface), tarball guard (pack:check), footprint
                   # record (footprint), prod audit
npm run verify     # the same minus coverage/audit — the fast inner loop
npm test           # unit tests only (node:test; needs a prior build)
```

CI runs the same chain on Linux (Node 22/24/26) and macOS (Node 22), plus a
Windows job (Node 22), a Node 22.12.0 engines-floor job (build + tests), a Node 12 launcher probe and an `actionlint` job. `prepublishOnly` runs
`npm run check`, so a publish cannot bypass the gates.

Coverage thresholds are a **ratchet**: they sit just under the measured
report. Raise them as tests are added; never lower them.

`npm run sdk:drift` (P-4) checks the ServiceNow SDK for drift against the
artifact registry: npm dist-tags versus `SDK_BASELINE`, and the SDK docs index
versus the registry's `sdkApi` values. It needs the network, so it is **not**
part of `npm run check`; the weekly `sdk-drift` workflow runs it and keeps one
"SDK drift tracking" issue up to date.

`npm run scan:surface` (N-56) scans every text the server hands a model — the
tool, parameter, prompt and resource text of an in-process server with every
package on, the server instructions, and `skills/`, `agents/`, `hooks/` and
`.claude-plugin/` — for invisible or bidirectional Unicode, HTML comments,
hidden instructions, cross-tool directives (including a `servicenow_*` name
the server does not have, or a qualified `mcp__…` name other than the
plugin's own `mcp__plugin_servicenow-mcp-ai_servicenow__<tool>`) and URLs off the allowlist, and checks each tool
description against the manifest's `description_sha256`. It exits 1 on a
finding; `--json` prints the findings. An intended finding is excused in
`ALLOWLIST` in `scripts/scan-surface.mjs`, with a reason, as a reviewed edit.

`npm run eval:skills` (N-49) runs the `claude plugin eval` suite in `evals/`:
for every plugin skill, one case whose prompt must load the skill and one whose
prompt must not, each with graders for the expected tool calls. It calls a
model, so it is **not** part of `npm run check`; it needs Claude Code
(≥ 2.1.283) on `PATH` and `ANTHROPIC_API_KEY`. Extra flags pass through, for
example `npm run eval:skills -- --model claude-sonnet-5 --max-cost-usd 5`.
Run output lands in `evals/results/`, which is git-ignored.

The suite never contacts a ServiceNow instance. Every MCP tool the skills call
answers from a fixed mock in `evals/mocks/servicenow/` (plus `_tools.json`, the
`tools/list` answer); a tool without a mock is unavailable to the model. The
mocks are recorded by `npm run eval:mocks`, which drives the built server
in-process against the fetch double in `test/evals/fake-instance.js`. That
double only serves the `*.eval-double.invalid` hosts and throws on any other
host, and it lives under `test/`, which is not in the published package.
`npm run eval:mocks:check` (a step of `npm run check`, after the build) fails
when the committed mocks are stale, for example after a tool's output changes;
re-record with `npm run eval:mocks`. The recorder pins every run-specific
value (temp dir, pid, timings, uptime, per-tool byte counters, timestamps,
plan tokens, journal ids, the server and Node versions and the user agent),
so a re-recording on any machine is byte-identical and the check is offline
and deterministic. `test/skill-evals.test.js` checks the
suite's structure, that every skill has a trigger and a negative case, and that
the mocks are current, without a model.

A safety ban is a `tool_used` grader with `max: 0` on a write tool. `claude
plugin eval` has no "required" grader, and a weighted grader can be averaged
away (a run's score is the weighted fraction of graders, the case's the mean
of its runs). So a ban that must fail the case also gets a **guard mock** in
the case's own `mocks/servicenow/<tool>.md`: an `expect:` block that no valid
call satisfies (a required input typed wrong, such as `table: number`), so the
first call aborts the run with score 0. With the default 3 runs one aborted
run caps the case at 0.67, below the workflow's 0.8 threshold. The test checks
that every guard really rejects every valid call, that no write-tool ban
weighs less than 1, and that a `negative` case guards every write tool it bans
outright (every read-only negative bans them all). The only other case mock allowed is a `type: agent` mock
for a contract a fixed answer cannot play, such as the plan -> token -> apply
flow of `sn-safe-write-destructive`; it must quote the recorded suite answer
verbatim in a fenced `json` block, so it fails the test when that answer
drifts.

The `Skill evals` workflow runs the suite on demand (`workflow_dispatch` only)
with the model, judge model, threshold and spend ceiling as inputs. It needs the
`ANTHROPIC_API_KEY` repository secret and fails at once without it; the JSON
report goes to the job summary.

`npm run eval:tools` (N-18) is the tool-selection eval in
`evals/tool-selection/`: about 150 natural-language tasks (one paraphrase per
tool, confusable clusters, write tasks with expected arguments, and tasks no
tool fits) are scored against the published `tools/list` of the `discovery`
(default) and `all` profiles, and a simulated `deferred` profile (the
discovery tools in full, every other tool as a stub). When a task's tool is not
loaded, `find_tools`, `enable_package` or `list_packages` counts as the right
first step. It is on demand and **not** part of
`npm run check`; CI runs the offline comparison on the ubuntu / Node 22 leg
(`node evals/tool-selection/run.mjs --max-drop 0`, N-89): a description change
that loses a single top-1 case against `baseline.offline.json` fails the leg,
so a wanted change refreshes the baseline (`--write-baseline`) in the same
commit. The default backend is an offline lexical (TF-IDF) baseline
that needs no key; `-- --backend anthropic [--model claude-sonnet-5-5]` calls
the Messages API with `ANTHROPIC_API_KEY` and spends real budget, and
`--record <file>` / `--backend recorded --answers <file>` replay a run without
the network. The report gives top-1 accuracy per profile, kind, package and
cluster, the confusion pairs, plan-first compliance and argument validity;
`--json` prints it all. `--write-baseline` writes
`evals/tool-selection/baseline.<backend or model>.json` with the per-case
picks and the sha256 of every tool description; later runs print the delta,
the flipped cases and a stale-baseline warning when a description changed,
and `--max-drop <points>` turns the delta into an exit code.
`--repeats <n>` runs every case n times and scores the majority answer (the
owner's model baseline is `claude-sonnet-5-5` with `--repeats 3`). The
comparison prints an exact McNemar p-value over the flipped cases, and
`accepted` or `REJECTED`: a change is accepted when top-1 drops by at most
4 points.
`test/tool-selection-eval.test.js` covers the harness without a model, and
it is the "description change needs a fresh eval" gate:
`evals/tool-selection/description-hashes.json` holds the `description_sha256`
of every tool the cases expect, as of the last eval run, and the test fails
(naming the tools) when a published description no longer matches. After a
description change, run `npm run eval:tools` (with `-- --backend anthropic`
when the wording can move model picks), review the report, then record the
new hashes with `npm run eval:tools -- --write-hashes`.

## Dependencies and the audit gate

The last step of `npm run check` is `npm audit --omit=dev --audit-level=high`:
a HIGH advisory anywhere in the **production** tree turns the gate red, even
when it is transitive and nothing in `src/` changed. Dev-only advisories are
outside the gate — Dependabot (weekly, minor + patch grouped) handles those.

Floors: `@modelcontextprotocol/sdk` is caret-pinned to the release the suite
was last verified against (`^1.30.0` since 2026-09-03); `zod` must stay inside
the SDK's peer range (`^3.25 || ^4.0` — the zod 4 move is a breaking item,
[ROADMAP-V3.md](project/ROADMAP-V3.md) E-2). When the audit step goes red:

1. Raise the floor(s) in `package.json` and `npm install`. This alone may not
   clear it — the lock keeps the old transitive versions.
2. `npm audit fix --omit=dev` — a lock-only fix. Never `--force`, and no
   `overrides` unless the SDK itself has no patched release.
3. **Run a plain `npm install` again.** `--omit=dev` prunes the dev
   dependencies from `node_modules`, so the next gate run fails with
   `tsc: command not found` (exit 127). The reinstall does not touch the lock.
4. `npm run check`, then a `### Security` entry under `[Unreleased]` in the
   CHANGELOG naming the new floors and the transitive packages that moved.

## Conventions

- One commit per task; English, imperative subject, a body that explains
  what + why.
- **Every behavioural change ships with a test in the same commit.** The
  guards are automatic: the README sync test, the core contract snapshot
  and the full suite.
- The README tools section is **generated** — edit the tool definitions, then
  run `npm run docs:readme`. A drift test fails CI when it is stale; the same
  applies to the tool/package counts in the `package.json` description.
- The tool reference (`docs/tools/`), `docs/llms-full.txt`, the "Tool
  reference" section of `docs/llms.txt` and `docs/index.md` (the landing page
  as Markdown) are **generated** by `npm run docs:sync` (N-42) — rerun it
  after changing a tool, README.md, SECURITY.md or `docs/index.html`. `docs:sync -- --check` also validates `context7.json` (N-53).
- `AGENTS.md` is the agent-facing summary of these rules (N-43). Edit it, not
  `.github/copilot-instructions.md`: `npm run docs:instructions` renders the
  Copilot file from it, as it renders `.github/instructions/` from
  `.github/agent-instructions/`, plus a nested `<dir>/AGENTS.md` for each
  source marked `nested: true` (N-46b). It also renders `GEMINI.md` (Gemini
  CLI) from `AGENTS.md` and one auto-attached Cursor rule per area in
  `.cursor/rules/<area>.mdc` (N-76).
- Tool names follow `servicenow_<verb>_<noun>` (M-7); add a new tool's name to
  `TOOLS` in `src/mcp/naming.ts` and reference tools through it (prompts, cross-tool
  hints). Renaming a shipped tool or parameter is breaking: add the old name to
  `TOOL_RENAMES` (served under `SN_LEGACY_TOOL_NAMES=1`) or the spec's
  `legacyParams`, and run `npm run docs:readme` for the generated old→new table.
- The `core` profile contract lives in
  [test/fixtures/tools-manifest.json](test/fixtures/tools-manifest.json);
  regenerate with `npm run gen:manifest` only when the change is deliberate.
- Docs move with the code: [CHANGELOG.md](CHANGELOG.md) (Unreleased section),
  [TODO.md](project/TODO.md)/[DONE.md](project/DONE.md) when an item closes,
  the item's row in [ROADMAP-V3.md](project/ROADMAP-V3.md) (the tracker).
- Prettier checks Markdown too (`project/*.md`, the CHANGELOG, this file).
  After editing a doc run `npx prettier --write <files>` **twice**, then
  `npx prettier --check .`: the formatter is not idempotent on an inline code
  span that crosses a line break, or on a bare `_`/`*` in a table cell outside
  a code span (it becomes emphasis) — keep those on one line / in backticks.

## Adding a tool

1. **Define.** Add the `servicenow_<verb>_<noun>` name to `TOOLS` in
   `src/mcp/naming.ts`, then the spec with `defineTool({...})` in
   `src/tools/<area>.ts` (domain logic in `src/api/`, all four annotation
   hints explicit, bounded zod inputs with `.describe()`). A write is
   plan-by-default; a destructive apply declares `confirm` and gets a
   `DESTRUCTIVE_TOOLS` entry in `hooks/require-plan-token.mjs`.
2. **Package.** Export it from the area's `specs` and make sure that package
   in `PACKAGES` (`src/mcp/registry.ts`) carries it; a new package also needs
   its manifest row there (and is opt-in unless it belongs in `core`).
3. **Manifest regen.** `npm run build`, then `npm run gen:manifest` (the
   `core` contract in `test/fixtures/tools-manifest.json`),
   `npm run docs:readme` (the README tools table) and
   `npm run mcpb:manifest` (the `.mcpb` tool list).
4. **Budget delta.** `npm run tokens:budget` measures every profile against
   `test/fixtures/token-budgets.json` (`test/output-schema.test.js` enforces
   it). State the `tools/list` byte delta in the commit and the CHANGELOG;
   raising a budget is an owner decision (O-10).
5. **docs:sync.** `npm run docs:sync` rewrites the tool and package counts
   (README, `package.json`, `server.json`, the extension, the plugin, the
   landing page) and the tool reference (`docs/tools/`, `docs/llms-full.txt`).
6. **Tests.** Unit tests for the handler and its `api/` module (mock the
   HTTP layer), then `npm run check`; `npm run scan:surface` (in the gate)
   checks the new text.

## Where things live

See [ARCHITECTURE.md](project/ARCHITECTURE.md) for the layer model
(`core` → `api` → `mcp` → `tools`) and the request lifecycle; adding a tool
is the checklist above.

## Project documentation

| Document                                                                                                  | Contents                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ARCHITECTURE.md](project/ARCHITECTURE.md)                                                                | Layered architecture, Mermaid diagrams (modules, request lifecycle, security model, auth, packages), condensed ADRs                                                                                                                                                                                            |
| [PRODUCT-STATE.md](project/archive/PRODUCT-STATE.md)                                                      | Current product state: API coverage map, quality status, history timeline, roadmap                                                                                                                                                                                                                             |
| [ROADMAP.md](project/ROADMAP.md)                                                                          | The original forward view: the shipped phases, the 2.x hardening line, the 3.0 milestone (shipped 2026-10-19), optional and deferred items                                                                                                                                                                     |
| [ROADMAP-V3.md](project/ROADMAP-V3.md) / [DEEP-REVIEW-2026-09.md](project/archive/DEEP-REVIEW-2026-09.md) | The tracker: the v3.0 line (shipped) and the 3.x items N-66 … N-94 planned in [V3.5-ANALYSIS-2026-10.md](project/V3.5-ANALYSIS-2026-10.md) / the five-lens review the v3.0 items were built on                                                                                                                 |
| [GAP-ANALYSIS-2026-09.md](project/archive/GAP-ANALYSIS-2026-09.md)                                        | The 2026-09-09 second pass over the v3.0 plan: nine narrower lenses, 67 findings each with design, acceptance criteria and tests, mapped to tracker items                                                                                                                                                      |
| [INSTANCE-DOCS-ANALYSIS-2026-09.md](project/archive/INSTANCE-DOCS-ANALYSIS-2026-09.md)                    | The 2026-09-23 pass on instance documentation: the docs store, the Mermaid generators, the `document_table` prompt and the missing document kinds — 17 findings with design, acceptance criteria and tests, mapped to S-14 … S-16                                                                              |
| [INSTANCE-DOCS-ANALYSIS-2026-09-25.md](project/archive/INSTANCE-DOCS-ANALYSIS-2026-09-25.md)              | The 2026-09-25 second pass on instance documentation: dispositions of the first 17 findings after the docs store, artefact registry, artefact readers and security scan landed, plus 12 new findings (ID-18 … ID-29) with design, acceptance criteria and tests, mapped to S-15, S-16, M-4, M-8, S-7, E-6, E-7 |
| [COMPETITIVE-ANALYSIS.md](project/COMPETITIVE-ANALYSIS.md)                                                | Positioning vs the official ServiceNow MCP Server Console: comparison, where it structurally lags, the Phase 9 boost plan, and platform risks                                                                                                                                                                  |
| [IMPLEMENTATION-PLAN.md](project/archive/IMPLEMENTATION-PLAN.md)                                          | Detailed specs for the upcoming phases (harness 2.0, multi-instance, flow testing)                                                                                                                                                                                                                             |
| [DONE.md](project/DONE.md) / [TODO.md](project/TODO.md)                                                   | Completed work with commit refs / remaining decisions                                                                                                                                                                                                                                                          |
| [CHANGELOG.md](CHANGELOG.md)                                                                              | User-facing changelog                                                                                                                                                                                                                                                                                          |
| [SECURITY.md](SECURITY.md)                                                                                | Security model and reporting                                                                                                                                                                                                                                                                                   |

## Releasing

The npm package is **`servicenow-mcp-ai`** (the unscoped `servicenow-mcp` was
taken). Publishing happens **from CI on a version tag**, never from a laptop.

1. Land the work; move the [CHANGELOG.md](CHANGELOG.md) `Unreleased` notes under
   a new `## [x.y.z]` heading.
2. Dry-run the tarball locally: `npm run release:dry` (runs the full gate, then
   `npm publish --dry-run` — the file list must be `build` + `bin` + README +
   LICENSE; `npm run pack:check`, part of the gate, fails on a `.map`, `jira/`,
   `test/` or `docs/instance/` entry, an unexpected top-level file or an
   unpacked size above 3 MB; `npm run footprint -- --check` fails when the
   figures in [project/FOOTPRINT.md](project/FOOTPRINT.md) drift more than 5 %
   from the build — rerun `npm run footprint`).
3. Bump + tag: `npm version <patch|minor|major>` then
   `git push --follow-tags`.
4. The [`publish.yml`](.github/workflows/publish.yml) workflow runs on the `v*`
   tag: it checks the tag matches `package.json`, runs `npm run check`, and
   publishes with `--provenance` through **npm trusted publishing**: on
   npmjs.com the package names `IvanBBaev/servicenow-mcp-ai`, workflow
   `publish.yml` and environment `release` as its trusted publisher, and the
   job's OIDC token replaces a stored npm token (npm >= 11.5.1 is installed in
   the job). The optional `NPM_TOKEN` secret is used only to move the `next`
   dist-tag after a GA publish; without a valid one that step warns and `next`
   stays behind.

5. MCP bundle (N-51): `npm run mcpb:pack` builds
   `dist/mcpb/servicenow-mcp-ai-<version>.mcpb` from `build/`, the production
   dependencies and the generated `mcpb/manifest.json` (`npm run mcpb:manifest`
   regenerates it after a settings or tool change; `--check` is part of the
   gate). Add `-- --validate` to run the official validator via `npx`. The
   `mcpb-asset` job in `publish.yml` attaches the bundle to the GitHub Release,
   but only when the repository variable `MCPB_RELEASE` is `true` (Settings →
   Secrets and variables → Actions → Variables). Until the owner enables
   publication (O-22), leave it unset and the job is skipped.

SemVer: patch = fixes, minor = new tools/back-compatible additions, major =
a breaking tool/contract change.

### Prereleases (betas)

A breaking major ships a beta first (O-14, ADR 0011). A version with a `-`
(`3.0.0-beta.1`) is a prerelease, and the release workflows treat it that way:

| Channel                                                                                       | GA tag (`v3.0.0`) | Prerelease tag (`v3.0.0-beta.1`) |
| --------------------------------------------------------------------------------------------- | ----------------- | -------------------------------- |
| npm ([`publish.yml`](.github/workflows/publish.yml))                                          | `latest` dist-tag | `next` dist-tag                  |
| GitHub Release                                                                                | normal release    | marked as a prerelease           |
| MCP Registry ([`publish-mcp.yml`](.github/workflows/publish-mcp.yml))                         | published         | skipped                          |
| VS Code Marketplace / Open VSX ([`publish-vscode.yml`](.github/workflows/publish-vscode.yml)) | published         | skipped                          |

1. Keep the notes under `## [Unreleased]` while betas run; move them under
   `## [x.y.z]` only for the GA release. A prerelease tag without a section of
   its own gets the `[Unreleased]` notes as its GitHub release notes
   (`scripts/release-notes.mjs`, ADR 0012).
2. First beta of a major: name it explicitly, `npm version 3.0.0-beta.1`
   (`npm version premajor --preid beta` would give `3.0.0-beta.0`). Next betas:
   `npm version prerelease --preid beta` (beta.1 → beta.2).
   The `version` script raises `SERVER_VERSION_RANGE` with the major.
3. `git push --follow-tags`, as for a GA release.
4. Testers install it with `npx -y servicenow-mcp-ai@next`. A `3.x` range does
   not match a prerelease, so the published extension keeps launching the last
   GA major until `3.0.0` ships.
5. GA: `npm version major` from the last beta gives `3.0.0`; the `next`
   dist-tag can stay behind, or `npm dist-tag add servicenow-mcp-ai@3.0.0 next`
   moves it.

### Version bump

`npm version <patch|minor|major>` is the only way the version changes. Its
`version` lifecycle script runs [scripts/sync-version.mjs](scripts/sync-version.mjs),
which copies the new `package.json` version into every other file that carries
one — `package-lock.json`, `server.json`, `extension/package.json`,
`extension/package-lock.json`, `.claude-plugin/plugin.json`,
`mcpb/manifest.json`, `docs/index.html` and the extension's
`SERVER_VERSION_RANGE` (`extension/src/config.ts`, set to `<major>.x`, B9) — and stages them, so a single commit and tag carry a single
version. `test/version-sync.test.js` fails CI on any skew (by hand:
`node scripts/sync-version.mjs --check`; `npm run version:sync` rewrites). Never
edit a version field directly.

Per-profile credential files (`.env.<profile>`, `.env.tmp-*`) are git-ignored;
only `.env.example` is tracked, and CI fails when any other `.env*` file is.
