/**
 * Index integration tests — listener re-registration errors are caught.
 *
 * pi.registerProvider throws on the listener's re-registration after the
 * factory registration succeeds. The listener catches the error with no
 * unhandled rejection and no UI calls.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import { abortActiveMenuRefresh } from "../extensions/ollama-cloud/menu.ts";
import {
  abortActiveBackgroundDiscovery,
  resetLastRegisteredModels,
  trackBackgroundDiscovery,
} from "../extensions/ollama-cloud/discovery.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const OLD_MODELS_DEV = {
  "zz-error-model": {
    name: "Error Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const NEW_MODELS_DEV = {
  "zz-error-model": {
    name: "Error Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

type EventHandler = (event?: unknown, ctx?: unknown) => Promise<void> | void;

interface Harness {
  pi: ExtensionAPI;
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

async function bootFactory(options: {
  registerProviderImpl?: (name: string, config: Record<string, unknown>, attempt: number) => void;
} = {}): Promise<Harness> {
  const handlers: Harness["handlers"] = {};
  let attempts = 0;
  const piMock = {
    registerProvider(name: string, config: Record<string, unknown>) {
      attempts++;
      options.registerProviderImpl?.(name, config, attempts);
    },
    on(event: string, handler: EventHandler) {
      (handlers[event] ??= []).push(handler);
    },
    registerCommand(_name: string, _opts: unknown) {},
  };
  const h: Harness = { pi: piMock as unknown as ExtensionAPI, handlers };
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-index-md-rereg-error-"));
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

describe("index.ts — listener re-registration error is caught", () => {
  it("produces no unhandled rejection and no UI calls", async () => {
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
      timestamp: Date.now(),
      models: [{ id: "zz-error-model", show: null, source: "modelsdev" }],
    });

    let attempts = 0;
    const recorded: Array<{ name: string; models: Array<Record<string, unknown>> }> = [];
    const h = await bootFactory({
      registerProviderImpl: (name, config, attempt) => {
        attempts = attempt;
        if (attempt === 1) {
          recorded.push({ name, models: (config.models as Array<Record<string, unknown>>) ?? [] });
          return;
        }
        throw new Error("registerProvider boom");
      },
    });
    assert.strictEqual(recorded.length, 1);

    let modelsDevDeferred: DeferredFetch | undefined;
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://models.dev/api.json") {
        modelsDevDeferred = makeDeferredFetch(init);
        return modelsDevDeferred.promise;
      }
      if (url === "https://ollama.com/v1/models") {
        return Promise.reject(new Error("fresh cache must not fetch /v1/models"));
      }
      return Promise.reject(new Error("unexpected fetch " + url));
    });

    const { ctx, setStatusCalls, notifyCalls } = createUiCtx();
    const handler = h.handlers["session_start"]?.[0];
    assert.ok(handler);
    await handler(undefined, ctx);
    assert.ok(modelsDevDeferred, "models.dev fetch in flight");

    modelsDevDeferred!.resolve(
      jsonResponse({ "ollama-cloud": { models: NEW_MODELS_DEV } }),
    );
    await waitFor(() => attempts === 2);
    await flushTicks();

    assert.strictEqual(attempts, 2, "listener attempted the re-registration");
    assert.strictEqual(recorded.length, 1, "only the factory registration succeeded");
    assert.strictEqual(unhandled.length, 0, "listener error produced no unhandled rejection");
    assert.strictEqual(setStatusCalls.length, 0);
    assert.strictEqual(notifyCalls.length, 0);
  });
});
