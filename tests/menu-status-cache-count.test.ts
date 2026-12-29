/**
 * Tests for TTL-free cache counts in the /ollama-cloud Status submenu.
 *
 * Seeds an expired three-source cache, opens the Status submenu through
 * keyboard input, and asserts row-anchored model count and source rows.
 * Uses a temp PI_CODING_AGENT_DIR, no terminal, and no network.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildMainMenu } from "../extensions/ollama-cloud/menu.ts";
import {
  CACHE_TTL_MS,
  getCacheInfo,
  readCache,
  writeCache,
} from "../extensions/ollama-cloud/cache.ts";
import type { CacheData, CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import type { ExtensionAPI, Theme, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

const fakeTuiTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as unknown as Theme;

const fakeSettingsTheme = {
  label: (text: string) => text,
  value: (text: string) => text,
  description: (text: string) => text,
  cursor: "→ ",
  hint: (text: string) => text,
} as unknown as ReturnType<typeof getSettingsListTheme>;

function createMenu(): Component {
  return buildMainMenu(
    {} as unknown as ExtensionAPI,
    fakeTuiTheme,
    fakeSettingsTheme,
    () => {},
    () => {},
    () => {},
  );
}

function expiredThreeSourceCache(): CacheData {
  const entries: CacheEntry[] = [
    {
      id: "ollama-model",
      show: {
        details: { family: "test", parameter_size: "7b" },
        model_info: { "test.context_length": 131072 },
        capabilities: ["thinking"],
      },
      source: "ollama",
    },
    { id: "modelsdev-model", show: null, source: "modelsdev" },
    { id: "inferred-model", show: null, source: "inference" },
  ];
  return { timestamp: Date.now() - 2 * CACHE_TTL_MS, models: entries };
}

describe("buildMainMenu Status submenu — TTL-free cache counts", () => {
  let tempDir: string;
  let savedAgentDir: string | undefined;
  let savedOffline: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ollama-menu-status-"));
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    savedOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = tempDir;
    // Offline fixture matching the bug scenario; no network is involved.
    process.env.PI_OFFLINE = "1";
  });

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = savedOffline;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("shows expired cached model count and source breakdown in Status", () => {
    writeCache(expiredThreeSourceCache());

    // Precondition: TTL-limited reader misses while TTL-free cache info hits.
    assert.strictEqual(readCache(), null);
    const info = getCacheInfo();
    assert.strictEqual(info.exists, true);
    assert.strictEqual(info.modelCount, 3);
    assert.deepStrictEqual(info.sources, { ollama: 1, modelsdev: 1, inference: 1 });

    const component = createMenu();
    component.render(80);

    // Move from Refresh (index 0) to Status (index 1) and open it.
    component.handleInput?.("\x1b[B");
    component.handleInput?.("\r");

    const lines = component.render(80).map((line) => line.trim());

    assert.ok(
      lines.some((line) => /^Registered Models\s+3$/.test(line)),
      `expected a Status row "Registered Models 3" in:\n${lines.join("\n")}`,
    );
    assert.ok(
      lines.some((line) => /^Ollama API\s+1$/.test(line)),
      `expected a Status source row "Ollama API 1" in:\n${lines.join("\n")}`,
    );
    assert.ok(
      lines.some((line) => /^models\.dev\s+1$/.test(line)),
      `expected a Status source row "models.dev 1" in:\n${lines.join("\n")}`,
    );
    assert.ok(
      lines.some((line) => /^inference\s+1$/.test(line)),
      `expected a Status source row "inference 1" in:\n${lines.join("\n")}`,
    );
  });

  it("Escape from Status restores cursor to Status and re-open reads fresh cache without rebuild", () => {
    writeCache({
      timestamp: Date.now(),
      models: [{ id: "m-one", show: null, source: "inference" }],
    });

    const component = createMenu();
    component.render(80);

    // Move from Refresh (index 0) to Status (index 1) and open it.
    component.handleInput?.("\x1b[B");
    component.handleInput?.("\r");

    assert.ok(
      component.render(80).some((line) => line.includes("Registered Models")),
      "Status submenu opened",
    );

    component.handleInput?.("\x1b");

    const afterEsc = component.render(80);
    assert.ok(afterEsc.some((line) => line.includes("Cache Info")), "back on main menu");
    assert.ok(!afterEsc.some((line) => line.includes("Cache TTL")), "Status submenu closed");
    assert.ok(
      afterEsc.some((line) => line.startsWith("→ ") && line.includes("Status")),
      `cursor restored to Status in:\n${afterEsc.join("\n")}`,
    );
    assert.ok(
      !afterEsc.some((line) => line.startsWith("→ ") && line.includes("Refresh Models")),
      "cursor not reset to Refresh Models",
    );

    writeCache({
      timestamp: Date.now(),
      models: [
        { id: "m-one", show: null, source: "inference" },
        { id: "m-two", show: null, source: "inference" },
      ],
    });

    component.handleInput?.("\r");

    assert.ok(
      component.render(80).some((line) => /^Registered Models\s+2$/.test(line.trim())),
      "re-opened Status shows fresh model count 2",
    );
  });
});
