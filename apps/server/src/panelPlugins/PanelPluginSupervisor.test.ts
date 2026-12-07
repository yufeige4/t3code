import { describe, expect, it } from "vite-plus/test";

import {
  launchConfiguredPanelPlugins,
  parseProxyListenTarget,
  readLaunchConfigFromText,
} from "./PanelPluginSupervisor.ts";

describe("PanelPluginSupervisor", () => {
  it("parses loopback proxy listen targets", () => {
    expect(parseProxyListenTarget("http://127.0.0.1:5900")).toEqual({
      host: "127.0.0.1",
      port: 5900,
    });
    expect(parseProxyListenTarget("http://127.0.0.1:4000/?x=1")).toEqual(null);
    expect(parseProxyListenTarget("http://example.com:4000")).toEqual(null);
  });

  it("accepts a minimal launch.json and rejects malformed files", () => {
    expect(
      readLaunchConfigFromText(
        JSON.stringify({ command: "C:/bin/node.exe", args: ["daemon", "start"] }),
      ),
    ).toEqual({
      command: "C:/bin/node.exe",
      args: ["daemon", "start"],
    });
    expect(readLaunchConfigFromText("{")).toEqual(null);
    expect(readLaunchConfigFromText(JSON.stringify({ args: ["start"] }))).toEqual(null);
  });

  it("skips plugins without launch.json or with autoStart disabled", async () => {
    const results = await launchConfiguredPanelPlugins(
      [
        {
          pluginDir: "/plugins/static",
          manifest: {
            id: "static-ui",
            version: "1.0.0",
            title: "Static",
            slots: ["sidebar"],
            entry: { type: "static", path: "index.html" },
            capabilities: [],
          },
        },
        {
          pluginDir: "/plugins/missing",
          manifest: {
            id: "missing-launch",
            version: "1.0.0",
            title: "Missing",
            slots: ["sidebar"],
            entry: { type: "proxy", target: "http://127.0.0.1:4000", mountPath: "/" },
            capabilities: [],
          },
        },
        {
          pluginDir: "/plugins/disabled",
          manifest: {
            id: "disabled",
            version: "1.0.0",
            title: "Disabled",
            slots: ["sidebar"],
            entry: { type: "proxy", target: "http://127.0.0.1:4000", mountPath: "/" },
            capabilities: [],
          },
        },
      ],
      {
        readFile: (path) =>
          path.replaceAll("\\", "/").endsWith("/plugins/disabled/launch.json")
            ? JSON.stringify({ autoStart: false, command: "C:/bin/node.exe" })
            : null,
        spawn: () => {
          throw new Error("should not spawn");
        },
      },
    );

    expect(results).toEqual([
      { id: "static-ui", status: "skipped", reason: "static-entry" },
      { id: "missing-launch", status: "skipped", reason: "no-launch-config" },
      { id: "disabled", status: "skipped", reason: "auto-start-disabled" },
    ]);
  });

  it("does not spawn when the proxy port is already listening", async () => {
    const spawned: Array<unknown> = [];
    const results = await launchConfiguredPanelPlugins(
      [
        {
          pluginDir: "/plugins/studio",
          manifest: {
            id: "personal-agent-studio",
            version: "1.0.0",
            title: "Studio",
            slots: ["sidebar"],
            entry: { type: "proxy", target: "http://127.0.0.1:4000", mountPath: "/studio/" },
            capabilities: ["api.proxy"],
          },
        },
      ],
      {
        readFile: () => JSON.stringify({ command: "C:/bin/node.exe", args: ["studio"] }),
        isFile: () => true,
        isListening: async () => true,
        spawn: (input) => {
          spawned.push(input);
          return { pid: 1 };
        },
      },
    );

    expect(results).toEqual([{ id: "personal-agent-studio", status: "already-running" }]);
    expect(spawned).toEqual([]);
  });

  it("spawns a configured command when the proxy port is down", async () => {
    const spawned: Array<{ command: string; args: ReadonlyArray<string>; cwd?: string }> = [];
    const results = await launchConfiguredPanelPlugins(
      [
        {
          pluginDir: "/plugins/floweverything",
          manifest: {
            id: "floweverything",
            version: "1.0.0",
            title: "FlowEverything",
            slots: ["sidebar"],
            entry: { type: "proxy", target: "http://127.0.0.1:5900", mountPath: "/ui/" },
            capabilities: ["api.proxy"],
          },
        },
      ],
      {
        readFile: () =>
          JSON.stringify({
            command: "C:/bin/node.exe",
            args: ["daemon", "start"],
            cwd: "C:/fe",
          }),
        isFile: (path) => path === "C:/bin/node.exe",
        isDirectory: (path) => path === "C:/fe",
        isListening: async () => false,
        spawn: (input) => {
          spawned.push(input);
          return { pid: 4242 };
        },
      },
    );

    expect(results).toEqual([{ id: "floweverything", status: "started", pid: 4242 }]);
    expect(spawned).toEqual([
      { command: "C:/bin/node.exe", args: ["daemon", "start"], cwd: "C:/fe" },
    ]);
  });

  it("fails closed for invalid launch.json or a missing command", async () => {
    const results = await launchConfiguredPanelPlugins(
      [
        {
          pluginDir: "/plugins/broken",
          manifest: {
            id: "broken",
            version: "1.0.0",
            title: "Broken",
            slots: ["sidebar"],
            entry: { type: "proxy", target: "http://127.0.0.1:4000", mountPath: "/" },
            capabilities: [],
          },
        },
        {
          pluginDir: "/plugins/missing-bin",
          manifest: {
            id: "missing-bin",
            version: "1.0.0",
            title: "Missing Bin",
            slots: ["sidebar"],
            entry: { type: "proxy", target: "http://127.0.0.1:4001", mountPath: "/" },
            capabilities: [],
          },
        },
      ],
      {
        readFile: (path) =>
          path.replaceAll("\\", "/").includes("/broken/")
            ? "{ not json"
            : JSON.stringify({ command: "C:/missing/node.exe" }),
        isFile: () => false,
        isListening: async () => false,
        spawn: () => {
          throw new Error("should not spawn");
        },
      },
    );

    expect(results).toEqual([
      { id: "broken", status: "failed", reason: "invalid-launch-config" },
      { id: "missing-bin", status: "failed", reason: "command-not-found" },
    ]);
  });
});
