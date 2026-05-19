import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { extractFeatures } from "../../src/features/extract.js";
import type { GmailMessage } from "../../src/gmail/types.js";

const FIXTURE_DIR = "tests/fixtures/messages";
const FIXTURE_IDS = ["m1", "m2", "m3", "m4"] as const;

function loadJSON<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

describe("featurization parity with Python", () => {
  for (const id of FIXTURE_IDS) {
    it(`${id}: matches the committed Python features snapshot byte-for-byte`, () => {
      const message = loadJSON<GmailMessage>(join(FIXTURE_DIR, `${id}.json`));
      const expected = loadJSON<Record<string, number>>(
        join(FIXTURE_DIR, `${id}.features.json`),
      );
      const actual = extractFeatures(message);

      // Direct equality covers both keys and counts.
      expect(actual).toEqual(expected);
    });
  }

  it("never produces a feature with count zero", () => {
    for (const id of FIXTURE_IDS) {
      const message = loadJSON<GmailMessage>(join(FIXTURE_DIR, `${id}.json`));
      const features = extractFeatures(message);
      for (const [name, count] of Object.entries(features)) {
        expect(count, `feature ${name} for ${id}`).toBeGreaterThan(0);
      }
    }
  });
});
