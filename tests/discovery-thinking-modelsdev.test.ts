/**
 * Discovery tests — models.dev thinking mapping in modelsdev mode.
 *
 * Seeds models-dev.json with a model whose reasoning_options include effort
 * value "none" and "xhigh", then runs discoverModels in modelsdev mode.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels } from "../extensions/ollama-cloud/discovery.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const MODELS_DEV_DATA: Record<string, ModelsDevModelData> = {
  "modelsdev-thinking-model": {
    name: "ModelsDev Thinking Model",
    reasoning: true,
    limit: { context: 200_000, output: 65_536 },
    modalities: { input: ["text"] },
    reasoning_options: [{ type: "effort", values: ["none", "xhigh"] }],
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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-thinking-modelsdev-"));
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

describe("discoverModels — modelsdev mode thinking mapping", () => {
  it("maps effort none to off and exposes xhigh while hiding missing levels", async () => {
    seedModelsDevCache(MODELS_DEV_DATA);

    const fetchMock = mock.method(globalThis, "fetch", async () => {
      throw new Error("unexpected network fetch");
    });

    const { pi, calls } = createMockPi();
    const result = await discoverModels(pi as any, { mode: "modelsdev" });

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.sources.modelsdev, 1);
    assert.strictEqual(fetchMock.mock.calls.length, 0);

    assert.strictEqual(calls.length, 1);
    const models = calls[0].config.models as Array<Record<string, unknown>>;
    const model = models.find((m) => m.id === "modelsdev-thinking-model");
    assert.ok(model);
    assert.strictEqual(model!.reasoning, true);
    assert.strictEqual(model!.maxTokens, 65_536);
    assert.deepStrictEqual(model!.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: "xhigh",
      max: null,
    });

    fetchMock.mock.restore();
  });
});
