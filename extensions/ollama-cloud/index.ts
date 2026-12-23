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
import { buildMainMenu } from "./menu.ts";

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

      await ctx.ui.custom((tui, theme, _kb, done) => {
        let current = buildMainMenu(
          pi,
          theme,
          settingsTheme,
          ctx.ui.notify.bind(ctx.ui),
          ctx.ui.setWorkingMessage.bind(ctx.ui),
          () => { done(undefined as never); },
          (next) => { current = next; },
        );

        return {
          get capturesViewportInput() {
            return current.capturesViewportInput;
          },
          render(width: number) {
            return current.render(width);
          },
          invalidate() {
            current.invalidate();
          },
          handleInput(data: string) {
            current.handleInput?.(data);
            tui.requestRender();
          },
          handleMouse(event: TuiMouseEvent) {
            return current.handleMouse?.(event);
          },
        };
      });
    },
  });
}
