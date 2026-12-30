/**
 * Ollama Cloud Provider Extension
 *
 * Registers Ollama Cloud as a model provider with dynamically discovered models.
 *
 * @see https://github.com/mario-gc/pi-ollama-cloud-provider
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  discoverModels,
  DISCOVERY_ABORTED_ERROR,
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
  trackBackgroundDiscovery,
  whenDiscoveryIdle,
} from "./discovery.ts";
import { readCache } from "./cache.ts";
import { isOffline } from "./offline.ts";
import {
  abortModelsDevRefresh,
  onModelsDevBackgroundRefresh,
  triggerModelsDevRefreshOnSessionStart,
} from "./fallback.ts";
import { buildMainMenu, abortActiveMenuRefresh } from "./menu.ts";

let sessionDiscoveryController: AbortController | null = null;
let sessionStatusClear: (() => void) | null = null;
let sessionModelsDevUnsubscribe: (() => void) | null = null;

function abortSessionDiscovery(): void {
  const controller = sessionDiscoveryController;
  const clear = sessionStatusClear;
  sessionDiscoveryController = null;
  sessionStatusClear = null;
  trackBackgroundDiscovery(null);
  controller?.abort();
  clear?.();
}

function sameModelIds(a: string[], b: string[]): boolean {
  const idsA = new Set(a);
  const idsB = new Set(b);
  if (idsA.size !== idsB.size) return false;
  for (const id of idsA) {
    if (!idsB.has(id)) return false;
  }
  return true;
}

export default async function (pi: ExtensionAPI) {
  resetLastRegisteredModels();
  // Register cached models with local disk reads only; never await network here.
  await discoverModels(pi, { allowBackgroundRefresh: false, cacheOnly: true });

  pi.on("session_start", async (_event, ctx) => {
    const ui = ctx.ui;
    const setStatus = (text: string | undefined) => {
      try {
        ui.setStatus("ollama-cloud", text);
      } catch {
        // A stale UI must not throw into detached work.
      }
    };
    const notify = (message: string, type: "info" | "warning" | "error") => {
      try {
        ui.notify(message, type);
      } catch {
        // A stale UI must not throw into detached work.
      }
    };

    abortSessionDiscovery();
    sessionModelsDevUnsubscribe?.();
    sessionModelsDevUnsubscribe = null;

    const cached = readCache({ ignoreTTL: true });
    const previousIds = cached?.models.map((entry) => entry.id) ?? [];

    let active = true;
    const reRegisterController = new AbortController();
    const unsubscribe = onModelsDevBackgroundRefresh(() => {
      void (async () => {
        try {
          await whenDiscoveryIdle();
          if (!active || reRegisterController.signal.aborted || isOffline()) return;
          if (!readCache({ ignoreTTL: true })) return;
          await refreshRegisteredModelsFromCache(pi, { signal: reRegisterController.signal });
        } catch {
          // Registration errors and stale runtime calls must not escape as unhandled rejections.
        }
      })();
    });
    sessionModelsDevUnsubscribe = () => {
      active = false;
      reRegisterController.abort();
      unsubscribe();
    };

    triggerModelsDevRefreshOnSessionStart(previousIds);

    if (isOffline() || readCache() !== null) return;

    const controller = new AbortController();
    sessionDiscoveryController = controller;
    sessionStatusClear = () => setStatus(undefined);
    trackBackgroundDiscovery(controller, sessionStatusClear);
    setStatus("Refreshing Ollama Cloud models...");

    void discoverModels(pi, {
      allowBackgroundRefresh: true,
      signal: controller.signal,
    })
      .then((result) => {
        if (sessionDiscoveryController !== controller) return;
        if (controller.signal.aborted) return;
        setStatus(undefined);
        if (result.error === DISCOVERY_ABORTED_ERROR) return;
        if (result.staleFallback || result.error) {
          if (previousIds.length > 0) {
            notify("Ollama Cloud: refresh failed; using cached models", "warning");
          } else {
            notify("Ollama Cloud: model discovery failed", "error");
          }
        } else if (!sameModelIds(previousIds, result.modelIds)) {
          notify(`Ollama Cloud: ${result.count} models available`, "info");
        }
      })
      .catch(() => {
        if (sessionDiscoveryController !== controller) return;
        if (controller.signal.aborted) return;
        setStatus(undefined);
        if (previousIds.length > 0) {
          notify("Ollama Cloud: refresh failed; using cached models", "warning");
        } else {
          notify("Ollama Cloud: model discovery failed", "error");
        }
      })
      .finally(() => {
        if (sessionDiscoveryController === controller) {
          sessionDiscoveryController = null;
          sessionStatusClear = null;
          trackBackgroundDiscovery(null);
        }
      });
  });

  pi.on("session_shutdown", async () => {
    sessionModelsDevUnsubscribe?.();
    sessionModelsDevUnsubscribe = null;
    abortSessionDiscovery();
    abortModelsDevRefresh();
    abortActiveMenuRefresh();
  });

  // Interactive menu command
  pi.registerCommand("ollama-cloud", {
    description: "Ollama Cloud management menu",
    handler: async (_args: string, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/ollama-cloud requires TUI mode", "error");
        return;
      }

      const settingsTheme = getSettingsListTheme();
      const ui = ctx.ui;

      await ui.custom((tui, theme, _kb, done) => {
        const menu = buildMainMenu(
          pi,
          theme,
          settingsTheme,
          (message, type) => {
            ui.notify(message, type);
            tui.requestRender();
          },
          (message) => {
            ui.setWorkingMessage(message);
            tui.requestRender();
          },
          () => { done(undefined); },
        );

        return {
          get capturesViewportInput() {
            return menu.capturesViewportInput;
          },
          render(width: number) {
            return menu.render(width);
          },
          invalidate() {
            menu.invalidate();
          },
          handleInput(data: string) {
            menu.handleInput?.(data);
            tui.requestRender();
          },
          handleMouse(event: TuiMouseEvent) {
            return menu.handleMouse?.(event);
          },
          dispose() {
            abortActiveMenuRefresh();
          },
        };
      });
    },
  });
}
