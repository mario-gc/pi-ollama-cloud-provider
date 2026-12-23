/**
 * Fallback tests — session-start trigger with raw truthy PI_OFFLINE value.
 *
 * With raw PI_OFFLINE=yes (outside pi CLI normalization),
 * triggerModelsDevRefreshOnSessionStart() must start no fetch, even when a
 * stale disk cache exists.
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
import { triggerModelsDevRefreshOnSessionStart } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const STALE_MODELS: Record<string, ModelsDevModelData> = {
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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-start-offline-truthy-"));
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

describe("triggerModelsDevRefreshOnSessionStart — raw PI_OFFLINE=yes", () => {
  it("starts no fetch when PI_OFFLINE=yes", async () => {
    process.env.PI_OFFLINE = "yes";
    seedModelsDevCache(Date.now() - 8 * 24 * 3600 * 1000, STALE_MODELS);

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called in offline mode");
    });

    triggerModelsDevRefreshOnSessionStart([]);

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(fetchMock.mock.calls.length, 0, "offline mode starts no refresh");

    fetchMock.mock.restore();
  });
});
