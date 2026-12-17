/**
 * Fallback tests — forced refresh joins an in-flight background refresh.
 *
 * Seeds an 8-day-old stale models-dev.json. getModelsDevData() serves the
 * stale cache and starts a background refresh. While that fetch is pending,
 * forceRefreshModelsDevData() must join the same in-flight request instead of
 * starting a second fetch, then resolve with the refreshed data.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty and the disk seed is actually read.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getModelsDevData, forceRefreshModelsDevData } from "../extensions/ollama-cloud/fallback.ts";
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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-modelsdev-force-inflight-"));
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

describe("forceRefreshModelsDevData — joins an in-flight background refresh", () => {
  it("causes only one fetch and resolves with refreshed data", async () => {
    seedModelsDevCache(Date.now() - 8 * 24 * 3600 * 1000, OLD_MODELS);

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    const stale = await getModelsDevData();
    assert.ok(stale.has("old-model"), "stale data is served while refresh is pending");
    assert.strictEqual(fetchMock.mock.calls.length, 1, "background refresh started one fetch");

    const forcedPromise = forceRefreshModelsDevData();
    assert.strictEqual(fetchMock.mock.calls.length, 1, "forced refresh joined the in-flight fetch");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );

    const forced = await forcedPromise;
    assert.ok(forced, "forced refresh resolves with refreshed data");
    assert.ok(forced!.has("new-model"));
    assert.ok(!forced!.has("old-model"));
    assert.strictEqual(fetchMock.mock.calls.length, 1, "only one fetch occurred in total");

    fetchMock.mock.restore();
  });
});
