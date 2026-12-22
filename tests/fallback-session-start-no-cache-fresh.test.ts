/**
 * Fallback tests — session-start trigger with no cache and no prior attempt.
 *
 * Empty cache dir and lastRefreshAttemptAt unset. Call
 * triggerModelsDevRefreshOnSessionStart() directly with a succeeding fetch
 * mock: exactly one fetch must start and write models-dev.json.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts starts empty.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { triggerModelsDevRefreshOnSessionStart } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const SAMPLE_MODELS: Record<string, ModelsDevModelData> = {
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    reasoning: true,
    limit: { context: 1_048_576, output: 1_048_576 },
    modalities: { input: ["text"] },
  },
};

function modelsDevCacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-start-nocache-fresh-"));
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

describe("triggerModelsDevRefreshOnSessionStart — no cache, no prior attempt", () => {
  it("starts one fetch and writes the disk cache", async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: SAMPLE_MODELS } }), { status: 200 }),
    );

    triggerModelsDevRefreshOnSessionStart([]);

    assert.strictEqual(fetchMock.mock.calls.length, 1, "no cache starts one refresh");

    await Promise.allSettled([fetchMock.mock.calls[0].result]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    let written = false;
    let raw: { timestamp: number; models: Record<string, unknown> } | null = null;
    for (let i = 0; i < 100 && !written; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (existsSync(modelsDevCacheFile())) {
        raw = JSON.parse(readFileSync(modelsDevCacheFile(), "utf-8"));
        written = Math.abs(raw!.timestamp - Date.now()) < 5_000;
      }
    }
    assert.ok(written, "models-dev.json was written by the background refresh");
    assert.deepStrictEqual(raw!.models, SAMPLE_MODELS, "disk cache holds the fetched models");
    assert.strictEqual(fetchMock.mock.calls.length, 1, "only one fetch started");

    fetchMock.mock.restore();
  });
});
