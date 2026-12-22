/**
 * Fallback tests — session-start trigger with a fresh cache missing a model ID.
 *
 * Seeds models-dev.json with a timestamp 25 hours old (fresh under the 7-day
 * TTL, older than the 24-hour miss throttle) and models that do not contain
 * "missing-model". triggerModelsDevRefreshOnSessionStart() must start exactly
 * one fetch.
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
  ...OLD_MODELS,
  "missing-model": {
    name: "Missing Model",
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-start-missing-"));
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

describe("triggerModelsDevRefreshOnSessionStart — missing model ID", () => {
  it("starts one fetch when cache is over 24 hours old and missing an ID", async () => {
    seedModelsDevCache(Date.now() - 25 * 3600 * 1000, OLD_MODELS);

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    triggerModelsDevRefreshOnSessionStart(["missing-model"]);

    assert.strictEqual(fetchMock.mock.calls.length, 1, "missing model ID starts one refresh");
    assert.ok(resolveFetch, "fetch is in flight");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );
    await Promise.allSettled([fetchMock.mock.calls[0].result]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(fetchMock.mock.calls.length, 1, "only one fetch started");

    fetchMock.mock.restore();
  });
});
