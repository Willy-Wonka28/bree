import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Sample data is demo-only. Live code must never import it; store.ts loads
  // it lazily in demo mode, and tests may use it.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/server/store.ts", "src/server/demo/**", "src/**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["**/demo/sample", "@/server/demo/*"], message: "Sample data is demo-only; live code must not import it." }] },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
