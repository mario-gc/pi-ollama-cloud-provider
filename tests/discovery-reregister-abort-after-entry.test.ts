/**
 * Discovery tests — abort after entering helper but before await resumes.
 *
 * Seeded models.json and empty lastRegisteredModels would register if the
 * post-await signal guard were missing. Calling controller.abort() immediately
 * after the helper starts ensures the await continuation sees the abort and
 * returns false without registering or fetching.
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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-abort-entry-"));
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

describe("refreshRegisteredModelsFromCache — abort after entry", () => {
  it("returns false when aborted while awaiting models.dev data", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      join(cacheDir(), "models-dev.json"),
      JSON.stringify({ timestamp: Date.now(), models: {} }, null, 2),
    );
    writeCache({
      timestamp: Date.now(),
      models: [{ id: "zz-abort-after-entry", show: null, source: "inference" }],
    });
    const beforeRaw = readFileSync(cacheFile(), "utf-8");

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

    const controller = new AbortController();
    const promise = refreshRegisteredModelsFromCache(pi, { signal: controller.signal });
    controller.abort();
    const changed = await promise;

    assert.strictEqual(changed, false);
    assert.strictEqual(calls.length, 0, "post-await abort guard prevented registration");
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  });
});
