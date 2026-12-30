/**
 * Index integration tests — fresh models.json re-registers after a successful
 * background models.dev refresh.
 *
 * Fresh models.json suppresses Ollama discovery; stale models-dev.json starts
 * a deferred background refresh on session_start. After resolving the fetch,
 * the models.dev listener re-registers once with updated metadata without any
 * status or notification.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import { abortActiveMenuRefresh } from "../extensions/ollama-cloud/menu.ts";
import {
  abortActiveBackgroundDiscovery,
  resetLastRegisteredModels,
  trackBackgroundDiscovery,
} from "../extensions/ollama-cloud/discovery.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

const OLD_MODELS_DEV = {
  "zz-md-model": {
    name: "MD Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const NEW_MODELS_DEV = {
  "zz-md-model": {
    name: "MD Model",
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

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
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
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

function seedModelsDev(timestamp: number, models: Record<string, unknown>): void {
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(modelsDevFile(), JSON.stringify({ timestamp, models }, null, 2));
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

function createUiCtx(): {
  ctx: ExtensionCommandContext;
  setStatusCalls: Array<[string, string | undefined]>;
  notifyCalls: Array<[string, string]>;
} {
  const setStatusCalls: Array<[string, string | undefined]> = [];
  const notifyCalls: Array<[string, string]> = [];
  const ui = {
    setStatus(key: string, text: string | undefined) {
      setStatusCalls.push([key, text]);
    },
    notify(message: string, type?: "info" | "warning" | "error") {
      notifyCalls.push([message, type ?? "info"]);
    },
  };
  const ctx = { ui } as unknown as ExtensionCommandContext;
  return { ctx, setStatusCalls, notifyCalls };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-index-md-rereg-fresh-"));
  harnesses = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  for (const h of harnesses) {
    try {
      await callSessionShutdown(h);
    } catch {
      // ignore cleanup handler errors
    }
  }
  harnesses = [];
  abortActiveBackgroundDiscovery();
  trackBackgroundDiscovery(null);
  abortModelsDevRefresh();
  abortActiveMenuRefresh();
  resetLastRegisteredModels();
  await flushTicks();
  process.off("unhandledRejection", onUnhandled);
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("index.ts — models.dev background re-registration with fresh models.json", () => {
  it("re-registers updated metadata without status or notifications", async () => {
    seedModelsDev(Date.now() - 8 * 24 * 3600 * 1000, OLD_MODELS_DEV);
    seedModelsJson(Date.now(), [
      { id: "zz-md-model", show: null, source: "modelsdev" },
      { id: "zz-show-model", show: validShow, source: "ollama" },
    ]);
    const modelsJsonBefore = readFileSync(cacheFile(), "utf-8");

    let modelsDevDeferred: DeferredFetch | undefined;
    const router = installFetchRouter({
      list: () => Promise.reject(new Error("fresh cache must not fetch /v1/models")),
      modelsDev: (init) => {
        modelsDevDeferred = makeDeferredFetch(init);
        return modelsDevDeferred.promise;
      },
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 1);
    const initial = h.registrations[0].models.find((model) => model.id === "zz-md-model")!;
    assert.strictEqual(initial.maxTokens, 32_768);
    assert.strictEqual(initial.reasoning, false);

    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    await callSessionStart(h, ctx);

    assert.strictEqual(router.calls.modelsDev, 1, "stale models.dev cache starts a refresh");
    assert.strictEqual(router.calls.list, 0, "fresh cache starts no Ollama discovery");
    assert.strictEqual(setStatusCalls.length, 0);
    assert.strictEqual(notifyCalls.length, 0);
    assert.strictEqual(h.registrations.length, 1);

    modelsDevDeferred!.resolve(
      jsonResponse({ "ollama-cloud": { models: NEW_MODELS_DEV } }),
    );
    await waitFor(() => h.registrations.length === 2);
    await flushTicks();

    assert.strictEqual(h.registrations.length, 2);
    const latest = h.registrations[1].models.find((model) => model.id === "zz-md-model")!;
    assert.strictEqual(latest.maxTokens, 65_536);
    assert.strictEqual(latest.reasoning, true);
    assert.deepStrictEqual(latest.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
    assert.strictEqual(setStatusCalls.length, 0, "models.dev-only path emits no status");
    assert.strictEqual(notifyCalls.length, 0, "models.dev-only path emits no notification");
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), modelsJsonBefore);
    assert.strictEqual(router.calls.list, 0);
    assert.strictEqual(router.calls.show, 0);
    assert.strictEqual(router.calls.other, 0);
    assert.strictEqual(unhandled.length, 0);
    assert.strictEqual(existsSync(modelsDevFile()), true);
  });
});
