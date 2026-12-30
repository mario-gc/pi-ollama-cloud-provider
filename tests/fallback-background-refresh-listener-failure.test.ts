/**
 * Fallback tests — background refresh listeners stay quiet on failures.
 *
 * Empty agent dir. Direct force/get calls ignore the trigger throttle so the
 * failure variants share one process: rejecting fetch, 503 response, invalid
 * payload, and offline mode. No listener may run and no cache may be written.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  abortModelsDevRefresh,
  forceRefreshModelsDevData,
  getModelsDevData,
  onModelsDevBackgroundRefresh,
  triggerModelsDevRefreshOnSessionStart,
} from "../extensions/ollama-cloud/fallback.ts";

function modelsDevCacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;
let unsubscribers: Array<() => void> = [];
let unhandled: unknown[] = [];

function onUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-listener-failure-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
  unsubscribers = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  abortModelsDevRefresh();
  await flushTicks();
  process.off("unhandledRejection", onUnhandled);
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

function subscribeCounter(): { calls: Array<Map<string, unknown>> } {
  const state = { calls: [] as Array<Map<string, unknown>> };
  unsubscribers.push(
    onModelsDevBackgroundRefresh((data) => {
      state.calls.push(data as Map<string, unknown>);
    }),
  );
  return state;
}

describe("onModelsDevBackgroundRefresh — failure variants", () => {
  it("notifies no listener when a forced refresh fetch rejects", async () => {
    const listener = subscribeCounter();
    mock.method(globalThis, "fetch", () => Promise.reject(new TypeError("network down")));

    const result = await forceRefreshModelsDevData();
    await flushTicks();

    assert.strictEqual(result, null);
    assert.strictEqual(listener.calls.length, 0);
    assert.strictEqual(existsSync(modelsDevCacheFile()), false);
    assert.strictEqual(unhandled.length, 0);
  });

  it("notifies no listener on a 503 forced refresh response", async () => {
    const listener = subscribeCounter();
    mock.method(globalThis, "fetch", async () =>
      new Response("unavailable", { status: 503 }),
    );

    const result = await forceRefreshModelsDevData();
    await flushTicks();

    assert.strictEqual(result, null);
    assert.strictEqual(listener.calls.length, 0);
    assert.strictEqual(existsSync(modelsDevCacheFile()), false);
    assert.strictEqual(unhandled.length, 0);
  });

  it("notifies no listener when getModelsDevData first-run receives an invalid payload", async () => {
    const listener = subscribeCounter();
    mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: {} } }), { status: 200 }),
    );

    const result = await getModelsDevData();
    await flushTicks();

    assert.strictEqual(result.size, 0);
    assert.strictEqual(listener.calls.length, 0);
    assert.strictEqual(existsSync(modelsDevCacheFile()), false);
    assert.strictEqual(unhandled.length, 0);
  });

  it("starts no fetch and notifies no listener in offline mode", async () => {
    process.env.PI_OFFLINE = "1";
    const listener = subscribeCounter();
    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("offline must not fetch"));
    });

    triggerModelsDevRefreshOnSessionStart([]);
    const forced = await forceRefreshModelsDevData();
    const data = await getModelsDevData();
    await flushTicks();

    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(forced, null);
    assert.strictEqual(data.size, 0);
    assert.strictEqual(listener.calls.length, 0);
    assert.strictEqual(existsSync(modelsDevCacheFile()), false);
    assert.strictEqual(unhandled.length, 0);
  });
});
