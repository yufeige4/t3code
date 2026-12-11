import { useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { Button } from "../components/ui/button";
import { flowEverythingLink, flowEverythingVisible } from "../studioBridge";

function subscribeDesktop(change: () => void) {
  const query = window.matchMedia("(min-width: 768px)");
  query.addEventListener("change", change);
  return () => query.removeEventListener("change", change);
}

async function readFlowEverythingLocation(signal: AbortSignal): Promise<string> {
  const response = await fetch("/api/studio/shell-config", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error("FlowEverything configuration unavailable");
  const data: unknown = await response.json();
  if (
    typeof data !== "object" ||
    data === null ||
    !("valid" in data) ||
    data.valid !== true ||
    !("url" in data) ||
    typeof data.url !== "string"
  )
    throw new Error("FlowEverything configuration invalid");
  return flowEverythingLink(data.url, new URL(window.location.href));
}

const flowEverythingLocationAtom = Atom.make(
  Effect.tryPromise({
    try: readFlowEverythingLocation,
    catch: () => "FLOWEVERYTHING_UNAVAILABLE" as const,
  }),
);

function FlowEverythingStatus({ children }: { readonly children: ReactNode }) {
  return (
    <div
      className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
      role="status"
    >
      {children}
    </div>
  );
}

function FlowEverythingDesktop() {
  const gt = useGT();
  const location = useAtomValue(flowEverythingLocationAtom);
  if (AsyncResult.isSuccess(location)) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Button render={<a href={location.value} rel="noreferrer" />}>
          {gt`Open FlowEverything`}
        </Button>
      </div>
    );
  }
  return (
    <FlowEverythingStatus>
      {AsyncResult.isInitial(location)
        ? gt`Loading FlowEverything…`
        : gt`FlowEverything is unavailable.`}
    </FlowEverythingStatus>
  );
}

function FlowEverythingPage() {
  const gt = useGT();
  const desktop = useSyncExternalStore(
    subscribeDesktop,
    () => flowEverythingVisible(window.innerWidth),
    () => false,
  );
  return desktop ? (
    <FlowEverythingDesktop />
  ) : (
    <FlowEverythingStatus>{gt`Open FlowEverything on the desktop.`}</FlowEverythingStatus>
  );
}

export const Route = createFileRoute("/_chat/floweverything")({ component: FlowEverythingPage });
