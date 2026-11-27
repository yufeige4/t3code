import type {
  PanelPluginApiRequestMethod,
  PanelPluginCapability,
  PanelPluginEnvironmentBoundary,
  PanelPluginHostApiResponseMessage,
  PanelPluginHostContextMessage,
  PanelPluginHostInitMessage,
  PanelPluginHostThemeMessage,
  PanelPluginSlot,
  PanelPluginSummary,
  PanelPluginToHostMessage,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { useHtmlRenderTheme } from "../../hooks/useHtmlRenderTheme";
import { cn } from "../../lib/utils";

const ALLOWED_PROXY_METHODS = new Set<PanelPluginApiRequestMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const MIN_PLUGIN_RESIZE_HEIGHT = 64;
const MAX_PLUGIN_RESIZE_HEIGHT = 4096;

export interface PluginPanelHostProps {
  readonly plugin: PanelPluginSummary;
  readonly environmentBoundary: PanelPluginEnvironmentBoundary;
  readonly slot: PanelPluginSlot;
  readonly workspaceRoot?: string | undefined;
  readonly activeThreadId?: string | undefined;
  readonly activeEnvironmentId?: string | undefined;
  readonly onReady?: (() => void) | undefined;
  readonly onRevealFile?: ((relativePath: string, line?: number) => void) | undefined;
  readonly onOpenThread?: ((environmentId: string, threadId: string) => void) | undefined;
  readonly onResize?: ((height: number) => void) | undefined;
  readonly className?: string | undefined;
}

export function isSafePluginRelativePath(rawPath: string): boolean {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.includes("\0") || trimmed.includes("\\")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("~") || /^[a-zA-Z]:/.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split("/");
  return segments.every((segment) => segment !== "..");
}

export function resolveAllowedPluginThreadTarget(
  message: { readonly threadId: string; readonly environmentId?: string | undefined },
  boundary: PanelPluginEnvironmentBoundary,
): { readonly environmentId: string; readonly threadId: string } | null {
  if (typeof message.threadId !== "string") return null;
  const threadId = message.threadId.trim();
  if (threadId.length === 0) return null;

  const requestedEnvironmentId =
    typeof message.environmentId === "string" && message.environmentId.trim().length > 0
      ? message.environmentId.trim()
      : boundary.localEnvironmentId;

  if (requestedEnvironmentId === boundary.localEnvironmentId) {
    return {
      environmentId: boundary.localEnvironmentId,
      threadId,
    };
  }

  if (
    boundary.linkedEnvironmentsEnabled !== true ||
    !boundary.links.some((link) => link.environmentId === requestedEnvironmentId)
  ) {
    return null;
  }

  return {
    environmentId: requestedEnvironmentId,
    threadId,
  };
}

function clampPluginResizeHeight(height: number): number | null {
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) {
    return null;
  }
  return Math.min(MAX_PLUGIN_RESIZE_HEIGHT, Math.max(MIN_PLUGIN_RESIZE_HEIGHT, Math.round(height)));
}

export function resolveAllowedPluginProxyPath(
  rawPath: string,
  proxyBaseUrl: string | null,
): string | null {
  if (!proxyBaseUrl || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.includes("\\")) return null;
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("//")) return null;

  const normalizedBase = proxyBaseUrl.replace(/\/+$/, "");
  let candidate: string;
  if (trimmed === normalizedBase || trimmed.startsWith(`${normalizedBase}/`)) {
    candidate = trimmed;
  } else if (trimmed.startsWith("/api/panel-plugins/")) {
    return null;
  } else if (trimmed.startsWith("/")) {
    candidate = `${normalizedBase}${trimmed}`;
  } else {
    return null;
  }

  const pathnameOnly = candidate.split("?")[0] ?? "";
  if (pathnameOnly.split("/").some((segment) => segment === "..")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate, "http://panel-host.invalid");
  } catch {
    return null;
  }
  if (parsed.origin !== "http://panel-host.invalid") {
    return null;
  }
  if (parsed.pathname !== normalizedBase && !parsed.pathname.startsWith(`${normalizedBase}/`)) {
    return null;
  }
  return `${parsed.pathname}${parsed.search}`;
}

function parsePluginToHostMessage(raw: unknown): PanelPluginToHostMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  switch (candidate.type) {
    case "plugin.ready":
      return { type: "plugin.ready" };
    case "plugin.resize":
      if (typeof candidate.height !== "number") return null;
      return { type: "plugin.resize", height: candidate.height };
    case "file.reveal":
      if (typeof candidate.path !== "string") return null;
      if (candidate.line !== undefined && typeof candidate.line !== "number") return null;
      return {
        type: "file.reveal",
        path: candidate.path,
        ...(candidate.line !== undefined ? { line: candidate.line } : {}),
      };
    case "thread.open":
      if (typeof candidate.threadId !== "string") return null;
      if (candidate.environmentId !== undefined && typeof candidate.environmentId !== "string") {
        return null;
      }
      return {
        type: "thread.open",
        threadId: candidate.threadId,
        ...(candidate.environmentId !== undefined
          ? { environmentId: candidate.environmentId }
          : {}),
      };
    case "api.request": {
      if (
        typeof candidate.requestId !== "string" ||
        candidate.requestId.trim().length === 0 ||
        typeof candidate.method !== "string" ||
        !ALLOWED_PROXY_METHODS.has(candidate.method as PanelPluginApiRequestMethod) ||
        typeof candidate.path !== "string"
      ) {
        return null;
      }
      return {
        type: "api.request",
        requestId: candidate.requestId,
        method: candidate.method as PanelPluginApiRequestMethod,
        path: candidate.path,
        ...(candidate.body !== undefined ? { body: candidate.body } : {}),
      };
    }
    default:
      return null;
  }
}

export interface PluginApiRequestPayload {
  readonly requestId: string;
  readonly method: PanelPluginApiRequestMethod;
  readonly resolvedPath: string;
  readonly body?: unknown;
}

export interface PluginMessageDispatchOptions {
  readonly capabilities: ReadonlyArray<PanelPluginCapability>;
  readonly environmentBoundary: PanelPluginEnvironmentBoundary;
  readonly proxyBaseUrl?: string | null | undefined;
  readonly onReady?: (() => void) | undefined;
  readonly onResize?: ((height: number) => void) | undefined;
  readonly onRevealFile?: ((relativePath: string, line?: number) => void) | undefined;
  readonly onOpenThread?: ((environmentId: string, threadId: string) => void) | undefined;
  readonly onApiRequest?: ((request: PluginApiRequestPayload) => void) | undefined;
  readonly onApiRequestDenied?: ((requestId: string) => void) | undefined;
}

export function dispatchPluginToHostMessage(
  rawData: unknown,
  options: PluginMessageDispatchOptions,
): boolean {
  const message = parsePluginToHostMessage(rawData);
  if (!message) return false;

  switch (message.type) {
    case "plugin.ready":
      options.onReady?.();
      return true;
    case "plugin.resize": {
      const clamped = clampPluginResizeHeight(message.height);
      if (clamped === null) return false;
      options.onResize?.(clamped);
      return true;
    }
    case "file.reveal": {
      if (!options.capabilities.includes("file.reveal")) return false;
      if (!isSafePluginRelativePath(message.path)) return false;
      const normalizedLine =
        typeof message.line === "number" && Number.isFinite(message.line) && message.line >= 1
          ? Math.trunc(message.line)
          : undefined;
      options.onRevealFile?.(message.path.trim(), normalizedLine);
      return true;
    }
    case "thread.open": {
      if (!options.capabilities.includes("thread.open")) return false;
      const target = resolveAllowedPluginThreadTarget(message, options.environmentBoundary);
      if (!target) return false;
      options.onOpenThread?.(target.environmentId, target.threadId);
      return true;
    }
    case "api.request": {
      if (!options.capabilities.includes("api.proxy")) {
        options.onApiRequestDenied?.(message.requestId);
        return false;
      }
      const resolvedPath = resolveAllowedPluginProxyPath(
        message.path,
        options.proxyBaseUrl ?? null,
      );
      if (!resolvedPath) {
        options.onApiRequestDenied?.(message.requestId);
        return false;
      }
      options.onApiRequest?.({
        requestId: message.requestId,
        method: message.method,
        resolvedPath,
        ...(message.body !== undefined ? { body: message.body } : {}),
      });
      return true;
    }
  }
}

export interface PluginHostChannelTarget {
  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void;
}

export function establishPluginHostChannel(options: {
  readonly targetWindow: PluginHostChannelTarget;
  readonly plugin: PanelPluginSummary;
  readonly theme: PanelPluginHostInitMessage["theme"];
  readonly context: PanelPluginHostInitMessage["context"];
  readonly environmentBoundary: PanelPluginEnvironmentBoundary;
  readonly onMessage: (rawData: unknown) => void;
}): MessagePort {
  const channel = new MessageChannel();
  channel.port1.onmessage = (event: MessageEvent) => {
    options.onMessage(event.data);
  };
  channel.port1.start?.();

  const initMessage: PanelPluginHostInitMessage = {
    type: "host.init",
    pluginId: options.plugin.id,
    theme: options.theme,
    context: options.context,
    proxyBaseUrl: options.plugin.proxyBaseUrl,
    environmentBoundary: options.environmentBoundary,
  };

  options.targetWindow.postMessage(initMessage, "*", [channel.port2]);
  return channel.port1;
}

export function PluginPanelHost({
  plugin,
  environmentBoundary,
  slot,
  workspaceRoot,
  activeThreadId,
  activeEnvironmentId,
  onReady,
  onRevealFile,
  onOpenThread,
  onResize,
  className,
}: PluginPanelHostProps) {
  const htmlTheme = useHtmlRenderTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const lastSentThemeRef = useRef<string | null>(null);
  const lastSentContextRef = useRef<string | null>(null);
  const entryKey = `${plugin.id}\0${plugin.entryUrl}`;
  const activeEntryKeyRef = useRef(entryKey);
  const [readyEntryKey, setReadyEntryKey] = useState<string | null>(null);
  const ready = readyEntryKey === entryKey;

  const themePayload: PanelPluginHostInitMessage["theme"] = {
    appearance: htmlTheme.appearance,
    cssVariables: htmlTheme.variables,
  };
  const contextPayload: PanelPluginHostInitMessage["context"] = {
    slot,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(activeThreadId !== undefined ? { activeThreadId } : {}),
    ...(activeEnvironmentId !== undefined ? { activeEnvironmentId } : {}),
  };
  const themeSignature = JSON.stringify(themePayload);
  const contextSignature = JSON.stringify(contextPayload);

  const postApiResponse = (
    response: PanelPluginHostApiResponseMessage,
    expectedEntryKey: string,
  ) => {
    const port = portRef.current;
    if (!port || activeEntryKeyRef.current !== expectedEntryKey) return;
    port.postMessage(response);
  };

  const executeBridgedApiRequest = async (
    request: PluginApiRequestPayload,
    expectedEntryKey: string,
  ) => {
    try {
      const isDesktop = typeof window !== "undefined" && window.desktopBridge !== undefined;
      const headers: Record<string, string> = {};
      let credentials: RequestCredentials = "same-origin";

      if (isDesktop) {
        credentials = "omit";
        const bearerToken = await readDesktopPrimaryBearerToken();
        if (bearerToken) {
          headers.authorization = `Bearer ${bearerToken}`;
        }
      }
      if (request.body !== undefined) {
        headers["content-type"] = "application/json";
      }

      let targetUrl = request.resolvedPath;
      try {
        targetUrl = resolvePrimaryEnvironmentHttpUrl(request.resolvedPath);
      } catch {
        targetUrl = request.resolvedPath;
      }

      const res = await globalThis.fetch(targetUrl, {
        method: request.method,
        credentials,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
      });
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? (JSON.parse(text) as unknown) : null;
      } catch {
        data = { raw: text };
      }
      postApiResponse(
        {
          type: "api.response",
          requestId: request.requestId,
          ok: res.ok,
          status: res.status,
          data,
        },
        expectedEntryKey,
      );
    } catch {
      postApiResponse(
        {
          type: "api.response",
          requestId: request.requestId,
          ok: false,
          status: 502,
          data: { code: "api_proxy_failed" },
        },
        expectedEntryKey,
      );
    }
  };

  const handlePortMessage = useEffectEvent((rawData: unknown) => {
    dispatchPluginToHostMessage(rawData, {
      capabilities: plugin.capabilities,
      environmentBoundary,
      proxyBaseUrl: plugin.proxyBaseUrl,
      onReady: () => {
        setReadyEntryKey(entryKey);
        onReady?.();
      },
      onResize,
      onRevealFile,
      onOpenThread,
      onApiRequest: (request) => {
        void executeBridgedApiRequest(request, entryKey);
      },
      onApiRequestDenied: (requestId) => {
        postApiResponse(
          {
            type: "api.response",
            requestId,
            ok: false,
            status: 403,
            data: { code: "api_proxy_forbidden" },
          },
          entryKey,
        );
      },
    });
  });

  const closePort = () => {
    const port = portRef.current;
    if (!port) return;
    port.onmessage = null;
    port.close();
    portRef.current = null;
    lastSentThemeRef.current = null;
    lastSentContextRef.current = null;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tears down the active MessageChannel port when the plugin entry changes or unmounts
  useEffect(() => {
    activeEntryKeyRef.current = entryKey;
    return () => {
      const port = portRef.current;
      if (!port) return;
      port.onmessage = null;
      port.close();
      portRef.current = null;
      lastSentThemeRef.current = null;
      lastSentContextRef.current = null;
    };
  }, [entryKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards live host theme updates to the connected iframe MessagePort
  useEffect(() => {
    const port = portRef.current;
    if (!port || lastSentThemeRef.current === themeSignature) return;
    lastSentThemeRef.current = themeSignature;
    const message: PanelPluginHostThemeMessage = {
      type: "host.theme",
      theme: {
        appearance: htmlTheme.appearance,
        cssVariables: htmlTheme.variables,
      },
    };
    port.postMessage(message);
  }, [htmlTheme.appearance, htmlTheme.variables, themeSignature]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards live host context updates to the connected iframe MessagePort
  useEffect(() => {
    const port = portRef.current;
    if (!port || lastSentContextRef.current === contextSignature) return;
    lastSentContextRef.current = contextSignature;
    const message: PanelPluginHostContextMessage = {
      type: "host.context",
      context: {
        slot,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(activeThreadId !== undefined ? { activeThreadId } : {}),
        ...(activeEnvironmentId !== undefined ? { activeEnvironmentId } : {}),
      },
    };
    port.postMessage(message);
  }, [slot, workspaceRoot, activeThreadId, activeEnvironmentId, contextSignature]);

  const handleIframeLoad = () => {
    closePort();
    setReadyEntryKey(null);

    const targetWindow = iframeRef.current?.contentWindow;
    if (!targetWindow || typeof MessageChannel === "undefined") {
      return;
    }

    portRef.current = establishPluginHostChannel({
      targetWindow,
      plugin,
      theme: themePayload,
      context: contextPayload,
      environmentBoundary,
      onMessage: (rawData) => {
        handlePortMessage(rawData);
      },
    });
    lastSentThemeRef.current = themeSignature;
    lastSentContextRef.current = contextSignature;
  };

  return (
    <iframe
      ref={iframeRef}
      src={plugin.entryUrl}
      title={plugin.title}
      // Omitting allow-same-origin isolates the plugin from host cookies and storage.
      sandbox="allow-scripts allow-forms"
      data-plugin-id={plugin.id}
      data-plugin-ready={ready ? "true" : "false"}
      onLoad={handleIframeLoad}
      style={{ colorScheme: htmlTheme.appearance }}
      className={cn("h-full w-full border-0 bg-transparent", className)}
    />
  );
}
