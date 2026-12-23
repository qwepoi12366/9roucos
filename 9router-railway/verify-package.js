#!/usr/bin/env node
"use strict";

// Verifies the deploy package before pushing it anywhere:
//   1. every file listed in patch-manifest.json exists under patched/ with matching bytes
//   2. every patched file actually differs from the pristine 0.6.3 original (patches present)
//   3. the addon exists and the entrypoint/Dockerfile agree on the addon path
// Usage: node verify-package.js

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const pkg = __dirname;
const patchedDir = path.join(pkg, "patched");
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "patch-manifest.json"), "utf8"));
const originals = path.join("C:", "Users", "PCMOD", "AppData", "Roaming", "9router", "backups", "strip-thinking-orig-v0.6.3");

let failures = 0;
const fail = (msg) => { console.error("FAIL:", msg); failures++; };
const ok = (msg) => console.log("ok:", msg);

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// 1) manifest completeness
for (const entry of manifest) {
  const p = path.join(patchedDir, entry.rel);
  if (!fs.existsSync(p)) { fail("missing overlay file: " + entry.rel); continue; }
  const bytes = fs.statSync(p).size;
  if (bytes !== entry.bytes) fail(`size mismatch for ${entry.rel}: manifest ${entry.bytes}, disk ${bytes}`);
}
ok(`${manifest.length} manifest entries checked`);

// 2) patched files must differ from pristine originals (where an original backup exists)
let diffCount = 0, sameCount = 0, noOrig = 0;
for (const entry of manifest) {
  const rel = entry.rel;
  // encode to the backup naming scheme: app__<path with __ separators>.orig (only for files we backed up)
  const enc = rel.replace(/^app\//, "app__").split("/").join("__") + ".orig";
  const origPath = path.join(originals, enc);
  const curPath = path.join(patchedDir, rel);
  if (!fs.existsSync(curPath)) continue; // already reported
  if (!fs.existsSync(origPath)) { noOrig++; continue; }
  if (sha(fs.readFileSync(origPath)) === sha(fs.readFileSync(curPath))) { sameCount++; fail("overlay file is IDENTICAL to the pristine original (patch lost?): " + rel); }
  else diffCount++;
}
console.log(`differs-from-original: ${diffCount}, identical: ${sameCount}, no-original-backup: ${noOrig} (route-cache/addons regenerate — fine)`);

// 3) required patch markers
const mustContain = [
  ["app/custom-server.js", ["strip-thinking.js", "MIN_UPSTREAM_MAX_TOKENS", "attachRequestBodyPeek"]],
  ["app/.next-cli-build/server/chunks/3445.js", ["dashboard/thinking"]],
  ["app/.next-cli-build/static/chunks/7648-a6c8e8dc637500a4.js", ["dashboard/thinking"]],
  ["app/.next-cli-build/server/chunks/6457.js", ["--protocol"]],
];
for (const [rel, needles] of mustContain) {
  const p = path.join(patchedDir, rel);
  if (!fs.existsSync(p)) { fail("required file missing: " + rel); continue; }
  const s = fs.readFileSync(p, "utf8");
  for (const n of needles) if (!s.includes(n)) fail(`marker "${n}" missing in ${rel}`);
}
ok("patch markers verified");

// route-cache pages that must carry the nav item (all dashboard pages, not login/_not-found)
const rcRoot = path.join(patchedDir, "app", ".next-cli-build", "server", "route-cache", "APP_PAGE");
let rcTotal = 0, rcPatched = 0, rcMissing = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!e.name.endsWith(".html")) continue;
    rcTotal++;
    const isDashboard = /dashboard/i.test(p);
    if (!isDashboard) continue;
    if (fs.readFileSync(p, "utf8").includes("dashboard/thinking")) rcPatched++;
    else rcMissing.push(path.relative(rcRoot, p));
  }
})(rcRoot);
if (rcMissing.length) fail("dashboard route-cache pages without the thinking tab: " + rcMissing.join(", "));
ok(`route-cache dashboard pages patched: ${rcPatched}`);

// 4) addon + plumbing agreement
const addon = path.join(patchedDir, "addons", "strip-thinking.js");
if (!fs.existsSync(addon)) fail("addon missing: patched/addons/strip-thinking.js");
else {
  const s = fs.readFileSync(addon, "utf8");
  for (const n of ["module.exports", "attachThinkingStripperToResponse", "adjustUsageObject"]) if (!s.includes(n)) fail(`addon marker "${n}" missing`);
}
const dockerfile = fs.readFileSync(path.join(pkg, "Dockerfile"), "utf8");
if (!dockerfile.includes("9router@0.6.3")) fail("Dockerfile does not pin 9router@0.6.3");
if (!dockerfile.includes("COPY patched/ /opt/9router/node_modules/9router/")) fail("Dockerfile overlay COPY line missing");
const entry = fs.readFileSync(path.join(pkg, "entrypoint.sh"), "utf8");
if (!entry.includes("tunnelEnabled")) fail("entrypoint does not force tunnelEnabled off");
if (!entry.includes("cli.js -t --skip-update")) fail("entrypoint does not run the pinned launcher");

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures ? 1 : 0);
