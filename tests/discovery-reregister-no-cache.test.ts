/**
 * Discovery tests — helper with no models.json cache.
 *
 * No models.json: refreshRegisteredModelsFromCache returns false without
 * registering, fetching, or throwing.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
} from "../extensions/ollama-cloud/discovery.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-no-cache-"));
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

describe("refreshRegisteredModelsFromCache — no cache", () => {
  it("returns false with no registration and no fetch", async () => {
    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("helper must not fetch"));
    });
    const calls: unknown[] = [];
    const pi = {
      registerProvider(name: string, config: Record<string, unknown>) {
        calls.push({ name, config });
      },
    } as unknown as ExtensionAPI;

    const changed = await refreshRegisteredModelsFromCache(pi);

    assert.strictEqual(changed, false);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(
      existsSync(join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models.json")),
      false,
    );
  });
});
