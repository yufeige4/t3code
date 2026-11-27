// Serves static plugin assets from validated local paths using Node fs/path APIs.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  isLoopbackProxyTarget,
  isValidPanelPluginId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import * as Mime from "effect/http/Mime";

import { authenticateRawRouteWithScope } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PanelPluginRegistry from "./PanelPluginRegistry.ts";

const PANEL_PLUGIN_ROUTE_PREFIX = "/api/panel-plugins";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  "x-forwarded-proto",
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "clear-site-data",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

function isLoopbackRedirectLocation(location: string, baseUrl: string): boolean {
  let resolved: URL;
  try {
    resolved = new URL(location, baseUrl);
  } catch {
    return false;
  }
  if (resolved.protocol !== "http:") {
    return false;
  }
  if (resolved.username !== "" || resolved.password !== "") {
    return false;
  }
  const host = resolved.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function joinProxyPath(mountPath: string, subpath: string): string {
  if (subpath === "") {
    return mountPath;
  }
  if (mountPath.endsWith("/") && subpath.startsWith("/")) {
    return `${mountPath.slice(0, -1)}${subpath}`;
  }
  return `${mountPath}${subpath}`;
}

function buildValidatedLoopbackUrl(
  target: string,
  pathname: string,
  search: string,
): string | null {
  if (!isLoopbackProxyTarget(target)) {
    return null;
  }
  const parsedTarget = new URL(target);
  const baseTarget = target.replace(/\/+$/, "");
  const candidate = `${baseTarget}${pathname}${search}`;
  let parsedCandidate: URL;
  try {
    parsedCandidate = new URL(candidate);
  } catch {
    return null;
  }
  if (parsedCandidate.origin !== parsedTarget.origin) {
    return null;
  }
  return parsedCandidate.toString();
}

function buildUpstreamHeaders(
  request: HttpServerRequest.HttpServerRequest,
  upstreamOrigin: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(request.headers)) {
    const name = rawName.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) {
      continue;
    }
    headers[name] = value;
  }
  if (request.headers.origin !== undefined) {
    headers.origin = upstreamOrigin;
  }
  return headers;
}

function staticContentType(filePath: string): string {
  const detected = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
  if (
    (detected.startsWith("text/") ||
      detected === "application/javascript" ||
      detected === "application/json") &&
    !detected.includes("charset=")
  ) {
    return `${detected}; charset=utf-8`;
  }
  return detected;
}

function decodeSubpathToRelative(
  subpath: string,
):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly status: 400 | 403 } {
  const trimmed = subpath.replace(/^\/+/, "");
  if (trimmed.length === 0) {
    return { ok: true, path: "" };
  }
  const rawSegments = trimmed.split("/");
  const decodedSegments: Array<string> = [];
  for (const segment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return { ok: false, status: 400 };
    }
    if (
      decoded.includes("\0") ||
      decoded.includes("\\") ||
      decoded.includes("/") ||
      decoded === ".."
    ) {
      return { ok: false, status: 403 };
    }
    if (decoded === "" || decoded === ".") {
      continue;
    }
    decodedSegments.push(decoded);
  }
  return { ok: true, path: decodedSegments.join("/") };
}

const serveStaticEntry = Effect.fn("PanelPluginProxy.serveStaticEntry")(function* (
  request: HttpServerRequest.HttpServerRequest,
  plugin: PanelPluginRegistry.DiscoveredPanelPlugin,
  entryPath: string,
  subpath: string,
) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }

  let resolution: PanelPluginRegistry.StaticFileResolution;
  if (subpath === "" || subpath === "/") {
    resolution = PanelPluginRegistry.resolveContainedStaticFile(plugin.pluginDir, entryPath);
  } else {
    const decoded = decodeSubpathToRelative(subpath);
    if (!decoded.ok) {
      return HttpServerResponse.text(decoded.status === 400 ? "Bad Request" : "Forbidden", {
        status: decoded.status,
      });
    }
    const relTarget = decoded.path === "" ? entryPath : decoded.path;
    const entryDir = NodePath.posix.dirname(entryPath.replace(/\\/g, "/"));
    if (decoded.path !== "" && entryDir !== "." && entryDir !== "") {
      const relativeToEntryDir = PanelPluginRegistry.resolveContainedStaticFile(
        plugin.pluginDir,
        `${entryDir}/${relTarget}`,
      );
      resolution =
        relativeToEntryDir._tag === "not_found"
          ? PanelPluginRegistry.resolveContainedStaticFile(plugin.pluginDir, relTarget)
          : relativeToEntryDir;
    } else {
      resolution = PanelPluginRegistry.resolveContainedStaticFile(plugin.pluginDir, relTarget);
    }
  }

  if (resolution._tag === "forbidden") {
    return HttpServerResponse.text("Forbidden", { status: 403 });
  }
  if (resolution._tag === "not_found") {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const bytes = yield* Effect.tryPromise({
    try: () => NodeFS.promises.readFile(resolution.realPath),
    catch: () => undefined,
  }).pipe(Effect.option);
  if (Option.isNone(bytes)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const contentType = staticContentType(resolution.realPath);
  const headers = {
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  } as const;

  if (request.method === "HEAD") {
    return HttpServerResponse.empty({
      status: 200,
      headers: {
        ...headers,
        "content-type": contentType,
        "content-length": String(bytes.value.byteLength),
      },
    });
  }

  return HttpServerResponse.uint8Array(bytes.value, {
    status: 200,
    contentType,
    headers,
  });
});

const proxyLoopbackHttp = Effect.fn("PanelPluginProxy.proxyLoopbackHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
) {
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }

  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upstreamOrigin = new URL(upstreamUrl).origin;
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders(buildUpstreamHeaders(request, upstreamOrigin)),
    READ_METHODS.has(method)
      ? (self) => self
      : HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        }),
  );

  const responseOption = yield* httpClient.execute(upstreamRequest).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.tapError((cause) =>
      Effect.logWarning("Panel plugin upstream request failed", {
        upstreamOrigin,
        reason: cause.reason._tag,
      }),
    ),
    Effect.option,
  );
  if (Option.isNone(responseOption)) {
    return HttpServerResponse.text("Bad Gateway", { status: 502 });
  }

  const response = responseOption.value;
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.location;
    if (location !== undefined && !isLoopbackRedirectLocation(location, upstreamUrl)) {
      return HttpServerResponse.text("Bad Gateway", { status: 502 });
    }
  }

  const headers: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(response.headers)) {
    const name = rawName.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(name) || value === undefined) {
      continue;
    }
    headers[name] = value;
  }
  headers["x-content-type-options"] = "nosniff";
  headers["cache-control"] = "no-store, no-transform";

  if (method === "HEAD" || response.status === 204 || response.status === 304) {
    return HttpServerResponse.empty({
      status: response.status,
      headers,
    });
  }

  return HttpServerResponse.stream(response.stream, {
    status: response.status,
    headers,
    ...(headers["content-type"] !== undefined ? { contentType: headers["content-type"] } : {}),
  });
});

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!ALLOWED_METHODS.has(request.method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }

  yield* authenticateRawRouteWithScope(
    READ_METHODS.has(request.method) ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope,
  );

  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const prefix = `${PANEL_PLUGIN_ROUTE_PREFIX}/`;
  if (!url.value.pathname.startsWith(prefix)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const afterPrefix = url.value.pathname.slice(prefix.length);
  const slashIndex = afterPrefix.indexOf("/");
  if (slashIndex <= 0) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const pluginId = afterPrefix.slice(0, slashIndex);
  const remaining = afterPrefix.slice(slashIndex);
  if (!isValidPanelPluginId(pluginId)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const registry = yield* PanelPluginRegistry.PanelPluginRegistry;
  const pluginOption = yield* registry.get(pluginId);
  if (Option.isNone(pluginOption)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const plugin = pluginOption.value;

  if (remaining === "/entry" || remaining.startsWith("/entry/")) {
    const subpath = remaining.slice("/entry".length);
    if (plugin.manifest.entry.type === "static") {
      return yield* serveStaticEntry(request, plugin, plugin.manifest.entry.path, subpath);
    }
    const upstreamPathname = joinProxyPath(plugin.manifest.entry.mountPath, subpath);
    const upstreamUrl = buildValidatedLoopbackUrl(
      plugin.manifest.entry.target,
      upstreamPathname,
      url.value.search,
    );
    if (upstreamUrl === null) {
      return HttpServerResponse.text("Bad Gateway", { status: 502 });
    }
    return yield* proxyLoopbackHttp(request, upstreamUrl);
  }

  if (remaining === "/proxy" || remaining.startsWith("/proxy/")) {
    if (
      !plugin.manifest.capabilities.includes("api.proxy") ||
      plugin.manifest.entry.type !== "proxy"
    ) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }
    const subpath = remaining === "/proxy" ? "" : remaining.slice("/proxy/".length);
    const upstreamUrl = buildValidatedLoopbackUrl(
      plugin.manifest.entry.target,
      `/${subpath}`,
      url.value.search,
    );
    if (upstreamUrl === null) {
      return HttpServerResponse.text("Bad Gateway", { status: 502 });
    }
    return yield* proxyLoopbackHttp(request, upstreamUrl);
  }

  return HttpServerResponse.text("Not Found", { status: 404 });
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

export const layer = HttpRouter.add("*", `${PANEL_PLUGIN_ROUTE_PREFIX}/*`, handler);
