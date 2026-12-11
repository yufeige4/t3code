// A loopback address is fixed before any Studio or gateway request can be sent.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

const STUDIO_MANAGED_HEADER = "x-studio-managed-by";
const STUDIO_MANAGED_VALUE = "personal-agent-studio";
const STUDIO_AGENT_HEADER = "x-studio-agent-id";

export interface StudioUpstream {
  readonly origin: string;
  readonly host: string;
  readonly hostname: string;
  readonly port: number;
}

export const configuredStudioUpstream = () =>
  parseStudioUpstream(process.env.T3_STUDIO_UPSTREAM_URL);
export const configuredStudioToken = () => readStudioTokenFile(process.env.T3_STUDIO_TOKEN_FILE);
export const configuredStudioShell = () => studioShellConfig(process.env.T3_FLOWEVERYTHING_URL);

export function parseStudioUpstream(value: string | undefined): StudioUpstream | undefined {
  const input = value ?? "http://127.0.0.1:4000";
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})\/?$/i.exec(input);
  if (!match || match[0] !== input) return undefined;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535) return undefined;
  const ipv6 = match[1] === "[::1]";
  const hostname = ipv6 ? "::1" : "127.0.0.1";
  const host = (ipv6 ? "[::1]" : hostname) + ":" + port;
  return { origin: new URL("http://" + host).origin, host, hostname, port };
}

export async function readStudioTokenFile(path: string | undefined): Promise<string | undefined> {
  if (!path || !NodePath.isAbsolute(path) || /[\u0000\r\n]/u.test(path)) return undefined;
  try {
    const before = await NodeFSP.lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 4_096 || before.nlink !== 1)
      return undefined;
    const file = await NodeFSP.open(
      path,
      NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW || 0),
    );
    try {
      const actual = await file.stat();
      if (
        !actual.isFile() ||
        actual.nlink !== 1 ||
        actual.dev !== before.dev ||
        actual.ino !== before.ino
      )
        return undefined;
      const destination = Buffer.alloc(4_097);
      const { bytesRead } = await file.read(destination, 0, destination.length, 0);
      if (bytesRead > 4_096 || bytesRead !== actual.size) return undefined;
      const raw = destination
        .subarray(0, bytesRead)
        .toString("utf8")
        .replace(/\r?\n$/u, "");
      return raw.length >= 32 && !/[^\x21-\x7e]/u.test(raw) ? raw : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export function studioShellConfig(value: string | undefined) {
  try {
    const url = new URL(value ?? "http://127.0.0.1:5900/ui/");
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) {
      return { valid: true as const, url: url.href };
    }
  } catch {
    // Invalid runtime configuration returns a typed status to the shell.
  }
  return { valid: false as const, code: "FLOWEVERYTHING_URL_INVALID" };
}

export function studioExpiryDelay(expiresAt: number, now: number): number {
  return Math.min(Math.max(0, expiresAt - now), 0x7fffffff);
}

interface ManagedTransport {
  readonly type: string;
  readonly url?: string;
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}
export function isStudioManagedTransport(transport: ManagedTransport): boolean {
  return (
    transport.type === "http" &&
    Boolean(
      transport.headers?.some(
        (header) =>
          header.name.toLowerCase() === STUDIO_MANAGED_HEADER &&
          header.value === STUDIO_MANAGED_VALUE,
      ),
    )
  );
}

export function studioManagedAgent(
  transport: ManagedTransport,
  target: StudioUpstream | undefined,
): string | undefined {
  if (!target || !isStudioManagedTransport(transport)) return undefined;
  try {
    const url = new URL(transport.url ?? "");
    if (
      url.origin !== target.origin ||
      url.pathname !== "/v1/mcp" ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    ) {
      return undefined;
    }
    const agents = transport.headers?.filter(
      (header) => header.name.toLowerCase() === STUDIO_AGENT_HEADER,
    );
    const agent = agents?.[0]?.value;
    return agents?.length === 1 && agent && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(agent)
      ? agent
      : undefined;
  } catch {
    return undefined;
  }
}
