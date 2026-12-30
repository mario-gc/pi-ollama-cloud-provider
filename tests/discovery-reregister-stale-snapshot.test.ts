/**
 * Discovery tests — stale pre-await snapshot is re-read before building.
 *
 * Registers cache A via cacheOnly discovery, then calls
 * refreshRegisteredModelsFromCache and synchronously writes cache C before the
 * helper's await resumes. The post-await re-read must register configs built
 * from C rather than returning false from the stale A comparison.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  discoverModels,
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
} from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

function createMockPi(): {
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-stale-snapshot-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  resetLastRegisteredModels();
  abortModelsDevRefresh();
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("refreshRegisteredModelsFromCache — stale pre-await snapshot", () => {
  it("registers configs built from the cache re-read after the await", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      join(cacheDir(), "models-dev.json"),
      JSON.stringify({ timestamp: Date.now(), models: {} }, null, 2),
    );

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("helper must not fetch"));
    });

    const { pi, calls } = createMockPi();
    writeCache({
      timestamp: Date.now(),
      models: [{ id: "zz-stale-a", show: null, source: "inference" }],
    });
    const cacheOnly = await discoverModels(pi, { cacheOnly: true, allowBackgroundRefresh: false });
    assert.strictEqual(cacheOnly.error, undefined);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(cacheOnly.modelIds, ["zz-stale-a"]);

    const promise = refreshRegisteredModelsFromCache(pi);
    writeCache({
      timestamp: Date.now(),
      models: [
        { id: "zz-stale-c1", show: null, source: "inference" },
        { id: "zz-stale-c2", show: validShow, source: "ollama" },
      ],
    });
    const rawC = readFileSync(cacheFile(), "utf-8");

    const changed = await promise;

    assert.strictEqual(changed, true);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(
      (calls[1].config.models as Array<{ id: string }>).map((model) => model.id),
      ["zz-stale-c1", "zz-stale-c2"],
    );
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), rawC, "models.json unchanged by helper");
    assert.strictEqual(fetchCalls, 0);
  });
});
