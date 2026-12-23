/**
 * Offline helper tests — PI_OFFLINE truthy parsing matrix.
 *
 * Matches pi's isTruthyEnvFlag semantics: true only for "1", or
 * case-insensitive "true" or "yes". No trimming; all other values online.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import { isOffline } from "../extensions/ollama-cloud/offline.ts";

let savedOffline: string | undefined;

beforeEach(() => {
  savedOffline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
});

afterEach(() => {
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
});

const CASES: Array<{ label: string; value: string | undefined; expected: boolean }> = [
  { label: "unset", value: undefined, expected: false },
  { label: '""', value: "", expected: false },
  { label: '"1"', value: "1", expected: true },
  { label: '"true"', value: "true", expected: true },
  { label: '"TRUE"', value: "TRUE", expected: true },
  { label: '"True"', value: "True", expected: true },
  { label: '"yes"', value: "yes", expected: true },
  { label: '"YES"', value: "YES", expected: true },
  { label: '"Yes"', value: "Yes", expected: true },
  { label: '"0"', value: "0", expected: false },
  { label: '"false"', value: "false", expected: false },
  { label: '"FALSE"', value: "FALSE", expected: false },
  { label: '"no"', value: "no", expected: false },
  { label: '"on"', value: "on", expected: false },
  { label: '" 1"', value: " 1", expected: false },
  { label: '"yes "', value: "yes ", expected: false },
];

describe("isOffline — PI_OFFLINE truthy value matrix", () => {
  for (const { label, value, expected } of CASES) {
    it(`returns ${expected} for ${label}`, () => {
      if (value === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = value;
      assert.strictEqual(isOffline(), expected);
    });
  }
});
