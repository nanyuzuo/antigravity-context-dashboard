#!/usr/bin/env node

// src/server.mjs
import { promises as fs2 } from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/transcript-analyzer.mjs
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
function getHomeDir(env = process.env) {
  return process.platform === "win32" ? env.USERPROFILE || env.HOME || os.homedir() : env.HOME || env.USERPROFILE || os.homedir();
}
async function discoverBrainDirs(env = process.env) {
  const home = getHomeDir(env);
  const candidates = [
    { dir: path.join(home, ".gemini", "antigravity", "brain"), surface: "Desktop" },
    { dir: path.join(home, ".gemini", "antigravity-cli", "brain"), surface: "CLI" },
    { dir: path.join(home, ".gemini", "antigravity-ide", "brain"), surface: "IDE" },
    { dir: path.join(home, ".gemini", "antigravity-acp", "brain"), surface: "ACP" }
  ];
  const envGeminiHome = env.GEMINI_HOME?.trim();
  if (envGeminiHome) {
    candidates.push(
      { dir: path.join(envGeminiHome, "antigravity", "brain"), surface: "Desktop" },
      { dir: path.join(envGeminiHome, "antigravity-cli", "brain"), surface: "CLI" },
      { dir: path.join(envGeminiHome, "antigravity-ide", "brain"), surface: "IDE" },
      { dir: path.join(envGeminiHome, "antigravity-acp", "brain"), surface: "ACP" }
    );
  }
  const envAppData = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (envAppData) {
    candidates.push({ dir: path.join(envAppData, "brain"), surface: "App" });
  }
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const item of candidates) {
    try {
      const real = await fs.realpath(item.dir);
      if (seen.has(real)) continue;
      const st = await fs.stat(real);
      if (st.isDirectory()) {
        seen.add(real);
        result.push({ dir: real, surface: item.surface });
      }
    } catch {
    }
  }
  return result;
}
function parseTimeMs(iso) {
  if (typeof iso !== "string" || !iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
function extractTitle(content) {
  if (typeof content !== "string" || !content) return "";
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  const raw = (match ? match[1] : content).replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  return raw.length > 64 ? `${raw.slice(0, 64)}\u2026` : raw;
}
function detectSessionKind(steps) {
  for (const s of steps) {
    if (s.type === "USER_INPUT" && typeof s.content === "string") {
      if (s.content.includes("<SWARM_WORKER") || s.content.includes("swarm worker")) {
        return "swarm";
      }
      if (s.source === "SUBAGENT" || s.content.includes("<SUBAGENT_TASK>")) {
        return "subagent";
      }
      return "main";
    }
  }
  return "main";
}
function estimateContextLimit(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("gemini")) return 1e6;
  if (m.includes("claude")) return 2e5;
  if (m.includes("gpt-5") || m.includes("o3") || m.includes("o4")) return 2e5;
  return 2e5;
}
function round1(n) {
  return Math.round(n * 10) / 10;
}
function round2(n) {
  return Math.round(n * 100) / 100;
}
function parseTranscriptSteps(rawText) {
  const steps = [];
  const lines = rawText.split(/\r?\n/);
  for (const line of lines) {
    if (!line || line[0] !== "{") continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") steps.push(obj);
    } catch {
    }
  }
  return steps;
}
function analyzeSessionSteps(steps, meta) {
  let title = "";
  let firstMs = null;
  let lastMs = null;
  let totalUncachedIn = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalToolCalls = 0;
  let latestCtx = 0;
  let peakCtx = 0;
  let ctxSum = 0;
  let ctxCount = 0;
  let cacheHitSum = 0;
  let cacheHitCount = 0;
  let cacheMissCount = 0;
  let compactionCount = 0;
  let llmTimeSec = 0;
  let streamWaitSec = 0;
  let toolTimeSec = 0;
  let latestModel = "";
  const modelsUsed = /* @__PURE__ */ new Set();
  const turns = [];
  for (const s of steps) {
    const t = parseTimeMs(s.created_at);
    if (t !== null) {
      if (firstMs === null || t < firstMs) firstMs = t;
      if (lastMs === null || t > lastMs) lastMs = t;
    }
    if (!title && s.type === "USER_INPUT") {
      title = extractTitle(s.content);
    }
  }
  let prevCtx = null;
  let turnIndex = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.type !== "PLANNER_RESPONSE") continue;
    turnIndex += 1;
    const tPlanner = parseTimeMs(step.created_at);
    const inTok = Math.max(0, Number(step.input_tokens) || 0);
    const cacheTok = Math.max(0, Number(step.cache_read_tokens) || 0);
    const outTok = Math.max(0, Number(step.output_tokens) || 0);
    const ctxTok = inTok + cacheTok;
    const model = typeof step.model === "string" && step.model.trim() ? step.model.trim() : latestModel;
    if (model) {
      latestModel = model;
      modelsUsed.add(model);
    }
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    totalToolCalls += calls.length;
    totalUncachedIn += inTok;
    totalCacheRead += cacheTok;
    totalOutput += outTok;
    if (ctxTok > 0) {
      latestCtx = ctxTok;
      if (ctxTok > peakCtx) peakCtx = ctxTok;
      ctxSum += ctxTok;
      ctxCount += 1;
    }
    const turnHitRate = ctxTok > 0 ? cacheTok / ctxTok : null;
    if (ctxTok >= 1e4 && turnHitRate !== null) {
      cacheHitSum += turnHitRate;
      cacheHitCount += 1;
    }
    let isCompaction = false;
    let isCacheMiss = false;
    if (prevCtx !== null && ctxTok > 0) {
      if (prevCtx >= 3e4 && ctxTok < prevCtx * 0.78) {
        isCompaction = true;
        compactionCount += 1;
      } else if (prevCtx >= 1e4 && ctxTok >= 1e4) {
        const retained = cacheTok / prevCtx;
        if (turnHitRate !== null && turnHitRate < 0.5 && retained < 0.75) {
          isCacheMiss = true;
          cacheMissCount += 1;
        }
      }
    }
    if (ctxTok > 0) prevCtx = ctxTok;
    const genericTimes = [];
    let nextPlannerMs = null;
    let sawUserOrError = step.status === "ERROR";
    for (let j = i + 1; j < steps.length; j++) {
      const next = steps[j];
      if (next.type === "PLANNER_RESPONSE") {
        nextPlannerMs = parseTimeMs(next.created_at);
        break;
      }
      if (next.type === "USER_INPUT") {
        sawUserOrError = true;
        break;
      }
      if (next.type === "GENERIC") {
        const gt = parseTimeMs(next.created_at);
        if (gt !== null) genericTimes.push(gt);
      }
    }
    let turnLlmSec = 0;
    let turnSpreadSec = 0;
    let turnToolSec = 0;
    if (tPlanner !== null) {
      if (genericTimes.length > 0) {
        const firstGen = Math.min(...genericTimes);
        const lastGen = Math.max(...genericTimes);
        const rawLlm = Math.max(0, (firstGen - tPlanner) / 1e3);
        const rawSpread = Math.max(0, (lastGen - firstGen) / 1e3);
        const rawTool = !sawUserOrError && nextPlannerMs !== null ? Math.max(0, (nextPlannerMs - lastGen) / 1e3) : 0;
        if (rawLlm <= 600) turnLlmSec = rawLlm;
        if (rawSpread <= 600) turnSpreadSec = rawSpread;
        if (rawTool <= 600) turnToolSec = rawTool;
      } else if (!sawUserOrError && nextPlannerMs !== null && calls.length === 0) {
        const rawSpan = Math.max(0, (nextPlannerMs - tPlanner) / 1e3);
        if (rawSpan <= 600) turnLlmSec = rawSpan;
      }
    }
    llmTimeSec += turnLlmSec;
    streamWaitSec += turnSpreadSec;
    toolTimeSec += turnToolSec;
    turns.push({
      turn: turnIndex,
      time: step.created_at || "",
      model: model || "",
      ctx: ctxTok,
      uncachedIn: inTok,
      cacheRead: cacheTok,
      out: outTok,
      hitRate: turnHitRate !== null ? round2(turnHitRate * 100) : null,
      llmSec: round1(turnLlmSec),
      toolSec: round1(turnToolSec + turnSpreadSec),
      toolCount: calls.length,
      isCacheMiss,
      isCompaction
    });
  }
  const activeTimeSec = llmTimeSec + streamWaitSec + toolTimeSec;
  const totalInputAll = totalUncachedIn + totalCacheRead;
  const weightedCacheHitRate = totalInputAll > 0 ? totalCacheRead / totalInputAll : 0;
  const avgTurnCacheHitRate = cacheHitCount > 0 ? cacheHitSum / cacheHitCount : weightedCacheHitRate;
  const effectiveTps = activeTimeSec > 0 ? totalOutput / activeTimeSec : 0;
  return {
    id: meta.id,
    surface: meta.surface,
    kind: detectSessionKind(steps),
    title: title || `\u4F1A\u8BDD ${meta.id.slice(0, 8)}`,
    updatedAt: new Date(meta.mtimeMs).toISOString(),
    updatedAtMs: meta.mtimeMs,
    startedAt: firstMs ? new Date(firstMs).toISOString() : new Date(meta.mtimeMs).toISOString(),
    model: latestModel || "unknown",
    models: [...modelsUsed],
    contextLimitHint: estimateContextLimit(latestModel),
    llmTurns: turnIndex,
    toolCalls: totalToolCalls,
    latestCtx,
    peakCtx,
    avgCtx: ctxCount > 0 ? Math.round(ctxSum / ctxCount) : 0,
    totalUncachedIn,
    totalCacheRead,
    totalOutput,
    totalTokens: totalInputAll + totalOutput,
    weightedCacheHitRate: round1(weightedCacheHitRate * 100),
    avgTurnCacheHitRate: round1(avgTurnCacheHitRate * 100),
    cacheMissCount,
    compactionCount,
    activeTimeSec: round1(activeTimeSec),
    llmTimeSec: round1(llmTimeSec),
    streamWaitSec: round1(streamWaitSec),
    toolTimeSec: round1(toolTimeSec),
    effectiveTps: round1(effectiveTps),
    turns
  };
}
async function listTranscriptCandidates() {
  const brainDirs = await discoverBrainDirs();
  const candidates = [];
  for (const { dir, surface } of brainDirs) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory()) return;
        const convId = entry.name;
        const logsDir = path.join(dir, convId, ".system_generated", "logs");
        const compactPath = path.join(logsDir, "transcript.jsonl");
        const fullPath = path.join(logsDir, "transcript_full.jsonl");
        try {
          const st = await fs.stat(compactPath);
          if (st.isFile() && st.size > 0) {
            candidates.push({ id: convId, surface, filePath: compactPath, mtimeMs: st.mtimeMs });
            return;
          }
        } catch {
        }
        try {
          const st = await fs.stat(fullPath);
          if (st.isFile() && st.size > 0) {
            candidates.push({ id: convId, surface, filePath: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
        }
      })
    );
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}
async function buildDashboardSnapshot(options = {}) {
  const range = ["recent", "24h", "7d", "all"].includes(options.range) ? options.range : "recent";
  const limit = Math.max(1, Math.min(80, Number(options.limit) || (range === "recent" ? 20 : 50)));
  const requestedSessionId = typeof options.sessionId === "string" ? options.sessionId.trim() : "";
  const nowMs = Date.now();
  const cutoffMs = range === "24h" ? nowMs - 24 * 3600 * 1e3 : range === "7d" ? nowMs - 7 * 24 * 3600 * 1e3 : 0;
  const candidates = await listTranscriptCandidates();
  const filtered = cutoffMs > 0 ? candidates.filter((c) => c.mtimeMs >= cutoffMs) : candidates;
  const selectedCandidates = filtered.slice(0, limit);
  if (requestedSessionId && !selectedCandidates.some((c) => c.id === requestedSessionId)) {
    const exact = candidates.find((c) => c.id === requestedSessionId);
    if (exact) selectedCandidates.unshift(exact);
  }
  const parsedSessions = [];
  const batchSize = 8;
  for (let i = 0; i < selectedCandidates.length; i += batchSize) {
    const slice = selectedCandidates.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      slice.map(async (c) => {
        try {
          const raw = await fs.readFile(c.filePath, "utf8");
          const steps = parseTranscriptSteps(raw);
          const analyzed = analyzeSessionSteps(steps, c);
          return analyzed.llmTurns > 0 ? analyzed : null;
        } catch {
          return null;
        }
      })
    );
    for (const s of batchResults) {
      if (s) parsedSessions.push(s);
    }
  }
  parsedSessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const activeSession = requestedSessionId && parsedSessions.find((s) => s.id === requestedSessionId) || parsedSessions[0] || null;
  let sumUncachedIn = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  let sumTurns = 0;
  let sumToolCalls = 0;
  let sumActiveSec = 0;
  let sumLlmSec = 0;
  let sumToolSec = 0;
  let sumMisses = 0;
  let sumCompactions = 0;
  let maxPeakCtx = 0;
  for (const s of parsedSessions) {
    sumUncachedIn += s.totalUncachedIn;
    sumCacheRead += s.totalCacheRead;
    sumOutput += s.totalOutput;
    sumTurns += s.llmTurns;
    sumToolCalls += s.toolCalls;
    sumActiveSec += s.activeTimeSec;
    sumLlmSec += s.llmTimeSec;
    sumToolSec += s.toolTimeSec + s.streamWaitSec;
    sumMisses += s.cacheMissCount;
    sumCompactions += s.compactionCount;
    if (s.peakCtx > maxPeakCtx) maxPeakCtx = s.peakCtx;
  }
  const sumInputAll = sumUncachedIn + sumCacheRead;
  const summary = {
    range,
    totalDiscovered: candidates.length,
    sessionsCount: parsedSessions.length,
    totalTurns: sumTurns,
    totalToolCalls: sumToolCalls,
    totalUncachedIn: sumUncachedIn,
    totalCacheRead: sumCacheRead,
    totalOutput: sumOutput,
    totalTokens: sumInputAll + sumOutput,
    weightedCacheHitRate: sumInputAll > 0 ? round1(sumCacheRead / sumInputAll * 100) : 0,
    totalCacheMisses: sumMisses,
    totalCompactions: sumCompactions,
    maxPeakCtx,
    totalActiveSec: round1(sumActiveSec),
    totalLlmSec: round1(sumLlmSec),
    totalToolSec: round1(sumToolSec),
    effectiveTps: sumActiveSec > 0 ? round1(sumOutput / sumActiveSec) : 0
  };
  const sessionsList = parsedSessions.map(({ turns, ...rest }) => rest);
  return {
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    range,
    summary,
    activeSession,
    sessions: sessionsList
  };
}

// src/server.mjs
var __dirname = path2.dirname(fileURLToPath(import.meta.url));
var APP_URI = "ui://context-dashboard/app.html";
var APP_MIME = "text/html;profile=mcp-app";
var SERVER_INFO = { name: "context-dashboard", version: "1.0.0" };
function resolveHtmlPath() {
  if (process.env.CONTEXT_DASHBOARD_HTML?.trim()) {
    return path2.resolve(process.env.CONTEXT_DASHBOARD_HTML.trim());
  }
  return path2.join(__dirname, "app.html");
}
function formatCompactTokens(n) {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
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
    return "\u6682\u65E0\u53EF\u8BFB\u53D6\u7684\u672C\u5730 Antigravity \u4F1A\u8BDD\u65E5\u5FD7\u3002";
  }
  return [
    `\u5F53\u524D\u6700\u65B0\u4F1A\u8BDD\uFF1A${s.title} (${s.model})`,
    `- \u5F53\u524D\u4E0A\u4E0B\u6587\uFF1A${formatCompactTokens(s.latestCtx)}\uFF08\u5CF0\u503C ${formatCompactTokens(s.peakCtx)}\uFF0C\u5E73\u5747 ${formatCompactTokens(s.avgCtx)}\uFF09`,
    `- Token \u6D88\u8017\uFF1A\u65B0\u8F93\u5165 ${formatCompactTokens(s.totalUncachedIn)} / \u7F13\u5B58\u8BFB\u53D6 ${formatCompactTokens(s.totalCacheRead)} / \u8F93\u51FA ${formatCompactTokens(s.totalOutput)}`,
    `- Prompt \u7F13\u5B58\u547D\u4E2D\u7387\uFF1A${s.weightedCacheHitRate}%\uFF08\u672A\u547D\u4E2D ${s.cacheMissCount} \u6B21\uFF0C\u538B\u7F29 ${s.compactionCount} \u6B21\uFF09`,
    `- \u8017\u65F6\u7EDF\u8BA1\uFF1A\u603B\u6D3B\u8DC3 ${formatDuration(s.activeTimeSec)}\uFF08LLM ${formatDuration(s.llmTimeSec)} / \u5DE5\u5177 ${formatDuration(s.toolTimeSec + s.streamWaitSec)}\uFF0C\u541E\u5410 ${s.effectiveTps} tok/s\uFF09`
  ].join("\n");
}
var TOOLS = [
  {
    name: "open_context_dashboard",
    title: "Token \u770B\u677F",
    description: "\u6253\u5F00\u672C\u5730\u4E0A\u4E0B\u6587\u4E0E Token \u7528\u91CF\u53EF\u89C6\u5316\u4FA7\u8FB9\u680F\u770B\u677F\uFF0C\u5B9E\u65F6\u5C55\u793A\u5F53\u524D\u53CA\u5386\u53F2 Antigravity \u4F1A\u8BDD\u7684 Token \u6D88\u8017\u3001\u4E0A\u4E0B\u6587\u5927\u5C0F\u3001Prompt \u7F13\u5B58\u547D\u4E2D\u7387\u4E0E\u8017\u65F6\u7EDF\u8BA1\u3002",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "\u53EF\u9009\uFF1A\u6307\u5B9A\u8981\u67E5\u770B\u7684\u4F1A\u8BDD ID\uFF0C\u9ED8\u8BA4\u5C55\u793A\u6700\u8FD1\u6D3B\u8DC3\u7684\u4F1A\u8BDD\u3002"
        },
        range: {
          type: "string",
          enum: ["recent", "24h", "7d", "all"],
          description: "\u53EF\u9009\uFF1A\u5386\u53F2\u7EDF\u8BA1\u8303\u56F4\uFF0C\u9ED8\u8BA4 recent\u3002"
        }
      },
      additionalProperties: false
    },
    _meta: {
      ui: {
        resourceUri: APP_URI
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Token \u770B\u677F" },
          { type: "global", title: "Token \u770B\u677F" }
        ]
      }
    }
  },
  {
    name: "refresh_dashboard_data",
    title: "Refresh dashboard data",
    description: "App-only read-only tool that loads the latest local transcript metrics for the dashboard UI.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        range: { type: "string", enum: ["recent", "24h", "7d", "all"] },
        limit: { type: "integer", minimum: 1, maximum: 80 }
      },
      additionalProperties: false
    },
    _meta: {
      ui: {
        visibility: ["app"]
      }
    }
  }
];
var RESOURCES = [
  {
    uri: APP_URI,
    name: "Token \u770B\u677F",
    description: "Antigravity \u672C\u5730\u4E0A\u4E0B\u6587\u4E0E Token \u53EF\u89C6\u5316\u4EEA\u8868\u76D8",
    mimeType: APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  }
];
function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}
`);
}
function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}
function sendError(id, code, message) {
  sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}
async function handleRequest(req) {
  const { id, method, params } = req;
  if (id === void 0 || id === null) {
    return;
  }
  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: typeof params?.protocolVersion === "string" && params.protocolVersion ? params.protocolVersion : "2025-03-26",
        capabilities: {
          tools: {},
          resources: {}
        },
        serverInfo: SERVER_INFO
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
      const html = await fs2.readFile(htmlPath, "utf8");
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false
              }
            }
          }
        ]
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
          limit: args.limit
        });
        sendResult(id, {
          content: [{ type: "text", text: buildTextSummary(snapshot) }],
          structuredContent: snapshot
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
var buffer = "";
var pendingRequests = 0;
var stdinEnded = false;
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
    }
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
