#!/usr/bin/env node
// Fetch the official Antigravity CLI (agy) binary for a Docker build stage.
//
// Reproduces the verification steps of https://antigravity.google/cli/install.sh (reviewed
// 2026-11-30, sha256 62966c07365423bd4dc209355060744058fb30d60f5323e2d360e39de64e5042):
// platform manifest -> download -> SHA-512 check -> extract. It skips the script's shell-profile
// step (`agy install`) and never runs the downloaded binary.
//
// Pin a version with AGY_URL + AGY_SHA512 (values from a manifest you reviewed); otherwise the
// manifest's latest release is used and its version/sha512 are printed for the build log.
//
//   node fetch-agy.mjs <output-path>
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";

const BASE = process.env.AGY_DOWNLOAD_BASE ?? "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const out = process.argv[2];
if (!out) throw new Error("usage: fetch-agy.mjs <output-path>");

const os = platform() === "linux" ? "linux" : platform() === "darwin" ? "darwin" : undefined;
const cpu = arch() === "x64" ? "amd64" : arch() === "arm64" ? "arm64" : undefined;
if (!os || !cpu) throw new Error(`unsupported platform ${platform()}/${arch()}`);
const target = `${os}_${cpu}`; // Debian-based node images use glibc builds

async function get(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`GET ${new URL(url).host} failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

let url = process.env.AGY_URL || "";
let sha512 = (process.env.AGY_SHA512 || "").toLowerCase();
let version = "pinned";
if (!url || !sha512) {
  if (url || sha512) throw new Error("set both AGY_URL and AGY_SHA512 to pin, or neither");
  const manifest = JSON.parse((await get(`${BASE}/manifests/${target}.json`)).toString("utf8"));
  ({ url, sha512, version } = manifest);
  if (typeof url !== "string" || typeof sha512 !== "string") throw new Error("malformed agy manifest");
  sha512 = sha512.toLowerCase();
}
if (new URL(url).protocol !== "https:") throw new Error("agy download URL must be https");

const payload = await get(url);
const actual = createHash("sha512").update(payload).digest("hex");
if (actual !== sha512) throw new Error("agy checksum mismatch; aborting");

// Stage next to the destination: rename() cannot cross filesystems (e.g. /tmp -> a volume).
mkdirSync(dirname(out), { recursive: true });
const work = mkdtempSync(join(dirname(out), ".agy-staging-"));
let binary;
if (/\.tar\.gz(\?|$)/.test(url)) {
  const archive = join(work, "agy.tar.gz");
  writeFileSync(archive, payload);
  execFileSync("tar", ["-xzf", archive, "-C", work, "antigravity"]);
  binary = join(work, "antigravity");
} else {
  binary = join(work, "agy");
  writeFileSync(binary, payload);
}
chmodSync(binary, 0o755);
renameSync(binary, out);
rmSync(work, { recursive: true, force: true });
console.log(JSON.stringify({ agy: { platform: target, version, url, sha512, bytes: readFileSync(out).length } }));
