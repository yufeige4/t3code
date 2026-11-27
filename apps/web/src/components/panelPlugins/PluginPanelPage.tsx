import { useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { PuzzleIcon } from "lucide-react";

import { isElectron } from "~/env";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { PluginPanelHost } from "./PluginPanelHost";
import { usePanelPlugins } from "./usePanelPlugins";

export function PluginPanelPage({ pluginId }: { readonly pluginId: string }) {
  const navigate = useNavigate();
  const { plugins, environmentBoundary, loading } = usePanelPlugins();

  const plugin = plugins.find((entry) => entry.id === pluginId) ?? null;

  const handleOpenThread = (environmentId: string, threadId: string) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  };

  return (
    <SidebarInset className="flex h-dvh min-h-0 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border/60">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <PuzzleIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{plugin?.title ?? pluginId}</span>
        </div>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1 flex-col">
        {loading ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            <T>Loading plugin…</T>
          </div>
        ) : plugin && environmentBoundary ? (
          <PluginPanelHost
            plugin={plugin}
            environmentBoundary={environmentBoundary}
            slot="sidebar"
            activeEnvironmentId={environmentBoundary.localEnvironmentId}
            onOpenThread={handleOpenThread}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <PuzzleIcon className="size-6 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">
              <T>Plugin not found</T>
            </p>
            <p className="max-w-sm text-xs text-muted-foreground">
              <T>
                The requested panel plugin (<Var>{pluginId}</Var>) is not available on this server.
              </T>
            </p>
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
