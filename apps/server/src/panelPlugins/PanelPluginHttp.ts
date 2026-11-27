import {
  AuthOrchestrationReadScope,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  type PanelPluginEnvironmentBoundary,
  type PanelPluginListResponse,
  type PanelPluginPeerLinkBoundary,
  type PanelPluginSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest } from "../auth/http.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PanelPluginRegistry from "./PanelPluginRegistry.ts";

function toPluginSummary(plugin: PanelPluginRegistry.DiscoveredPanelPlugin): PanelPluginSummary {
  const { manifest, origin } = plugin;
  return {
    id: manifest.id,
    version: manifest.version,
    title: manifest.title,
    ...(manifest.icon !== undefined ? { icon: manifest.icon } : {}),
    slots: manifest.slots,
    capabilities: manifest.capabilities,
    origin,
    entryUrl: `/api/panel-plugins/${manifest.id}/entry`,
    proxyBaseUrl:
      manifest.capabilities.includes("api.proxy") && manifest.entry.type === "proxy"
        ? `/api/panel-plugins/${manifest.id}/proxy`
        : null,
  };
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "panelPlugins",
  Effect.fnUntraced(function* (handlers) {
    const registry = yield* PanelPluginRegistry.PanelPluginRegistry;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const peerLinks = yield* PeerLinks.PeerLinks;

    return handlers.handle(
      "list",
      Effect.fn("environment.panelPlugins.list")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        const principal = yield* EnvironmentAuthenticatedPrincipal;
        if (!principal.scopes.has(AuthOrchestrationReadScope)) {
          return yield* new EnvironmentHttpForbiddenError({
            message: `Missing required scope: ${AuthOrchestrationReadScope}`,
          });
        }

        const discovered = yield* registry.list();
        const descriptor = yield* serverEnvironment.getDescriptor;
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.tapError((cause) =>
            Effect.logError("Failed to read server settings for panel plugin boundary", { cause }),
          ),
          Effect.mapError(
            () =>
              new EnvironmentHttpInternalServerError({
                message: "Failed to read server settings.",
              }),
          ),
        );

        const linkedEnvironmentsEnabled = settings.linkedEnvironmentsEnabled;
        let links: ReadonlyArray<PanelPluginPeerLinkBoundary> = [];
        if (linkedEnvironmentsEnabled) {
          const peerLinkSummaries = yield* peerLinks.list.pipe(
            Effect.tapError((cause) =>
              Effect.logError("Failed to read peer links for panel plugin boundary", { cause }),
            ),
            Effect.mapError(
              () =>
                new EnvironmentHttpInternalServerError({
                  message: "Failed to read linked environments.",
                }),
            ),
          );
          links = peerLinkSummaries.map((link) => ({
            environmentId: link.environmentId,
            label: link.label,
            status: link.status,
            access: link.access,
          }));
        }

        const environmentBoundary: PanelPluginEnvironmentBoundary = {
          localEnvironmentId: descriptor.environmentId,
          linkedEnvironmentsEnabled,
          links,
        };

        return {
          plugins: discovered.map(toPluginSummary),
          environmentBoundary,
        } satisfies PanelPluginListResponse;
      }),
    );
  }),
);
