/**
 * Fallback tests — abort-resolve race leaves disk and memory caches unchanged.
 *
 * Seeds an 8-day-old models-dev.json and starts a trigger refresh whose fetch
 * ignores abort and resolves 200 after abortModelsDevRefresh(). The post-parse
 * abort guard must prevent the disk write and memory update, and no listener
 * may run.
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
  getModelsDevData,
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-listener-abort-resolve-"));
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

describe("abort-resolve race — post-parse guard", () => {
  it("does not write disk/memory caches or notify listeners after abort", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000;
    seedModelsDevCache(staleTimestamp, OLD_MODELS);
    const seededRaw = readFileSync(modelsDevCacheFile(), "utf-8");

    let listenerCalls = 0;
    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        listenerCalls++;
      }),
    );

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    triggerModelsDevRefreshOnSessionStart([]);
    assert.strictEqual(fetchMock.mock.calls.length, 1);
    assert.ok(resolveFetch);

    abortModelsDevRefresh();
    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );
    await fetchMock.mock.calls[0].result;
    await flushTicks();

    assert.strictEqual(listenerCalls, 0);
    const afterRaw = readFileSync(modelsDevCacheFile(), "utf-8");
    assert.strictEqual(afterRaw, seededRaw, "disk cache unchanged");
    const raw = JSON.parse(afterRaw) as { timestamp: number };
    assert.strictEqual(raw.timestamp, staleTimestamp);

    const memory = await getModelsDevData({ allowNetwork: false });
    assert.ok(memory.has("old-model"), "memory cache still holds the stale model");
    assert.ok(!memory.has("new-model"), "memory cache was not updated");
    assert.strictEqual(unhandled.length, 0);
  });
});
