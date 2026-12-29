/**
 * Fallback tests — disk-only models.dev read with no cache on disk.
 *
 * getModelsDevData({ allowNetwork: false }) must return an empty Map, fetch
 * nothing (even with allowBackgroundRefresh defaulting to true), and never
 * create the cache directory.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts starts clean.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getModelsDevData, abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-fallback-disk-only-missing-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  abortModelsDevRefresh();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("getModelsDevData — disk-only read with no cache", () => {
  it("returns an empty Map with zero fetches and creates no cache directory", async () => {
    const fetchMock = mock.method(globalThis, "fetch", () => {
      throw new Error("fetch must not be called");
    });

    const data = await getModelsDevData({ allowBackgroundRefresh: false, allowNetwork: false });
    await flushTicks();

    assert.strictEqual(data.size, 0);
    assert.strictEqual(fetchMock.mock.calls.length, 0);
    assert.strictEqual(existsSync(join(tempDir, "cache")), false);

    fetchMock.mock.restore();
  });

  it("allowNetwork: false suppresses refresh even with default allowBackgroundRefresh true", async () => {
    const fetchMock = mock.method(globalThis, "fetch", () => {
      throw new Error("fetch must not be called");
    });

    const data = await getModelsDevData({ allowNetwork: false });
    await flushTicks();

    assert.strictEqual(data.size, 0);
    assert.strictEqual(fetchMock.mock.calls.length, 0);
    assert.strictEqual(existsSync(join(tempDir, "cache")), false);

    fetchMock.mock.restore();
  });
});
