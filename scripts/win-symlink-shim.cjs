// Windows only, loaded by scripts/cf-build.mjs with `node --require`: @opennextjs/cloudflare copies
// the traced server files with fs.symlinkSync, which Windows refuses (EPERM) unless Developer Mode
// is on or the shell is elevated. On EPERM, retry as a directory junction (needs no privileges) or,
// for a file, copy it. Build machines on Linux/macOS (CI) never load this.
"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- a CommonJS preload for `node --require` */
const fs = require("node:fs");
const path = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

if (process.platform === "win32") {
  const original = fs.symlinkSync;
  fs.symlinkSync = function symlinkSyncWithFallback(target, linkPath, type) {
    try {
      return original.call(fs, target, linkPath, type);
    } catch (e) {
      if (!e || e.code !== "EPERM") throw e;
      const absolute = path.resolve(path.dirname(String(linkPath)), String(target));
      let isFile = false;
      try {
        isFile = fs.statSync(absolute).isFile();
      } catch {
        // Target not there (yet): link it as a directory.
      }
      if (isFile) return fs.copyFileSync(absolute, linkPath);
      return original.call(fs, absolute, linkPath, "junction");
    }
  };
  // ESM `import { symlinkSync } from "node:fs"` binds to the builtin exports: refresh them.
  syncBuiltinESMExports();
}
