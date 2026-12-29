/**
 * Discovery tests — modelsdev mode result shapes (success and forced error).
 *
 * A fresh disk models-dev.json seeds the success branch. The error branch uses
 * force: true so the in-memory modelsDevCache from the success branch cannot
 * mask the failed refresh.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function modelsDevFile(): string {
  return join(cacheDir(), "models-dev.json");
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-md-branches-"));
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

describe("discoverModels — modelsdev mode result branches", () => {
  it("success populates modelIds in entries order", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      modelsDevFile(),
      JSON.stringify({
        timestamp: Date.now(),
        models: {
          "md-branch-a": { name: "A", reasoning: false },
          "md-branch-b": { name: "B", reasoning: true },
        },
      }, null, 2),
    );

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("unexpected fetch"));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { mode: "modelsdev" });
    await flushTicks();

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.staleFallback, undefined);
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 2, inference: 0 });
    assert.deepStrictEqual(result.modelIds, ["md-branch-a", "md-branch-b"]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      (calls[0].config.models as Array<{ id: string }>).map((m) => m.id),
      ["md-branch-a", "md-branch-b"],
    );
    assert.strictEqual(fetchCalls, 0);
  });

  it("forced 503 failure returns error with empty modelIds and no registration", async () => {
    let fetchCalls = 0;
    mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://models.dev/api.json") {
        fetchCalls++;
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      throw new Error("unexpected fetch " + url);
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { mode: "modelsdev", force: true });
    await flushTicks();

    assert.strictEqual(result.error, "models.dev refresh failed");
    assert.strictEqual(result.staleFallback, undefined);
    assert.strictEqual(result.count, 0);
    assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    assert.deepStrictEqual(result.modelIds, []);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(fetchCalls, 1);
  });
});
