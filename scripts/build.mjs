// Bundles each Lambda into dist/<name>/index.mjs (AWS SDK v3 comes from the Lambda runtime).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
execFileSync(process.execPath, [fileURLToPath(new URL("./gen-page.mjs", import.meta.url))], { stdio: "inherit" });
rmSync(`${root}dist`, { recursive: true, force: true });

for (const name of ["api", "ingest", "monitor", "evaluate"]) {
  mkdirSync(`${root}dist/${name}`, { recursive: true });
  await build({
    entryPoints: [`${root}src/handlers/${name}.ts`],
    outfile: `${root}dist/${name}/index.mjs`,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    minify: true,
    sourcemap: "linked",
    external: ["@aws-sdk/*"],
    legalComments: "none",
    logLevel: "warning",
  });
  const kb = (statSync(`${root}dist/${name}/index.mjs`).size / 1024).toFixed(0);
  console.log(`built dist/${name}/index.mjs (${kb} KB)`);
}
