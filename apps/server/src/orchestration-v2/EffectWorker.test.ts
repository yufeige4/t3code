import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  VcsProcessExitError,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const attemptId = RunAttemptId.make("run-attempt:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");

function restartEffect(
  now: DateTime.Utc,
  sessionTransition: NonNullable<
    Extract<
      EffectOutbox.OrchestrationEffectV2["request"],
      { readonly type: "provider-turn.restart" }
    >["sessionTransition"]
  >,
): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = DateTime.formatIso(now);
  return {
    id: `effect:restart:${sessionTransition.type}`,
    commandId: CommandId.make(`command:restart:${sessionTransition.type}`),
    threadId,
    request: {
      type: "provider-turn.restart",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      runId,
      sessionTransition,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstStart?: Ref.Ref<boolean>;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly respond?: RuntimeRequestService.RuntimeRequestServiceV2["Service"]["respond"];
}) {
  const record = (event: string) => Ref.update(input.events, (events) => [...events, event]);
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: input.interrupt ?? (() => Effect.void),
        steer: () => Effect.void,
        applyModelSelection: () => Effect.void,
        applyThreadTitle: () => Effect.void,
        interruptAndAwaitTerminal: (request) =>
          record(
            request.replacementProviderSessionId === undefined
              ? "interrupt"
              : `interrupt:${request.replacementProviderSessionId}`,
          ),
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeedNone,
        isLive: () => Effect.succeed(false),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => record("release"),
        detach: () => record("detach"),
        revokeMcpCredentialIfMatched: () => Effect.void,
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        subscribePromptSuggestion: () => Stream.empty,
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () =>
          Effect.gen(function* () {
            yield* record("start");
            if (
              input.failFirstStart !== undefined &&
              (yield* Ref.getAndSet(input.failFirstStart, false))
            ) {
              return yield* new ProviderTurnStartService.ProviderTurnStartError({
                runId,
                cause: "simulated first start failure",
              });
            }
          }),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({
        respond: input.respond ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );
}

it.effect.each([
  {
    name: "settles a stopped run when its adapter has already lost the native turn",
    unresponsive: false,
    dispatched: ["thread.background-work.settle"],
  },
  {
    name: "leaves the run running and flags the Stop when the provider never confirms it",
    unresponsive: true,
    dispatched: ["thread.interrupt.unresponsive"],
  },
])("$name", ({ unresponsive, dispatched }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events,
      interrupt: () =>
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "interrupt",
          providerTurnId,
          ...(unresponsive ? { unresponsive } : {}),
          cause: unresponsive ? "Timed out." : "Provider turn is not active.",
        }),
      threads: {
        dispatch: (command) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
        },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), dispatched);
  }),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");
const restoreFailure = (detail: string) =>
  new CheckpointRollbackService.CheckpointRollbackExecutionError({
    reason: "unexpected-failure",
    threadId,
    providerThreadId,
    checkpointId: rollbackCheckpointId,
    cause: new CheckpointService.CheckpointRestoreError({
      scopeId: rollbackScopeId,
      checkpointId: rollbackCheckpointId,
      cause: new VcsProcessExitError({
        operation: "GitVcsDriverCore.restoreCheckpoint",
        command: "git",
        cwd: "/private/repo",
        exitCode: 128,
        detail,
        failureKind: "command-failed",
      }),
    }),
  });

it.effect.each([
  {
    name: "a held Git index lock",
    failure: restoreFailure(lockedIndexMessage),
    message: lockedIndexMessage,
  },
  {
    name: "raw Git output",
    failure: restoreFailure("error: could not clean /private/repo/secret.txt"),
    message: CheckpointRollbackService.ROLLBACK_FAILED_MESSAGE,
  },
])("reports a rollback blocked by $name only after the last attempt", ({ failure, message }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      rollback: () => Effect.fail(failure),
      threads: {
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [message]);
  }),
);

it.effect("does not report an answer whose last delivery attempt is interrupted", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const reported = yield* Ref.make(0);
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      respond: () => Effect.interrupt,
      threads: {
        dispatch: (command) =>
          Ref.update(reported, (count) =>
            command.type === "runtime-request.delivery.fail" ? count + 1 : count,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      },
    });
    const exit = yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      return yield* Effect.exit(
        executor.execute(
          {
            ...restartEffect(now, { type: "detach" }),
            request: {
              type: "runtime-request.respond",
              providerSessionId: oldSessionId,
              requestId: RuntimeRequestId.make("runtime-request:effect-worker-interrupted"),
              answers: { next: "Ship it" },
            },
          },
          { willRetry: false },
        ),
      );
    }).pipe(Effect.provide(layer));
    assert.isTrue(Exit.hasInterrupts(exit));
    assert.equal(yield* Ref.get(reported), 0);
  }),
);

it.effect("requeues a claim when a pre-execution worker check fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-pre-execution-failure";
    const workerId = "worker-pre-execution-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-pre-execution-failure"),
      threadId: ThreadId.make("thread:worker-pre-execution-failure"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make<
      ReadonlyArray<{
        readonly effectId: string;
        readonly workerId: string;
        readonly error: string;
        readonly delayMs: number;
      }>
    >([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "get",
            effectId,
            cause: "simulated cancellation-state read failure",
          }),
        ),
      retry: (input) =>
        Ref.update(retries, (existing) => [...existing, input]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.include(Cause.pretty(exit.cause), "simulated cancellation-state read failure");
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    const retry = (yield* Ref.get(retries))[0];
    assert.isDefined(retry);
    assert.equal(retry.effectId, effectId);
    assert.equal(retry.workerId, workerId);
    assert.equal(retry.delayMs, 0);
    assert.include(retry.error, "simulated cancellation-state read failure");
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-requeue-lock-timeout"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: () =>
        Effect.gen(function* () {
          if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
            yield* Deferred.succeed(firstLockTimeout, undefined);
            return yield* new EffectOutbox.EffectOutboxError({
              operation: "retry",
              effectId,
              cause: new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            });
          }
          yield* Ref.set(requeued, true);
          return true;
        }),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
  }),
);

it.effect.each([
  { name: "requeue", request: { type: "provider-runtime.continue", sourceRunId: runId } },
  { name: "terminalize", request: { type: "provider-turn.start", runId } },
] as const)("interrupts $name settlement retries when the worker shuts down", ({ request }) =>
  Effect.gen(function* () {
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      request,
    };
    const settlementStarted = yield* Deferred.make<void>();
    const releaseLock = yield* Ref.make(false);
    const lockedWrite = Effect.gen(function* () {
      yield* Deferred.succeed(settlementStarted, undefined);
      // An in-flight database write can finish its own wait before noticing shutdown.
      yield* Effect.sleep(Duration.millis(1));
      if (yield* Ref.get(releaseLock)) return true;
      return yield* new EffectOutbox.EffectOutboxError({
        operation: "settlement",
        effectId: claimedEffect.id,
        cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
      });
    });
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () => Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "succeed" })),
      retry: () => lockedWrite,
      fail: () => lockedWrite,
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(settlementStarted);
    const shutdown = yield* Fiber.interrupt(daemon).pipe(
      Effect.timeoutOption(Duration.millis(100)),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.millis(100));
    const stopped = yield* Fiber.join(shutdown);
    yield* Ref.set(releaseLock, true);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.await(daemon);
    assert.isTrue(Option.isSome(stopped));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-cancellation-registration-race"),
      threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => {
        cancellationArmed = true;
        return Deferred.await(signal);
      },
      get: () =>
        Effect.gen(function* () {
          if (cancellationArmed) {
            yield* Deferred.succeed(signal, undefined);
          }
          return Option.some(claimedEffect);
        }),
      clearCancellation: () => Effect.void,
      succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated success settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: ({ error }) =>
        Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const terminalError = (yield* Ref.get(terminalErrors))[0];
    assert.isDefined(terminalError);
    assert.include(terminalError, "after execution started");
    assert.include(terminalError, "simulated success settlement failure");
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      },
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        interrupt: (input) => {
          assert.equal(input.subagent?.nativeTaskId, "native-task");
          return Ref.update(events, (current) => [...current, "stop-child"]).pipe(
            Effect.andThen(
              outcome === "failed"
                ? new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    providerTurnId,
                    operation: "interrupt",
                    cause: "SDK stop failed",
                  })
                : Effect.succeed(
                    outcome === "confirmed"
                      ? {
                          status: "cancelled" as const,
                          completedAt: now,
                          result: "Stopped by Claude",
                        }
                      : undefined,
                  ),
            ),
          );
        },
        threads: {
          dispatch: (command) => {
            assert.equal(command.type, "thread.background-work.settle");
            if (command.type === "thread.background-work.settle") {
              assert.equal(command.subagent?.id, "subagent");
              assert.deepEqual(command.subagent?.outcome, {
                status: "cancelled",
                completedAt: now,
                result: "Stopped by Claude",
              });
            }
            return Ref.update(events, (current) => [...current, "settle-child"]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
        },
      });
      const execution = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
          },
        });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([3, 4])(
  "enforces process-loss count %s after 22 minutes through the executor",
  (processLossCount) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        continueAfterRestart: true,
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId: ProjectId.make("project:executor-recovery"),
                providerInstanceId: instanceId,
                archivedAt: null,
                deletedAt: null,
                lineage: { parentThreadId: null, relationshipToParent: null },
              },
              runs: [
                {
                  id: runId,
                  providerInstanceId: instanceId,
                  status: "cancelled",
                  requestedAt: DateTime.subtract(now, { minutes: 22 }),
                  completedAt: now,
                  ordinal: 1,
                },
              ],
              messages: [],
              providerTurns: [],
              runtimeRequests: [],
              turnItems: [],
              attempts: [],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: () =>
            Ref.update(events, (entries) => [...entries, "dispatch"]).pipe(Effect.as({} as never)),
          recoverDelegatedTask: () =>
            Ref.update(events, (entries) => [...entries, "recover-child"]),
        },
      });
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: { type: "provider-runtime.continue", sourceRunId: runId, processLossCount },
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        yield* Ref.get(events),
        processLossCount > 3 ? ["recover-child"] : ["dispatch", "recover-child"],
      );
    }),
);

it.effect(
  "guards terminal.cleanup external MCP clearing by expected generation and preserves retry on projection read failure",
  () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const now = yield* DateTime.now;
      const cleanupThreadId = ThreadId.make("thread:effect-worker-terminal-cleanup-gen");
      const gen1 = (yield* mcpSessions.registerExternalMcp(
        cleanupThreadId,
        [{ name: "srv-gen-1", type: "http", url: "http://127.0.0.1:4195/mcp" }],
        "fp-gen-1",
      )).generation;
      const gen2 = (yield* mcpSessions.registerExternalMcp(
        cleanupThreadId,
        [{ name: "srv-gen-2", type: "http", url: "http://127.0.0.1:4196/mcp" }],
        "fp-gen-2",
      )).generation;
      assert.isTrue(gen2 > gen1);
      const mcpInstanceId = yield* mcpSessions.getInstanceId();

      const baseEffect: EffectOutbox.OrchestrationEffectV2 = {
        ...restartEffect(now, { type: "detach" }),
        id: "effect:terminal-cleanup:gen",
        threadId: cleanupThreadId,
        request: {
          type: "terminal.cleanup",
          externalMcpGeneration: gen1,
          externalMcpInstanceId: mcpInstanceId,
        },
      };

      const makeCleanupLayer = (
        getThread: () => Effect.Effect<
          OrchestrationV2ThreadProjection["thread"],
          | ProjectionStore.ProjectionStoreReadError
          | ProjectionStore.ProjectionStoreThreadNotFoundError
        >,
      ) =>
        EffectWorker.layerExecutor.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
              Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
              Layer.mock(RunFinalizationService.RunFinalizationService)({}),
              Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
              Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
              Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
              Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
              Layer.mock(ResourceCleanupService.ResourceCleanupService)({
                cleanupTerminals: () => Effect.void,
                cleanupDevices: () => Effect.void,
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread,
              }),
              ServerSettings.layerTest(),
              Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions),
            ),
          ),
        );

      const archivedThread = {
        id: cleanupThreadId,
        projectId: ProjectId.make("project:cleanup-gen"),
        archivedAt: now,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadProjection["thread"];

      const activeThread = {
        id: cleanupThreadId,
        projectId: ProjectId.make("project:cleanup-gen"),
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadProjection["thread"];

      // 1. Stale externalMcpGeneration=gen1 does not clear newer gen2 binding.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute(baseEffect);
      }).pipe(Effect.provide(makeCleanupLayer(() => Effect.succeed(archivedThread))));
      assert.equal((yield* mcpSessions.readExternalMcp(cleanupThreadId))?.[0]?.name, "srv-gen-2");

      // 2. externalMcpGeneration=null, omitted generation (legacy row), or cross-instance externalMcpInstanceId does not clear newly registered gen2.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:null",
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: null,
            externalMcpInstanceId: mcpInstanceId,
          },
        });
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:legacy-no-gen",
          request: { type: "terminal.cleanup" },
        });
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:cross-instance",
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: gen2,
            externalMcpInstanceId: "prior-process-instance",
          },
        });
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:missing-instance",
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: gen2,
          },
        });
      }).pipe(Effect.provide(makeCleanupLayer(() => Effect.succeed(archivedThread))));
      assert.equal((yield* mcpSessions.readExternalMcp(cleanupThreadId))?.[0]?.name, "srv-gen-2");

      // 3. Projection read failure surfaces OrchestrationEffectExecutionError (preserving outbox retry) and skips clearing.
      const readErrorExit = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:read-err",
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: gen2,
            externalMcpInstanceId: mcpInstanceId,
          },
        });
      }).pipe(
        Effect.provide(
          makeCleanupLayer(() =>
            Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId: cleanupThreadId,
                cause: new Error("simulated projection sqlite failure"),
              }),
            ),
          ),
        ),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(readErrorExit));
      if (Exit.isFailure(readErrorExit)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(readErrorExit.cause));
        assert.equal(error?._tag, "OrchestrationEffectExecutionError");
      }
      assert.equal((yield* mcpSessions.readExternalMcp(cleanupThreadId))?.[0]?.name, "srv-gen-2");

      // 4. Unarchived/active thread skips clearing even when expected generation matches gen2.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:active",
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: gen2,
            externalMcpInstanceId: mcpInstanceId,
          },
        });
      }).pipe(Effect.provide(makeCleanupLayer(() => Effect.succeed(activeThread))));
      assert.equal((yield* mcpSessions.readExternalMcp(cleanupThreadId))?.[0]?.name, "srv-gen-2");

      // 5. Deleted thread (ProjectionStoreThreadNotFoundError) with matching gen2 + instanceId clears external MCP.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...baseEffect,
          id: "effect:terminal-cleanup:deleted-match",
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: gen2,
            externalMcpInstanceId: mcpInstanceId,
          },
        });
      }).pipe(
        Effect.provide(
          makeCleanupLayer(() =>
            Effect.fail(
              new ProjectionStore.ProjectionStoreThreadNotFoundError({
                threadId: cleanupThreadId,
              }),
            ),
          ),
        ),
      );
      assert.isUndefined(yield* mcpSessions.readExternalMcp(cleanupThreadId));

      // 6. external-mcp.cleanup respects onlyIfNoActiveRuns, skips on active/queued run, retries on projection read error, and clears matching generation once terminal.
      const cancelThreadId = ThreadId.make("thread:effect-worker-external-cleanup");
      const genCancel1 = (yield* mcpSessions.registerExternalMcp(
        cancelThreadId,
        [{ name: "srv-cancel-1", type: "http", url: "http://127.0.0.1:4197/mcp" }],
        "fp-cancel-1",
      )).generation;
      const genCancel2 = (yield* mcpSessions.registerExternalMcp(
        cancelThreadId,
        [{ name: "srv-cancel-2", type: "http", url: "http://127.0.0.1:4198/mcp" }],
        "fp-cancel-2",
      )).generation;

      const makeRecordsLayer = (
        getThreadRecords: () => Effect.Effect<
          Pick<OrchestrationV2ThreadProjection, "runs">,
          | ProjectionStore.ProjectionStoreReadError
          | ProjectionStore.ProjectionStoreThreadNotFoundError
        >,
      ) =>
        EffectWorker.layerExecutor.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
              Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
              Layer.mock(RunFinalizationService.RunFinalizationService)({}),
              Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
              Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
              Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
              Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
              Layer.mock(ResourceCleanupService.ResourceCleanupService)({}),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadRecords: () => getThreadRecords() as never,
              }),
              ServerSettings.layerTest(),
              Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions),
            ),
          ),
        );

      const extCleanupEffect = {
        ...restartEffect(now, { type: "detach" }),
        id: "effect:external-mcp-cleanup:active-run",
        threadId: cancelThreadId,
        request: {
          type: "external-mcp.cleanup" as const,
          externalMcpGeneration: genCancel2,
          externalMcpInstanceId: mcpInstanceId,
          onlyIfNoActiveRuns: true,
        },
      };

      // Skips clearing when another active/queued run exists.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute(extCleanupEffect);
      }).pipe(
        Effect.provide(
          makeRecordsLayer(() =>
            Effect.succeed({
              runs: [{ id: RunId.make("run:still-running"), status: "running" }] as never,
            }),
          ),
        ),
      );
      assert.equal((yield* mcpSessions.readExternalMcp(cancelThreadId))?.[0]?.name, "srv-cancel-2");

      // Projection read error surfaces OrchestrationEffectExecutionError (preserving outbox retry) and skips clearing.
      const extReadErrorExit = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...extCleanupEffect,
          id: "effect:external-mcp-cleanup:read-err",
        });
      }).pipe(
        Effect.provide(
          makeRecordsLayer(() =>
            Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId: cancelThreadId,
                cause: new Error("simulated projection read error"),
              }),
            ),
          ),
        ),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(extReadErrorExit));
      if (Exit.isFailure(extReadErrorExit)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(extReadErrorExit.cause));
        assert.equal(error?._tag, "OrchestrationEffectExecutionError");
      }
      assert.equal((yield* mcpSessions.readExternalMcp(cancelThreadId))?.[0]?.name, "srv-cancel-2");

      // Stale generation or mismatched/missing instanceId skips clearing newer genCancel2 even once all runs are terminal.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...extCleanupEffect,
          id: "effect:external-mcp-cleanup:stale-gen",
          request: {
            type: "external-mcp.cleanup",
            externalMcpGeneration: genCancel1,
            externalMcpInstanceId: mcpInstanceId,
            onlyIfNoActiveRuns: true,
          },
        });
        yield* executor.execute({
          ...extCleanupEffect,
          id: "effect:external-mcp-cleanup:stale-instance",
          request: {
            type: "external-mcp.cleanup",
            externalMcpGeneration: genCancel2,
            externalMcpInstanceId: "prior-process-instance",
          },
        });
        yield* executor.execute({
          ...extCleanupEffect,
          id: "effect:external-mcp-cleanup:missing-instance",
          request: {
            type: "external-mcp.cleanup",
            externalMcpGeneration: genCancel2,
          },
        });
      }).pipe(
        Effect.provide(
          makeRecordsLayer(() =>
            Effect.succeed({
              runs: [{ id: RunId.make("run:cancelled"), status: "cancelled" }] as never,
            }),
          ),
        ),
      );
      assert.equal((yield* mcpSessions.readExternalMcp(cancelThreadId))?.[0]?.name, "srv-cancel-2");

      // Matching generation clears once all runs are terminal.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...extCleanupEffect,
          id: "effect:external-mcp-cleanup:terminal-match",
        });
      }).pipe(
        Effect.provide(
          makeRecordsLayer(() =>
            Effect.succeed({
              runs: [{ id: RunId.make("run:cancelled"), status: "cancelled" }] as never,
            }),
          ),
        ),
      );
      assert.isUndefined(yield* mcpSessions.readExternalMcp(cancelThreadId));

      // Unconditional cleanup (thread.settle / thread.auto-settle without live session) clears matching gen.
      const settleGen = (yield* mcpSessions.registerExternalMcp(
        cancelThreadId,
        [{ name: "srv-auto-settle", type: "http", url: "http://127.0.0.1:4199/mcp" }],
        "fp-auto-settle",
      )).generation;
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...extCleanupEffect,
          id: "effect:external-mcp-cleanup:auto-settle",
          request: {
            type: "external-mcp.cleanup",
            externalMcpGeneration: settleGen,
            externalMcpInstanceId: mcpInstanceId,
          },
        });
      }).pipe(
        Effect.provide(
          makeRecordsLayer(() =>
            Effect.die("unexpected projection read for unconditional cleanup"),
          ),
        ),
      );
      assert.isUndefined(yield* mcpSessions.readExternalMcp(cancelThreadId));
    }).pipe(Effect.provide(McpProviderSessions.layer)),
);

it.effect(
  "provider-session.detach gates revokeMcpCredential on both expectedMcpInstanceId and expectedMcpCredentialId",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const recordedDetaches: Array<Record<string, unknown>> = [];
      const layer = EffectWorker.layerExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              ProviderSessionManager.ProviderSessionManagerV2,
              ProviderSessionManager.ProviderSessionManagerV2.of({
                shutdown: Effect.void,
                open: () => Effect.die("unused open"),
                get: () => Effect.succeedNone,
                isLive: () => Effect.succeed(false),
                close: () => Effect.void,
                closeInstance: () => Effect.void,
                release: () => Effect.void,
                detach: (input) =>
                  Effect.sync(() => {
                    recordedDetaches.push({ ...input });
                  }),
                revokeMcpCredentialIfMatched: () => Effect.void,
                otherWorkingThreads: () => Effect.succeed([]),
                releaseUnlessBusy: () => Effect.succeed(true),
                forgetLoadedProviderThread: () => Effect.void,
                subscribePromptSuggestion: () => Stream.empty,
              }),
            ),
            Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
            Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
            Layer.mock(RunFinalizationService.RunFinalizationService)({}),
            Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
            Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
            Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
            Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
            ServerSettings.layerTest({}),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;

        // 1. Legacy/unscoped revokeMcpCredential without expectedMcpInstanceId + expectedMcpCredentialId must not pass revoke flag.
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          id: "effect:detach-missing-guard",
          request: {
            type: "provider-session.detach",
            providerSessionId: oldSessionId,
            revokeMcpCredential: true,
          },
        });
        assert.isUndefined(recordedDetaches.at(-1)?.revokeMcpCredential);

        // 2. Partial guard (missing expectedMcpCredentialId) also withholds revokeMcpCredential.
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          id: "effect:detach-partial-guard",
          request: {
            type: "provider-session.detach",
            providerSessionId: oldSessionId,
            revokeMcpCredential: true,
            expectedMcpInstanceId: "inst-1",
          },
        });
        assert.isUndefined(recordedDetaches.at(-1)?.revokeMcpCredential);

        // 3. Complete identity guard forwards revokeMcpCredential + both expected fields.
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          id: "effect:detach-full-guard",
          request: {
            type: "provider-session.detach",
            providerSessionId: oldSessionId,
            revokeMcpCredential: true,
            expectedMcpCredentialId: "cred-1",
            expectedMcpInstanceId: "inst-1",
          },
        });
        assert.strictEqual(recordedDetaches.at(-1)?.revokeMcpCredential, true);
        assert.strictEqual(recordedDetaches.at(-1)?.expectedMcpCredentialId, "cred-1");
        assert.strictEqual(recordedDetaches.at(-1)?.expectedMcpInstanceId, "inst-1");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "EffectWorker terminal.cleanup revokes matched MCP credential only on non-active threads and clears deleted unbound launch fingerprints",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mcpInstanceId = yield* mcpSessions.getInstanceId();
      const targetThreadId = ThreadId.make("thread:effect-worker-term-cred");
      const unboundThreadId = ThreadId.make("thread:effect-worker-term-unbound");

      const unboundClaim = yield* mcpSessions.claimOrVerifyExternalMcp(unboundThreadId, {
        replaying: false,
        servers: [{ name: "srv-unbound", type: "http", url: "http://127.0.0.1:4199/mcp" }],
        fingerprint: "fp-unbound-deleted",
      });
      assert.strictEqual(unboundClaim.status, "claimed");
      if (unboundClaim.status === "claimed") {
        yield* mcpSessions.clearExternalMcp(unboundThreadId, unboundClaim.generation, undefined, {
          expectedInstanceId: unboundClaim.instanceId,
        });
      }
      assert.isUndefined(yield* mcpSessions.readExternalMcpBinding(unboundThreadId));

      const recordedRevokes: Array<{
        readonly threadId: ThreadId;
        readonly expectedMcpCredentialId: string;
        readonly expectedMcpInstanceId: string;
      }> = [];
      const terminalCleanups: Array<string> = [];
      const deviceCleanups: Array<string> = [];

      const makeLayer = (
        getThread: (
          threadId: ThreadId,
        ) => Effect.Effect<
          OrchestrationV2ThreadProjection["thread"],
          | ProjectionStore.ProjectionStoreReadError
          | ProjectionStore.ProjectionStoreThreadNotFoundError
        >,
      ) =>
        EffectWorker.layerExecutor.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({}),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                revokeMcpCredentialIfMatched: (input) =>
                  Effect.sync(() => {
                    recordedRevokes.push(input);
                  }),
              }),
              Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({}),
              Layer.mock(RunFinalizationService.RunFinalizationService)({}),
              Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
              Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({}),
              Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
              Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({}),
              Layer.mock(ResourceCleanupService.ResourceCleanupService)({
                cleanupTerminals: (threadId) =>
                  Effect.sync(() => {
                    terminalCleanups.push(threadId);
                  }),
                cleanupDevices: (threadId) =>
                  Effect.sync(() => {
                    deviceCleanups.push(threadId);
                  }),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThread,
              }),
              ServerSettings.layerTest(),
              Layer.succeed(McpProviderSessions.McpProviderSessions, mcpSessions),
            ),
          ),
        );

      const activeThread = {
        id: targetThreadId,
        projectId: ProjectId.make("project:term-cred"),
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadProjection["thread"];
      const archivedThread = {
        ...activeThread,
        archivedAt: now,
      } as unknown as OrchestrationV2ThreadProjection["thread"];

      // 1. Active/unarchived thread skips revokeMcpCredentialIfMatched as well as terminal/device cleanup.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          id: "effect:term-cred-active",
          commandId: CommandId.make("cmd:term-cred-active"),
          threadId: targetThreadId,
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: null,
            externalMcpInstanceId: mcpInstanceId,
            mcpCredentialId: "cred-term-1",
            mcpInstanceId,
          },
        });
      }).pipe(Effect.provide(makeLayer(() => Effect.succeed(activeThread))));
      assert.lengthOf(recordedRevokes, 0);
      assert.lengthOf(terminalCleanups, 0);
      assert.lengthOf(deviceCleanups, 0);

      // 2. Archived thread invokes revokeMcpCredentialIfMatched with exact ids and cleans up terminals/devices.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          id: "effect:term-cred-archived",
          commandId: CommandId.make("cmd:term-cred-archived"),
          threadId: targetThreadId,
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: null,
            externalMcpInstanceId: mcpInstanceId,
            mcpCredentialId: "cred-term-1",
            mcpInstanceId,
          },
        });
      }).pipe(Effect.provide(makeLayer(() => Effect.succeed(archivedThread))));
      assert.deepEqual(recordedRevokes, [
        {
          threadId: targetThreadId,
          expectedMcpCredentialId: "cred-term-1",
          expectedMcpInstanceId: mcpInstanceId,
        },
      ]);
      assert.deepEqual(terminalCleanups, [targetThreadId]);
      assert.deepEqual(deviceCleanups, [targetThreadId]);

      // 3. Deleted thread with externalMcpGeneration: null + matching instance clears unbound launch fingerprint.
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          id: "effect:term-unbound-deleted",
          commandId: CommandId.make("cmd:term-unbound-deleted"),
          threadId: unboundThreadId,
          request: {
            type: "terminal.cleanup",
            externalMcpGeneration: null,
            externalMcpInstanceId: mcpInstanceId,
          },
        });
      }).pipe(
        Effect.provide(
          makeLayer((id) =>
            Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId: id })),
          ),
        ),
      );
      assert.deepEqual(
        yield* mcpSessions.claimOrVerifyExternalMcp(unboundThreadId, {
          replaying: true,
          servers: undefined,
          fingerprint: undefined,
        }),
        { status: "none" },
      );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
);
