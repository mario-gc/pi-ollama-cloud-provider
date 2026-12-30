/**
 * Index integration tests — session_shutdown while the models.dev listener
 * waits for discovery idle.
 *
 * Stale models.json starts Ollama background discovery (deferred /v1/models)
 * and stale models-dev.json starts a background refresh. Resolving models.dev
 * lets the listener wait in whenDiscoveryIdle(). session_shutdown then aborts
 * discovery and the re-registration controller; settling discovery must not
 * register or notify after teardown.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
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
  model_info: { "test.context_length": 131_072 },
  capabilities: ["thinking"],
};

const OLD_MODELS_DEV = {
  "zz-idle-wait": {
    name: "Idle Wait",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const NEW_MODELS_DEV = {
  "zz-idle-wait": {
    name: "Idle Wait",
    reasoning: true,
    limit: { context: 200_000, output: 77_777 },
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-index-md-rereg-shutdown-idle-"));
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

describe("index.ts — shutdown while listener waits for discovery idle", () => {
  it("performs no post-shutdown registration, notification, or unhandled rejection", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      modelsDevFile(),
      JSON.stringify(
        { timestamp: Date.now() - 8 * 24 * 3600 * 1000, models: OLD_MODELS_DEV },
        null,
        2,
      ),
    );
    writeCache({
      timestamp: Date.now() - 2 * CACHE_TTL_MS,
      models: [{ id: "zz-idle-wait", show: null, source: "modelsdev" }],
    });
    const modelsJsonBefore = readFileSync(cacheFile(), "utf-8");

    let listDeferred: DeferredFetch | undefined;
    let listSignal: AbortSignal | undefined;
    let modelsDevDeferred: DeferredFetch | undefined;
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        listSignal = init?.signal ?? undefined;
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      }
      if (url === "https://ollama.com/api/show") {
        return Promise.resolve(jsonResponse(validShow));
      }
      if (url === "https://models.dev/api.json") {
        modelsDevDeferred = makeDeferredFetch(init);
        return modelsDevDeferred.promise;
      }
      return Promise.reject(new Error("unexpected fetch " + url));
    });

    const h = await bootFactory();
    assert.strictEqual(h.registrations.length, 1);

    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    const handler = h.handlers["session_start"]?.[0];
    assert.ok(handler);
    await handler(undefined, ctx);

    assert.ok(listDeferred, "Ollama discovery in flight");
    assert.ok(modelsDevDeferred, "models.dev refresh in flight");

    modelsDevDeferred!.resolve(
      jsonResponse({ "ollama-cloud": { models: NEW_MODELS_DEV } }),
    );
    await waitFor(() => readFileSync(modelsDevFile(), "utf-8").includes("77777"));
    await flushTicks();

    assert.strictEqual(h.registrations.length, 1, "listener waits for discovery idle");

    await callSessionShutdown(h);
    assert.strictEqual(listSignal?.aborted, true, "shutdown aborts session discovery");

    await flushTicks();

    assert.strictEqual(h.registrations.length, 1, "no post-shutdown registration");
    assert.strictEqual(notifyCalls.length, 0);
    assert.deepStrictEqual(setStatusCalls, [
      ["ollama-cloud", "Refreshing Ollama Cloud models..."],
      ["ollama-cloud", undefined],
    ]);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), modelsJsonBefore);
    assert.strictEqual(unhandled.length, 0);
  });
});
