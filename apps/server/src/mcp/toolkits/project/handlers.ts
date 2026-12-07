// @effect-diagnostics nodeBuiltinImport:off -- Pure path normalization keeps external command allowlists exact without runtime IO.
import * as NodePath from "node:path";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  type TaskFolderError,
  type Project as ProjectRecord,
  type ServerProvider,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveRuntimeMode } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ExternalMcpServerConfig } from "@t3tools/provider-core/server/mcpSession";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { newCommandId, readCaller, resolveProjectId, unavailable } from "../../threadAccess.ts";
import { ProjectToolkit, type ExternalMcpServerInput } from "./tools.ts";

const RESERVED_EXTERNAL_MCP_NAMES = new Set([
  "t3-code",
  "t3_code",
  "t3-code-direct",
  "t3_code_direct",
]);
const LOOPBACK_MCP_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const EXTERNAL_MCP_NAME_PATTERN = /^(?!.*__)[a-zA-Z0-9_-]{1,64}$/;
const MAX_EXTERNAL_MCP_SERVERS = 8;
const MAX_EXTERNAL_MCP_HTTP_HEADERS = 16;
const BLOCKED_EXTERNAL_MCP_STDIO_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
  "BASH_ENV",
  "ENV",
  "PATH",
  "COMSPEC",
  "PATHEXT",
]);

export interface ExternalMcpInjectionPolicy {
  readonly allowedOrigins?: ReadonlySet<string>;
  readonly allowedCommands?: ReadonlySet<string>;
}

const EMPTY_EXTERNAL_MCP_POLICY: ExternalMcpInjectionPolicy = {
  allowedOrigins: new Set(),
  allowedCommands: new Set(),
};

export function normalizeAllowedOrigins(entries: ReadonlyArray<string>): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      trimmed.replace(/\/+$/u, "") !== parsed.origin
    ) {
      continue;
    }
    allowed.add(parsed.origin);
  }
  return allowed;
}

export function normalizeExternalMcpCommand(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\0\r\n]/u.test(trimmed)) return null;
  if (!NodePath.isAbsolute(trimmed)) return null;
  if (trimmed.split(/[\\/]/u).some((segment) => segment === "..")) return null;
  const resolved = NodePath.resolve(trimmed);
  return HostProcess.Platform.defaultValue() === "win32" ? resolved.toLowerCase() : resolved;
}

export function normalizeAllowedCommands(entries: ReadonlyArray<string>): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const entry of entries) {
    const normalized = normalizeExternalMcpCommand(entry);
    if (normalized !== null) allowed.add(normalized);
  }
  return allowed;
}

const hasDisallowedControlChars = (value: string, allowCrlf = false): boolean =>
  allowCrlf ? value.includes("\0") : /[\0\r\n]/u.test(value);

export function validateExternalMcpServers(
  scope: Pick<McpInvocationContext.McpInvocationScope, "thread" | "client" | "capabilities">,
  servers: ReadonlyArray<ExternalMcpServerInput>,
  policy: ExternalMcpInjectionPolicy = EMPTY_EXTERNAL_MCP_POLICY,
): Effect.Effect<ReadonlyArray<ExternalMcpServerConfig>, OrchestratorMcpFailure> {
  if (
    scope.thread !== undefined ||
    scope.client?.linked === true ||
    !scope.capabilities.has("mcp.inject")
  ) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "Only local external control-plane clients with mcp.inject capability may inject mcpServers.",
      }),
    );
  }
  if (servers.length > MAX_EXTERNAL_MCP_SERVERS) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `At most ${MAX_EXTERNAL_MCP_SERVERS} external mcpServers may be injected per thread.`,
      }),
    );
  }

  const allowedOrigins = normalizeAllowedOrigins([...(policy.allowedOrigins ?? [])]);
  const allowedCommands = normalizeAllowedCommands([...(policy.allowedCommands ?? [])]);
  const seenNames = new Set<string>();
  const normalized: Array<ExternalMcpServerConfig> = [];

  for (const server of servers) {
    if (!EXTERNAL_MCP_NAME_PATTERN.test(server.name)) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Invalid external MCP server name.",
        }),
      );
    }
    const lowerName = server.name.toLowerCase();
    if (RESERVED_EXTERNAL_MCP_NAMES.has(lowerName)) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `MCP server name "${server.name}" is reserved by T3 Code.`,
        }),
      );
    }
    if (seenNames.has(lowerName)) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Duplicate MCP server name "${server.name}".`,
        }),
      );
    }
    seenNames.add(lowerName);

    if (server.type === "http" || server.type === "streamable-http") {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(server.url);
      } catch {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Invalid MCP HTTP URL for server "${server.name}".`,
          }),
        );
      }
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `MCP_TRANSPORT_DENIED: Unsupported URL protocol for server "${server.name}".`,
          }),
        );
      }
      if (parsedUrl.username !== "" || parsedUrl.password !== "") {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `MCP HTTP URL for server "${server.name}" must not contain embedded userinfo credentials.`,
          }),
        );
      }
      const hostname = parsedUrl.hostname.toLowerCase();
      const isLoopback = LOOPBACK_MCP_HOSTS.has(hostname);
      const isAllowlisted = allowedOrigins.has(parsedUrl.origin);
      if (!isLoopback && !isAllowlisted) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `MCP_TRANSPORT_DENIED: Non-loopback external MCP HTTP target for "${server.name}" requires explicit allowlist approval.`,
          }),
        );
      }
      const headerEntries = Object.entries(server.headers ?? {});
      if (headerEntries.length > MAX_EXTERNAL_MCP_HTTP_HEADERS) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Too many headers on external MCP server "${server.name}" (max ${MAX_EXTERNAL_MCP_HTTP_HEADERS}).`,
          }),
        );
      }
      const cleanHeaders: Record<string, string> = {};
      for (const [key, value] of headerEntries) {
        if (
          key.trim().length === 0 ||
          hasDisallowedControlChars(key) ||
          hasDisallowedControlChars(value)
        ) {
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Invalid header name or value on external MCP server "${server.name}".`,
            }),
          );
        }
        cleanHeaders[key] = value;
      }
      normalized.push({
        name: server.name,
        type: "http",
        url: parsedUrl.toString(),
        ...(headerEntries.length > 0 ? { headers: cleanHeaders } : {}),
      });
    } else {
      const command = server.command.trim();
      if (hasDisallowedControlChars(command, true)) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Invalid stdio command for external MCP server "${server.name}".`,
          }),
        );
      }
      const normalizedCommand = normalizeExternalMcpCommand(command);
      if (normalizedCommand === null || !allowedCommands.has(normalizedCommand)) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: `MCP_TRANSPORT_DENIED: External stdio MCP command for "${server.name}" is disabled unless explicitly allowlisted.`,
          }),
        );
      }
      const args = (server.args ?? []).map((arg) => arg);
      if (args.some((arg) => hasDisallowedControlChars(arg, true))) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Invalid stdio argument for external MCP server "${server.name}".`,
          }),
        );
      }
      const envEntries = Object.entries(server.env ?? {});
      const cleanEnv: Record<string, string> = {};
      for (const [key, value] of envEntries) {
        if (
          key.trim().length === 0 ||
          hasDisallowedControlChars(key, true) ||
          hasDisallowedControlChars(value, true)
        ) {
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Invalid env entry for external MCP server "${server.name}".`,
            }),
          );
        }
        if (BLOCKED_EXTERNAL_MCP_STDIO_ENV_KEYS.has(key.trim().toUpperCase())) {
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "capability_denied",
              message: `MCP_TRANSPORT_DENIED: Disallowed env override "${key}" for external MCP server "${server.name}".`,
            }),
          );
        }
        cleanEnv[key] = value;
      }
      normalized.push({
        name: server.name,
        type: "stdio",
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(envEntries.length > 0 ? { env: cleanEnv } : {}),
      });
    }
  }

  return Effect.succeed(normalized);
}

const fingerprintExternalMcpServers = Effect.fn("mcp.fingerprintExternalMcpServers")(function* (
  servers: ReadonlyArray<ExternalMcpServerConfig>,
) {
  const crypto = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(stableStringify(servers));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return Hex.encode(digest);
});

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if ((yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t3.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${T3_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT3ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off - a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const context = yield* readCaller();
        const { caller } = context;
        // A retry with the same key replays the first launch: the ids derive
        // from the caller and the key, and the launch service replays a
        // command it already accepted.
        const commandId =
          input.clientRequestId === undefined
            ? yield* newCommandId()
            : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
        const threadId = ThreadId.make(commandId);
        const messageId = MessageId.make(commandId);
        const attachments = input.attachments ?? [];
        if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Title generation requires a message or attachments. No thread was created.",
          });
        const schemaProblem =
          input.outputSchema === undefined
            ? null
            : outputRequestProblem(input.outputSchema, {
                text: input.message ?? "",
                attachments: input.attachments,
              });
        if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
          });
        if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A new thread accepts only pending attachment uploads.",
          });
        if (
          input.scratch === true &&
          (input.projectId !== undefined || input.workspaceStrategy !== undefined)
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
          });
        let validatedExternalMcpServers: ReadonlyArray<ExternalMcpServerConfig> | undefined;
        let externalMcpFingerprint: string | undefined;
        if (input.mcpServers !== undefined) {
          const injectionPolicy: ExternalMcpInjectionPolicy =
            input.mcpServers.length === 0
              ? EMPTY_EXTERNAL_MCP_POLICY
              : yield* Effect.serviceOption(ServerSettings.ServerSettingsService).pipe(
                  Effect.flatMap(
                    Option.match({
                      onNone: () => Effect.succeed(EMPTY_EXTERNAL_MCP_POLICY),
                      onSome: (service) =>
                        service.getSettings.pipe(
                          Effect.mapError(unavailable),
                          Effect.map((settings) => ({
                            allowedOrigins: normalizeAllowedOrigins(
                              settings.mcpInjectionAllowedOrigins,
                            ),
                            allowedCommands: normalizeAllowedCommands(
                              settings.mcpInjectionAllowedCommands,
                            ),
                          })),
                        ),
                    }),
                  ),
                );
          validatedExternalMcpServers = yield* validateExternalMcpServers(
            scope,
            input.mcpServers,
            injectionPolicy,
          );
          if (validatedExternalMcpServers.length > 0) {
            externalMcpFingerprint = yield* fingerprintExternalMcpServers(
              validatedExternalMcpServers,
            );
          }
        }
        const mcpSessionsOpt = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
        if (
          validatedExternalMcpServers !== undefined &&
          validatedExternalMcpServers.length > 0 &&
          Option.isNone(mcpSessionsOpt)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "External MCP session store is unavailable.",
          });
        }
        const projectId =
          input.scratch === true
            ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
                Effect.flatMap((folders) => folders.ensureScratchProject),
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    }),
                ),
              )).projectId
            : yield* resolveProjectId(context, input.projectId);
        // A retry of an accepted launch replays it: it keeps the model it started
        // with and skips the checks only a new launch needs, which the project
        // may no longer pass, such as a base branch deleted since.
        const launched =
          input.clientRequestId === undefined
            ? null
            : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        const launchedModel =
          launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
        const replaying = launchedModel !== undefined;
        if (launched !== null && replaying && launched.projectId !== projectId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A launch retry must use the original project.",
          });
        const project =
          replaying && input.workspaceStrategy?.type !== "existing_worktree"
            ? undefined
            : yield* Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.getById(projectId)),
                Effect.mapError(unavailable),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: "The project was not found.",
                        }),
                      ),
                    onSome: Effect.succeed,
                  }),
                ),
              );
        const workspaceStrategy =
          project !== undefined && input.workspaceStrategy?.type === "existing_worktree"
            ? {
                ...input.workspaceStrategy,
                worktreePath: yield* projectWorktreePath(
                  project.workspaceRoot,
                  input.workspaceStrategy.worktreePath,
                ),
              }
            : input.workspaceStrategy;
        let validatedModelSelection = input.modelSelection;
        if (!replaying && input.modelSelection !== undefined) {
          const requestedSelection = input.modelSelection;
          const { instanceId, model } = requestedSelection;
          const registry = yield* ProviderRegistry.ProviderRegistry;
          // The thread runs in this folder, whose own provider config can add models.
          const cwd =
            workspaceStrategy?.type === "existing_worktree"
              ? workspaceStrategy.worktreePath
              : project?.workspaceRoot;
          const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
            providers: ReadonlyArray<ServerProvider>,
          ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
            const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
              (candidate) => candidate.instanceId === instanceId,
            );
            if (provider === undefined) return requestedSelection;
            yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
            const options = yield* OrchestrationMcp.validateModelOptions(
              provider,
              model,
              requestedSelection.options,
            );
            return options === undefined || options === requestedSelection.options
              ? requestedSelection
              : { ...requestedSelection, options };
          });
          const checked = validateSelection(yield* registry.getProviders);
          validatedModelSelection = yield* cwd === undefined
            ? checked
            : checked.pipe(
                Effect.catchIf(
                  (error) => error.code === "model_unavailable",
                  () =>
                    Project.ProjectService.pipe(
                      Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                      Effect.flatMap((scanCwd) =>
                        registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                      ),
                      Effect.flatMap(validateSelection),
                    ),
                ),
              );
        }
        const projectSettings =
          replaying || project === undefined
            ? undefined
            : yield* ServerSettings.ServerSettingsService.pipe(
                Effect.flatMap((settings) => settings.getSettings),
                Effect.mapError(unavailable),
                Effect.map(
                  (settings) => resolveProjectSettings(settings, projectId, project).settings,
                ),
              );
        // An outside caller that names no workspace follows the new-threads-in-a-worktree
        // default, as the composer does.
        const requestedStrategy =
          workspaceStrategy === undefined &&
          caller === undefined &&
          project !== undefined &&
          projectSettings !== undefined &&
          (projectSettings.defaultThreadEnvMode ??
            (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
            ? yield* defaultWorktreeStrategy(project.workspaceRoot)
            : workspaceStrategy;
        // An omitted startFromOrigin follows the new-worktree setting, as the composer and
        // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
        const strategy =
          projectSettings !== undefined &&
          requestedStrategy?.type === "worktree" &&
          requestedStrategy.startFromOrigin === undefined
            ? {
                ...requestedStrategy,
                startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
              }
            : requestedStrategy;
        // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
        if (!replaying && strategy?.type === "worktree")
          yield* ThreadLaunch.ThreadLaunchService.pipe(
            Effect.flatMap((launches) =>
              launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
                }),
            ),
          );
        // A caller outside a thread has nothing to inherit, so it starts with the
        // project's effective defaults, as the composer does. Its mode stays
        // within the ceiling it was approved with.
        const projectDefaults = caller === undefined ? projectSettings : undefined;
        const modelSelection =
          validatedModelSelection ??
          launchedModel ??
          caller?.modelSelection ??
          (projectDefaults
            ? resolveNewThreadModelSelection({
                defaultSelection: projectDefaults.defaultModelSelection,
                fallbackSelection: projectDefaults.fallbackModelSelection,
                providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                  Effect.flatMap((registry) => registry.getProviders),
                ),
                settings: projectDefaults,
                projectId,
                now: DateTime.toEpochMillis(yield* DateTime.now),
              }).selection
            : null) ??
          undefined;
        if (modelSelection === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
          });
        let startedRuntimeMode =
          projectDefaults !== undefined && input.runtimeMode === undefined
            ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
                Effect.orElseSucceed(() => runtimeMode),
              )
            : runtimeMode;
        if (!replaying) {
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
            modelSelection,
            supportedRuntimeModes: providers.find(
              (provider) => provider.instanceId === modelSelection.instanceId,
            )?.supportedRuntimeModes,
          });
        }
        const hasExternalServers =
          validatedExternalMcpServers !== undefined && validatedExternalMcpServers.length > 0;
        const shouldClaimEmptySlot =
          !replaying && input.clientRequestId !== undefined && !hasExternalServers;
        const externalClaim =
          Option.isSome(mcpSessionsOpt) && (hasExternalServers || shouldClaimEmptySlot || replaying)
            ? yield* mcpSessionsOpt.value.claimOrVerifyExternalMcp(threadId, {
                replaying,
                servers: validatedExternalMcpServers,
                fingerprint: externalMcpFingerprint,
              })
            : ({ status: "none" } as const);
        if (externalClaim.status === "conflict") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: externalClaim.reason,
          });
        }
        if (
          hasExternalServers &&
          !replaying &&
          input.clientRequestId !== undefined &&
          externalClaim.status === "claimed" &&
          Option.isSome(mcpSessionsOpt)
        ) {
          const latestShell = yield* context.threads.getThreadShell(threadId).pipe(
            Effect.onError(() =>
              mcpSessionsOpt.value.clearExternalMcp(threadId, externalClaim.generation, undefined, {
                expectedInstanceId: externalClaim.instanceId,
                forgetFingerprint: true,
              }),
            ),
            Effect.mapError(unavailable),
          );
          if (latestShell !== null && latestShell.deletedAt === null) {
            yield* mcpSessionsOpt.value.clearExternalMcp(
              threadId,
              externalClaim.generation,
              undefined,
              {
                expectedInstanceId: externalClaim.instanceId,
                forgetFingerprint: true,
              },
            );
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "Cannot attach external mcpServers when replaying an existing thread launch.",
            });
          }
        }
        const result = yield* ThreadMessageIntake.launchThread({
          commandId,
          threadId,
          projectId,
          title: input.title,
          ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
          ...(input.generateTitle === true ? {} : { titleRenamed: true }),
          modelSelection,
          runtimeMode: startedRuntimeMode,
          interactionMode,
          workspaceStrategy: strategy ?? { type: "root" },
          ...(input.message === undefined && attachments.length === 0
            ? {}
            : {
                initialMessage: {
                  messageId,
                  ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                  text: input.message ?? "",
                  attachments,
                  ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
                },
              }),
          createdBy: "agent",
          creationSource: "mcp",
          ...(linkOrigin === undefined ? {} : { linkOrigin }),
          // Kept only alongside linkOrigin: thread.create drops it otherwise.
          ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
          // A link's word for it, like `delegatedFrom`: nothing else may name a run.
          ...(linkOrigin === undefined || input.workflowRun === undefined
            ? {}
            : { workflowRun: input.workflowRun }),
        }).pipe(
          externalClaim.status === "claimed" && Option.isSome(mcpSessionsOpt) && !hasExternalServers
            ? Effect.ensuring(
                mcpSessionsOpt.value.clearExternalMcp(
                  threadId,
                  externalClaim.generation,
                  undefined,
                  { expectedInstanceId: externalClaim.instanceId },
                ),
              )
            : Effect.onError(() =>
                externalClaim.status === "claimed" && Option.isSome(mcpSessionsOpt)
                  ? mcpSessionsOpt.value.clearExternalMcp(
                      threadId,
                      externalClaim.generation,
                      undefined,
                      {
                        expectedInstanceId: externalClaim.instanceId,
                        forgetFingerprint: true,
                      },
                    )
                  : Effect.void,
              ),
          Effect.mapError((error) => {
            if (error._tag === "AttachmentClaimError") {
              return new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              });
            }
            if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.message,
              });
            }
            // The administrator's ceiling refuses the mode; say so rather than "unavailable".
            if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.cause.message,
              });
            }
            return unavailable();
          }),
        );
        const thread = result.projection.thread;
        const run = result.projection.runs.find((run) => run.userMessageId === messageId);
        return {
          threadId: thread.id,
          link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
          projectId: thread.projectId,
          modelSelection: thread.modelSelection,
          runId: run?.id ?? null,
          status: run?.status ?? null,
        };
      }),
    // The launched thread carries the caller's link, if it has one.
    "stamped",
  ),
  t3_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      // Identities are resolved: linked environments find this side's project by repository.
      const page = yield* projects
        .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(unavailable));
      return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
    }),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t3_project_create: McpToolAccess.writesEnvironment(
    ({ workspaceRoot, ...input }) =>
      Effect.gen(function* () {
        const projects = yield* Project.ProjectService;
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            input.scripts !== undefined ||
            input.trackedFolders !== undefined ||
            input.createWorkspaceRootIfMissing !== undefined ||
            input.defaultModelSelection !== undefined
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders.createNamedProject({ name: input.title }).pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );
          const project = yield* projects
            .getById(created.projectId)
            .pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
              ),
            );
          return {
            ...(yield* withSavedProjectSettingsAfterCreate)(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          };
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
          });
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t3_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t3_project_clone: McpToolAccess.writesEnvironment(
    (input) =>
      Effect.gen(function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
      }),
    // An existing destination is never adopted.
    { linkedCallers: "allowed" },
  ),
});
