import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cdk.out/**",
      "apps/**",
      "packages/client-dart/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The conformance suite reads untyped JSON from a live server.
    files: ["packages/conformance/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    // Examples are plain browser scripts that use the SDK's global.
    files: ["examples/**/*.js"],
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
  },
  {
    files: ["packages/conformance/fake-ai.mjs"],
    languageOptions: { globals: { URL: "readonly", process: "readonly" } },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: { URL: "readonly", console: "readonly", process: "readonly" },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // CloudFront Functions: `handler` is the entry point, `require` and
    // `Buffer` come from their runtime, and every `catch` must bind.
    files: ["packages/edge/cloudfront/*.js"],
    languageOptions: {
      globals: { require: "readonly", Buffer: "readonly" },
    },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { varsIgnorePattern: "^handler$", caughtErrors: "none" },
      ],
    },
  },
  {
    files: ["packages/edge/lambda-edge/*.mjs"],
    languageOptions: { globals: { Buffer: "readonly" } },
  },
);
