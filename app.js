(() => {
  const PALETTE = [
    "#2563eb", "#0ea5e9", "#14b8a6", "#10b981", "#84cc16",
    "#eab308", "#f97316", "#ef4444", "#ec4899", "#a855f7",
    "#6366f1", "#06b6d4", "#22c55e", "#f59e0b", "#f43f5e",
    "#8b5cf6", "#3b82f6", "#059669", "#d97706", "#db2777",
    "#7c3aed", "#0284c7", "#65a30d", "#ea580c", "#e11d48",
  ];
  const OTHER_LONG_COLOR = "#94a3b8";
  const OTHER_SHORT_COLOR = "#64748b";
  const SMALL_THRESHOLD_PCT = 2.0;

  const isMobile = () => window.innerWidth < 640;

  const state = {
    ticker: "hfgm",
    metric: "nav", // 'nav' | 'norm'
    excludeCash: true,
    groupSmall: true,
    range: isMobile() ? "1M" : "3M",
    lookback: 1, // trading days: 1 (1D) or 5 (1W)
    selectedDateIdx: null, // index into payload.dates
    highlightedName: null,
    expandBreakdown: false,
    expandMovers: false,
    cache: {},
  };

  let chart = null;

  const $ = (id) => document.getElementById(id);

  function getThemeMode() {
    const explicit = document.documentElement.getAttribute("data-theme");
    if (explicit === "dark" || explicit === "light") return explicit;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function applyStoredTheme() {
    const saved = localStorage.getItem("hf-theme");
    if (saved === "dark" || saved === "light") {
      document.documentElement.setAttribute("data-theme", saved);
    }
    updateThemeIcon();
  }

  function updateThemeIcon() {
    const mode = getThemeMode();
    $("theme-icon").textContent = mode === "dark" ? "☀" : "☾";
  }

  function formatAum(val) {
    if (val == null || Number.isNaN(val)) return "—";
    if (Math.abs(val) >= 1e9) return `$${(val / 1e9).toFixed(2)}B`;
    if (Math.abs(val) >= 1e6) return `$${(val / 1e6).toFixed(1)}M`;
    if (Math.abs(val) >= 1e3) return `$${(val / 1e3).toFixed(0)}K`;
    return `$${val.toFixed(0)}`;
  }

  function formatPct(val, signed = false) {
    if (val == null || Number.isNaN(val)) return "—";
    const sign = signed && val > 0 ? "+" : "";
    return `${sign}${val.toFixed(1)}%`;
  }

  function formatDateShort(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
  }

  function formatDateFull(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
  }

  function colorForSecurity(payload, secIdx) {
    if (secIdx === -1) return OTHER_LONG_COLOR;
    if (secIdx === -2) return OTHER_SHORT_COLOR;
    return PALETTE[secIdx % PALETTE.length];
  }

  function getRangeStartIdx(dates, range) {
    const n = dates.length;
    if (n === 0 || range === "ALL") return 0;
    const latest = dates[n - 1];
    if (range === "YTD") {
      const yearPrefix = latest.slice(0, 4) + "-01-01";
      const idx = dates.findIndex((d) => d >= yearPrefix);
      return idx === -1 ? 0 : idx;
    }
    const tradingDaysMap = { "1W": 5, "1M": 22, "3M": 65 };
    const count = tradingDaysMap[range] || n;
    return Math.max(0, n - count);
  }

  // Returns filtered & metric-adjusted entries for a single day:
  // [{ secIdx, name, val, rawWeight, mv }]
  function getDayEntries(payload, dayIdx) {
    const raw = payload.days[dayIdx] || [];
    const filtered = [];
    let grossAbs = 0;

    for (const [secIdx, w, mv] of raw) {
      if (state.excludeCash && payload.is_cash[secIdx]) continue;
      filtered.push({
        secIdx,
        name: payload.securities[secIdx],
        rawWeight: w,
        mv,
      });
      grossAbs += Math.abs(w);
    }

    for (const item of filtered) {
      item.val = state.metric === "norm" && grossAbs > 0 ? (item.rawWeight / grossAbs) * 100 : item.rawWeight;
    }

    filtered.sort((a, b) => Math.abs(b.val) - Math.abs(a.val));
    return filtered;
  }

  async function loadTicker(ticker) {
    if (state.cache[ticker]) return state.cache[ticker];
    const res = await fetch(`data/${ticker}.json`);
    if (!res.ok) throw new Error(`Failed to load ${ticker} data (${res.status})`);
    const payload = await res.json();
    state.cache[ticker] = payload;
    return payload;
  }

  function renderKpis(payload) {
    const latestIdx = payload.dates.length - 1;
    const latestDate = payload.dates[latestIdx];
    $("as-of-badge").textContent = formatDateFull(latestDate);

    const aum = payload.net_assets[latestIdx];
    $("kpi-aum").textContent = formatAum(aum);

    const entries = getDayEntries(payload, latestIdx);
    let gross = 0;
    let net = 0;
    let longs = 0;
    let shorts = 0;
    for (const e of entries) {
      gross += Math.abs(e.rawWeight);
      net += e.rawWeight;
      if (e.rawWeight > 0) longs++;
      else if (e.rawWeight < 0) shorts++;
    }

    $("kpi-gross").textContent = formatPct(gross);
    const netEl = $("kpi-net");
    netEl.textContent = formatPct(net, true);
    netEl.className = `kpi-value ${net >= 0 ? "pos" : "neg"}`;
    $("kpi-count").textContent = `${longs}L / ${shorts}S`;
  }

  function renderChart(payload) {
    const dates = payload.dates;
    const startIdx = getRangeStartIdx(dates, state.range);
    const sliceDates = dates.slice(startIdx);
    const numDays = sliceDates.length;

    // Collect values per series across the visible range
    const seriesMap = new Map(); // key -> { name, secIdx, color, values: Float64Array, totalAbs }

    const ensureSeries = (key, name, secIdx) => {
      let s = seriesMap.get(key);
      if (!s) {
        s = {
          name,
          secIdx,
          color: colorForSecurity(payload, secIdx),
          values: new Array(numDays).fill(0),
          totalAbs: 0,
        };
        seriesMap.set(key, s);
      }
      return s;
    };

    for (let i = 0; i < numDays; i++) {
      const entries = getDayEntries(payload, startIdx + i);
      let otherLong = 0;
      let otherShort = 0;

      for (const e of entries) {
        const isSmall =
          state.groupSmall &&
          Math.abs(e.val) < SMALL_THRESHOLD_PCT &&
          e.name !== state.highlightedName;

        if (isSmall) {
          if (e.val >= 0) otherLong += e.val;
          else otherShort += e.val;
        } else {
          const s = ensureSeries(`s:${e.secIdx}`, e.name, e.secIdx);
          s.values[i] += e.val;
          s.totalAbs += Math.abs(e.val);
        }
      }

      if (otherLong > 0.001) {
        const s = ensureSeries("other:long", "Other (Long <2%)", -1);
        s.values[i] = Number(otherLong.toFixed(2));
        s.totalAbs += otherLong;
      }
      if (otherShort < -0.001) {
        const s = ensureSeries("other:short", "Other (Short <2%)", -2);
        s.values[i] = Number(otherShort.toFixed(2));
        s.totalAbs += Math.abs(otherShort);
      }
    }

    // Sort series by total absolute exposure (largest at base of stack)
    const orderedSeries = Array.from(seriesMap.values()).sort((a, b) => {
      if (a.secIdx < 0 && b.secIdx >= 0) return 1;
      if (b.secIdx < 0 && a.secIdx >= 0) return -1;
      return b.totalAbs - a.totalAbs;
    });

    const isDark = getThemeMode() === "dark";
    const textColor = isDark ? "#94a3b8" : "#64748b";
    const gridColor = isDark ? "rgba(148, 163, 184, 0.12)" : "rgba(15, 23, 42, 0.08)";
    const zeroColor = isDark ? "rgba(241, 245, 249, 0.35)" : "rgba(15, 23, 42, 0.35)";
    const tooltipBg = isDark ? "#1e293b" : "#ffffff";
    const tooltipBorder = isDark ? "#334155" : "#e2e8f0";
    const tooltipText = isDark ? "#f1f5f9" : "#0f172a";

    const echartsSeries = orderedSeries.map((s) => {
      const isSelected = state.highlightedName && s.name === state.highlightedName;
      const isDimmed = state.highlightedName && s.name !== state.highlightedName;
      return {
        name: s.name,
        type: "bar",
        stack: "exposure",
        barMaxWidth: 28,
        cursor: s.secIdx >= 0 ? "pointer" : "default",
        emphasis: { focus: state.highlightedName ? "none" : "series" },
        itemStyle: {
          color: s.color,
          opacity: isDimmed ? 0.14 : 1,
          borderColor: isSelected ? (isDark ? "#ffffff" : "#0f172a") : "transparent",
          borderWidth: isSelected ? 1 : 0,
        },
        data: s.values.map((v) => (Math.abs(v) < 0.005 ? 0 : Number(v.toFixed(2)))),
      };
    });

    const option = {
      animationDuration: 260,
      grid: {
        top: 16,
        right: 12,
        bottom: 34,
        left: isMobile() ? 44 : 54,
      },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        confine: true,
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        textStyle: { color: tooltipText, fontSize: 12 },
        // On mobile, tap selects the day breakdown below rather than covering the chart
        show: !isMobile(),
        formatter: (params) => {
          if (!params || !params.length) return "";
          const dateIso = params[0].axisValue;
          const nonZero = params
            .filter((p) => Math.abs(p.value) >= 0.05)
            .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
          const top = nonZero.slice(0, 8);
          const lines = [`<div style="font-weight:700;margin-bottom:4px">${formatDateFull(dateIso)}</div>`];
          for (const p of top) {
            const sign = p.value > 0 ? "+" : "";
            lines.push(
              `<div style="display:flex;justify-content:space-between;gap:14px;font-variant-numeric:tabular-nums">` +
                `<span>${p.marker}${p.seriesName}</span>` +
                `<strong>${sign}${Number(p.value).toFixed(1)}%</strong>` +
              `</div>`
            );
          }
          if (nonZero.length > top.length) {
            lines.push(`<div style="color:${textColor};margin-top:3px">+ ${nonZero.length - top.length} more (click bar to inspect all)</div>`);
          }
          return lines.join("");
        },
      },
      xAxis: {
        type: "category",
        data: sliceDates,
        axisLine: { lineStyle: { color: gridColor } },
        axisTick: { show: false },
        axisLabel: {
          color: textColor,
          fontSize: 11,
          formatter: (val) => formatDateShort(val),
        },
      },
      yAxis: {
        type: "value",
        axisLabel: {
          color: textColor,
          fontSize: 11,
          formatter: (v) => `${v}%`,
        },
        splitLine: {
          lineStyle: { color: gridColor },
        },
        axisLine: { show: false },
      },
      series: echartsSeries,
    };

    // Add crisp zero line via markLine on first series
    if (echartsSeries.length > 0) {
      echartsSeries[0].markLine = {
        silent: true,
        symbol: "none",
        lineStyle: { color: zeroColor, width: 1, type: "solid" },
        label: { show: false },
        data: [{ yAxis: 0 }],
      };
    }

    if (!chart) {
      chart = echarts.init($("exposure-chart"), null, { renderer: "canvas" });
      chart.on("click", (params) => {
        const currentPayload = state.cache[state.ticker];
        if (!currentPayload || !params) return;

        if (params.name) {
          const idx = currentPayload.dates.indexOf(params.name);
          if (idx !== -1) {
            state.selectedDateIdx = idx;
          }
        }

        if (
          params.seriesName &&
          params.seriesName !== "Other (Long <2%)" &&
          params.seriesName !== "Other (Short <2%)"
        ) {
          state.highlightedName =
            state.highlightedName === params.seriesName ? null : params.seriesName;
        }

        updateHighlightBar();
        renderChart(currentPayload);
        renderDayBreakdown(currentPayload);
        renderMovers(currentPayload);
      });

      chart.getZr().on("click", (ev) => {
        if (!ev.target && state.highlightedName) {
          const currentPayload = state.cache[state.ticker];
          state.highlightedName = null;
          if (currentPayload) {
            updateHighlightBar();
            renderChart(currentPayload);
            renderDayBreakdown(currentPayload);
            renderMovers(currentPayload);
          }
        }
      });
    }
    chart.setOption(option, true);
  }

  function renderDayBreakdown(payload) {
    const idx =
      state.selectedDateIdx != null && state.selectedDateIdx < payload.dates.length
        ? state.selectedDateIdx
        : payload.dates.length - 1;
    const dateIso = payload.dates[idx];
    const entries = getDayEntries(payload, idx);

    const longSum = entries.filter((e) => e.val > 0).reduce((acc, e) => acc + e.val, 0);
    const shortSum = entries.filter((e) => e.val < 0).reduce((acc, e) => acc + e.val, 0);
    const metricLabel = state.metric === "norm" ? "Norm %" : "% NAV";

    $("breakdown-title").textContent = `Positions on ${formatDateFull(dateIso)}`;
    $("breakdown-summary").textContent =
      `Long ${formatPct(longSum, true)} · Short ${formatPct(shortSum, true)} (${metricLabel})`;

    const listEl = $("breakdown-list");
    listEl.innerHTML = "";

    const limit = state.expandBreakdown ? entries.length : isMobile() ? 8 : 12;
    const visible = entries.slice(0, limit);
    if (
      state.highlightedName &&
      !visible.some((e) => e.name === state.highlightedName)
    ) {
      const match = entries.find((e) => e.name === state.highlightedName);
      if (match) visible.unshift(match);
    }

    for (const e of visible) {
      const row = document.createElement("div");
      row.className = `pos-row${state.highlightedName === e.name ? " selected" : ""}`;
      row.title = "Tap to highlight in chart";
      row.addEventListener("click", () => {
        state.highlightedName = state.highlightedName === e.name ? null : e.name;
        updateHighlightBar();
        renderChart(payload);
        renderDayBreakdown(payload);
        renderMovers(payload);
      });

      const left = document.createElement("div");
      left.className = "pos-left";

      const swatch = document.createElement("span");
      swatch.className = "swatch";
      swatch.style.background = colorForSecurity(payload, e.secIdx);

      const nameEl = document.createElement("span");
      nameEl.className = "pos-name";
      nameEl.textContent = e.name;

      left.append(swatch, nameEl);

      const valEl = document.createElement("span");
      valEl.className = `pos-val ${e.val >= 0 ? "pos" : "neg"}`;
      valEl.textContent = formatPct(e.val, true);

      row.append(left, valEl);
      listEl.appendChild(row);
    }

    const expandBtn = $("breakdown-expand");
    if (entries.length > (isMobile() ? 8 : 12)) {
      expandBtn.classList.remove("hidden");
      expandBtn.textContent = state.expandBreakdown
        ? "Show fewer positions"
        : `Show all ${entries.length} positions`;
    } else {
      expandBtn.classList.add("hidden");
    }
  }

  function renderMovers(payload) {
    if (payload.dates.length < 2) {
      $("movers-subtitle").textContent = "Awaiting next trading day";
      $("movers-list").innerHTML =
        `<div class="empty-state">Need at least 2 trading days to compute movers — daily history will populate automatically.</div>`;
      $("movers-expand").classList.add("hidden");
      return;
    }

    const latestIdx = payload.dates.length - 1;
    const prevIdx = Math.max(0, latestIdx - state.lookback);
    const latestDate = payload.dates[latestIdx];
    const prevDate = payload.dates[prevIdx];

    $("movers-subtitle").textContent = `${formatDateShort(prevDate)} → ${formatDateShort(latestDate)} (${
      state.metric === "norm" ? "Norm %" : "% NAV"
    })`;

    const latestEntries = getDayEntries(payload, latestIdx);
    const prevEntries = getDayEntries(payload, prevIdx);

    const latestMap = new Map(latestEntries.map((e) => [e.secIdx, e]));
    const prevMap = new Map(prevEntries.map((e) => [e.secIdx, e]));
    const allIds = new Set([...latestMap.keys(), ...prevMap.keys()]);

    const diffs = [];
    for (const secIdx of allIds) {
      const curr = latestMap.get(secIdx)?.val ?? 0;
      const prev = prevMap.get(secIdx)?.val ?? 0;
      const delta = curr - prev;
      if (Math.abs(delta) < 0.05) continue;
      diffs.push({
        secIdx,
        name: payload.securities[secIdx],
        curr,
        prev,
        delta,
      });
    }

    diffs.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

    const listEl = $("movers-list");
    listEl.innerHTML = "";

    if (diffs.length === 0) {
      listEl.innerHTML = `<div class="empty-state">No position changes ≥ 0.05% in this window.</div>`;
      $("movers-expand").classList.add("hidden");
      return;
    }

    const maxAbs = Math.abs(diffs[0].delta) || 1;
    const defaultLimit = isMobile() ? 8 : 10;
    const visible = state.expandMovers ? diffs : diffs.slice(0, defaultLimit);

    for (const item of visible) {
      const isPos = item.delta >= 0;
      const row = document.createElement("div");
      row.className = `mover-row${state.highlightedName === item.name ? " selected" : ""}`;
      row.title = "Tap to highlight in chart";
      row.addEventListener("click", () => {
        state.highlightedName = state.highlightedName === item.name ? null : item.name;
        updateHighlightBar();
        renderChart(payload);
        renderDayBreakdown(payload);
        renderMovers(payload);
      });

      const main = document.createElement("div");
      main.className = "mover-main";

      const nameEl = document.createElement("div");
      nameEl.className = "mover-name";
      nameEl.textContent = item.name;

      const metaEl = document.createElement("div");
      metaEl.className = "mover-meta";
      metaEl.textContent = `${formatPct(item.prev, true)} → ${formatPct(item.curr, true)}`;

      main.append(nameEl, metaEl);

      const right = document.createElement("div");
      right.className = "mover-right";

      const pill = document.createElement("span");
      pill.className = `delta-pill ${isPos ? "pos" : "neg"}`;
      pill.textContent = `${formatPct(item.delta, true)}`;

      const track = document.createElement("div");
      track.className = "delta-bar-track";
      const fill = document.createElement("div");
      fill.className = `delta-bar-fill ${isPos ? "pos" : "neg"}`;
      fill.style.width = `${Math.max(8, (Math.abs(item.delta) / maxAbs) * 100)}%`;
      track.appendChild(fill);

      right.append(pill, track);
      row.append(main, right);
      listEl.appendChild(row);
    }

    const expandBtn = $("movers-expand");
    if (diffs.length > defaultLimit) {
      expandBtn.classList.remove("hidden");
      expandBtn.textContent = state.expandMovers
        ? "Show top movers"
        : `Show all ${diffs.length} movers`;
    } else {
      expandBtn.classList.add("hidden");
    }
  }

  function updateHighlightBar() {
    const bar = $("highlight-bar");
    if (state.highlightedName) {
      $("highlight-name").textContent = state.highlightedName;
      bar.classList.remove("hidden");
    } else {
      bar.classList.add("hidden");
    }
  }

  function syncRangeButtons() {
    document.querySelectorAll(".range-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.range === state.range);
    });
  }

  async function renderAll() {
    try {
      const payload = await loadTicker(state.ticker);
      if (state.selectedDateIdx == null || state.selectedDateIdx >= payload.dates.length) {
        state.selectedDateIdx = payload.dates.length - 1;
      }
      updateHighlightBar();
      syncRangeButtons();
      renderKpis(payload);
      renderChart(payload);
      renderDayBreakdown(payload);
      renderMovers(payload);
    } catch (err) {
      $("as-of-badge").textContent = "Error";
      $("movers-list").innerHTML = `<div class="empty-state">${err.message}</div>`;
    }
  }

  function bindEvents() {
    // Ticker switcher
    document.querySelectorAll("[data-ticker]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.ticker = btn.dataset.ticker;
        state.selectedDateIdx = null;
        state.highlightedName = null;
        state.expandBreakdown = false;
        state.expandMovers = false;
        document.querySelectorAll("[data-ticker]").forEach((b) => {
          const active = b.dataset.ticker === state.ticker;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        });
        renderAll();
      });
    });

    // Metric switcher
    document.querySelectorAll("[data-metric]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.metric = btn.dataset.metric;
        document.querySelectorAll("[data-metric]").forEach((b) => {
          b.classList.toggle("active", b.dataset.metric === state.metric);
        });
        renderAll();
      });
    });

    // Exclude Cash toggle
    $("toggle-cash").addEventListener("click", (ev) => {
      state.excludeCash = !state.excludeCash;
      ev.currentTarget.classList.toggle("active", state.excludeCash);
      ev.currentTarget.setAttribute("aria-pressed", String(state.excludeCash));
      renderAll();
    });

    // Group <2% toggle
    $("toggle-group").addEventListener("click", (ev) => {
      state.groupSmall = !state.groupSmall;
      ev.currentTarget.classList.toggle("active", state.groupSmall);
      ev.currentTarget.setAttribute("aria-pressed", String(state.groupSmall));
      renderAll();
    });

    // Date range pills
    document.querySelectorAll(".range-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.range = btn.dataset.range;
        renderAll();
      });
    });

    // Mover lookback (1D / 1W)
    document.querySelectorAll("[data-lookback]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.lookback = Number(btn.dataset.lookback);
        state.expandMovers = false;
        document.querySelectorAll("[data-lookback]").forEach((b) => {
          b.classList.toggle("active", Number(b.dataset.lookback) === state.lookback);
        });
        renderAll();
      });
    });

    $("clear-highlight").addEventListener("click", () => {
      state.highlightedName = null;
      renderAll();
    });

    $("breakdown-expand").addEventListener("click", () => {
      state.expandBreakdown = !state.expandBreakdown;
      renderAll();
    });

    $("movers-expand").addEventListener("click", () => {
      state.expandMovers = !state.expandMovers;
      renderAll();
    });

    $("theme-toggle").addEventListener("click", () => {
      const next = getThemeMode() === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("hf-theme", next);
      updateThemeIcon();
      renderAll();
    });

    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (!localStorage.getItem("hf-theme")) {
        updateThemeIcon();
        renderAll();
      }
    });

    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (chart) chart.resize();
      }, 120);
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    applyStoredTheme();
    bindEvents();
    renderAll();
  });
})();
