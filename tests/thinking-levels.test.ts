/**
 * Tests for thinking-levels.ts — buildThinkingLevelMap + DEFAULT_MAP.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { buildThinkingLevelMap, buildThinkingLevelMapFromShow, DEFAULT_MAP } from "../extensions/ollama-cloud/thinking-levels.ts";

describe("buildThinkingLevelMap", () => {
  it("returns DEFAULT_MAP when reasoning_options is undefined", () => {
    assert.deepStrictEqual(buildThinkingLevelMap(undefined), DEFAULT_MAP);
  });

  it("returns DEFAULT_MAP when reasoning_options is empty array", () => {
    assert.deepStrictEqual(buildThinkingLevelMap([]), DEFAULT_MAP);
  });

  it("toggle-only model (has toggle, no effort values) → off:'none', high:'high', rest null", () => {
    const result = buildThinkingLevelMap([{ type: "toggle" }]);
    assert.deepStrictEqual(result, {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("toggle-only without toggle (no toggle, no effort values) → off:null, high:'high'", () => {
    const result = buildThinkingLevelMap([{ type: "effort", values: [] }]);
    assert.deepStrictEqual(result, {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("effort values [low,medium,high,max] with no toggle → each maps to pi level, off:null", () => {
    const result = buildThinkingLevelMap([
      { type: "effort", values: ["low", "medium", "high", "max"] },
    ]);
    assert.deepStrictEqual(result, {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: "max",
    });
  });

  it("effort values with toggle → off:'none' plus effort mappings", () => {
    const result = buildThinkingLevelMap([
      { type: "toggle" },
      { type: "effort", values: ["low", "high"] },
    ]);
    assert.deepStrictEqual(result, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("unknown effort value (e.g. 'ultra') is ignored, no throw", () => {
    const result = buildThinkingLevelMap([
      { type: "effort", values: ["ultra", "high"] },
    ]);
    // 'ultra' is not in the switch → ignored; only 'high' mapped
    assert.strictEqual(result!.high, "high");
    assert.strictEqual(result!.low, null);
    assert.strictEqual(result!.medium, null);
    assert.strictEqual(result!.max, null);
    assert.strictEqual(result!.off, null);
  });
});

describe("buildThinkingLevelMap — updated models.dev mapping rules", () => {
  it("maps effort value 'none' to off plus named levels", () => {
    const result = buildThinkingLevelMap([
      { type: "effort", values: ["none", "high"] },
    ]);
    assert.deepStrictEqual(result, {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
  });

  it("maps xhigh when listed and never maps max to xhigh", () => {
    const result = buildThinkingLevelMap([
      { type: "effort", values: ["low", "xhigh"] },
    ]);
    assert.deepStrictEqual(result, {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: null,
      xhigh: "xhigh",
      max: null,
    });
  });

  it("does not invent high for non-level-only effort values", () => {
    assert.deepStrictEqual(buildThinkingLevelMap([{ type: "effort", values: ["none"] }]), {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    });
    for (const values of [["default"], ["ultra"]]) {
      assert.deepStrictEqual(buildThinkingLevelMap([{ type: "effort", values }]), {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      });
    }
  });

  it("is case-sensitive for named levels", () => {
    assert.deepStrictEqual(buildThinkingLevelMap([{ type: "effort", values: ["High"] }]), {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    });
    assert.strictEqual(
      buildThinkingLevelMap([{ type: "effort", values: ["High", "high"] }])!.high,
      "high",
    );
  });
});

describe("buildThinkingLevelMapFromShow", () => {
  it("maps exact supported names and off from false", () => {
    const result = buildThinkingLevelMapFromShow({
      values: [false, "low", "high", "xhigh"],
      default: "high",
    });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: "xhigh",
        max: null,
      },
    });
  });

  it("hides off when show values omit false", () => {
    const result = buildThinkingLevelMapFromShow({
      values: ["low", "medium", "high"],
      default: "medium",
    });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: null,
        max: null,
      },
    });
  });

  it("maps string none as off when named levels are present", () => {
    const result = buildThinkingLevelMapFromShow({
      values: ["none", "low", "high"],
      default: "low",
    });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
      },
    });
  });

  it("boolean-only [false, true] exposes off and high", () => {
    const result = buildThinkingLevelMapFromShow({ values: [false, true], default: true });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: "none",
        minimal: null,
        low: null,
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
      },
    });
  });

  it("boolean-only [true] exposes high without off", () => {
    const result = buildThinkingLevelMapFromShow({ values: [true], default: true });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
      },
    });
  });

  it("values containing only false or none mean no thinking support", () => {
    assert.deepStrictEqual(buildThinkingLevelMapFromShow({ values: [false], default: false }), {
      supportsThinking: false,
    });
    assert.deepStrictEqual(buildThinkingLevelMapFromShow({ values: ["none"], default: "none" }), {
      supportsThinking: false,
    });
  });

  it("ignores thinking.default", () => {
    const withFalseDefault = buildThinkingLevelMapFromShow({
      values: [false, "low", "max"],
      default: false,
    });
    const withMaxDefault = buildThinkingLevelMapFromShow({
      values: [false, "low", "max"],
      default: "max",
    });
    assert.deepStrictEqual(withFalseDefault, withMaxDefault);
    assert.deepStrictEqual(withFalseDefault!.map, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: null,
      xhigh: null,
      max: "max",
    });
  });

  it("treats malformed thinking values as absent", () => {
    const malformed: unknown[] = [
      undefined,
      null,
      {},
      { values: "high" },
      { values: null },
      { values: 42 },
      { default: "high" },
      [],
    ];
    for (const value of malformed) {
      assert.strictEqual(buildThinkingLevelMapFromShow(value), undefined);
    }
  });

  it("returns undefined for unknown-only values", () => {
    for (const values of [["ultra"], [false, "ultra"]]) {
      assert.strictEqual(buildThinkingLevelMapFromShow({ values, default: false }), undefined);
    }
  });

  it("ignores non-boolean/non-string entries when filtering values", () => {
    const result = buildThinkingLevelMapFromShow({
      values: [null, 42, "low", {}, "high"],
      default: "low",
    });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
      },
    });
  });

  it("named levels take precedence over boolean true", () => {
    const result = buildThinkingLevelMapFromShow({
      values: [false, true, "low"],
      default: true,
    });
    assert.deepStrictEqual(result, {
      supportsThinking: true,
      map: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
    });
  });

  it("exposes xhigh and max only when listed, never mapping max to xhigh", () => {
    const xhighOnly = buildThinkingLevelMapFromShow({ values: ["xhigh"], default: "xhigh" });
    assert.deepStrictEqual(xhighOnly, {
      supportsThinking: true,
      map: {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: "xhigh",
        max: null,
      },
    });
    const maxOnly = buildThinkingLevelMapFromShow({ values: ["max"], default: "max" });
    assert.deepStrictEqual(maxOnly, {
      supportsThinking: true,
      map: {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: "max",
      },
    });
    assert.notStrictEqual(xhighOnly!.map!.max, "xhigh");
  });

  it("is case-sensitive for show named levels", () => {
    assert.strictEqual(buildThinkingLevelMapFromShow({ values: ["High"], default: false }), undefined);
    const result = buildThinkingLevelMapFromShow({ values: ["High", "high"], default: "high" });
    assert.strictEqual(result!.supportsThinking, true);
    assert.strictEqual(result!.map!.high, "high");
    assert.strictEqual(result!.map!.low, null);
  });
});

describe("DEFAULT_MAP", () => {
  it("has the expected shape: off:'none', high:'high', max:'max', rest null", () => {
    assert.deepStrictEqual(DEFAULT_MAP, {
      off: "none",
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
  });
});