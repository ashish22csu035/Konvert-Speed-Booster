/* eslint-env node */
/**
 * @file Builds the storefront runtime asset from the modules in
 * storefront/src into extensions/speed-booster/assets/konvert-speed-booster.js.
 *
 * Theme app extensions serve files from assets/ as they are, without a
 * bundler, and every extra file is an extra request on every storefront page.
 * So the modules are joined into one IIFE here:
 * 1. Modules are concatenated in dependency order (BUNDLES).
 * 2. Their `import ... from "./x.js"` lines and `export` keywords are removed.
 *    That only works if top-level names are unique across modules, so the
 *    build fails on a duplicate.
 * 3. esbuild (through Vite's transformWithEsbuild; Vite is already a dev
 *    dependency) wraps the result in an IIFE, drops unused code, minifies it
 *    and lowers it to ES2020 (Safari 14+, every current browser).
 *
 * The RUM bundle (konvert-rum.js, T-29) is different: it includes Google's
 * web-vitals package, so it is bundled by esbuild itself (the esbuild that
 * Vite depends on) from storefront/src/rum.js and its imports.
 *
 * Run: npm run build:storefront   (tests/storefront-build.test.js fails if
 * the assets are out of date.)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";

const SOURCE_DIR = new URL("../storefront/src/", import.meta.url);
const ASSETS = new URL("../extensions/speed-booster/assets/", import.meta.url);

/**
 * The two bundles. `modules` are in dependency order: each only uses modules
 * listed before it. `start` is the call that runs the bundle.
 * - core: loaded on every page by the app embed; kept small.
 * - observer: loaded by the core only while optimizations are on, after the
 *   page has loaded.
 */
export const BUNDLES = {
  "konvert-speed-booster.js": {
    modules: ["urls.js", "config.js", "exclusions.js", "video-hosts.js", "timing.js", "lazy-embeds.js", "prefetch.js", "runtime.js"],
    start: "startRuntime",
    banner: "Konvert Speed Booster storefront runtime (core)",
  },
  "konvert-speed-booster-observer.js": {
    modules: ["urls.js", "video-hosts.js", "exclusions.js", "vendors.js", "resources.js", "classify.js", "rules.js", "scanner.js", "rum-loader.js", "observer.js"],
    start: "registerObserver",
    banner: "Konvert Speed Booster storefront observer",
  },
  // Loaded by rum-loader.js only for sampled page views when real-user
  // monitoring is on. Bundled with web-vitals (see buildRumBundle).
  "konvert-rum.js": {
    entry: "rum.js",
    start: "startRum",
    banner: "Konvert Speed Booster real-user monitoring (includes web-vitals, Apache-2.0, Google LLC)",
  },
};

// esbuild is a dependency of Vite; resolved from Vite's own location.
function loadEsbuild() {
  const requireFromHere = createRequire(import.meta.url);
  const vitePackage = requireFromHere.resolve("vite/package.json");
  return createRequire(vitePackage)("esbuild");
}

async function buildRumBundle(name) {
  const bundle = BUNDLES[name];
  const entry = fileURLToPath(new URL(bundle.entry, SOURCE_DIR));
  const esbuild = loadEsbuild();
  const result = await esbuild.build({
    stdin: {
      contents: `import { ${bundle.start} } from ${JSON.stringify(entry.replace(/\\/g, "/"))};\n${bundle.start}(typeof window !== "undefined" ? window : undefined);\n`,
      resolveDir: fileURLToPath(SOURCE_DIR),
      loader: "js",
    },
    bundle: true,
    write: false,
    format: "iife",
    minify: true,
    treeShaking: true,
    target: "es2020",
    legalComments: "none",
    logLevel: "silent",
  });
  return `/*! ${bundle.banner}. Generated from storefront/src by scripts/build-storefront.mjs: do not edit. */\n${result.outputFiles[0].text}`;
}

const IMPORT = /^import\s*\{[^}]*\}\s*from\s*"\.\/[\w-]+\.js";\s*$/gm;
const TOP_LEVEL_NAME = /^(?:export\s+)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm;

/**
 * Builds one bundle.
 *
 * @param {string} name A key of BUNDLES.
 * @returns {Promise<string>} The asset's contents.
 * @throws {Error} On a duplicate top-level name or an unexpected import.
 */
export async function buildBundle(name) {
  const bundle = BUNDLES[name];
  if (bundle.entry) return buildRumBundle(name);
  const seen = new Map();
  const parts = bundle.modules.map((file) => {
    const source = fs.readFileSync(new URL(file, SOURCE_DIR), "utf8");
    for (const match of source.matchAll(TOP_LEVEL_NAME)) {
      if (seen.has(match[1])) {
        throw new Error(`"${match[1]}" is defined in both ${seen.get(match[1])} and ${file}.`);
      }
      seen.set(match[1], file);
    }
    const body = source.replace(IMPORT, "").replace(/^export\s+/gm, "");
    if (/^\s*(import|export)\b/m.test(body)) {
      throw new Error(`${file} has an import or export the build cannot handle.`);
    }
    return `// ---- ${file}\n${body}`;
  });

  const joined = `"use strict";\n${parts.join("\n")}\n${bundle.start}(typeof window !== "undefined" ? window : undefined);\n`;
  // esbuild wraps the code in an IIFE and drops anything the bundle does not use.
  const { code } = await transformWithEsbuild(joined, name, {
    format: "iife",
    treeShaking: true,
    minify: true,
    target: "es2020",
    legalComments: "none",
  });
  return `/*! ${bundle.banner}. Generated from storefront/src by scripts/build-storefront.mjs: do not edit. */\n${code}`;
}

/** Builds every bundle: { fileName: contents }. */
export async function buildStorefront() {
  const output = {};
  for (const name of Object.keys(BUNDLES)) output[name] = await buildBundle(name);
  return output;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/").replace(/^\//, "")}`) {
  const output = await buildStorefront();
  for (const [name, code] of Object.entries(output)) {
    fs.writeFileSync(new URL(name, ASSETS), code);
    console.log(`Wrote assets/${name} (${Buffer.byteLength(code)} bytes).`);
  }
}
