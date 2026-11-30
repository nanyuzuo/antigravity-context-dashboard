import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TARGET = path.join(os.homedir(), ".gemini", "config", "plugins", "context-dashboard");

const FILES = [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "assets/logo.svg",
  "dist/server.mjs",
  "dist/app.html",
];

for (const rel of FILES) {
  const src = path.join(ROOT, rel);
  const dst = path.join(TARGET, rel);
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await fs.copyFile(src, dst);
}

console.log(`Installed context-dashboard to ${TARGET}`);
