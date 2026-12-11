import { expect, it } from "vite-plus/test";

import {
  decodeStudioBridgeMessage,
  flowEverythingLink,
  flowEverythingVisible,
} from "./studioBridge.ts";

const origin = "http://127.0.0.1:16000";
const studio = {} as Window;
const another = {} as Window;
const valid = {
  channel: "msa:studio-bridge:v1",
  type: "step-in-thread",
  environmentId: "fixture-environment",
  threadId: "fixture-thread",
};

it("WB-30 accepts only the pinned frame, origin and exact branded thread message", () => {
  expect(
    decodeStudioBridgeMessage({ origin, source: studio, data: valid }, origin, studio),
  ).toEqual(valid);
  for (const [source, incomingOrigin, data] of [
    [another, origin, valid],
    [studio, "https://another.invalid", valid],
    [studio, origin, { ...valid, threadId: "../../settings" }],
    [studio, origin, { ...valid, extra: "no" }],
    [studio, origin, { ...valid, environmentId: null }],
    [studio, origin, { ...valid, threadId: " " }],
  ] as const)
    expect(
      decodeStudioBridgeMessage({ origin: incomingOrigin, source, data }, origin, studio),
    ).toBeUndefined();
});

it("WB-38 activates FlowEverything only at the desktop minimum width", () => {
  expect(flowEverythingVisible(390)).toBe(false);
  expect(flowEverythingVisible(767)).toBe(false);
  expect(flowEverythingVisible(768)).toBe(true);
});

it("WB-38 keeps a FlowEverything navigation outside the T3 cookie hostname", () => {
  expect(flowEverythingLink("http://127.0.0.1:5900/ui/", new URL(origin))).toBe(
    "http://localhost:5900/ui/",
  );
  expect(flowEverythingLink("http://localhost:5900/ui/", new URL("http://localhost:16000"))).toBe(
    "http://127.0.0.1:5900/ui/",
  );
  expect(flowEverythingLink("http://[::1]:5900/ui/", new URL("http://[::1]:16000"))).toBe(
    "http://localhost:5900/ui/",
  );
  expect(flowEverythingLink("http://127.0.0.1:5900/ui/", new URL("https://t3.test"))).toBe(
    "http://127.0.0.1:5900/ui/",
  );
  expect(() => flowEverythingLink("https://t3.test:5900/ui/", new URL("https://t3.test"))).toThrow(
    "separate hostname",
  );
  expect(() => flowEverythingLink(origin + "/ui/", new URL(origin))).toThrow(
    "Unsupported FlowEverything URL",
  );
});
