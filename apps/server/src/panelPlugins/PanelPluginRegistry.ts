// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- fs.watch callbacks run outside the Effect runtime and clear their debounce timer in the Scope finalizer.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  isLoopbackProxyTarget,
  PanelPluginManifest,
  type PanelPluginOrigin,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const MANIFEST_FILENAME = "panel.json";
const DEFAULT_WATCH_DEBOUNCE_MS = 100;

const ORIGIN_PRECEDENCE: Readonly<Record<PanelPluginOrigin, number>> = {
  "legacy-user": 1,
  user: 2,
  workspace: 3,
};

export interface PanelPluginScanRoot {
  readonly origin: PanelPluginOrigin;
  readonly dir: string;
}

export interface DiscoveredPanelPlugin {
  readonly manifest: PanelPluginManifest;
  readonly origin: PanelPluginOrigin;
  readonly rootDir: string;
  readonly pluginDir: string;
  readonly staticEntryPath: string | null;
}

export interface PanelPluginRegistryOptions {
  readonly roots?: ReadonlyArray<PanelPluginScanRoot> | undefined;
  readonly workspaceRoots?: ReadonlyArray<string> | undefined;
  readonly watch?: boolean | undefined;
  readonly watchDebounceMs?: number | undefined;
  readonly onReload?: (() => void) | undefined;
}

export type StaticFileResolution =
  | { readonly _tag: "ok"; readonly realPath: string }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "forbidden"; readonly reason: string };

const decodePanelPluginManifest = Schema.decodeUnknownSync(PanelPluginManifest);

function isPathStrictlyInsideDir(parentRealDir: string, candidateRealPath: string): boolean {
  const rel = NodePath.relative(parentRealDir, candidateRealPath);
  if (rel === "" || rel === ".." || NodePath.isAbsolute(rel)) {
    return false;
  }
  return !rel.split(/[\\/]/).includes("..");
}

export function resolveContainedStaticFile(
  pluginRealDir: string,
  relativePath: string,
): StaticFileResolution {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    NodePath.isAbsolute(relativePath) ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\")
  ) {
    return { _tag: "forbidden", reason: "Static path must be relative to the plugin directory" };
  }
  const normalizedSegments = relativePath.split(/[\\/]/);
  if (normalizedSegments.includes("..")) {
    return { _tag: "forbidden", reason: "Static path traversal is not allowed" };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = NodeFS.realpathSync(pluginRealDir);
  } catch {
    return { _tag: "not_found" };
  }

  const candidatePath = NodePath.resolve(canonicalRoot, relativePath);
  if (!isPathStrictlyInsideDir(canonicalRoot, candidatePath)) {
    return { _tag: "forbidden", reason: "Static path escapes the plugin directory" };
  }

  let lstat: NodeFS.Stats;
  try {
    lstat = NodeFS.lstatSync(candidatePath);
  } catch {
    return { _tag: "not_found" };
  }

  let realTarget: string;
  try {
    realTarget = NodeFS.realpathSync(candidatePath);
  } catch {
    return lstat.isSymbolicLink()
      ? { _tag: "forbidden", reason: "Broken symlink cannot be served" }
      : { _tag: "not_found" };
  }

  if (!isPathStrictlyInsideDir(canonicalRoot, realTarget)) {
    return { _tag: "forbidden", reason: "Resolved static file escapes the plugin directory" };
  }

  try {
    if (!NodeFS.statSync(realTarget).isFile()) {
      return { _tag: "not_found" };
    }
  } catch {
    return { _tag: "not_found" };
  }

  return { _tag: "ok", realPath: realTarget };
}

interface ScanWarning {
  readonly path: string;
  readonly reason: string;
}

interface ScanResult {
  readonly pluginsById: ReadonlyMap<string, DiscoveredPanelPlugin>;
  readonly orderedPlugins: ReadonlyArray<DiscoveredPanelPlugin>;
  readonly warnings: ReadonlyArray<ScanWarning>;
}

function scanPanelPluginRoots(roots: ReadonlyArray<PanelPluginScanRoot>): ScanResult {
  const pluginsById = new Map<string, DiscoveredPanelPlugin>();
  const warnings: Array<ScanWarning> = [];

  for (const root of roots) {
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const sortedEntries = [...entries].toSorted((a, b) => a.name.localeCompare(b.name));
    for (const entry of sortedEntries) {
      const candidateDir = NodePath.join(root.dir, entry.name);
      let isDirectory = false;
      try {
        isDirectory = NodeFS.statSync(candidateDir).isDirectory();
      } catch {
        continue;
      }
      if (!isDirectory) {
        continue;
      }

      let pluginRealDir: string;
      try {
        pluginRealDir = NodeFS.realpathSync(candidateDir);
      } catch {
        continue;
      }

      const manifestPath = NodePath.join(pluginRealDir, MANIFEST_FILENAME);
      if (!NodeFS.existsSync(manifestPath)) {
        continue;
      }

      const manifestResolution = resolveContainedStaticFile(pluginRealDir, MANIFEST_FILENAME);
      if (manifestResolution._tag !== "ok") {
        warnings.push({
          path: manifestPath,
          reason:
            manifestResolution._tag === "forbidden"
              ? manifestResolution.reason
              : "Manifest file could not be read",
        });
        continue;
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(NodeFS.readFileSync(manifestResolution.realPath, "utf8"));
      } catch (error) {
        warnings.push({
          path: manifestPath,
          reason: `Malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      let manifest: PanelPluginManifest;
      try {
        manifest = decodePanelPluginManifest(rawJson);
      } catch (error) {
        warnings.push({
          path: manifestPath,
          reason: `Invalid panel manifest: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      let staticEntryPath: string | null = null;
      if (manifest.entry.type === "proxy") {
        if (!isLoopbackProxyTarget(manifest.entry.target)) {
          warnings.push({
            path: manifestPath,
            reason: "Proxy entry target must be a loopback http:// URL without credentials",
          });
          continue;
        }
      } else {
        const resolvedStatic = resolveContainedStaticFile(pluginRealDir, manifest.entry.path);
        if (resolvedStatic._tag !== "ok") {
          warnings.push({
            path: manifestPath,
            reason:
              resolvedStatic._tag === "forbidden"
                ? resolvedStatic.reason
                : `Static entry file not found: ${manifest.entry.path}`,
          });
          continue;
        }
        staticEntryPath = resolvedStatic.realPath;
      }

      const discovered: DiscoveredPanelPlugin = {
        manifest,
        origin: root.origin,
        rootDir: root.dir,
        pluginDir: pluginRealDir,
        staticEntryPath,
      };

      const existing = pluginsById.get(manifest.id);
      if (
        existing === undefined ||
        ORIGIN_PRECEDENCE[discovered.origin] > ORIGIN_PRECEDENCE[existing.origin]
      ) {
        pluginsById.set(manifest.id, discovered);
      }
    }
  }

  const orderedPlugins = [...pluginsById.values()].toSorted((a, b) =>
    a.manifest.id.localeCompare(b.manifest.id),
  );
  return { pluginsById, orderedPlugins, warnings };
}

function defaultScanRoots(
  baseDir: string,
  workspaceRoots?: ReadonlyArray<string>,
): ReadonlyArray<PanelPluginScanRoot> {
  const roots: Array<PanelPluginScanRoot> = [
    { origin: "legacy-user", dir: NodePath.join(NodeOS.homedir(), ".t3code", "panels") },
    { origin: "user", dir: NodePath.join(baseDir, "panels") },
  ];
  if (workspaceRoots !== undefined) {
    for (const workspaceRoot of workspaceRoots) {
      roots.push({
        origin: "workspace",
        dir: NodePath.join(workspaceRoot, ".t3", "panels"),
      });
    }
  }
  return roots;
}

function attachRootWatcher(dir: string, onChange: () => void): ReadonlyArray<NodeFS.FSWatcher> {
  if (!NodeFS.existsSync(dir)) {
    return [];
  }
  try {
    const watcher = NodeFS.watch(dir, { recursive: true }, () => {
      onChange();
    });
    watcher.on("error", () => undefined);
    return [watcher];
  } catch {
    // Platforms without recursive fs.watch support fall back to watching the root and immediate subdirectories.
  }

  const watchers: Array<NodeFS.FSWatcher> = [];
  try {
    const rootWatcher = NodeFS.watch(dir, () => {
      onChange();
    });
    rootWatcher.on("error", () => undefined);
    watchers.push(rootWatcher);
  } catch {
    return watchers;
  }

  try {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const subDir = NodePath.join(dir, entry.name);
      try {
        if (!NodeFS.statSync(subDir).isDirectory()) continue;
        const subWatcher = NodeFS.watch(subDir, () => {
          onChange();
        });
        subWatcher.on("error", () => undefined);
        watchers.push(subWatcher);
      } catch {
        continue;
      }
    }
  } catch {
    // Ignore transient directory listing failures.
  }

  return watchers;
}

export class PanelPluginRegistry extends Context.Service<
  PanelPluginRegistry,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<DiscoveredPanelPlugin>>;
    readonly get: (id: string) => Effect.Effect<Option.Option<DiscoveredPanelPlugin>>;
    readonly reload: () => Effect.Effect<void>;
  }
>()("t3/panelPlugins/PanelPluginRegistry") {}

export const make = Effect.fn("PanelPluginRegistry.make")(function* (
  options: PanelPluginRegistryOptions = {},
) {
  const maybeConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const roots: ReadonlyArray<PanelPluginScanRoot> =
    options.roots !== undefined
      ? options.roots
      : Option.isSome(maybeConfig)
        ? defaultScanRoots(maybeConfig.value.baseDir, options.workspaceRoots)
        : [];

  let snapshot: ScanResult = {
    pluginsById: new Map(),
    orderedPlugins: [],
    warnings: [],
  };
  let closed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  const watchers: Array<NodeFS.FSWatcher> = [];

  const applyScan = (): ScanResult => {
    const next = scanPanelPluginRoots(roots);
    snapshot = next;
    return next;
  };

  const reload = Effect.fn("PanelPluginRegistry.reload")(function* () {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    const next = applyScan();
    for (const warning of next.warnings) {
      yield* Effect.logWarning("Skipped invalid panel plugin manifest", {
        manifestPath: warning.path,
        reason: warning.reason,
      });
    }
  });

  yield* reload();

  if (options.watch !== false) {
    const debounceMs = options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
    const scheduleReload = () => {
      if (closed) return;
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        if (!closed) {
          applyScan();
          options.onReload?.();
        }
      }, debounceMs);
    };

    for (const root of roots) {
      watchers.push(...attachRootWatcher(root.dir, scheduleReload));
    }
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // Ignore watcher close errors during shutdown.
        }
      }
      watchers.length = 0;
    }),
  );

  const list = () => Effect.sync(() => snapshot.orderedPlugins);

  const get = (id: string) => Effect.sync(() => Option.fromNullishOr(snapshot.pluginsById.get(id)));

  return {
    list,
    get,
    reload,
  } satisfies PanelPluginRegistry["Service"];
});

export const layer: Layer.Layer<PanelPluginRegistry, never, ServerConfig.ServerConfig> =
  Layer.effect(
    PanelPluginRegistry,
    Effect.gen(function* () {
      yield* ServerConfig.ServerConfig;
      return yield* make();
    }),
  );
