/**
 * Discovery tests — discovery in-flight and idle tracking.
 *
 * Covers deferred success, caller abort, and unexpected registerProvider
 * throw. whenDiscoveryIdle() resolves immediately at count 0 and resolves all
 * waiters together when the active discovery count drops to 0.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  discoverModels,
  DISCOVERY_ABORTED_ERROR,
  isDiscoveryInFlight,
  resetLastRegisteredModels,
  whenDiscoveryIdle,
} from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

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
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
}

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function seedModelsDev(): void {
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(
    join(cacheDir(), "models-dev.json"),
    JSON.stringify({ timestamp: Date.now(), models: {} }, null, 2),
  );
}

function createRecordingPi(): {
  pi: ExtensionAPI;
  calls: Array<{ name: string; config: Record<string, unknown> }>;
} {
  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  const pi = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi: pi as unknown as ExtensionAPI, calls };
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-discovery-idle-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  resetLastRegisteredModels();
  abortModelsDevRefresh();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("discovery idle tracking", () => {
  it("resolves all waiters together when a deferred discovery settles", async () => {
    seedModelsDev();
    let listDeferred: DeferredFetch | undefined;
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      }
      if (url === "https://ollama.com/api/show") {
        return Promise.resolve(jsonResponse(validShow));
      }
      return Promise.reject(new Error("unexpected fetch " + url));
    });

    const { pi, calls } = createRecordingPi();
    const discovery = discoverModels(pi, { force: true });
    assert.ok(listDeferred, "/v1/models fetch started");
    assert.strictEqual(isDiscoveryInFlight(), true);

    let resolved1 = false;
    let resolved2 = false;
    const waiter1 = whenDiscoveryIdle().then(() => {
      resolved1 = true;
    });
    const waiter2 = whenDiscoveryIdle().then(() => {
      resolved2 = true;
    });

    await flushTicks();
    assert.strictEqual(resolved1, false);
    assert.strictEqual(resolved2, false);
    assert.strictEqual(isDiscoveryInFlight(), true);

    listDeferred!.resolve(jsonResponse({ data: [{ id: "zz-idle-a" }] }));
    const result = await discovery;
    await Promise.all([waiter1, waiter2]);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(resolved1, true);
    assert.strictEqual(resolved2, true);
    assert.strictEqual(isDiscoveryInFlight(), false);
    assert.strictEqual(calls.length, 1);
  });

  it("resolves waiters after a caller abort settles the discovery", async () => {
    seedModelsDev();
    let listDeferred: DeferredFetch | undefined;
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      }
      return Promise.reject(new Error("unexpected fetch " + url));
    });

    const { pi, calls } = createRecordingPi();
    const controller = new AbortController();
    const discovery = discoverModels(pi, { force: true, signal: controller.signal });
    assert.ok(listDeferred, "/v1/models fetch started");
    assert.strictEqual(isDiscoveryInFlight(), true);

    let resolved1 = false;
    let resolved2 = false;
    const waiter1 = whenDiscoveryIdle().then(() => {
      resolved1 = true;
    });
    const waiter2 = whenDiscoveryIdle().then(() => {
      resolved2 = true;
    });

    await flushTicks();
    assert.strictEqual(resolved1, false);
    assert.strictEqual(resolved2, false);

    controller.abort();
    const result = await discovery;
    await Promise.all([waiter1, waiter2]);

    assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
    assert.strictEqual(resolved1, true);
    assert.strictEqual(resolved2, true);
    assert.strictEqual(isDiscoveryInFlight(), false);
    assert.strictEqual(calls.length, 0);
  });

  it("decrements count and resolves waiters after an unexpected registerProvider throw", async () => {
    seedModelsDev();
    writeCache({
      timestamp: Date.now(),
      models: [{ id: "zz-idle-throw", show: null, source: "inference" }],
    });

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("unexpected fetch"));
    });
    const pi = {
      registerProvider() {
        throw new Error("registerProvider boom");
      },
    } as unknown as ExtensionAPI;

    const discovery = discoverModels(pi, { cacheOnly: true, allowBackgroundRefresh: false });
    assert.strictEqual(isDiscoveryInFlight(), true);

    let idleResolved = false;
    const idle = whenDiscoveryIdle().then(() => {
      idleResolved = true;
    });
    assert.strictEqual(idleResolved, false, "waiter waits while discovery is still active");
    const rejection = discovery.then(
      () => {
        throw new Error("expected discovery rejection");
      },
      (err: unknown) => err,
    );

    const err = await rejection;
    await idle;

    assert.ok(err instanceof Error);
    assert.match(err.message, /registerProvider boom/);
    assert.strictEqual(idleResolved, true);
    assert.strictEqual(isDiscoveryInFlight(), false);
    assert.strictEqual(fetchCalls, 0);
  });

  it("whenDiscoveryIdle resolves immediately when no discovery is active", async () => {
    assert.strictEqual(isDiscoveryInFlight(), false);
    let resolved = false;
    await whenDiscoveryIdle().then(() => {
      resolved = true;
    });
    assert.strictEqual(resolved, true);
  });
});
