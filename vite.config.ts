import { lint } from "@mw10013/rigging/core/lint/rules";
import { defineConfig } from "vite-plus";

export default defineConfig(({ command, isPreview }) => {
  if (
    command === "serve" &&
    isPreview === false &&
    process.env.VITEST !== "true" &&
    process.env.VP_RUN !== "1"
  ) {
    throw new Error(
      "tools has no dev server; run a tool with `vp run`, such as `vp run tts`.",
    );
  }

  return {
    fmt: { printWidth: 80, sortImports: true },
    test: { include: ["src/**/*.test.ts"], passWithNoTests: true },
    lint,
  };
});
