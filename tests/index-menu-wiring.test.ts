import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortActiveMenuRefresh } from "../extensions/ollama-cloud/menu.ts";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition met within 5s");
}

function abortablePendingFetch(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal ?? undefined;
    signal?.addEventListener(
      "abort",
      () => reject(new DOMException("The operation was aborted", "AbortError")),
      { once: true },
    );
  });
}

describe("index.ts /ollama-cloud wiring", () => {
  let tempDir: string;
  let savedAgentDir: string | undefined;
  let savedOffline: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ollama-index-menu-wire-"));
    savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    savedOffline = process.env.PI_OFFLINE;
    process.env.PI_CODING_AGENT_DIR = tempDir;
    initTheme();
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

  async function bootFactory() {
    process.env.PI_OFFLINE = "1";
    writeCache({
      timestamp: Date.now(),
      models: [{
        id: "m-cached-wire",
        show: { details: { family: "t", parameter_size: "1b" }, model_info: {}, capabilities: [] },
        source: "ollama",
      }],
    });

    let menuRefreshStarted = false;
    let unexpectedFetchCount = 0;
    const listSignals: AbortSignal[] = [];

    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (!menuRefreshStarted) {
        unexpectedFetchCount++;
        throw new Error("unexpected fetch during offline startup");
      }
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        const signal = init?.signal ?? undefined;
        assert.ok(signal);
        listSignals.push(signal);
        return abortablePendingFetch(init);
      }
      return Promise.resolve(new Response("unavailable", { status: 503 }));
    });

    const registeredProviders: unknown[] = [];
    const handlers: Record<string, Array<() => Promise<void> | void>> = {};
    let commandOpts: { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> } | undefined;

    const piMock = {
      registerProvider(_name: string, config: unknown) { registeredProviders.push(config); },
      on(event: string, handler: () => Promise<void> | void) {
        if (!handlers[event]) handlers[event] = [];
        handlers[event].push(handler);
      },
      registerCommand(name: string, opts: { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        if (name !== "ollama-cloud") throw new Error("unexpected command " + name);
        commandOpts = opts;
      },
    };

    await ollamaCloudFactory(piMock as unknown as ExtensionAPI);

    assert.strictEqual(unexpectedFetchCount, 0, "startup performed zero fetch calls");
    assert.strictEqual(registeredProviders.length, 1, "offline startup registered cached models once");
    assert.ok(commandOpts, "registered /ollama-cloud command");

    let customComp: (Component & { dispose?(): void }) | undefined;
    let customCalls = 0;
    const customDoneResults: unknown[] = [];
    const workingCalls: Array<string | undefined> = [];
    const notifyCalls: Array<{ message: string; type?: string }> = [];
    const tuiMock = { requestRender() {} };
    const themeMock = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

    const uiObj: Record<string, unknown> = {
      notify: (m: string, t?: string) => { notifyCalls.push({ message: m, type: t }); },
      setWorkingMessage: (m?: string) => { workingCalls.push(m); },
      custom: (factory: (t: unknown, th: unknown, kb: unknown, done: (v: unknown) => void) => Component & { dispose?(): void }) => {
        customCalls++;
        return new Promise<void>((resolve) => {
          const doneFn = (v: unknown) => { customDoneResults.push(v); resolve(); };
          customComp = factory(tuiMock, themeMock, {}, doneFn);
        });
      },
    };

    return {
      registeredProviders,
      handlers,
      get commandOpts() { return commandOpts!; },
      uiObj,
      get customComp() { return customComp; },
      get customCalls() { return customCalls; },
      customDoneResults,
      workingCalls,
      notifyCalls,
      listSignals,
      get unexpectedFetchCount() { return unexpectedFetchCount; },
      startMenuFetchMode() { menuRefreshStarted = true; },
    };
  }

  it("wires factory, command, session_shutdown, dispose, captured ui, and done(undefined) via Escape", async () => {
    const h = await bootFactory();
    assert.strictEqual(h.handlers["session_start"].length, 1);
    assert.strictEqual(h.handlers["session_shutdown"].length, 1);
    assert.strictEqual(h.unexpectedFetchCount, 0);

    let stale = false;
    const ctx = {
      get mode(): string { if (stale) throw new Error("stale ctx"); return "tui"; },
      get ui(): Record<string, unknown> { if (stale) throw new Error("stale ctx"); return h.uiObj; },
    } as unknown as ExtensionCommandContext;

    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => { unhandled.push(r); };
    process.on("unhandledRejection", onUnhandled);

    try {
      delete process.env.PI_OFFLINE;
      h.startMenuFetchMode();

      const handlerPromise = h.commandOpts.handler("", ctx);

      assert.strictEqual(h.customCalls, 1);
      const comp = h.customComp;
      assert.ok(comp);
      assert.strictEqual(typeof comp.dispose, "function");

      comp.handleInput?.("\r"); // open Refresh submenu (Refresh at main index 0)
      comp.handleInput?.("\r"); // activate From Ollama API (submenu index 0)
      await waitFor(() => h.listSignals.length === 1);
      assert.strictEqual(h.listSignals[0].aborted, false);
      assert.strictEqual(h.workingCalls.at(-1), "Refreshing Ollama Cloud models...");

      // Simulate session replacement / reload while menu refresh is in flight.
      // Any later ctx.ui or ctx.mode getter read now throws "stale ctx".
      stale = true;
      for (const handler of h.handlers["session_shutdown"]) await handler();
      comp.dispose?.(); // idempotent second abort path
      await flushTicks();

      assert.strictEqual(h.listSignals[0].aborted, true);
      assert.strictEqual(h.workingCalls.at(-1), undefined);
      assert.strictEqual(h.registeredProviders.length, 1);
      assert.strictEqual(h.notifyCalls.length, 0);
      assert.strictEqual(unhandled.length, 0);

      // No Escape was pressed before teardown, so Refresh submenu is still open.
      assert.ok(comp.render(80).some((l) => l.includes("From Ollama API")));

      // First Escape: child Refresh SettingsList onCancel (handleCancel) -> subDone()
      // closes submenu on parent SettingsList. index.ts wrapper handleInput only
      // touches menu.handleInput and tui.requestRender() — never ctx.ui or ctx.mode.
      comp.handleInput?.("\x1b");
      assert.ok(comp.render(80).some((l) => l.includes("Cache Info")));
      assert.ok(!comp.render(80).some((l) => l.includes("From Ollama API")));

      // Second Escape: main SettingsList onCancel -> index.ts () => { done(undefined); }
      // -> uiObj's doneFn(undefined) -> customDoneResults receives undefined.
      comp.handleInput?.("\x1b");
      assert.deepStrictEqual(h.customDoneResults, [undefined]);
      await handlerPromise;
      await flushTicks();
      assert.strictEqual(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("non-TUI guard notifies error once and never calls ui.custom", async () => {
    const h = await bootFactory();
    const ctx = {
      get mode(): string { return "rpc"; },
      get ui(): Record<string, unknown> { return h.uiObj; },
    } as unknown as ExtensionCommandContext;

    await h.commandOpts.handler("", ctx);

    assert.strictEqual(h.customCalls, 0);
    assert.deepStrictEqual(h.notifyCalls, [{ message: "/ollama-cloud requires TUI mode", type: "error" }]);
    assert.strictEqual(h.unexpectedFetchCount, 0);
  });
});
