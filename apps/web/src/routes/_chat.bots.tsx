import { useAtomValue } from "@effect/atom-react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useTheme } from "../hooks/useTheme";
import { decodeStudioBridgeMessage, studioBridgeChannel } from "../studioBridge";

async function probeStudioSession(signal: AbortSignal): Promise<boolean> {
  const response = await fetch("/api/studio/session-probe", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  return response.ok;
}

const studioSessionProbeAtom = Atom.make(
  Effect.tryPromise({
    try: probeStudioSession,
    catch: () => "STUDIO_PROBE_UNAVAILABLE" as const,
  }),
);

function BotsPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  const frame = useRef<HTMLIFrameElement>(null);
  const probe = useAtomValue(studioSessionProbeAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize the same-origin iframe's theme and native thread navigation while it is mounted.
  useEffect(() => {
    const origin = window.location.origin;
    const sendTheme = () =>
      frame.current?.contentWindow?.postMessage(
        {
          channel: studioBridgeChannel,
          type: "theme-sync",
          theme: resolvedTheme,
        },
        origin,
      );
    const receive = (event: MessageEvent<unknown>) => {
      const message = decodeStudioBridgeMessage(
        event,
        origin,
        frame.current?.contentWindow ?? null,
      );
      if (message?.type === "ready") sendTheme();
      if (message?.type === "step-in-thread") {
        void navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: message.environmentId,
            threadId: message.threadId,
          },
        });
      }
    };
    window.addEventListener("message", receive);
    sendTheme();
    return () => window.removeEventListener("message", receive);
  }, [navigate, resolvedTheme]);

  if (AsyncResult.isSuccess(probe) && probe.value) {
    /* oxlint-disable react/iframe-missing-sandbox -- Trusted Studio scripts need the parent origin for its API, storage and thread bridge. */
    return (
      <iframe
        ref={frame}
        className="h-full min-h-0 w-full border-0"
        title={gt({ context: "open the personal agent workbench" })`Bots`}
        src="/api/studio/studio/"
        sandbox="allow-forms allow-same-origin allow-scripts"
      />
    );
    /* oxlint-enable react/iframe-missing-sandbox */
  }
  return (
    <div
      className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
      role="status"
    >
      {AsyncResult.isInitial(probe)
        ? gt`Checking your Studio session…`
        : gt`Sign in to T3 Code to open Studio.`}
    </div>
  );
}

export const Route = createFileRoute("/_chat/bots")({ component: BotsPage });
