/**
 * Build store-ready zips of the browser extension.
 *
 * Chrome Web Store and Edge Add-ons each get a zip. The files match.
 * The site origin is copied from src/lib/marketing/site-url.ts so the
 * extension calls the same host the rest of the product uses.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = join(root, "extension");
const distDir = join(sourceDir, "dist");
const siteUrlSource = readFileSync(join(root, "src/lib/marketing/site-url.ts"), "utf8");
const siteUrl = siteUrlSource.match(/export const SITE_URL = "([^"]+)"/)?.[1];
if (!siteUrl || !siteUrl.startsWith("https://")) {
  throw new Error("Could not read SITE_URL from src/lib/marketing/site-url.ts");
}
const siteOrigin = siteUrl;
const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { description?: string };
const productName = (packageJson.description ?? "").replace(/ full-system monorepo$/, "").trim();
if (!productName) {
  throw new Error("Could not read the product name from package.json");
}

const files = [
  "manifest.json",
  "background.js",
  "common.js",
  "sidepanel.html",
  "sidepanel.js",
  "sidepanel.css",
  "PRIVACY.md",
  "README.md"
];

function stage(folder: string) {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(folder, "icons"), { recursive: true });
  for (const file of files) {
    const text = readFileSync(join(sourceDir, file), "utf8")
      .replaceAll("__SITE_ORIGIN__", siteOrigin)
      .replaceAll("__PRODUCT_NAME__", productName)
      .replaceAll(" <!-- // pragma: allowlist secret -->", "")
      .replaceAll(" // pragma: allowlist secret", "");
    writeFileSync(join(folder, file), text);
  }
  cpSync(join(root, "public/logo-32.png"), join(folder, "icons/icon-32.png"));
  cpSync(join(root, "public/logo-192.png"), join(folder, "icons/icon-192.png"));
}

function zip(folder: string, zipPath: string) {
  rmSync(zipPath, { force: true });
  execFileSync("zip", ["-r", "-X", zipPath, "."], { cwd: folder });
}

const chromeDir = join(distDir, "chrome");
const edgeDir = join(distDir, "edge");
stage(chromeDir);
stage(edgeDir);
zip(chromeDir, join(distDir, "dashboard-chat-chrome.zip"));
zip(edgeDir, join(distDir, "dashboard-chat-edge.zip"));
console.log(`extension zips ready (${siteOrigin})`);
