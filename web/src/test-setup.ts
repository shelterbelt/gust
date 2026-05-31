// Registers @testing-library/jest-dom matchers (toBeInTheDocument, etc.) and
// unmounts rendered trees between tests. Wired via vitest.config.ts setupFiles.
// Explicit cleanup is needed because the web project doesn't enable Vitest
// globals, so RTL can't auto-register its afterEach hook.
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
});
