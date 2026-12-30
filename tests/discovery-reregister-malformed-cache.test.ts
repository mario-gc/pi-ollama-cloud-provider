/**
 * Discovery tests — hardened readCache shape validation and helper rejection.
 *
 * Writes valid JSON variants covering every validation branch. readCache must
 * return null for each and refreshRegisteredModelsFromCache must return false
 * without throwing, registering, or fetching.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
} from "../extensions/ollama-cloud/discovery.ts";
import { readCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MALFORMED_VARIANTS: Array<{ name: string; raw: string }> = [
  { name: "top-level null", raw: "null" },
  { name: "top-level array", raw: "[]" },
  { name: "top-level string", raw: "\"nope\"" },
  { name: "top-level number", raw: "42" },
  { name: "missing models array", raw: JSON.stringify({ timestamp: 123 }) },
  { name: "non-numeric timestamp", raw: JSON.stringify({ timestamp: "bad", models: [] }) },
  { name: "null timestamp", raw: JSON.stringify({ timestamp: null, models: [] }) },
  { name: "non-array models string", raw: JSON.stringify({ timestamp: 123, models: "nope" }) },
  { name: "non-array models object", raw: JSON.stringify({ timestamp: 123, models: {} }) },
  { name: "null entry", raw: JSON.stringify({ timestamp: 123, models: [null] }) },
  { name: "missing id entry", raw: JSON.stringify({ timestamp: 123, models: [{}] }) },
  { name: "non-string id entry", raw: JSON.stringify({ timestamp: 123, models: [{ id: 123 }] }) },
  { name: "array entry", raw: JSON.stringify({ timestamp: 123, models: [[]] }) },
];

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-malformed-"));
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

describe("readCache shape validation and helper", () => {
  it("rejects every malformed valid-JSON variant without registering or fetching", async () => {
    mkdirSync(cacheDir(), { recursive: true });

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

    for (const variant of MALFORMED_VARIANTS) {
      writeFileSync(cacheFile(), variant.raw);
      assert.strictEqual(readCache(), null, `${variant.name}: readCache() returns null`);
      assert.strictEqual(
        readCache({ ignoreTTL: true }),
        null,
        `${variant.name}: readCache(ignoreTTL) returns null`,
      );
      const changed = await refreshRegisteredModelsFromCache(pi);
      assert.strictEqual(changed, false, `${variant.name}: helper returns false`);
    }

    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fetchCalls, 0);
  });
});
