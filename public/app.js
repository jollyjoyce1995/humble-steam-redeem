const state = {
  data: null,
  selectedIds: new Set(),
  collapsedGroups: new Set(),
  expandedHiddenGroups: new Set(),
  filters: {
    platform: new Set(),
    keyStatus: new Set(),
    ownership: new Set(),
  },
  initializedCollapse: false,
  jobModalDismissed: false,
  steamPollTimer: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg, isError = false) {
  const el = $("toast");
  el.textContent = msg;
  el.className = `toast ${isError ? "error" : ""}`;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 4500);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function keyBadge(g) {
  if (g.localStatus === "redeemed") return `<span class="badge badge-green">REDEEMED</span>`;
  if (g.localStatus === "already_owned") return `<span class="badge badge-warn">ALREADY OWNED</span>`;
  if (g.localStatus === "errored") {
    return `<span class="badge badge-danger" title="${escapeHtml(g.localNote)}">ERR (${escapeHtml(g.localNote || "failed")})</span>`;
  }
  switch (g.keyStatus) {
    case "revealed":
      return `<span class="badge badge-cyan">REVEALED</span>`;
    case "unrevealed":
      return `<span class="badge badge-purple">UNREVEALED</span>`;
    case "gifted":
      return `<span class="badge badge-muted">GIFTED</span>`;
    case "expired":
      return `<span class="badge badge-danger">EXPIRED</span>`;
    default:
      return `<span class="badge badge-muted">${escapeHtml(g.keyStatus.toUpperCase())}</span>`;
  }
}

function ownershipBadge(g) {
  switch (g.ownership) {
    case "owned_exact":
      return `<span class="badge badge-warn">OWNED</span>`;
    case "owned_likely":
      return `<span class="badge badge-warn" title="Matched: ${escapeHtml(g.matchedSteamName)}">LIKELY ${g.matchScore || 0}%</span>`;
    case "unowned":
      return `<span class="badge badge-green">UNOWNED</span>`;
    default:
      return `<span class="badge badge-muted">UNKNOWN</span>`;
  }
}

function applyFilters(g) {
  const f = state.filters;
  if (f.platform.size > 0 && !f.platform.has(g.platform)) return false;
  if (f.keyStatus.size > 0 && !f.keyStatus.has(g.keyStatus)) return false;
  if (f.ownership.size > 0 && !f.ownership.has(g.ownership)) return false;
  return true;
}

function isEligibleToRedeem(g) {
  return (
    g.platform === "steam" &&
    g.keyStatus !== "gifted" &&
    g.keyStatus !== "expired" &&
    g.keyStatus !== "out_of_stock" &&
    g.keyStatus !== "unavailable" &&
    (g.keyStatus === "revealed" || g.redeemable)
  );
}

function updateSelectedCounters() {
  const count = state.selectedIds.size;
  $("selectedCount").textContent = String(count);
  $("selectedCountBtn").textContent = String(count);
  $("redeemSelectedBtn").disabled = count === 0 || Boolean(state.data?.job?.running);
}

function renderAuth(data) {
  const hBadge = $("humbleBadge");
  const hSub = $("humbleSubtitle");
  const hLogout = $("humbleLogoutBtn");
  const hCodeForm = $("humbleCodeForm");

  if (data.humbleAuth.phase === "authenticated") {
    hBadge.className = "badge badge-green";
    hBadge.textContent = "Connected";
    hSub.textContent = data.accountEmail
      ? `Signed in as ${data.accountEmail}`
      : "Saved Humble session ready.";
    hLogout.classList.remove("hidden");
    hCodeForm.classList.add("hidden");
  } else if (data.humbleAuth.phase === "needs_code") {
    hBadge.className = "badge badge-warn";
    hBadge.textContent = "Code required";
    hSub.textContent = data.humbleAuth.message || "Enter verification code.";
    hCodeForm.classList.remove("hidden");
    hLogout.classList.add("hidden");
  } else {
    hBadge.className = "badge badge-muted";
    hBadge.textContent = "Not signed in";
    hSub.textContent = "Optional if reusing a saved export.";
    hLogout.classList.add("hidden");
    hCodeForm.classList.add("hidden");
  }

  const sBadge = $("steamBadge");
  const sSub = $("steamSubtitle");
  const sLogout = $("steamLogoutBtn");
  const sCodeForm = $("steamCodeForm");
  const qrBox = $("steamQrBox");

  if (data.steamAuth.phase === "authenticated") {
    sBadge.className = "badge badge-green";
    sBadge.textContent = "Connected";
    sSub.textContent = `SteamID: ${data.steamAuth.steamId || "connected"} · ${data.ownedSteamAppsCount} owned apps loaded`;
    sLogout.classList.remove("hidden");
    sCodeForm.classList.add("hidden");
    qrBox.classList.add("hidden");
    stopSteamPolling();
  } else if (data.steamAuth.phase === "qr_waiting") {
    sBadge.className = "badge badge-cyan";
    sBadge.textContent = "Scan QR";
    sSub.textContent = data.steamAuth.message || "Scan QR with Steam mobile app.";
    if (data.steamAuth.qrDataUrl) {
      $("steamQrImg").src = data.steamAuth.qrDataUrl;
      qrBox.classList.remove("hidden");
    }
    sCodeForm.classList.add("hidden");
    sLogout.classList.add("hidden");
    startSteamPolling();
  } else if (data.steamAuth.phase === "needs_2fa") {
    sBadge.className = "badge badge-warn";
    sBadge.textContent = "2FA required";
    sSub.textContent = data.steamAuth.message || "Enter Steam Guard / 2FA code.";
    $("steamCodeLabel").textContent = data.steamAuth.needsEmail && !data.steamAuth.needsTotp
      ? "Steam Guard Email Code"
      : "Steam 2FA Code (or approve on phone)";
    sCodeForm.classList.remove("hidden");
    qrBox.classList.add("hidden");
    sLogout.classList.add("hidden");
    startSteamPolling();
  } else {
    sBadge.className = "badge badge-muted";
    sBadge.textContent = "Not signed in";
    sSub.textContent = "Sign in with QR or username/password.";
    sLogout.classList.add("hidden");
    sCodeForm.classList.add("hidden");
    qrBox.classList.add("hidden");
    stopSteamPolling();
  }

  $("humbleLastUpdated").textContent = data.exportedAt
    ? `Last updated: ${new Date(data.exportedAt).toLocaleString()}`
    : "Last updated: never";
  $("steamLastUpdated").textContent = data.steamLastUpdatedAt
    ? `Last updated: ${new Date(data.steamLastUpdatedAt).toLocaleString()}`
    : "Last updated: never";
}

function renderJob(job) {
  const panel = $("jobPanel");
  const running = Boolean(job && job.running);
  const hasLogs = Boolean(job && job.logs && job.logs.length > 0);

  if (running) {
    state.jobModalDismissed = false;
  }

  if (!running && (!hasLogs || state.jobModalDismissed)) {
    panel.classList.add("hidden");
  } else {
    panel.classList.remove("hidden");
    $("jobMessage").textContent = job.message || (running ? "Working…" : "Done");
    $("jobCounter").textContent = job.total > 0 ? `${job.current} / ${job.total}` : "";
    $("closeJobModalBtn").textContent = running ? "Hide" : "Close";
    const pct = job.total > 0 ? Math.min(100, Math.round((job.current / job.total) * 100)) : running ? 15 : 100;
    $("jobProgressBar").style.width = `${pct}%`;
    const logsEl = $("jobLogs");
    logsEl.textContent = (job.logs || []).join("\n");
    logsEl.scrollTop = logsEl.scrollHeight;
  }

  $("humbleExportBtn").disabled = running;
  $("redeemMonthBtn").disabled = running;
  $("redeemAllBtn").disabled = running;
  updateSelectedCounters();
}

function renderStatsAndMonths(data) {
  $("statTotal").textContent = String(data.stats.total);
  $("statSteam").textContent = String(data.stats.steam);
  $("statUnowned").textContent = String(data.stats.unowned);
  $("statRevealed").textContent = String(data.stats.revealed);
  $("statUnrevealed").textContent = String(data.stats.unrevealed);
  $("statRedeemed").textContent = String(data.stats.redeemed);
  $("exportMeta").textContent = data.exportedAt
    ? `Exported: ${new Date(data.exportedAt).toLocaleString()}`
    : "No export file yet";

  const monthSelect = $("monthSelect");
  const prevMonth = monthSelect.value;
  monthSelect.innerHTML = "";
  for (const grp of data.groups) {
    const opt = document.createElement("option");
    opt.value = grp.groupKey;
    const unownedCount = grp.games.filter((g) => g.platform === "steam" && g.ownership === "unowned" && !g.localStatus).length;
    opt.textContent = `${grp.groupName} (${unownedCount} unowned / ${grp.games.length})`;
    monthSelect.appendChild(opt);
  }
  if (prevMonth && [...monthSelect.options].some((o) => o.value === prevMonth)) {
    monthSelect.value = prevMonth;
  }
}

function renderGroups(data) {
  const container = $("groupsContainer");
  const groups = data.groups || [];

  if (groups.length === 0) {
    container.innerHTML = `<div class="card empty-state"><p class="muted">No games to display. Sign in to Humble Bundle and click <strong>Export / Refresh Games</strong>.</p></div>`;
    return;
  }

  // Collapse older months by default on first load (keep top 3 newest months expanded)
  if (!state.initializedCollapse) {
    state.initializedCollapse = true;
    groups.forEach((grp, idx) => {
      if (idx >= 3) state.collapsedGroups.add(grp.groupKey);
    });
  }

  const filtersActive =
    state.filters.platform.size > 0 ||
    state.filters.keyStatus.size > 0 ||
    state.filters.ownership.size > 0;

  container.innerHTML = groups
    .map((grp) => {
      const collapsed = state.collapsedGroups.has(grp.groupKey);
      const expanded = state.expandedHiddenGroups.has(grp.groupKey);

      const visibleGames = filtersActive ? grp.games.filter(applyFilters) : grp.games;
      const hiddenGames = filtersActive ? grp.games.filter((g) => !applyFilters(g)) : [];

      const unowned = visibleGames.filter(
        (g) => g.platform === "steam" && g.ownership === "unowned" && !g.localStatus,
      ).length;
      const revealed = visibleGames.filter(
        (g) => g.platform === "steam" && g.keyStatus === "revealed" && !g.localStatus,
      ).length;

      const hiddenBadge =
        hiddenGames.length > 0
          ? `<span class="hidden-count-badge" data-group="${escapeHtml(grp.groupKey)}">${hiddenGames.length} hidden by filters ${expanded ? "▾" : "▸"}</span>`
          : "";

      function gameRow(g, dimmed = false) {
        const checked = state.selectedIds.has(g.entitlementId) ? "checked" : "";
        const eligible = isEligibleToRedeem(g);
        const matchedInfo =
          g.matchedSteamName && g.ownership !== "unowned"
            ? `<div class="game-sub">Steam match: ${escapeHtml(g.matchedSteamName)}</div>`
            : "";
        const keyPreview = g.key
          ? `<div class="game-sub"><span class="key-code">${escapeHtml(g.key)}</span></div>`
          : "";
        const rowClass = dimmed ? "game-row-hidden" : "";

        return `<tr class="${rowClass}">
                  <td>
                    <input class="game-check" type="checkbox" data-id="${escapeHtml(g.entitlementId)}" ${checked} ${eligible && !dimmed ? "" : "disabled"} />
                  </td>
                  <td>
                    <div class="game-title">${escapeHtml(g.title)}</div>
                    ${g.bundleTitle && g.bundleTitle !== grp.groupName ? `<div class="game-sub">${escapeHtml(g.bundleTitle)}</div>` : ""}
                    ${keyPreview}
                  </td>
                  <td><span class="badge badge-muted">${escapeHtml(g.platform.toUpperCase())}</span></td>
                  <td>${keyBadge(g)}</td>
                  <td>${ownershipBadge(g)}${matchedInfo}</td>
                  <td>
                    <div class="ext-links">
                      <a class="ext-link" href="${escapeHtml(g.humbleUrl)}" target="_blank" rel="noreferrer">Humble ↗</a>
                      <a class="ext-link" href="${escapeHtml(g.steamUrl)}" target="_blank" rel="noreferrer">Steam ↗</a>
                    </div>
                  </td>
                  <td>
                    ${
                      eligible && !dimmed
                        ? `<button class="btn btn-secondary btn-sm redeem-single-btn" data-id="${escapeHtml(g.entitlementId)}" type="button">Redeem</button>`
                        : `<span class="muted">—</span>`
                    }
                  </td>
                </tr>`;
      }

      let rowsHtml = "";
      if (!collapsed) {
        const visibleRows = visibleGames.map((g) => gameRow(g, false)).join("");
        let hiddenRowsHtml = "";
        if (expanded && hiddenGames.length > 0) {
          hiddenRowsHtml = `<tr class="game-row-hidden-header"><td colspan="7">— ${hiddenGames.length} hidden by filters (shown below) —</td></tr>` +
            hiddenGames.map((g) => gameRow(g, true)).join("");
        }
        rowsHtml = `<table class="game-table">
            <thead>
              <tr>
                <th style="width: 34px;"></th>
                <th>Game</th>
                <th>Platform</th>
                <th>Key Status</th>
                <th>Steam Ownership</th>
                <th>Links</th>
                <th style="width: 96px;">Action</th>
              </tr>
            </thead>
            <tbody>
              ${visibleRows}${hiddenRowsHtml}
            </tbody>
          </table>`;
      }

      return `<div class="month-card" data-group="${escapeHtml(grp.groupKey)}">
        <div class="month-header">
          <div class="month-title">
            <span>${collapsed ? "▸" : "▾"} ${escapeHtml(grp.groupName)}</span>
            <span class="month-meta">${grp.games.length} games · ${unowned} unowned · ${revealed} revealed</span>
            ${hiddenBadge}
          </div>
          <div class="month-actions">
            <button class="btn btn-ghost btn-sm select-month-btn" data-group="${escapeHtml(grp.groupKey)}" type="button">Select Unowned</button>
            <button class="btn btn-secondary btn-sm redeem-month-btn" data-group="${escapeHtml(grp.groupKey)}" type="button">Redeem Month</button>
          </div>
        </div>
        ${rowsHtml}
      </div>`;
    })
    .join("");
}

async function refreshState(checkHumble = false) {
  const q = encodeURIComponent($("searchInput").value.trim());
  const data = await api(`/api/state?q=${q}${checkHumble ? "&checkHumble=1" : ""}`);
  state.data = data;
  renderAuth(data);
  renderJob(data.job);
  renderStatsAndMonths(data);
  renderGroups(data);
  updateSelectedCounters();
}

function startSteamPolling() {
  if (state.steamPollTimer) return;
  state.steamPollTimer = setInterval(async () => {
    try {
      const st = await api("/api/auth/steam/status");
      if (st.phase === "authenticated" || st.phase === "error") {
        stopSteamPolling();
        await refreshState();
        if (st.phase === "authenticated") showToast("Signed in to Steam!");
        if (st.phase === "error") showToast(st.message || "Steam login failed.", true);
      }
    } catch {
      // ignore transient error
    }
  }, 2000);
}

function stopSteamPolling() {
  if (state.steamPollTimer) {
    clearInterval(state.steamPollTimer);
    state.steamPollTimer = null;
  }
}

async function triggerRedeem(payload) {
  try {
    const res = await api("/api/redeem", {
      method: "POST",
      body: JSON.stringify({
        ...payload,
        revealUnrevealed: $("revealToggle").checked,
        includeOwned: $("includeOwnedToggle").checked,
      }),
    });
    showToast(`Started redeeming ${res.count} game(s)…`);
  } catch (err) {
    showToast(err.message, true);
  }
}

function setupEvents() {
  const es = new EventSource("/api/events");
  es.addEventListener("job", (ev) => {
    const job = JSON.parse(ev.data);
    if (state.data) state.data.job = job;
    renderJob(job);
  });
  es.addEventListener("done", async (ev) => {
    const info = JSON.parse(ev.data);
    await refreshState();
    if (info.error) {
      showToast(info.error, true);
    } else {
      showToast(info.kind === "humble_export" ? "Humble library exported!" : "Redemption finished!");
    }
  });

  $("toggleLoginBtn").addEventListener("click", () => {
    $("loginSection").classList.toggle("hidden");
  });

  $("humbleLoginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      $("humbleLoginBtn").disabled = true;
      const st = await api("/api/auth/humble/login", {
        method: "POST",
        body: JSON.stringify({
          email: $("humbleEmail").value.trim() || undefined,
          password: $("humblePassword").value || undefined,
        }),
      });
      await refreshState();
      showToast(st.message || "Humble sign-in updated.");
    } catch (err) {
      showToast(err.message, true);
    } finally {
      $("humbleLoginBtn").disabled = false;
    }
  });

  $("humbleCodeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const st = await api("/api/auth/humble/code", {
        method: "POST",
        body: JSON.stringify({ code: $("humbleCode").value.trim() }),
      });
      await refreshState();
      showToast(st.message || "Signed in to Humble Bundle!");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("humbleCookieForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/auth/humble/cookie", {
        method: "POST",
        body: JSON.stringify({ cookie: $("humbleCookie").value.trim() }),
      });
      $("humbleCookie").value = "";
      await refreshState();
      showToast("Humble session cookie verified!");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("humbleCheckBtn").addEventListener("click", () => refreshState(true));
  $("humbleLogoutBtn").addEventListener("click", async () => {
    await api("/api/auth/humble/logout", { method: "POST" });
    await refreshState();
    showToast("Signed out of Humble Bundle.");
  });

  $("humbleExportBtn").addEventListener("click", async () => {
    try {
      await api("/api/humble/export", { method: "POST" });
      showToast("Export started in headless browser…");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("steamQrBtn").addEventListener("click", async () => {
    try {
      const st = await api("/api/auth/steam/qr", { method: "POST" });
      state.data.steamAuth = st;
      renderAuth(state.data);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("steamRefreshBtn").addEventListener("click", async () => {
    const btn = $("steamRefreshBtn");
    try {
      btn.disabled = true;
      btn.textContent = "Updating…";
      const res = await api("/api/steam/check-ownership", { method: "POST" });
      await refreshState();
      showToast(`Steam games updated (${res.ownedSteamAppsCount} owned apps)!`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = "Update Steam Games";
    }
  });

  $("steamLoginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const st = await api("/api/auth/steam/login", {
        method: "POST",
        body: JSON.stringify({
          username: $("steamUsername").value.trim(),
          password: $("steamPassword").value,
        }),
      });
      state.data.steamAuth = st;
      renderAuth(state.data);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("steamCodeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const st = await api("/api/auth/steam/code", {
        method: "POST",
        body: JSON.stringify({ code: $("steamCode").value.trim() }),
      });
      state.data.steamAuth = st;
      renderAuth(state.data);
      if (st.phase === "authenticated") {
        await refreshState();
        showToast("Signed in to Steam!");
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("steamLogoutBtn").addEventListener("click", async () => {
    await api("/api/auth/steam/logout", { method: "POST" });
    await refreshState();
    showToast("Signed out of Steam.");
  });

  $("steamApiKeyForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/auth/steam/apikey", {
        method: "POST",
        body: JSON.stringify({ apiKey: $("steamApiKey").value.trim() }),
      });
      $("steamApiKey").value = "";
      await refreshState();
      showToast("Ownership check refreshed!");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  let searchTimer = null;
  $("searchInput").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => refreshState(), 180);
  });

  $("closeJobModalBtn").addEventListener("click", () => {
    state.jobModalDismissed = true;
    $("jobPanel").classList.add("hidden");
  });

  $("jobPanel").addEventListener("click", (e) => {
    if (e.target === $("jobPanel") && !state.data?.job?.running) {
      state.jobModalDismissed = true;
      $("jobPanel").classList.add("hidden");
    }
  });

  $("selectAllVisibleBtn").addEventListener("click", () => {
    for (const grp of state.data?.groups || []) {
      for (const g of grp.games) {
        if (applyFilters(g) && isEligibleToRedeem(g)) {
          state.selectedIds.add(g.entitlementId);
        }
      }
    }
    renderGroups(state.data);
    updateSelectedCounters();
  });

  $("selectVisibleUnownedBtn").addEventListener("click", () => {
    for (const grp of state.data?.groups || []) {
      for (const g of grp.games) {
        if (applyFilters(g) && isEligibleToRedeem(g) && g.ownership === "unowned" && !g.localStatus) {
          state.selectedIds.add(g.entitlementId);
        }
      }
    }
    renderGroups(state.data);
    updateSelectedCounters();
  });

  $("clearSelectionBtn").addEventListener("click", () => {
    state.selectedIds.clear();
    renderGroups(state.data);
    updateSelectedCounters();
  });

  $("expandAllBtn").addEventListener("click", () => {
    state.collapsedGroups.clear();
    renderGroups(state.data);
  });

  $("collapseAllBtn").addEventListener("click", () => {
    for (const grp of state.data?.groups || []) {
      state.collapsedGroups.add(grp.groupKey);
    }
    renderGroups(state.data);
  });

  $("redeemSelectedBtn").addEventListener("click", () => {
    triggerRedeem({ mode: "selected", entitlementIds: [...state.selectedIds] });
  });

  $("redeemMonthBtn").addEventListener("click", () => {
    const monthGroup = $("monthSelect").value;
    if (monthGroup) triggerRedeem({ mode: "month", monthGroup });
  });

  $("redeemAllBtn").addEventListener("click", () => {
    triggerRedeem({ mode: "all" });
  });

  $("groupsContainer").addEventListener("click", (e) => {
    const target = e.target;

    if (target.classList.contains("redeem-single-btn")) {
      const id = target.dataset.id;
      triggerRedeem({ mode: "single", entitlementIds: [id] });
      return;
    }

    if (target.classList.contains("hidden-count-badge")) {
      e.stopPropagation();
      const gk = target.dataset.group;
      if (state.expandedHiddenGroups.has(gk)) state.expandedHiddenGroups.delete(gk);
      else state.expandedHiddenGroups.add(gk);
      renderGroups(state.data);
      return;
    }

    if (target.classList.contains("select-month-btn")) {
      e.stopPropagation();
      const groupKey = target.dataset.group;
      const grp = (state.data?.groups || []).find((g) => g.groupKey === groupKey);
      if (grp) {
        for (const g of grp.games) {
          if (isEligibleToRedeem(g) && g.ownership === "unowned" && !g.localStatus) {
            state.selectedIds.add(g.entitlementId);
          }
        }
        state.collapsedGroups.delete(groupKey);
        renderGroups(state.data);
        updateSelectedCounters();
      }
      return;
    }

    if (target.classList.contains("redeem-month-btn")) {
      e.stopPropagation();
      triggerRedeem({ mode: "month", monthGroup: target.dataset.group });
      return;
    }

    const header = target.closest(".month-header");
    if (header && !target.closest("button")) {
      const card = header.closest(".month-card");
      const groupKey = card.dataset.group;
      if (state.collapsedGroups.has(groupKey)) {
        state.collapsedGroups.delete(groupKey);
      } else {
        state.collapsedGroups.add(groupKey);
      }
      renderGroups(state.data);
    }
  });

  $("groupsContainer").addEventListener("change", (e) => {
    if (e.target.classList.contains("game-check")) {
      const id = e.target.dataset.id;
      if (e.target.checked) {
        state.selectedIds.add(id);
      } else {
        state.selectedIds.delete(id);
      }
      updateSelectedCounters();
    }
  });

  // Multiselect filter controls
  function updateFilterSummary(filterEl, selectedSet) {
    const summaryEl = filterEl.querySelector(".multi-filter-summary");
    const btnEl = filterEl.querySelector(".multi-filter-btn");
    if (selectedSet.size === 0) {
      summaryEl.textContent = "All";
      btnEl.classList.remove("active");
    } else if (selectedSet.size <= 2) {
      const labels = [...filterEl.querySelectorAll("input[type='checkbox']:checked")].map((cb) =>
        cb.parentElement.textContent.trim(),
      );
      summaryEl.textContent = labels.join(", ");
      btnEl.classList.add("active");
    } else {
      summaryEl.textContent = `${selectedSet.size} selected`;
      btnEl.classList.add("active");
    }
  }

  document.querySelectorAll(".multi-filter").forEach((filterEl) => {
    const key = filterEl.dataset.filter;
    const btn = filterEl.querySelector(".multi-filter-btn");
    const menu = filterEl.querySelector(".multi-filter-menu");

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const wasHidden = menu.classList.contains("hidden");
      document.querySelectorAll(".multi-filter-menu").forEach((m) => m.classList.add("hidden"));
      if (wasHidden) menu.classList.remove("hidden");
    });

    menu.addEventListener("change", (e) => {
      if (e.target.type === "checkbox") {
        if (e.target.checked) state.filters[key].add(e.target.value);
        else state.filters[key].delete(e.target.value);
        updateFilterSummary(filterEl, state.filters[key]);
        state.expandedHiddenGroups.clear();
        renderGroups(state.data);
        updateSelectedCounters();
      }
    });
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".multi-filter")) {
      document.querySelectorAll(".multi-filter-menu").forEach((m) => m.classList.add("hidden"));
    }
  });

  $("clearFiltersBtn").addEventListener("click", () => {
    state.filters.platform.clear();
    state.filters.keyStatus.clear();
    state.filters.ownership.clear();
    document.querySelectorAll(".multi-filter").forEach((filterEl) => {
      filterEl.querySelectorAll("input[type='checkbox']").forEach((cb) => {
        cb.checked = false;
      });
      updateFilterSummary(filterEl, state.filters[filterEl.dataset.filter]);
    });
    state.expandedHiddenGroups.clear();
    renderGroups(state.data);
    updateSelectedCounters();
  });
}

setupEvents();
refreshState();
