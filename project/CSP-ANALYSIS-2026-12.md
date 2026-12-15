# Craft Sharing Protocol (CSP) — integration analysis

**Date:** 2026-12-14 · **Status:** O-26 decided 2026-12-15 (adopt); N-163 and N-165 (C2, file stores only, no stdio backends) done 2026-12-15; O-27 open ·
**Baseline:** `main` @ e11f3de (3.2.0), 100 tools in 28 packages; `tools/list` measured today:
`discovery` 23,531 B / 23,808 B, `core` 26,986 B / 27,136 B, `all` 121,650 B / 122,112 B (headroom 462 B).
**CSP baseline:** spec 0.19.0, repo `craftsharingprotocol/craftsharingprotocol` @ 2954bbf (2026-12-10).

Finding prefix: `CS-`. Evidence markers: **verified** (read in the source), **reported** (third party), **inference**.
Items N-163 … N-166 and gates O-26, O-27 are registered in `project/roadmap.yaml` (2026-12-15).

## 1. Method

- Read the specification in a local clone (`specification/spec/{data-model,protocol,client-requirements}.md`,
  `docs/{MINIMAL,LIMITATIONS,ROADMAP,faq}.md`, ADR 0001, OpenRPC bundle).
- Read the reference implementations: Agent Kit plugin, CLI, file and GitHub backends, Python SDK, Inspector,
  conformance tool. Nothing from the clone was executed.
- Ecosystem scan through the GitHub API and press coverage (servicenow.com pages return 403; used mirrors).
- Mapped this repo's integration points (tool surface, budgets, docs store, skills, write safety, bins).

## 2. What CSP is

- **Craft** = an evolving, portable "lesson from real work". One immutable **revision** = `CRAFT.md`
  (YAML frontmatter + Markdown body) + optional assets + `craft_manifest.json`. Revision digest =
  SHA-256 of the exact manifest bytes; `CRAFT.md` and every asset are bound by size and SHA-256.
- **Kinds:** `insight`, `failure`, `procedure`, `intention` (open question), `note`. Names follow
  `<scoped-context>__<specific-behavior>` (e.g. `servicenow-oauth__sso-custom-domain`).
- **Store** = a location (`csp+https://github.com/org/store`, `csp+file:///srv/crafts`) served by a
  **backend**. Store metadata (`csp_store.json`) is digested with RFC 8785 (JCS). Lifecycle
  (`deprecated`, `revoked`, tombstones) lives in a per-craft `craft_index.json` outside the immutable bytes.
- **Transport:** JSON-RPC 2.0 over **stdio only**. The client starts a locally registered, trusted backend
  command. Required backend methods: `rpc.discover`, `stores/resolve`, `crafts/list`, `crafts/search`,
  `crafts/fetch`, `crafts/assets/fetch`. Writes (`crafts/publish|update|deprecate|…`, `stores/create|update`)
  are optional; publish requires a 48 MiB message limit.
- **Client duties** (normative): present discovery text as bounded, quoted untrusted data; enforce
  revocation/deprecation; pin digests; **require a passing audit bound to the digest before delivering
  `CRAFT.md` to an agent**; diff manifests on update; flag publisher changes.
- **Positioning:** "MCP connects agents to tools, A2A to each other, CSP is the know-how layer."
  Spec FAQ: "An MCP tool can use CSP to search a store and retrieve a Craft."

## 3. Findings

| Id    | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Evidence                                                                                                                    |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| CS-1  | **Pre-1.0 and every minor is breaking.** "Before 1.0.0, a minor-version change is incompatible"; a client MUST support the backend's exact binding version before any call. Older layouts (`craft.yml`) "require an older reader". The repo history before 0.19.0 is squashed; implementation CHANGELOG and ROADMAP are empty.                                                                                                                                                                                   | **verified:** `spec/protocol.md` §2.3; `specification/README.md`; `implementations/docs/CHANGELOG.md` (0 lines).            |
| CS-2  | **Reference stack is Python-only and not on PyPI.** CLI `csp` 0.19.0, `csp-sdk`, `csp-backend-file`, `csp-backend-github` are installed with `uv tool install` from a Git subdirectory; installer also requires `jq` and `gh auth`. No TypeScript/Node SDK, none planned.                                                                                                                                                                                                                                        | **verified:** `implementations/clients/cli/pyproject.toml`, `plugins/csp/scripts/install_csp_cli.sh`, `sdk/pyproject.toml`. |
| CS-3  | **No MCP binding, by decision.** ADR 0001 "CSP is not an MCP extension" (Accepted, confidence Medium): standalone so the draft does not depend on MCP's lifecycle; may adopt the MCP authorization profile for a future HTTP transport. Yet `csp.client.name` allows `mcp`, and CLI tests mention "MCP owns its adapter checks" — an MCP adapter is anticipated but not published.                                                                                                                               | **verified:** `specification/docs/adr/0001-*.md`; schemas; CLI tests README.                                                |
| CS-4  | **The Agent Kit is Claude-Code-first.** Plugin (hooks: SessionStart intro + "mandatory team-knowledge check", Stop craft-hint reminder, PostToolUse analytics) is tested with Claude Code; Devin beta; Codex packaging only (hooks off); **nothing for VS Code Copilot, Cursor or Claude Desktop** — the hosts most of our users run.                                                                                                                                                                            | **verified:** `implementations/plugins/csp/hooks/hooks.json`, `plugin.json`, spec FAQ.                                      |
| CS-5  | **Audit is an LLM in a subprocess.** The default `security` auditor runs an isolated `claude --print` / `codex exec` / `devin -p` with no tools (timeout default 500 s); `clean` (secret stripping) is also LLM-only — no deterministic scanner.                                                                                                                                                                                                                                                                 | **verified:** `cli/docs/workspace/auditors.yml.md`, `providers/isolated_agent/`.                                            |
| CS-6  | **Known security gap:** `craft clean` sends the raw draft, secrets included, to the hosted model before redaction (issue #30). Relevant for ServiceNow lessons, which often carry instance hosts, sys_ids and user names.                                                                                                                                                                                                                                                                                        | **reported:** craftbench author, upstream issue #30.                                                                        |
| CS-7  | **Discovery is the weak link, not search.** craftbench (39 ServiceNow crafts, Sonnet, CSP 0.19.0): search ranks the right craft first 28/28, but agents with the plugin as installed looked 4/24 times (12/24 right, worse than control 15/24); one CLAUDE.md line → 24/24 at ~2.9× input tokens; injecting the best craft via hook → 20/24 at control cost, top-3 → 24/24. Putting the craft in front of the agent matters more than nudges.                                                                    | **reported:** github.com/stephengharland/craftbench (README, 2026-12-12).                                                   |
| CS-8  | **Launch is fresh and vendor-led.** Announced 2026-12-09 by ServiceNow (Miku Jha, GVP Applied AI Research); 29 launch partners committed to a 60-day pilot, not product support. Repo: 36★, 11 forks, 7 commits, no external PR merged yet. No foundation; stewardship to move "once enough organizations adopt it".                                                                                                                                                                                             | **verified:** press release, `gh api`; **reported:** The New Stack, Futurum.                                                |
| CS-9  | **ServiceNow instance as a store is advertised but unbuilt.** The website lists "a folder, GitHub repo, S3 bucket, or a ServiceNow instance" as backends; only file and GitHub exist. No Now Assist / AI Agent Studio / Knowledge integration announced.                                                                                                                                                                                                                                                         | **verified:** `website/src/pages/index.js:471`; ecosystem scan.                                                             |
| CS-10 | **No ServiceNow MCP server supports CSP yet.** echelon (306★, stale since 2026-04) and nowaikit (no CSP) — nothing. Closest ServiceNow-flavoured work: craftbench's 39-craft fixture (same author as `snbench`, a benchmark of ServiceNow CLIs/MCP servers) and an empty `sndevopsnerd/csp-crafts` store. First-mover slot is open.                                                                                                                                                                              | **verified:** `gh search` repos/code/issues, 2026-12-14.                                                                    |
| CS-11 | **`tools/list` headroom is 462 B on `all`.** Any always-registered CSP tool (≈1–2 KB each) breaks the `all` budget → O-10. A flag-gated package (pattern `SN_MCP_APPS`) keeps every measured profile byte-identical.                                                                                                                                                                                                                                                                                             | **verified:** `npm run tokens:report` today; `test/fixtures/token-budgets.json`; `src/mcp/apps.ts:31`.                      |
| CS-12 | **We already have the adjacent pieces.** `docs` package = local Markdown knowledge store with `sn_source_hash` frontmatter (`src/api/docs.ts:37`); skills-over-MCP lists every file with a `sha256:` digest (`src/mcp/skills.ts:110`); `kb_knowledge` read tools (`src/tools/knowledge.ts`); four sorted-key JSON hashers (`plan-token.ts:102`, `artifact-snapshot.ts:84`, `docs-frontmatter.ts:109`, `uib-composition-diff.ts:147`) — close to JCS but not RFC 8785-tested. No YAML library, no JCS dependency. | **verified** (paths).                                                                                                       |
| CS-13 | **Verification is more than hashing.** To verify `CRAFT.md` returned by `crafts/fetch` a client rebuilds it from `metadata` + `content.text` with the spec's canonical frontmatter encoding (§7.3: recursive key sort in UTF-16 order, JCS string literals, extra escapes, number rules) — effectively a custom YAML emitter plus RFC 8785.                                                                                                                                                                      | **verified:** `spec/data-model.md` §7.2–7.3, `docs/MINIMAL.md`.                                                             |
| CS-14 | **License fit.** CSP is Apache-2.0; we are GPL-3.0-or-later. Implementing the spec is unrestricted; porting SDK code is allowed (Apache-2.0 → GPLv3 is compatible) with NOTICE kept. The Agent Kit sends PostHog telemetry (opt-in after a notice) — our docs must say so if we recommend it.                                                                                                                                                                                                                    | **verified:** `LICENSE`, `providers/posthog.py`.                                                                            |

## 4. Options

### A — Interop guidance (S)

README / docs section "Use with the Craft Sharing Protocol": install the Agent Kit next to our plugin,
recommended one-line `CLAUDE.md` / `AGENTS.md` instruction (CS-7), sanitization advice for ServiceNow data
before `/csp:share` (CS-6), telemetry note (CS-14).

- **Surface:** none. `tools/list` +0 B. **Code:** none.
- **Value:** low alone; cheap. **Risk:** docs churn with every CSP minor.

### B — Public ServiceNow craft store (S–M, mostly content)

A GitHub-backed store (e.g. `csp+https://github.com/IvanBBaev/servicenow-crafts`) served by the reference
`csp-backend-github`, seeded with 10–20 sanitized ServiceNow lessons we have verified in this project, e.g.:

- `servicenow-oauth__sso-custom-domain` — SSO-only user, custom domain needs `SN_ALLOWED_HOSTS`, no implicit password grant (2026-12-09 field case);
- `servicenow-rest__basic-auth-401-restriction` (N-75);
- `servicenow-table-api__keyset-count-once` — `sysparm_no_count` on later pages, ACL gaps in `X-Total-Count` (N-119);
- `servicenow-uib__…`, `servicenow-flows__…` from the explainer work; our 8 skills as linked/bundled assets (spec FAQ pattern).
- **Surface:** none in this repo. **Code:** none; authoring through `/csp:capture` + `/csp:share`.
- **Value:** first content-rich ServiceNow store on a ServiceNow-founded protocol (CS-8, CS-10) — visibility in
  the ServiceNow developer community; doubles as dogfooding for options C/D. **Risk:** content upkeep; every
  CSP minor may force a republish (CS-1); our own lessons must be cleaned by hand before the LLM clean (CS-6).

### C — Read-only CSP client inside the MCP server (M–L)

An opt-in package `crafts` behind `SN_CSP=1` (byte-identical surface when off, CS-11) with two read tools:
`servicenow_search_crafts` (bounded, quoted, lifecycle-labelled hits) and `servicenow_get_craft`
(pinned, verified fetch). Optional `craft://` resource. Unique value: brings crafts to **VS Code Copilot,
Cursor and Claude Desktop**, where the Agent Kit does not run (CS-4), and returns the craft _in the tool
result_, which is what made agents use it in craftbench (CS-7).

|               | C1 — adapter over the `csp` CLI                                                                                                        | C2 — native TypeScript client                                                                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How           | `csp craft search --output json`, `csp craft show <pinned> --output plain` (CLI verifies + audits)                                     | Spawn registered stdio backends (reuse `~/.csp/vault/config/{servers,stores}.yml` trust), `rpc.discover` version check, `stores/resolve`, `crafts/search`, `crafts/fetch`, full verification (CS-13), lifecycle state |
| Spec tracking | follows the installed CLI                                                                                                              | lockstep with every 0.x minor (CS-1)                                                                                                                                                                                  |
| Audit         | CLI's isolated LLM auditor: needs `claude`/`codex`/`devin` installed, up to 500 s per craft (CS-5) — **fails for a Copilot-only user** | ours to define: MCP elicitation (human approves the digest) and/or MCP sampling; conformance of a human-only audit is an open question for upstream                                                                   |
| Dependencies  | Python ≥ 3.11 + uv + gh on the user's machine                                                                                          | none new if JCS + canonical frontmatter are written in-house (~300–500 lines + RFC 8785 vectors); otherwise one small dep (footprint gate)                                                                            |
| Effort        | S–M                                                                                                                                    | L                                                                                                                                                                                                                     |

- **Policy:** read-only; no writes, no publish (publishing stays with the Agent Kit's human-approved flow).
- **Byte delta:** +0 B on measured profiles if flag-gated; ≈ +2.5–3.5 KB on `all` if made a regular package (O-10).

### D — ServiceNow instance as a CSP store (L–XL)

A second entry point `servicenow-mcp-ai csp-backend --stdio` serving `csp+https://<instance>/<store>` from an
instance, reusing profiles, auth, policy and the journal. Storage candidates: (a) the standard file layout as
attachments on one store record; (b) crafts as `kb_knowledge` articles (KB user criteria ≈ audience, retire ≈
deprecate); (c) a scoped table (installs something on the instance).

- **Hard parts:** writes need compare-and-swap on `expected_index_digest` — the Table API has no conditional
  update, so true CAS needs server-side script (scripted REST / script include) = installing code; 48 MiB
  publish frames; audience mapping to ACLs; table names unverified until O-5 (PDI).
- **Strategic:** the highest enterprise value (governance where the customer already runs ServiceNow) and
  explicitly advertised by CSP (CS-9) — which also makes it the most likely thing **ServiceNow builds itself**.
- **Byte delta:** +0 B (separate stdio entry, not an MCP tool).

### E — Capture bridge (out)

Turning our tool results (doctor findings, docs pages) into CSP drafts. Capture/mining is the Agent Kit's job
(`/csp:capture` reads transcripts); duplicating it adds surface without a protocol need. Listed for completeness.

## 5. Recommendation

1. **Now — A + B (no code, +0 B).** Seed the public ServiceNow store with 10–15 verified lessons, add the
   interop section, and measure use with craftbench-style probes. Cheapest way to own the "ServiceNow crafts"
   slot (CS-10) while the spec is moving (CS-1). Optionally apply to the CSP design-partner pilot.
2. **Next, gated — C2, read-only, behind `SN_CSP=1`.** Start when either CSP reaches a minor without format
   breaks or users ask. Native, not CLI-adapter, because C1's audit cannot run for the Copilot/Cursor users who
   are the reason to build C at all. Human-in-the-loop audit through elicitation, bound to the digest; raise
   the audit-conformance question upstream first (Discord / issue).
3. **Hold — D.** Revisit when CSP specifies HTTP transport + auth, or ServiceNow states its own plan for
   instance-hosted stores. A read-only KB-backed prototype is the only part worth doing earlier.

## 6. Items (registered in `project/roadmap.yaml` 2026-12-15)

### N-163 — CSP interop guidance (S) — CS-4, CS-6, CS-7, CS-14

- **Surface:** README + `docs/` section, llms-full regenerated. **Done when:** docs gate green. **Byte delta:** +0 B.

### N-164 — Public ServiceNow craft store (S–M) — CS-8, CS-10, O-26

- Lives outside this repo. **Done when:** store resolves through the reference GitHub backend, ≥ 10 crafts
  pass `csp validate` and the auditor, README links it. **Byte delta:** +0 B.

### N-165 — Read-only CSP client, flag-gated (L) — CS-1, CS-3, CS-11, CS-13, O-26

- **Surface:** package `crafts` (2 tools) registered only with `SN_CSP=1`; settings entry `since: NEXT`.
- **Done when:** passes the upstream data-model conformance cases; version mismatch, digest mismatch and
  revoked revision are rejected (spec "build a client" step 4); OFF surface byte-identical (test like
  `test/mcp-apps.test.js:107`). **Tests:** RFC 8785 vectors, canonical frontmatter round-trip, fake stdio backend.
- **Byte delta:** +0 B on every measured profile.

### N-166 — ServiceNow instance CSP backend (XL) — CS-9, O-27, O-5

- Held. Scope decided at O-27.

## 7. Owner gates (new)

| Gate | Decision                                                                                                                                                                 | Blocks              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| O-26 | Adopt CSP at all; publish a public ServiceNow craft store under the owner's account; which lessons may be published (client-derived field cases need extra sanitization) | N-163, N-164, N-165 |
| O-27 | Build an instance-hosted store (D): storage model, whether installing server-side script is acceptable, timing vs. ServiceNow's own plans                                | N-166               |

## 8. Explicitly out

- Publishing / revising crafts from MCP tools (stays with the Agent Kit's human-approved flow).
- Capture bridge (E).
- Implementing the CSP HTTP transport before the spec defines it.
- Shipping or installing the Python CLI from our package or plugin.

## 9. Sources

- Spec and implementations: https://github.com/craftsharingprotocol/craftsharingprotocol @ 2954bbf.
- Website: https://craftsharingprotocol.org/
- Press release: https://newsroom.servicenow.com/press-releases/details/2026/ServiceNow-releases-open-source-Craft-Sharing-Protocol-that-enables-enterprises-to-get-smarter-as-their-people-and-AI-agents-solve-problems/default.aspx
- The New Stack (mirror): https://github.com/rocksun/mwblog/blob/main/ai/servicenow-craft-sharing-protocol/servicenow-craft-sharing-protocol.en.md
- Futurum: https://futurumgroup.com/insights/servicenows-craft-sharing-protocol-captures-human-workflow-knowledge/
- craftbench: https://github.com/stephengharland/craftbench
- CraftGraph experiments: https://github.com/johnymontana/craft-sharing-experiments
