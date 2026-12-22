/**
 * Fallback tests — session-start trigger with a stale disk cache.
 *
 * Seeds models-dev.json with an expired timestamp. triggerModelsDevRefreshOnSessionStart()
 * must start exactly one background fetch; after the fetch settles the disk
 * cache updates with the fetched models and a fresh timestamp.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty and the disk seed is actually read.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { triggerModelsDevRefreshOnSessionStart } from "../extensions/ollama-cloud/fallback.ts";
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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-start-stale-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("triggerModelsDevRefreshOnSessionStart — stale disk cache", () => {
  it("starts one fetch and updates the disk cache after it settles", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000; // 8 days — expired
    seedModelsDevCache(staleTimestamp, OLD_MODELS);

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    triggerModelsDevRefreshOnSessionStart([]);

    assert.strictEqual(fetchMock.mock.calls.length, 1, "stale cache starts one refresh");
    assert.ok(resolveFetch, "fetch is in flight");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );

    await Promise.allSettled([fetchMock.mock.calls[0].result]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    let updated = false;
    let raw: { timestamp: number; models: Record<string, unknown> } | null = null;
    for (let i = 0; i < 100 && !updated; i++) {
      await new Promise((r) => setTimeout(r, 10));
      raw = JSON.parse(readFileSync(modelsDevCacheFile(), "utf-8"));
      updated = Math.abs(raw!.timestamp - Date.now()) < 5_000 && raw!.models["new-model"] !== undefined;
    }
    assert.ok(updated, "disk cache was refreshed in the background");
    assert.deepStrictEqual(raw!.models, NEW_MODELS, "disk cache holds the fetched models");
    assert.strictEqual(fetchMock.mock.calls.length, 1, "only one fetch started");

    fetchMock.mock.restore();
  });
});
