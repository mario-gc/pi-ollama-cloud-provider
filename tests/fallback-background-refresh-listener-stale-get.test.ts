/**
 * Fallback tests — stale-cache getModelsDevData background refresh notifies.
 *
 * Seeds an 8-day-old models-dev.json; getModelsDevData({ allowBackgroundRefresh:
 * true }) serves the stale map and starts a background refresh. Resolving the
 * deferred fetch with a new payload notifies the listener once.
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
  getModelsDevData,
  onModelsDevBackgroundRefresh,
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-listener-stale-get-"));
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

describe("getModelsDevData — stale background refresh listeners", () => {
  it("notifies the listener once with the refreshed map", async () => {
    seedModelsDevCache(Date.now() - 8 * 24 * 3600 * 1000, OLD_MODELS);

    const seen: Array<Map<string, ModelsDevModelData>> = [];
    unsubscribers.push(
      onModelsDevBackgroundRefresh((data) => {
        seen.push(data);
      }),
    );

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    const stale = await getModelsDevData({ allowBackgroundRefresh: true });
    assert.ok(stale.has("old-model"));
    assert.strictEqual(fetchMock.mock.calls.length, 1);
    await flushTicks();
    assert.strictEqual(seen.length, 0, "stale map served before refresh settles");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );
    await waitFor(() => seen.length === 1);
    await flushTicks();

    assert.strictEqual(seen.length, 1);
    assert.ok(seen[0].has("new-model"));
    assert.ok(!seen[0].has("old-model"));
    assert.strictEqual(unhandled.length, 0);
  });
});
