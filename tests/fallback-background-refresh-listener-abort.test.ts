/**
 * Fallback tests — aborting an in-flight background refresh notifies no one.
 *
 * Seeds an 8-day-old models-dev.json, starts a trigger refresh whose fetch
 * rejects on abort, then calls abortModelsDevRefresh(). The fetch signal must
 * abort, no listener runs, and the disk cache stays unchanged.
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-listener-abort-"));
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

describe("abortModelsDevRefresh — background listener", () => {
  it("aborts the fetch, notifies no listener, and leaves the disk cache unchanged", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000;
    seedModelsDevCache(staleTimestamp, OLD_MODELS);
    const seededRaw = readFileSync(modelsDevCacheFile(), "utf-8");

    let listenerCalls = 0;
    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        listenerCalls++;
      }),
    );

    let fetchSignal: AbortSignal | undefined;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      (_url: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal ?? undefined;
        fetchSignal = signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted", "AbortError")),
            { once: true },
          );
        });
      },
    );

    triggerModelsDevRefreshOnSessionStart([]);
    assert.strictEqual(fetchMock.mock.calls.length, 1);
    assert.ok(fetchSignal);
    assert.strictEqual(fetchSignal!.aborted, false);

    abortModelsDevRefresh();
    assert.strictEqual(fetchSignal!.aborted, true);

    await flushTicks();

    assert.strictEqual(listenerCalls, 0);
    assert.strictEqual(readFileSync(modelsDevCacheFile(), "utf-8"), seededRaw);
    assert.strictEqual(unhandled.length, 0);
  });
});
