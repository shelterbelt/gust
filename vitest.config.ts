import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Two projects: the worker's Node tests (tests/) and the SPA's jsdom component
// tests (web/). `npm test` runs both.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: ["tests/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        plugins: [react()],
        test: {
          name: "web",
          include: ["web/src/**/*.test.{ts,tsx}"],
          environment: "jsdom",
          setupFiles: ["web/src/test-setup.ts"],
        },
      },
    ],
  },
});
