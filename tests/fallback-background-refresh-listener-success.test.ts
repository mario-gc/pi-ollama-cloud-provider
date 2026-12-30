/**
 * Fallback tests — background refresh listeners on a successful refresh.
 *
 * Seeds an 8-day-old stale models-dev.json. A background trigger starts the
 * refresh and forceRefreshModelsDevData() joins the same promise. Listeners
 * (one throwing synchronously, one returning a rejected promise, one
 * recording) must run once after the cache write and memory update without
 * rejecting the shared refresh promise or producing unhandled rejections.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  abortModelsDevRefresh,
  forceRefreshModelsDevData,
  onModelsDevBackgroundRefresh,
  triggerModelsDevRefreshOnSessionStart,
} from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const OLD_MODELS: Record<string, ModelsDevModelData> = {
  "old-model": {
    name: "Old Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const NEW_MODELS: Record<string, ModelsDevModelData> = {
  "new-model": {
    name: "New Model",
    reasoning: true,
    limit: { context: 256_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models-dev.json"), JSON.stringify({ timestamp, models }, null, 2));
}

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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-listener-success-"));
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

describe("onModelsDevBackgroundRefresh — successful refresh", () => {
  it("notifies once after write/memory update and isolates listener failures", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000;
    seedModelsDevCache(staleTimestamp, OLD_MODELS);

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    const calls: string[] = [];
    const maps: Array<Map<string, ModelsDevModelData>> = [];
    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        calls.push("sync-throw");
        throw new Error("sync listener boom");
      }),
    );
    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        calls.push("reject");
        return Promise.reject(new Error("async listener boom"));
      }),
    );
    unsubscribers.push(
      onModelsDevBackgroundRefresh((data) => {
        calls.push("record");
        maps.push(data);
      }),
    );

    triggerModelsDevRefreshOnSessionStart([]);
    const done = forceRefreshModelsDevData();
    assert.strictEqual(fetchMock.mock.calls.length, 1, "background trigger started one fetch");

    await flushTicks();
    assert.deepStrictEqual(calls, [], "listeners not notified before fetch resolves");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );
    const result = await done;
    await flushTicks();

    assert.ok(result, "shared refresh promise resolves");
    assert.ok(result!.has("new-model"));
    assert.deepStrictEqual(calls, ["sync-throw", "reject", "record"]);
    assert.strictEqual(maps.length, 1);
    assert.ok(maps[0].has("new-model"));
    assert.ok(!maps[0].has("old-model"));

    const raw = JSON.parse(readFileSync(modelsDevCacheFile(), "utf-8")) as {
      timestamp: number;
      models: Record<string, unknown>;
    };
    assert.deepStrictEqual(raw.models, NEW_MODELS);
    assert.ok(Math.abs(raw.timestamp - Date.now()) < 5_000);
    assert.strictEqual(unhandled.length, 0);

    const unsubscribe = unsubscribers[0];
    assert.doesNotThrow(() => {
      unsubscribe();
      unsubscribe();
    }, "unsubscribe is idempotent");
  });
});
