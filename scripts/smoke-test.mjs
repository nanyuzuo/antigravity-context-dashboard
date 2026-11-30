import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "context-dashboard-smoke-"));
const sessionLogDir = path.join(fixtureRoot, "brain", "smoke-session-001", ".system_generated", "logs");
await fs.mkdir(sessionLogDir, { recursive: true });

const now = Date.now();
const fixtureLines = [
  { type: "USER_INPUT", content: "<USER_REQUEST>Smoke test session</USER_REQUEST>", created_at: new Date(now - 10_000).toISOString() },
  { type: "PLANNER_RESPONSE", model: "gemini-3-pro", input_tokens: 12000, cache_read_tokens: 0, output_tokens: 450, tool_calls: [{ name: "read_file" }], created_at: new Date(now - 8_000).toISOString() },
  { type: "GENERIC", created_at: new Date(now - 7_200).toISOString() },
  { type: "PLANNER_RESPONSE", model: "gemini-3-pro", input_tokens: 1800, cache_read_tokens: 12450, output_tokens: 620, tool_calls: [], created_at: new Date(now - 5_000).toISOString() },
];
await fs.writeFile(
  path.join(sessionLogDir, "transcript.jsonl"),
  fixtureLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  "utf8",
);

try {
  await new Promise((resolve, reject) => {
    const proc = spawn("node", ["dist/server.mjs"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: fixtureRoot },
    });
    const responses = [];
    let buf = "";
    let errBuf = "";

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => { errBuf += d; });
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      while (buf.includes("\n")) {
        const i = buf.indexOf("\n");
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "resources/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "ui://context-dashboard/app.html" } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "open_context_dashboard", arguments: { sessionId: "smoke-session-001" } } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "refresh_dashboard_data", arguments: { range: "24h" } } },
    ];

    for (const r of reqs) proc.stdin.write(`${JSON.stringify(r)}\n`);
    proc.stdin.end();

    proc.on("close", (code) => {
      if (errBuf) console.error("stderr:", errBuf);
      if (code !== 0) return reject(new Error(`Server exited with code ${code}`));
      const byId = Object.fromEntries(responses.map((r) => [r.id, r]));
      const init = byId[1]?.result;
      const tools = byId[2]?.result?.tools || [];
      const resList = byId[3]?.result?.resources || [];
      const html = byId[4]?.result?.contents?.[0];
      const openRes = byId[5]?.result;
      const refreshRes = byId[6]?.result;

      const sc = openRes?.structuredContent;
      const sc24 = refreshRes?.structuredContent;
      const htmlBytes = Buffer.byteLength(html?.text || "", "utf8");
      const scBytes = Buffer.byteLength(JSON.stringify(sc || {}), "utf8");

      console.log("init:", JSON.stringify(init?.capabilities));
      console.log("tools:", tools.map((t) => t.name).join(", "));
      console.log("entrypoints:", JSON.stringify(tools[0]?._meta?.["com.google.antigravity/ui"]?.entrypoints));
      console.log("resources:", resList.map((r) => `${r.uri} (${r.mimeType})`).join(", "));
      console.log(`htmlBytes=${htmlBytes} structuredContentBytes=${scBytes}`);
      console.log("24h summary:", JSON.stringify(sc24?.summary));
      console.log("active turns:", sc?.activeSession?.turns?.length, "sessions:", sc?.sessions?.length);

      if (
        !init?.capabilities?.resources ||
        !init?.capabilities?.tools ||
        tools.length !== 2 ||
        html?.mimeType !== "text/html;profile=mcp-app" ||
        htmlBytes < 10_000 ||
        htmlBytes > 10 * 1024 * 1024 ||
        scBytes > 1024 * 1024 ||
        sc?.activeSession?.id !== "smoke-session-001" ||
        sc?.activeSession?.turns?.length !== 2
      ) {
        return reject(new Error("Smoke test assertions failed!"));
      }
      resolve();
    });
  });
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
