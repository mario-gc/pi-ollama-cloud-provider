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
import { discoverModels } from "./discovery.ts";
import { readCache } from "./cache.ts";
import {
  abortModelsDevRefresh,
  triggerModelsDevRefreshOnSessionStart,
} from "./fallback.ts";
import { buildMainMenu, abortActiveMenuRefresh } from "./menu.ts";

export default async function (pi: ExtensionAPI) {
  // Register provider on startup (uses cache if available)
  await discoverModels(pi, { allowBackgroundRefresh: false });

  pi.on("session_start", async () => {
    const cached = readCache({ ignoreTTL: true });
    triggerModelsDevRefreshOnSessionStart(
      cached?.models.map((entry) => entry.id) ?? [],
    );
  });

  pi.on("session_shutdown", async () => {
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
