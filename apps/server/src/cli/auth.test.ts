import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthMcpInjectScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  mcpClientScopes,
  type OrchestrationV2ThreadShell,
  type Project as ProjectRecord,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import type { HttpServerRequest } from "effect/http";

import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { authCommand } from "./auth.ts";
import { resolveCliAuthConfig } from "./config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

const runAuthCli = (args: ReadonlyArray<string>) =>
  Command.runWith(authCommand, { version: "0.0.0" })(args);

const makeCliTestLayer = () =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NetService.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
  );

it.effect(
  "issues local mcp.inject credentials only via explicit CLI opt-in and authorizes loopback t3_thread_launch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-auth-mcp-" });

      // 1. read-only + --allow-mcp-inject is rejected before minting a session.
      const readOnlyError = yield* runAuthCli([
        "mcp-client",
        "issue",
        "--access",
        "read-only",
        "--allow-mcp-inject",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      expect(readOnlyError.message).toContain("--allow-mcp-inject");

      // 2. Default mcp-client issue (no --allow-mcp-inject) omits mcp:inject; verify --json, --token-only and text too.
      const loggedMessages: Array<string> = [];
      const captureLogger = Logger.make(({ message }) => {
        loggedMessages.push(JSON.stringify(message));
      });
      const beforeJsonLines = (yield* TestConsole.logLines).length;
      yield* runAuthCli([
        "mcp-client",
        "issue",
        "--access",
        "full-access",
        "--label",
        "PlainLocalClient",
        "--base-dir",
        baseDir,
        "--json",
      ]).pipe(Effect.withLogger(captureLogger));
      expect((yield* TestConsole.logLines).length - beforeJsonLines).toBe(1);
      const plainIssued = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly sessionId: string;
        readonly token: string;
        readonly allowMcpInject: boolean;
        readonly scopes: ReadonlyArray<string>;
      };
      expect(plainIssued.allowMcpInject).toBe(false);
      expect(plainIssued.scopes).toEqual([...mcpClientScopes("full-access")]);

      const beforeTokenOnlyLines = (yield* TestConsole.logLines).length;
      yield* runAuthCli([
        "mcp-client",
        "issue",
        "--access",
        "auto",
        "--label",
        "TokenOnlyClient",
        "--base-dir",
        baseDir,
        "--token-only",
      ]).pipe(Effect.withLogger(captureLogger));
      expect((yield* TestConsole.logLines).length - beforeTokenOnlyLines).toBe(1);
      const tokenOnlyLine = String((yield* TestConsole.logLines).at(-1)).trim();
      expect(tokenOnlyLine.length).toBeGreaterThan(10);
      expect(tokenOnlyLine).not.toContain(" ");

      const logsBeforeText = loggedMessages.length;
      yield* runAuthCli([
        "mcp-client",
        "issue",
        "--access",
        "auto",
        "--label",
        "TextClient",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.withLogger(captureLogger));
      const textLine = String((yield* TestConsole.logLines).at(-1));
      expect(textLine).toContain("Issued local MCP client bearer token ");
      expect(textLine).toContain("Allow MCP inject: no");
      expect(loggedMessages.slice(logsBeforeText).join("\n")).toContain(
        "Issued local MCP client session via CLI.",
      );
      expect(loggedMessages.join("\n")).not.toContain(plainIssued.token);
      expect(loggedMessages.join("\n")).not.toContain(tokenOnlyLine);

      // 3. Explicit --allow-mcp-inject issues a token with mcp:inject.
      const beforeInjectJsonLines = (yield* TestConsole.logLines).length;
      yield* runAuthCli([
        "mcp-client",
        "issue",
        "--access",
        "full-access",
        "--allow-mcp-inject",
        "--label",
        "My-Super-Agent",
        "--base-dir",
        baseDir,
        "--json",
      ]).pipe(Effect.withLogger(captureLogger));
      expect((yield* TestConsole.logLines).length - beforeInjectJsonLines).toBe(1);
      const injectIssued = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly sessionId: string;
        readonly token: string;
        readonly allowMcpInject: boolean;
        readonly scopes: ReadonlyArray<string>;
      };
      expect(injectIssued.allowMcpInject).toBe(true);
      expect(injectIssued.scopes).toEqual([...mcpClientScopes("full-access"), AuthMcpInjectScope]);
      expect(loggedMessages.join("\n")).not.toContain(injectIssued.token);

      // 4. Authenticate both tokens against McpOAuth.layerMcpClientAuthenticator backed by the same baseDir,
      // then invoke ProjectToolkit t3_thread_launch with those authenticated scopes.
      const cliConfig = yield* resolveCliAuthConfig(
        { baseDir: Option.some(baseDir) },
        Option.none(),
      );
      const authLayer = McpOAuth.layerMcpClientAuthenticator.pipe(
        Layer.provideMerge(EnvironmentAuth.layerRuntime),
        Layer.provideMerge(ServerConfig.layer(cliConfig)),
        Layer.provideMerge(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-cli-auth-test")),
          }),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      const req = (token: string, remoteAddress: string) =>
        ({
          headers: { authorization: `Bearer ${token}` },
          source: { remoteAddress },
        }) as unknown as HttpServerRequest.HttpServerRequest;

      const projectId = ProjectId.make("project:cli-auth-target");
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];

      const launchHarnessLayer = Layer.mergeAll(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          refreshWorkspaceSnapshot: () => Effect.succeed([]),
        }),
        ServerSettings.layerTest({ defaultRuntimeMode: "full-access" }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => {
            const match = launched.find((candidate) => candidate.threadId === threadId);
            return Effect.succeed(
              match === undefined
                ? null
                : ({
                    id: match.threadId,
                    projectId: match.projectId,
                    modelSelection: match.modelSelection,
                    deletedAt: null,
                  } as unknown as OrchestrationV2ThreadShell),
            );
          },
        }),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          checkWorktreeBase: () => Effect.void,
          launch: (launch) =>
            Effect.sync(() => {
              launched.push(launch);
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
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id,
                    workspaceRoot: "/projects/cli-auth-target",
                    defaultModelSelection: {
                      instanceId: ProviderInstanceId.make("claudeAgent"),
                      model: "claude-opus",
                    },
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
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-cli-auth-launch-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      yield* Effect.gen(function* () {
        const envAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const persisted = yield* envAuth.listSessions();
        expect(persisted.map((s) => s.client.label)).toEqual(
          expect.arrayContaining([
            "PlainLocalClient",
            "TokenOnlyClient",
            "TextClient",
            "My-Super-Agent",
          ]),
        );
        const byLabel = new Map(persisted.map((s) => [s.client.label, s]));
        expect(byLabel.get("PlainLocalClient")?.scopes).not.toContain(AuthMcpInjectScope);
        expect(byLabel.get("TokenOnlyClient")?.scopes).not.toContain(AuthMcpInjectScope);
        expect(byLabel.get("TextClient")?.scopes).not.toContain(AuthMcpInjectScope);
        expect(byLabel.get("My-Super-Agent")?.scopes).toContain(AuthMcpInjectScope);
        const serializedSessions = JSON.stringify(persisted);
        expect(serializedSessions).not.toContain(plainIssued.token);
        expect(serializedSessions).not.toContain(tokenOnlyLine);
        expect(serializedSessions).not.toContain(injectIssued.token);

        const authenticator = yield* McpHttpServer.McpClientAuthenticator;
        const plainScope = yield* authenticator.authenticate(req(plainIssued.token, "127.0.0.1"));
        const injectLoopbackScope = yield* authenticator.authenticate(
          req(injectIssued.token, "127.0.0.1"),
        );
        const injectRemoteScope = yield* authenticator.authenticate(
          req(injectIssued.token, "203.0.113.10"),
        );

        expect(plainScope?.capabilities.has("mcp.inject")).toBe(false);
        expect(injectLoopbackScope?.capabilities.has("mcp.inject")).toBe(true);
        expect(injectRemoteScope?.capabilities.has("mcp.inject")).toBe(false);

        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const callLaunch = (
          scope: McpInvocationContext.McpInvocationScope,
          clientRequestId: string,
        ) =>
          Effect.gen(function* () {
            const sharedSessionsLayer = Layer.succeed(
              McpProviderSessions.McpProviderSessions,
              mcpSessions,
            );
            const scopedDeps = Layer.mergeAll(
              launchHarnessLayer,
              sharedSessionsLayer,
              Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
            );
            const toolkit = yield* ProjectToolkit.pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
                  Layer.provide(scopedDeps),
                ),
              ),
            );
            return (yield* toolkit
              .handle("t3_thread_launch", {
                projectId,
                title: `CLI ${clientRequestId}`,
                message: "Run",
                clientRequestId,
                mcpServers: [
                  { name: "studio_core", type: "http", url: "http://127.0.0.1:4199/mcp" },
                ],
              } as never)
              .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(scopedDeps))).at(-1)?.result;
          });

        const deniedPlain = yield* callLaunch(plainScope!, "cli-req-plain");
        expect(deniedPlain).toMatchObject({ code: "capability_denied" });

        const deniedRemote = yield* callLaunch(injectRemoteScope!, "cli-req-remote");
        expect(deniedRemote).toMatchObject({ code: "capability_denied" });
        expect(launched).toHaveLength(0);

        const allowedLoopback = yield* callLaunch(injectLoopbackScope!, "cli-req-allowed");
        expect(allowedLoopback).toMatchObject({ projectId });
        expect(launched).toHaveLength(1);
        const launchedThreadId = launched[0]!.threadId!;
        expect(yield* mcpSessions.readExternalMcp(launchedThreadId)).toEqual([
          { name: "studio_core", type: "http", url: "http://127.0.0.1:4199/mcp" },
        ]);
      }).pipe(
        Effect.provide(Layer.mergeAll(authLayer, launchHarnessLayer, McpProviderSessions.layer)),
      );

      // 5. Revoking via CLI invalidates the issued MCP client session.
      yield* runAuthCli(["session", "revoke", injectIssued.sessionId, "--base-dir", baseDir]);
      const revokedScope = yield* Effect.gen(function* () {
        const authenticator = yield* McpHttpServer.McpClientAuthenticator;
        return yield* authenticator.authenticate(req(injectIssued.token, "127.0.0.1"));
      }).pipe(Effect.provide(authLayer));
      expect(revokedScope).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(makeCliTestLayer())),
);
