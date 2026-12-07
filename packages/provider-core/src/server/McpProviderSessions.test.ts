import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpProviderSessions from "./McpProviderSessions.ts";

describe("McpProviderSessions tool results", () => {
  const threadId = ThreadId.make("thread-tool-results");

  it.effect(
    "requires exact (tool, input, output) match when reported and refuses ambiguous differing outputs",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "A" },
          { isError: true },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "B" },
          { sentMessage: "B" },
        );

        // A reported error for input B must not drain A's error or B's success.
        assert.strictEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "B" },
            { isError: true },
          ),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "A" },
            { isError: true },
          ),
          { isError: true },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "B" }),
          { sentMessage: "B" },
        );

        // Identical inputs with identical outputs are interchangeable.
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "Same" },
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Same" }),
          { sentMessage: "Same" },
        );

        // Identical inputs with differing outputs stay unclaimed on input-only lookup.
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-1" },
        );
        yield* sessions.recordToolResult(
          threadId,
          "delegate_task",
          { task: "Audit" },
          { taskId: "task-2" },
        );
        assert.strictEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          undefined,
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "delegate_task",
            { task: "Audit" },
            { taskId: "task-2" },
          ),
          { taskId: "task-2" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "delegate_task", { task: "Audit" }),
          { taskId: "task-1" },
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("drops stale-session writes and clears unconsumed results on clearToolResults", () =>
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.set({
        environmentId: EnvironmentId.make("env-tool-results"),
        threadId,
        providerSessionId: "session-2",
        providerInstanceId: ProviderInstanceId.make("codex"),
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
      });
      // A handler finishing for replaced session-1 must not populate session-2.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Old" },
        { sentMessage: "Old" },
        { providerSessionId: "session-1" },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Old" }),
        undefined,
      );

      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Current" },
        { sentMessage: "Current" },
        { providerSessionId: "session-2" },
      );
      const turn1Epoch = yield* sessions.toolResultEpoch(threadId);
      yield* sessions.clearToolResults(threadId);
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Current" }),
        undefined,
      );

      // A handler started in turn 1 that finishes after turn cleanup must not populate turn 2,
      // even when the same provider session is reused.
      yield* sessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Late from turn 1" },
        { sentMessage: "Late from turn 1" },
        { providerSessionId: "session-2", epoch: turn1Epoch },
      );
      assert.strictEqual(
        yield* sessions.takeToolResult(threadId, "send_to_user", { message: "Late from turn 1" }),
        undefined,
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("McpProviderSessions external MCP lifecycle", () => {
  const threadA = ThreadId.make("thread-ext-a");
  const threadB = ThreadId.make("thread-ext-b");
  const extA = [
    {
      name: "studio-core",
      type: "http" as const,
      url: "http://127.0.0.1:4100/mcp",
      headers: { Authorization: "Bearer secret-a" },
    },
  ];
  const extB = [
    {
      name: "studio-b",
      type: "http" as const,
      url: "http://127.0.0.1:4200/mcp",
      headers: { Authorization: "Bearer secret-b" },
    },
  ];

  it.effect(
    "merges registered external MCP into sessions and isolates generation clears across threads",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const regA1 = yield* sessions.registerExternalMcp(threadA, extA, "fp-a1");
        const regB1 = yield* sessions.registerExternalMcp(threadB, extB, "fp-b1");
        assert.isTrue(regB1.generation > regA1.generation);

        yield* sessions.set({
          environmentId: EnvironmentId.make("env-ext"),
          threadId: threadA,
          providerSessionId: "session-ext-a",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer t3-a",
          browserToolsAvailable: false,
        });

        const merged = yield* sessions.read(threadA);
        assert.deepEqual(merged?.externalMcpServers, extA);
        assert.deepEqual(yield* sessions.readExternalMcp(threadA), extA);

        // Re-registering advances generation; stale clear does not remove newer external MCP.
        const regA2 = yield* sessions.registerExternalMcp(threadA, extB, "fp-a2");
        assert.isTrue(regA2.generation > regA1.generation);
        yield* sessions.clearExternalMcp(threadA, regA1.generation, undefined, {
          expectedInstanceId: regA1.instanceId,
        });
        assert.deepEqual((yield* sessions.read(threadA))?.externalMcpServers, extB);
        assert.strictEqual((yield* sessions.readExternalMcpBinding(threadA))?.fingerprint, "fp-a2");

        // Matching generation clear strips externalMcpServers from both store and active session without touching threadB.
        yield* sessions.clearExternalMcp(threadA, regA2.generation, undefined, {
          expectedInstanceId: regA2.instanceId,
        });
        assert.isUndefined(yield* sessions.readExternalMcp(threadA));
        assert.isUndefined((yield* sessions.read(threadA))?.externalMcpServers);
        assert.deepEqual(yield* sessions.readExternalMcp(threadB), extB);

        // clear(threadB) wipes both session and registered external MCP.
        yield* sessions.clear(threadB);
        assert.isUndefined(yield* sessions.readExternalMcp(threadB));
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "enforces atomic claimOrVerifyExternalMcp and prevents stale session A from leaking to or clearing session B",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;

        // First launch claims atomically; identical replay matches with the same generation.
        const claimed = yield* sessions.claimOrVerifyExternalMcp(threadA, {
          replaying: false,
          servers: extA,
          fingerprint: "fp-atomic-a",
        });
        assert.strictEqual(claimed.status, "claimed");
        if (claimed.status !== "claimed") return;

        const replayOk = yield* sessions.claimOrVerifyExternalMcp(threadA, {
          replaying: true,
          servers: extA,
          fingerprint: "fp-atomic-a",
        });
        assert.deepEqual(replayOk, {
          status: "matched",
          generation: claimed.generation,
          instanceId: yield* sessions.getInstanceId(),
        });

        const replayOmitted = yield* sessions.claimOrVerifyExternalMcp(threadA, {
          replaying: true,
          servers: undefined,
          fingerprint: undefined,
        });
        assert.strictEqual(replayOmitted.status, "conflict");

        const replayChanged = yield* sessions.claimOrVerifyExternalMcp(threadA, {
          replaying: true,
          servers: extB,
          fingerprint: "fp-atomic-b",
        });
        assert.strictEqual(replayChanged.status, "conflict");

        // Binding an unbound claim assigns it to session-a; replacing session-a with session-b drops A's external MCP.
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-ext"),
          threadId: threadA,
          providerSessionId: "session-a",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer t3-a",
          browserToolsAvailable: false,
        });
        assert.deepEqual((yield* sessions.read(threadA))?.externalMcpServers, extA);

        yield* sessions.set({
          environmentId: EnvironmentId.make("env-ext"),
          threadId: threadA,
          providerSessionId: "session-b",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer t3-b",
          browserToolsAvailable: false,
        });
        assert.isUndefined(yield* sessions.readExternalMcp(threadA));
        assert.isUndefined((yield* sessions.read(threadA))?.externalMcpServers);

        // Fresh claim on B + late clear / clearExternalMcp scoped to session-a leaves session-b intact.
        const claimB = yield* sessions.claimOrVerifyExternalMcp(threadA, {
          replaying: false,
          servers: extB,
          fingerprint: "fp-b-new",
        });
        assert.strictEqual(claimB.status, "claimed");
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-ext"),
          threadId: threadA,
          providerSessionId: "session-b",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer t3-b2",
          browserToolsAvailable: false,
        });
        yield* sessions.clearExternalMcp(threadA, undefined, "session-a", {
          expectedInstanceId: yield* sessions.getInstanceId(),
        });
        yield* sessions.clear(threadA, "session-a");
        assert.deepEqual(yield* sessions.readExternalMcp(threadA), extB);
        assert.strictEqual((yield* sessions.read(threadA))?.providerSessionId, "session-b");

        // Matching providerSessionId clear clears both.
        yield* sessions.clear(threadA, "session-b");
        assert.isUndefined(yield* sessions.read(threadA));
        assert.isUndefined(yield* sessions.readExternalMcp(threadA));

        // Initial launch omitting mcpServers atomically records an empty-config placeholder:
        // identical omitted/empty retries match, while conflicting non-empty retries fail,
        // and readExternalMcp still reports undefined.
        const emptyThread = ThreadId.make("thread-ext-empty");
        const emptyClaim = yield* sessions.claimOrVerifyExternalMcp(emptyThread, {
          replaying: false,
          servers: undefined,
          fingerprint: undefined,
        });
        assert.strictEqual(emptyClaim.status, "claimed");
        assert.isUndefined(yield* sessions.readExternalMcp(emptyThread));
        assert.strictEqual(
          (yield* sessions.readExternalMcpBinding(emptyThread))?.fingerprint,
          McpProviderSessions.EMPTY_EXTERNAL_MCP_FINGERPRINT,
        );

        const emptyRetryOmitted = yield* sessions.claimOrVerifyExternalMcp(emptyThread, {
          replaying: true,
          servers: undefined,
          fingerprint: undefined,
        });
        assert.strictEqual(emptyRetryOmitted.status, "matched");

        const concurrentAttachConflict = yield* sessions.claimOrVerifyExternalMcp(emptyThread, {
          replaying: false,
          servers: extA,
          fingerprint: "fp-inject-late",
        });
        assert.strictEqual(concurrentAttachConflict.status, "conflict");

        yield* sessions.set({
          environmentId: EnvironmentId.make("env-ext"),
          threadId: emptyThread,
          providerSessionId: "session-empty",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer t3-empty",
          browserToolsAvailable: false,
        });
        assert.isUndefined((yield* sessions.read(emptyThread))?.externalMcpServers);
        if (emptyClaim.status === "claimed") {
          yield* sessions.clearExternalMcp(emptyThread, emptyClaim.generation, undefined, {
            expectedInstanceId: emptyClaim.instanceId,
          });
        }
        assert.isUndefined(yield* sessions.readExternalMcpBinding(emptyThread));

        // Unbinding credentials (e.g. settle/stop) preserves replay fingerprint discrimination
        // without re-attaching revoked credentials, while forgetFingerprint clears it for delete/rollback.
        const settledThread = ThreadId.make("thread-ext-settled-replay");
        const settledClaim = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: false,
          servers: extA,
          fingerprint: "fp-settled-a",
        });
        assert.strictEqual(settledClaim.status, "claimed");
        if (settledClaim.status !== "claimed") return;
        const sameBefore = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: true,
          servers: extA,
          fingerprint: "fp-settled-a",
        });
        assert.strictEqual(sameBefore.status, "matched");
        const omittedBefore = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: true,
          servers: undefined,
          fingerprint: undefined,
        });
        assert.strictEqual(omittedBefore.status, "conflict");

        yield* sessions.clearExternalMcp(settledThread, settledClaim.generation, undefined, {
          expectedInstanceId: settledClaim.instanceId,
        });
        assert.isUndefined(yield* sessions.readExternalMcp(settledThread));
        assert.isUndefined(yield* sessions.readExternalMcpBinding(settledThread));

        const sameAfter = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: true,
          servers: extA,
          fingerprint: "fp-settled-a",
        });
        assert.deepEqual(sameAfter, {
          status: "matched",
          generation: 0,
          instanceId: yield* sessions.getInstanceId(),
        });
        assert.isUndefined(yield* sessions.readExternalMcp(settledThread));
        assert.isUndefined(yield* sessions.readExternalMcpBinding(settledThread));

        const omittedAfter = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: true,
          servers: undefined,
          fingerprint: undefined,
        });
        assert.strictEqual(omittedAfter.status, "conflict");

        const differentAfter = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: true,
          servers: extB,
          fingerprint: "fp-settled-b",
        });
        assert.strictEqual(differentAfter.status, "conflict");

        yield* sessions.clearExternalMcp(settledThread, undefined, undefined, {
          expectedInstanceId: settledClaim.instanceId,
          forgetFingerprint: true,
        });
        const afterForgetOmitted = yield* sessions.claimOrVerifyExternalMcp(settledThread, {
          replaying: true,
          servers: undefined,
          fingerprint: undefined,
        });
        assert.deepEqual(afterForgetOmitted, { status: "none" });

        // 20-round register + clearExternalMcp sweeps drop active external bindings back to zero.
        for (let round = 0; round < 20; round += 1) {
          const roundThread = ThreadId.make(`thread-ext-sweep-${round}`);
          const claim = yield* sessions.claimOrVerifyExternalMcp(roundThread, {
            replaying: false,
            servers: extA,
            fingerprint: `fp-sweep-${round}`,
          });
          assert.strictEqual(claim.status, "claimed");
          if (claim.status === "claimed") {
            yield* sessions.clearExternalMcp(roundThread, claim.generation, undefined, {
              expectedInstanceId: claim.instanceId,
              forgetFingerprint: true,
            });
          }
          assert.isUndefined(yield* sessions.readExternalMcp(roundThread));
          assert.isUndefined(yield* sessions.readExternalMcpBinding(roundThread));
        }
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "isolates generation cleanup across independent McpProviderSessions instances using instanceId",
    () =>
      Effect.gen(function* () {
        const instanceA = yield* McpProviderSessions.McpProviderSessions.pipe(
          Effect.provide(McpProviderSessions.layer),
        );
        const instanceB = yield* McpProviderSessions.McpProviderSessions.pipe(
          Effect.provide(McpProviderSessions.layer),
        );
        assert.notStrictEqual(yield* instanceA.getInstanceId(), yield* instanceB.getInstanceId());

        const sharedThreadId = ThreadId.make("thread-cross-process-gen1");
        const claimA = yield* instanceA.claimOrVerifyExternalMcp(sharedThreadId, {
          replaying: false,
          servers: extA,
          fingerprint: "fp-proc-a",
        });
        const claimB = yield* instanceB.claimOrVerifyExternalMcp(sharedThreadId, {
          replaying: false,
          servers: extB,
          fingerprint: "fp-proc-b",
        });
        assert.strictEqual(claimA.status, "claimed");
        assert.strictEqual(claimB.status, "claimed");
        if (claimA.status !== "claimed" || claimB.status !== "claimed") return;
        assert.strictEqual(claimA.generation, 1);
        assert.strictEqual(claimB.generation, 1);

        // Stale persisted cleanup carrying instanceA's instanceId (and even generation=1) must not clear instanceB.
        yield* instanceB.clearExternalMcp(sharedThreadId, claimA.generation, undefined, {
          expectedInstanceId: claimA.instanceId,
          forgetFingerprint: true,
        });
        assert.deepEqual(yield* instanceB.readExternalMcp(sharedThreadId), extB);

        // Matching instanceB.instanceId + generation clears cleanly.
        yield* instanceB.clearExternalMcp(sharedThreadId, claimB.generation, undefined, {
          expectedInstanceId: claimB.instanceId,
          forgetFingerprint: true,
        });
        assert.isUndefined(yield* instanceB.readExternalMcp(sharedThreadId));
        assert.isUndefined(yield* instanceB.readExternalMcpBinding(sharedThreadId));

        // onlyIfUnbound preserves a concurrent newer binding and its fingerprint, while clearing still-unbound fingerprints.
        const raceThread = ThreadId.make("thread-only-if-unbound-race");
        const instanceId = yield* instanceA.getInstanceId();
        const raceClaim = yield* instanceA.claimOrVerifyExternalMcp(raceThread, {
          replaying: false,
          servers: extA,
          fingerprint: "fp-only-if-unbound-new",
        });
        assert.strictEqual(raceClaim.status, "claimed");
        yield* instanceA.clearExternalMcp(raceThread, undefined, undefined, {
          expectedInstanceId: instanceId,
          forgetFingerprint: true,
          onlyIfUnbound: true,
        });
        assert.deepEqual(yield* instanceA.readExternalMcp(raceThread), extA);
        assert.strictEqual(
          (yield* instanceA.claimOrVerifyExternalMcp(raceThread, {
            replaying: true,
            servers: extA,
            fingerprint: "fp-only-if-unbound-new",
          })).status,
          "matched",
        );

        const unboundThread = ThreadId.make("thread-only-if-unbound-empty");
        const unboundClaim = yield* instanceA.claimOrVerifyExternalMcp(unboundThread, {
          replaying: false,
          servers: extA,
          fingerprint: "fp-only-if-unbound-old",
        });
        assert.strictEqual(unboundClaim.status, "claimed");
        if (unboundClaim.status === "claimed") {
          yield* instanceA.clearExternalMcp(unboundThread, unboundClaim.generation, undefined, {
            expectedInstanceId: unboundClaim.instanceId,
          });
        }
        assert.isUndefined(yield* instanceA.readExternalMcpBinding(unboundThread));
        assert.strictEqual(
          (yield* instanceA.claimOrVerifyExternalMcp(unboundThread, {
            replaying: true,
            servers: extA,
            fingerprint: "fp-only-if-unbound-old",
          })).status,
          "matched",
        );
        yield* instanceA.clearExternalMcp(unboundThread, undefined, undefined, {
          expectedInstanceId: instanceId,
          forgetFingerprint: true,
          onlyIfUnbound: true,
        });
        assert.strictEqual(
          (yield* instanceA.claimOrVerifyExternalMcp(unboundThread, {
            replaying: true,
            servers: extA,
            fingerprint: "fp-only-if-unbound-old",
          })).status,
          "conflict",
        );
        assert.deepEqual(
          yield* instanceA.claimOrVerifyExternalMcp(unboundThread, {
            replaying: true,
            servers: undefined,
            fingerprint: undefined,
          }),
          { status: "none" },
        );
      }),
  );

  it.effect(
    "preserves active thread epochs across 4096+ inactive clearToolResults, bounds inactive epochs, deletes epoch on clear(), and drops writes without active session",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const firstThread = ThreadId.make("thread-epoch-cap-0");
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-epoch-cap"),
          threadId: firstThread,
          providerSessionId: "session-cap-0",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer cap-0",
          browserToolsAvailable: false,
        });
        const turn1Epoch = yield* sessions.toolResultEpoch(firstThread);
        assert.isTrue(turn1Epoch >= 1);
        yield* sessions.clearToolResults(firstThread);
        const turn2Epoch = yield* sessions.toolResultEpoch(firstThread);
        assert.isTrue(turn2Epoch > turn1Epoch);

        // Clearing 4,100 inactive threads evicts old inactive epochs while keeping active firstThread's epoch intact.
        for (let i = 1; i <= 4100; i += 1) {
          yield* sessions.clearToolResults(ThreadId.make(`thread-epoch-cap-${i}`));
        }
        assert.strictEqual(yield* sessions.toolResultEpoch(firstThread), turn2Epoch);
        assert.strictEqual(yield* sessions.toolResultEpoch(ThreadId.make("thread-epoch-cap-1")), 0);
        const latestThread = ThreadId.make("thread-epoch-cap-4100");
        const latestEpoch = yield* sessions.toolResultEpoch(latestThread);
        assert.isTrue(latestEpoch > turn2Epoch);

        // Late write from turn 1 must be rejected, while current turn 2 write succeeds even after 4096+ inactive clears.
        yield* sessions.recordToolResult(
          firstThread,
          "send_to_user",
          { message: "Stale turn 1" },
          { turn: "previous" },
          { epoch: turn1Epoch, providerSessionId: "session-cap-0" },
        );
        assert.isUndefined(
          yield* sessions.takeToolResult(firstThread, "send_to_user", { message: "Stale turn 1" }),
        );
        yield* sessions.recordToolResult(
          firstThread,
          "send_to_user",
          { message: "Valid turn 2" },
          { turn: "current" },
          { epoch: turn2Epoch, providerSessionId: "session-cap-0" },
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(firstThread, "send_to_user", { message: "Valid turn 2" }),
          { turn: "current" },
        );

        // Replacing or re-setting an active session retains monotonic epoch guard; clear() deletes the epoch entry.
        const replacedThread = ThreadId.make("thread-epoch-replace");
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-epoch-replace"),
          threadId: replacedThread,
          providerSessionId: "session-rep-1",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer rep-1",
          browserToolsAvailable: false,
        });
        yield* sessions.clearToolResults(replacedThread);
        const staleEpochBeforeClear = yield* sessions.toolResultEpoch(replacedThread);
        assert.isTrue(staleEpochBeforeClear > latestEpoch);

        yield* sessions.clear(replacedThread);
        assert.strictEqual(yield* sessions.toolResultEpoch(replacedThread), 0);

        // With providerSessionId passed and no active session, recordToolResult must drop writes.
        yield* sessions.recordToolResult(
          replacedThread,
          "send_to_user",
          { message: "After clear" },
          { sentMessage: "After clear" },
          { providerSessionId: "session-rep-1" },
        );
        assert.isUndefined(
          yield* sessions.takeToolResult(replacedThread, "send_to_user", {
            message: "After clear",
          }),
        );

        // Re-setting after clear() receives a strictly higher epoch than pre-clear turns.
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-epoch-replace"),
          threadId: replacedThread,
          providerSessionId: "session-rep-2",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer rep-2",
          browserToolsAvailable: false,
        });
        const postClearEpoch = yield* sessions.toolResultEpoch(replacedThread);
        assert.isTrue(postClearEpoch > staleEpochBeforeClear);
        yield* sessions.recordToolResult(
          replacedThread,
          "send_to_user",
          { message: "Pre-clear stale" },
          { sentMessage: "Pre-clear stale" },
          { epoch: staleEpochBeforeClear },
        );
        assert.isUndefined(
          yield* sessions.takeToolResult(replacedThread, "send_to_user", {
            message: "Pre-clear stale",
          }),
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "keeps epoch non-zero and rejects stale handlers atomically across 100 concurrent clear/set races",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const raceThread = ThreadId.make("thread-atomic-clear-set-race");
        for (let round = 0; round < 100; round += 1) {
          const first = `race-first-${round}`;
          const second = `race-second-${round}`;
          yield* sessions.set({
            environmentId: EnvironmentId.make("env-atomic-race"),
            threadId: raceThread,
            providerSessionId: first,
            providerInstanceId: ProviderInstanceId.make("codex"),
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: `Bearer ${first}`,
            browserToolsAvailable: false,
          });
          const firstEpoch = yield* sessions.toolResultEpoch(raceThread);
          assert.isTrue(firstEpoch > 0);

          const setSecond = sessions.set({
            environmentId: EnvironmentId.make("env-atomic-race"),
            threadId: raceThread,
            providerSessionId: second,
            providerInstanceId: ProviderInstanceId.make("codex"),
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: `Bearer ${second}`,
            browserToolsAvailable: false,
          });
          const clearFirst = sessions.clear(raceThread, first);
          // Exercise both submission orders concurrently to mimic Effect default scheduling interleavings.
          yield* Effect.all(round % 2 === 0 ? [clearFirst, setSecond] : [setSecond, clearFirst], {
            concurrency: "unbounded",
          });

          const active = yield* sessions.read(raceThread);
          assert.strictEqual(active?.providerSessionId, second);
          const secondEpoch = yield* sessions.toolResultEpoch(raceThread);
          assert.isTrue(secondEpoch > firstEpoch);

          yield* sessions.recordToolResult(
            raceThread,
            "send_to_user",
            { message: `stale-${round}` },
            { from: first },
            { providerSessionId: second, epoch: firstEpoch },
          );
          assert.isUndefined(
            yield* sessions.takeToolResult(raceThread, "send_to_user", {
              message: `stale-${round}`,
            }),
          );

          yield* sessions.recordToolResult(
            raceThread,
            "send_to_user",
            { message: `fresh-${round}` },
            { from: second },
            { providerSessionId: second, epoch: secondEpoch },
          );
          assert.deepEqual(
            yield* sessions.takeToolResult(raceThread, "send_to_user", {
              message: `fresh-${round}`,
            }),
            { from: second },
          );
        }
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "ignores late ACP clearToolResults and stale recordHtmlRender writes across session/turn transitions",
    () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-late-acp-and-html-guard");

        yield* sessions.set({
          environmentId: EnvironmentId.make("env-guard"),
          threadId,
          providerSessionId: "session-A",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer A",
          browserToolsAvailable: false,
        });
        const epochA = yield* sessions.toolResultEpoch(threadId);
        assert.isTrue(epochA > 0);

        // Session B replaces A before A's late end-of-turn cleanup or late HTML publish lands.
        yield* sessions.set({
          environmentId: EnvironmentId.make("env-guard"),
          threadId,
          providerSessionId: "session-B",
          providerInstanceId: ProviderInstanceId.make("codex"),
          endpoint: "http://127.0.0.1/mcp",
          authorizationHeader: "Bearer B",
          browserToolsAvailable: false,
        });
        const epochB = yield* sessions.toolResultEpoch(threadId);
        assert.isTrue(epochB > epochA);

        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "hello B" },
          { sentMessage: "hello B" },
          { providerSessionId: "session-B", epoch: epochB },
        );

        // Session A's scoped cleanup must neither wipe B's result nor advance B's epoch.
        yield* sessions.clearToolResults(threadId, { providerSessionId: "session-A" });
        assert.strictEqual(yield* sessions.toolResultEpoch(threadId), epochB);
        assert.deepEqual(
          yield* sessions.takeToolResult(threadId, "send_to_user", { message: "hello B" }),
          { sentMessage: "hello B" },
        );

        // Session A's late HTML render must be dropped instead of polluting B's recovery queue.
        const pageA = { html: "<p>From A</p>", title: "Page A", height: 200 };
        const pageB = { html: "<p>From B</p>", title: "Page B", height: 220 };
        assert.isFalse(
          yield* sessions.recordHtmlRender(
            threadId,
            pageA,
            { attachmentId: "att-A-html" as never, title: "Page A", height: 200 },
            { providerSessionId: "session-A", epoch: epochA },
          ),
        );
        assert.isUndefined(yield* sessions.takeHtmlRender(threadId, pageA));

        assert.isTrue(
          yield* sessions.recordHtmlRender(
            threadId,
            pageB,
            { attachmentId: "att-B-html" as never, title: "Page B", height: 220 },
            { providerSessionId: "session-B", epoch: epochB },
          ),
        );
        // Same-session turn epoch mismatch is rejected across both write AND read helpers,
        // and clearToolResults must purge unconsumed htmlRenders for that thread too.
        assert.isUndefined(
          yield* sessions.takeHtmlRender(
            threadId,
            pageB,
            { attachmentId: "att-B-html" as never, title: "Page B", height: 220 },
            { providerSessionId: "session-A", epoch: epochA },
          ),
        );
        assert.isUndefined(
          yield* sessions.takeHtmlRender(threadId, pageB, undefined, {
            expectNoActiveSession: true,
            epoch: epochB,
          }),
        );
        yield* sessions.clearToolResults(threadId, {
          providerSessionId: "session-B",
          epoch: epochB,
        });
        const epochAfterB = yield* sessions.toolResultEpoch(threadId);
        assert.isTrue(epochAfterB > epochB);
        assert.isUndefined(yield* sessions.takeHtmlRender(threadId, pageB));
        assert.isUndefined(
          yield* sessions.takeHtmlRender(threadId, pageB, {
            attachmentId: "att-B-html" as never,
            title: "Page B",
            height: 220,
          }),
        );
        yield* sessions.clearToolResults(threadId, {
          providerSessionId: "session-B",
          epoch: epochB,
        });
        assert.strictEqual(yield* sessions.toolResultEpoch(threadId), epochAfterB);
        yield* sessions.clearToolResults(threadId, {
          expectNoActiveSession: true,
          epoch: epochAfterB,
        });
        assert.strictEqual(yield* sessions.toolResultEpoch(threadId), epochAfterB);
        assert.isFalse(
          yield* sessions.recordHtmlRender(
            threadId,
            pageA,
            { attachmentId: "att-B-stale-turn-html" as never, title: "Page A", height: 200 },
            { providerSessionId: "session-B", epoch: epochB },
          ),
        );
        assert.isUndefined(yield* sessions.takeHtmlRender(threadId, pageA));

        // Scoped takeToolResult refuses stale session / epoch without draining the new turn's record.
        yield* sessions.recordToolResult(
          threadId,
          "send_to_user",
          { message: "turn 2 scoped" },
          { sentMessage: "turn 2 scoped" },
          { providerSessionId: "session-B", epoch: epochAfterB },
        );
        assert.isUndefined(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "turn 2 scoped" },
            undefined,
            {
              providerSessionId: "session-A",
              epoch: epochA,
            },
          ),
        );
        assert.isUndefined(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "turn 2 scoped" },
            undefined,
            {
              providerSessionId: "session-B",
              epoch: epochB,
            },
          ),
        );
        assert.deepEqual(
          yield* sessions.takeToolResult(
            threadId,
            "send_to_user",
            { message: "turn 2 scoped" },
            undefined,
            {
              providerSessionId: "session-B",
              epoch: epochAfterB,
            },
          ),
          { sentMessage: "turn 2 scoped" },
        );

        // Adapter turns without a registered McpProviderSessions slot clear when epoch matches,
        // while stale epoch calls cannot wipe or advance a newer standalone turn.
        const standaloneThread = ThreadId.make("thread-standalone-adapter-clear");
        const standaloneEpoch = yield* sessions.toolResultEpoch(standaloneThread);
        yield* sessions.recordToolResult(
          standaloneThread,
          "send_to_user",
          { message: "standalone unfinished" },
          { sentMessage: "standalone unfinished" },
        );
        yield* sessions.clearToolResults(standaloneThread, {
          expectNoActiveSession: true,
          epoch: standaloneEpoch,
        });
        const epochAfterStandalone = yield* sessions.toolResultEpoch(standaloneThread);
        assert.isTrue(epochAfterStandalone > standaloneEpoch);
        assert.isUndefined(
          yield* sessions.takeToolResult(standaloneThread, "send_to_user", {
            message: "standalone unfinished",
          }),
        );
        yield* sessions.recordToolResult(
          standaloneThread,
          "send_to_user",
          { message: "standalone turn 2" },
          { sentMessage: "standalone turn 2" },
        );
        yield* sessions.clearToolResults(standaloneThread, {
          expectNoActiveSession: true,
          epoch: standaloneEpoch,
        });
        assert.strictEqual(yield* sessions.toolResultEpoch(standaloneThread), epochAfterStandalone);
        assert.deepEqual(
          yield* sessions.takeToolResult(standaloneThread, "send_to_user", {
            message: "standalone turn 2",
          }),
          { sentMessage: "standalone turn 2" },
        );
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});
