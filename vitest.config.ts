import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

// Two projects: the worker's Node tests and the SPA's jsdom component tests
// (web/). `npm test` runs both. A test file is found under any Vitest name
// (*.test.* or *.spec.*) anywhere outside the folders left out below.
export default defineConfig({
  test: {
    // Zero tests is not a failure; the check states how many ran.
    passWithNoTests: true,
    projects: [
      {
        test: {
          name: "node",
          include: ["**/*.{test,spec}.?(c|m)[jt]s?(x)"],
          exclude: [...configDefaults.exclude, "web/**", "dist/**", ".agents/**", ".claude/**"],
          environment: "node",
        },
      },
      {
        plugins: [react()],
        test: {
          name: "web",
          include: ["web/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
          environment: "jsdom",
          setupFiles: ["web/src/test-setup.ts"],
        },
      },
    ],
  },
});
