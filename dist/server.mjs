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
function classifyModelFamily(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("gemini")) return "Gemini";
  if (m.includes("claude")) return "Claude";
  if (m.includes("gpt") || m.includes("o3") || m.includes("o4") || m.includes("openai")) return "GPT";
  return "Other";
}
function formatLocalDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function buildUsageWindows(sessions, nowMs) {
  const WINDOW_5H_MS = 5 * 3600 * 1e3;
  const WINDOW_7D_MS = 7 * 24 * 3600 * 1e3;
  const BUCKET_COUNT = 20;
  const BUCKET_MS = WINDOW_5H_MS / BUCKET_COUNT;
  const start5hMs = nowMs - WINDOW_5H_MS;
  const start7dMs = nowMs - WINDOW_7D_MS;
  const timeline5h = Array.from({ length: BUCKET_COUNT }, (_, idx) => {
    const bStart = start5hMs + idx * BUCKET_MS;
    const bEnd = bStart + BUCKET_MS;
    return {
      index: idx,
      startAt: new Date(bStart).toISOString(),
      endAt: new Date(bEnd).toISOString(),
      turns: 0,
      uncachedIn: 0,
      cacheRead: 0,
      output: 0,
      totalTokens: 0
    };
  });
  const todayMidnight = new Date(nowMs);
  todayMidnight.setHours(0, 0, 0, 0);
  const daily7d = [];
  const dailyMap = /* @__PURE__ */ new Map();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const dayMs = todayMidnight.getTime() - offset * 24 * 3600 * 1e3;
    const key = formatLocalDayKey(dayMs);
    const entry = {
      date: key,
      label: key.slice(5),
      // MM-DD
      turns: 0,
      uncachedIn: 0,
      cacheRead: 0,
      output: 0,
      totalTokens: 0,
      byFamily: { Gemini: 0, Claude: 0, GPT: 0, Other: 0 }
    };
    daily7d.push(entry);
    dailyMap.set(key, entry);
  }
  const agg5h = {
    sessionIds: /* @__PURE__ */ new Set(),
    turns: 0,
    toolCalls: 0,
    uncachedIn: 0,
    cacheRead: 0,
    output: 0,
    earliestTurnMs: null,
    models: /* @__PURE__ */ new Map()
  };
  const agg7d = {
    sessionIds: /* @__PURE__ */ new Set(),
    turns: 0,
    toolCalls: 0,
    uncachedIn: 0,
    cacheRead: 0,
    output: 0,
    models: /* @__PURE__ */ new Map()
  };
  function recordModel(map, modelName, sessionId, turnMs, inTok, cacheTok, outTok, toolCount) {
    const key = modelName || "unknown";
    let rec = map.get(key);
    if (!rec) {
      rec = {
        model: key,
        family: classifyModelFamily(key),
        sessionIds: /* @__PURE__ */ new Set(),
        turns: 0,
        toolCalls: 0,
        uncachedIn: 0,
        cacheRead: 0,
        output: 0,
        earliestTurnMs: null,
        latestTurnMs: null
      };
      map.set(key, rec);
    }
    rec.sessionIds.add(sessionId);
    rec.turns += 1;
    rec.toolCalls += toolCount;
    rec.uncachedIn += inTok;
    rec.cacheRead += cacheTok;
    rec.output += outTok;
    if (rec.earliestTurnMs === null || turnMs < rec.earliestTurnMs) rec.earliestTurnMs = turnMs;
    if (rec.latestTurnMs === null || turnMs > rec.latestTurnMs) rec.latestTurnMs = turnMs;
  }
  for (const session of sessions) {
    const turns = Array.isArray(session.turns) ? session.turns : [];
    for (const t of turns) {
      const parsedMs = parseTimeMs(t.time);
      const rawMs = parsedMs !== null ? parsedMs : session.updatedAtMs;
      const turnMs = Math.min(nowMs, rawMs);
      if (turnMs < start7dMs) continue;
      const modelName = t.model || session.model || "unknown";
      const family = classifyModelFamily(modelName);
      const inTok = t.uncachedIn || 0;
      const cacheTok = t.cacheRead || 0;
      const outTok = t.out || 0;
      const totalTok = inTok + cacheTok + outTok;
      const toolCount = t.toolCount || 0;
      agg7d.sessionIds.add(session.id);
      agg7d.turns += 1;
      agg7d.toolCalls += toolCount;
      agg7d.uncachedIn += inTok;
      agg7d.cacheRead += cacheTok;
      agg7d.output += outTok;
      recordModel(agg7d.models, modelName, session.id, turnMs, inTok, cacheTok, outTok, toolCount);
      const dayEntry = dailyMap.get(formatLocalDayKey(turnMs));
      if (dayEntry) {
        dayEntry.turns += 1;
        dayEntry.uncachedIn += inTok;
        dayEntry.cacheRead += cacheTok;
        dayEntry.output += outTok;
        dayEntry.totalTokens += totalTok;
        dayEntry.byFamily[family] = (dayEntry.byFamily[family] || 0) + totalTok;
      }
      if (turnMs >= start5hMs) {
        agg5h.sessionIds.add(session.id);
        agg5h.turns += 1;
        agg5h.toolCalls += toolCount;
        agg5h.uncachedIn += inTok;
        agg5h.cacheRead += cacheTok;
        agg5h.output += outTok;
        if (agg5h.earliestTurnMs === null || turnMs < agg5h.earliestTurnMs) {
          agg5h.earliestTurnMs = turnMs;
        }
        recordModel(agg5h.models, modelName, session.id, turnMs, inTok, cacheTok, outTok, toolCount);
        const bIdx = Math.min(
          BUCKET_COUNT - 1,
          Math.max(0, Math.floor((turnMs - start5hMs) / BUCKET_MS))
        );
        const bucket = timeline5h[bIdx];
        bucket.turns += 1;
        bucket.uncachedIn += inTok;
        bucket.cacheRead += cacheTok;
        bucket.output += outTok;
        bucket.totalTokens += totalTok;
      }
    }
  }
  function finalizeModels(map, grandTotalTokens, includeRollOff) {
    return [...map.values()].map((rec) => {
      const inputAll = rec.uncachedIn + rec.cacheRead;
      const totalTokens = inputAll + rec.output;
      const nextRollOffMs = includeRollOff && rec.earliestTurnMs !== null ? rec.earliestTurnMs + WINDOW_5H_MS : null;
      return {
        model: rec.model,
        family: rec.family,
        sessionsCount: rec.sessionIds.size,
        turns: rec.turns,
        toolCalls: rec.toolCalls,
        uncachedIn: rec.uncachedIn,
        cacheRead: rec.cacheRead,
        output: rec.output,
        totalTokens,
        sharePct: grandTotalTokens > 0 ? round1(totalTokens / grandTotalTokens * 100) : 0,
        cacheHitRate: inputAll > 0 ? round1(rec.cacheRead / inputAll * 100) : 0,
        lastUsedAt: rec.latestTurnMs ? new Date(rec.latestTurnMs).toISOString() : null,
        ...includeRollOff ? {
          earliestTurnAt: rec.earliestTurnMs ? new Date(rec.earliestTurnMs).toISOString() : null,
          nextRollOffAt: nextRollOffMs ? new Date(nextRollOffMs).toISOString() : null,
          nextRollOffInSec: nextRollOffMs !== null ? Math.max(0, Math.round((nextRollOffMs - nowMs) / 1e3)) : 0
        } : {}
      };
    }).sort((a, b) => b.totalTokens - a.totalTokens);
  }
  const inAll5h = agg5h.uncachedIn + agg5h.cacheRead;
  const total5h = inAll5h + agg5h.output;
  const nextRollOff5hMs = agg5h.earliestTurnMs !== null ? agg5h.earliestTurnMs + WINDOW_5H_MS : null;
  const firstActiveBucket = timeline5h.find((b) => b.totalTokens > 0) || null;
  const inAll7d = agg7d.uncachedIn + agg7d.cacheRead;
  const total7d = inAll7d + agg7d.output;
  return {
    window5h: {
      windowHours: 5,
      cutoffAt: new Date(start5hMs).toISOString(),
      sessionsCount: agg5h.sessionIds.size,
      turns: agg5h.turns,
      toolCalls: agg5h.toolCalls,
      uncachedIn: agg5h.uncachedIn,
      cacheRead: agg5h.cacheRead,
      output: agg5h.output,
      totalTokens: total5h,
      weightedCacheHitRate: inAll5h > 0 ? round1(agg5h.cacheRead / inAll5h * 100) : 0,
      earliestTurnAt: agg5h.earliestTurnMs ? new Date(agg5h.earliestTurnMs).toISOString() : null,
      nextRollOffAt: nextRollOff5hMs ? new Date(nextRollOff5hMs).toISOString() : null,
      nextRollOffInSec: nextRollOff5hMs !== null ? Math.max(0, Math.round((nextRollOff5hMs - nowMs) / 1e3)) : 0,
      nextRollOffBucketTokens: firstActiveBucket ? firstActiveBucket.totalTokens : 0,
      timeline: timeline5h,
      models: finalizeModels(agg5h.models, total5h, true)
    },
    window7d: {
      windowDays: 7,
      cutoffAt: new Date(start7dMs).toISOString(),
      sessionsCount: agg7d.sessionIds.size,
      turns: agg7d.turns,
      toolCalls: agg7d.toolCalls,
      uncachedIn: agg7d.uncachedIn,
      cacheRead: agg7d.cacheRead,
      output: agg7d.output,
      totalTokens: total7d,
      weightedCacheHitRate: inAll7d > 0 ? round1(agg7d.cacheRead / inAll7d * 100) : 0,
      daily: daily7d,
      models: finalizeModels(agg7d.models, total7d, false)
    }
  };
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
  const cutoff7dMs = nowMs - 7 * 24 * 3600 * 1e3;
  const window7dCandidates = candidates.filter((c) => c.mtimeMs >= cutoff7dMs).slice(0, 160);
  const uniqueCandidatesMap = /* @__PURE__ */ new Map();
  for (const c of selectedCandidates) uniqueCandidatesMap.set(c.filePath, c);
  for (const c of window7dCandidates) {
    if (!uniqueCandidatesMap.has(c.filePath)) uniqueCandidatesMap.set(c.filePath, c);
  }
  const uniqueCandidates = [...uniqueCandidatesMap.values()];
  const parsedByPath = /* @__PURE__ */ new Map();
  const batchSize = 8;
  for (let i = 0; i < uniqueCandidates.length; i += batchSize) {
    const slice = uniqueCandidates.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      slice.map(async (c) => {
        try {
          const raw = await fs.readFile(c.filePath, "utf8");
          const steps = parseTranscriptSteps(raw);
          const analyzed = analyzeSessionSteps(steps, c);
          return analyzed.llmTurns > 0 ? { filePath: c.filePath, analyzed } : null;
        } catch {
          return null;
        }
      })
    );
    for (const item of batchResults) {
      if (item) parsedByPath.set(item.filePath, item.analyzed);
    }
  }
  const parsedSessions = selectedCandidates.map((c) => parsedByPath.get(c.filePath)).filter(Boolean).sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const parsed7dSessions = window7dCandidates.map((c) => parsedByPath.get(c.filePath)).filter(Boolean);
  const usageWindows = buildUsageWindows(parsed7dSessions, nowMs);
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
    usageWindows,
    activeSession,
    sessions: sessionsList
  };
}

// src/server.mjs
var __dirname = path2.dirname(fileURLToPath(import.meta.url));
var APP_URI = "ui://context-dashboard/app.html";
var APP_MIME = "text/html;profile=mcp-app";
var SERVER_INFO = { name: "context-dashboard", version: "1.1.0" };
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
  const w5 = snapshot.usageWindows?.window5h;
  const w7 = snapshot.usageWindows?.window7d;
  const top7dModel = w7?.models?.[0];
  const lines = [
    `\u5F53\u524D\u6700\u65B0\u4F1A\u8BDD\uFF1A${s.title} (${s.model})`,
    `- \u5F53\u524D\u4E0A\u4E0B\u6587\uFF1A${formatCompactTokens(s.latestCtx)}\uFF08\u5CF0\u503C ${formatCompactTokens(s.peakCtx)}\uFF0C\u5E73\u5747 ${formatCompactTokens(s.avgCtx)}\uFF09`,
    `- Token \u6D88\u8017\uFF1A\u65B0\u8F93\u5165 ${formatCompactTokens(s.totalUncachedIn)} / \u7F13\u5B58\u8BFB\u53D6 ${formatCompactTokens(s.totalCacheRead)} / \u8F93\u51FA ${formatCompactTokens(s.totalOutput)}`,
    `- Prompt \u7F13\u5B58\u547D\u4E2D\u7387\uFF1A${s.weightedCacheHitRate}%\uFF08\u672A\u547D\u4E2D ${s.cacheMissCount} \u6B21\uFF0C\u538B\u7F29 ${s.compactionCount} \u6B21\uFF09`,
    `- \u8017\u65F6\u7EDF\u8BA1\uFF1A\u603B\u6D3B\u8DC3 ${formatDuration(s.activeTimeSec)}\uFF08LLM ${formatDuration(s.llmTimeSec)} / \u5DE5\u5177 ${formatDuration(s.toolTimeSec + s.streamWaitSec)}\uFF0C\u541E\u5410 ${s.effectiveTps} tok/s\uFF09`
  ];
  if (w5 && w7) {
    const rollStr = w5.nextRollOffInSec > 0 ? `\uFF0C\u6700\u65E9\u8BB0\u5F55\u7EA6 ${formatDuration(w5.nextRollOffInSec)} \u540E\u6ED1\u51FA` : "";
    const topStr = top7dModel ? `\uFF08\u4E3B\u529B\u6A21\u578B ${top7dModel.model} ${top7dModel.sharePct}%\uFF09` : "";
    lines.push(
      `- \u5468\u671F\u7528\u91CF\uFF1A5h \u7A97\u53E3 ${formatCompactTokens(w5.totalTokens)}\uFF08${w5.turns} \u8F6E${rollStr}\uFF09\uFF5C 7 \u5929\u7D2F\u8BA1 ${formatCompactTokens(w7.totalTokens)}${topStr}`
    );
  }
  return lines.join("\n");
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
