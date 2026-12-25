import { expect, it } from "vitest";

it("canary server spec is run", () => {
  expect("server").toBe("never");
});
