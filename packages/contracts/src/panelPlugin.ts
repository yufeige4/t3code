import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PeerLinkStatus } from "./peerLink.ts";

const PANEL_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isValidPanelPluginId(value: string): boolean {
  return PANEL_PLUGIN_ID_PATTERN.test(value);
}

/**
 * Validates that a proxy entry target is strictly a loopback HTTP URL with no embedded credentials
 * or query/fragment components, preventing SSRF to LAN, Tailscale, or external hosts.
 */
export function isLoopbackProxyTarget(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

export const PanelPluginId = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => isValidPanelPluginId(value), {
    expected: "a lowercase kebab-case plugin id (1-64 chars)",
  }),
);
export type PanelPluginId = typeof PanelPluginId.Type;

export const PanelPluginSlot = Schema.Literals(["sidebar", "right-panel"]);
export type PanelPluginSlot = typeof PanelPluginSlot.Type;

export const PanelPluginCapability = Schema.Literals([
  "theme",
  "context",
  "file.reveal",
  "thread.open",
  "api.proxy",
]);
export type PanelPluginCapability = typeof PanelPluginCapability.Type;

export const PanelPluginProxyEntry = Schema.Struct({
  type: Schema.Literal("proxy"),
  target: TrimmedNonEmptyString.check(
    Schema.makeFilter((value: string) => isLoopbackProxyTarget(value), {
      expected: "a loopback http:// URL without credentials",
    }),
  ),
  mountPath: TrimmedNonEmptyString.check(
    Schema.makeFilter((value: string) => value.startsWith("/") && !value.includes(".."), {
      expected: "a normalized mountPath starting with '/'",
    }),
  ),
});
export type PanelPluginProxyEntry = typeof PanelPluginProxyEntry.Type;

export const PanelPluginStaticEntry = Schema.Struct({
  type: Schema.Literal("static"),
  path: TrimmedNonEmptyString.check(
    Schema.makeFilter(
      (value: string) => !value.startsWith("/") && !value.startsWith("\\") && !value.includes(".."),
      {
        expected: "a relative path within the plugin directory",
      },
    ),
  ),
});
export type PanelPluginStaticEntry = typeof PanelPluginStaticEntry.Type;

export const PanelPluginEntry = Schema.Union([PanelPluginProxyEntry, PanelPluginStaticEntry]);
export type PanelPluginEntry = typeof PanelPluginEntry.Type;

/**
 * Raw manifest parsed from `panel.json` on disk (`~/.t3/panels/<id>/panel.json`,
 * `~/.t3code/panels/<id>/panel.json`, or `<workspace>/.t3/panels/<id>/panel.json`).
 * Optional sibling `launch.json` tells the server how to start a proxy plugin's
 * loopback process on boot; it is not part of this wire schema.
 */
export const PanelPluginManifest = Schema.Struct({
  id: PanelPluginId,
  version: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  slots: Schema.Array(PanelPluginSlot),
  entry: PanelPluginEntry,
  capabilities: Schema.Array(PanelPluginCapability),
});
export type PanelPluginManifest = typeof PanelPluginManifest.Type;

export const PanelPluginOrigin = Schema.Literals(["user", "legacy-user", "workspace"]);
export type PanelPluginOrigin = typeof PanelPluginOrigin.Type;

/**
 * Public summary returned to the web client; never leaks local filesystem paths or raw proxy targets.
 */
export const PanelPluginSummary = Schema.Struct({
  id: PanelPluginId,
  version: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  slots: Schema.Array(PanelPluginSlot),
  capabilities: Schema.Array(PanelPluginCapability),
  origin: PanelPluginOrigin,
  entryUrl: TrimmedNonEmptyString,
  proxyBaseUrl: Schema.NullOr(TrimmedNonEmptyString),
});
export type PanelPluginSummary = typeof PanelPluginSummary.Type;

export const PanelPluginPeerLinkBoundary = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  status: PeerLinkStatus,
  access: AuthMcpClientAccess,
});
export type PanelPluginPeerLinkBoundary = typeof PanelPluginPeerLinkBoundary.Type;

/**
 * Read-only view of the host T3 environment's communication boundary injected into sandboxed panel
 * plugins via the MessageChannel bridge (`host.init`).
 */
export const PanelPluginEnvironmentBoundary = Schema.Struct({
  localEnvironmentId: EnvironmentId,
  linkedEnvironmentsEnabled: Schema.Boolean,
  links: Schema.Array(PanelPluginPeerLinkBoundary),
});
export type PanelPluginEnvironmentBoundary = typeof PanelPluginEnvironmentBoundary.Type;

export const PanelPluginListResponse = Schema.Struct({
  plugins: Schema.Array(PanelPluginSummary),
  environmentBoundary: PanelPluginEnvironmentBoundary,
});
export type PanelPluginListResponse = typeof PanelPluginListResponse.Type;

/**
 * MessageChannel protocol types exchanged between `PluginPanelHost` and sandboxed plugin iframes.
 */
export interface PanelPluginHostInitMessage {
  readonly type: "host.init";
  readonly pluginId: string;
  readonly theme: {
    readonly appearance: "light" | "dark";
    readonly cssVariables: Readonly<Record<string, string>>;
  };
  readonly context: {
    readonly slot: PanelPluginSlot;
    readonly workspaceRoot?: string | undefined;
    readonly activeThreadId?: string | undefined;
    readonly activeEnvironmentId?: string | undefined;
  };
  readonly proxyBaseUrl: string | null;
  readonly environmentBoundary: PanelPluginEnvironmentBoundary;
}

export interface PanelPluginHostThemeMessage {
  readonly type: "host.theme";
  readonly theme: PanelPluginHostInitMessage["theme"];
}

export interface PanelPluginHostContextMessage {
  readonly type: "host.context";
  readonly context: PanelPluginHostInitMessage["context"];
}

export interface PanelPluginHostApiResponseMessage {
  readonly type: "api.response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly status: number;
  readonly data: unknown;
}

export type PanelPluginHostToPluginMessage =
  | PanelPluginHostInitMessage
  | PanelPluginHostThemeMessage
  | PanelPluginHostContextMessage
  | PanelPluginHostApiResponseMessage;

export type PanelPluginApiRequestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type PanelPluginToHostMessage =
  | { readonly type: "plugin.ready" }
  | { readonly type: "plugin.resize"; readonly height: number }
  | { readonly type: "file.reveal"; readonly path: string; readonly line?: number | undefined }
  | {
      readonly type: "thread.open";
      readonly threadId: string;
      readonly environmentId?: string | undefined;
    }
  | {
      readonly type: "api.request";
      readonly requestId: string;
      readonly method: PanelPluginApiRequestMethod;
      readonly path: string;
      readonly body?: unknown;
    };
