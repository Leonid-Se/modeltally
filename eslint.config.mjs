import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**"],
  },
  ...tseslint.configs.recommended,
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      // Domain purity guard: src/domain may only import relatively
      // within itself — no fs/network/process builtins and no imports
      // from adapters, core, storage or any outer layer.
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\.\\.?/)",
              message:
                "src/domain must only import relatively within the domain (no fs/network/process modules, no outer layers)",
            },
          ],
        },
      ],
    },
  },
);
