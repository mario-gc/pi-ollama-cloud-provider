/**
 * Fallback tests — invalid payload validation preserves existing disk cache.
 *
 * Seeds a valid models-dev.json cache, snapshots it, then mocks fetch with
 * status 200 and an empty models object. forceRefreshModelsDevData() must
 * treat the payload as a fetch failure: return null and leave the existing
 * disk cache byte-for-byte unchanged.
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
import { forceRefreshModelsDevData } from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const EXISTING_MODELS: Record<string, ModelsDevModelData> = {
  "existing-model": {
    name: "Existing Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-modelsdev-invalid-payload-"));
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

describe("forceRefreshModelsDevData — invalid payload shape", () => {
  it("returns null and leaves the existing disk cache byte-for-byte unchanged", async () => {
    seedModelsDevCache(Date.now(), EXISTING_MODELS);
    const seededRaw = readFileSync(modelsDevCacheFile(), "utf-8");

    const fetchMock = mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: {} } }), { status: 200 }),
    );

    const result = await forceRefreshModelsDevData();

    assert.strictEqual(result, null);
    assert.strictEqual(
      readFileSync(modelsDevCacheFile(), "utf-8"),
      seededRaw,
      "existing disk cache must be unchanged after an invalid payload",
    );

    fetchMock.mock.restore();
  });
});
