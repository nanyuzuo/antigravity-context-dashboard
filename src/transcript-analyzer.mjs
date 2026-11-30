import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

function getHomeDir(env = process.env) {
  return process.platform === "win32"
    ? env.USERPROFILE || env.HOME || os.homedir()
    : env.HOME || env.USERPROFILE || os.homedir();
}

export async function discoverBrainDirs(env = process.env) {
  const home = getHomeDir(env);
  const candidates = [
    { dir: path.join(home, ".gemini", "antigravity", "brain"), surface: "Desktop" },
    { dir: path.join(home, ".gemini", "antigravity-cli", "brain"), surface: "CLI" },
    { dir: path.join(home, ".gemini", "antigravity-ide", "brain"), surface: "IDE" },
    { dir: path.join(home, ".gemini", "antigravity-acp", "brain"), surface: "ACP" },
  ];
  const envGeminiHome = env.GEMINI_HOME?.trim();
  if (envGeminiHome) {
    candidates.push(
      { dir: path.join(envGeminiHome, "antigravity", "brain"), surface: "Desktop" },
      { dir: path.join(envGeminiHome, "antigravity-cli", "brain"), surface: "CLI" },
      { dir: path.join(envGeminiHome, "antigravity-ide", "brain"), surface: "IDE" },
      { dir: path.join(envGeminiHome, "antigravity-acp", "brain"), surface: "ACP" },
    );
  }
  const envAppData = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (envAppData) {
    candidates.push({ dir: path.join(envAppData, "brain"), surface: "App" });
  }

  const seen = new Set();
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
      // Directory doesn't exist or unreadable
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
  const raw = (match ? match[1] : content)
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "";
  return raw.length > 64 ? `${raw.slice(0, 64)}…` : raw;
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
  if (m.includes("gemini")) return 1_000_000;
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-5") || m.includes("o3") || m.includes("o4")) return 200_000;
  return 200_000;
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
      // Ignore partial line while file is actively being written
    }
  }
  return steps;
}

export function analyzeSessionSteps(steps, meta) {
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
  const modelsUsed = new Set();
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
    if (ctxTok >= 10_000 && turnHitRate !== null) {
      cacheHitSum += turnHitRate;
      cacheHitCount += 1;
    }

    let isCompaction = false;
    let isCacheMiss = false;
    if (prevCtx !== null && ctxTok > 0) {
      if (prevCtx >= 30_000 && ctxTok < prevCtx * 0.78) {
        isCompaction = true;
        compactionCount += 1;
      } else if (prevCtx >= 10_000 && ctxTok >= 10_000) {
        const retained = cacheTok / prevCtx;
        if (turnHitRate !== null && turnHitRate < 0.5 && retained < 0.75) {
          isCacheMiss = true;
          cacheMissCount += 1;
        }
      }
    }
    if (ctxTok > 0) prevCtx = ctxTok;

    // Collect subsequent GENERIC steps until next PLANNER_RESPONSE / USER_INPUT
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
        const rawLlm = Math.max(0, (firstGen - tPlanner) / 1000);
        const rawSpread = Math.max(0, (lastGen - firstGen) / 1000);
        const rawTool =
          !sawUserOrError && nextPlannerMs !== null
            ? Math.max(0, (nextPlannerMs - lastGen) / 1000)
            : 0;
        if (rawLlm <= 600) turnLlmSec = rawLlm;
        if (rawSpread <= 600) turnSpreadSec = rawSpread;
        if (rawTool <= 600) turnToolSec = rawTool;
      } else if (!sawUserOrError && nextPlannerMs !== null && calls.length === 0) {
        const rawSpan = Math.max(0, (nextPlannerMs - tPlanner) / 1000);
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
      isCompaction,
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
    title: title || `会话 ${meta.id.slice(0, 8)}`,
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
    turns,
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
          // Try full transcript fallback
        }
        try {
          const st = await fs.stat(fullPath);
          if (st.isFile() && st.size > 0) {
            candidates.push({ id: convId, surface, filePath: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // No transcript yet
        }
      }),
    );
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

export async function buildDashboardSnapshot(options = {}) {
  const range = ["recent", "24h", "7d", "all"].includes(options.range) ? options.range : "recent";
  const limit = Math.max(1, Math.min(80, Number(options.limit) || (range === "recent" ? 20 : 50)));
  const requestedSessionId = typeof options.sessionId === "string" ? options.sessionId.trim() : "";

  const nowMs = Date.now();
  const cutoffMs =
    range === "24h"
      ? nowMs - 24 * 3600 * 1000
      : range === "7d"
        ? nowMs - 7 * 24 * 3600 * 1000
        : 0;

  const candidates = await listTranscriptCandidates();
  const filtered = cutoffMs > 0 ? candidates.filter((c) => c.mtimeMs >= cutoffMs) : candidates;
  const selectedCandidates = filtered.slice(0, limit);

  if (
    requestedSessionId &&
    !selectedCandidates.some((c) => c.id === requestedSessionId)
  ) {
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
      }),
    );
    for (const s of batchResults) {
      if (s) parsedSessions.push(s);
    }
  }

  parsedSessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const activeSession =
    (requestedSessionId && parsedSessions.find((s) => s.id === requestedSessionId)) ||
    parsedSessions[0] ||
    null;

  // Aggregate summary across all parsed sessions in range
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
    weightedCacheHitRate: sumInputAll > 0 ? round1((sumCacheRead / sumInputAll) * 100) : 0,
    totalCacheMisses: sumMisses,
    totalCompactions: sumCompactions,
    maxPeakCtx,
    totalActiveSec: round1(sumActiveSec),
    totalLlmSec: round1(sumLlmSec),
    totalToolSec: round1(sumToolSec),
    effectiveTps: sumActiveSec > 0 ? round1(sumOutput / sumActiveSec) : 0,
  };

  // Keep payload compact (well under 1 MiB): send per-turn arrays only for activeSession
  const sessionsList = parsedSessions.map(({ turns, ...rest }) => rest);

  return {
    generatedAt: new Date().toISOString(),
    range,
    summary,
    activeSession,
    sessions: sessionsList,
  };
}
