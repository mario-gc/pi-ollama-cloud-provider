/**
 * Discovery tests — offline mode with raw truthy PI_OFFLINE value.
 *
 * PI_OFFLINE=yes (raw, outside pi CLI normalization) must take the offline
 * path: register cached models with matching sources and make zero fetch calls.
 *
 * node --test runs each file in its own process, so the module-level cache in
 * fallback.ts starts empty.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";

function createMockPi() {
  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  const pi = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi, calls };
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-offline-truthy-"));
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

describe("discoverModels — raw PI_OFFLINE=yes", () => {
  it("registers cached models with matching sources and makes zero fetch calls", async () => {
    process.env.PI_OFFLINE = "yes";

    const entries: CacheEntry[] = [
      { id: "modelsdev-model", show: null, source: "modelsdev" },
      { id: "inference-model", show: null, source: "inference" },
    ];
    const expiredTimestamp = Date.now() - 2 * 60 * 60 * 1000; // 2 hours > 1-hour TTL
    writeCache({ timestamp: expiredTimestamp, models: entries });

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("fetch must not be called in offline mode");
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 1, inference: 1 });
    assert.strictEqual(calls.length, 1, "registerProvider should be called once");
    const models = calls[0].config.models as Array<Record<string, unknown>>;
    assert.strictEqual(models.length, 2);
    assert.strictEqual(fetchMock.mock.calls.length, 0, "offline mode must make zero fetch calls");

    fetchMock.mock.restore();
  });
});
