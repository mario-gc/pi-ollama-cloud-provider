/**
 * Tests for mouse event forwarding through the /ollama-cloud main menu.
 *
 * Uses a fresh buildMainMenu() component per test and a temp
 * PI_CODING_AGENT_DIR so there is no cache state. Dispatches component
 * methods directly — no terminal, no network.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildMainMenu } from "../extensions/ollama-cloud/menu.ts";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";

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
};

function createMenu(): Component {
  return buildMainMenu(
    {} as unknown as ExtensionAPI,
    fakeTuiTheme,
    fakeSettingsTheme,
    () => {},
    () => {},
    () => {},
    () => {},
  );
}

function mouseEvent(
  type: TuiMouseEvent["type"],
  y: number,
  height: number,
  overrides: Partial<TuiMouseEvent> = {},
): TuiMouseEvent {
  return {
    type,
    button: type === "wheel" ? "none" : "left",
    x: 0,
    y,
    screenX: 0,
    screenY: y,
    width: 80,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

describe("buildMainMenu mouse forwarding", () => {
  let tempDir: string;
  let savedAgentDir: string | undefined;
  let savedOffline: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ollama-menu-mouse-"));
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    savedOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = tempDir;
    // Stable online fixture with no cache
    delete process.env.PI_OFFLINE;
  });

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = savedOffline;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("returns undefined for mouse events on title rows", () => {
    const component = createMenu();
    const lines = component.render(80);
    const height = lines.length;

    // Wrapper y=0 is the title line; y=1 is the blank line below it.
    assert.strictEqual(component.handleMouse?.(mouseEvent("press", 0, height)), undefined);
    assert.strictEqual(component.handleMouse?.(mouseEvent("press", 1, height)), undefined);
  });

  it("forwards wheel events in the list region with target and render flag", () => {
    const component = createMenu();
    const lines = component.render(80);
    const height = lines.length;

    // Wrapper y=2 is the first SettingsList row (Refresh Models).
    const result = component.handleMouse?.(mouseEvent("wheel", 2, height, { wheelDelta: 1 }));
    assert.ok(result);
    assert.strictEqual(result.handled, true);
    assert.strictEqual(result.render, true);
    assert.ok("target" in result);
  });

  it("forwards press and click on the Status row to open the Status submenu", () => {
    const component = createMenu();
    const lines = component.render(80);
    const height = lines.length;
    const statusRow = lines.findIndex((line) => line.includes("Status"));
    assert.strictEqual(statusRow, 3);

    const pressResult = component.handleMouse?.(mouseEvent("press", statusRow, height));
    assert.ok(pressResult);
    assert.strictEqual(pressResult.focus, true);
    assert.ok("focusTarget" in pressResult);

    const clickResult = component.handleMouse?.(mouseEvent("click", statusRow, height));
    assert.ok(clickResult);
    assert.strictEqual(clickResult.handled, true);

    const afterClick = component.render(80);
    assert.ok(afterClick.some((line) => line.includes("Registered Models")));
  });
});
