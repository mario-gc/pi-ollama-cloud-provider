/**
 * Discovery tests — offline mode remains network-free.
 *
 * PI_OFFLINE=1 with seeded models whose IDs are missing from an old
 * models-dev.json cache. discoverModels(pi) must make zero fetch calls and
 * start no cache-miss background refresh.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const OTHER_MODELS: Record<string, ModelsDevModelData> = {
  "other-model": {
    name: "Other Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

function createMockPi() {
  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  const pi = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi, calls };
}

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models-dev.json"), JSON.stringify({ timestamp, models }, null, 2));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-offline-no-fetch-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  process.env.PI_OFFLINE = "1";
});

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("discoverModels — offline mode with old models-dev cache and missing IDs", () => {
  it("makes zero fetch calls and does not start background refreshes", async () => {
    seedModelsDevCache(Date.now() - 8 * 24 * 3600 * 1000, OTHER_MODELS);

    const entries: CacheEntry[] = [
      { id: "cached-model", show: null, source: "modelsdev" },
      { id: "inferred-model", show: null, source: "inference" },
    ];
    writeCache({ timestamp: Date.now(), models: entries });

    const fetchMock = mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: OTHER_MODELS } }), { status: 200 }),
    );

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 2);
    assert.strictEqual(result.sources.modelsdev, 1);
    assert.strictEqual(result.sources.inference, 1);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(fetchMock.mock.calls.length, 0, "offline mode must make zero fetch calls");

    fetchMock.mock.restore();
  });
});
