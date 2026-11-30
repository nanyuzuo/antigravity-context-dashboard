import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const state = {
  data: null,
  tab: "session", // "session" | "history"
  selectedSessionId: "",
  range: "recent",
  contextCap: 0, // 0 = auto from model hint
  autoRefresh: true,
  loading: false,
  error: "",
};

let refreshTimer = null;
let inFlight = false;
let receivedInitialResult = false;

const app = new App({ name: "context-dashboard", version: "1.0.0" }, {});

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(2)}K`;
  return String(Math.round(v));
}

function fmtExact(n) {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

function fmtDur(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return "0s";
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtRelTime(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const diff = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  return `${Math.floor(diff / 86400)}天前`;
}

function fmtShortClock(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function getEffectiveCap(session) {
  if (state.contextCap > 0) return state.contextCap;
  return session?.contextLimitHint || 200_000;
}

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

async function fetchFreshData({ sessionId, range } = {}) {
  if (inFlight) return;
  inFlight = true;
  state.loading = true;
  state.error = "";
  renderStatusOnly();

  try {
    const args = {
      range: range || state.range,
    };
    const sid = sessionId !== undefined ? sessionId : state.selectedSessionId;
    if (sid) args.sessionId = sid;

    const res = await app.callServerTool({
      name: "refresh_dashboard_data",
      arguments: args,
    });
    if (res?.structuredContent) {
      state.data = res.structuredContent;
      if (state.data.activeSession && !state.selectedSessionId) {
        state.selectedSessionId = state.data.activeSession.id;
      }
    }
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    inFlight = false;
    state.loading = false;
    render();
  }
}

function scheduleAutoRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (!state.autoRefresh) return;
  refreshTimer = setInterval(() => {
    if (document.visibilityState === "visible" && !inFlight) {
      void fetchFreshData();
    }
  }, 10_000);
}

function renderContextChart(turns) {
  if (!turns || turns.length === 0) {
    return `<div class="empty-state">暂无轮次数据</div>`;
  }

  const width = 460;
  const height = 165;
  const padL = 42;
  const padR = 10;
  const padT = 14;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxCtx = Math.max(10_000, ...turns.map((t) => t.ctx || 0));
  const niceMax = Math.ceil(maxCtx / 50_000) * 50_000;
  const n = turns.length;
  const stepX = plotW / Math.max(1, n);
  const barW = Math.max(2, Math.min(18, stepX * 0.72));

  const yTicks = [0, 0.5, 1];
  const gridLines = yTicks
    .map((ratio) => {
      const y = padT + plotH * (1 - ratio);
      const val = niceMax * ratio;
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="var(--border-secondary)" stroke-width="1"/>
        <text x="${padL - 5}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-tertiary)" font-size="9.5" font-family="var(--font-mono)">${fmtTok(val)}</text>
      `;
    })
    .join("");

  const bars = turns
    .map((t, idx) => {
      const cx = padL + stepX * idx + stepX / 2;
      const x = cx - barW / 2;
      const cacheH = (t.cacheRead / niceMax) * plotH;
      const inH = (t.uncachedIn / niceMax) * plotH;
      const cacheY = padT + plotH - cacheH;
      const inY = cacheY - inH;

      const missDot = t.isCacheMiss
        ? `<circle cx="${cx.toFixed(1)}" cy="${Math.max(padT + 3, inY - 5).toFixed(1)}" r="3" fill="var(--accent-danger)"/>`
        : "";
      const compactLine = t.isCompaction
        ? `<line x1="${cx.toFixed(1)}" y1="${padT}" x2="${cx.toFixed(1)}" y2="${padT + plotH}" stroke="var(--accent-success)" stroke-width="1" stroke-dasharray="3 2"/>`
        : "";

      return `
        ${compactLine}
        <rect x="${x.toFixed(1)}" y="${cacheY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, cacheH).toFixed(1)}" rx="1.5" fill="var(--accent-info)" opacity="0.82"/>
        <rect x="${x.toFixed(1)}" y="${inY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, inH).toFixed(1)}" rx="1.5" fill="var(--accent-purple)" opacity="0.92"/>
        ${missDot}
        <rect class="ctx-hit" data-idx="${idx}" x="${(padL + stepX * idx).toFixed(1)}" y="${padT}" width="${Math.max(4, stepX).toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:crosshair"/>
      `;
    })
    .join("");

  const xLabels = [];
  const labelIndexes = n <= 6 ? turns.map((_, i) => i) : [0, Math.floor(n / 2), n - 1];
  for (const idx of new Set(labelIndexes)) {
    const cx = padL + stepX * idx + stepX / 2;
    xLabels.push(
      `<text x="${cx.toFixed(1)}" y="${height - 5}" text-anchor="middle" fill="var(--text-tertiary)" font-size="9.5" font-family="var(--font-mono)">#${turns[idx].turn}</text>`,
    );
  }

  return `
    <div class="chart-wrap" id="ctx-chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Context growth chart">
        ${gridLines}
        ${bars}
        ${xLabels.join("")}
      </svg>
      <div class="tooltip" id="ctx-tooltip"></div>
    </div>
  `;
}

function renderLatencyChart(turns) {
  if (!turns || turns.length === 0) {
    return `<div class="empty-state">暂无耗时数据</div>`;
  }

  const width = 460;
  const height = 165;
  const padL = 38;
  const padR = 10;
  const padT = 14;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxSec = Math.max(5, ...turns.map((t) => (t.llmSec || 0) + (t.toolSec || 0)));
  const niceMax = maxSec <= 10 ? 10 : Math.ceil(maxSec / 10) * 10;
  const n = turns.length;
  const stepX = plotW / Math.max(1, n);
  const barW = Math.max(2, Math.min(18, stepX * 0.72));

  const yTicks = [0, 0.5, 1];
  const gridLines = yTicks
    .map((ratio) => {
      const y = padT + plotH * (1 - ratio);
      const val = niceMax * ratio;
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" stroke="var(--border-secondary)" stroke-width="1"/>
        <text x="${padL - 5}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-tertiary)" font-size="9.5" font-family="var(--font-mono)">${Math.round(val)}s</text>
      `;
    })
    .join("");

  const bars = turns
    .map((t, idx) => {
      const cx = padL + stepX * idx + stepX / 2;
      const x = cx - barW / 2;
      const llmH = ((t.llmSec || 0) / niceMax) * plotH;
      const toolH = ((t.toolSec || 0) / niceMax) * plotH;
      const llmY = padT + plotH - llmH;
      const toolY = llmY - toolH;

      return `
        <rect x="${x.toFixed(1)}" y="${llmY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, llmH).toFixed(1)}" rx="1.5" fill="var(--accent-info)" opacity="0.86"/>
        <rect x="${x.toFixed(1)}" y="${toolY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, toolH).toFixed(1)}" rx="1.5" fill="var(--accent-warning)" opacity="0.88"/>
        <rect class="lat-hit" data-idx="${idx}" x="${(padL + stepX * idx).toFixed(1)}" y="${padT}" width="${Math.max(4, stepX).toFixed(1)}" height="${plotH}" fill="transparent" style="cursor:crosshair"/>
      `;
    })
    .join("");

  const xLabels = [];
  const labelIndexes = n <= 6 ? turns.map((_, i) => i) : [0, Math.floor(n / 2), n - 1];
  for (const idx of new Set(labelIndexes)) {
    const cx = padL + stepX * idx + stepX / 2;
    xLabels.push(
      `<text x="${cx.toFixed(1)}" y="${height - 5}" text-anchor="middle" fill="var(--text-tertiary)" font-size="9.5" font-family="var(--font-mono)">#${turns[idx].turn}</text>`,
    );
  }

  return `
    <div class="chart-wrap" id="lat-chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Latency breakdown chart">
        ${gridLines}
        ${bars}
        ${xLabels.join("")}
      </svg>
      <div class="tooltip" id="lat-tooltip"></div>
    </div>
  `;
}

function renderSessionTab(data) {
  const s = data.activeSession;
  if (!s) {
    return `<div class="card empty-state">未发现本地 Antigravity 会话日志。发送任意对话后点击刷新即可查看。</div>`;
  }

  const cap = getEffectiveCap(s);
  const pct = Math.min(100, (s.latestCtx / cap) * 100);
  const barTone = s.latestCtx >= 200_000 ? "danger" : s.latestCtx >= 120_000 ? "warn" : "healthy";

  const totalTok = Math.max(1, s.totalTokens);
  const pCache = (s.totalCacheRead / totalTok) * 100;
  const pIn = (s.totalUncachedIn / totalTok) * 100;
  const pOut = (s.totalOutput / totalTok) * 100;

  const totalTime = Math.max(0.1, s.activeTimeSec);
  const pLlm = (s.llmTimeSec / totalTime) * 100;
  const pTool = ((s.toolTimeSec + s.streamWaitSec) / totalTime) * 100;

  const cacheBadgeClass =
    s.weightedCacheHitRate >= 85 ? "success" : s.weightedCacheHitRate >= 60 ? "warning" : "danger";

  const sessionOptions = (data.sessions || [])
    .map((item) => {
      const selected = item.id === s.id ? "selected" : "";
      const label = `[${item.surface}] ${item.title} · ${fmtTok(item.latestCtx)} · ${fmtRelTime(item.updatedAt)}`;
      return `<option value="${esc(item.id)}" ${selected}>${esc(label)}</option>`;
    })
    .join("");

  const recentTurns = [...(s.turns || [])].slice(-12).reverse();
  const recentRows = recentTurns
    .map((t) => {
      const flag = t.isCompaction
        ? `<span class="badge success">压缩</span>`
        : t.isCacheMiss
          ? `<span class="badge danger">Miss</span>`
          : `<span class="badge">正常</span>`;
      const hitStr = t.hitRate !== null ? `${t.hitRate.toFixed(1)}%` : "-";
      return `
        <tr>
          <td class="num">#${t.turn}</td>
          <td class="num">${fmtTok(t.ctx)}</td>
          <td class="num">${hitStr}</td>
          <td class="num">${fmtTok(t.uncachedIn)}</td>
          <td class="num">${fmtTok(t.out)}</td>
          <td class="num">${t.llmSec.toFixed(1)}s / ${t.toolSec.toFixed(1)}s</td>
          <td>${flag}</td>
        </tr>
      `;
    })
    .join("");

  const capOptions = [200_000, 500_000, 1_000_000];

  return `
    <div class="session-bar">
      <select class="session-select" id="session-select" aria-label="选择会话">
        ${sessionOptions}
      </select>
      <span class="badge info">${esc(s.model)}</span>
      <span class="badge">${esc(s.surface)} · ${fmtRelTime(s.updatedAt)}</span>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">当前上下文窗口占用</div>
        <div class="cap-pills">
          ${capOptions
            .map(
              (c) =>
                `<button class="cap-pill ${cap === c ? "active" : ""}" data-cap="${c}">${c / 1000 >= 1000 ? "1M" : `${c / 1000}K`}</button>`,
            )
            .join("")}
        </div>
      </div>
      <div class="ctx-main">
        <div>
          <span class="ctx-value">${fmtTok(s.latestCtx)}</span>
          <span class="ctx-denom">/ ${fmtTok(cap)} (${pct.toFixed(1)}%)</span>
        </div>
        ${
          s.latestCtx >= 150_000
            ? `<span class="badge warning">上下文偏长，建议适时 /compact</span>`
            : `<span class="badge success">上下文健康</span>`
        }
      </div>
      <div class="progress-track">
        <div class="progress-fill ${barTone}" style="width:${pct.toFixed(1)}%"></div>
      </div>
      <div class="ctx-meta">
        <span>峰值 <strong>${fmtTok(s.peakCtx)}</strong></span>
        <span>均值 <strong>${fmtTok(s.avgCtx)}</strong></span>
        <span>精确值 <strong>${fmtExact(s.latestCtx)}</strong> tok</span>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Prompt 缓存命中率</div>
        <div class="kpi-val">${s.weightedCacheHitRate.toFixed(1)}%</div>
        <div class="kpi-sub">
          <span class="badge ${cacheBadgeClass}">Miss ${s.cacheMissCount} 次</span>
          ${s.compactionCount > 0 ? `<span class="badge info">压缩 ${s.compactionCount}</span>` : ""}
        </div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">Token 累计消耗</div>
        <div class="kpi-val">${fmtTok(s.totalTokens)}</div>
        <div class="split-bar" title="缓存 / 新输入 / 输出">
          <div class="seg-cache" style="width:${pCache.toFixed(1)}%"></div>
          <div class="seg-input" style="width:${pIn.toFixed(1)}%"></div>
          <div class="seg-output" style="width:${pOut.toFixed(1)}%"></div>
        </div>
        <div class="kpi-sub">缓存 ${fmtTok(s.totalCacheRead)} · 新输入 ${fmtTok(s.totalUncachedIn)} · 输出 ${fmtTok(s.totalOutput)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">活跃耗时分布</div>
        <div class="kpi-val">${fmtDur(s.activeTimeSec)}</div>
        <div class="split-bar" title="LLM / 工具执行">
          <div class="seg-llm" style="width:${pLlm.toFixed(1)}%"></div>
          <div class="seg-tool" style="width:${pTool.toFixed(1)}%"></div>
        </div>
        <div class="kpi-sub">LLM ${fmtDur(s.llmTimeSec)} · 工具 ${fmtDur(s.toolTimeSec + s.streamWaitSec)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">有效生成吞吐</div>
        <div class="kpi-val">${s.effectiveTps.toFixed(1)} <span style="font-size:11px;font-weight:500;color:var(--text-tertiary)">tok/s</span></div>
        <div class="kpi-sub">${s.llmTurns} 轮推理 · ${s.toolCalls} 次工具调用</div>
      </div>
    </div>

    <div class="charts-grid">
      <div class="card">
        <div class="card-header">
          <div class="card-title">逐轮上下文 & 缓存命中</div>
          <div class="chart-legend">
            <span class="legend-item"><i class="swatch" style="background:var(--accent-info)"></i>缓存</span>
            <span class="legend-item"><i class="swatch" style="background:var(--accent-purple)"></i>新输入</span>
            <span class="legend-item"><i class="swatch" style="background:var(--accent-danger);border-radius:50%"></i>Miss</span>
          </div>
        </div>
        ${renderContextChart(s.turns)}
      </div>

      <div class="card">
        <div class="card-header">
          <div class="card-title">逐轮耗时拆分</div>
          <div class="chart-legend">
            <span class="legend-item"><i class="swatch" style="background:var(--accent-info)"></i>LLM</span>
            <span class="legend-item"><i class="swatch" style="background:var(--accent-warning)"></i>工具</span>
          </div>
        </div>
        ${renderLatencyChart(s.turns)}
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">最近轮次明细（最新在前）</div>
        <span class="brand-sub">共 ${s.llmTurns} 轮</span>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th class="num">轮次</th>
              <th class="num">上下文</th>
              <th class="num">缓存率</th>
              <th class="num">新输入</th>
              <th class="num">输出</th>
              <th class="num">LLM / 工具</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            ${recentRows}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderHistoryTab(data) {
  const sum = data.summary;
  const ranges = [
    { id: "recent", label: "最近 20 个" },
    { id: "24h", label: "24 小时" },
    { id: "7d", label: "7 天" },
    { id: "all", label: "全部（最多 50）" },
  ];

  const rows = (data.sessions || [])
    .map((s) => {
      const isActive = data.activeSession && s.id === data.activeSession.id;
      return `
        <tr class="clickable ${isActive ? "active-row" : ""}" data-session-id="${esc(s.id)}">
          <td class="session-title-cell" title="${esc(s.title)}">${esc(s.title)}</td>
          <td><span class="badge">${esc(s.surface)}</span></td>
          <td class="num">${fmtTok(s.latestCtx)}</td>
          <td class="num">${s.weightedCacheHitRate.toFixed(1)}%</td>
          <td class="num">${fmtTok(s.totalOutput)}</td>
          <td class="num">${fmtDur(s.activeTimeSec)}</td>
          <td class="num">${fmtRelTime(s.updatedAt)}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="range-pills">
      ${ranges
        .map(
          (r) =>
            `<button class="range-btn ${state.range === r.id ? "active" : ""}" data-range="${r.id}">${r.label}</button>`,
        )
        .join("")}
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">统计会话数</div>
        <div class="kpi-val">${sum.sessionsCount}</div>
        <div class="kpi-sub">本机共 ${sum.totalDiscovered} 个 · ${sum.totalTurns} 轮推理</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">累计 Token 消耗</div>
        <div class="kpi-val">${fmtTok(sum.totalTokens)}</div>
        <div class="kpi-sub">新输入 ${fmtTok(sum.totalUncachedIn)} · 输出 ${fmtTok(sum.totalOutput)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">整体缓存命中率</div>
        <div class="kpi-val">${sum.weightedCacheHitRate.toFixed(1)}%</div>
        <div class="kpi-sub">缓存读取 ${fmtTok(sum.totalCacheRead)} · Miss ${sum.totalCacheMisses} 次</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">累计活跃耗时</div>
        <div class="kpi-val">${fmtDur(sum.totalActiveSec)}</div>
        <div class="kpi-sub">LLM ${fmtDur(sum.totalLlmSec)} · 工具 ${fmtDur(sum.totalToolSec)}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <div class="card-title">会话列表（点击查看逐轮图表）</div>
        <span class="brand-sub">最高峰值上下文 ${fmtTok(sum.maxPeakCtx)}</span>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>会话标题</th>
              <th>来源</th>
              <th class="num">当前上下文</th>
              <th class="num">缓存率</th>
              <th class="num">输出</th>
              <th class="num">耗时</th>
              <th class="num">更新</th>
            </tr>
          </thead>
          <tbody>
            ${rows || `<tr><td colspan="7" class="empty-state">该时间范围内暂无会话</td></tr>`}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderStatusOnly() {
  const btn = document.getElementById("refresh-btn");
  if (btn) {
    btn.disabled = state.loading;
    btn.textContent = state.loading ? "刷新中…" : "↻ 刷新";
  }
}

function bindChartTooltips(turns) {
  if (!turns || turns.length === 0) return;

  const ctxWrap = document.getElementById("ctx-chart-wrap");
  const ctxTip = document.getElementById("ctx-tooltip");
  if (ctxWrap && ctxTip) {
    ctxWrap.querySelectorAll(".ctx-hit").forEach((el) => {
      el.addEventListener("mousemove", (ev) => {
        const idx = Number(el.getAttribute("data-idx"));
        const t = turns[idx];
        if (!t) return;
        const rect = ctxWrap.getBoundingClientRect();
        const x = Math.min(rect.width - 170, Math.max(4, ev.clientX - rect.left + 10));
        const y = Math.max(4, ev.clientY - rect.top - 70);
        ctxTip.style.left = `${x}px`;
        ctxTip.style.top = `${y}px`;
        ctxTip.innerHTML = `
          <div class="tooltip-title">第 #${t.turn} 轮 ${fmtShortClock(t.time)}</div>
          <div class="tooltip-row"><span>上下文</span><strong>${fmtExact(t.ctx)}</strong></div>
          <div class="tooltip-row"><span>缓存读取</span><strong>${fmtTok(t.cacheRead)} (${t.hitRate !== null ? `${t.hitRate.toFixed(1)}%` : "-"})</strong></div>
          <div class="tooltip-row"><span>新输入 / 输出</span><strong>${fmtTok(t.uncachedIn)} / ${fmtTok(t.out)}</strong></div>
          ${t.isCacheMiss ? `<div style="color:var(--accent-danger);margin-top:2px">⚠ 发生缓存未命中</div>` : ""}
          ${t.isCompaction ? `<div style="color:var(--accent-success);margin-top:2px">✓ 触发上下文压缩</div>` : ""}
        `;
        ctxTip.classList.add("visible");
      });
      el.addEventListener("mouseleave", () => ctxTip.classList.remove("visible"));
    });
  }

  const latWrap = document.getElementById("lat-chart-wrap");
  const latTip = document.getElementById("lat-tooltip");
  if (latWrap && latTip) {
    latWrap.querySelectorAll(".lat-hit").forEach((el) => {
      el.addEventListener("mousemove", (ev) => {
        const idx = Number(el.getAttribute("data-idx"));
        const t = turns[idx];
        if (!t) return;
        const rect = latWrap.getBoundingClientRect();
        const x = Math.min(rect.width - 165, Math.max(4, ev.clientX - rect.left + 10));
        const y = Math.max(4, ev.clientY - rect.top - 64);
        latTip.style.left = `${x}px`;
        latTip.style.top = `${y}px`;
        latTip.innerHTML = `
          <div class="tooltip-title">第 #${t.turn} 轮耗时</div>
          <div class="tooltip-row"><span>LLM 推理</span><strong>${t.llmSec.toFixed(1)}s</strong></div>
          <div class="tooltip-row"><span>工具执行</span><strong>${t.toolSec.toFixed(1)}s (${t.toolCount} 次)</strong></div>
          <div class="tooltip-row"><span>总计</span><strong>${(t.llmSec + t.toolSec).toFixed(1)}s</strong></div>
        `;
        latTip.classList.add("visible");
      });
      el.addEventListener("mouseleave", () => latTip.classList.remove("visible"));
    });
  }
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const updatedClock = state.data?.generatedAt ? fmtShortClock(state.data.generatedAt) : "--:--:--";

  let bodyHtml = "";
  if (state.error) {
    bodyHtml = `<div class="card empty-state" style="color:var(--accent-danger)">读取失败：${esc(state.error)}</div>`;
  } else if (!state.data) {
    bodyHtml = `<div class="card empty-state">正在读取本地会话统计…</div>`;
  } else if (state.tab === "session") {
    bodyHtml = renderSessionTab(state.data);
  } else {
    bodyHtml = renderHistoryTab(state.data);
  }

  root.innerHTML = `
    <div class="app">
      <div class="topbar">
        <div class="brand">
          <span class="brand-dot ${state.autoRefresh ? "live" : ""}"></span>
          <div>
            <div class="brand-title">Token & 上下文看板</div>
            <div class="brand-sub">本地只读 · 更新于 ${updatedClock}</div>
          </div>
        </div>
        <div class="controls">
          <div class="tabs">
            <button class="tab-btn ${state.tab === "session" ? "active" : ""}" data-tab="session">当前会话</button>
            <button class="tab-btn ${state.tab === "history" ? "active" : ""}" data-tab="history">历史汇总</button>
          </div>
          <button class="icon-btn ${state.autoRefresh ? "active" : ""}" id="auto-btn" title="每 10 秒自动刷新">${state.autoRefresh ? "● 实时 10s" : "○ 已暂停"}</button>
          <button class="icon-btn" id="refresh-btn" ${state.loading ? "disabled" : ""}>${state.loading ? "刷新中…" : "↻ 刷新"}</button>
        </div>
      </div>

      ${bodyHtml}

      <div class="footer-note">
        <span>数据源：本机 ~/.gemini/*/brain/**/transcript.jsonl（纯本地只读，零上传）</span>
      </div>
    </div>
  `;

  root.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = btn.getAttribute("data-tab") || "session";
      render();
    });
  });

  document.getElementById("refresh-btn")?.addEventListener("click", () => {
    void fetchFreshData();
  });

  document.getElementById("auto-btn")?.addEventListener("click", () => {
    state.autoRefresh = !state.autoRefresh;
    scheduleAutoRefresh();
    render();
  });

  document.getElementById("session-select")?.addEventListener("change", (ev) => {
    const val = ev.target.value;
    state.selectedSessionId = val;
    state.contextCap = 0;
    void fetchFreshData({ sessionId: val });
  });

  root.querySelectorAll(".cap-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.contextCap = Number(btn.getAttribute("data-cap")) || 0;
      render();
    });
  });

  root.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const r = btn.getAttribute("data-range") || "recent";
      state.range = r;
      void fetchFreshData({ range: r });
    });
  });

  root.querySelectorAll("tr[data-session-id]").forEach((row) => {
    row.addEventListener("click", () => {
      const sid = row.getAttribute("data-session-id") || "";
      state.selectedSessionId = sid;
      state.contextCap = 0;
      state.tab = "session";
      void fetchFreshData({ sessionId: sid });
    });
  });

  if (state.tab === "session" && state.data?.activeSession?.turns) {
    bindChartTooltips(state.data.activeSession.turns);
  }
}

// Register handlers BEFORE app.connect() so no host notification is missed.
app.ontoolinput = ({ arguments: args }) => {
  if (args?.sessionId) state.selectedSessionId = String(args.sessionId);
  if (args?.range) state.range = String(args.range);
  render();
};

app.ontoolresult = (result) => {
  receivedInitialResult = true;
  if (result?.structuredContent) {
    state.data = result.structuredContent;
    if (state.data.activeSession && !state.selectedSessionId) {
      state.selectedSessionId = state.data.activeSession.id;
    }
    state.error = "";
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function init() {
  render();
  try {
    await app.connect();
    applyThemeContext(app.getHostContext());
    scheduleAutoRefresh();
    // Fallback if opened without an immediate tool result
    setTimeout(() => {
      if (!receivedInitialResult && !state.data && !inFlight) {
        void fetchFreshData();
      }
    }, 500);
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
    render();
  }
}

void init();
