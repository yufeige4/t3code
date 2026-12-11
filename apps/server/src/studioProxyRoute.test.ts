// @effect-diagnostics nodeBuiltinImport:off - Exercises the native token-file checks against real files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";
import {
  parseStudioUpstream,
  studioProxyTarget,
  readStudioTokenFile,
  studioShellConfig,
  studioExpiryDelay,
} from "./studioProxyRoute.ts";

describe("Studio proxy target", () => {
  it("WB-11 fixes a numeric loopback socket and rejects unapproved origins before dispatch", () => {
    expect(parseStudioUpstream(undefined)).toMatchObject({ origin: "http://127.0.0.1:4000" });
    expect(parseStudioUpstream("http://localhost:4499")).toMatchObject({
      origin: "http://127.0.0.1:4499",
      host: "127.0.0.1:4499",
    });
    expect(parseStudioUpstream("http://[::1]:80")).toMatchObject({
      origin: "http://[::1]",
      host: "[::1]:80",
    });
    for (const invalid of [
      "http://192.0.2.2:4000",
      "https://127.0.0.1:4000",
      "http://127.0.0.1",
      "http://127.1:4000",
      "http://127.0.0.1:0",
      "http://localhost:65000/mcp",
      "http://user@localhost:4000",
      "http://localhost:4000/?q=x",
      "http://localhost:4000/#x",
    ])
      expect(parseStudioUpstream(invalid)).toBeUndefined();
  });

  it("WB-12 preserves business case and encodings in the final outgoing path", () => {
    expect(studioProxyTarget("/api/studio/v1/agents/FiFi_Agent%231")).toEqual({
      status: 200,
      path: "/v1/agents/FiFi_Agent%231",
    });
    expect(studioProxyTarget("/api/studio/v1/agents/%46i%46i_Agent%3f1?tag=One%23Two")).toEqual({
      status: 200,
      path: "/v1/agents/FiFi_Agent%3F1?tag=One%23Two",
    });
    expect(studioProxyTarget("/api/studio/studio/bots")).toEqual({
      status: 200,
      path: "/studio/bots",
    });
  });

  it("WB-12 rejects malformed path segments before any outgoing request can be made", () => {
    for (const raw of [
      "/./v1",
      "/../v1",
      "/v1/..",
      "/%2e/v1",
      "/v1/%2E%2e",
      "/v1%2fagents",
      "/v1%5cagents",
      "/v1\\agents",
      "/v1/%00",
      "/v1/%7f",
      "/v1/%2",
      "/v1/%zz",
    ])
      expect(studioProxyTarget("/api/studio" + raw)).toEqual({ status: 400 });
    for (const raw of [
      "/v1/auth/local-unlock",
      "//v1/auth/local-unlock/",
      "/V1/Auth/Local-Unlock",
      "/%76%31/auth/local-unlock?key=value",
      "/v1/auth/local-unlock/child",
      "/v1//auth//local-unlock",
    ])
      expect(studioProxyTarget("/api/studio" + raw)).toEqual({ status: 403 });
  });

  it("WB-14 uses bounded platform delays for long session deadlines", () => {
    expect(studioExpiryDelay(7_776_000_000, 0)).toBe(0x7fffffff);
    expect(studioExpiryDelay(7_776_000_000, 7_775_999_900)).toBe(100);
    expect(studioExpiryDelay(7_776_000_000, 7_776_000_001)).toBe(0);
  });

  it("WB-15 accepts the single tail newline written by Studio and never caches a rotated token", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-studio-proxy-"));
    const path = NodePath.join(root, "studio-token.txt");
    try {
      const first = "fixture-token-only.".repeat(2);
      const second = "rotated-fixture-token.".repeat(2);
      expect(await readStudioTokenFile(path)).toBeUndefined();
      await NodeFSP.writeFile(path, first + "\n");
      expect(await readStudioTokenFile(path)).toBe(first);
      await NodeFSP.writeFile(path, second + "\r\n");
      expect(await readStudioTokenFile(path)).toBe(second);
      for (const invalid of ["short\n", first + "\n\n", first + "\r" + second, first + " "]) {
        await NodeFSP.writeFile(path, invalid);
        expect(await readStudioTokenFile(path)).toBeUndefined();
      }
    } finally {
      await NodeFSP.rm(path, { force: true });
      await NodeFSP.rmdir(root);
    }
  });

  it("WB-38 reads FlowEverything settings at request time and rejects non-HTTP URLs", () => {
    expect(studioShellConfig(undefined)).toEqual({ valid: true, url: "http://127.0.0.1:5900/ui/" });
    expect(studioShellConfig("http://127.0.0.1:5901/ui/")).toEqual({
      valid: true,
      url: "http://127.0.0.1:5901/ui/",
    });
    expect(studioShellConfig("file:///local/preview")).toMatchObject({ valid: false });
  });
});
