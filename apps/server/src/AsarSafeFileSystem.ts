import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- types the unpatched `original-fs` module.
import type * as NodeFS from "node:fs";

const errorTag = (code: unknown): PlatformError.SystemErrorTag => {
  switch (code) {
    case "ENOENT":
      return "NotFound";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EEXIST":
      return "AlreadyExists";
    case "EISDIR":
    case "ENOTDIR":
    case "ELOOP":
      return "BadResource";
    case "EBUSY":
      return "Busy";
    case "ENOTEMPTY":
      return "DirectoryNotEmpty";
    default:
      return "Unknown";
  }
};

// Interrupting a Windows filesystem probe doesn't cancel a driver's pending IRP.
// Keep the permit until the native call returns, even after its caller timed out.
const limitWindowsProbes = Effect.fnUntraced(function* (fs: FileSystem.FileSystem) {
  const scope = yield* Scope.Scope;
  const paths = yield* Path.Path;
  const volumes = new Map<string, Semaphore.Semaphore>();
  const probe = <A>(
    method: string,
    path: string,
    operation: Effect.Effect<A, PlatformError.PlatformError>,
  ) =>
    Effect.suspend(() => {
      const root = paths.parse(paths.resolve(path)).root.toLowerCase();
      let permits = volumes.get(root);
      if (!permits) {
        permits = Semaphore.makeUnsafe(2);
        volumes.set(root, permits);
      }
      const gate = permits;
      return Effect.uninterruptibleMask((restore) =>
        restore(gate.take(1)).pipe(
          Effect.andThen(
            restore(operation).pipe(
              Effect.ensuring(gate.release(1)),
              Effect.forkIn(scope, { startImmediately: true }),
            ),
          ),
          Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method,
                pathOrDescriptor: path,
                cause: new Error("Windows filesystem probe timed out"),
              }),
            ),
        }),
      );
    });
  return FileSystem.make({
    ...fs,
    access: (path, options) => probe("access", path, fs.access(path, options)),
    realPath: (path) => probe("realPath", path, fs.realPath(path)),
    stat: (path) => probe("stat", path, fs.stat(path)),
    readDirectory: (path, options) => probe("readDirectory", path, fs.readDirectory(path, options)),
    readDirectoryEntries: (path) =>
      probe("readDirectoryEntries", path, fs.readDirectoryEntries(path)),
    readFile: (path) => probe("readFile", path, fs.readFile(path)),
  });
});

/**
 * Under Electron, `node:fs` treats `.asar` files as folders and never unlinks them, so a recursive
 * delete of a folder holding one (Electron in a worktree's `node_modules`) fails partway with
 * ENOTEMPTY. Recursive deletes go through `original-fs`, Electron's unpatched fs; plain Node has none.
 */
export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const base = yield* FileSystem.FileSystem;
    const fileSystem = (yield* HostProcess.isWindows) ? yield* limitWindowsProbes(base) : base;
    const originalFs = process.getBuiltinModule("original-fs") as typeof NodeFS | undefined;
    if (originalFs === undefined) return fileSystem;
    return FileSystem.make({
      ...fileSystem,
      remove: (path, options) =>
        options?.recursive
          ? Effect.tryPromise({
              try: () =>
                originalFs.promises.rm(path, { recursive: true, force: options.force ?? false }),
              catch: (cause) =>
                PlatformError.systemError({
                  _tag: errorTag(
                    cause instanceof Error && "code" in cause ? cause.code : undefined,
                  ),
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: path,
                  cause,
                }),
            })
          : fileSystem.remove(path, options),
    });
  }),
);
