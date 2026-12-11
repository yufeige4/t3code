import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const studioBridgeChannel = "msa:studio-bridge:v1";
const safeId = /^(?=.{1,256}$)(?:[A-Za-z0-9_.:-]|%[0-9A-Fa-f]{2})+$/u;
const environmentId = Schema.decodeUnknownOption(EnvironmentId);
const threadId = Schema.decodeUnknownOption(ThreadId);

export function decodeStudioBridgeMessage(
  event: Pick<MessageEvent<unknown>, "origin" | "source" | "data">,
  origin: string,
  studio: Window | null,
) {
  if (
    !studio ||
    event.origin !== origin ||
    event.source !== studio ||
    typeof event.data !== "object" ||
    event.data === null
  ) {
    return undefined;
  }
  const data = event.data as Record<string, unknown>;
  if (data.channel !== studioBridgeChannel) return undefined;
  if (data.type === "ready" && Object.keys(data).length === 2) {
    return { channel: studioBridgeChannel, type: "ready" as const };
  }
  if (
    data.type !== "step-in-thread" ||
    Object.keys(data).length !== 4 ||
    typeof data.environmentId !== "string" ||
    typeof data.threadId !== "string" ||
    !safeId.test(data.environmentId) ||
    !safeId.test(data.threadId)
  )
    return undefined;
  const environment = environmentId(data.environmentId);
  const thread = threadId(data.threadId);
  if (Option.isNone(environment) || Option.isNone(thread)) return undefined;
  return {
    channel: studioBridgeChannel,
    type: "step-in-thread" as const,
    environmentId: environment.value,
    threadId: thread.value,
  };
}

export function flowEverythingVisible(width: number): boolean {
  return width >= 768;
}

export function flowEverythingLink(value: string, t3Location: URL): string {
  const target = new URL(value);
  if (
    (target.protocol !== "http:" && target.protocol !== "https:") ||
    target.username ||
    target.password ||
    target.origin === t3Location.origin
  ) {
    throw new Error("Unsupported FlowEverything URL");
  }
  if (target.hostname === t3Location.hostname) {
    // HTTP cookies are shared across ports on a hostname. The local daemon accepts these aliases.
    if (target.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(target.hostname)) {
      target.hostname = "localhost";
    } else if (target.protocol === "http:" && target.hostname === "localhost") {
      target.hostname = "127.0.0.1";
    } else {
      throw new Error("FlowEverything requires a separate hostname");
    }
  }
  return target.href;
}
