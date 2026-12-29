import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function tresoriumSwCacheVersionPlugin(): Plugin {
  let cacheVersion = "dev-v1";
  let publicDir = "";
  let precacheManifest: string[] = [];

  return {
    name: "tresorium-sw-cache-version",
    apply: "build",
    configResolved(config) {
      publicDir = config.publicDir;
    },
    generateBundle(_options, bundle) {
      const hash = crypto.createHash("sha256");
      const precacheSet = new Set<string>();
      for (const fileName of Object.keys(bundle).sort()) {
        hash.update(fileName);
        const item = bundle[fileName];
        if (item && item.type === "chunk") {
          hash.update(item.code);
          if (item.isEntry) {
            precacheSet.add(`/${fileName}`);
            for (const dep of item.imports) {
              precacheSet.add(`/${dep}`);
            }
          }
        } else if (item && item.type === "asset") {
          hash.update(
            typeof item.source === "string"
              ? item.source
              : Buffer.from(item.source),
          );
          if (
            fileName.startsWith("assets/") &&
            (fileName.endsWith(".css") ||
              (fileName.endsWith(".woff2") &&
                fileName.includes("plus-jakarta-sans-latin")))
          ) {
            precacheSet.add(`/${fileName}`);
          }
        }
      }
      for (const staticName of [
        "manifest.webmanifest",
        "icon-192.png",
        "icon-512.png",
      ]) {
        const staticPath = path.join(publicDir, staticName);
        if (fs.existsSync(staticPath)) {
          hash.update(staticName);
          hash.update(fs.readFileSync(staticPath));
        }
      }
      const tresoDir = path.join(publicDir, "brand", "treso");
      if (fs.existsSync(tresoDir)) {
        for (const entry of fs.readdirSync(tresoDir).sort()) {
          if (/^[a-z0-9-]+\.(?:webp|png)$/.test(entry)) {
            const fullPath = path.join(tresoDir, entry);
            hash.update(`brand/treso/${entry}`);
            hash.update(fs.readFileSync(fullPath));
            if (entry.endsWith(".webp")) {
              precacheSet.add(`/brand/treso/${entry}`);
            }
          }
        }
      }
      cacheVersion = hash.digest("hex").slice(0, 12);
      precacheManifest = [...precacheSet].sort();
    },
    writeBundle(outputOptions) {
      const outDir = outputOptions.dir ?? path.resolve("dist");
      const swPath = path.join(outDir, "sw.js");
      if (fs.existsSync(swPath)) {
        const source = fs.readFileSync(swPath, "utf8");
        const stamped = source
          .replaceAll("__TRESORIUM_CACHE_VERSION__", cacheVersion)
          .replace(
            '"__TRESORIUM_PRECACHE_MANIFEST__"',
            JSON.stringify(precacheManifest),
          );
        fs.writeFileSync(swPath, stamped, "utf8");
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), tresoriumSwCacheVersionPlugin()],
  resolve: {
    conditions: ["@tresorium/source"],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    manifest: true,
    // Never inline .woff2 font subsets or assets as data: URIs so strict CSP
    // `font-src 'self'` is honored without ever allowing `data:` fonts.
    assetsInlineLimit: 0,
  },
});
