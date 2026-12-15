import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(__dirname, "com.orbtile.streamdeck.sdPlugin");
const binDir = path.join(pluginDir, "bin");

mkdirSync(binDir, { recursive: true });

// 1. Generate icons and bundled device profiles
execFileSync(process.execPath, [path.join(__dirname, "scripts", "generate-assets.mjs")], {
  stdio: "inherit",
});
execFileSync(process.execPath, [path.join(__dirname, "scripts", "generate-profiles.mjs")], {
  stdio: "inherit",
});

// 2. Write .sdignore so logs/maps are never packed into .streamDeckPlugin
writeFileSync(
  path.join(pluginDir, ".sdignore"),
  "*.log\n*.js.map\n*.ts\n.DS_Store\n",
  "utf8",
);

// 3. Bundle TypeScript plugin entrypoint into pure ESM bin/plugin.js (zero compiled binary addons)
await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "plugin.ts")],
  outfile: path.join(binDir, "plugin.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node20"],
  sourcemap: false,
  minify: false,
  banner: {
    js: 'import { createRequire as __orbtileCreateRequire } from "node:module"; const require = __orbtileCreateRequire(import.meta.url);',
  },
});

// 4. Hard gate: fail if any compiled binary extension exists inside .sdPlugin
const forbiddenExts = new Set([".node", ".exe", ".dll", ".dylib", ".so"]);
function scanBinaries(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      scanBinaries(full);
    } else if (forbiddenExts.has(path.extname(entry).toLowerCase())) {
      throw new Error(`Forbidden compiled binary inside pure-JS .sdPlugin: ${full}`);
    }
  }
}
if (!existsSync(path.join(binDir, "plugin.js"))) {
  throw new Error("Missing built bin/plugin.js");
}
scanBinaries(pluginDir);
console.log("Built pure ESM com.orbtile.streamdeck.sdPlugin/bin/plugin.js (0 compiled binaries).");
