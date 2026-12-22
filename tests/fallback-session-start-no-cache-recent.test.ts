/**
 * Fallback tests — session-start trigger with no cache and a recent failed attempt.
 *
 * Empty cache dir; mock fetch to fail. getModelsDevData() performs the
 * synchronous first-run fetch and sets lastRefreshAttemptAt without writing a
 * cache file. triggerModelsDevRefreshOnSessionStart() must not start a second
 * fetch and the cache file must stay absent.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts starts empty.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getModelsDevData,
  triggerModelsDevRefreshOnSessionStart,
} from "../extensions/ollama-cloud/fallback.ts";

function modelsDevCacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-start-nocache-recent-"));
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

describe("triggerModelsDevRefreshOnSessionStart — no cache, recent failed attempt", () => {
  it("starts no second fetch and leaves the cache file absent", async () => {
    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("network down");
    });

    const result = await getModelsDevData();
    assert.strictEqual(result.size, 0, "failed first-run fetch returns an empty map");
    assert.strictEqual(fetchMock.mock.calls.length, 1, "first-run sync fetch attempted once");
    assert.strictEqual(existsSync(modelsDevCacheFile()), false, "no cache file written on failure");

    triggerModelsDevRefreshOnSessionStart([]);

    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(fetchMock.mock.calls.length, 1, "session start does not retry immediately");
    assert.strictEqual(existsSync(modelsDevCacheFile()), false, "cache file stays absent");

    fetchMock.mock.restore();
  });
});
