import { createFileRoute } from "@tanstack/react-router";

import { PluginPanelPage } from "../components/panelPlugins/PluginPanelPage";

function PluginPanelRoute() {
  const { pluginId } = Route.useParams();
  return <PluginPanelPage pluginId={pluginId} />;
}

export const Route = createFileRoute("/_chat/plugins/$pluginId")({
  component: PluginPanelRoute,
});
