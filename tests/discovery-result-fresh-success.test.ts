/**
 * Discovery tests — fresh /v1/models success result shape.
 *
 * Asserts modelIds matches fetch/registration order with staleFallback and
 * error undefined, and that the successful fetch writes the cache.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import { readCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-fresh-success-"));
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

describe("discoverModels — fresh fetch success result", () => {
  it("populates modelIds in registration order with staleFallback and error undefined", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      modelsDevFile(),
      JSON.stringify({
        timestamp: Date.now(),
        models: { "other-model": { name: "Other", reasoning: false } },
      }, null, 2),
    );

    let modelsDevFetchCount = 0;
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [
                { id: "zz-fresh-a" },
                { id: "zz-fresh-b" },
                { id: "zz-fresh-c" },
              ],
            }),
            { status: 200 },
          ),
        );
      }
      if (url === "https://ollama.com/api/show") {
        return Promise.resolve(new Response(JSON.stringify(validShow), { status: 200 }));
      }
      if (url === "https://models.dev/api.json") {
        modelsDevFetchCount++;
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      throw new Error("unexpected fetch " + url + " " + String(init?.body ?? ""));
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi, { force: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.staleFallback, undefined);
    assert.strictEqual(result.count, 3);
    assert.deepStrictEqual(result.sources, { ollama: 3, modelsdev: 0, inference: 0 });
    assert.deepStrictEqual(result.modelIds, ["zz-fresh-a", "zz-fresh-b", "zz-fresh-c"]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      (calls[0].config.models as Array<{ id: string }>).map((m) => m.id),
      ["zz-fresh-a", "zz-fresh-b", "zz-fresh-c"],
    );
    assert.strictEqual(modelsDevFetchCount, 0);

    const cached = readCache();
    assert.ok(cached);
    assert.deepStrictEqual(cached!.models.map((entry) => entry.id), ["zz-fresh-a", "zz-fresh-b", "zz-fresh-c"]);
  });
});
