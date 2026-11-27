// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Real filesystem discovery, fs.watch hot-reload, and loopback HTTP SSE test server need Node builtins and a short chunk timer.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  type AuthEnvironmentScope,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Etag, FetchHttpClient, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { describe, expect, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PanelPluginHttp from "./PanelPluginHttp.ts";
import * as PanelPluginProxy from "./PanelPluginProxy.ts";
import * as PanelPluginRegistry from "./PanelPluginRegistry.ts";

class PanelPluginTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.panelPlugins,
) {}

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);
const decodeEnvironmentId = Schema.decodeUnknownSync(EnvironmentId);

function createTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function writePluginManifest(rootDir: string, folderName: string, manifest: unknown): string {
  const pluginDir = NodePath.join(rootDir, folderName);
  NodeFS.mkdirSync(pluginDir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(pluginDir, "panel.json"),
    typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2),
    "utf8",
  );
  return pluginDir;
}

const makePrincipalLayer = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
    effect.pipe(
      Effect.provideService(EnvironmentAuthenticatedPrincipal, {
        sessionId: decodeSessionId("panel-plugin-test-session"),
        subject: "panel-test",
        method: "browser-session-cookie",
        scopes: new Set(scopes),
      }),
    ),
  );

const makeEnvironmentAuthLayer = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: decodeSessionId("panel-plugin-test-session"),
        subject: "panel-test",
        method: "browser-session-cookie" as const,
        scopes: [...scopes],
      }),
  });

const makeServerEnvironmentLayer = (environmentId: EnvironmentId) =>
  Layer.mock(ServerEnvironment.ServerEnvironment)({
    getDescriptor: Effect.succeed({
      environmentId,
      label: "Local Test Env",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: false },
    }),
  });

const httpPlatformLayer = HttpPlatform.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Etag.layerWeak),
);

interface LoopbackTestServer {
  readonly baseUrl: string;
  readonly receivedHeaders: Array<NodeHttp.IncomingHttpHeaders>;
  readonly receivedRequests: Array<{ method: string; url: string; body: string }>;
  readonly close: () => Promise<void>;
}

async function startLoopbackTestServer(
  customHandler?: (
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    body: string,
  ) => boolean,
): Promise<LoopbackTestServer> {
  const receivedHeaders: Array<NodeHttp.IncomingHttpHeaders> = [];
  const receivedRequests: Array<{ method: string; url: string; body: string }> = [];

  const server = NodeHttp.createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      receivedHeaders.push({ ...req.headers });
      receivedRequests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        body,
      });

      if (customHandler?.(req, res, body)) {
        return;
      }

      if (req.url === "/panel" || req.url === "/panel/" || req.url?.startsWith("/panel?")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "plugin_session=evil; Path=/",
          "clear-site-data": '"cookies"',
        });
        res.end(`<html>panel:${req.url}</html>`);
        return;
      }

      if (req.url === "/api/echo") {
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "leaked=1; Path=/",
          "clear-site-data": '"storage"',
        });
        res.end(
          JSON.stringify({
            method: req.method,
            body,
            hadCookie: req.headers.cookie !== undefined,
            hadAuthorization: req.headers.authorization !== undefined,
          }),
        );
        return;
      }

      if (req.url === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("data: chunk-1\n\n");
        setTimeout(() => {
          res.write("data: chunk-2\n\n");
          res.end();
        }, 25);
        return;
      }

      if (req.url === "/api/redirect-external") {
        res.writeHead(302, {
          location: "https://evil.example/steal",
        });
        res.end();
        return;
      }

      if (req.url === "/api/redirect-lan") {
        res.writeHead(302, {
          location: "http://192.168.1.5:8080/internal",
        });
        res.end();
        return;
      }

      if (req.url === "/api/redirect-local") {
        res.writeHead(302, {
          location: "/api/echo",
        });
        res.end();
        return;
      }

      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    receivedHeaders,
    receivedRequests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

describe("PanelPluginRegistry", () => {
  effectIt.live(
    "discovers valid manifests, enforces origin precedence, and skips malformed files",
    () =>
      Effect.gen(function* () {
        const tmp = createTempDir("t3-panel-registry-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
        );

        const legacyRoot = NodePath.join(tmp, "legacy");
        const userRoot = NodePath.join(tmp, "user");
        const workspaceRoot = NodePath.join(tmp, "workspace");

        writePluginManifest(legacyRoot, "shared-plugin", {
          id: "shared-plugin",
          version: "1.0.0",
          title: "Legacy Version",
          slots: ["sidebar"],
          entry: { type: "proxy", target: "http://127.0.0.1:4101", mountPath: "/" },
          capabilities: ["theme"],
        });
        writePluginManifest(legacyRoot, "legacy-only", {
          id: "legacy-only",
          version: "0.1.0",
          title: "Legacy Only",
          slots: ["right-panel"],
          entry: { type: "proxy", target: "http://localhost:4102", mountPath: "/panel" },
          capabilities: [],
        });

        writePluginManifest(userRoot, "shared-plugin", {
          id: "shared-plugin",
          version: "2.0.0",
          title: "User Version",
          slots: ["sidebar"],
          entry: { type: "proxy", target: "http://127.0.0.1:4103", mountPath: "/" },
          capabilities: ["theme", "context"],
        });
        writePluginManifest(userRoot, "broken-json", "{ this is not json");
        writePluginManifest(userRoot, "invalid-schema", {
          id: "INVALID_UPPERCASE_ID",
          version: "1.0.0",
          title: "Bad Id",
          slots: ["sidebar"],
          entry: { type: "proxy", target: "http://127.0.0.1:4104", mountPath: "/" },
          capabilities: [],
        });

        writePluginManifest(workspaceRoot, "shared-plugin", {
          id: "shared-plugin",
          version: "3.0.0",
          title: "Workspace Version",
          slots: ["sidebar", "right-panel"],
          entry: { type: "proxy", target: "http://[::1]:4105", mountPath: "/ui" },
          capabilities: ["theme", "api.proxy"],
        });

        const registry = yield* PanelPluginRegistry.make({
          // Pass in reverse order to verify precedence does not depend on array order.
          roots: [
            { origin: "workspace", dir: workspaceRoot },
            { origin: "legacy-user", dir: legacyRoot },
            { origin: "user", dir: userRoot },
            { origin: "user", dir: NodePath.join(tmp, "non-existent-root") },
          ],
          watch: false,
        });

        const plugins = yield* registry.list();
        expect(plugins.map((p) => p.manifest.id)).toEqual(["legacy-only", "shared-plugin"]);

        const shared = yield* registry.get("shared-plugin");
        expect(Option.isSome(shared)).toBe(true);
        if (Option.isSome(shared)) {
          expect(shared.value.origin).toBe("workspace");
          expect(shared.value.manifest.version).toBe("3.0.0");
          expect(shared.value.manifest.title).toBe("Workspace Version");
        }

        // Now remove workspace override and verify user beats legacy-user on reload.
        NodeFS.rmSync(NodePath.join(workspaceRoot, "shared-plugin"), {
          recursive: true,
          force: true,
        });
        yield* registry.reload();

        const afterWorkspaceRemoval = yield* registry.get("shared-plugin");
        expect(Option.isSome(afterWorkspaceRemoval)).toBe(true);
        if (Option.isSome(afterWorkspaceRemoval)) {
          expect(afterWorkspaceRemoval.value.origin).toBe("user");
          expect(afterWorkspaceRemoval.value.manifest.version).toBe("2.0.0");
        }
      }),
  );

  effectIt.live("rejects non-loopback SSRF proxy targets and credentials", () =>
    Effect.gen(function* () {
      const tmp = createTempDir("t3-panel-ssrf-");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
      );

      writePluginManifest(tmp, "lan-ssrf", {
        id: "lan-ssrf",
        version: "1.0.0",
        title: "LAN Target",
        slots: ["sidebar"],
        entry: { type: "proxy", target: "http://192.168.1.5:3840", mountPath: "/" },
        capabilities: ["api.proxy"],
      });
      writePluginManifest(tmp, "external-https", {
        id: "external-https",
        version: "1.0.0",
        title: "External HTTPS",
        slots: ["sidebar"],
        entry: { type: "proxy", target: "https://evil.example", mountPath: "/" },
        capabilities: ["api.proxy"],
      });
      writePluginManifest(tmp, "credential-url", {
        id: "credential-url",
        version: "1.0.0",
        title: "Embedded Credentials",
        slots: ["sidebar"],
        entry: { type: "proxy", target: "http://u:p@127.0.0.1:3840", mountPath: "/" },
        capabilities: ["api.proxy"],
      });
      writePluginManifest(tmp, "valid-loopback", {
        id: "valid-loopback",
        version: "1.0.0",
        title: "Valid Loopback",
        slots: ["sidebar"],
        entry: { type: "proxy", target: "http://127.0.0.1:3840", mountPath: "/" },
        capabilities: ["api.proxy"],
      });

      const registry = yield* PanelPluginRegistry.make({
        roots: [{ origin: "user", dir: tmp }],
        watch: false,
      });

      const plugins = yield* registry.list();
      expect(plugins.map((p) => p.manifest.id)).toEqual(["valid-loopback"]);
    }),
  );

  effectIt.live(
    "rejects static path traversal and symlink/junction escapes outside plugin dir",
    () =>
      Effect.gen(function* () {
        const tmp = createTempDir("t3-panel-static-sec-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
        );

        const outsideDir = NodePath.join(tmp, "outside");
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        const secretFile = NodePath.join(outsideDir, "secret.html");
        NodeFS.writeFileSync(secretFile, "<h1>SECRET</h1>", "utf8");

        const rootDir = NodePath.join(tmp, "panels");
        NodeFS.mkdirSync(rootDir, { recursive: true });

        // 1. Path traversal in manifest entry.path
        writePluginManifest(rootDir, "traversal-plugin", {
          id: "traversal-plugin",
          version: "1.0.0",
          title: "Traversal",
          slots: ["sidebar"],
          entry: { type: "static", path: "../../outside/secret.html" },
          capabilities: [],
        });

        // 2. Directory junction/symlink escaping pluginDir referenced by entry.path
        const symlinkPluginDir = writePluginManifest(rootDir, "symlink-escape", {
          id: "symlink-escape",
          version: "1.0.0",
          title: "Symlink Escape",
          slots: ["sidebar"],
          entry: { type: "static", path: "linked/secret.html" },
          capabilities: [],
        });
        NodeFS.symlinkSync(outsideDir, NodePath.join(symlinkPluginDir, "linked"), "junction");

        // 3. Valid static plugin with an escape link inside its directory
        const validStaticDir = writePluginManifest(rootDir, "safe-static", {
          id: "safe-static",
          version: "1.0.0",
          title: "Safe Static",
          slots: ["right-panel"],
          entry: { type: "static", path: "dist/index.html" },
          capabilities: ["theme"],
        });
        NodeFS.mkdirSync(NodePath.join(validStaticDir, "dist"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(validStaticDir, "dist", "index.html"),
          "<!doctype html><h1>Safe</h1>",
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(validStaticDir, "dist", "app.js"),
          "console.log('ok');",
          "utf8",
        );
        NodeFS.symlinkSync(outsideDir, NodePath.join(validStaticDir, "dist", "escape"), "junction");

        const registryLayer = Layer.effect(
          PanelPluginRegistry.PanelPluginRegistry,
          PanelPluginRegistry.make({
            roots: [{ origin: "user", dir: rootDir }],
            watch: false,
          }),
        );

        const discovered = yield* PanelPluginRegistry.PanelPluginRegistry.pipe(
          Effect.flatMap((registry) => registry.list()),
          Effect.provide(registryLayer),
        );
        expect(discovered.map((p) => p.manifest.id)).toEqual(["safe-static"]);

        const routerLayer = PanelPluginProxy.layer.pipe(
          Layer.provideMerge(registryLayer),
          Layer.provideMerge(makeEnvironmentAuthLayer([AuthOrchestrationReadScope])),
          Layer.provideMerge(FetchHttpClient.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        // Valid entry HTML
        const entryRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins/safe-static/entry")),
        );
        expect(entryRes.status).toBe(200);
        expect(entryRes.headers.get("content-type")).toContain("text/html");
        expect(entryRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(entryRes.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => entryRes.text())).toContain("<h1>Safe</h1>");

        // Valid sibling static asset
        const assetRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins/safe-static/entry/app.js")),
        );
        expect(assetRes.status).toBe(200);
        expect(yield* Effect.promise(() => assetRes.text())).toContain("console.log('ok')");

        // Path traversal attempts must be rejected (URL-normalized -> 404, encoded backslash -> 403)
        const traversalRes = yield* Effect.promise(() =>
          handler(
            new Request(
              "http://localhost/api/panel-plugins/safe-static/entry/%2e%2e/%2e%2e/outside/secret.html",
            ),
          ),
        );
        expect([403, 404]).toContain(traversalRes.status);

        const backslashTraversalRes = yield* Effect.promise(() =>
          handler(
            new Request(
              "http://localhost/api/panel-plugins/safe-static/entry/..%5c..%5coutside%5csecret.html",
            ),
          ),
        );
        expect(backslashTraversalRes.status).toBe(403);
        expect(
          PanelPluginRegistry.resolveContainedStaticFile(
            validStaticDir,
            "../../outside/secret.html",
          )._tag,
        ).toBe("forbidden");

        // Symlink/junction escape inside static plugin dir must be rejected
        const symlinkRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/panel-plugins/safe-static/entry/escape/secret.html"),
          ),
        );
        expect(symlinkRes.status).toBe(403);
      }),
  );

  effectIt.live("hot-reloads plugins automatically via fs.watch when panel.json changes", () =>
    Effect.gen(function* () {
      const tmp = createTempDir("t3-panel-watch-");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
      );

      const reloaded = yield* Deferred.make<void>();
      const registry = yield* PanelPluginRegistry.make({
        roots: [{ origin: "user", dir: tmp }],
        watch: true,
        watchDebounceMs: 30,
        onReload: () => {
          Deferred.doneUnsafe(reloaded, Exit.void);
        },
      });

      expect(yield* registry.list()).toHaveLength(0);

      writePluginManifest(tmp, "live-plugin", {
        id: "live-plugin",
        version: "1.0.0",
        title: "Live Initial",
        slots: ["sidebar"],
        entry: { type: "proxy", target: "http://127.0.0.1:4200", mountPath: "/" },
        capabilities: [],
      });

      yield* Deferred.await(reloaded);
      const found = yield* registry.get("live-plugin");
      expect(Option.isSome(found)).toBe(true);
      if (Option.isSome(found)) {
        expect(found.value.manifest.title).toBe("Live Initial");
      }
    }),
  );
});

describe("PanelPluginProxy", () => {
  effectIt.live(
    "forwards entry & proxy requests (JSON + SSE), strips cookies/sensitive response headers, enforces api.proxy & non-loopback redirect rejection",
    () =>
      Effect.gen(function* () {
        const tmp = createTempDir("t3-panel-proxy-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
        );

        const upstream = yield* Effect.promise(() => startLoopbackTestServer());
        yield* Effect.addFinalizer(() => Effect.promise(() => upstream.close()));

        writePluginManifest(tmp, "proxy-full", {
          id: "proxy-full",
          version: "1.0.0",
          title: "Proxy Full",
          slots: ["right-panel"],
          entry: { type: "proxy", target: upstream.baseUrl, mountPath: "/panel" },
          capabilities: ["theme", "api.proxy"],
        });

        writePluginManifest(tmp, "proxy-no-api", {
          id: "proxy-no-api",
          version: "1.0.0",
          title: "Proxy Without API",
          slots: ["right-panel"],
          entry: { type: "proxy", target: upstream.baseUrl, mountPath: "/panel" },
          capabilities: ["theme"],
        });

        const registryLayer = Layer.effect(
          PanelPluginRegistry.PanelPluginRegistry,
          PanelPluginRegistry.make({
            roots: [{ origin: "user", dir: tmp }],
            watch: false,
          }),
        );

        const routerLayer = PanelPluginProxy.layer.pipe(
          Layer.provideMerge(registryLayer),
          Layer.provideMerge(
            makeEnvironmentAuthLayer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
          Layer.provideMerge(FetchHttpClient.layer),
        );

        const { handler, dispose } = HttpRouter.toWebHandler(routerLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        // 1. /entry forwards to mountPath with query string and strips set-cookie & clear-site-data
        const entryRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/panel-plugins/proxy-full/entry?tab=1", {
              headers: {
                cookie: "t3_session=super-secret-session-token",
                authorization: "Bearer t3-secret-bearer",
              },
            }),
          ),
        );
        expect(entryRes.status).toBe(200);
        expect(yield* Effect.promise(() => entryRes.text())).toBe(
          "<html>panel:/panel?tab=1</html>",
        );
        expect(entryRes.headers.get("set-cookie")).toBeNull();
        expect(entryRes.headers.get("clear-site-data")).toBeNull();
        expect(entryRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(entryRes.headers.get("cache-control")).toBe("no-store, no-transform");
        expect(upstream.receivedHeaders[0]?.cookie).toBeUndefined();
        expect(upstream.receivedHeaders[0]?.authorization).toBeUndefined();

        // 2. /proxy/* forwards POST JSON, strips cookie/auth on request and set-cookie/clear-site-data on response
        const proxyJsonRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/panel-plugins/proxy-full/proxy/api/echo", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                cookie: "t3_session=do-not-leak",
                authorization: "Bearer do-not-leak",
              },
              body: JSON.stringify({ hello: "world" }),
            }),
          ),
        );
        expect(proxyJsonRes.status).toBe(200);
        expect(proxyJsonRes.headers.get("set-cookie")).toBeNull();
        expect(proxyJsonRes.headers.get("clear-site-data")).toBeNull();
        expect(proxyJsonRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(proxyJsonRes.headers.get("cache-control")).toBe("no-store, no-transform");
        const echoed = (yield* Effect.promise(() => proxyJsonRes.json())) as {
          method: string;
          body: string;
          hadCookie: boolean;
          hadAuthorization: boolean;
        };
        expect(echoed.method).toBe("POST");
        expect(JSON.parse(echoed.body)).toEqual({ hello: "world" });
        expect(echoed.hadCookie).toBe(false);
        expect(echoed.hadAuthorization).toBe(false);

        // 3. /proxy/* preserves SSE streaming
        const sseRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins/proxy-full/proxy/api/events")),
        );
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
        expect(sseRes.headers.get("cache-control")).toBe("no-store, no-transform");
        const sseText = yield* Effect.promise(() => sseRes.text());
        expect(sseText).toContain("data: chunk-1");
        expect(sseText).toContain("data: chunk-2");

        // 4. 403 when api.proxy capability is missing
        const forbiddenProxyRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins/proxy-no-api/proxy/api/echo")),
        );
        expect(forbiddenProxyRes.status).toBe(403);

        // 5. 502 on non-loopback redirects (external HTTPS and LAN IP)
        const externalRedirectRes = yield* Effect.promise(() =>
          handler(
            new Request(
              "http://localhost/api/panel-plugins/proxy-full/proxy/api/redirect-external",
            ),
          ),
        );
        expect(externalRedirectRes.status).toBe(502);

        const lanRedirectRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/panel-plugins/proxy-full/proxy/api/redirect-lan"),
          ),
        );
        expect(lanRedirectRes.status).toBe(502);

        // 6. Loopback relative redirect is returned as 302 without auto-following
        const localRedirectRes = yield* Effect.promise(() =>
          handler(
            new Request("http://localhost/api/panel-plugins/proxy-full/proxy/api/redirect-local"),
          ),
        );
        expect(localRedirectRes.status).toBe(302);
        expect(localRedirectRes.headers.get("location")).toBe("/api/echo");

        // 7. Unknown plugin returns 404
        const unknownRes = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins/does-not-exist/entry")),
        );
        expect(unknownRes.status).toBe(404);
      }),
  );

  effectIt.live("requires orchestration:operate scope for mutating proxy requests", () =>
    Effect.gen(function* () {
      const tmp = createTempDir("t3-panel-scope-");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
      );
      const upstream = yield* Effect.promise(() => startLoopbackTestServer());
      yield* Effect.addFinalizer(() => Effect.promise(() => upstream.close()));

      writePluginManifest(tmp, "proxy-full", {
        id: "proxy-full",
        version: "1.0.0",
        title: "Proxy Full",
        slots: ["right-panel"],
        entry: { type: "proxy", target: upstream.baseUrl, mountPath: "/panel" },
        capabilities: ["api.proxy"],
      });

      const registryLayer = Layer.effect(
        PanelPluginRegistry.PanelPluginRegistry,
        PanelPluginRegistry.make({
          roots: [{ origin: "user", dir: tmp }],
          watch: false,
        }),
      );

      const readOnlyRouter = PanelPluginProxy.layer.pipe(
        Layer.provideMerge(registryLayer),
        Layer.provideMerge(makeEnvironmentAuthLayer([AuthOrchestrationReadScope])),
        Layer.provideMerge(FetchHttpClient.layer),
      );

      const { handler, dispose } = HttpRouter.toWebHandler(readOnlyRouter, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const postRes = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/panel-plugins/proxy-full/proxy/api/echo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
        ),
      );
      expect(postRes.status).toBe(403);
    }),
  );
});

describe("PanelPluginHttp", () => {
  effectIt.live(
    "returns sanitized summaries and empty environmentBoundary.links when linkedEnvironmentsEnabled is false",
    () =>
      Effect.gen(function* () {
        const tmp = createTempDir("t3-panel-http-off-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
        );

        const staticDir = writePluginManifest(tmp, "static-panel", {
          id: "static-panel",
          version: "1.0.0",
          title: "Static Panel",
          icon: "sparkles",
          slots: ["sidebar"],
          entry: { type: "static", path: "index.html" },
          capabilities: ["theme"],
        });
        NodeFS.writeFileSync(NodePath.join(staticDir, "index.html"), "<h1>Hi</h1>", "utf8");

        writePluginManifest(tmp, "proxy-panel", {
          id: "proxy-panel",
          version: "2.1.0",
          title: "Proxy Panel",
          slots: ["right-panel"],
          entry: { type: "proxy", target: "http://127.0.0.1:4321", mountPath: "/app" },
          capabilities: ["theme", "api.proxy"],
        });

        const peerListSpy = vi.fn(() => Effect.succeed([] as ReadonlyArray<PeerLinkSummary>));
        const localEnvId = decodeEnvironmentId("env-local-test");

        const apiLayer = HttpApiBuilder.layer(PanelPluginTestApi).pipe(
          Layer.provide(PanelPluginHttp.layer),
          Layer.provide(makePrincipalLayer([AuthOrchestrationReadScope])),
          Layer.provide(
            Layer.effect(
              PanelPluginRegistry.PanelPluginRegistry,
              PanelPluginRegistry.make({
                roots: [{ origin: "user", dir: tmp }],
                watch: false,
              }),
            ),
          ),
          Layer.provide(makeServerEnvironmentLayer(localEnvId)),
          Layer.provide(ServerSettings.layerTest({ linkedEnvironmentsEnabled: false })),
          Layer.provide(
            Layer.mock(PeerLinks.PeerLinks)({
              list: Effect.suspend(() => peerListSpy()),
            }),
          ),
          Layer.provide(httpPlatformLayer),
          Layer.provide(NodeServices.layer),
        );

        const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const res = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins")),
        );
        expect(res.status).toBe(200);
        const body = (yield* Effect.promise(() => res.json())) as {
          plugins: Array<Record<string, unknown>>;
          environmentBoundary: {
            localEnvironmentId: string;
            linkedEnvironmentsEnabled: boolean;
            links: Array<unknown>;
          };
        };

        expect(peerListSpy).not.toHaveBeenCalled();
        expect(body.environmentBoundary).toEqual({
          localEnvironmentId: "env-local-test",
          linkedEnvironmentsEnabled: false,
          links: [],
        });

        // Verify sanitized summary fields and no filesystem path or raw target leakage
        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain(tmp);
        expect(serialized).not.toContain("127.0.0.1:4321");

        expect(body.plugins).toEqual([
          {
            id: "proxy-panel",
            version: "2.1.0",
            title: "Proxy Panel",
            slots: ["right-panel"],
            capabilities: ["theme", "api.proxy"],
            origin: "user",
            entryUrl: "/api/panel-plugins/proxy-panel/entry",
            proxyBaseUrl: "/api/panel-plugins/proxy-panel/proxy",
          },
          {
            id: "static-panel",
            version: "1.0.0",
            title: "Static Panel",
            icon: "sparkles",
            slots: ["sidebar"],
            capabilities: ["theme"],
            origin: "user",
            entryUrl: "/api/panel-plugins/static-panel/entry",
            proxyBaseUrl: null,
          },
        ]);
      }),
  );

  effectIt.live(
    "returns live peer link summaries in environmentBoundary when linkedEnvironmentsEnabled is true",
    () =>
      Effect.gen(function* () {
        const tmp = createTempDir("t3-panel-http-on-");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true })),
        );

        const localEnvId = decodeEnvironmentId("env-local-host");
        const peerEnvIdA = decodeEnvironmentId("env-remote-a");
        const peerEnvIdB = decodeEnvironmentId("env-remote-b");
        const now = yield* DateTime.now;

        const mockPeerLinks: ReadonlyArray<PeerLinkSummary> = [
          {
            environmentId: peerEnvIdA,
            label: "Build Box",
            urls: ["https://build.example"],
            access: "auto",
            linkedAt: now,
            expiresAt: now,
            lastReachedAt: null,
            lastError: null,
            status: "reachable",
          },
          {
            environmentId: peerEnvIdB,
            label: "Staging Mac",
            urls: ["https://staging.example"],
            access: "read-only",
            linkedAt: now,
            expiresAt: now,
            lastReachedAt: null,
            lastError: "timeout",
            status: "unreachable",
          },
        ];

        const apiLayer = HttpApiBuilder.layer(PanelPluginTestApi).pipe(
          Layer.provide(PanelPluginHttp.layer),
          Layer.provide(makePrincipalLayer([AuthOrchestrationReadScope])),
          Layer.provide(
            Layer.effect(
              PanelPluginRegistry.PanelPluginRegistry,
              PanelPluginRegistry.make({
                roots: [{ origin: "user", dir: tmp }],
                watch: false,
              }),
            ),
          ),
          Layer.provide(makeServerEnvironmentLayer(localEnvId)),
          Layer.provide(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
          Layer.provide(
            Layer.mock(PeerLinks.PeerLinks)({
              list: Effect.succeed(mockPeerLinks),
            }),
          ),
          Layer.provide(httpPlatformLayer),
          Layer.provide(NodeServices.layer),
        );

        const { handler, dispose } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const res = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/panel-plugins")),
        );
        expect(res.status).toBe(200);
        const body = (yield* Effect.promise(() => res.json())) as {
          plugins: Array<unknown>;
          environmentBoundary: {
            localEnvironmentId: string;
            linkedEnvironmentsEnabled: boolean;
            links: Array<unknown>;
          };
        };

        expect(body.environmentBoundary).toEqual({
          localEnvironmentId: "env-local-host",
          linkedEnvironmentsEnabled: true,
          links: [
            {
              environmentId: "env-remote-a",
              label: "Build Box",
              status: "reachable",
              access: "auto",
            },
            {
              environmentId: "env-remote-b",
              label: "Staging Mac",
              status: "unreachable",
              access: "read-only",
            },
          ],
        });
      }),
  );
});
