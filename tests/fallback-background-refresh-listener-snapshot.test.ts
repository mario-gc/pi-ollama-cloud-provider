/**
 * Fallback tests — listener snapshot semantics and unsubscribe idempotency.
 *
 * Seeds an 8-day-old stale models-dev.json. Listener A unsubscribes listener
 * B during the first notification; B still runs once because notification
 * iterates a snapshot. After advancing Date.now() beyond the 7-day TTL, a
 * second background refresh notifies only A.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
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

const FIRST_MODELS: Record<string, ModelsDevModelData> = {
  "first-model": {
    name: "First Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const SECOND_MODELS: Record<string, ModelsDevModelData> = {
  "second-model": {
    name: "Second Model",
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

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition met within 5s");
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-listener-snapshot-"));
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

describe("notifyBackgroundRefreshListeners — snapshot semantics", () => {
  it("runs listeners present at notification start and skips unsubscribed ones later", async () => {
    seedModelsDevCache(Date.now() - 8 * 24 * 3600 * 1000, OLD_MODELS);

    let countA = 0;
    let countB = 0;
    let unsubscribeB: (() => void) | undefined;

    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        countA++;
        unsubscribeB?.();
      }),
    );
    const bUnsub = onModelsDevBackgroundRefresh(() => {
      countB++;
    });
    unsubscribeB = bUnsub;
    unsubscribers.push(bUnsub);

    let payload: Record<string, unknown> = FIRST_MODELS;
    const fetchMock = mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: payload } }), { status: 200 }),
    );

    triggerModelsDevRefreshOnSessionStart([]);
    await waitFor(() => countA === 1 && countB === 1);
    await flushTicks();
    assert.strictEqual(fetchMock.mock.calls.length, 1);

    const realDateNow = Date.now;
    const baseNow = realDateNow();
    try {
      Date.now = () => baseNow + 8 * 24 * 3600 * 1000;
      payload = SECOND_MODELS;
      triggerModelsDevRefreshOnSessionStart([]);
      await waitFor(() => countA === 2);
      await flushTicks();
    } finally {
      Date.now = realDateNow;
    }

    assert.strictEqual(countA, 2, "listener A runs on both notifications");
    assert.strictEqual(countB, 1, "listener B only ran from the first notification snapshot");
    assert.strictEqual(fetchMock.mock.calls.length, 2);
    assert.strictEqual(unhandled.length, 0);
  });
});
