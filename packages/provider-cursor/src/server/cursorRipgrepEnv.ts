import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const resolveCursorRipgrepPath = Effect.fn("CursorRipgrep.resolve")(
  function* (input: {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
    readonly resolvePackage?: (specifier: string) => string;
  }) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const binaryName = input.platform === "win32" ? "rg.exe" : "rg";
    const specifier = `@cursor/sdk-${input.platform}-${input.arch}/package.json`;
    const packageUrl = yield* Effect.try({
      try: () => new URL((input.resolvePackage ?? import.meta.resolve)(specifier)),
      catch: () => "cursor_package_unavailable" as const,
    });
    const manifest = yield* path.fromFileUrl(packageUrl);
    const candidate = path.join(path.dirname(manifest), "bin", binaryName);
    return (yield* fs.exists(candidate)) ? candidate : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

export function applyCursorRipgrepEnv(
  env: NodeJS.ProcessEnv,
  input: {
    readonly ripgrepPath: string | undefined;
    readonly pathDelimiter: string;
    readonly dirname: (path: string) => string;
  },
): void {
  if (input.ripgrepPath === undefined) return;
  env.CURSOR_RIPGREP_PATH = input.ripgrepPath;
  const directory = input.dirname(input.ripgrepPath);
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const current = env[pathKey] ?? "";
  const rest = current
    .split(input.pathDelimiter)
    .filter((entry) => entry.length > 0 && entry !== directory);
  env[pathKey] = [directory, ...rest].join(input.pathDelimiter);
}
