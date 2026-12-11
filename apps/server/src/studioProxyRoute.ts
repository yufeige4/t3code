// @effect-diagnostics globalFetch:off - The native SSE relay takes ownership of the upstream WHATWG body reader.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as ByteSize from "effect/ByteSize";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Headers,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { requestUrl } from "./requestUrl.ts";
import {
  configuredStudioShell,
  configuredStudioToken,
  configuredStudioUpstream,
  studioExpiryDelay,
} from "./studioBridgeConfig.ts";

export {
  parseStudioUpstream,
  readStudioTokenFile,
  studioExpiryDelay,
  studioShellConfig,
} from "./studioBridgeConfig.ts";

const prefix = "/api/studio";
const exchange = "/v1/auth/local-unlock";
const maxBytes = 8 * 1024 * 1024;
const maxFrame = 256 * 1024;
const readScopes = [AuthOrchestrationReadScope];
const writeScopes = [AuthOrchestrationOperateScope, AuthAccessWriteScope, AuthProvidersManageScope];
const encodeUnlockBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const badPathBytes =
  /[\\#\u0000-\u0020\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f|2f|5c)|%(?![0-9a-f]{2})/iu;
const unreserved = /^[A-Za-z0-9._~-]$/u;
const restoreEscapes = (value: string) =>
  value.replace(/%([0-9a-f]{2})/giu, (match, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return unreserved.test(character) ? character : match.toUpperCase();
  });

type Target =
  | { readonly status: 200; readonly path: string }
  | { readonly status: 400 | 403 | 404 };
export function studioProxyTarget(raw: string): Target {
  if (!raw.startsWith(prefix + "/")) return { status: 404 };
  const relative = raw.slice(prefix.length);
  const question = relative.indexOf("?");
  const originalPath = question === -1 ? relative : relative.slice(0, question);
  if (badPathBytes.test(originalPath)) return { status: 400 };
  const path = restoreEscapes(originalPath);
  if (path.split("/").some((part) => part === "." || part === "..")) return { status: 400 };
  const comparison = path.replace(/\/+/gu, "/").replace(/\/$/u, "").toLowerCase();
  if (comparison === exchange || comparison.startsWith(exchange + "/")) return { status: 403 };
  if (path !== "/studio" && !path.startsWith("/studio/") && !path.startsWith("/v1/"))
    return { status: 404 };
  return { status: 200, path: path + (question === -1 ? "" : relative.slice(question)) };
}

const refuse = (status: number, error: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(
    { error },
    { status, headers: { "cache-control": "no-store", ...headers } },
  );

const replyHeaders = (headers: globalThis.Headers) => {
  const allowed = new Set([
    "cache-control",
    "content-security-policy",
    "content-type",
    "etag",
    "last-modified",
    "x-content-type-options",
  ]);
  return Object.fromEntries([...headers].filter(([name]) => allowed.has(name)));
};

const requestHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  host: string,
  token?: string,
) => {
  const keys = ["accept", "content-type", "if-none-match", "if-modified-since", "last-event-id"];
  const result: Record<string, string> = { host, "accept-encoding": "identity" };
  for (const key of keys) {
    const value = request.headers[key];
    if (value !== undefined) result[key] = value;
  }
  if (token) {
    result.authorization = "Bearer " + token;
    result["content-type"] = "application/json";
  } else {
    const ticket = request.headers["x-studio-session"];
    if (ticket) result["x-studio-session"] = ticket;
  }
  return result;
};

function expiry(expiresAt: number | undefined): Effect.Effect<void> {
  if (expiresAt === undefined) return Effect.never;
  return Effect.gen(function* () {
    for (;;) {
      const now = (yield* DateTime.now).epochMilliseconds;
      const delay = studioExpiryDelay(expiresAt, now);
      if (delay === 0) return;
      yield* Effect.sleep(Duration.millis(delay));
    }
  });
}

const nativeEventStream = Effect.fn("StudioProxy.nativeEventStream")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstream: Response,
  principal: EnvironmentAuth.AuthenticatedSession,
  sessions: SessionStore.SessionStore["Service"],
) {
  const target = NodeHttpServerRequest.toServerResponse(request);
  if (!target || !("flushHeaders" in target) || !upstream.body)
    return refuse(502, "STUDIO_UPSTREAM_FAILED");
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const deadline = principal.expiresAt?.epochMilliseconds;
  yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel().catch(() => undefined)));
  const headers = replyHeaders(upstream.headers);
  const opened = yield* sessions
    .writeActiveFrame(principal.sessionId, principal.expiresAt, () => {
      if (target.destroyed || target.writableEnded) return false;
      target.writeHead(upstream.status, { ...headers, "cache-control": "no-store" });
      target.flushHeaders();
      return true;
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!opened) return refuse(401, "UNAUTHORIZED");
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (!target.writableEnded && !target.destroyed) target.end();
    }),
  );

  const drain = Effect.callback<void>((resume) => {
    if (target.destroyed || target.writableEnded) {
      resume(Effect.void);
      return;
    }
    const done = () => resume(Effect.void);
    target.once("drain", done);
    target.once("close", done);
    return Effect.sync(() => {
      target.removeListener("drain", done);
      target.removeListener("close", done);
    });
  });
  const sendFrames = Effect.gen(function* () {
    let pending = "";
    for (;;) {
      const { value, done } = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: () => "STUDIO_STREAM_READ_FAILED" as const,
      });
      if (done || target.destroyed || target.writableEnded) return;
      pending += decoder.decode(value, { stream: true });
      let end: RegExpExecArray | null;
      while ((end = /\r?\n\r?\n/u.exec(pending)) !== null) {
        if (end.index > maxFrame) return;
        const length = end.index + end[0].length;
        const frame = pending.slice(0, length);
        pending = pending.slice(length);
        const written = yield* sessions.writeActiveFrame(
          principal.sessionId,
          principal.expiresAt,
          () => (target.destroyed || target.writableEnded ? false : target.write(frame, "utf8")),
        );
        if (written === undefined || target.destroyed || target.writableEnded) return;
        if (!written) yield* drain;
      }
      if (pending.length > maxFrame) return;
    }
  }).pipe(Effect.orElseSucceed(() => undefined));
  yield* Effect.raceFirst(
    sendFrames,
    Effect.raceFirst(
      sessions
        .awaitInvalidation(principal.sessionId, principal.proofKeyThumbprint)
        .pipe(Effect.orElseSucceed(() => undefined)),
      expiry(deadline),
    ),
  );
  if (!target.writableEnded) target.end();
  return HttpServerResponse.empty({ status: upstream.status });
});

const makeStudioRequestController = () => new AbortController();

const fetchStudio = (target: string, init: RequestInit) =>
  fetch(target, { ...init, redirect: "manual" });

const makeRoutes = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const upstream = configuredStudioUpstream();
  const handler = Effect.scoped(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      const raw = Array.isArray(incoming?.rawHeaders)
        ? (incoming.url ?? request.originalUrl)
        : request.originalUrl.replace(/^https?:\/\/[^/]+/iu, "");
      const method = request.method;
      const write = method !== "GET" && method !== "HEAD";
      const credential = EnvironmentAuth.selectRequestCredential(
        request,
        sessions.cookieName,
        sessions.legacyCookieName,
      );
      const isCookie =
        credential === undefined
          ? request.headers.authorization === undefined
          : EnvironmentAuth.isBrowserCookieCredential(credential.source);
      // Authenticate the cookie first so a valid session with an invalid write Origin receives 403.
      const authRequest =
        write && isCookie
          ? request.modify({ headers: Headers.remove(request.headers, "origin") })
          : request;
      const principal = yield* auth.authenticateHttpRequest(authRequest).pipe(Effect.option);
      if (Option.isNone(principal)) {
        const dpop = /^DPoP /iu.test(request.headers.authorization ?? "");
        return refuse(401, "UNAUTHORIZED", dpop ? { "www-authenticate": "DPoP" } : {});
      }
      const requiredScopes = write ? writeScopes : readScopes;
      if (!requiredScopes.every((scope) => principal.value.scopes.includes(scope)))
        return refuse(403, "FORBIDDEN");
      if (write && isCookie) {
        const outer = requestUrl(request);
        if (Option.isNone(outer) || request.headers.origin !== outer.value.origin)
          return refuse(403, "FORBIDDEN");
      }
      if (!upstream) return refuse(503, "STUDIO_UPSTREAM_UNAVAILABLE");

      if (raw === prefix + "/session-probe" && method === "GET") {
        return HttpServerResponse.jsonUnsafe(
          { authenticated: true },
          { headers: { "cache-control": "no-store" } },
        );
      }
      if (raw === prefix + "/shell-config" && method === "GET") {
        return HttpServerResponse.jsonUnsafe(configuredStudioShell(), {
          headers: { "cache-control": "no-store" },
        });
      }

      const ticket = request.headers["x-studio-session"];
      if (ticket !== undefined && !/^[a-f0-9]{64}$/iu.test(ticket))
        return refuse(400, "INVALID_STUDIO_SESSION");
      const unlocking = raw === prefix + "/local-unlock" && method === "POST";
      const target = unlocking ? { status: 200 as const, path: exchange } : studioProxyTarget(raw);
      if (target.status !== 200)
        return refuse(
          target.status,
          target.status === 400
            ? "INVALID_STUDIO_PATH"
            : target.status === 403
              ? "FORBIDDEN"
              : "NOT_FOUND",
        );

      const token = unlocking ? yield* Effect.promise(configuredStudioToken) : undefined;
      if (unlocking && !token) return refuse(503, "STUDIO_UNLOCK_UNAVAILABLE");

      let body: ArrayBuffer | string | undefined;
      if (unlocking) {
        body = encodeUnlockBody({
          t3SessionId: principal.value.sessionId,
          t3Subject: principal.value.subject,
          t3Method: principal.value.method,
        });
      } else if (write) {
        if (Number(request.headers["content-length"] ?? 0) > maxBytes)
          return refuse(413, "STUDIO_BODY_LIMIT");
        const bytes = yield* request.arrayBuffer.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
          Effect.option,
        );
        if (Option.isNone(bytes)) return refuse(400, "INVALID_REQUEST");
        if (bytes.value.byteLength > maxBytes) return refuse(413, "STUDIO_BODY_LIMIT");
        if (bytes.value.byteLength > 0) body = bytes.value;
      }

      const controller = yield* Effect.acquireRelease(
        Effect.sync(makeStudioRequestController),
        (active) => Effect.sync(() => active.abort()),
      );
      const downstream = yield* Effect.tryPromise({
        try: (signal) =>
          fetchStudio(upstream.origin + target.path, {
            method,
            headers: requestHeaders(request, upstream.host, token),
            signal: AbortSignal.any([signal, controller.signal]),
            ...(body === undefined ? {} : { body }),
          }),
        catch: () => "STUDIO_UPSTREAM_FAILED" as const,
      }).pipe(
        // Bound response headers here. The request scope owns an open SSE body.
        Effect.timeoutOption("10 seconds"),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (
        Option.isNone(downstream) ||
        (downstream.value.status >= 300 && downstream.value.status < 400)
      ) {
        return refuse(502, "STUDIO_UPSTREAM_FAILED");
      }
      const response = downstream.value;
      if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
        return yield* nativeEventStream(request, response, principal.value, sessions);
      }
      const headers = replyHeaders(response.headers);
      if (method === "HEAD" || response.status === 204 || response.status === 205) {
        return HttpServerResponse.empty({ status: response.status, headers });
      }
      const bytes = yield* Effect.tryPromise({
        try: () => response.arrayBuffer(),
        catch: () => "STUDIO_UPSTREAM_FAILED" as const,
      }).pipe(Effect.option);
      if (Option.isNone(bytes)) return refuse(502, "STUDIO_UPSTREAM_FAILED");
      return HttpServerResponse.uint8Array(new Uint8Array(bytes.value), {
        status: response.status,
        headers,
        ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
      });
    }),
  );
  return Layer.mergeAll(
    HttpRouter.add("*", "/api/studio", handler),
    HttpRouter.add("*", "/api/studio/*", handler),
  );
});

export const layerStudioProxyRoutes = Layer.unwrap(makeRoutes);
