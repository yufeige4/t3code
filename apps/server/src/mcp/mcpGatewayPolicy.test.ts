import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName, ProjectId } from "@t3tools/contracts";
import { parseStudioUpstream } from "../studioProxyRoute.ts";

import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpGatewayEnabled: true,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

it("WB-26 keeps management-off Studio routes only while exact settings still allow them", () => {
  const studio = {
    name: McpServerName.make("studio-core"),
    transport: {
      type: "http" as const,
      url: "http://127.0.0.1:4000/v1/mcp",
      headers: [
        { name: "X-Studio-Managed-By", value: "personal-agent-studio", sensitive: false },
        { name: "X-Studio-Agent-Id", value: "aihot-curator", sensitive: false },
      ],
    },
  };
  const project = ProjectId.make("fixture-project");
  const thread = { projectId: project };
  const config = parseStudioUpstream("http://127.0.0.1:4000");
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpGatewayEnabled: false,
    projectSettingsOverrides: {
      [project]: { mcpServers: { [studio.name]: { enabled: true, transport: studio.transport } } },
    },
  };
  assert.isTrue(gatewayStillAllows(settings, thread, studio, config));
  assert.isFalse(
    gatewayStillAllows(settings, thread, studio, parseStudioUpstream("http://127.0.0.1:4001")),
  );
  assert.isFalse(
    gatewayStillAllows({ ...settings, projectSettingsOverrides: {} }, thread, studio, config),
  );
  assert.isFalse(
    gatewayStillAllows(
      settings,
      thread,
      { ...studio, transport: { ...studio.transport, headers: [] } },
      config,
    ),
  );
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});
