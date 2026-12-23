import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";

const dir = mkdtempSync(join(tmpdir(), "htp-dev-watch-"));
let watcher;
let editTimer;
try {
  for (const file of ["src", "public", "package.json", "tsconfig.json", "vite.config.ts", "scripts/validate-dist.mjs"]) {
    cpSync(file, join(dir, file), { recursive: true });
  }
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "junction");
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const [command, ...args] = scripts.dev.split(" ");
  assert.equal(command, "vite");
  watcher = spawn(process.execPath, [resolve("node_modules/vite/bin/vite.js"), ...args], {
    cwd: dir, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "inherit"]
  });
  const bundle = join(dir, "dist/content/content-script.js");
  const marker = "watch-rebuild-proof";
  const completed = new Promise((resolveBuild, reject) => {
    let initial = true;
    let log = "";
    watcher.on("error", reject);
    watcher.on("exit", code => reject(new Error("Watcher exited with " + code)));
    watcher.stdout.on("data", data => {
      log += data;
      if (!log.includes("built in ")) return;
      log = "";
      try {
        execFileSync(process.execPath, ["scripts/validate-dist.mjs"], { cwd: dir });
        if (initial) {
          initial = false;
          assert(!readFileSync(bundle, "utf8").includes(marker));
          // The first build can finish just before the filesystem watcher is armed.
          editTimer = setTimeout(() => {
            try {
              appendFileSync(join(dir, "src/content/hoverTracker.ts"), '\nconsole.info("' + marker + '");\n');
            } catch (error) {
              reject(error);
            }
          }, 500);
        } else if (readFileSync(bundle, "utf8").includes(marker)) {
          resolveBuild();
        }
      } catch (error) {
        reject(error);
      }
    });
  });
  const deadline = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("Watch build timed out")), 20000).unref();
  });
  await Promise.race([completed, deadline]);
  console.log("dev-watch-check: initial and incremental builds passed.");
} finally {
  clearTimeout(editTimer);
  if (watcher?.pid && watcher.exitCode === null && watcher.signalCode === null) {
    watcher.kill();
    await once(watcher, "exit");
  }
  rmSync(dir, { recursive: true, force: true });
}
