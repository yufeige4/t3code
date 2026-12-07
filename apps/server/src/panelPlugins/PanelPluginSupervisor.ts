// @effect-diagnostics nodeBuiltinImport:off -- launch.json is local process config; spawn and TCP probes use Node builtins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import { isLoopbackProxyTarget } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PanelPluginRegistry from "./PanelPluginRegistry.ts";

const LAUNCH_FILENAME = "launch.json";

const PanelPluginLaunchConfig = Schema.Struct({
  autoStart: Schema.optionalKey(Schema.Boolean),
  command: Schema.String.check(Schema.isNonEmpty()),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  cwd: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type PanelPluginLaunchConfig = typeof PanelPluginLaunchConfig.Type;

const decodeLaunchConfig = Schema.decodeUnknownOption(PanelPluginLaunchConfig);

export interface PanelPluginSpawnInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface PanelPluginLaunchHooks {
  readonly readFile?: (path: string) => string | null;
  readonly isFile?: (path: string) => boolean;
  readonly isDirectory?: (path: string) => boolean;
  readonly isListening?: (host: string, port: number) => Promise<boolean>;
  readonly spawn?: (input: PanelPluginSpawnInput) => { readonly pid?: number };
}

export type PanelPluginLaunchResult =
  | { readonly id: string; readonly status: "started"; readonly pid?: number }
  | { readonly id: string; readonly status: "already-running" }
  | { readonly id: string; readonly status: "skipped"; readonly reason: string }
  | { readonly id: string; readonly status: "failed"; readonly reason: string };

export function parseProxyListenTarget(
  target: string,
): { readonly host: string; readonly port: number } | null {
  if (!isLoopbackProxyTarget(target)) {
    return null;
  }
  const url = new URL(target);
  const port = url.port === "" ? 80 : Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    return null;
  }
  return { host: url.hostname, port };
}

export function readLaunchConfigFromText(raw: string): PanelPluginLaunchConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return Option.getOrNull(decodeLaunchConfig(parsed));
}

function defaultReadFile(path: string): string | null {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function defaultIsFile(path: string): boolean {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
}

function defaultIsDirectory(path: string): boolean {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isPortListening(host: string, port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = NodeNet.createConnection({ host, port });
    const finish = (listening: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function spawnDetachedPanelPluginProcess(input: PanelPluginSpawnInput): {
  readonly pid?: number;
} {
  const child = NodeChildProcess.spawn(input.command, [...input.args], {
    cwd: input.cwd,
    env: input.env === undefined ? process.env : { ...process.env, ...input.env },
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    shell: false,
  });
  child.unref();
  return child.pid === undefined ? {} : { pid: child.pid };
}

export async function launchConfiguredPanelPlugins(
  plugins: ReadonlyArray<Pick<PanelPluginRegistry.DiscoveredPanelPlugin, "manifest" | "pluginDir">>,
  hooks: PanelPluginLaunchHooks = {},
): Promise<ReadonlyArray<PanelPluginLaunchResult>> {
  const readFile = hooks.readFile ?? defaultReadFile;
  const isFile = hooks.isFile ?? defaultIsFile;
  const isDirectory = hooks.isDirectory ?? defaultIsDirectory;
  const isListening = hooks.isListening ?? isPortListening;
  const spawn = hooks.spawn ?? spawnDetachedPanelPluginProcess;
  const results: Array<PanelPluginLaunchResult> = [];

  for (const plugin of plugins) {
    const id = plugin.manifest.id;
    if (plugin.manifest.entry.type !== "proxy") {
      results.push({ id, status: "skipped", reason: "static-entry" });
      continue;
    }

    const raw = readFile(NodePath.join(plugin.pluginDir, LAUNCH_FILENAME));
    if (raw === null) {
      results.push({ id, status: "skipped", reason: "no-launch-config" });
      continue;
    }

    const config = readLaunchConfigFromText(raw);
    if (config === null) {
      results.push({ id, status: "failed", reason: "invalid-launch-config" });
      continue;
    }
    if (config.autoStart === false) {
      results.push({ id, status: "skipped", reason: "auto-start-disabled" });
      continue;
    }

    const listen = parseProxyListenTarget(plugin.manifest.entry.target);
    if (listen === null) {
      results.push({ id, status: "failed", reason: "invalid-proxy-target" });
      continue;
    }
    if (await isListening(listen.host, listen.port)) {
      results.push({ id, status: "already-running" });
      continue;
    }

    if (!isFile(config.command)) {
      results.push({ id, status: "failed", reason: "command-not-found" });
      continue;
    }
    if (config.cwd !== undefined && !isDirectory(config.cwd)) {
      results.push({ id, status: "failed", reason: "cwd-not-found" });
      continue;
    }

    try {
      const spawned = spawn({
        command: config.command,
        args: config.args ?? [],
        ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        ...(config.env !== undefined ? { env: config.env } : {}),
      });
      results.push({
        id,
        status: "started",
        ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
      });
    } catch (cause) {
      results.push({
        id,
        status: "failed",
        reason: cause instanceof Error ? cause.message : "spawn-failed",
      });
    }
  }

  return results;
}

export const layer: Layer.Layer<never, never, PanelPluginRegistry.PanelPluginRegistry> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* PanelPluginRegistry.PanelPluginRegistry;
      const plugins = yield* registry.list();
      const results = yield* Effect.promise(() => launchConfiguredPanelPlugins(plugins));
      for (const result of results) {
        if (result.status === "started") {
          yield* Effect.logInfo("Started panel plugin process", result);
        } else if (result.status === "failed") {
          yield* Effect.logWarning("Failed to start panel plugin process", result);
        }
      }
    }),
  );
