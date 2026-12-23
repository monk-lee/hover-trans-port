import { basename, resolve } from "node:path";
import { build as bundle } from "esbuild";
import { defineConfig } from "vite";

const srcRoot = resolve(__dirname, "src");

// macOS can miss events for content scripts tracked via addWatchFile.
// Vite 8.1 reads chokidar options and converts them to Rolldown's watcher.
const watchInterval = 300;
const macWatch = {
  chokidar: { usePolling: true, interval: watchInterval },
  watcher: { usePolling: true, pollInterval: watchInterval }
};

export default defineConfig({
  root: srcRoot,
  plugins: [{
    // MV3 content scripts cannot import shared chunks. Emit a standalone
    // script in the same build that owns dist, including watch rebuilds.
    name: "content-script",
    async buildStart() {
      const result = await bundle({
        absWorkingDir: srcRoot,
        entryPoints: ["content/content-script.ts"],
        outfile: "../dist/content/content-script.js",
        format: "iife",
        target: "es2022",
        bundle: true,
        minify: true,
        sourcemap: true,
        metafile: true,
        write: false
      });
      for (const input of Object.keys(result.metafile.inputs)) {
        this.addWatchFile(resolve(srcRoot, input));
      }
      for (const file of result.outputFiles) {
        this.emitFile({
          type: "asset",
          fileName: "content/" + basename(file.path),
          source: file.contents
        });
      }
    }
  }],
  publicDir: resolve(__dirname, "public"),
  build: {
    outDir: resolve(__dirname, "dist"),
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      watch: process.platform === "darwin" ? macWatch : undefined,
      input: {
        popup: resolve(srcRoot, "popup.html"),
        options: resolve(srcRoot, "options.html"),
        background: resolve(srcRoot, "background/service-worker.ts")
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === "background") {
            return "background/service-worker.js";
          }

          return "assets/[name]-[hash].js";
        },
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]"
      }
    }
  }
});
