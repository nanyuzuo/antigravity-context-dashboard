import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

await fs.mkdir(DIST, { recursive: true });

// 1. Bundle browser UI JS with @modelcontextprotocol/ext-apps
const uiResult = await esbuild.build({
  entryPoints: [path.join(ROOT, "src/ui/main.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});

const jsBundle = uiResult.outputFiles[0].text;
const cssText = await fs.readFile(path.join(ROOT, "src/ui/styles.css"), "utf8");

// Escape closing script tag safely inside inline <script>
const safeJs = jsBundle.replace(/<\/script>/gi, "<\\/script>");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Token & 上下文看板</title>
<style>${cssText}</style>
</head>
<body>
<div id="app"></div>
<script>${safeJs}</script>
</body>
</html>
`;

await fs.writeFile(path.join(DIST, "app.html"), html, "utf8");

// 2. Bundle Node.js MCP server (zero runtime external deps)
await esbuild.build({
  entryPoints: [path.join(ROOT, "src/server.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node20"],
  outfile: path.join(DIST, "server.mjs"),
});

const htmlSizeKb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
const serverStat = await fs.stat(path.join(DIST, "server.mjs"));
console.log(`Build OK: dist/app.html (${htmlSizeKb} KB), dist/server.mjs (${(serverStat.size / 1024).toFixed(1)} KB)`);
