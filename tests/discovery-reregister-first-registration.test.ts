/**
 * Discovery tests — first helper call with no tracked registration.
 *
 * Fresh process with lastRegisteredModels === null and a seeded models.json:
 * refreshRegisteredModelsFromCache registers once and returns true with zero
 * fetches and no models.json write.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
} from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-first-"));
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

describe("refreshRegisteredModelsFromCache — first registration", () => {
  it("registers once and returns true when models.json exists and tracking is empty", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      join(cacheDir(), "models-dev.json"),
      JSON.stringify({ timestamp: Date.now(), models: {} }, null, 2),
    );
    writeCache({
      timestamp: Date.now(),
      models: [
        { id: "zz-first-reg-a", show: null, source: "inference" },
        { id: "zz-first-reg-b", show: null, source: "inference" },
      ],
    });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("helper must not fetch"));
    });

    const { pi, calls } = createMockPi();
    const changed = await refreshRegisteredModelsFromCache(pi);

    assert.strictEqual(changed, true);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      (calls[0].config.models as Array<{ id: string }>).map((m) => m.id),
      ["zz-first-reg-a", "zz-first-reg-b"],
    );
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });
});
