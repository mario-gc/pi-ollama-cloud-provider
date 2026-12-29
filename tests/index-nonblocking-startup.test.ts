/**
 * Index integration tests — non-blocking factory, session-scoped background
 * discovery, status/notification feedback, abort handling, and forced-menu
 * refresh coordination.
 *
 * Uses the real index.ts factory with mock pi/ctx, a temp PI_CODING_AGENT_DIR,
 * stubbed globalThis.fetch routed by URL, and a fresh complete models-dev.json
 * seeded per test (module-level modelsDevCache persists within this process;
 * cold models.dev-cache scenarios live in a separate file).
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache, readCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import { abortActiveMenuRefresh, buildMainMenu } from "../extensions/ollama-cloud/menu.ts";
import {
  abortActiveBackgroundDiscovery,
  trackBackgroundDiscovery,
} from "../extensions/ollama-cloud/discovery.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  Theme,
  getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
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

type EventHandler = (event?: unknown, ctx?: unknown) => Promise<void> | void;

interface Harness {
  pi: ExtensionAPI;
  registrations: Array<{
    name: string;
    config: Record<string, unknown>;
    models: Array<Record<string, unknown>>;
  }>;
  handlers: Record<string, EventHandler[]>;
}

interface FetchRouterState {
  calls: { list: number; show: number; modelsDev: number; other: number };
  signals: { list: AbortSignal[]; show: AbortSignal[]; modelsDev: AbortSignal[] };
}

type FetchHandler = (init?: RequestInit) => Promise<Response>;

interface DeferredFetch {
  promise: Promise<Response>;
  resolve: (r: Response) => void;
  reject: (e: unknown) => void;
}

function makeDeferredFetch(init?: RequestInit): DeferredFetch {
  let resolve!: (r: Response) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
    const signal = init?.signal ?? undefined;
    signal?.addEventListener(
      "abort",
      () => rej(new DOMException("The operation was aborted", "AbortError")),
      { once: true },
    );
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition met within 5s");
}

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

function modelsDevFile(): string {
  return join(cacheDir(), "models-dev.json");
}

function seedFreshModelsDev(): void {
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(
    modelsDevFile(),
    JSON.stringify({
      timestamp: Date.now(),
      models: {
        "zz-md-base": {
          name: "MD Base",
          reasoning: false,
          limit: { context: 128_000, output: 32_768 },
          modalities: { input: ["text"] },
        },
      },
    }, null, 2),
  );
}

function seedModelsJson(timestamp: number, entries: CacheEntry[]): void {
  writeCache({ timestamp, models: entries });
}

function installFetchRouter(handlers: {
  list?: FetchHandler;
  show?: FetchHandler;
  modelsDev?: FetchHandler;
} = {}): FetchRouterState {
  const state: FetchRouterState = {
    calls: { list: 0, show: 0, modelsDev: 0, other: 0 },
    signals: { list: [], show: [], modelsDev: [] },
  };

  mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = init?.signal ?? undefined;
    if (url === "https://ollama.com/v1/models") {
      state.calls.list++;
      if (signal) state.signals.list.push(signal);
      return handlers.list ? handlers.list(init) : Promise.reject(new Error("unexpected /v1/models fetch"));
    }
    if (url === "https://ollama.com/api/show") {
      state.calls.show++;
      if (signal) state.signals.show.push(signal);
      return handlers.show
        ? handlers.show(init)
        : Promise.resolve(jsonResponse(validShow));
    }
    if (url === "https://models.dev/api.json") {
      state.calls.modelsDev++;
      if (signal) state.signals.modelsDev.push(signal);
      return handlers.modelsDev
        ? handlers.modelsDev(init)
        : Promise.resolve(new Response("unavailable", { status: 503 }));
    }
    state.calls.other++;
    return Promise.reject(new Error("unexpected fetch " + url));
  });

  return state;
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;
let harnesses: Harness[] = [];
let unhandled: unknown[] = [];

function onUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

async function bootFactory(): Promise<Harness> {
  const registrations: Harness["registrations"] = [];
  const handlers: Harness["handlers"] = {};
  const piMock = {
    registerProvider(name: string, config: Record<string, unknown>) {
      registrations.push({
        name,
        config,
        models: (config.models as Array<Record<string, unknown>>) ?? [],
      });
    },
    on(event: string, handler: EventHandler) {
      (handlers[event] ??= []).push(handler);
    },
    registerCommand(_name: string, _opts: unknown) {},
  };
  const h: Harness = {
    pi: piMock as unknown as ExtensionAPI,
    registrations,
    handlers,
  };
  harnesses.push(h);
  await ollamaCloudFactory(h.pi);
  return h;
}

function registeredIds(h: Harness): string[] {
  const last = h.registrations.at(-1);
  return last ? last.models.map((model) => String(model.id)) : [];
}

async function callSessionStart(h: Harness, ctx: unknown): Promise<void> {
  const handler = h.handlers["session_start"]?.[0];
  assert.ok(handler, "session_start handler registered");
  await handler(undefined, ctx);
}

async function callSessionShutdown(h: Harness): Promise<void> {
  for (const handler of h.handlers["session_shutdown"] ?? []) {
    await handler();
  }
}

function createUiCtx(options: { onSetStatus?: (text: string | undefined) => void } = {}): {
  ctx: ExtensionCommandContext;
  ui: {
    setStatus: (key: string, text: string | undefined) => void;
    notify: (message: string, type?: "info" | "warning" | "error") => void;
  };
  setStatusCalls: Array<[string, string | undefined]>;
  notifyCalls: Array<[string, string]>;
} {
  const setStatusCalls: Array<[string, string | undefined]> = [];
  const notifyCalls: Array<[string, string]> = [];
  const ui = {
    setStatus(key: string, text: string | undefined) {
      setStatusCalls.push([key, text]);
      options.onSetStatus?.(text);
    },
    notify(message: string, type?: "info" | "warning" | "error") {
      notifyCalls.push([message, type ?? "info"]);
    },
  };
  const ctx = { ui } as unknown as ExtensionCommandContext;
  return { ctx, ui, setStatusCalls, notifyCalls };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-index-nonblocking-"));
  harnesses = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
  seedFreshModelsDev();
});

afterEach(async () => {
  for (const h of harnesses) {
    for (const handler of h.handlers["session_shutdown"] ?? []) {
      try {
        await handler();
      } catch {
        // ignore cleanup handler errors
      }
    }
  }
  harnesses = [];
  abortActiveBackgroundDiscovery();
  trackBackgroundDiscovery(null);
  abortModelsDevRefresh();
  abortActiveMenuRefresh();
  await flushTicks();
  process.off("unhandledRejection", onUnhandled);
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("index.ts — factory cache-only startup", () => {
  it("registers stale cached models with zero fetch calls and leaves models.json unchanged", async () => {
    const entries: CacheEntry[] = [
      { id: "zz-factory-show", show: validShow, source: "ollama" },
      { id: "zz-factory-fb", show: null, source: "inference" },
    ];
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, entries);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const modelsDevBefore = readFileSync(modelsDevFile(), "utf-8");
    const router = installFetchRouter({
      list: () => Promise.reject(new Error("factory must not fetch")),
    });

    const h = await bootFactory();
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1);
    assert.deepStrictEqual(registeredIds(h), ["zz-factory-show", "zz-factory-fb"]);
    assert.strictEqual(router.calls.list, 0);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(router.calls.other, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(readFileSync(modelsDevFile(), "utf-8"), modelsDevBefore);
    assert.strictEqual(unhandled.length, 0);
  });

  it("registers nothing when models.json is absent, fetches nothing, and never writes cache", async () => {
    const router = installFetchRouter({
      list: () => Promise.reject(new Error("factory must not fetch")),
    });

    const h = await bootFactory();
    await flushTicks();

    assert.strictEqual(h.registrations.length, 0);
    assert.strictEqual(router.calls.list, 0);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(router.calls.other, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
    assert.strictEqual(unhandled.length, 0);
  });

  it("offline factory registers cached models with zero fetch calls", async () => {
    process.env.PI_OFFLINE = "1";
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-offline-factory", show: validShow, source: "ollama" },
    ]);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const router = installFetchRouter({
      list: () => Promise.reject(new Error("offline factory must not fetch")),
    });

    const h = await bootFactory();
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1);
    assert.deepStrictEqual(registeredIds(h), ["zz-offline-factory"]);
    assert.strictEqual(router.calls.list, 0);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(unhandled.length, 0);
  });
});

describe("index.ts — session_start background discovery", () => {
  it("starts detached discovery when stale, resolves session_start immediately, registers fresh models, and notifies", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-old-bg", show: validShow, source: "ollama" },
    ]);
    let listDeferred: DeferredFetch | undefined;
    const showDeferreds: Array<{ model: string; deferred: DeferredFetch }> = [];
    const router = installFetchRouter({
      list: (init) => {
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      },
      show: (init) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        const deferred = makeDeferredFetch(init);
        showDeferreds.push({ model: body.model, deferred });
        return deferred.promise;
      },
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 1);
    assert.deepStrictEqual(registeredIds(h), ["zz-old-bg"]);

    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);

    assert.strictEqual(router.calls.list, 1);
    assert.ok(listDeferred, "list fetch started");
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
    ]);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(h.registrations.length, 1, "session_start resolved before fetch settled");

    listDeferred!.resolve(
      jsonResponse({ data: [{ id: "zz-new-a" }, { id: "zz-new-b" }] }),
    );
    await waitFor(() => showDeferreds.length === 2);
    assert.deepStrictEqual(showDeferreds.map((s) => s.model), ["zz-new-a", "zz-new-b"]);
    for (const { deferred } of showDeferreds) {
      deferred.resolve(jsonResponse(validShow));
    }

    await waitFor(() => h.registrations.length === 2);
    await flushTicks();

    assert.deepStrictEqual(registeredIds(h), ["zz-new-a", "zz-new-b"]);
    assert.deepStrictEqual(notifyCalls, [["Ollama Cloud: 2 models available", "info"]]);
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
    ]);
    assert.ok(readCache() !== null, "fresh cache written");
    assert.deepStrictEqual(
      readCache()!.models.map((entry) => entry.id),
      ["zz-new-a", "zz-new-b"],
    );
    assert.strictEqual(router.calls.list, 1);
    assert.strictEqual(router.calls.show, 2);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(unhandled.length, 0);
  });

  it("fresh cache starts no Ollama discovery and emits no status or notification", async () => {
    seedModelsJson(Date.now(), [
      { id: "zz-fresh-cache", show: validShow, source: "ollama" },
    ]);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const router = installFetchRouter({
      list: () => Promise.reject(new Error("fresh cache must not fetch /v1/models")),
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 1);

    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await flushTicks();

    assert.strictEqual(router.calls.list, 0, "ollama.com/v1/models not fetched");
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(setStatusCalls.length, 0);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(h.registrations.length, 1);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(unhandled.length, 0);
  });

  it("PI_OFFLINE session_start makes no fetch calls and emits no status or notification", async () => {
    process.env.PI_OFFLINE = "1";
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-offline-session", show: validShow, source: "ollama" },
    ]);
    const router = installFetchRouter({
      list: () => Promise.reject(new Error("offline session must not fetch")),
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 1);

    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await flushTicks();

    assert.strictEqual(router.calls.list, 0);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(setStatusCalls.length, 0);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(h.registrations.length, 1);
    assert.strictEqual(unhandled.length, 0);
  });

  async function runBackgroundSuccess(previousIds: string[], fetchedIds: string[]) {
    seedModelsJson(
      Date.now() - 2 * CACHE_TTL_MS,
      previousIds.map((id) => ({ id, show: null, source: "inference" as const })),
    );
    const router = installFetchRouter({
      list: () => Promise.resolve(jsonResponse({ data: fetchedIds.map((id) => ({ id })) })),
    });
    const h = await bootFactory();
    const ui = createUiCtx();
    await callSessionStart(h, ui.ctx);
    await waitFor(() => h.registrations.length === 2);
    await flushTicks();
    return { h, router, ...ui };
  }

  it("success with identical model IDs sends no notification and clears status", async () => {
    const { h, notifyCalls, setStatusCalls } = await runBackgroundSuccess(
      ["zz-same-a", "zz-same-b"],
      ["zz-same-a", "zz-same-b"],
    );

    assert.strictEqual(h.registrations.length, 2);
    assert.deepStrictEqual(registeredIds(h), ["zz-same-a", "zz-same-b"]);
    assert.strictEqual(notifyCalls.length, 0);
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
    ]);
    assert.strictEqual(unhandled.length, 0);
  });

  it("success with reordered model IDs sends no notification", async () => {
    const { h, notifyCalls, setStatusCalls } = await runBackgroundSuccess(
      ["zz-reorder-a", "zz-reorder-b"],
      ["zz-reorder-b", "zz-reorder-a"],
    );

    assert.deepStrictEqual(registeredIds(h), ["zz-reorder-b", "zz-reorder-a"]);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.strictEqual(unhandled.length, 0);
  });

  it("success with duplicate IDs does not notify (set equality)", async () => {
    const { h, notifyCalls, setStatusCalls } = await runBackgroundSuccess(
      ["zz-dup-a"],
      ["zz-dup-a", "zz-dup-a"],
    );

    assert.deepStrictEqual(registeredIds(h), ["zz-dup-a", "zz-dup-a"]);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.strictEqual(unhandled.length, 0);
  });

  it("success with added/removed IDs notifies with the new count", async () => {
    const { h, notifyCalls, setStatusCalls } = await runBackgroundSuccess(
      ["zz-keep-a", "zz-remove-b"],
      ["zz-keep-a", "zz-added-c"],
    );

    assert.deepStrictEqual(registeredIds(h), ["zz-keep-a", "zz-added-c"]);
    assert.deepStrictEqual(notifyCalls, [["Ollama Cloud: 2 models available", "info"]]);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.strictEqual(unhandled.length, 0);
  });

  it("successful empty /v1/models with empty previous IDs notifies nothing and writes empty cache", async () => {
    const { h, notifyCalls, setStatusCalls } = await runBackgroundSuccess([], []);

    assert.strictEqual(h.registrations.length, 2);
    assert.strictEqual(h.registrations[1].models.length, 0);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    const cached = readCache();
    assert.ok(cached, "empty cache written fresh");
    assert.strictEqual(cached!.models.length, 0);
    assert.strictEqual(unhandled.length, 0);
  });

  it("failure with stale cache emits warning notification, re-registers cached IDs, and leaves cache unchanged", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-warn-show", show: validShow, source: "ollama" },
      { id: "zz-warn-fb", show: null, source: "inference" },
    ]);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const router = installFetchRouter({
      list: () => Promise.resolve(new Response("service unavailable", { status: 503 })),
    });

    const h = await bootFactory();
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.deepStrictEqual(notifyCalls, [
      ["Ollama Cloud: refresh failed; using cached models", "warning"],
    ]);
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
    ]);
    assert.deepStrictEqual(registeredIds(h), ["zz-warn-show", "zz-warn-fb"]);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(router.calls.list, 1);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.modelsDev, 0);
    assert.strictEqual(unhandled.length, 0);
  });

  it("network error with stale cache also emits warning notification", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-neterr-cached", show: validShow, source: "ollama" },
    ]);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    installFetchRouter({
      list: () => Promise.reject(new TypeError("network down")),
    });

    const h = await bootFactory();
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.deepStrictEqual(notifyCalls, [
      ["Ollama Cloud: refresh failed; using cached models", "warning"],
    ]);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.deepStrictEqual(registeredIds(h), ["zz-neterr-cached"]);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(unhandled.length, 0);
  });

  it("stale empty cache failure emits error notification", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, []);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    installFetchRouter({
      list: () => Promise.resolve(new Response("service unavailable", { status: 503 })),
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 1);
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.deepStrictEqual(notifyCalls, [["Ollama Cloud: model discovery failed", "error"]]);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.strictEqual(h.registrations.length, 2);
    assert.strictEqual(h.registrations[1].models.length, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(unhandled.length, 0);
  });

  it("cache removed after session_start still warns when previous IDs existed", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-removed-after-start", show: validShow, source: "ollama" },
    ]);
    let listDeferred: DeferredFetch | undefined;
    installFetchRouter({
      list: (init) => {
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      },
    });

    const h = await bootFactory();
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    assert.ok(listDeferred, "background fetch started");

    rmSync(cacheFile());
    listDeferred!.resolve(new Response("service unavailable", { status: 503 }));
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.deepStrictEqual(notifyCalls, [
      ["Ollama Cloud: refresh failed; using cached models", "warning"],
    ]);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.strictEqual(h.registrations.length, 1);
    assert.strictEqual(existsSync(cacheFile()), false);
    assert.strictEqual(unhandled.length, 0);
  });

  it("failure without cache emits error notification and registers nothing", async () => {
    const router = installFetchRouter({
      list: () => Promise.resolve(new Response("service unavailable", { status: 503 })),
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 0);
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.deepStrictEqual(notifyCalls, [["Ollama Cloud: model discovery failed", "error"]]);
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
    ]);
    assert.strictEqual(h.registrations.length, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
    assert.strictEqual(router.calls.list, 1);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(unhandled.length, 0);
  });

  it("session_shutdown aborts pending discovery, clears status immediately, and suppresses late side effects", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-shutdown-cached", show: validShow, source: "ollama" },
    ]);
    const beforeRaw = readFileSync(cacheFile(), "utf-8");
    const router = installFetchRouter({
      list: (init) => {
        const deferred = makeDeferredFetch(init);
        return deferred.promise;
      },
    });

    const h = await bootFactory();
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    assert.strictEqual(router.calls.list, 1);
    assert.strictEqual(router.signals.list[0].aborted, false);

    const shutdownPromise = h.handlers["session_shutdown"][0]();
    assert.strictEqual(router.signals.list[0].aborted, true);
    assert.deepStrictEqual(setStatusCalls.at(-1), ["ollama-cloud", undefined]);
    await shutdownPromise;
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1);
    assert.deepStrictEqual(registeredIds(h), ["zz-shutdown-cached"]);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(setStatusCalls.filter(([, text]) => text === undefined).length, 1);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
    assert.strictEqual(unhandled.length, 0);
  });

  it("repeated session_start aborts the previous run and old settlement cannot clobber new status or slots", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-repeat-cached", show: validShow, source: "ollama" },
    ]);
    const deferreds: DeferredFetch[] = [];
    const router = installFetchRouter({
      list: (init) => {
        const deferred = makeDeferredFetch(init);
        deferreds.push(deferred);
        return deferred.promise;
      },
    });

    const h = await bootFactory();
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);
    await callSessionStart(h, ctx);

    assert.strictEqual(deferreds.length, 2);
    assert.strictEqual(router.signals.list[0].aborted, true);
    assert.strictEqual(router.signals.list[1].aborted, false);
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
    ]);

    await flushTicks();
    assert.strictEqual(setStatusCalls.at(-1)?.[1], "Refreshing Ollama Cloud models...");
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(h.registrations.length, 1);

    abortActiveBackgroundDiscovery();
    assert.strictEqual(router.signals.list[1].aborted, true);
    assert.deepStrictEqual(setStatusCalls.at(-1), ["ollama-cloud", undefined]);
    await flushTicks();

    assert.strictEqual(setStatusCalls.length, 4);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(h.registrations.length, 1);
    assert.strictEqual(unhandled.length, 0);
  });

  it("forced menu refresh aborts active background discovery synchronously, clears status, and proceeds", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-bg-old", show: validShow, source: "ollama" },
    ]);
    const events: string[] = [];
    let backgroundDeferred: DeferredFetch | undefined;
    let listCalls = 0;
    const router = installFetchRouter({
      list: (init) => {
        listCalls++;
        if (listCalls === 1) {
          backgroundDeferred = makeDeferredFetch(init);
          return backgroundDeferred.promise;
        }
        events.push("forced-fetch");
        return Promise.resolve(jsonResponse({ data: [{ id: "zz-forced-new" }] }));
      },
    });

    const h = await bootFactory();
    const { ctx, setStatusCalls, notifyCalls } = createUiCtx({
      onSetStatus: (text) => events.push(text === undefined ? "status-clear" : "status-start"),
    });
    await callSessionStart(h, ctx);
    assert.strictEqual(router.calls.list, 1);
    assert.ok(backgroundDeferred, "background fetch started");
    const backgroundSignal = router.signals.list[0];
    backgroundSignal.addEventListener("abort", () => events.push("abort-bg"), { once: true });

    const menuNotify: Array<[string, string | undefined]> = [];
    const workingMessages: Array<string | undefined> = [];
    const menu = buildMainMenu(
      h.pi,
      fakeTuiTheme,
      fakeSettingsTheme,
      (message, type) => menuNotify.push([message, type]),
      (message) => workingMessages.push(message),
      () => {},
    );
    menu.render(80);
    menu.handleInput?.("\r");
    assert.ok(menu.render(80).some((line) => line.includes("From Ollama API")));
    menu.handleInput?.("\r");

    // Synchronously after menu activation (background fetch still pending).
    assert.strictEqual(backgroundSignal.aborted, true);
    assert.deepStrictEqual(setStatusCalls.at(-1), ["ollama-cloud", undefined]);
    assert.deepStrictEqual(events, [
      "status-start",
      "abort-bg",
      "status-clear",
      "forced-fetch",
    ]);

    await waitFor(() => h.registrations.length === 2);
    await waitFor(() => menuNotify.length === 1);
    await flushTicks();

    assert.deepStrictEqual(registeredIds(h), ["zz-forced-new"]);
    assert.strictEqual(notifyCalls.length, 0, "aborted background sends no outcome notification");
    assert.strictEqual(setStatusCalls.length, 2, "no duplicate status clear from late settlement");
    assert.ok(
      menuNotify.some(
        ([message, type]) => message === "Registered 1 models (1 ollama)" && type === "info",
      ),
      "forced menu refresh reported its result",
    );
    assert.strictEqual(workingMessages.at(-1), undefined);
    assert.deepStrictEqual(
      readCache({ ignoreTTL: true })!.models.map((entry) => entry.id),
      ["zz-forced-new"],
    );
    assert.strictEqual(unhandled.length, 0);
  });
});

describe("index.ts — captured UI safety", () => {
  it("captures ctx.ui once and detached completion never reads a stale ctx.ui getter", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-stale-ui-old", show: validShow, source: "ollama" },
    ]);
    let listDeferred: DeferredFetch | undefined;
    installFetchRouter({
      list: (init) => {
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      },
    });

    const h = await bootFactory();
    const setStatusCalls: Array<[string, string | undefined]> = [];
    const notifyCalls: Array<[string, string]> = [];
    const uiObj = {
      setStatus(key: string, text: string | undefined) {
        setStatusCalls.push([key, text]);
      },
      notify(message: string, type?: "info" | "warning" | "error") {
        notifyCalls.push([message, type ?? "info"]);
      },
    };
    let uiGetterCalls = 0;
    let stale = false;
    const ctx = {
      get ui() {
        uiGetterCalls++;
        if (stale) throw new Error("stale ctx");
        return uiObj;
      },
    } as unknown as ExtensionCommandContext;

    await callSessionStart(h, ctx);
    assert.strictEqual(uiGetterCalls, 1);
    assert.ok(listDeferred, "background fetch started");

    stale = true;
    listDeferred!.resolve(jsonResponse({ data: [{ id: "zz-stale-ui-new" }] }));
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.strictEqual(uiGetterCalls, 1, "ctx.ui getter not read after capture");
    assert.deepStrictEqual(notifyCalls, [["Ollama Cloud: 1 models available", "info"]]);
    assert.strictEqual(setStatusCalls.at(-1)?.[1], undefined);
    assert.deepStrictEqual(registeredIds(h), ["zz-stale-ui-new"]);
    assert.strictEqual(unhandled.length, 0);
  });

  it("throwing captured setStatus/notify methods are caught without unhandled rejections", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-throwing-ui-old", show: validShow, source: "ollama" },
    ]);
    installFetchRouter({
      list: () => Promise.resolve(jsonResponse({ data: [{ id: "zz-throwing-ui-new" }] })),
    });

    const h = await bootFactory();
    const setStatusCalls: Array<[string, string | undefined]> = [];
    const notifyCalls: Array<[string, string | undefined]> = [];
    const throwingUi = {
      setStatus(key: string, text: string | undefined) {
        setStatusCalls.push([key, text]);
        throw new Error("boom setStatus");
      },
      notify(message: string, type?: "info" | "warning" | "error") {
        notifyCalls.push([message, type]);
        throw new Error("boom notify");
      },
    };
    const ctx = { ui: throwingUi } as unknown as ExtensionCommandContext;

    await callSessionStart(h, ctx);
    await waitFor(() => h.registrations.length === 2);
    await waitFor(() => notifyCalls.length === 1);
    await flushTicks();

    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
    ]);
    assert.deepStrictEqual(notifyCalls, [["Ollama Cloud: 1 models available", "info"]]);
    assert.deepStrictEqual(registeredIds(h), ["zz-throwing-ui-new"]);
    assert.ok(readCache() !== null);
    assert.strictEqual(unhandled.length, 0);
  });
});
