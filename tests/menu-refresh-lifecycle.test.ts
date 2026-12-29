/**
 * Tests for /ollama-cloud menu refresh lifecycle and re-entrancy guards.
 *
 * Uses stubbed fetch routed by URL, a temp PI_CODING_AGENT_DIR, and
 * deterministic promise control. Zero real network.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildMainMenu, abortActiveMenuRefresh } from "../extensions/ollama-cloud/menu.ts";
import type { ExtensionAPI, Theme, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: [],
};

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

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition met within 5s");
}

function modelsJsonPath(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models.json");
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

interface FetchRouterHandlers {
  list: (signal: AbortSignal | undefined) => Promise<Response>;
  show?: (signal: AbortSignal | undefined) => Promise<Response>;
  modelsDev?: (signal: AbortSignal | undefined) => Promise<Response>;
}

function installFetchRouter(opts: FetchRouterHandlers): void {
  mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://ollama.com/v1/models") return opts.list(init?.signal ?? undefined);
    if (url === "https://ollama.com/api/show") {
      return opts.show
        ? opts.show(init?.signal ?? undefined)
        : Promise.resolve(new Response(JSON.stringify(validShow), { status: 200 }));
    }
    if (url === "https://models.dev/api.json") {
      return opts.modelsDev
        ? opts.modelsDev(init?.signal ?? undefined)
        : Promise.resolve(new Response(JSON.stringify({ "ollama-cloud": { models: { "other-model": { name: "Other", reasoning: false } } } }), { status: 200 }));
    }
    throw new Error("unexpected fetch " + url);
  });
}

describe("buildMainMenu refresh lifecycle", () => {
  let tempDir: string;
  let savedAgentDir: string | undefined;
  let savedOffline: string | undefined;
  let notifyCalls: Array<{ message: string; type: string | undefined }>;
  let workingMessages: Array<string | undefined>;
  let registerCalls: Array<Record<string, unknown>>;
  let doneCalls: number;
  let listCallCount: number;

  beforeEach(() => {
    notifyCalls = [];
    workingMessages = [];
    registerCalls = [];
    doneCalls = 0;
    listCallCount = 0;

    tempDir = mkdtempSync(join(tmpdir(), "ollama-menu-refresh-"));
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    savedOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = tempDir;
    delete process.env.PI_OFFLINE;

    const dir = join(tempDir, "cache", "ollama-cloud");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "models-dev.json"),
      JSON.stringify({
        timestamp: Date.now(),
        models: { "other-model": { name: "Other", reasoning: false } },
      }, null, 2),
    );
  });

  afterEach(async () => {
    abortActiveMenuRefresh();
    await flushTicks();
    mock.restoreAll();
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = savedOffline;
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createMenu(): Component {
    const pi = {
      registerProvider(_name: string, config: Record<string, unknown>) {
        registerCalls.push(config);
      },
    } as unknown as ExtensionAPI;
    const notify = (message: string, type?: "info" | "warning" | "error") => {
      notifyCalls.push({ message, type });
    };
    const setWorkingMessage = (message?: string) => {
      workingMessages.push(message);
    };
    const done = () => {
      doneCalls++;
    };
    return buildMainMenu(pi, fakeTuiTheme, fakeSettingsTheme, notify, setWorkingMessage, done);
  }

  it("blocks duplicate refresh activation via Enter, Space, and mouse click while in flight", async () => {
    installFetchRouter({
      list: (signal: AbortSignal | undefined) => {
        listCallCount++;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });

    const component = createMenu();
    component.render(80);
    component.handleInput?.("\r");
    assert.ok(component.render(80).some((l) => l.includes("From Ollama API")));
    component.handleInput?.("\r");

    assert.strictEqual(listCallCount, 1);
    assert.strictEqual(workingMessages.at(-1), "Refreshing Ollama Cloud models...");

    // Duplicate activation via Enter, Space, and mouse click.
    component.handleInput?.("\r");
    component.handleInput?.(" ");

    const lines = component.render(80);
    const firstItemLine = lines.findIndex((l) => l.includes("From Ollama API"));
    assert.ok(firstItemLine >= 0, "Refresh submenu rendered");
    const height = lines.length;
    const pressResult = component.handleMouse?.(mouseEvent("press", firstItemLine, height));
    assert.ok(pressResult);
    const clickResult = component.handleMouse?.(mouseEvent("click", firstItemLine, height, { screenY: firstItemLine }));
    assert.ok(clickResult);

    assert.strictEqual(listCallCount, 1, "no additional discoverModels run started");
    assert.ok(component.render(80).some((l) => l.includes("From Ollama API")), "Refresh submenu stays open");
    assert.ok(!component.render(80).some((l) => l.includes("Cache Info")), "main menu not shown");
    assert.strictEqual(registerCalls.length, 0);
    assert.ok(
      notifyCalls.some((c) => c.message === "Refresh already in progress" && c.type === "info"),
      "Refresh already in progress info notice recorded",
    );
    assert.strictEqual(notifyCalls.filter((c) => c.type === "error").length, 0);

    abortActiveMenuRefresh();
    await flushTicks();
  });

  it("Escape during /v1/models fetch aborts immediately, clears working message, suppresses stale side effects, and allows next refresh", async () => {
    let blockList = true;
    const listSignals: AbortSignal[] = [];
    installFetchRouter({
      list: (signal: AbortSignal | undefined) => {
        assert.ok(signal);
        if (blockList) {
          listSignals.push(signal);
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new DOMException("The operation was aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "zz-menu-success-7b1c" }] }), { status: 200 }));
      },
    });

    const component = createMenu();
    component.render(80);
    component.handleInput?.("\r");
    assert.ok(component.render(80).some((l) => l.includes("From Ollama API")));
    component.handleInput?.("\r");
    assert.strictEqual(listSignals.length, 1);

    component.handleInput?.("\x1b");

    // Synchronously after Escape — before awaiting fetch settlement.
    assert.strictEqual(listSignals[0].aborted, true);
    assert.strictEqual(workingMessages.at(-1), undefined);
    const afterEsc = component.render(80);
    assert.ok(afterEsc.some((l) => l.includes("Cache Info")));
    assert.ok(!afterEsc.some((l) => l.includes("From Ollama API")));
    assert.strictEqual(doneCalls, 0);

    await flushTicks();
    assert.strictEqual(registerCalls.length, 0);
    assert.strictEqual(existsSync(modelsJsonPath()), false);
    assert.strictEqual(notifyCalls.filter((c) => c.type === "error").length, 0);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(workingMessages.at(-1), undefined);

    blockList = false;
    component.handleInput?.("\r");
    assert.ok(component.render(80).some((l) => l.includes("From Ollama API")));
    component.handleInput?.("\r");
    await waitFor(() => registerCalls.length === 1);
    await flushTicks();

    assert.strictEqual(listSignals.length, 1);
    assert.strictEqual(registerCalls.length, 1);
    assert.ok(notifyCalls.some((c) => c.message === "Registered 1 models (1 ollama)" && c.type === "info"));
    assert.strictEqual(workingMessages.at(-1), undefined);
    assert.strictEqual(doneCalls, 0);
    assert.ok(
      component.render(80).some((l) => l.includes("Cache Info") && l.includes("ago") && !l.includes("Empty")),
      "Cache Info row refreshed after completed refresh",
    );
  });

  it("abortActiveMenuRefresh() without Escape clears working message immediately and suppresses subDone and notify", async () => {
    let blockList = true;
    const listSignals: AbortSignal[] = [];
    installFetchRouter({
      list: (signal: AbortSignal | undefined) => {
        assert.ok(signal);
        if (blockList) {
          listSignals.push(signal);
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new DOMException("The operation was aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "zz-menu-success-7b1c" }] }), { status: 200 }));
      },
    });

    const component = createMenu();
    component.render(80);
    component.handleInput?.("\r");
    component.handleInput?.("\r");
    assert.strictEqual(listSignals.length, 1);
    assert.strictEqual(workingMessages.at(-1), "Refreshing Ollama Cloud models...");

    abortActiveMenuRefresh();
    assert.strictEqual(workingMessages.at(-1), undefined);
    assert.strictEqual(listSignals[0].aborted, true);

    await flushTicks();
    assert.ok(component.render(80).some((l) => l.includes("From Ollama API")), "Refresh submenu still open");
    assert.strictEqual(registerCalls.length, 0);
    assert.strictEqual(existsSync(modelsJsonPath()), false);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(workingMessages.at(-1), undefined);

    blockList = false;
    component.handleInput?.("\r");
    await waitFor(() => registerCalls.length === 1);
    await flushTicks();
    assert.strictEqual(registerCalls.length, 1);
    assert.ok(notifyCalls.some((c) => c.message === "Registered 1 models (1 ollama)" && c.type === "info"));
    assert.strictEqual(workingMessages.at(-1), undefined);
    assert.ok(component.render(80).some((l) => l.includes("Cache Info")), "submenu closed after second run");
  });

  it("superseded run A settling after run B started never clobbers run B UI, working message, or models.json", async () => {
    listCallCount = 0;
    let resolveMdA: ((r: Response) => void) | undefined;
    let mdAFetchCount = 0;
    let resolveListB: ((r: Response) => void) | undefined;

    installFetchRouter({
      list: (_signal: AbortSignal | undefined) => {
        listCallCount++;
        return new Promise<Response>((resolve) => { resolveListB = resolve; });
      },
      modelsDev: (_signal: AbortSignal | undefined) => {
        mdAFetchCount++;
        if (mdAFetchCount === 1) {
          return new Promise<Response>((resolve) => { resolveMdA = resolve; });
        }
        return Promise.resolve(new Response(JSON.stringify({ "ollama-cloud": { models: { "other-model": { name: "Other", reasoning: false } } } }), { status: 200 }));
      },
    });

    const component = createMenu();
    component.render(80);
    component.handleInput?.("\r"); // open Refresh
    component.handleInput?.("\x1b[B"); // down to From models.dev
    component.handleInput?.("\r"); // start run A (modelsdev)
    await waitFor(() => mdAFetchCount === 1);

    component.handleInput?.("\x1b");
    assert.ok(component.render(80).some((l) => l.includes("Cache Info")), "submenu closed on Escape");
    assert.strictEqual(workingMessages.at(-1), undefined);

    // Immediately start run B while run A's models.dev fetch is still pending.
    component.handleInput?.("\r"); // open Refresh (cursor restored to Refresh)
    component.handleInput?.("\r"); // activate From Ollama API
    await waitFor(() => resolveListB !== undefined);
    assert.strictEqual(workingMessages.at(-1), "Refreshing Ollama Cloud models...");
    assert.ok(component.render(80).some((l) => l.includes("From Ollama API")));

    // Settle run A's models.dev fetch while run B is still in flight.
    resolveMdA!(new Response(JSON.stringify({ "ollama-cloud": { models: { "other-model": { name: "Other", reasoning: false } } } }), { status: 200 }));
    await flushTicks();

    const whileB = component.render(80);
    assert.ok(whileB.some((l) => l.includes("From Ollama API")), "run B submenu still open");
    assert.ok(!whileB.some((l) => l.includes("Cache Info")), "run A did not close run B submenu");
    assert.strictEqual(workingMessages.at(-1), "Refreshing Ollama Cloud models...");
    assert.strictEqual(registerCalls.length, 0);
    assert.strictEqual(existsSync(modelsJsonPath()), false);

    // Finish run B.
    resolveListB!(new Response(JSON.stringify({ data: [{ id: "zz-menu-success-7b1c" }] }), { status: 200 }));
    await waitFor(() => registerCalls.length === 1);
    await flushTicks();

    assert.strictEqual(registerCalls.length, 1);
    assert.ok(component.render(80).some((l) => l.includes("Cache Info")), "run B closed submenu");
    assert.ok(notifyCalls.some((c) => c.message === "Registered 1 models (1 ollama)" && c.type === "info"));
    assert.strictEqual(notifyCalls.filter((c) => c.type === "error").length, 0);
    assert.strictEqual(notifyCalls.length, 1);
    assert.strictEqual(workingMessages.at(-1), undefined);
  });

  it("non-aborted failure (HTTP 503) closes submenu once and reports Refresh failed", async () => {
    installFetchRouter({
      list: () => Promise.resolve(new Response("unavailable", { status: 503 })),
    });

    const component = createMenu();
    component.render(80);
    component.handleInput?.("\r");
    component.handleInput?.("\r");
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.strictEqual(registerCalls.length, 0);
    assert.strictEqual(notifyCalls.length, 1);
    assert.strictEqual(notifyCalls[0].type, "error");
    assert.ok(notifyCalls[0].message.startsWith("Refresh failed:"), "Refresh failed error toast");
    assert.ok(component.render(80).some((l) => l.includes("Cache Info")), "submenu closed");
    assert.strictEqual(workingMessages.at(-1), undefined);
    assert.strictEqual(doneCalls, 0);
  });

  it("completed refresh updates mounted Cache Info row currentValue and description without moving cursor", async () => {
    installFetchRouter({
      list: () => Promise.resolve(new Response(JSON.stringify({ data: [{ id: "zz-menu-success-7b1c" }] }), { status: 200 })),
    });

    const component = createMenu();
    const before = component.render(80);
    assert.ok(
      before.some((l) => l.includes("Cache Info") && l.includes("Empty")),
      "Cache Info starts Empty",
    );

    component.handleInput?.("\r");
    component.handleInput?.("\r");
    await waitFor(() => registerCalls.length === 1);
    await flushTicks();

    const after = component.render(80);
    assert.ok(
      after.some((l) => l.includes("Cache Info") && l.includes("ago") && !l.includes("Empty")),
      "Cache Info currentValue updated to fresh age",
    );
    assert.ok(
      after.some((l) => l.startsWith("→ ") && l.includes("Refresh Models")),
      "selection stayed on Refresh Models",
    );

    component.handleInput?.("\x1b[B");
    component.handleInput?.("\x1b[B");
    assert.ok(
      component.render(80).some((l) => l.includes("1 models cached")),
      "Cache Info description updated with fresh model count",
    );
  });

  it("swallows throwing notify/setWorkingMessage in abort path without unhandledRejection and allows clean refresh", async () => {
    let blockList = true;
    let listCalls = 0;
    installFetchRouter({
      list: (signal: AbortSignal | undefined) => {
        listCalls++;
        assert.ok(signal);
        if (blockList) {
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "zz-menu-success-7b1c" }] }), { status: 200 }));
      },
    });

    const firstWorking: Array<string | undefined> = [];
    const firstNotify: Array<{ message: string; type?: string }> = [];
    const firstPi = { registerProvider(_name: string, config: Record<string, unknown>) { registerCalls.push(config); } } as unknown as ExtensionAPI;
    const firstComponent = buildMainMenu(
      firstPi,
      fakeTuiTheme,
      fakeSettingsTheme,
      (message: string, type?: "info" | "warning" | "error") => { firstNotify.push({ message, type }); throw new Error("boom-notify"); },
      (message?: string) => { firstWorking.push(message); throw new Error("boom-working"); },
      () => { doneCalls++; },
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => { unhandled.push(r); };
    process.on("unhandledRejection", onUnhandled);

    try {
      firstComponent.render(80);
      firstComponent.handleInput?.("\r");
      firstComponent.handleInput?.("\r");
      assert.strictEqual(listCalls, 1);
      assert.strictEqual(firstWorking[0], "Refreshing Ollama Cloud models...");

      firstComponent.handleInput?.("\x1b");
      await flushTicks();

      assert.strictEqual(unhandled.length, 0);
      assert.strictEqual(registerCalls.length, 0);
      assert.strictEqual(doneCalls, 0);
      assert.strictEqual(firstNotify.length, 0);

      const cleanRegisterCalls: Array<Record<string, unknown>> = [];
      const cleanNotifyCalls: Array<{ message: string; type?: string }> = [];
      const cleanWorking: Array<string | undefined> = [];
      const cleanPi = { registerProvider(_name: string, config: Record<string, unknown>) { cleanRegisterCalls.push(config); } } as unknown as ExtensionAPI;
      const cleanComponent = buildMainMenu(
        cleanPi,
        fakeTuiTheme,
        fakeSettingsTheme,
        (message: string, type?: "info" | "warning" | "error") => { cleanNotifyCalls.push({ message, type }); },
        (message?: string) => { cleanWorking.push(message); },
        () => {},
      );

      blockList = false;
      cleanComponent.render(80);
      cleanComponent.handleInput?.("\r");
      cleanComponent.handleInput?.("\r");

      await waitFor(() => cleanRegisterCalls.length === 1);
      await flushTicks();

      assert.strictEqual(listCalls, 2);
      assert.strictEqual(cleanRegisterCalls.length, 1);
      assert.strictEqual(registerCalls.length, 0);
      assert.deepStrictEqual(cleanNotifyCalls, [{ message: "Registered 1 models (1 ollama)", type: "info" }]);
      assert.strictEqual(cleanWorking[0], "Refreshing Ollama Cloud models...");
      assert.strictEqual(cleanWorking.at(-1), undefined);
      assert.strictEqual(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
