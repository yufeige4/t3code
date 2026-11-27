import {
  PanelPluginListResponse,
  type PanelPluginEnvironmentBoundary,
  type PanelPluginSummary,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

export interface PanelPluginsState {
  readonly plugins: ReadonlyArray<PanelPluginSummary>;
  readonly environmentBoundary: PanelPluginEnvironmentBoundary | null;
  readonly loading: boolean;
}

const EMPTY_RESULT: Omit<PanelPluginsState, "loading"> = {
  plugins: [],
  environmentBoundary: null,
};

const INITIAL_STATE: PanelPluginsState = {
  ...EMPTY_RESULT,
  loading: true,
};

const decodePanelPluginListResponse = Schema.decodeUnknownOption(PanelPluginListResponse);

function resolvePanelPluginsUrl(): string {
  try {
    return resolvePrimaryEnvironmentHttpUrl("/api/panel-plugins");
  } catch {
    return "/api/panel-plugins";
  }
}

async function fetchPanelPlugins(
  signal?: AbortSignal,
): Promise<Omit<PanelPluginsState, "loading">> {
  if (typeof globalThis.fetch !== "function") {
    return EMPTY_RESULT;
  }

  try {
    const isDesktop = typeof window !== "undefined" && window.desktopBridge !== undefined;
    const headers: Record<string, string> = {};
    let credentials: RequestCredentials = "same-origin";

    if (isDesktop) {
      credentials = "omit";
      const bearerToken = await readDesktopPrimaryBearerToken();
      if (bearerToken) {
        headers.authorization = `Bearer ${bearerToken}`;
      }
    }

    const response = await globalThis.fetch(resolvePanelPluginsUrl(), {
      method: "GET",
      credentials,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      return EMPTY_RESULT;
    }

    const payload: unknown = await response.json();
    const decoded = decodePanelPluginListResponse(payload);
    if (Option.isNone(decoded)) {
      return EMPTY_RESULT;
    }

    return {
      plugins: decoded.value.plugins,
      environmentBoundary: decoded.value.environmentBoundary,
    };
  } catch {
    return EMPTY_RESULT;
  }
}

let currentState: PanelPluginsState = INITIAL_STATE;
let loaded = false;
let inflightRequest: Promise<Omit<PanelPluginsState, "loading">> | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensurePanelPluginsLoaded(): void {
  if (loaded || inflightRequest !== null) {
    return;
  }
  inflightRequest = fetchPanelPlugins().then((result) => {
    currentState = {
      ...result,
      loading: false,
    };
    loaded = true;
    inflightRequest = null;
    notifyListeners();
    return result;
  });
}

function subscribePanelPlugins(listener: () => void): () => void {
  listeners.add(listener);
  ensurePanelPluginsLoaded();
  return () => {
    listeners.delete(listener);
  };
}

function getPanelPluginsSnapshot(): PanelPluginsState {
  return currentState;
}

export function usePanelPlugins(): PanelPluginsState {
  return useSyncExternalStore(
    subscribePanelPlugins,
    getPanelPluginsSnapshot,
    getPanelPluginsSnapshot,
  );
}
