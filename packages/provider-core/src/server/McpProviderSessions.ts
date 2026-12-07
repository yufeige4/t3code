// @effect-diagnostics nodeBuiltinImport:off -- Pure synchronous hashing keeps page matching bounded without a runtime dependency.
import * as NodeCrypto from "node:crypto";
import type { ThreadId } from "@t3tools/contracts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { stableStringify } from "@t3tools/shared/relaySigning";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";

import type { ExternalMcpServerConfig, McpProviderSessionConfig } from "./mcpSession.ts";

// Other providers may never consume these references.
const MAX_KEPT_HTML_RENDERS = 64;
const MAX_KEPT_TOOL_RESULTS = 64;
const MAX_KEPT_LAUNCH_FINGERPRINTS = 4096;
const MAX_KEPT_TOOL_RESULT_EPOCHS = MAX_KEPT_LAUNCH_FINGERPRINTS;

interface ExternalMcpBinding {
  readonly generation: number;
  readonly instanceId: string;
  readonly fingerprint: string;
  readonly servers: ReadonlyArray<ExternalMcpServerConfig>;
  readonly boundProviderSessionId?: string | undefined;
}

interface SessionState {
  readonly sessions: ReadonlyMap<ThreadId, McpProviderSessionConfig>;
  readonly nextGeneration: number;
  readonly externalBindings: ReadonlyMap<ThreadId, ExternalMcpBinding>;
  readonly launchFingerprints: ReadonlyMap<ThreadId, string>;
  readonly htmlRenders: ReadonlyMap<ThreadId, ReadonlyArray<KeptHtmlRender>>;
  readonly toolResults: ToolResultState;
}

// Antigravity truncates long HTML arguments to a marked tail of at most 8,000 characters.
const BOUNDED_TEXT_MARKER = "[Earlier output truncated]\n\n";
const KEPT_HTML_END_LENGTH = 8_000;

interface KeptHtmlRender {
  readonly path: string | undefined;
  readonly title: string;
  readonly height: number;
  readonly htmlLength: number;
  readonly htmlHash: string;
  readonly htmlEnd: string;
  readonly reference: HtmlRenderReference;
}

interface KeptToolResult {
  readonly toolName: string;
  readonly inputHash: string;
  readonly outputJson: string;
  readonly output: Record<string, unknown>;
}

interface ToolResultState {
  readonly entries: ReadonlyMap<ThreadId, ReadonlyArray<KeptToolResult>>;
  readonly epochs: ReadonlyMap<ThreadId, number>;
  readonly nextEpoch: number;
}

const hashText = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export const EMPTY_EXTERNAL_MCP_FINGERPRINT = hashText("[]");

export const hashToolInput = (input: unknown): string => {
  const normalized = Predicate.isObject(input) && !Array.isArray(input) ? input : {};
  return hashText(stableStringify(normalized));
};

export interface TurnScopeOptions {
  readonly providerSessionId?: string | undefined;
  readonly expectNoActiveSession?: boolean | undefined;
  readonly epoch?: number | undefined;
}

export type ExternalMcpClaimResult =
  | { readonly status: "claimed"; readonly generation: number; readonly instanceId: string }
  | { readonly status: "matched"; readonly generation: number; readonly instanceId: string }
  | { readonly status: "none" }
  | { readonly status: "conflict"; readonly reason: string };

export class McpProviderSessions extends Context.Service<
  McpProviderSessions,
  {
    readonly getInstanceId: () => Effect.Effect<string>;
    readonly set: (config: McpProviderSessionConfig) => Effect.Effect<void>;
    readonly read: (threadId: ThreadId) => Effect.Effect<McpProviderSessionConfig | undefined>;
    readonly clear: (threadId: ThreadId, expectedProviderSessionId?: string) => Effect.Effect<void>;
    readonly claimOrVerifyExternalMcp: (
      threadId: ThreadId,
      input: {
        readonly replaying: boolean;
        readonly servers: ReadonlyArray<ExternalMcpServerConfig> | undefined;
        readonly fingerprint: string | undefined;
      },
    ) => Effect.Effect<ExternalMcpClaimResult>;
    readonly registerExternalMcp: (
      threadId: ThreadId,
      servers: ReadonlyArray<ExternalMcpServerConfig>,
      fingerprint: string,
    ) => Effect.Effect<{ readonly generation: number; readonly instanceId: string }>;
    readonly readExternalMcp: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ExternalMcpServerConfig> | undefined>;
    readonly readExternalMcpBinding: (threadId: ThreadId) => Effect.Effect<
      | {
          readonly generation: number;
          readonly instanceId: string;
          readonly fingerprint: string;
          readonly servers: ReadonlyArray<ExternalMcpServerConfig>;
          readonly boundProviderSessionId?: string | undefined;
        }
      | undefined
    >;
    readonly peekExternalMcpBinding?: (threadId: ThreadId) => ExternalMcpBinding | undefined;
    readonly clearExternalMcp: (
      threadId: ThreadId,
      expectedGeneration: number | undefined,
      expectedProviderSessionId: string | undefined,
      options: {
        readonly expectedInstanceId: string;
        readonly forgetFingerprint?: boolean | undefined;
        readonly onlyIfUnbound?: boolean | undefined;
      },
    ) => Effect.Effect<void>;
    readonly recordHtmlRender: (
      threadId: ThreadId,
      input: {
        readonly html: string;
        readonly path?: string | undefined;
        readonly title: string;
        readonly height: number;
      },
      reference: HtmlRenderReference,
      options?: TurnScopeOptions,
    ) => Effect.Effect<boolean>;
    // A reported attachment consumes that exact page; otherwise the oldest page for a path, or a
    // unique inline match.
    readonly takeHtmlRender: (
      threadId: ThreadId,
      input: PageInput,
      reported?: HtmlRenderReference,
      options?: TurnScopeOptions,
    ) => Effect.Effect<HtmlRenderReference | undefined>;
    readonly toolResultEpoch: (threadId: ThreadId) => Effect.Effect<number>;
    readonly recordToolResult: (
      threadId: ThreadId,
      toolName: string,
      input: unknown,
      output: Record<string, unknown>,
      options?: TurnScopeOptions,
    ) => Effect.Effect<void>;
    // A reported output consumes only an exact (tool, input, output) match; input-only recovery
    // consumes a match only when all matching candidates carry the same output.
    readonly takeToolResult: (
      threadId: ThreadId,
      toolName: string,
      input: unknown,
      reported?: Record<string, unknown>,
      options?: TurnScopeOptions,
    ) => Effect.Effect<Record<string, unknown> | undefined>;
    readonly clearToolResults: (
      threadId: ThreadId,
      options?: TurnScopeOptions,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/provider-core/server/McpProviderSessions") {}

interface PageInput {
  readonly html?: unknown;
  readonly path?: unknown;
  readonly title?: unknown;
  readonly height?: unknown;
}

const matchingPageIndex = (kept: ReadonlyArray<KeptHtmlRender>, input: PageInput): number => {
  const height =
    typeof input.height === "string" && input.height.trim() !== ""
      ? Number(input.height)
      : input.height;
  const sameFrame = (page: KeptHtmlRender) => page.title === input.title && page.height === height;
  const path = input.path;
  // The handler refuses a call with both sources, so it published nothing to recover. Its decoder
  // reads null as an omitted source.
  if (path !== undefined && path !== null && input.html !== undefined && input.html !== null) {
    return -1;
  }
  if (typeof path === "string" && path.length > 0) {
    // An edited file is published again under the same path; completions arrive in publish order.
    return kept.findIndex((page) => page.path === path && sameFrame(page));
  }
  const html = input.html;
  if (typeof html !== "string" || html.length === 0) {
    return -1;
  }
  const htmlHash = hashText(html);
  const tail = html.startsWith(BOUNDED_TEXT_MARKER)
    ? html.slice(BOUNDED_TEXT_MARKER.length)
    : undefined;
  const matches = kept.flatMap((page, index) =>
    page.path === undefined &&
    sameFrame(page) &&
    (page.htmlHash === htmlHash ||
      (tail !== undefined &&
        tail.length > 0 &&
        tail.length < page.htmlLength &&
        page.htmlEnd.endsWith(tail)))
      ? [index]
      : [],
  );
  // Identical pages are interchangeable, so repeats are taken in publish order.
  if (matches.length > 1 && matches.every((index) => kept[index]!.htmlHash === htmlHash)) {
    return matches[0]!;
  }
  return matches.length === 1 ? matches[0]! : -1;
};

const matchingToolResultIndex = (
  kept: ReadonlyArray<KeptToolResult>,
  toolName: string,
  input: unknown,
  reported?: Record<string, unknown>,
): number => {
  const inputHash = hashToolInput(input);
  if (reported !== undefined) {
    const reportedJson = stableStringify(reported);
    return kept.findIndex(
      (entry) =>
        entry.toolName === toolName &&
        entry.inputHash === inputHash &&
        entry.outputJson === reportedJson,
    );
  }
  const matches = kept.flatMap((entry, index) =>
    entry.toolName === toolName && entry.inputHash === inputHash ? [index] : [],
  );
  if (matches.length === 0) return -1;
  if (matches.length === 1) return matches[0]!;
  // Identical outputs (e.g. repeated send_to_user calls) are interchangeable; differing outputs
  // (e.g. parallel identical-input delegate_task calls) stay unclaimed to avoid misattribution.
  const firstOutput = kept[matches[0]!]!.outputJson;
  return matches.every((index) => kept[index]!.outputJson === firstOutput) ? matches[0]! : -1;
};

const evictInactiveEpochs = (
  epochs: Map<ThreadId, number>,
  activeThreadIds: ReadonlySet<ThreadId>,
) => {
  let inactiveCount = 0;
  for (const id of epochs.keys()) {
    if (!activeThreadIds.has(id)) {
      inactiveCount += 1;
    }
  }
  if (inactiveCount <= MAX_KEPT_TOOL_RESULT_EPOCHS) {
    return;
  }
  for (const id of epochs.keys()) {
    if (inactiveCount <= MAX_KEPT_TOOL_RESULT_EPOCHS) {
      break;
    }
    if (!activeThreadIds.has(id)) {
      epochs.delete(id);
      inactiveCount -= 1;
    }
  }
};

const matchesTurnScope = (
  state: SessionState,
  threadId: ThreadId,
  options?: TurnScopeOptions,
): boolean => {
  const expectedProviderSessionId = options?.providerSessionId;
  const expectNoActiveSession = options?.expectNoActiveSession === true;
  const expectedEpoch = options?.epoch;
  const activeSession = state.sessions.get(threadId);
  if (expectedProviderSessionId !== undefined) {
    if (
      activeSession === undefined ||
      activeSession.providerSessionId !== expectedProviderSessionId
    ) {
      return false;
    }
  } else if (expectNoActiveSession && activeSession !== undefined) {
    return false;
  }
  if (
    expectedEpoch !== undefined &&
    (state.toolResults.epochs.get(threadId) ?? 0) !== expectedEpoch
  ) {
    return false;
  }
  return true;
};

const clearThreadToolResults = (
  state: ToolResultState,
  threadId: ThreadId,
  activeThreadIds: ReadonlySet<ThreadId>,
  options?: { readonly deleteEpoch?: boolean },
): ToolResultState => {
  const entries = new Map(state.entries);
  entries.delete(threadId);
  const epochs = new Map(state.epochs);
  if (options?.deleteEpoch) {
    epochs.delete(threadId);
    return { entries, epochs, nextEpoch: state.nextEpoch };
  }
  const epoch = state.nextEpoch;
  // Refresh insertion order before capacity eviction so active threads retain monotonic epoch guards.
  epochs.delete(threadId);
  epochs.set(threadId, epoch);
  evictInactiveEpochs(epochs, activeThreadIds);
  return { entries, epochs, nextEpoch: epoch + 1 };
};

const recordLaunchFingerprint = (
  current: ReadonlyMap<ThreadId, string>,
  threadId: ThreadId,
  fingerprint: string,
): ReadonlyMap<ThreadId, string> => {
  const next = new Map(current);
  next.delete(threadId);
  next.set(threadId, fingerprint);
  while (next.size > MAX_KEPT_LAUNCH_FINGERPRINTS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
};

const stripExternalMcpServers = (config: McpProviderSessionConfig): McpProviderSessionConfig => {
  if (config.externalMcpServers === undefined && config.externalMcpGeneration === undefined) {
    return config;
  }
  const {
    externalMcpServers: _externalMcpServers,
    externalMcpGeneration: _externalMcpGeneration,
    ...rest
  } = config;
  return rest;
};

const make = Effect.gen(function* () {
  const instanceId = NodeCrypto.randomUUID();
  const initialState: SessionState = {
    sessions: new Map<ThreadId, McpProviderSessionConfig>(),
    nextGeneration: 0,
    externalBindings: new Map<ThreadId, ExternalMcpBinding>(),
    launchFingerprints: new Map<ThreadId, string>(),
    htmlRenders: new Map<ThreadId, ReadonlyArray<KeptHtmlRender>>(),
    toolResults: {
      entries: new Map(),
      epochs: new Map(),
      nextEpoch: 1,
    },
  };
  let latestState: SessionState = initialState;
  const stateRef = yield* Ref.make<SessionState>(initialState);
  const updateState = (f: (state: SessionState) => SessionState) =>
    Ref.update(stateRef, (state) => {
      const next = f(state);
      latestState = next;
      return next;
    });
  const modifyState = <A>(f: (state: SessionState) => readonly [A, SessionState]) =>
    Ref.modify(stateRef, (state) => {
      const result = f(state);
      latestState = result[1];
      return result;
    });
  return McpProviderSessions.of({
    getInstanceId: Effect.fn("McpProviderSessions.getInstanceId")(function* () {
      return yield* Effect.succeed(instanceId);
    }),
    set: Effect.fn("McpProviderSessions.set")(function (config) {
      return updateState((state) => {
        const prevSession = state.sessions.get(config.threadId);
        const replaced =
          prevSession !== undefined && prevSession.providerSessionId !== config.providerSessionId;
        const binding = state.externalBindings.get(config.threadId);
        const nextExternalBindings = new Map(state.externalBindings);
        let effectiveConfig = stripExternalMcpServers(config);

        if (config.externalMcpServers !== undefined) {
          effectiveConfig = config;
        } else if (binding !== undefined) {
          const boundToSame = binding.boundProviderSessionId === config.providerSessionId;
          const unboundForNewSession =
            binding.boundProviderSessionId === undefined &&
            (!replaced || config.providerSessionId !== prevSession.providerSessionId);
          if (boundToSame || unboundForNewSession) {
            nextExternalBindings.set(config.threadId, {
              ...binding,
              boundProviderSessionId: config.providerSessionId,
            });
            if (binding.servers.length > 0) {
              effectiveConfig = {
                ...effectiveConfig,
                externalMcpServers: binding.servers,
                externalMcpGeneration: binding.generation,
              };
            }
          } else {
            // Generation-bound replacement or stale binding from session A must never bleed into session B.
            nextExternalBindings.delete(config.threadId);
          }
        }

        const nextSessions = new Map(state.sessions);
        nextSessions.set(config.threadId, effectiveConfig);
        const activeThreadIds = new Set(nextSessions.keys());
        let nextHtmlRenders = state.htmlRenders;
        let nextToolResults = state.toolResults;
        if (replaced) {
          if (nextHtmlRenders.has(config.threadId)) {
            const updatedHtmlRenders = new Map(nextHtmlRenders);
            updatedHtmlRenders.delete(config.threadId);
            nextHtmlRenders = updatedHtmlRenders;
          }
          nextToolResults = clearThreadToolResults(
            nextToolResults,
            config.threadId,
            activeThreadIds,
          );
        } else if (!nextToolResults.epochs.has(config.threadId)) {
          const epoch = nextToolResults.nextEpoch;
          const epochs = new Map(nextToolResults.epochs);
          epochs.set(config.threadId, epoch);
          evictInactiveEpochs(epochs, activeThreadIds);
          nextToolResults = { ...nextToolResults, epochs, nextEpoch: epoch + 1 };
        }
        return {
          sessions: nextSessions,
          nextGeneration: state.nextGeneration,
          externalBindings: nextExternalBindings,
          launchFingerprints: state.launchFingerprints,
          htmlRenders: nextHtmlRenders,
          toolResults: nextToolResults,
        } satisfies SessionState;
      });
    }),
    read: Effect.fn("McpProviderSessions.read")(function* (threadId) {
      return (yield* Ref.get(stateRef)).sessions.get(threadId);
    }),
    clear: Effect.fn("McpProviderSessions.clear")(function (threadId, expectedProviderSessionId) {
      return updateState((state) => {
        const existingSession = state.sessions.get(threadId);
        const existingBinding = state.externalBindings.get(threadId);
        const shouldClearSession =
          existingSession !== undefined &&
          (expectedProviderSessionId === undefined ||
            existingSession.providerSessionId === expectedProviderSessionId);
        const shouldClearBinding =
          existingBinding !== undefined &&
          (expectedProviderSessionId === undefined ||
            existingBinding.boundProviderSessionId === expectedProviderSessionId);
        if (!shouldClearSession && !shouldClearBinding) {
          return state;
        }
        const nextSessions = new Map(state.sessions);
        if (shouldClearSession) {
          nextSessions.delete(threadId);
        }
        const nextBindings = new Map(state.externalBindings);
        if (shouldClearBinding) {
          nextBindings.delete(threadId);
        }
        const shouldClearTurnArtifacts =
          shouldClearSession || expectedProviderSessionId === undefined;
        let nextHtmlRenders = state.htmlRenders;
        let nextToolResults = state.toolResults;
        if (shouldClearTurnArtifacts) {
          if (nextHtmlRenders.has(threadId)) {
            const updatedHtmlRenders = new Map(nextHtmlRenders);
            updatedHtmlRenders.delete(threadId);
            nextHtmlRenders = updatedHtmlRenders;
          }
          nextToolResults = clearThreadToolResults(
            nextToolResults,
            threadId,
            new Set(nextSessions.keys()),
            { deleteEpoch: true },
          );
        }
        return {
          sessions: nextSessions,
          nextGeneration: state.nextGeneration,
          externalBindings: nextBindings,
          launchFingerprints: state.launchFingerprints,
          htmlRenders: nextHtmlRenders,
          toolResults: nextToolResults,
        } satisfies SessionState;
      });
    }),
    claimOrVerifyExternalMcp: Effect.fn("McpProviderSessions.claimOrVerifyExternalMcp")(
      function* (threadId, input): Effect.fn.Return<ExternalMcpClaimResult> {
        return yield* modifyState((state): readonly [ExternalMcpClaimResult, SessionState] => {
          const hasServers =
            input.servers !== undefined &&
            input.servers.length > 0 &&
            input.fingerprint !== undefined;
          const effectiveFingerprint = hasServers
            ? input.fingerprint!
            : EMPTY_EXTERNAL_MCP_FINGERPRINT;
          const effectiveServers = hasServers ? input.servers! : [];
          const existing = state.externalBindings.get(threadId);
          if (existing !== undefined) {
            if (existing.fingerprint === effectiveFingerprint) {
              return [
                {
                  status: "matched" as const,
                  generation: existing.generation,
                  instanceId: existing.instanceId,
                },
                state,
              ] as const;
            }
            return [
              {
                status: "conflict" as const,
                reason: "A launch retry must use the original mcpServers payload.",
              },
              state,
            ] as const;
          }
          if (input.replaying) {
            const rememberedFingerprint = state.launchFingerprints.get(threadId);
            if (rememberedFingerprint !== undefined) {
              if (rememberedFingerprint === effectiveFingerprint) {
                return [{ status: "matched" as const, generation: 0, instanceId }, state] as const;
              }
              return [
                {
                  status: "conflict" as const,
                  reason: "A launch retry must use the original mcpServers payload.",
                },
                state,
              ] as const;
            }
            if (hasServers) {
              return [
                {
                  status: "conflict" as const,
                  reason:
                    "Cannot attach external mcpServers when replaying an existing thread launch.",
                },
                state,
              ] as const;
            }
            return [{ status: "none" as const }, state] as const;
          }
          const nextGen = state.nextGeneration + 1;
          const existingSession = state.sessions.get(threadId);
          const nextBinding: ExternalMcpBinding = {
            generation: nextGen,
            instanceId,
            fingerprint: effectiveFingerprint,
            servers: effectiveServers,
            ...(existingSession === undefined
              ? {}
              : { boundProviderSessionId: existingSession.providerSessionId }),
          };
          const nextBindings = new Map(state.externalBindings);
          nextBindings.set(threadId, nextBinding);
          const nextSessions = new Map(state.sessions);
          if (existingSession !== undefined && effectiveServers.length > 0) {
            nextSessions.set(threadId, {
              ...existingSession,
              externalMcpServers: effectiveServers,
              externalMcpGeneration: nextGen,
            });
          }
          const nextLaunchFingerprints = hasServers
            ? recordLaunchFingerprint(state.launchFingerprints, threadId, effectiveFingerprint)
            : state.launchFingerprints;
          return [
            { status: "claimed" as const, generation: nextGen, instanceId },
            {
              ...state,
              sessions: nextSessions,
              nextGeneration: nextGen,
              externalBindings: nextBindings,
              launchFingerprints: nextLaunchFingerprints,
            } satisfies SessionState,
          ] as const;
        });
      },
    ),
    registerExternalMcp: Effect.fn("McpProviderSessions.registerExternalMcp")(
      function (threadId, servers, fingerprint) {
        return modifyState((state) => {
          const nextGen = state.nextGeneration + 1;
          const existingSession = state.sessions.get(threadId);
          const nextBindings = new Map(state.externalBindings);
          nextBindings.set(threadId, {
            generation: nextGen,
            instanceId,
            fingerprint,
            servers,
            ...(existingSession === undefined
              ? {}
              : { boundProviderSessionId: existingSession.providerSessionId }),
          });
          const nextSessions = new Map(state.sessions);
          if (existingSession !== undefined) {
            nextSessions.set(threadId, {
              ...existingSession,
              externalMcpServers: servers,
              externalMcpGeneration: nextGen,
            });
          }
          const nextLaunchFingerprints =
            servers.length > 0
              ? recordLaunchFingerprint(state.launchFingerprints, threadId, fingerprint)
              : state.launchFingerprints;
          return [
            { generation: nextGen, instanceId },
            {
              ...state,
              sessions: nextSessions,
              nextGeneration: nextGen,
              externalBindings: nextBindings,
              launchFingerprints: nextLaunchFingerprints,
            } satisfies SessionState,
          ] as const;
        });
      },
    ),
    readExternalMcp: Effect.fn("McpProviderSessions.readExternalMcp")(function (threadId) {
      return Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const servers = state.externalBindings.get(threadId)?.servers;
          return servers !== undefined && servers.length > 0 ? servers : undefined;
        }),
      );
    }),
    readExternalMcpBinding: Effect.fn("McpProviderSessions.readExternalMcpBinding")(
      function (threadId) {
        return Ref.get(stateRef).pipe(Effect.map((state) => state.externalBindings.get(threadId)));
      },
    ),
    peekExternalMcpBinding: (threadId) => latestState.externalBindings.get(threadId),
    clearExternalMcp: Effect.fn("McpProviderSessions.clearExternalMcp")(
      function (threadId, expectedGeneration, expectedProviderSessionId, options) {
        return modifyState((state) => {
          if (options.expectedInstanceId !== instanceId) {
            return [undefined, state] as const;
          }
          const current = state.externalBindings.get(threadId);
          if (options.onlyIfUnbound === true && current !== undefined) {
            return [undefined, state] as const;
          }
          const bindingMatched =
            current !== undefined &&
            (expectedGeneration === undefined || current.generation === expectedGeneration) &&
            (expectedProviderSessionId === undefined ||
              current.boundProviderSessionId === expectedProviderSessionId);
          if (current !== undefined && !bindingMatched) {
            return [undefined, state] as const;
          }
          const shouldForgetFingerprint =
            options.forgetFingerprint === true && state.launchFingerprints.has(threadId);
          if (current === undefined && !shouldForgetFingerprint) {
            return [undefined, state] as const;
          }
          const nextBindings = new Map(state.externalBindings);
          if (current !== undefined) {
            nextBindings.delete(threadId);
          }
          const nextSessions = new Map(state.sessions);
          const existingSession = nextSessions.get(threadId);
          if (current !== undefined && existingSession !== undefined) {
            nextSessions.set(threadId, stripExternalMcpServers(existingSession));
          }
          const nextLaunchFingerprints = shouldForgetFingerprint
            ? (() => {
                const updated = new Map(state.launchFingerprints);
                updated.delete(threadId);
                return updated;
              })()
            : state.launchFingerprints;
          return [
            undefined,
            {
              ...state,
              sessions: nextSessions,
              nextGeneration: state.nextGeneration,
              externalBindings: nextBindings,
              launchFingerprints: nextLaunchFingerprints,
            } satisfies SessionState,
          ] as const;
        });
      },
    ),
    recordHtmlRender: Effect.fn("McpProviderSessions.recordHtmlRender")(
      function (threadId, input, reference, options) {
        return modifyState((state) => {
          if (!matchesTurnScope(state, threadId, options)) {
            return [false, state] as const;
          }
          return [
            true,
            {
              ...state,
              htmlRenders: new Map(state.htmlRenders).set(
                threadId,
                [
                  ...(state.htmlRenders.get(threadId) ?? []),
                  {
                    path: input.path,
                    title: input.title,
                    height: input.height,
                    htmlLength: input.html.length,
                    htmlHash: hashText(input.html),
                    // Copy the tail so its backing storage cannot retain the entire HTML string.
                    htmlEnd: Buffer.from(
                      input.html.slice(-KEPT_HTML_END_LENGTH),
                      "utf16le",
                    ).toString("utf16le"),
                    reference,
                  },
                ].slice(-MAX_KEPT_HTML_RENDERS),
              ),
            } satisfies SessionState,
          ] as const;
        });
      },
    ),
    takeHtmlRender: Effect.fn("McpProviderSessions.takeHtmlRender")(
      function (threadId, input, reported, options) {
        return modifyState((state) => {
          if (!matchesTurnScope(state, threadId, options)) {
            return [undefined, state];
          }
          const kept = state.htmlRenders.get(threadId) ?? [];
          const index =
            reported === undefined
              ? matchingPageIndex(kept, input)
              : kept.findIndex((page) => page.reference.attachmentId === reported.attachmentId);
          if (index === -1) {
            return [undefined, state];
          }
          const rest = kept.filter((_, keptIndex) => keptIndex !== index);
          const next = new Map(state.htmlRenders);
          if (rest.length === 0) {
            next.delete(threadId);
          } else {
            next.set(threadId, rest);
          }
          return [kept[index]!.reference, { ...state, htmlRenders: next }];
        });
      },
    ),
    toolResultEpoch: Effect.fn("McpProviderSessions.toolResultEpoch")(function (threadId) {
      return Ref.get(stateRef).pipe(
        Effect.map((state) => state.toolResults.epochs.get(threadId) ?? 0),
      );
    }),
    recordToolResult: Effect.fn("McpProviderSessions.recordToolResult")(
      function (threadId, toolName, input, output, options) {
        const canonicalTool = resolveT3McpToolId(toolName) ?? toolName;
        const entry: KeptToolResult = {
          toolName: canonicalTool,
          inputHash: hashToolInput(input),
          outputJson: stableStringify(output),
          output,
        };
        return updateState((state) => {
          if (!matchesTurnScope(state, threadId, options)) {
            return state;
          }
          const entries = new Map(state.toolResults.entries);
          entries.set(
            threadId,
            [...(entries.get(threadId) ?? []), entry].slice(-MAX_KEPT_TOOL_RESULTS),
          );
          return {
            ...state,
            toolResults: { ...state.toolResults, entries },
          };
        });
      },
    ),
    takeToolResult: Effect.fn("McpProviderSessions.takeToolResult")(
      function (threadId, toolName, input, reported, options) {
        const canonicalTool = resolveT3McpToolId(toolName) ?? toolName;
        return modifyState((state) => {
          if (!matchesTurnScope(state, threadId, options)) {
            return [undefined, state];
          }
          const kept = state.toolResults.entries.get(threadId) ?? [];
          const index = matchingToolResultIndex(kept, canonicalTool, input, reported);
          if (index === -1) {
            return [undefined, state];
          }
          const rest = kept.filter((_, keptIndex) => keptIndex !== index);
          const entries = new Map(state.toolResults.entries);
          if (rest.length === 0) {
            entries.delete(threadId);
          } else {
            entries.set(threadId, rest);
          }
          return [
            kept[index]!.output,
            { ...state, toolResults: { ...state.toolResults, entries } },
          ];
        });
      },
    ),
    clearToolResults: Effect.fn("McpProviderSessions.clearToolResults")(
      function (threadId, options) {
        return updateState((state) => {
          if (!matchesTurnScope(state, threadId, options)) {
            return state;
          }
          const htmlRenders = new Map(state.htmlRenders);
          htmlRenders.delete(threadId);
          return {
            ...state,
            htmlRenders,
            toolResults: clearThreadToolResults(
              state.toolResults,
              threadId,
              new Set(state.sessions.keys()),
            ),
          };
        });
      },
    ),
  });
});

export const layer = Layer.effect(McpProviderSessions, make);
