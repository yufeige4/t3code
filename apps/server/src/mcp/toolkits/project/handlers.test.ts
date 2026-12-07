// @effect-diagnostics nodeBuiltinImport:off - a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  GitCommandError,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  readonly mcpInjectionAllowedOrigins?: ReadonlyArray<string>;
  readonly mcpInjectionAllowedCommands?: ReadonlyArray<string>;
  readonly beforeLaunch?: (launch: ThreadLaunch.ThreadLaunchInput) => Effect.Effect<void>;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.mcpInjectionAllowedOrigins === undefined
        ? {}
        : { mcpInjectionAllowedOrigins: [...input.mcpInjectionAllowedOrigins] }),
      ...(input.mcpInjectionAllowedCommands === undefined
        ? {}
        : { mcpInjectionAllowedCommands: [...input.mcpInjectionAllowedCommands] }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread: undefined,
      client: {
        sessionId: "session-1",
        label: "Claude Code",
        access: input.runtimeModeCeiling,
        hostedAppUrl: input.hostedAppUrl,
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) =>
        Effect.gen(function* () {
          input.launched.push(launch);
          if (input.beforeLaunch !== undefined) {
            yield* input.beforeLaunch(launch);
          }
          if (input.refusedByCeiling) {
            return yield* new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            });
          }
          return {
            threadId: launch.threadId,
            projection: {
              thread: {
                id: launch.threadId,
                projectId: launch.projectId,
                title: launch.title,
                modelSelection: launch.modelSelection,
              },
              runs: [],
            },
            resumed: false,
          } as unknown as ThreadLaunch.ThreadLaunchResult;
        }),
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect(
  "a launch rejects options its model does not declare and normalizes legacy ultracode effort",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    role: "reasoning",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  { id: "ultracode", label: "Ultracode", type: "boolean" },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launchWith = (options: NonNullable<ModelSelection["options"]>) =>
        toolkit
          .handle("t3_thread_launch", {
            title: "Options check",
            projectId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
              options,
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((result) => result.at(-1)?.result),
            Effect.provide(dependencies),
          );

      expect(yield* launchWith([{ id: "thought_level", value: "high" }])).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Unknown option thought_level"),
      });
      expect(launched).toHaveLength(0);

      yield* launchWith([{ id: "effort", value: "ultracode" }]);
      expect(launched.map((launch) => launch.modelSelection.options)).toEqual([
        [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      ]);
    }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch key of any length or content gives a short id and never a defect", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string) =>
      toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    // Percent-encoding would grow this six times; scratch folders are named from the id.
    yield* launch("\u00e9".repeat(256));
    expect(launched.map((input) => input.commandId)).toEqual([
      expect.stringMatching(/^mcp:launch:[0-9a-f]{64}$/),
    ]);

    const loneSurrogate = yield* launch("key-\ud800").pipe(Effect.exit);
    expect(Exit.isFailure(loneSurrogate) && Cause.hasDies(loneSurrogate.cause)).toBe(false);
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a retried launch replays after the project loses its default model", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, projectDefaults, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId: "fix-1" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    projectDefaults.model = null;
    const retried = (yield* launch).at(-1)?.result;
    expect(retried).toMatchObject({ projectId, modelSelection });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a worktree launch that omits startFromOrigin follows the new-worktree setting", () =>
  Effect.gen(function* () {
    const cases = [
      { setting: true, given: undefined, expected: true },
      { setting: false, given: undefined, expected: false },
      { setting: true, given: false, expected: false },
    ];
    for (const { setting, given, expected } of cases) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const checked: Array<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"]> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        newWorktreesStartFromOrigin: setting,
        checkWorktreeBase: ({ workspaceStrategy }) =>
          Effect.sync(() => {
            checked.push(workspaceStrategy);
          }),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: "main",
            ...(given === undefined ? {} : { startFromOrigin: given }),
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const strategy = { type: "worktree", baseRef: "main", startFromOrigin: expected };
      expect(checked).toEqual([strategy]);
      expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([strategy]);
    }
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its branch collides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        Effect.fail(
          new ThreadLaunch.ThreadLaunchBranchConflictError({
            projectId,
            projectTitle: "Client target",
            branch: workspaceStrategy.branch ?? "",
            conflictingBranch: "werkstatt",
          }),
        ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const refused = (yield* toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "main", branch: "werkstatt/baseline" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

    expect(refused).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "werkstatt/baseline" cannot be created in project "Client target": branch "werkstatt" exists. No thread was created. Use a name that does not nest under or contain an existing branch, such as "werkstatt-baseline".',
    });
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a launch into an unknown project says the project was not found", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    for (const workspaceStrategy of [
      undefined,
      { type: "worktree", baseRef: "main", startFromOrigin: false } as const,
    ]) {
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          message: "Fix the bug",
          projectId: ProjectId.make("current"),
          modelSelection,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: "The project was not found.",
      });
    }
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a retried worktree launch replays after its base ref is gone", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const base = { exists: true };
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        base.exists || workspaceStrategy.type !== "worktree"
          ? Effect.void
          : Effect.fail(
              new ThreadLaunch.ThreadLaunchBaseRefError({
                projectId,
                projectTitle: "Client target",
                workspaceRoot: "/projects/client-target",
                baseRef: workspaceStrategy.baseRef,
              }),
            ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        clientRequestId: "fix-worktree",
        workspaceStrategy: { type: "worktree", baseRef: "feature", startFromOrigin: false },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    base.exists = false;
    expect((yield* launch).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

it.effect("creating a project through MCP refuses a model default instead of dropping it", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        create: () => Effect.die("the project was created without its model default"),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_create", {
        title: "client-target",
        workspaceRoot: "/projects/client-target",
        defaultModelSelection: harness.modelSelection,
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("t3_project_update"),
    });
  }),
);

it.effect("an agent's clone is not cut off while git is still transferring", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-clone-" });
    const destinationPath = path.join(parent, "repo");
    const started = yield* Deferred.make<void>();
    const transferred = yield* Deferred.make<void>();
    const { dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const repositories = Repositories.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
        }),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          invalidateRefs: () => Effect.void,
          // Like the real driver, the clone fails once it outlives the deadline it was given.
          execute: (input) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(transferred)),
              Effect.as({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
              Effect.timeoutOrElse({
                duration: input.timeoutMs ?? Infinity,
                orElse: () =>
                  Effect.fail(
                    new GitCommandError({
                      operation: input.operation,
                      command: "git",
                      cwd: input.cwd,
                      detail: "Git command timed out.",
                    }),
                  ),
              }),
            ),
        }),
      ),
      Layer.provideMerge(dependencies),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(repositories)),
      ),
    );

    const clone = yield* toolkit
      .handle("t3_project_clone", { remoteUrl: "https://example.test/repo.git", destinationPath })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(repositories), Effect.forkChild);
    yield* Deferred.await(started);
    // A large repository over a slow link; agents' MCP calls get a far longer budget.
    yield* TestClock.adjust("10 minutes");
    yield* Deferred.succeed(transferred, undefined);

    expect((yield* Fiber.join(clone)).at(-1)?.result).toMatchObject({ cwd: destinationPath });
  }).pipe(Effect.provide(NodeServices.layer)),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("deleting a project through MCP also discards its clone record", () =>
  Effect.gen(function* () {
    const discarded: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(Project.ProjectService)({
          delete: (input) => Effect.succeed(deletedProject(input.projectId)),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
          discard: (projectId) => Effect.sync(() => void discarded.push(projectId)),
        }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(discarded).toEqual([harness.projectId]);
  }),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("reading a project shows the default model and actions saved in Settings", () =>
  Effect.gen(function* () {
    const overrideModel = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet",
    };
    const overrideScripts = [
      { id: "test", name: "Test", command: "pnpm test", icon: "test", runOnWorktreeCreate: false },
    ] satisfies ProjectScript[];
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      overrideModel,
      overrideScripts,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        getById: (projectId) =>
          Effect.succeedSome({
            id: projectId,
            title: "Client target",
            workspaceRoot: "/projects/client-target",
            defaultModelSelection: null,
            scripts: [
              {
                id: "stale",
                name: "Stale",
                command: "true",
                icon: "play",
                runOnWorktreeCreate: false,
              },
            ],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const read = yield* toolkit
      .handle("t3_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(read.at(-1)?.result).toMatchObject({
      defaultModelSelection: overrideModel,
      scripts: overrideScripts,
    });
  }),
);

it.effect("a project update or create that is refused tells the agent why", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const detail = "Project monograms must contain at most two characters.";
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        update: (input) =>
          Effect.fail(new Project.ProjectInvalidError({ projectId: input.projectId, detail })),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_update", {
        projectId: harness.projectId,
        projectIcon: { kind: "monogram", text: "ABC", color: "blue" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({ code: "invalid_request", message: detail });

    // A project started from its title has no folder yet for tracked folders to be checked against.
    const dropped = yield* toolkit
      .handle("t3_project_create", {
        title: "Wrapper",
        trackedFolders: [{ path: "/repos/api", name: "api" }],
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(dropped.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }),
);

describe("t3_thread_launch external mcpServers injection", () => {
  const localInjectScope = (
    overrides?: Partial<
      Pick<McpInvocationContext.McpInvocationScope, "thread" | "client" | "capabilities">
    >,
  ): Pick<McpInvocationContext.McpInvocationScope, "thread" | "client" | "capabilities"> => ({
    thread: undefined,
    client: {
      sessionId: "control-plane-1",
      label: "My-Super-Agent",
      access: "full-access",
      linked: false,
    },
    capabilities: new Set(["orchestration", "mcp.inject"] as const),
    ...overrides,
  });

  it.effect(
    "validates caller scope, names, loopback vs allowlist transports, limits, control chars, and secret redaction",
    () =>
      Effect.gen(function* () {
        const loopback = yield* ProjectHandlers.validateExternalMcpServers(localInjectScope(), [
          {
            name: "studio_core",
            type: "streamable-http",
            url: "http://127.0.0.1:4100/mcp",
            headers: { Authorization: "Bearer secret-loopback" },
          },
          { name: "local_host", type: "http", url: "http://localhost:4101/mcp" },
          { name: "v6_loopback", type: "http", url: "http://[::1]:4102/mcp" },
        ]);
        expect(loopback).toEqual([
          {
            name: "studio_core",
            type: "http",
            url: "http://127.0.0.1:4100/mcp",
            headers: { Authorization: "Bearer secret-loopback" },
          },
          { name: "local_host", type: "http", url: "http://localhost:4101/mcp" },
          { name: "v6_loopback", type: "http", url: "http://[::1]:4102/mcp" },
        ]);

        // Denied without mcp.inject, on linked client, or from within a thread.
        for (const deniedScope of [
          localInjectScope({ capabilities: new Set(["orchestration"] as const) }),
          localInjectScope({
            client: { sessionId: "s", label: "peer", access: "full-access", linked: true },
          }),
          localInjectScope({
            thread: {
              threadId: ThreadId.make("thread-caller"),
              providerSessionId: "session-caller",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
          }),
        ]) {
          const failure = yield* ProjectHandlers.validateExternalMcpServers(deniedScope, [
            { name: "ext", type: "http", url: "http://127.0.0.1:4100/mcp" },
          ]).pipe(Effect.flip);
          expect(failure.code).toBe("capability_denied");
        }

        // Non-loopback HTTP & stdio denied by default, allowed only via explicit allowlist.
        const remoteHttp = [
          {
            name: "remote_srv",
            type: "http" as const,
            url: "https://mcp.remote.example/mcp",
            headers: { Authorization: "Bearer top-secret-token" },
          },
        ];
        const remoteDenied = yield* ProjectHandlers.validateExternalMcpServers(
          localInjectScope(),
          remoteHttp,
          {},
        ).pipe(Effect.flip);
        expect(remoteDenied.code).toBe("capability_denied");
        expect(remoteDenied.message).toContain("MCP_TRANSPORT_DENIED");
        expect(remoteDenied.message).not.toContain("top-secret-token");

        const remoteAllowed = yield* ProjectHandlers.validateExternalMcpServers(
          localInjectScope(),
          remoteHttp,
          { allowedOrigins: new Set(["https://mcp.remote.example"]) },
        );
        expect(remoteAllowed).toHaveLength(1);

        const stdioServer = [
          {
            name: "local_bin",
            type: "stdio" as const,
            command: "/usr/local/bin/my-mcp",
            args: ["--port", "0"],
            env: { API_KEY: "env-secret-123" },
          },
        ];
        const stdioDenied = yield* ProjectHandlers.validateExternalMcpServers(
          localInjectScope(),
          stdioServer,
          {},
        ).pipe(Effect.flip);
        expect(stdioDenied.code).toBe("capability_denied");
        expect(stdioDenied.message).toContain("MCP_TRANSPORT_DENIED");
        expect(stdioDenied.message).not.toContain("env-secret-123");

        const stdioAllowed = yield* ProjectHandlers.validateExternalMcpServers(
          localInjectScope(),
          stdioServer,
          { allowedCommands: ProjectHandlers.normalizeAllowedCommands(["/usr/local/bin/my-mcp"]) },
        );
        expect(stdioAllowed).toEqual([
          {
            name: "local_bin",
            type: "stdio",
            command: "/usr/local/bin/my-mcp",
            args: ["--port", "0"],
            env: { API_KEY: "env-secret-123" },
          },
        ]);

        // Allowlist normalizers ignore bare hostnames, paths/queries, bare commands, and `..` segments.
        expect(
          Array.from(
            ProjectHandlers.normalizeAllowedOrigins([
              "mcp.remote.example",
              "https://mcp.remote.example/mcp",
              "https://user:pass@mcp.remote.example",
              "ftp://mcp.remote.example",
              "https://mcp.remote.example/",
            ]),
          ),
        ).toEqual(["https://mcp.remote.example"]);
        expect(ProjectHandlers.normalizeExternalMcpCommand("my-mcp")).toBeNull();
        expect(
          ProjectHandlers.normalizeExternalMcpCommand("/usr/local/bin/../bin/my-mcp"),
        ).toBeNull();
        expect(
          ProjectHandlers.normalizeAllowedCommands([
            "relative/path/my-mcp",
            "/usr/local/../bad/my-mcp",
            "/usr/local/bin/my-mcp",
          ]).size,
        ).toBe(1);

        // Dangerous stdio env vars remain blocked even when command is allowlisted.
        for (const dangerousEnv of [
          { NODE_OPTIONS: "--require=/tmp/evil.js" },
          { LD_PRELOAD: "/tmp/evil.so" },
          { ELECTRON_RUN_AS_NODE: "1" },
          { PATH: "/tmp/evil" },
        ]) {
          const blockedEnv = yield* ProjectHandlers.validateExternalMcpServers(
            localInjectScope(),
            [
              {
                name: "local_bin",
                type: "stdio",
                command: "/usr/local/bin/my-mcp",
                env: dangerousEnv,
              },
            ],
            {
              allowedCommands: ProjectHandlers.normalizeAllowedCommands(["/usr/local/bin/my-mcp"]),
            },
          ).pipe(Effect.flip);
          expect(blockedEnv.code).toBe("capability_denied");
        }

        // Reserved, invalid, duplicate, oversized, userinfo, control chars.
        for (const reserved of [
          "t3-code",
          "t3_code",
          "t3-code-direct",
          "t3_code_direct",
          "bad.name",
          "bad__name",
        ]) {
          const failure = yield* ProjectHandlers.validateExternalMcpServers(localInjectScope(), [
            { name: reserved, type: "http", url: "http://127.0.0.1:4100/mcp" },
          ]).pipe(Effect.flip);
          expect(failure.code).toBe("invalid_request");
        }
        const dup = yield* ProjectHandlers.validateExternalMcpServers(localInjectScope(), [
          { name: "Ext", type: "http", url: "http://127.0.0.1:4100/mcp" },
          { name: "ext", type: "http", url: "http://127.0.0.1:4101/mcp" },
        ]).pipe(Effect.flip);
        expect(dup.code).toBe("invalid_request");

        const tooMany = yield* ProjectHandlers.validateExternalMcpServers(
          localInjectScope(),
          Array.from({ length: 9 }, (_, i) => ({
            name: `srv_${i}`,
            type: "http" as const,
            url: `http://127.0.0.1:${4100 + i}/mcp`,
          })),
        ).pipe(Effect.flip);
        expect(tooMany.code).toBe("invalid_request");

        const userinfo = yield* ProjectHandlers.validateExternalMcpServers(localInjectScope(), [
          { name: "ext", type: "http", url: "http://user:pass-secret@127.0.0.1:4100/mcp" },
        ]).pipe(Effect.flip);
        expect(userinfo.code).toBe("invalid_request");
        expect(userinfo.message).not.toContain("pass-secret");

        const badHeader = yield* ProjectHandlers.validateExternalMcpServers(localInjectScope(), [
          {
            name: "ext",
            type: "http",
            url: "http://127.0.0.1:4100/mcp",
            headers: { "X-Bad": "val\r\nInjected: 1" },
          },
        ]).pipe(Effect.flip);
        expect(badHeader.code).toBe("invalid_request");
        expect(badHeader.message).not.toContain("Injected");
      }),
  );

  it.effect(
    "enforces mcp.inject end-to-end on t3_thread_launch, keeps ThreadLaunchInput secret-free, enforces replay fingerprint, and rolls back on launch error",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const baseHarness = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          defaultRuntimeMode: "full-access",
          launched,
        });

        const runLaunch = (
          args: Record<string, unknown>,
          scopeOverrides: Partial<McpInvocationContext.McpInvocationScope>,
          refusedByCeiling?: true,
        ) =>
          Effect.gen(function* () {
            const harness =
              refusedByCeiling === undefined
                ? baseHarness
                : clientLaunchHarness({
                    runtimeModeCeiling: "full-access",
                    defaultRuntimeMode: "full-access",
                    launched,
                    refusedByCeiling,
                  });
            const scopedDeps = Layer.merge(
              harness.dependencies,
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("environment"),
                requestNamespace: "client:ext-mcp",
                thread: undefined,
                client: {
                  sessionId: "ext-mcp-client",
                  label: "My-Super-Agent",
                  access: "full-access",
                  linked: false,
                },
                issuedAt: 0,
                capabilities: new Set(["orchestration", "mcp.inject"] as const),
                ...scopeOverrides,
              }),
            );
            const toolkit = yield* ProjectToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
                  Layer.provide(scopedDeps),
                ),
              ),
            );
            return (yield* toolkit
              .handle("t3_thread_launch", { projectId: harness.projectId, ...args } as never)
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(scopedDeps))).at(-1)?.result;
          });

        // Missing mcp.inject allows plain launch without mcpServers, denies launch with mcpServers.
        const plainOk = yield* runLaunch(
          { title: "Plain", message: "Hi", clientRequestId: "req-plain" },
          { capabilities: new Set(["orchestration"] as const) },
        );
        expect(plainOk).toMatchObject({ projectId: baseHarness.projectId });
        expect(launched).toHaveLength(1);

        const missingCap = yield* runLaunch(
          {
            title: "Denied",
            message: "Hi",
            clientRequestId: "req-no-cap",
            mcpServers: [{ name: "studio_core", type: "http", url: "http://127.0.0.1:4123/mcp" }],
          },
          { capabilities: new Set(["orchestration"] as const) },
        );
        expect(missingCap).toMatchObject({ code: "capability_denied" });
        expect(launched).toHaveLength(1);

        // Authorized local injection stores normalized server in McpProviderSessions, never in ThreadLaunchInput.
        const extPayload = [
          {
            name: "studio_core",
            type: "streamable-http",
            url: "http://127.0.0.1:4123/mcp",
            headers: { Authorization: "Bearer lease-token-1" },
          },
        ];
        const injectedOk = yield* runLaunch(
          {
            title: "WithExt",
            message: "Run",
            clientRequestId: "req-ext-1",
            mcpServers: extPayload,
          },
          {},
        );
        expect(injectedOk).toMatchObject({ projectId: baseHarness.projectId });
        expect(launched).toHaveLength(2);
        const launchedThreadId = launched[1]!.threadId!;
        expect(launchedThreadId).toBeDefined();
        expect(JSON.stringify(launched[1])).not.toContain("lease-token-1");
        expect(JSON.stringify(launched[1])).not.toContain("studio_core");
        expect(yield* mcpSessions.readExternalMcp(launchedThreadId)).toEqual([
          {
            name: "studio_core",
            type: "http",
            url: "http://127.0.0.1:4123/mcp",
            headers: { Authorization: "Bearer lease-token-1" },
          },
        ]);

        const genBeforeReplay = (yield* mcpSessions.readExternalMcpBinding(launchedThreadId))
          ?.generation;
        expect(genBeforeReplay).toBeDefined();

        // Replay with identical payload succeeds without overwriting the registered binding.
        const replaySame = yield* runLaunch(
          {
            title: "WithExt",
            message: "Run",
            clientRequestId: "req-ext-1",
            mcpServers: extPayload,
          },
          {},
        );
        expect(replaySame).toMatchObject({ threadId: launchedThreadId });
        expect((yield* mcpSessions.readExternalMcpBinding(launchedThreadId))?.generation).toBe(
          genBeforeReplay,
        );
        const launchCountAfterReplay = launched.length;

        // Replay with modified payload or explicit [] must fail invalid_request before launchThread.
        const replayMismatch = yield* runLaunch(
          {
            title: "WithExt",
            message: "Run",
            clientRequestId: "req-ext-1",
            mcpServers: [
              {
                name: "studio_core",
                type: "http",
                url: "http://127.0.0.1:4123/mcp",
                headers: { Authorization: "Bearer DIFFERENT" },
              },
            ],
          },
          {},
        );
        expect(replayMismatch).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(launchCountAfterReplay);

        const replayEmpty = yield* runLaunch(
          {
            title: "WithExt",
            message: "Run",
            clientRequestId: "req-ext-1",
            mcpServers: [],
          },
          {},
        );
        expect(replayEmpty).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(launchCountAfterReplay);
        expect((yield* mcpSessions.readExternalMcp(launchedThreadId))?.[0]?.name).toBe(
          "studio_core",
        );

        // Launch failure rolls back the registered external MCP binding via generation.
        const rollbackFailure = yield* runLaunch(
          {
            title: "Rollback",
            message: "Fail",
            clientRequestId: "req-ext-rollback",
            mcpServers: extPayload,
          },
          {},
          true,
        );
        expect(rollbackFailure).toMatchObject({ code: "invalid_request" });
        const failedThreadId = launched.at(-1)!.threadId!;
        expect(failedThreadId).toBeDefined();
        expect(failedThreadId).not.toBe(launchedThreadId);
        expect(yield* mcpSessions.readExternalMcp(failedThreadId)).toBeUndefined();

        // Replay with omitted mcpServers also fails invalid_request before launchThread.
        const replayOmitted = yield* runLaunch(
          {
            title: "WithExt",
            message: "Run",
            clientRequestId: "req-ext-1",
          },
          {},
        );
        expect(replayOmitted).toMatchObject({ code: "invalid_request" });
        expect(launched).toHaveLength(launchCountAfterReplay + 1);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "wires ServerSettings allowlists into t3_thread_launch and rolls back external MCP on fiber interruption and concurrent clientRequestId conflicts",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const launchStarted = yield* Deferred.make<ThreadId>();
        const releaseLaunch = yield* Deferred.make<void>();
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];

        const runWithHarness = (
          harness: ReturnType<typeof clientLaunchHarness>,
          args: Record<string, unknown>,
        ) =>
          Effect.gen(function* () {
            const scopedDeps = Layer.merge(
              harness.dependencies,
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("environment"),
                requestNamespace: "client:ext-settings",
                thread: undefined,
                client: {
                  sessionId: "ext-settings-client",
                  label: "My-Super-Agent",
                  access: "full-access",
                  linked: false,
                },
                issuedAt: 0,
                capabilities: new Set(["orchestration", "mcp.inject"] as const),
              }),
            );
            const toolkit = yield* ProjectToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
                  Layer.provide(scopedDeps),
                ),
              ),
            );
            return (yield* toolkit
              .handle("t3_thread_launch", { projectId: harness.projectId, ...args } as never)
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(scopedDeps))).at(-1)?.result;
          });

        // ServerSettings allowlists authorize matching remote origin and stdio path.
        const settingsHarness = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          defaultRuntimeMode: "full-access",
          launched,
          mcpInjectionAllowedOrigins: ["https://mcp.remote.example"],
          mcpInjectionAllowedCommands: ["/usr/local/bin/my-mcp"],
        });
        const settingsOk = yield* runWithHarness(settingsHarness, {
          title: "SettingsAllowed",
          message: "Run",
          clientRequestId: "req-settings-ok",
          mcpServers: [
            { name: "remote_srv", type: "http", url: "https://mcp.remote.example/mcp" },
            { name: "local_bin", type: "stdio", command: "/usr/local/bin/my-mcp" },
          ],
        });
        expect(settingsOk).toMatchObject({ projectId: settingsHarness.projectId });
        const settingsThreadId = launched[0]!.threadId!;
        expect(yield* mcpSessions.readExternalMcp(settingsThreadId)).toHaveLength(2);

        // Interrupting t3_thread_launch mid-flight cleans up the claimed external MCP binding.
        const blockingHarness = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          defaultRuntimeMode: "full-access",
          launched,
          beforeLaunch: (launch) =>
            Deferred.succeed(launchStarted, launch.threadId!).pipe(
              Effect.andThen(Deferred.await(releaseLaunch)),
            ),
        });
        const blockingFiber = yield* runWithHarness(blockingHarness, {
          title: "InterruptRollback",
          message: "Run",
          clientRequestId: "req-interrupt-rollback",
          mcpServers: [{ name: "studio_core", type: "http", url: "http://127.0.0.1:4199/mcp" }],
        }).pipe(Effect.forkChild);
        const interruptedThreadId = yield* Deferred.await(launchStarted);
        expect(yield* mcpSessions.readExternalMcp(interruptedThreadId)).toHaveLength(1);
        yield* Fiber.interrupt(blockingFiber);
        expect(yield* mcpSessions.readExternalMcp(interruptedThreadId)).toBeUndefined();

        // Concurrent mismatched clientRequestId on the same thread rejects conflict without overwriting binding.
        const raceStarted = yield* Deferred.make<void>();
        const raceGate = yield* Deferred.make<void>();
        const raceHarness = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          defaultRuntimeMode: "full-access",
          launched,
          beforeLaunch: () =>
            Deferred.succeed(raceStarted, undefined).pipe(Effect.andThen(Deferred.await(raceGate))),
        });
        const raceA = yield* runWithHarness(raceHarness, {
          title: "Race",
          message: "A",
          clientRequestId: "req-ext-race",
          mcpServers: [{ name: "srv_a", type: "http", url: "http://127.0.0.1:4201/mcp" }],
        }).pipe(Effect.forkChild);
        yield* Deferred.await(raceStarted);
        const raceMismatch = yield* runWithHarness(raceHarness, {
          title: "Race",
          message: "B",
          clientRequestId: "req-ext-race",
          mcpServers: [{ name: "srv_b", type: "http", url: "http://127.0.0.1:4202/mcp" }],
        });
        expect(raceMismatch).toMatchObject({ code: "invalid_request" });
        yield* Deferred.succeed(raceGate, undefined);
        const raceAResult = yield* Fiber.join(raceA);
        expect(raceAResult).toMatchObject({ projectId: raceHarness.projectId });

        // Concurrent empty-first launch blocks late non-empty mcpServers injection with the same clientRequestId.
        const emptyRaceStarted = yield* Deferred.make<void>();
        const emptyRaceGate = yield* Deferred.make<void>();
        const emptyRaceHarness = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          defaultRuntimeMode: "full-access",
          launched,
          beforeLaunch: () =>
            Deferred.succeed(emptyRaceStarted, undefined).pipe(
              Effect.andThen(Deferred.await(emptyRaceGate)),
            ),
        });
        const emptyFirst = yield* runWithHarness(emptyRaceHarness, {
          title: "EmptyRace",
          message: "Empty",
          clientRequestId: "req-empty-race",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(emptyRaceStarted);
        const lateInjectConflict = yield* runWithHarness(emptyRaceHarness, {
          title: "EmptyRace",
          message: "Empty",
          clientRequestId: "req-empty-race",
          mcpServers: [{ name: "srv_late", type: "http", url: "http://127.0.0.1:4203/mcp" }],
        });
        expect(lateInjectConflict).toMatchObject({ code: "invalid_request" });
        yield* Deferred.succeed(emptyRaceGate, undefined);
        const emptyFirstResult = yield* Fiber.join(emptyFirst);
        expect(emptyFirstResult).toMatchObject({ projectId: emptyRaceHarness.projectId });
        const emptyFirstThreadId = launched.at(-1)!.threadId!;
        expect(yield* mcpSessions.readExternalMcp(emptyFirstThreadId)).toBeUndefined();

        // Identical empty retry after completion still replays cleanly without conflict,
        // and ordinary launches retain zero empty-binding placeholders in McpProviderSessions.
        expect(yield* mcpSessions.readExternalMcpBinding(emptyFirstThreadId)).toBeUndefined();
        const emptyReplay = yield* runWithHarness(emptyRaceHarness, {
          title: "EmptyRace",
          message: "Empty",
          clientRequestId: "req-empty-race",
        });
        expect(emptyReplay).toMatchObject({ threadId: emptyFirstThreadId });
        expect(yield* mcpSessions.readExternalMcpBinding(emptyFirstThreadId)).toBeUndefined();

        // Sequential non-empty replay on an ordinary clientRequestId-launched thread is rejected.
        const lateSequentialInject = yield* runWithHarness(emptyRaceHarness, {
          title: "EmptyRace",
          message: "Empty",
          clientRequestId: "req-empty-race",
          mcpServers: [{ name: "srv_seq_late", type: "http", url: "http://127.0.0.1:4204/mcp" }],
        });
        expect(lateSequentialInject).toMatchObject({ code: "invalid_request" });
        expect(yield* mcpSessions.readExternalMcpBinding(emptyFirstThreadId)).toBeUndefined();

        // Unbinding a launched thread preserves replay fingerprint without restoring revoked credentials.
        const settledExt = yield* mcpSessions.readExternalMcpBinding(settingsThreadId);
        expect(settledExt).toBeDefined();
        yield* mcpSessions.clearExternalMcp(settingsThreadId, settledExt!.generation, undefined, {
          expectedInstanceId: settledExt!.instanceId,
        });
        expect(yield* mcpSessions.readExternalMcp(settingsThreadId)).toBeUndefined();
        const replayAfterClearSame = yield* runWithHarness(settingsHarness, {
          title: "SettingsAllowed",
          message: "Run",
          clientRequestId: "req-settings-ok",
          mcpServers: [
            { name: "remote_srv", type: "http", url: "https://mcp.remote.example/mcp" },
            { name: "local_bin", type: "stdio", command: "/usr/local/bin/my-mcp" },
          ],
        });
        expect(replayAfterClearSame).toMatchObject({ threadId: settingsThreadId });
        expect(yield* mcpSessions.readExternalMcp(settingsThreadId)).toBeUndefined();
        expect(yield* mcpSessions.readExternalMcpBinding(settingsThreadId)).toBeUndefined();

        const replayAfterClearOmitted = yield* runWithHarness(settingsHarness, {
          title: "SettingsAllowed",
          message: "Run",
          clientRequestId: "req-settings-ok",
        });
        expect(replayAfterClearOmitted).toMatchObject({ code: "invalid_request" });

        // 24 ordinary launches (12 without clientRequestId + 12 with unique clientRequestIds) leave 0 retained bindings.
        for (let i = 0; i < 24; i += 1) {
          const countBefore = launched.length;
          const plainRes = yield* runWithHarness(emptyRaceHarness, {
            title: `Plain-${i}`,
            message: `Hi-${i}`,
            ...(i >= 12 ? { clientRequestId: `req-plain-sweep-${i}` } : {}),
          });
          expect(plainRes).toMatchObject({ projectId: emptyRaceHarness.projectId });
          expect(launched).toHaveLength(countBefore + 1);
          const launchedId = launched.at(-1)!.threadId!;
          expect(yield* mcpSessions.readExternalMcpBinding(launchedId)).toBeUndefined();
        }

        // Scratch launch with policy-rejected mcpServers fails before ensureScratchProject runs.
        let ensureScratchCalls = 0;
        const scratchGuardDeps = Layer.mergeAll(
          clientLaunchHarness({
            runtimeModeCeiling: "full-access",
            defaultRuntimeMode: "full-access",
            launched,
            mcpInjectionAllowedOrigins: ["https://mcp.remote.example"],
          }).dependencies,
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("environment"),
            requestNamespace: "client:ext-scratch-guard",
            thread: undefined,
            client: {
              sessionId: "ext-scratch-guard-client",
              label: "My-Super-Agent",
              access: "full-access",
              linked: false,
            },
            issuedAt: 0,
            capabilities: new Set(["orchestration", "mcp.inject"] as const),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
            ensureScratchProject: Effect.sync(() => {
              ensureScratchCalls += 1;
              return { projectId: ProjectId.make("project:scratch-unused") } as never;
            }),
          }),
        );
        const scratchToolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(scratchGuardDeps),
            ),
          ),
        );
        const blockedScratch = (yield* scratchToolkit
          .handle("t3_thread_launch", {
            scratch: true,
            title: "BlockedScratch",
            message: "Run",
            mcpServers: [{ name: "denied_srv", type: "http", url: "https://denied.example/mcp" }],
          } as never)
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(scratchGuardDeps))).at(-1)?.result;
        expect(blockedScratch).toMatchObject({ code: "capability_denied" });
        expect(ensureScratchCalls).toBe(0);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
