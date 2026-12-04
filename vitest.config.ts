import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "services/*/test/**/*.test.ts", "openclaw-sunshine/test/**/*.test.ts", "scripts/test/**/*.test.ts"],
    passWithNoTests: true,
  },
});
