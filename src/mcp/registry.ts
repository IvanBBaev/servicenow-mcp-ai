import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import {
  callExtraFromContext,
  runSpec,
  buildInputSchema,
  buildOutputSchema,
  type AnyToolSpec,
  type PackageSpec,
} from "./define.js";
import {
  legacyToolNames,
  TOOL_OVERLAPS,
  TOOL_RENAMES,
  v2UpgradeHint,
  type ToolRename,
} from "./naming.js";
import {
  registerAdminResources,
  registerSchemaResources,
  registerTableResources,
  registerDocsResources,
  registerExportsResource,
  registerInstanceResources,
  registerArtifactResources,
  registerToolsReferenceResource,
  registerToolReferenceTemplate,
  type ToolReferenceDetail,
} from "./resources.js";
import { registerSkillResources } from "./skills.js";
import { linkToolView, mcpAppsEnabled, registerAppResources } from "./apps.js";
import {
  hideFromToolsList,
  leanJsonSchema,
  wireLeanToolsList,
} from "./lean-list.js";
import { specs as tableSpecs } from "../tools/table.js";
import { specs as metaSpecs } from "../tools/meta.js";
import { specs as aggregateSpecs } from "../tools/aggregate.js";
import { specs as attachmentSpecs } from "../tools/attachment.js";
import { specs as importsetSpecs } from "../tools/importset.js";
import { specs as batchSpecs } from "../tools/batch.js";
import { specs as catalogSpecs } from "../tools/catalog.js";
import { specs as changeSpecs } from "../tools/change.js";
import { specs as knowledgeSpecs } from "../tools/knowledge.js";
import { specs as cmdbSpecs } from "../tools/cmdb.js";
import { specs as scriptSpecs } from "../tools/scripts.js";
import { specs as flowSpecs } from "../tools/flows.js";
import { specs as codecheckSpecs } from "../tools/codecheck.js";
import { specs as docsSpecs } from "../tools/docs.js";
import { specs as instanceSpecs } from "../tools/instance.js";
import { specs as emailSpecs } from "../tools/email.js";
import { specs as atfSpecs } from "../tools/atf.js";
import { specs as revertSpecs } from "../tools/revert.js";
import { specs as artifactsSpecs } from "../tools/artifacts.js";
import { specs as updatesetsSpecs } from "../tools/updatesets.js";
import { specs as cicdSpecs } from "../tools/cicd.js";
import { specs as accessSpecs } from "../tools/access.js";
import { specs as opsSpecs } from "../tools/ops.js";
import { specs as historySpecs } from "../tools/history.js";
import { specs as propertiesSpecs } from "../tools/properties.js";
import { specs as directorySpecs } from "../tools/directory.js";
import { specs as uiSpecs } from "../tools/ui.js";
import { specs as adminSpecs } from "../tools/admin.js";
import { specs as craftSpecs } from "../tools/crafts.js";
import { readBool } from "../core/settings-manifest.js";
import {
  ALL_PACKAGES,
  effectivePackages,
  resolveEnabledPackages,
} from "./package-policy.js";
import { logger } from "../core/logging.js";
import { timeToolCall } from "../core/metrics.js";
import { runWithRuntime, type Runtime } from "../core/runtime.js";
import {
  acceptsRunAsTask,
  requestTaskStore,
  runMaybeAsTask,
  taskStoreFor,
  withTaskInput,
  withTaskOutput,
  type TaskCallExtra,
} from "./tasks.js";
import { resultHintMeta } from "./result-hints.js";
import { structuredResults } from "../core/settings.js";
import {
  PackageSession,
  bindPackageSession,
  enableResourceSubscriptions,
  packageSessionOf,
} from "./packages.js";
import { ServiceNowError } from "../core/errors.js";

export { ALL_PACKAGES, effectivePackages, resolveEnabledPackages };

/**
 * The package manifest (A2-1): a package is ONE object — its tools plus its
 * optional MCP resources. Plugging a package in or out touches exactly this
 * list; registration, gating, docs generators and snapshot tests all read it.
 * Admin stays last so the generated README keeps its ordering.
 */
export const PACKAGES: PackageSpec[] = [
  { name: "table", tools: tableSpecs, resources: registerTableResources },
  { name: "schema", tools: metaSpecs, resources: registerSchemaResources },
  { name: "aggregate", tools: aggregateSpecs },
  { name: "attachment", tools: attachmentSpecs },
  { name: "importset", tools: importsetSpecs },
  { name: "batch", tools: batchSpecs },
  { name: "catalog", tools: catalogSpecs },
  { name: "change", tools: changeSpecs },
  { name: "knowledge", tools: knowledgeSpecs },
  { name: "cmdb", tools: cmdbSpecs },
  { name: "scripts", tools: scriptSpecs },
  { name: "flows", tools: flowSpecs },
  { name: "codecheck", tools: codecheckSpecs },
  {
    name: "docs",
    tools: docsSpecs,
    // N-76: the Agent Skills (skill://) ride on the docs package.
    resources: (server) => {
      registerDocsResources(server);
      registerSkillResources(server);
    },
  },
  {
    name: "instance",
    tools: instanceSpecs,
    resources: registerInstanceResources,
  },
  { name: "email", tools: emailSpecs },
  { name: "atf", tools: atfSpecs },
  { name: "revert", tools: revertSpecs },
  {
    name: "artifacts",
    tools: artifactsSpecs,
    resources: registerArtifactResources,
  },
  { name: "updatesets", tools: updatesetsSpecs },
  { name: "cicd", tools: cicdSpecs },
  { name: "access", tools: accessSpecs },
  { name: "ops", tools: opsSpecs },
  { name: "history", tools: historySpecs },
  { name: "properties", tools: propertiesSpecs },
  { name: "directory", tools: directorySpecs },
  { name: "ui", tools: uiSpecs },
  { name: "admin", tools: adminSpecs, resources: registerAdminResources },
];

// Invariant: a tool's own package tag must match the manifest entry it sits in.
for (const pkg of PACKAGES) {
  for (const tool of pkg.tools) {
    if (tool.package !== pkg.name) {
      throw new ServiceNowError(
        `Tool ${tool.name} is tagged '${tool.package}' but listed under package '${pkg.name}'.`,
        undefined,
        undefined,
        { code: "INTERNAL_ERROR" },
      );
    }
  }
}

/**
 * N-165: the read-only CSP client tools. They are not a manifest package:
 * registered only under SN_CSP=1 (and not when SN_PACKAGES_DENY names
 * `crafts`), so tools/list, the package counts and the generated docs are
 * unchanged by default.
 */
export const CRAFT_TOOLS: readonly AnyToolSpec[] = craftSpecs;

/** Whether SN_CSP is on (read per server build, like the other flags). */
export function cspEnabled(): boolean {
  return readBool("SN_CSP");
}

/** Every tool of every package, flattened from the package manifest. */
export const ALL_TOOLS: AnyToolSpec[] = PACKAGES.flatMap((p) => p.tools);

// Invariant: the static package list (package-policy.ts, read by the status
// payload without loading the tools) matches this manifest, in order.
{
  const manifest = PACKAGES.map((p) => p.name).filter((n) => n !== "admin");
  if (manifest.join() !== ALL_PACKAGES.join()) {
    throw new ServiceNowError(
      `PACKAGE_NAMES (${ALL_PACKAGES.join(", ")}) does not match the package manifest (${manifest.join(", ")}).`,
      undefined,
      undefined,
      { code: "INTERNAL_ERROR" },
    );
  }
}

/** Compact description of one registered tool (docs generator, snapshot tests). */
export interface ToolInfo {
  package: string;
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  /** The full MCP annotations as registered (snapshot-tested in M-6). */
  annotations: Record<string, unknown>;
}

/** Enumerate every tool with its package, straight from the manifest. */
export function describeAllTools(): ToolInfo[] {
  return ALL_TOOLS.map((spec) => ({
    package: spec.package,
    name: spec.name,
    title: spec.title,
    description: spec.description,
    readOnly: spec.annotations.readOnlyHint === true,
    annotations: { ...spec.annotations },
  }));
}

/**
 * A tool's registered JSON Schemas as tools/list publishes them, except that
 * the outputSchema is the full shape (N-60: the wire carries its shallow form).
 */
export interface ToolSchemas {
  name: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

/**
 * M-6: the input (and output) JSON Schema of every tool, converted the way
 * the SDK converts them for tools/list — pinned by the manifest v2 fixture.
 * Kept apart from describeAllTools(), which also feeds the status payload.
 */
export function describeToolSchemas(): ToolSchemas[] {
  return ALL_TOOLS.map(toolSchemas);
}

/**
 * N-35: a zod schema as JSON Schema the way SDK v2 publishes it in
 * tools/list — zod's Standard JSON Schema, target draft 2020-12.
 */
function wireJsonSchema(
  schema: z.ZodType,
  io: "input" | "output",
): Record<string, unknown> {
  return schema["~standard"].jsonSchema[io]({ target: "draft-2020-12" });
}

/** One tool's JSON Schemas (describeToolSchemas, per spec). */
function toolSchemas(spec: AnyToolSpec): ToolSchemas {
  const output = buildOutputSchema(spec);
  return {
    name: spec.name,
    // N-58: the lean form, as the wired tools/list handler publishes it
    // (N-60: the output schema before its shallow wire form).
    inputSchema: leanJsonSchema(
      wireJsonSchema(buildInputSchema(spec, { legacy: false }), "input"),
    ),
    ...(output
      ? {
          outputSchema: leanJsonSchema(wireJsonSchema(output, "output")),
        }
      : {}),
  };
}

/** N-37: reference details per tool name, built on the first read. */
let toolDetails: Map<string, ToolReferenceDetail> | undefined;

/**
 * N-37: one tool's schemas and naming metadata for
 * servicenow://reference/tools/{name}; the schemas are converted once.
 */
export function describeToolDetail(
  name: string,
): ToolReferenceDetail | undefined {
  if (!toolDetails) {
    const naming = new Map(describeNaming().tools.map((n) => [n.name, n]));
    toolDetails = new Map(
      ALL_TOOLS.map((spec) => {
        const { inputSchema, outputSchema } = toolSchemas(spec);
        const { legacyParams, deprecatedParams, overlap } =
          naming.get(spec.name) ?? {};
        return [
          spec.name,
          {
            inputSchema,
            ...(outputSchema ? { outputSchema } : {}),
            ...(legacyParams ? { legacyParams } : {}),
            ...(deprecatedParams ? { deprecatedParams } : {}),
            ...(overlap ? { overlap } : {}),
          },
        ];
      }),
    );
  }
  return toolDetails.get(name);
}

/** M-7: one tool's naming metadata for the manifest. */
export interface ToolNamingInfo {
  name: string;
  /** v2 parameter names accepted only under SN_LEGACY_TOOL_NAMES=1 (old -> new). */
  legacyParams?: Record<string, string>;
  /** Deprecated parameter aliases accepted always (old -> new). */
  deprecatedParams?: Record<string, string>;
  /** Why the tool is kept although it overlaps another (TE-4). */
  overlap?: string;
}

/**
 * M-7: the naming contract — every v2 -> v3 tool rename and, per tool, its
 * parameter aliases and overlap reason. Feeds manifest v4.
 */
export function describeNaming(): {
  renames: ToolRename[];
  tools: ToolNamingInfo[];
} {
  return {
    renames: TOOL_RENAMES.map((r) => ({ ...r })),
    tools: ALL_TOOLS.map((spec) => {
      const overlap = TOOL_OVERLAPS[spec.name];
      return {
        name: spec.name,
        ...(spec.legacyParams
          ? { legacyParams: { ...spec.legacyParams } }
          : {}),
        ...(spec.deprecatedParams
          ? { deprecatedParams: { ...spec.deprecatedParams } }
          : {}),
        ...(overlap ? { overlap } : {}),
      };
    }),
  };
}

/**
 * The tool specs this process registers under the current package policy:
 * `admin` always, else the enabled packages minus the write tools of a
 * read-only package. Shared by `registerAllTools` and the M-1 server
 * instructions, so the advertised count is the registered one.
 */
export function activeToolSpecs(log = false): AnyToolSpec[] {
  const { enabled, readOnly } = effectivePackages();
  const enabledSet = new Set(enabled);
  const readOnlySet = new Set(readOnly);
  return ALL_TOOLS.filter((spec) => {
    if (spec.package === "admin") return true;
    if (!enabledSet.has(spec.package)) return false;
    if (
      readOnlySet.has(spec.package) &&
      spec.annotations.readOnlyHint !== true
    ) {
      if (log) {
        logger.debug("Write tool skipped (package is read-only)", {
          tool: spec.name,
          package: spec.package,
        });
      }
      return false;
    }
    return true;
  });
}

/**
 * Whether the policy axes allow `spec` to exist in this process at all: admin
 * always; otherwise its package is not denied, and a read-only package keeps
 * only its read tools. M-5 registers exactly this set up front and toggles it.
 */
function policyPermits(
  spec: AnyToolSpec,
  denied: ReadonlySet<string>,
  readOnly: ReadonlySet<string>,
): boolean {
  if (spec.package === "admin") return true;
  if (denied.has(spec.package)) return false;
  return !(
    readOnly.has(spec.package) && spec.annotations.readOnlyHint !== true
  );
}

/**
 * Register the always-on admin tools plus every manifest tool the package
 * policy permits (not in SN_PACKAGES_DENY; only read tools of a package in
 * SN_PACKAGES_READONLY). Tools of packages SN_TOOL_PACKAGES does not enable
 * are registered disabled (M-5), so tools/list is unchanged until a client
 * calls servicenow_enable_package; the handles live in a PackageSession.
 *
 * Every tool call runs bound to `runtime` (E-3): the caches, queue, breakers,
 * dispatchers and telemetry it touches are that runtime's, whatever the
 * process-wide default is — the seam H-7 uses for per-session state.
 */
export function registerAllTools(
  server: McpServer,
  runtime: Runtime,
  options: { leanList?: boolean } = {},
): void {
  const { enabled, denied, readOnly } = effectivePackages();
  const deniedSet = new Set(denied);
  const readOnlySet = new Set(readOnly);
  const session = new PackageSession(
    server,
    ALL_PACKAGES,
    new Set(enabled),
    deniedSet,
    readOnlySet,
  );
  // Logs the read-only skips of the configured surface, as before M-5.
  activeToolSpecs(true);

  const legacy = legacyToolNames();
  // N-50: under SN_MCP_APPS=1 the tools with a view link to it (_meta.ui).
  const apps = mcpAppsEnabled();
  const register = (
    spec: AnyToolSpec,
    name: string,
    title: string,
    description: string,
    onCall?: () => void,
    fixedArgs?: Readonly<Record<string, string>>,
    v2Name = false,
  ) => {
    // N-65: the large readers' result-size hint (SN_RESULT_SIZE_HINTS).
    const hint = resultHintMeta(spec.name);
    // N-39: SN_STRUCTURED=false publishes no outputSchema (runSpec then drops
    // structuredContent, which a declared schema would require).
    const structured = spec.output && structuredResults();
    return server.registerTool(
      name,
      {
        title,
        description,
        annotations: spec.annotations,
        // M-8: a real strict z.object (no cast) — see buildInputSchema. Every
        // tool also gets the automatic `instance` (profile) parameter (MI-3),
        // unless its own schema already uses that name.
        // M-9: `run_as_task` only when SN_EXPERIMENTAL_TASKS is on.
        // M-7: the legacy parameter names only when SN_LEGACY_TOOL_NAMES is on,
        // or on a v2 tool name (B2), which a v2 caller uses with v2 arguments.
        inputSchema: withTaskInput(
          spec,
          buildInputSchema(spec, { legacy: legacy || v2Name }),
        ),
        // M-6: a passthrough z.object — see buildOutputSchema.
        ...(structured
          ? { outputSchema: withTaskOutput(spec, buildOutputSchema(spec)!) }
          : {}),
        ...(hint ? { _meta: hint } : {}),
      },
      // M-3: the whole SDK `extra` reaches runSpec — cancellation signal,
      // progressToken + sendNotification, request and session ids.
      // E-5: every call is timed into the runtime's per-tool statistics.
      // M-9: `run_as_task:true` returns a task handle and runs in background.
      (callArgs, ctx) => {
        onCall?.();
        // N-64: a merged tool's alias pins the argument that selects it.
        const args = fixedArgs ? { ...callArgs, ...fixedArgs } : callArgs;
        const extra: TaskCallExtra = callExtraFromContext(ctx, server);
        if (v2Name) extra.legacyName = true;
        if (acceptsRunAsTask(spec)) {
          extra.taskStore = requestTaskStore(
            taskStoreFor(runtime),
            ctx.mcpReq.id,
            { method: ctx.mcpReq.method, params: { name, arguments: args } },
            ctx.sessionId,
          );
        }
        return runWithRuntime(runtime, () =>
          runMaybeAsTask(spec, args, extra, (a, e) =>
            timeToolCall(spec.name, () => runSpec(spec, a, e)),
          ),
        );
      },
    );
  };

  for (const spec of ALL_TOOLS) {
    if (!policyPermits(spec, deniedSet, readOnlySet)) continue;
    const handle = register(spec, spec.name, spec.title, spec.description);
    if (apps) linkToolView(server, spec, handle);
    session.addTool(spec.package, spec.name, handle);
  }
  if (cspEnabled()) {
    for (const spec of CRAFT_TOOLS) {
      if (policyPermits(spec, deniedSet, readOnlySet)) {
        register(spec, spec.name, spec.title, spec.description);
      }
    }
  }

  // M-7 (B2): every v2 name is an alias that dispatches to its v3 tool (same
  // handler, logged under the v3 name, v2 parameter names accepted; N-64:
  // plus the merged tool's fixed arguments) and follows that tool's package.
  // Eased for 2.x upgrades (owner, 2026-10-14): the aliases always answer
  // tools/call, but tools/list shows them only under SN_LEGACY_TOOL_NAMES=1,
  // so the default surface costs nothing.
  const hidden = new Set<string>();
  {
    const byName = new Map(ALL_TOOLS.map((s) => [s.name as string, s]));
    for (const rename of TOOL_RENAMES) {
      const spec = byName.get(rename.to);
      if (!spec || !policyPermits(spec, deniedSet, readOnlySet)) continue;
      let warned = false;
      // N-64: a merged tool's alias names the arguments that replace it.
      const use = rename.args
        ? `${spec.name} with ${Object.entries(rename.args)
            .map(([k, v]) => `${k}: "${v}"`)
            .join(", ")}`
        : spec.name;
      const handle = register(
        spec,
        rename.from,
        `${spec.title} (deprecated name)`,
        // N-64: the alias carries no copy of the description — it only points
        // at the tool to call, so the legacy surface grows by a line per name.
        `Deprecated alias of ${spec.name} (SN_LEGACY_TOOL_NAMES=1); use ${use}.`,
        () => {
          if (warned) return;
          warned = true;
          logger.warn(
            `Tool ${rename.from} is a deprecated alias — use ${use}.${v2UpgradeHint()}`,
          );
        },
        rename.args,
        true,
      );
      if (apps) linkToolView(server, spec, handle);
      session.addAlias(spec.package, handle);
      if (!legacy) hidden.add(rename.from);
    }
  }
  bindPackageSession(session, runtime);
  hideFromToolsList(server, hidden);
  // N-58 (O-10 (b)): tools/list goes out in the lean form. `leanList: false`
  // keeps the SDK's own list, for measurements against the raw surface.
  if (options.leanList !== false) wireLeanToolsList(server);

  logger.info("Tools registered", {
    packages: enabled,
    deniedPackages: denied,
    readOnlyPackages: readOnly,
  });
}

/**
 * Register package-scoped MCP resources declaratively from the manifest:
 * the admin (status) resource and the tool reference (M-4) are always on;
 * the rest follow the same enabled/denied package policy as the tools. With
 * a package session (M-5) they follow its live state instead, and the server
 * declares resources.subscribe for servicenow://status updates.
 */
export function registerResources(server: McpServer): void {
  const session = packageSessionOf(server);
  const policy = effectivePackages();
  const enabledSet = new Set(policy.enabled);
  const deniedSet = new Set(policy.denied);
  // N-38: the always-on resources first, the package resources last and in
  // manifest order, so resources/list keeps one order across package toggles.
  for (const pkg of PACKAGES) {
    if (pkg.name === "admin") pkg.resources?.(server);
  }
  // N-50: the ui:// MCP Apps views, only under SN_MCP_APPS=1.
  if (mcpAppsEnabled()) registerAppResources(server);
  const reference = () => ({
    tools: describeAllTools(),
    ...effectivePackages(),
    ...(session?.modified() ? { enabled: session.enabledPackages() } : {}),
  });
  registerToolsReferenceResource(server, reference);
  // N-37: the full definition of one tool, for lean descriptions to point at.
  registerToolReferenceTemplate(server, {
    reference,
    detail: describeToolDetail,
    renames: TOOL_RENAMES,
  });
  // N-65: file deliveries stay readable without the docs package, unless
  // docs is denied outright.
  if (!deniedSet.has("docs")) registerExportsResource(server);
  for (const pkg of PACKAGES) {
    if (!pkg.resources || pkg.name === "admin") continue;
    if (session) {
      if (!deniedSet.has(pkg.name))
        session.addResources(pkg.name, pkg.resources);
    } else if (enabledSet.has(pkg.name)) pkg.resources(server);
  }
  if (session) enableResourceSubscriptions(server);
}
