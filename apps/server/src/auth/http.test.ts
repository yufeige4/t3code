// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Uses real loopback sockets and a WHATWG stream reader.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAdministrativeClientScopes,
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as AuthHttp from "./http.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { layerStudioProxyRoutes } from "../studioProxyRoute.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-http-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const layerRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provideMerge(layerEnvironmentAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

const configureStudioUpstream = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => vi.stubEnv("T3_STUDIO_UPSTREAM_URL", url)),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );

it.effect("sets the selected browser session cookies through the HTTP route", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const unusedSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, unusedSecretStore),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () =>
          [
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
          ] as const,
      ),
      ([environmentA, environmentB]) =>
        Effect.promise(async () => {
          const devResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          expect(devResponse.status).toBe(200);
          const retiredScopeResponse = await environmentA.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(retiredScopeResponse.status).toBe(400);
          expect(await retiredScopeResponse.json()).toMatchObject({ reason: "invalid_scope" });

          const devCookies = devResponse.headers.getSetCookie();
          const devCookie = devCookies.find((cookie) => cookie.startsWith("t3_dev_session_"));
          expect(devCookie).toContain("HttpOnly");
          expect(devCookie).toContain(`=${DEV_TOKEN};`);
          expect(devCookies).toContainEqual(
            expect.stringMatching(/^t3_session_[^=]*=;.*Max-Age=0/),
          );
          expect(devCookies.filter((cookie) => /;\s*Secure/i.test(cookie))).toEqual([]);
          const httpsResponse = await environmentA.handler(
            postJson(
              "/api/auth/browser-session",
              { credential: DEV_TOKEN },
              { "x-forwarded-proto": "https" },
            ),
            requestContext,
          );
          const httpsCookies = httpsResponse.headers.getSetCookie();
          expect(httpsCookies).toHaveLength(2);
          for (const cookie of httpsCookies) expect(cookie).toMatch(/;\s*Secure/i);
          const devCookieHeader = devCookie?.split(";", 1)[0] ?? "";
          const environmentBSession = await environmentB.handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: devCookieHeader },
            }),
            requestContext,
          );
          expect(environmentBSession.status).toBe(200);
          expect(await environmentBSession.json()).toMatchObject({ authenticated: true });

          const pairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(pairingResponse.status).toBe(200);
          const pairing = (await pairingResponse.json()) as { credential: string };
          const restrictedResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: pairing.credential }),
            requestContext,
          );
          expect(restrictedResponse.status).toBe(200);
          const restrictedCookies = restrictedResponse.headers.getSetCookie();
          expect(restrictedCookies).toHaveLength(1);
          expect(restrictedCookies[0]).toMatch(/^t3_session_/);
          expect(restrictedCookies[0]).not.toContain("t3_dev_session_");
        }),
      ([environmentA, environmentB]) =>
        Effect.promise(() => Promise.all([environmentA.dispose(), environmentB.dispose()])),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// The real outer authenticator dispatches Studio rewrites only after the Studio scopes.
it.live("WB-10 rejects restricted Studio session writes before reaching a downstream socket", () =>
  Effect.gen(function* () {
    yield* configureStudioUpstream("http://127.0.0.1:1");
    const requestContext = yield* Layer.build(
      ServerSecretStore.layer.pipe(Layer.provide(layerConfig)),
    );
    const mounted = layerStudioProxyRoutes.pipe(
      Layer.provideMerge(layerRoutes),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(mounted, { disableLogger: true })),
      (server) =>
        Effect.promise(async () => {
          const boot = await server.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          const cookie =
            boot.headers
              .getSetCookie()
              .find((value) => value.startsWith("t3_dev_session_"))
              ?.split(";", 1)[0] ?? "";
          expect(cookie.length).toBeGreaterThan(0);
          const limited = await server.handler(
            postJson("/api/auth/pairing-token", { scopes: ["orchestration:read"] }, { cookie }),
            requestContext,
          );
          expect(limited.status).toBe(200);
          const grant = (await limited.json()) as { credential: string };
          const paired = await server.handler(
            postJson("/api/auth/browser-session", { credential: grant.credential }),
            requestContext,
          );
          const readOnlyCookie =
            paired.headers
              .getSetCookie()
              .find((value) => value.startsWith("t3_session_"))
              ?.split(";", 1)[0] ?? "";
          expect(readOnlyCookie.length).toBeGreaterThan(0);

          const probe = (headers: Record<string, string>) =>
            server.handler(
              new Request("http://127.0.0.1/api/studio/session-probe", { headers }),
              requestContext,
            );
          expect((await probe({})).status).toBe(401);
          expect((await probe({ cookie: readOnlyCookie })).status).toBe(200);
          expect((await probe({ cookie })).status).toBe(200);

          const unlock = (headers: Record<string, string>) =>
            server.handler(
              postJson("/api/studio/local-unlock", {}, { host: "127.0.0.1", ...headers }),
              requestContext,
            );
          expect(
            (await unlock({ cookie: readOnlyCookie, origin: "http://127.0.0.1" })).status,
          ).toBe(403);
          expect((await unlock({ cookie })).status).toBe(403);
          expect((await unlock({ cookie, origin: "https://cross-origin.invalid" })).status).toBe(
            403,
          );
        }),
      (server) => Effect.promise(server.dispose),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "WB-10–14 and WB-19: native Studio proxy preserves the wire contract and revokes live SSE",
  () =>
    Effect.gen(function* () {
      const hits: Array<{ path: string | undefined; headers: NodeHttp.IncomingHttpHeaders }> = [];
      const firstFrame = 'id: 1\r\ndata: {"event":"工作台"}\r\n\r\n';
      const stream = Promise.withResolvers<NodeHttp.ServerResponse>();
      let streamClosed = Promise.withResolvers<void>();
      let upstreamStreams = 0;
      const upstream = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ server: NodeHttp.Server; port: number }>((resolve, reject) => {
              const server = NodeHttp.createServer((request, response) => {
                hits.push({ path: request.url, headers: request.headers });
                if (request.url === "/v1/workbench/redirect") {
                  response.writeHead(302, { location: "/v1/workbench/another-resource" }).end();
                } else if (request.url === "/v1/workbench/events") {
                  upstreamStreams += 1;
                  const closed = streamClosed;
                  response.once("close", () => {
                    upstreamStreams -= 1;
                    closed.resolve();
                  });
                  response.writeHead(200, { "content-type": "text/event-stream" });
                  response.write(firstFrame.slice(0, -3));
                  setImmediate(() => response.write(firstFrame.slice(-3)));
                  stream.resolve(response);
                } else {
                  response.writeHead(200, {
                    "content-type": "application/json",
                    "set-cookie": "private=fixture",
                  });
                  response.end("{}");
                }
              });
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                if (address && typeof address !== "string") resolve({ server, port: address.port });
                else reject(new Error("No Studio fixture listening port"));
              });
            }),
        ),
        ({ server }) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
              }),
          ),
      );
      yield* configureStudioUpstream(`http://127.0.0.1:${upstream.port}`);
      const authServices = yield* Layer.build(
        layerEnvironmentAuth.pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      const sessionStore = Context.get(authServices, SessionStore.SessionStore);
      const frameWaiting = Promise.withResolvers<void>();
      const releaseFrame = Promise.withResolvers<void>();
      let pauseNextFrame = false;
      let revocationCommitted = false;
      let writesAfterRevocation = 0;
      const guardedStore: SessionStore.SessionStore["Service"] = {
        ...sessionStore,
        writeActiveFrame: (id, expiresAt, write) => {
          const guarded = sessionStore.writeActiveFrame(id, expiresAt, () => {
            if (revocationCommitted) writesAfterRevocation += 1;
            return write();
          });
          if (!pauseNextFrame) return guarded;
          pauseNextFrame = false;
          frameWaiting.resolve();
          return Effect.promise(() => releaseFrame.promise).pipe(Effect.andThen(guarded));
        },
      };
      const mounted = layerStudioProxyRoutes.pipe(
        Layer.provide(
          Layer.succeedContext(Context.add(authServices, SessionStore.SessionStore, guardedStore)),
        ),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(mounted, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const address = Context.get(services, HttpServer.HttpServer).address;
      if (address._tag !== "InetAddressV4") throw new Error("No T3 fixture IPv4 port");
      const session = yield* sessionStore.issue({
        method: "bearer-access-token",
        ttl: Duration.days(90),
      });
      const mcpSession = yield* sessionStore.issue({
        method: "bearer-access-token",
        subject: "mcp-client",
        scopes: AuthAdministrativeClientScopes,
      });
      const ticket = "b".repeat(64);
      const headers = { authorization: `Bearer ${session.token}`, "x-studio-session": ticket };
      const fetchProxy = (path: string, outgoing: Record<string, string> = headers) =>
        fetch(`http://127.0.0.1:${address.port}/api/studio${path}`, {
          headers: outgoing,
          signal: AbortSignal.timeout(5_000),
        });

      yield* Effect.promise(async () => {
        const probe = await fetchProxy("/session-probe", {
          authorization: `Bearer ${mcpSession.token}`,
        });
        expect(probe.status).toBe(401);
        expect(hits).toHaveLength(0);
        const response = await fetchProxy("/v1/workbench/Bot%3f%23%41?filter=Studio", {
          ...headers,
          cookie: "unused=outer-cookie",
          forwarded: "proto=https",
          dpop: "unused-proof",
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("set-cookie")).toBeNull();
        const hit = hits[0];
        expect(hit?.path).toBe("/v1/workbench/Bot%3F%23A?filter=Studio");
        expect(hit?.headers).toMatchObject({
          host: `127.0.0.1:${upstream.port}`,
          "x-studio-session": ticket,
        });
        for (const header of ["authorization", "cookie", "forwarded", "dpop"]) {
          expect(hit?.headers[header]).toBeUndefined();
        }
        const redirect = await fetchProxy("/v1/workbench/redirect");
        expect(redirect.status).toBe(502);
        expect(redirect.headers.get("location")).toBeNull();
        expect(hits).toHaveLength(2);
      });

      const reader = yield* Effect.promise(async () => {
        const response = await fetchProxy("/v1/workbench/events", {
          ...headers,
          accept: "text/event-stream",
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("text/event-stream");
        if (!response.body) throw new Error("No Studio SSE body");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let first = "";
        while (!first.endsWith("\r\n\r\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Studio SSE closed before its first frame");
          first += decoder.decode(chunk.value, { stream: true });
        }
        expect(first).toBe(firstFrame);
        return reader;
      });
      yield* Effect.promise(async () => {
        const response = await stream.promise;
        expect(response.destroyed).toBe(false);
        pauseNextFrame = true;
        response.write("id: 2\r\ndata: private-pending-frame\r\n\r\n");
        await frameWaiting.promise;
      });
      expect(yield* sessionStore.revoke(session.sessionId)).toBe(true);
      revocationCommitted = true;
      releaseFrame.resolve();
      yield* Effect.promise(async () => {
        expect(await reader.read()).toEqual({ done: true, value: undefined });
        await streamClosed.promise;
        expect(upstreamStreams).toBe(0);
        expect(writesAfterRevocation).toBe(0);
        expect((await fetchProxy("/v1/workbench/events")).status).toBe(401);
        expect(hits).toHaveLength(3);
      });

      const readerSession = yield* sessionStore.issue({ method: "bearer-access-token" });
      yield* Effect.promise(async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          streamClosed = Promise.withResolvers<void>();
          const response = await fetchProxy("/v1/workbench/events", {
            ...headers,
            authorization: `Bearer ${readerSession.token}`,
            accept: "text/event-stream",
          });
          expect(response.status).toBe(200);
          if (!response.body) throw new Error("No Studio SSE body");
          await response.body.cancel();
          await streamClosed.promise;
          expect(upstreamStreams).toBe(0);
        }
      });
    }).pipe(Effect.timeout("15 seconds")),
);

// The web handler runs on its own runtime, so proofs need wall-clock time.
it.live("checks token-endpoint DPoP proofs without writing replay state", () =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const written: Array<string> = [];
    const recordingSecretStore = ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: (name) => Effect.sync(() => void written.push(name)),
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    });
    const requestContext = Context.make(SecureRandom.SecureRandom, random).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, recordingSecretStore),
    );
    const url = "http://127.0.0.1/oauth/token";
    const key = makeDpopKey();
    const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    const tokenRequest = (subjectToken: string, proof: string) =>
      new Request(url, {
        method: "POST",
        headers: { host: "127.0.0.1", dpop: proof },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: subjectToken,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }),
      });
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (environment) =>
        Effect.promise(async () => {
          const unknownToken = await environment.handler(
            tokenRequest("not-a-pairing-token", key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(unknownToken.status).toBe(401);
          expect(await unknownToken.json()).not.toHaveProperty("dpopFailureReason");

          const accepted = await environment.handler(
            tokenRequest(DEV_TOKEN, key.sign({ method: "POST", url, token: "", iat })),
            requestContext,
          );
          expect(accepted.status).toBe(200);
          expect(await accepted.json()).toMatchObject({ token_type: "DPoP" });

          const badProof = await environment.handler(
            tokenRequest(DEV_TOKEN, "not-a-proof"),
            requestContext,
          );
          expect(badProof.status).toBe(401);
          expect(badProof.headers.get("www-authenticate")).toBe("DPoP");
          expect(written).toEqual([]);
        }),
      (environment) => Effect.promise(() => environment.dispose()),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
