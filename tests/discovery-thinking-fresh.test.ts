/**
 * Discovery tests — fresh /api/show thinking metadata.
 *
 * No models.json is seeded, so discovery fetches /v1/models and /api/show.
 * A fresh models-dev.json is seeded with differing reasoning_options to
 * prevent background refresh and prove /api/show thinking takes precedence.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import type { OllamaShowResponse } from "../extensions/ollama-cloud/cache.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const SHOW_RESPONSE: OllamaShowResponse = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131_072 },
  capabilities: ["completion", "thinking"],
  thinking: {
    values: [false, "low", "high", "xhigh"],
    default: "high",
  },
};

const MODELS_DEV_DATA: Record<string, ModelsDevModelData> = {
  "fresh-thinking-model": {
    name: "Fresh Thinking Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
    reasoning_options: [{ type: "effort", values: ["max"] }],
  },
};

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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-thinking-fresh-"));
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

function seedModelsDevCache(models: Record<string, unknown>) {
  const cacheDir = join(tempDir, "cache", "ollama-cloud");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    join(cacheDir, "models-dev.json"),
    JSON.stringify({ timestamp: Date.now(), models }, null, 2),
  );
}

describe("discoverModels — fresh path uses /api/show thinking", () => {
  it("registers thinkingLevelMap from /api/show thinking.values including xhigh", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);

    const fetchUrls: string[] = [];
    const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "fresh-thinking-model" }] }), {
          status: 200,
        });
      }
      if (url.endsWith("/api/show")) {
        return new Response(JSON.stringify(SHOW_RESPONSE), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any);

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.sources.ollama, 1);
    assert.deepStrictEqual(fetchUrls.sort(), [
      "https://ollama.com/api/show",
      "https://ollama.com/v1/models",
    ]);

    assert.strictEqual(calls.length, 1);
    const models = calls[0].config.models as Array<Record<string, unknown>>;
    const model = models.find((m) => m.id === "fresh-thinking-model");
    assert.ok(model);
    assert.strictEqual(model!.reasoning, true);
    assert.deepStrictEqual(model!.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: "xhigh",
      max: null,
    });

    fetchMock.mock.restore();
  });
});
