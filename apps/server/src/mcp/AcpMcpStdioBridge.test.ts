// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { mcpToolSession, runAcpMcpCliFastPath, runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";

function makeHarness(
  responder: (request: Request) => Promise<Response> | Response,
  input = new NodeStream.PassThrough(),
) {
  const written: Array<string> = [];
  const requests: Array<{ readonly headers: Headers; readonly body: string }> = [];
  const bridge = runAcpMcpStdioBridge({
    endpoint: "http://127.0.0.1:1/mcp",
    authorization: "Bearer bridge-test",
    input,
    output: {
      write: (chunk: string) => {
        written.push(chunk);
      },
    },
    fetchImplementation: async (_url, init) => {
      const request = new Request("http://127.0.0.1:1/mcp", init);
      requests.push({ headers: request.headers, body: String(init?.body ?? "") });
      return responder(request);
    },
  });
  return { input, written, requests, bridge };
}

function pendingFetch(started: Deferred.Deferred<AbortSignal | undefined>) {
  return (_url: string, init?: RequestInit): Promise<Response> => {
    Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
    return new Promise(() => {});
  };
}

describe("AcpMcpStdioBridge", () => {
  it("prints structured results once in the terminal while retaining other content and errors", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const structuredContent = { taskId: "task-1", status: "failed" };
    const explanation = { type: "text", text: "The command failed." };
    const image = { type: "image", data: "image-data", mimeType: "image/png" };
    const result = {
      structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }, explanation, image],
      isError: true,
    };
    using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as { id?: string; method: string };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: message.method === "initialize" ? { protocolVersion: "2025-06-18" } : result,
        },
        { headers: { "mcp-session-id": "session-42" } },
      );
    });
    using output = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await runAcpMcpCliFastPath("acp-mcp-call", ["task_status", '{"taskId":"task-1"}']);

    expect(output).toHaveBeenCalledExactlyOnceWith(
      `${JSON.stringify({ ...result, content: [explanation, image] })}\n`,
    );
    expect(fetch).toHaveBeenLastCalledWith(
      "http://127.0.0.1:1/mcp",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("reads the arguments from stdin when given -", async () => {
    const originalEnvironment = process.env;
    using _environment = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer bridge-test",
    };
    const calls: Array<unknown> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const message = JSON.parse(String(init?.body)) as {
        id?: string;
        method: string;
        params?: unknown;
      };
      if (message.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (message.method === "tools/call") calls.push(message.params);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result:
          message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { content: [] },
      });
    });
    using _output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from(['{"task":"say \\"hi\\"",', '"mode":"async"}\r\n']) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-call", ["delegate_task", "-"]);

    expect(calls).toEqual([
      { name: "delegate_task", arguments: { task: 'say "hi"', mode: "async" } },
    ]);
  });

  it.effect("forwards requests and replays the session id and protocol version", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness((request) => {
        const body = JSON.parse(String(requests.at(-1)?.body ?? "{}")) as { id?: number };
        void request;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            result: body.id === 1 ? { protocolVersion: "2025-06-18" } : { ok: true },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "session-42" },
          },
        );
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(2);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 1 });
      expect(JSON.parse(written[1]!)).toMatchObject({ id: 2, result: { ok: true } });
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer bridge-test");
      expect(requests[1]?.headers.get("mcp-session-id")).toBe("session-42");
      expect(requests[1]?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
    }),
  );

  it.effect("acknowledges notifications silently and synthesizes errors for failed requests", () =>
    Effect.gen(function* () {
      let call = 0;
      const { input, written, bridge } = makeHarness(() => {
        call += 1;
        return call === 1
          ? new Response(null, { status: 202 })
          : new Response("upstream broke", { status: 500 });
      });
      const fiber = yield* Effect.forkChild(bridge);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)).toMatchObject({
        id: 3,
        error: { code: -32603 },
      });
    }),
  );

  it.effect("emits parse errors for malformed JSON-RPC input", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => new Response(null, { status: 202 }),
      );
      const fiber = yield* Effect.forkChild(bridge);

      input.end("{not-json}\n");
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(0);
      expect(JSON.parse(written[0]!)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }),
  );

  it.effect("keeps U+2028 and U+2029 inside a message instead of splitting it", () =>
    Effect.gen(function* () {
      const { input, written, requests, bridge } = makeHarness(
        () => Response.json({ jsonrpc: "2.0", id: 4, result: { ok: true } }),
        // Object mode keeps the two writes as separate chunks instead of one buffered read.
        new NodeStream.PassThrough({ objectMode: true }),
      );
      const fiber = yield* Effect.forkChild(bridge);
      // JSON.stringify leaves both separators unescaped, as MCP stdio clients send them.
      const message = JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "echo", arguments: { text: "a\u2028b\u2029c\u{1f30d}" } },
      });

      // Split inside the emoji's UTF-8 bytes and leave the last line unterminated, as stdin may.
      const bytes = Buffer.from(message);
      const split = bytes.indexOf(Buffer.from("\u{1f30d}")) + 2;
      input.write(bytes.subarray(0, split));
      input.end(bytes.subarray(split));
      yield* Fiber.join(fiber);

      expect(requests.map((request) => request.body)).toEqual([message]);
      expect(written.map((chunk) => JSON.parse(chunk))).toEqual([
        { jsonrpc: "2.0", id: 4, result: { ok: true } },
      ]);
    }),
  );

  it.effect("forwards SSE messages before the HTTP response closes", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      let firstWrite: (() => void) | undefined;
      const firstWritten = new Promise<void>((resolve) => {
        firstWrite = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              firstWrite?.();
            },
          },
          fetchImplementation: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start: (controller) => {
                  resolveResponseController(controller);
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      const responseController = yield* Effect.promise(() => responseControllerReady);
      responseController.enqueue(
        new TextEncoder().encode(
          'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
        ),
      );
      yield* Effect.promise(() => firstWritten);
      expect(JSON.parse(written[0]!)).toMatchObject({ method: "notifications/progress" });

      responseController.enqueue(
        new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
      );
      responseController.close();
      input.end();
      yield* Fiber.join(fiber);
      expect(written).toHaveLength(2);
    }),
  );

  it.effect("forwards client responses while an SSE request is still open", () =>
    Effect.gen(function* () {
      let responseController: ReadableStreamDefaultController<Uint8Array> | undefined;
      let serverRequestWritten: (() => void) | undefined;
      const serverRequestReachedClient = new Promise<void>((resolve) => {
        serverRequestWritten = resolve;
      });
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: {
            write: (chunk) => {
              written.push(chunk);
              if (JSON.parse(chunk).id === "server-request-1") serverRequestWritten?.();
            },
          },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly id?: unknown;
              readonly method?: unknown;
              readonly result?: unknown;
            };
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    responseController = controller;
                    controller.enqueue(
                      new TextEncoder().encode(
                        'data: {"jsonrpc":"2.0","id":"server-request-1","method":"elicitation/create","params":{}}\n\n',
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            expect(body).toMatchObject({ id: "server-request-1", result: { action: "accept" } });
            responseController?.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            responseController?.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => serverRequestReachedClient);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: { action: "accept" } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(written.map((line) => JSON.parse(line).id)).toEqual(["server-request-1", 7]);
    }),
  );

  it.effect("forwards cancellation while a tool SSE response is still open", () =>
    Effect.gen(function* () {
      let resolveResponseController!: (
        controller: ReadableStreamDefaultController<Uint8Array>,
      ) => void;
      const responseControllerReady = new Promise<ReadableStreamDefaultController<Uint8Array>>(
        (resolve) => {
          resolveResponseController = resolve;
        },
      );
      const methods: Array<string> = [];
      const input = new NodeStream.PassThrough();
      const written: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer bridge-test",
          input,
          output: { write: (chunk) => written.push(chunk) },
          fetchImplementation: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly method?: string;
            };
            methods.push(body.method ?? "");
            if (body.method === "tools/call") {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: resolveResponseController,
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            const controller = await responseControllerReady;
            controller.enqueue(
              new TextEncoder().encode('data: {"jsonrpc":"2.0","id":7,"result":{}}\n\n'),
            );
            controller.close();
            return new Response(null, { status: 202 });
          },
        }),
      );

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" })}\n`);
      yield* Effect.promise(() => responseControllerReady);
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
      );
      input.end();
      yield* Fiber.join(fiber);

      expect(methods).toEqual(["tools/call", "notifications/cancelled"]);
      expect(JSON.parse(written[0]!)).toMatchObject({ id: 7, result: {} });
    }),
  );

  it.effect("aborts the pending fetch when a tool call is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const fiber = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-code-acp-cli",
        fetchImplementation: pendingFetch(started),
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
        Effect.forkChild,
      );

      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("answers a server ping that arrives before the tool result on its SSE stream", () =>
    Effect.gen(function* () {
      const sent: Array<{ id?: unknown; method?: string; result?: unknown }> = [];
      const result = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-code-acp-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as (typeof sent)[number];
          sent.push(message);
          if (message.method === "initialize") {
            return Response.json(
              { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } },
              { headers: { "mcp-session-id": "session-42" } },
            );
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          const ping = { jsonrpc: "2.0", id: "server-ping", method: "ping" };
          const reply = { jsonrpc: "2.0", id: message.id, result: { content: [] } };
          return new Response(
            `data: ${JSON.stringify(ping)}\n\ndata: ${JSON.stringify(reply)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      }).pipe(
        Effect.flatMap((session) => session.call("orchestrator_capabilities", {})),
        Effect.scoped,
      );

      expect(result).toEqual({ content: [] });
      expect(sent).toContainEqual({ jsonrpc: "2.0", id: "server-ping", result: {} });
    }),
  );

  it.effect("keeps the server's JSON-RPC error on a failed tool call", () =>
    Effect.gen(function* () {
      const rpcError = { code: -32602, message: "Tool 't3_feedback' not found" };
      const error = yield* mcpToolSession({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        clientName: "t3-thread-cli",
        fetchImplementation: async (_url, init) => {
          if (init?.method === "DELETE") return new Response(null, { status: 204 });
          const message = JSON.parse(String(init?.body)) as { id?: unknown; method?: string };
          if (message.method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id: message.id, result: {} });
          }
          if (message.method !== "tools/call") return new Response(null, { status: 202 });
          return Response.json({ jsonrpc: "2.0", id: message.id, error: rpcError });
        },
      }).pipe(
        Effect.flatMap((session) => session.call("t3_feedback", {})),
        Effect.scoped,
        Effect.asVoid,
        Effect.flip,
      );

      expect(error.rpcError).toEqual(rpcError);
    }),
  );

  it.effect("aborts the pending fetch when the stdio bridge is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        input,
        output: { write: () => undefined },
        fetchImplementation: pendingFetch(started),
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      const signal = yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(signal?.aborted).toBe(true);
    }),
  );

  it.effect("forwards extraHeaders and deduplicates case-insensitive authorization headers", () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly headers: Headers }> = [];
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer primary-auth",
        extraHeaders: {
          authorization: "Bearer stale-lower",
          "X-Studio-Trace": "trace-123",
        },
        input,
        output: { write: () => undefined },
        fetchImplementation: async (_url, init) => {
          const req = new Request("http://127.0.0.1:1/mcp", init);
          requests.push({ headers: req.headers });
          const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
          return Response.json({ jsonrpc: "2.0", id: body.id ?? null, result: {} });
        },
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);

      expect(requests).toHaveLength(1);
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer primary-auth");
      expect(requests[0]?.headers.get("x-studio-trace")).toBe("trace-123");
    }),
  );

  it("supports acp-mcp-bridge with T3_ACP_MCP_HEADERS and optional T3_ACP_MCP_AUTHORIZATION", async () => {
    const originalEnvironment = process.env;
    const originalExitCode = process.exitCode;
    using _restore = {
      [Symbol.dispose]: () => {
        process.env = originalEnvironment;
        process.exitCode = originalExitCode;
      },
    };
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/mcp",
      T3_ACP_MCP_HEADERS: JSON.stringify({ "X-Custom-Header": "custom-secret" }),
    };
    delete process.env.T3_ACP_MCP_AUTHORIZATION;

    const seenHeaders: Array<Headers> = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const req = new Request("http://127.0.0.1:9/mcp", init);
      seenHeaders.push(req.headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
      return Response.json({ jsonrpc: "2.0", id: body.id ?? null, result: {} });
    });
    using _stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    using _stdin = vi
      .spyOn(process, "stdin", "get")
      .mockReturnValue(
        NodeStream.Readable.from([
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
        ]) as never,
      );

    await runAcpMcpCliFastPath("acp-mcp-bridge", []);
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]?.get("x-custom-header")).toBe("custom-secret");
    expect(seenHeaders[0]?.get("authorization")).toBeNull();

    // Malformed T3_ACP_MCP_HEADERS fails cleanly without printing raw header values.
    const stderrChunks: Array<string> = [];
    using _stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    process.env = {
      ...originalEnvironment,
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/mcp",
      T3_ACP_MCP_HEADERS:
        '{"X-Secret":"top-secret-leaked"}'[0] === "{" ? "{bad-top-secret-leaked" : "",
    };
    await runAcpMcpCliFastPath("acp-mcp-bridge", []);
    expect(process.exitCode).toBe(2);
    expect(stderrChunks.join("")).not.toContain("top-secret-leaked");
  });

  it.effect("disables HTTP redirects on bridge fetch requests", () =>
    Effect.gen(function* () {
      const seenRedirects: Array<RequestInit["redirect"]> = [];
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer redirect-check",
        input,
        output: { write: () => undefined },
        fetchImplementation: async (_url, init) => {
          seenRedirects.push(init?.redirect);
          return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
        },
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      input.end();
      yield* Fiber.join(fiber);
      expect(seenRedirects).toEqual(["error"]);
    }),
  );

  it.effect("aborts a hung SSE stream within shutdownTimeoutMs after stdin closes", () =>
    Effect.gen(function* () {
      let resolveAborted!: () => void;
      const aborted = new Promise<void>((resolve) => {
        resolveAborted = resolve;
      });
      let resolveSseStarted!: () => void;
      const sseStarted = new Promise<void>((resolve) => {
        resolveSseStarted = resolve;
      });
      const input = new NodeStream.PassThrough();
      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer sse-timeout",
        shutdownTimeoutMs: 40,
        input,
        output: { write: () => undefined },
        fetchImplementation: async (_url, init) => {
          init?.signal?.addEventListener("abort", () => {
            resolveAborted();
          });
          const body = new ReadableStream<Uint8Array>({
            start() {
              resolveSseStarted();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        },
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      yield* Effect.promise(() => sseStarted);
      const ended = Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            if (input.readableEnded) {
              resolve();
            } else {
              input.once("end", () => resolve());
            }
          }),
      );
      input.end();
      yield* ended;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("50 millis");
      yield* Fiber.join(fiber);
      yield* Effect.promise(() => aborted);
    }),
  );

  it.effect("bounds concurrent forwarded bridge requests with maxConcurrentForwards", () =>
    Effect.gen(function* () {
      let inFlight = 0;
      let maxInFlight = 0;
      let resolveTwoInFlight!: () => void;
      const twoInFlight = new Promise<void>((resolve) => {
        resolveTwoInFlight = resolve;
      });
      let resolveRelease!: () => void;
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      const input = new NodeStream.PassThrough();

      const fiber = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer concurrency-cap",
        maxConcurrentForwards: 2,
        shutdownTimeoutMs: 1_000,
        input,
        output: { write: () => undefined },
        fetchImplementation: async (_url, init) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (inFlight === 2) {
            resolveTwoInFlight();
          }
          await release;
          inFlight -= 1;
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
          return Response.json({ jsonrpc: "2.0", id: parsed.id ?? null, result: {} });
        },
      }).pipe(Effect.forkChild);

      for (const id of [1, 2, 3, 4]) {
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" })}\n`);
      }
      yield* Effect.promise(() => twoInFlight);
      // Give the bridge event loop a chance to dispatch #3/#4 if it were unbounded.
      yield* Effect.yieldNow;
      expect(maxInFlight).toBe(2);

      resolveRelease();
      input.end();
      yield* Fiber.join(fiber);
      expect(maxInFlight).toBe(2);
    }),
  );

  it.effect(
    "delivers client JSON-RPC responses on a dedicated lane when outbound request permits are full",
    () =>
      Effect.gen(function* () {
        let resolveSseOpened!: () => void;
        const sseOpened = new Promise<void>((resolve) => {
          resolveSseOpened = resolve;
        });
        let resolveClientReplyReceived!: () => void;
        const clientReplyReceived = new Promise<void>((resolve) => {
          resolveClientReplyReceived = resolve;
        });
        let streamController!: ReadableStreamDefaultController<Uint8Array>;
        const encoder = new TextEncoder();
        const outputs: Array<unknown> = [];
        const input = new NodeStream.PassThrough();

        const fiber = yield* runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer response-lane",
          maxConcurrentForwards: 1,
          shutdownTimeoutMs: 1_000,
          input,
          output: {
            write: (chunk) => {
              for (const line of chunk.split("\n")) {
                if (line.trim()) outputs.push(JSON.parse(line));
              }
            },
          },
          fetchImplementation: async (_url, init) => {
            const payload = JSON.parse(String(init?.body ?? "{}")) as {
              id?: unknown;
              method?: string;
              result?: unknown;
            };
            if (payload.method === "tools/call") {
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  streamController = controller;
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({ jsonrpc: "2.0", id: "srv-req-1", method: "elicitation/create", params: {} })}\n\n`,
                    ),
                  );
                  resolveSseOpened();
                },
              });
              return new Response(body, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            }
            if (payload.id === "srv-req-1" && "result" in payload) {
              streamController.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ jsonrpc: "2.0", id: 10, result: { content: [{ type: "text", text: "ok" }] } })}\n\n`,
                ),
              );
              streamController.close();
              resolveClientReplyReceived();
              return new Response(null, { status: 202 });
            }
            return Response.json({ jsonrpc: "2.0", id: payload.id ?? null, result: {} });
          },
        }).pipe(Effect.forkChild);

        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "x" } })}\n`,
        );
        yield* Effect.promise(() => sseOpened);
        // Outbound request semaphore (1/1) is now saturated by SSE; response must bypass it while stdin remains open.
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: "srv-req-1", result: { action: "accept" } })}\n`,
        );
        yield* Effect.promise(() => clientReplyReceived);
        input.end();
        yield* Fiber.join(fiber);

        expect(outputs).toEqual([
          { jsonrpc: "2.0", id: "srv-req-1", method: "elicitation/create", params: {} },
          { jsonrpc: "2.0", id: 10, result: { content: [{ type: "text", text: "ok" }] } },
        ]);
      }),
  );

  it.effect(
    "rejects excess queued requests cleanly before forking unbounded fibers when queue is saturated",
    () =>
      Effect.gen(function* () {
        let resolveFirstStarted!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
          resolveFirstStarted = resolve;
        });
        let resolveRelease!: () => void;
        const release = new Promise<void>((resolve) => {
          resolveRelease = resolve;
        });
        const outputs: Array<{ id?: unknown; error?: { code?: number }; result?: unknown }> = [];
        const input = new NodeStream.PassThrough();

        const fiber = yield* runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer queue-cap",
          maxConcurrentForwards: 1,
          maxPendingForwards: 1,
          shutdownTimeoutMs: 1_000,
          input,
          output: {
            write: (chunk) => {
              for (const line of chunk.split("\n")) {
                if (line.trim()) outputs.push(JSON.parse(line));
              }
            },
          },
          fetchImplementation: async (_url, init) => {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
            if (parsed.id === 1) resolveFirstStarted();
            await release;
            return Response.json({ jsonrpc: "2.0", id: parsed.id ?? null, result: { ok: true } });
          },
        }).pipe(Effect.forkChild);

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
        yield* Effect.promise(() => firstStarted);
        // With maxConcurrentForwards=1 and maxPendingForwards=1 (cap=2), #2 queues and #3/#4 immediately saturate.
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })}\n`);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        expect(outputs.filter((msg) => msg.error?.code === -32000).map((msg) => msg.id)).toEqual([
          3, 4,
        ]);

        resolveRelease();
        input.end();
        yield* Fiber.join(fiber);
        expect(outputs.filter((msg) => msg.result !== undefined).map((msg) => msg.id)).toEqual([
          1, 2,
        ]);
      }),
  );

  it.effect(
    "enforces maxQueuedRequests on initialize handshake requests so excess handshakes return -32000",
    () =>
      Effect.gen(function* () {
        let resolveFirstStarted!: () => void;
        const firstStarted = new Promise<void>((resolve) => {
          resolveFirstStarted = resolve;
        });
        let resolveRelease!: () => void;
        const release = new Promise<void>((resolve) => {
          resolveRelease = resolve;
        });
        const forwardedIds: Array<unknown> = [];
        const outputs: Array<{ id?: unknown; error?: { code?: number }; result?: unknown }> = [];
        const input = new NodeStream.PassThrough();

        const fiber = yield* runAcpMcpStdioBridge({
          endpoint: "http://127.0.0.1:1/mcp",
          authorization: "Bearer handshake-queue-cap",
          maxConcurrentForwards: 1,
          maxPendingForwards: 1,
          shutdownTimeoutMs: 1_000,
          input,
          output: {
            write: (chunk) => {
              for (const line of chunk.split("\n")) {
                if (line.trim()) outputs.push(JSON.parse(line));
              }
            },
          },
          fetchImplementation: async (_url, init) => {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
            forwardedIds.push(parsed.id);
            if (parsed.id === 1) resolveFirstStarted();
            await release;
            return Response.json({
              jsonrpc: "2.0",
              id: parsed.id ?? null,
              result: { protocolVersion: "2025-06-18" },
            });
          },
        }).pipe(Effect.forkChild);

        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
        yield* Effect.promise(() => firstStarted);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize" })}\n`);
        input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "initialize" })}\n`);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        expect(outputs.filter((msg) => msg.error?.code === -32000).map((msg) => msg.id)).toEqual([
          3, 4, 5,
        ]);

        resolveRelease();
        input.end();
        yield* Fiber.join(fiber);
        expect(forwardedIds).toEqual([1, 2]);
        expect(outputs.filter((msg) => msg.result !== undefined).map((msg) => msg.id)).toEqual([
          1, 2,
        ]);
      }),
  );
});
