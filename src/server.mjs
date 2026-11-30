#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDashboardSnapshot } from "./transcript-analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = "ui://context-dashboard/app.html";
const APP_MIME = "text/html;profile=mcp-app";
const SERVER_INFO = { name: "context-dashboard", version: "1.1.0" };

function resolveHtmlPath() {
  if (process.env.CONTEXT_DASHBOARD_HTML?.trim()) {
    return path.resolve(process.env.CONTEXT_DASHBOARD_HTML.trim());
  }
  return path.join(__dirname, "app.html");
}

function formatCompactTokens(n) {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "0s";
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function buildTextSummary(snapshot) {
  const s = snapshot.activeSession;
  if (!s) {
    return "暂无可读取的本地 Antigravity 会话日志。";
  }
  const w5 = snapshot.usageWindows?.window5h;
  const w7 = snapshot.usageWindows?.window7d;
  const top7dModel = w7?.models?.[0];
  const lines = [
    `当前最新会话：${s.title} (${s.model})`,
    `- 当前上下文：${formatCompactTokens(s.latestCtx)}（峰值 ${formatCompactTokens(s.peakCtx)}，平均 ${formatCompactTokens(s.avgCtx)}）`,
    `- Token 消耗：新输入 ${formatCompactTokens(s.totalUncachedIn)} / 缓存读取 ${formatCompactTokens(s.totalCacheRead)} / 输出 ${formatCompactTokens(s.totalOutput)}`,
    `- Prompt 缓存命中率：${s.weightedCacheHitRate}%（未命中 ${s.cacheMissCount} 次，压缩 ${s.compactionCount} 次）`,
    `- 耗时统计：总活跃 ${formatDuration(s.activeTimeSec)}（LLM ${formatDuration(s.llmTimeSec)} / 工具 ${formatDuration(s.toolTimeSec + s.streamWaitSec)}，吞吐 ${s.effectiveTps} tok/s）`,
  ];
  if (w5 && w7) {
    const rollStr = w5.nextRollOffInSec > 0 ? `，最早记录约 ${formatDuration(w5.nextRollOffInSec)} 后滑出` : "";
    const topStr = top7dModel ? `（主力模型 ${top7dModel.model} ${top7dModel.sharePct}%）` : "";
    lines.push(
      `- 周期用量：5h 窗口 ${formatCompactTokens(w5.totalTokens)}（${w5.turns} 轮${rollStr}）｜ 7 天累计 ${formatCompactTokens(w7.totalTokens)}${topStr}`,
    );
  }
  return lines.join("\n");
}

const TOOLS = [
  {
    name: "open_context_dashboard",
    title: "Token 看板",
    description:
      "打开本地上下文与 Token 用量可视化侧边栏看板，实时展示当前及历史 Antigravity 会话的 Token 消耗、上下文大小、Prompt 缓存命中率与耗时统计。",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "可选：指定要查看的会话 ID，默认展示最近活跃的会话。",
        },
        range: {
          type: "string",
          enum: ["recent", "24h", "7d", "all"],
          description: "可选：历史统计范围，默认 recent。",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Token 看板" },
          { type: "global", title: "Token 看板" },
        ],
      },
    },
  },
  {
    name: "refresh_dashboard_data",
    title: "Refresh dashboard data",
    description:
      "App-only read-only tool that loads the latest local transcript metrics for the dashboard UI.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        range: { type: "string", enum: ["recent", "24h", "7d", "all"] },
        limit: { type: "integer", minimum: 1, maximum: 80 },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
];

const RESOURCES = [
  {
    uri: APP_URI,
    name: "Token 看板",
    description: "Antigravity 本地上下文与 Token 可视化仪表盘",
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRequest(req) {
  const { id, method, params } = req;
  if (id === undefined || id === null) {
    // Notification (e.g. notifications/initialized) - no response
    return;
  }

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion:
          typeof params?.protocolVersion === "string" && params.protocolVersion
            ? params.protocolVersion
            : "2025-03-26",
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "resources/list") {
      sendResult(id, { resources: RESOURCES });
      return;
    }

    if (method === "resources/templates/list") {
      sendResult(id, { resourceTemplates: [] });
      return;
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const htmlPath = resolveHtmlPath();
      const html = await fs.readFile(htmlPath, "utf8");
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (toolName === "open_context_dashboard" || toolName === "refresh_dashboard_data") {
        const snapshot = await buildDashboardSnapshot({
          sessionId: args.sessionId,
          range: args.range,
          limit: args.limit,
        });
        sendResult(id, {
          content: [{ type: "text", text: buildTextSummary(snapshot) }],
          structuredContent: snapshot,
        });
        return;
      }
      sendError(id, -32602, `Unknown tool: ${toolName}`);
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

let buffer = "";
let pendingRequests = 0;
let stdinEnded = false;

function maybeExit() {
  if (stdinEnded && pendingRequests === 0) {
    process.stdout.end();
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const nl = buffer.indexOf("\n");
    if (nl === -1) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      pendingRequests += 1;
      void handleRequest(msg).finally(() => {
        pendingRequests -= 1;
        maybeExit();
      });
    } catch {
      // Ignore malformed line
    }
  }
});

process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
