import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const requireCursorSdk = NodeModule.createRequire(import.meta.url);

export function resolveCursorRipgrepPath(input: {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly requireResolve?: (specifier: string) => string;
}): string | undefined {
  const binaryName = input.platform === "win32" ? "rg.exe" : "rg";
  const specifier = `@cursor/sdk-${input.platform}-${input.arch}/package.json`;
  try {
    const manifest = (input.requireResolve ?? requireCursorSdk.resolve)(specifier);
    const candidate = NodePath.join(NodePath.dirname(manifest), "bin", binaryName);
    return NodeFS.existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function applyCursorRipgrepEnv(
  env: NodeJS.ProcessEnv,
  input: {
    readonly ripgrepPath: string | undefined;
    readonly pathDelimiter: string;
  },
): void {
  if (input.ripgrepPath === undefined) return;
  env.CURSOR_RIPGREP_PATH = input.ripgrepPath;
  const directory = NodePath.dirname(input.ripgrepPath);
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const current = env[pathKey] ?? "";
  const rest = current
    .split(input.pathDelimiter)
    .filter((entry) => entry.length > 0 && entry !== directory);
  env[pathKey] = [directory, ...rest].join(input.pathDelimiter);
}
