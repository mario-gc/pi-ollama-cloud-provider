/**
 * Interactive TUI menu for the /ollama-cloud command.
 *
 * Uses SettingsList from @earendil-works/pi-tui for native pi menu behavior.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  type Component,
  type SettingItem,
  SettingsList,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { discoverModels, OLLAMA_BASE, abortActiveBackgroundDiscovery } from "./discovery.ts";
import { getCacheInfo, type ModelSource } from "./cache.ts";
import { isOffline } from "./offline.ts";

let activeRefreshController: AbortController | null = null;
let activeRefreshClearWorking: (() => void) | null = null;

export function abortActiveMenuRefresh(): void {
  const controller = activeRefreshController;
  const clearWorking = activeRefreshClearWorking;
  activeRefreshController = null;
  activeRefreshClearWorking = null;
  controller?.abort();
  clearWorking?.();
}

// --- Status submenu ---

function buildStatusSubmenu(
  settingsTheme: ReturnType<typeof getSettingsListTheme>,
  done: () => void,
): Component {
  const offline = isOffline();
  const cacheInfo = getCacheInfo();
  const modelCount = cacheInfo.modelCount;
  const sources = cacheInfo.sources;

  const sourceLabels: Record<ModelSource, string> = {
    ollama: "Ollama API",
    modelsdev: "models.dev",
    inference: "inference",
  };

  const sourceItems: SettingItem[] = Object.entries(sources)
    .filter(([, count]) => count > 0)
    .map(([key, count]) => ({
      id: `src_${key}`,
      label: sourceLabels[key as ModelSource],
      currentValue: String(count),
      values: [String(count)],
      description: `${count} model${count > 1 ? "s" : ""} sourced from ${sourceLabels[key as ModelSource]}`,
    }));

  const items: SettingItem[] = [
    {
      id: "mode",
      label: "Mode",
      currentValue: offline ? "Offline" : "Online",
      values: [offline ? "offline" : "online"],
      description: offline
        ? "PI_OFFLINE is set — no network calls; using cached data only"
        : "Online — normal operation with live API calls",
    },
    {
      id: "models",
      label: "Registered Models",
      currentValue: String(modelCount),
      values: [String(modelCount)],
      description: `Total models registered from Ollama Cloud API`,
    },
    ...sourceItems,
    {
      id: "endpoint",
      label: "API Endpoint",
      currentValue: OLLAMA_BASE,
      values: [OLLAMA_BASE],
      description: "Ollama Cloud API base URL",
    },
    {
      id: "cache",
      label: "Cache",
      currentValue: cacheInfo.exists ? `Age: ${cacheInfo.age}` : "Not found",
      values: [cacheInfo.exists ? "hit" : "miss"],
      description: cacheInfo.exists
        ? `Cached ${cacheInfo.modelCount} models, ${cacheInfo.size}`
        : "No cache file — models fetched fresh",
    },
    {
      id: "ttl",
      label: "Cache TTL",
      currentValue: "1 hour",
      values: ["1 hour"],
      description: "Cache expires after 1 hour from last refresh",
    },
  ];

  return new SettingsList(
    items,
    Math.min(items.length + 2, 10),
    settingsTheme,
    () => {},
    done,
  );
}

// --- Refresh submenu ---

function buildRefreshSubmenu(
  pi: ExtensionAPI,
  settingsTheme: ReturnType<typeof getSettingsListTheme>,
  notify: ExtensionCommandContext["ui"]["notify"],
  setWorkingMessage: ExtensionCommandContext["ui"]["setWorkingMessage"],
  subDone: () => void,
  onRefreshSettled: () => void,
): Component {
  const items: SettingItem[] = [
    {
      id: "ollama",
      label: "From Ollama API",
      currentValue: "→",
      values: ["→"],
      description: "Fetch /v1/models and /api/show for all models",
    },
    {
      id: "modelsdev",
      label: "From models.dev",
      currentValue: "→",
      values: ["→"],
      description: "Force a live models.dev fetch, bypassing /api/show; keeps existing data on failure",
    },
  ];

  let closed = false;

  const safeNotify = (message: string, type: "info" | "warning" | "error") => {
    try { notify(message, type); } catch { /* ignore UI notify failures */ }
  };
  const safeSetWorkingMessage = (message?: string) => {
    try { setWorkingMessage(message); } catch { /* ignore UI working-message failures */ }
  };
  const clearOwnWorkingMessage = () => safeSetWorkingMessage();

  const handleCancel = () => {
    closed = true;
    abortActiveMenuRefresh();
    subDone();
  };

  return new SettingsList(
    items,
    4,
    settingsTheme,
    async (id) => {
      let controller: AbortController | null = null;
      try {
        if (isOffline()) {
          safeNotify("Cannot refresh: offline mode", "error");
          return;
        }
        if (activeRefreshController !== null) {
          safeNotify("Refresh already in progress", "info");
          return;
        }

        controller = new AbortController();
        activeRefreshController = controller;
        activeRefreshClearWorking = clearOwnWorkingMessage;
        safeSetWorkingMessage("Refreshing Ollama Cloud models...");

        const mode = id === "modelsdev" ? "modelsdev" : "ollama";
        abortActiveBackgroundDiscovery();
        const result = await discoverModels(pi, { force: true, mode, signal: controller.signal });
        if (closed || controller.signal.aborted) return;

        subDone();
        onRefreshSettled();
        if (result.error) {
          safeNotify(`Refresh failed: ${result.error}`, "error");
        } else {
          const sourceSummary = Object.entries(result.sources)
            .filter(([, count]) => count > 0)
            .map(([key, count]) => `${count} ${key}`)
            .join(", ");
          safeNotify(`Registered ${result.count} models (${sourceSummary})`, "info");
        }
      } catch (err) {
        if (controller && !closed && !controller.signal.aborted) {
          subDone();
          onRefreshSettled();
          safeNotify(`Refresh failed: ${err instanceof Error ? err.message : "Unknown error"}`, "error");
        }
      } finally {
        if (controller && activeRefreshController === controller) {
          activeRefreshController = null;
          activeRefreshClearWorking = null;
          safeSetWorkingMessage();
        }
      }
    },
    handleCancel,
  );
}

// --- Main menu ---

function buildCacheInfoFields(
  offline: boolean,
): Pick<SettingItem, "currentValue" | "values" | "description"> {
  const cacheInfo = getCacheInfo();
  return {
    currentValue: cacheInfo.exists ? `${cacheInfo.age} ago` : (offline ? "Not cached" : "Empty"),
    values: [cacheInfo.exists ? "hit" : "miss"],
    description: offline
      ? (cacheInfo.exists
          ? "Offline mode — using cached data regardless of TTL"
          : "Offline mode — no cached data available; models may not load")
      : (cacheInfo.exists
          ? `${cacheInfo.modelCount} models cached, ${cacheInfo.size}`
          : "No cache — will fetch fresh on next discovery"),
  };
}

export function buildMainMenu(
  pi: ExtensionAPI,
  tuiTheme: Theme,
  settingsTheme: ReturnType<typeof getSettingsListTheme>,
  notify: ExtensionCommandContext["ui"]["notify"],
  setWorkingMessage: ExtensionCommandContext["ui"]["setWorkingMessage"],
  done: () => void,
): Component {
  const offline = isOffline();

  const refreshItem: SettingItem = offline
    ? {
        id: "refresh",
        label: "Refresh Models",
        currentValue: "Unavailable",
        values: ["unavailable"],
        description: "Offline mode — network calls are disabled",
      }
    : {
        id: "refresh",
        label: "Refresh Models",
        currentValue: "submenu",
        description: "Update model list from Ollama API or models.dev",
        submenu: (_currentValue, subDone) =>
          buildRefreshSubmenu(pi, settingsTheme, notify, setWorkingMessage, subDone, onRefreshSettled),
      };

  const cacheItem: SettingItem = {
    id: "cache_info",
    label: "Cache Info",
    ...buildCacheInfoFields(offline),
  };

  const items: SettingItem[] = [
    refreshItem,
    {
      id: "status",
      label: "Status",
      currentValue: "submenu",
      description: "View connection info, source breakdown, and cache status",
      submenu: (_currentValue, subDone) =>
        buildStatusSubmenu(settingsTheme, subDone),
    },
    cacheItem,
  ];

  const container = new Container();
  container.addChild(
    new (class {
      render(_width: number) {
        const title = offline ? tuiTheme.fg("accent", tuiTheme.bold("Ollama Cloud (offline)")) : tuiTheme.fg("accent", tuiTheme.bold("Ollama Cloud"));
        return [title, ""];
      }
      invalidate() {}
    })(),
  );

  const currentList = new SettingsList(
    items,
    Math.min(items.length + 2, 8),
    settingsTheme,
    () => {},
    done,
  );
  container.addChild(currentList);

  function onRefreshSettled(): void {
    const fresh = buildCacheInfoFields(isOffline());
    cacheItem.currentValue = fresh.currentValue ?? cacheItem.currentValue;
    cacheItem.values = fresh.values;
    cacheItem.description = fresh.description;
    currentList.updateValue("cache_info", cacheItem.currentValue);
    container.invalidate();
  }

  return {
    capturesViewportInput: currentList.capturesViewportInput,
    render(width: number) {
      return container.render(width);
    },
    invalidate() {
      container.invalidate();
    },
    handleInput(data: string) {
      currentList.handleInput(data);
    },
    handleMouse(event: TuiMouseEvent) {
      return container.handleMouse(event);
    },
  };
}
