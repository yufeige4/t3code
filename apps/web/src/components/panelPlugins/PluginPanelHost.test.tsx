import {
  EnvironmentId,
  type PanelPluginEnvironmentBoundary,
  type PanelPluginHostInitMessage,
  type PanelPluginSummary,
} from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  PluginPanelHost,
  dispatchPluginToHostMessage,
  establishPluginHostChannel,
  isSafePluginRelativePath,
  resolveAllowedPluginProxyPath,
  resolveAllowedPluginThreadTarget,
} from "./PluginPanelHost";

const LOCAL_ENV_ID = EnvironmentId.make("env-local");
const LINKED_ENV_ID = EnvironmentId.make("env-linked");
const UNKNOWN_ENV_ID = EnvironmentId.make("env-unknown");

function makePlugin(overrides: Partial<PanelPluginSummary> = {}): PanelPluginSummary {
  return {
    id: "sample-panel",
    version: "1.0.0",
    title: "Sample Panel",
    slots: ["sidebar", "right-panel"],
    capabilities: ["theme", "context", "file.reveal", "thread.open", "api.proxy"],
    origin: "workspace",
    entryUrl: "/api/panel-plugins/sample-panel/assets/index.html",
    proxyBaseUrl: "/api/panel-plugins/sample-panel/proxy",
    ...overrides,
  };
}

function makeBoundary(
  overrides: Partial<PanelPluginEnvironmentBoundary> = {},
): PanelPluginEnvironmentBoundary {
  return {
    localEnvironmentId: LOCAL_ENV_ID,
    linkedEnvironmentsEnabled: false,
    links: [
      {
        environmentId: LINKED_ENV_ID,
        label: "Remote Machine",
        status: "reachable",
        access: "full-access",
      },
    ],
    ...overrides,
  };
}

describe("PluginPanelHost", () => {
  it("renders a sandboxed iframe with allow-scripts allow-forms and strictly without allow-same-origin", () => {
    const plugin = makePlugin();
    const html = renderToStaticMarkup(
      <PluginPanelHost
        plugin={plugin}
        environmentBoundary={makeBoundary()}
        slot="right-panel"
        workspaceRoot="/repo/demo"
      />,
    );

    const sandboxMatch = html.match(/sandbox="([^"]*)"/);
    expect(sandboxMatch).not.toBeNull();
    expect(sandboxMatch?.[1]).toBe("allow-scripts allow-forms");
    expect(sandboxMatch?.[1]).not.toContain("allow-same-origin");
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain(`src="${plugin.entryUrl}"`);
    expect(html).toContain(`title="${plugin.title}"`);
  });

  it("sends host.init with theme, proxyBaseUrl, and environmentBoundary over a transferred MessageChannel port", async () => {
    const plugin = makePlugin();
    const boundary = makeBoundary({ linkedEnvironmentsEnabled: true });
    const theme = {
      appearance: "dark" as const,
      cssVariables: {
        "--bg": "#0b0d10",
        "--fg": "#e6edf3",
      },
    };
    const context = {
      slot: "right-panel" as const,
      workspaceRoot: "/repo/demo",
      activeThreadId: "thread-1",
      activeEnvironmentId: LOCAL_ENV_ID,
    };

    const posted: Array<{
      message: unknown;
      targetOrigin: string;
      transfer: Transferable[] | undefined;
    }> = [];
    const onReady = vi.fn();
    const onRevealFile = vi.fn();

    const hostPort = establishPluginHostChannel({
      targetWindow: {
        postMessage(message, targetOrigin, transfer) {
          posted.push({ message, targetOrigin, transfer });
        },
      },
      plugin,
      theme,
      context,
      environmentBoundary: boundary,
      onMessage: (rawData) => {
        dispatchPluginToHostMessage(rawData, {
          capabilities: plugin.capabilities,
          environmentBoundary: boundary,
          onReady,
          onRevealFile,
        });
      },
    });

    try {
      expect(posted).toHaveLength(1);
      const first = posted[0]!;
      expect(first.targetOrigin).toBe("*");
      expect(first.transfer).toHaveLength(1);

      const initMessage = first.message as PanelPluginHostInitMessage;
      expect(initMessage).toEqual({
        type: "host.init",
        pluginId: plugin.id,
        theme,
        context,
        proxyBaseUrl: plugin.proxyBaseUrl,
        environmentBoundary: boundary,
      });

      const pluginPort = first.transfer?.[0] as MessagePort;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
      pluginPort.postMessage({ type: "plugin.ready" });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A MessagePort takes no target origin.
      pluginPort.postMessage({ type: "file.reveal", path: "src/app.ts", line: 42 });

      await vi.waitFor(() => {
        expect(onReady).toHaveBeenCalledTimes(1);
        expect(onRevealFile).toHaveBeenCalledWith("src/app.ts", 42);
      });
      pluginPort.close();
    } finally {
      hostPort.close();
    }
  });

  it("gates file.reveal by capability and rejects traversal or absolute paths", () => {
    const boundary = makeBoundary();
    const onRevealFile = vi.fn();

    expect(
      dispatchPluginToHostMessage(
        { type: "file.reveal", path: "src/index.ts", line: 10 },
        {
          capabilities: ["theme", "context"],
          environmentBoundary: boundary,
          onRevealFile,
        },
      ),
    ).toBe(false);
    expect(onRevealFile).not.toHaveBeenCalled();

    for (const unsafePath of [
      "",
      "   ",
      "../etc/passwd",
      "src/../../etc/passwd",
      "/abs/path",
      "\\windows\\path",
      "src\\nested\\file.ts",
      "C:/Users/secret.txt",
      "~/secret",
    ]) {
      expect(isSafePluginRelativePath(unsafePath)).toBe(false);
      expect(
        dispatchPluginToHostMessage(
          { type: "file.reveal", path: unsafePath },
          {
            capabilities: ["file.reveal"],
            environmentBoundary: boundary,
            onRevealFile,
          },
        ),
      ).toBe(false);
    }
    expect(onRevealFile).not.toHaveBeenCalled();

    expect(
      dispatchPluginToHostMessage(
        { type: "file.reveal", path: "apps/web/src/main.tsx", line: 18 },
        {
          capabilities: ["file.reveal"],
          environmentBoundary: boundary,
          onRevealFile,
        },
      ),
    ).toBe(true);
    expect(onRevealFile).toHaveBeenCalledWith("apps/web/src/main.tsx", 18);
  });

  it("gates thread.open by capability and environmentBoundary linked-environment rules", () => {
    const disabledBoundary = makeBoundary({ linkedEnvironmentsEnabled: false });
    const enabledBoundary = makeBoundary({ linkedEnvironmentsEnabled: true });
    const onOpenThread = vi.fn();

    // Missing capability rejects even local threads.
    expect(
      dispatchPluginToHostMessage(
        { type: "thread.open", threadId: "thread-1", environmentId: LOCAL_ENV_ID },
        {
          capabilities: ["theme"],
          environmentBoundary: enabledBoundary,
          onOpenThread,
        },
      ),
    ).toBe(false);
    expect(onOpenThread).not.toHaveBeenCalled();

    // linkedEnvironmentsEnabled: false blocks remote environmentId.
    expect(
      dispatchPluginToHostMessage(
        { type: "thread.open", threadId: "thread-remote", environmentId: LINKED_ENV_ID },
        {
          capabilities: ["thread.open"],
          environmentBoundary: disabledBoundary,
          onOpenThread,
        },
      ),
    ).toBe(false);
    expect(onOpenThread).not.toHaveBeenCalled();

    // linkedEnvironmentsEnabled: false still allows explicit and implicit local environmentId.
    expect(
      dispatchPluginToHostMessage(
        { type: "thread.open", threadId: "thread-local-1", environmentId: LOCAL_ENV_ID },
        {
          capabilities: ["thread.open"],
          environmentBoundary: disabledBoundary,
          onOpenThread,
        },
      ),
    ).toBe(true);
    expect(
      dispatchPluginToHostMessage(
        { type: "thread.open", threadId: "thread-local-2" },
        {
          capabilities: ["thread.open"],
          environmentBoundary: disabledBoundary,
          onOpenThread,
        },
      ),
    ).toBe(true);
    expect(onOpenThread).toHaveBeenNthCalledWith(1, LOCAL_ENV_ID, "thread-local-1");
    expect(onOpenThread).toHaveBeenNthCalledWith(2, LOCAL_ENV_ID, "thread-local-2");

    // linkedEnvironmentsEnabled: true allows listed peer links and still blocks unlisted ones.
    expect(
      resolveAllowedPluginThreadTarget(
        { threadId: "thread-linked", environmentId: LINKED_ENV_ID },
        enabledBoundary,
      ),
    ).toEqual({ environmentId: LINKED_ENV_ID, threadId: "thread-linked" });
    expect(
      resolveAllowedPluginThreadTarget(
        { threadId: "thread-unknown", environmentId: UNKNOWN_ENV_ID },
        enabledBoundary,
      ),
    ).toBeNull();
    expect(
      resolveAllowedPluginThreadTarget(
        { threadId: "   ", environmentId: LOCAL_ENV_ID },
        enabledBoundary,
      ),
    ).toBeNull();
  });

  it("gates api.request by api.proxy capability and strictly confines paths to plugin proxyBaseUrl", () => {
    const boundary = makeBoundary();
    const proxyBaseUrl = "/api/panel-plugins/sample-panel/proxy";
    const onApiRequest = vi.fn();
    const onApiRequestDenied = vi.fn();

    // Missing capability denies request.
    expect(
      dispatchPluginToHostMessage(
        { type: "api.request", requestId: "req-1", method: "GET", path: "/v1/config/tree" },
        {
          capabilities: ["theme", "context"],
          environmentBoundary: boundary,
          proxyBaseUrl,
          onApiRequest,
          onApiRequestDenied,
        },
      ),
    ).toBe(false);
    expect(onApiRequest).not.toHaveBeenCalled();
    expect(onApiRequestDenied).toHaveBeenCalledWith("req-1");

    // Traversal, external URL, and sibling T3 API routes are blocked.
    for (const unsafePath of [
      "https://evil.example/v1/config/tree",
      "//evil.example/v1/config/tree",
      "/api/panel-plugins/sample-panel/proxy/../../../api/auth/session",
      "/api/panel-plugins/other-plugin/proxy/v1/config/tree",
      "/../../api/auth/session",
      "relative-without-slash",
    ]) {
      expect(resolveAllowedPluginProxyPath(unsafePath, proxyBaseUrl)).toBeNull();
    }

    // Valid relative path and prefixed proxy path both resolve inside proxyBaseUrl.
    expect(resolveAllowedPluginProxyPath("/v1/config/tree?x=1", proxyBaseUrl)).toBe(
      "/api/panel-plugins/sample-panel/proxy/v1/config/tree?x=1",
    );
    expect(
      dispatchPluginToHostMessage(
        {
          type: "api.request",
          requestId: "req-2",
          method: "POST",
          path: `${proxyBaseUrl}/v1/config/validate`,
          body: { path: "config/environments.jsonc", raw: "{}" },
        },
        {
          capabilities: ["api.proxy"],
          environmentBoundary: boundary,
          proxyBaseUrl,
          onApiRequest,
          onApiRequestDenied,
        },
      ),
    ).toBe(true);
    expect(onApiRequest).toHaveBeenCalledWith({
      requestId: "req-2",
      method: "POST",
      resolvedPath: "/api/panel-plugins/sample-panel/proxy/v1/config/validate",
      body: { path: "config/environments.jsonc", raw: "{}" },
    });
  });
});
