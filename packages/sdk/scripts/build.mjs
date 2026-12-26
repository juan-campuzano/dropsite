// Builds dist/sdk.js, the classic script served at /_ds/sdk.js.
import { URL } from "node:url";
import { build } from "esbuild";

await build({
  entryPoints: [new URL("../src/script.ts", import.meta.url).pathname],
  outfile: new URL("../dist/sdk.js", import.meta.url).pathname,
  bundle: true,
  format: "iife",
  target: ["es2020"],
  minify: true,
  legalComments: "none",
  banner: {
    js: "/* dropsite SDK, MIT license. https://github.com/juan-campuzano/dropsite */",
  },
});
