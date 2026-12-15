const state = {
  health: null,
  channels: [],
  jobs: [],
  calendar: [],
  experiments: null,
  growth: null,
  polls: [],
  tiktok: [],
  comments: [],
  trends: [],
  r2Status: null,
  r2Loading: false,
  r2Error: "",
};

let autoR2ScanAttempted = false;

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

const STUDIO_SECRET_KEY = "curionila_studio_secret";

function getStudioSecret() {
  try {
    return localStorage.getItem(STUDIO_SECRET_KEY) || "";
  } catch {
    return "";
  }
}

function setStudioSecret(val) {
  try {
    if (val) localStorage.setItem(STUDIO_SECRET_KEY, val);
    else localStorage.removeItem(STUDIO_SECRET_KEY);
  } catch {
    // ignore storage errors
  }
}

function openAuthModal() {
  const dlg = document.getElementById("auth-modal");
  if (dlg && !dlg.open) {
    dlg.showModal();
  }
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const secret = getStudioSecret();
  if (secret) {
    headers["x-studio-secret"] = secret;
  }
  if (opts.body && typeof opts.body !== "string" && !(opts.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }
  const resp = await fetch(url, { ...opts, headers });
  const data = await resp.json().catch(() => ({}));
  if (resp.status === 401) {
    setStudioSecret("");
    openAuthModal();
    throw new Error("Studio locked — enter STUDIO_API_SECRET");
  }
  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

const nativeYouTubeSchedule = { attempted: false, loading: false, results: new Map() };
const londonScheduleTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", day: "numeric", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short",
});

function renderNativeYouTubeSchedule() {
  const store = nativeYouTubeSchedule;
  const channel = document.getElementById("native-yt-channel").value;
  const status = document.getElementById("native-yt-status");
  const list = document.getElementById("native-yt-list");
  const coverage = document.getElementById("native-yt-coverage");
  const visible = state.channels.filter(c => !channel || c.slug === channel);
  const results = visible.map(c => ({ slug:c.slug, name: c.brand_name, ...store.results.get(c.slug) }));
  const ok = results.filter(c => c.data);
  const unavailable = results.filter(c => c.error);
  const limits = ok.filter(c => c.data.capped);
  const dates = ok.map(c => Date.parse(c.data.checked_at)).filter(Number.isFinite);
  const records = ok.flatMap(c => c.data.videos.map(v => ({ ...v, channel: c.data.channel || c.name, slug:c.slug })))
    .filter(v => Number.isFinite(Date.parse(v.publish_at)))
    .sort((a,b) => Date.parse(a.publish_at) - Date.parse(b.publish_at) || a.channel.localeCompare(b.channel));
  const checks = ok.length + unavailable.length;
  const time = dates.length ? " Last checked " + londonScheduleTime.format(new Date(Math.max(...dates))) + "." : "";
  status.textContent = store.loading && checks < visible.length
    ? "Reading YouTube (" + checks + "/" + visible.length + " channels checked)…"
    : !store.attempted ? "Open the schedule to check upcoming bookings from YouTube."
    : (ok.length ? records.length + " confirmed " + (records.length === 1 ? "booking" : "bookings")
        + " across " + ok.length + "/" + visible.length + " channels checked." + time
      : "No verified YouTube schedule could be read for this selection.");
  const missing = unavailable.map(c => "<li><strong>" + esc(c.name) + "</strong>: " + esc(c.error) + "</li>");
  const bounded = limits.length
    ? "<p>Recent upload scan limited to 100 videos on: " + limits.map(c => esc(c.name)).join(", ") + ". Older bookings may be missing.</p>" : "";
  coverage.innerHTML = (missing.length ? "<p>Unavailable channels are not counted as empty.</p><ul>" + missing.join("") + "</ul>" : "") + bounded;
  coverage.hidden = !missing.length && !limits.length;
  const shareSelect = document.getElementById("native-bluesky-video");
  const selectOptions = records.filter(v => v.source === "Vantalume" && /^[A-Za-z0-9_-]{11}$/.test(v.remote_id || ""))
    .map(v => '<option value="' + esc(v.slug + ":" + v.remote_id) + '">' + esc(v.channel + " / " + v.title) + '</option>');
  const priorShare = shareSelect.value;
  shareSelect.innerHTML = '<option value="">Choose a Vantalume booking</option>' + selectOptions.join("");
  if (records.some(v => v.slug + ":" + v.remote_id === priorShare)) shareSelect.value = priorShare;
  const rows = records.map(item => {
    const id = /^[A-Za-z0-9_-]{11}$/.test(item.remote_id || "") ? item.remote_id : "";
    const title = id ? '<a href="https://studio.youtube.com/video/' + id + '/edit" target="_blank" rel="noopener noreferrer">' + esc(item.title) + "</a>" : esc(item.title);
    const when = new Date(item.publish_at);
    const source = item.source === "Vantalume" ? "Vantalume (previous upload)" : "YouTube";
    return "<tr><td>" + esc(londonScheduleTime.format(when)) + "</td><td>"
      + esc(when.toISOString().slice(0,16).replace("T"," ") + " UTC") + "</td><td>" + esc(item.channel)
      + "</td><td>" + title + "</td><td>" + esc(source) + "</td><td>Scheduled on YouTube</td></tr>";
  });
  list.innerHTML = rows.length ? '<table><thead><tr><th>UK time</th><th>UTC</th><th>Channel</th><th>Video in YouTube Studio</th>'
      + '<th>Source</th><th>Status</th></tr></thead><tbody>' + rows.join("") + "</tbody></table>"
    : !store.loading && ok.length ? '<p class="panel-desc">No confirmed bookings were found in the channels checked.</p>' : "";
}

async function loadNativeYouTubeSchedule(force = false) {
  const store = nativeYouTubeSchedule;
  if (store.loading || !state.channels.length || (!force && store.attempted)) return;
  store.attempted = true;
  store.loading = true;
  store.results.clear();
  const refresh = document.getElementById("native-yt-refresh");
  refresh.disabled = true;
  renderNativeYouTubeSchedule();
  const channels = [...state.channels];
  try {
    // Limit simultaneous requests against YouTube; expose partial coverage as it arrives.
    await Promise.all(Array.from({ length: Math.min(4, channels.length) }, async () => {
      while (channels.length) {
        const c = channels.shift();
        try {
          const data = await api("/api/youtube-schedule?channel=" + encodeURIComponent(c.slug), {
            cache: "no-store", signal: AbortSignal.timeout(28000),
          });
          store.results.set(c.slug, { data });
        } catch (error) {
          store.results.set(c.slug, { error: /Studio locked/.test(error.message)
            ? "Unlock Vantalume and refresh." : /Connect the exact YouTube channel/.test(error.message)
              ? "Connect the correct YouTube account under Channels & OAuth."
              : "YouTube schedule unavailable. Try refreshing." });
        }
        renderNativeYouTubeSchedule();
      }
    }));
  } finally {
    store.loading = false;
    refresh.disabled = false;
    renderNativeYouTubeSchedule();
  }
}

function setupVantalumeUpload() {
  const form = document.getElementById("native-yt-form");
  const channel = document.getElementById("studio-upload-channel");
  const status = document.getElementById("studio-upload-status");
  const submit = document.getElementById("native-yt-submit");
  let busy = false;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    const slug = channel.value;
    const data = new FormData(form);
    const f = data.get("video");
    const raw = document.getElementById("native-yt-time").value;
    const when = new Date(raw + "Z");
    if (!slug || !form.reportValidity() || !Number.isFinite(when.getTime()) || !(f instanceof File) || !f.size || f.size > 75 * 1024 * 1024) {
      status.textContent = "Choose a valid UTC time and an MP4 up to 75 MiB."; return;
    }
    // File last: the backend validates metadata before reading the MP4.
    data.delete("video");
    data.append("publish_at", when.toISOString());
    data.append("video", f);
    busy = true;
    submit.disabled = true;
    channel.disabled = true;
    status.textContent = "Uploading and verifying on YouTube. Keep Studio open.";
    try {
      const result = await api("/api/youtube-schedule", { method:"POST", body:data });
      const msg = result.verified ? "YouTube confirmed: " + result.title + " on " + result.channel + ", " +
        result.publish_at.replace("T"," ").slice(0,16) + " UTC. " + (result.warnings || []).join(" ") : result.message;
      status.textContent = msg;
      if (result.verified) {
        form.reset();
        channel.value = slug;
      }
      if (result.verified) void loadNativeYouTubeSchedule(true);
    } catch (err) {
      status.textContent = err instanceof TypeError ? "No schedule receipt received. Check the YouTube schedule before retrying." : err.message;
    } finally {
      busy = false;
      submit.disabled = false;
      channel.disabled = false;
    }
  });
}

function setupNativeBlueskyShares() {
  const form = document.getElementById("native-bluesky-form");
  const status = document.getElementById("native-bluesky-status");
  const list = document.getElementById("native-bluesky-records");
  const confirm = document.getElementById("native-bluesky-confirm");
  async function refresh() {
    try {
      const q = await api("/api/youtube-schedule/bluesky", {cache:"no-store"});
      if (!q.connected) status.textContent = "Connect the verified shared Bluesky account before queuing a share.";
      list.innerHTML = q.records.map(r => {
        const id = /^[A-Za-z0-9_-]{11}$/.test(r.remote_id || "") ? r.remote_id : "";
        const state = { waiting:"Waiting for YouTube to go public", sending:"Sending or awaiting manual verification", posted:"Posted", review_required:"Review before doing anything", cancelled:"Cancelled" }[r.state] || r.state;
        const opened = typeof r.live_url === "string" && /^https:\/\/bsky\.app\/profile\/[A-Za-z0-9.:%_-]+\/post\/[A-Za-z0-9_-]+$/.test(r.live_url)
          ? ' <a target="_blank" rel="noopener noreferrer" href="' + esc(r.live_url) + '">View on Bluesky</a>' : "";
        const cancel = r.state === "waiting" && id ? ' <button type="button" data-cancel-bluesky="' + id + '">Cancel share</button>' : "";
        return "<li>" + esc(r.title + " — " + state) + opened + cancel + "</li>";
      }).join("");
    } catch (err) { status.textContent = err.message; }
  }
  document.getElementById("native-bluesky-refresh").addEventListener("click", () => void refresh());
  document.getElementById("tab-calendar").addEventListener("click", () => void refresh());
  list.addEventListener("click", async (event) => {
    const id = event.target.closest("[data-cancel-bluesky]")?.dataset.cancelBluesky;
    if (!id) return;
    try {
      await api("/api/youtube-schedule/bluesky/" + encodeURIComponent(id), {method:"DELETE"});
      status.textContent = "Share cancelled. The YouTube booking was not changed.";
      await refresh();
    } catch (err) { status.textContent = err.message; }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector("button");
    if (button.disabled || !form.reportValidity() || !confirm.checked) return;
    const [channel, remote_id] = document.getElementById("native-bluesky-video").value.split(":");
    button.disabled = true;
    try {
      await api("/api/youtube-schedule/bluesky", {method:"POST", body:{channel, remote_id, confirm:true}});
      status.textContent = "Queued. Nothing is posted until YouTube confirms the video is public.";
      confirm.checked = false;
      await refresh();
    } catch (err) { status.textContent = err.message; }
    finally { button.disabled = false; }
  });
}

function setupNativeYouTubeSchedule() {
  setupNativeBlueskyShares();
  setupVantalumeUpload();
  document.getElementById("native-yt-channel").addEventListener("change", renderNativeYouTubeSchedule);
  document.getElementById("native-yt-refresh").addEventListener("click", () => void loadNativeYouTubeSchedule(true));
}

function setupTabs() {
  const tabs = document.querySelectorAll(".nav-tab");
  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      if (window.location.hash !== "#" + target) window.history.replaceState(null, "", "#" + target);
      tabs.forEach(tab => { if (tab === btn) tab.setAttribute("aria-current", "page"); else tab.removeAttribute("aria-current"); });
      tabs.forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => {
        p.classList.toggle("active", p.id === `panel-${target}`);
      });
      if (target === "calendar") void loadNativeYouTubeSchedule();
      if (target === "channels") void loadYouTubeSummaries();
      if (target === "comments" && state.health && !commentAutoSyncAttempted) void syncYouTubeComments();
    });
  });
}

function openSheet(title, url) {
  const dlg = document.getElementById("sheet-modal");
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-img").src = url;
  dlg.showModal();
}

function renderTopStatus() {
  const h = state.health;
  if (!h) return;
  const badge = document.getElementById("dry-run-badge");
  badge.textContent = h.dry_run ? "Dry-Run Mode (Safe)" : "Live Publishing Mode";
  badge.className = `status-tag ${h.dry_run ? "status-warn" : "status-ok"}`;

  const pauseBtn = document.getElementById("global-pause-btn");
  pauseBtn.textContent = h.global_pause ? "Resume Publishing (PAUSED)" : "Pause All Publishing";
  pauseBtn.className = `btn ${h.global_pause ? "btn-danger" : "btn-warning"}`;

  const lockBtn = document.getElementById("lock-studio-btn");
  if (lockBtn) {
    lockBtn.hidden = !h.auth_protected;
  }

  document.getElementById("stat-pending").textContent = String(h.pending_review_count ?? 0);
  document.getElementById("badge-review").textContent = String(h.pending_review_count ?? 0);
  document.getElementById("stat-channels").textContent = String(h.channels_count ?? 12);

  const queued = state.calendar.filter((c) => c.state === "queued").length;
  const pub = state.calendar.filter((c) => c.state === "published").length;
  document.getElementById("stat-queued").textContent = String(queued);
  document.getElementById("stat-published").textContent = String(pub);

  const oauthAlerts = state.channels.reduce(
    (acc, ch) => acc + (ch.tokens || []).filter((t) => t.status === "expired" || t.status === "expiring_soon").length,
    0
  );
  document.getElementById("stat-oauth").textContent = String(oauthAlerts);
}

function formatBytesSi(bytes) {
  const n = Math.max(0, Number(bytes || 0));
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
}

function formatGbLimit(bytes) {
  return `${(Number(bytes || 0) / 1e9).toFixed(1)} GB`;
}

function formatUtcShort(iso) {
  return iso ? `${String(iso).slice(0, 16).replace("T", " ")}Z` : "—";
}

function renderR2Quota() {
  const statVal = document.getElementById("stat-r2-quota");
  const statSub = document.getElementById("stat-r2-sub");
  const bucketEl = document.getElementById("r2-bucket-name");
  const statusBadge = document.getElementById("r2-status-badge");
  const modeBadge = document.getElementById("r2-mode-badge");
  const checkedEl = document.getElementById("r2-last-checked");
  const refreshBtn = document.getElementById("r2-refresh-btn");
  const trackEl = document.getElementById("r2-meter-track");
  const fillEl = document.getElementById("r2-meter-fill");
  const warnMarker = document.getElementById("r2-marker-warn");
  const capMarker = document.getElementById("r2-marker-cap");
  const metaEl = document.getElementById("r2-quota-meta");
  const errEl = document.getElementById("r2-quota-error");
  if (!statVal || !metaEl || !fillEl) return;

  const s = state.r2Status;
  const plan = s?.last_report?.plan || null;
  const limits = plan?.free_tier_budget || s?.free_tier_limits || {
    storage_free_limit_bytes: 10_000_000_000,
    storage_warn_bytes: 7_000_000_000,
    storage_hard_cap_bytes: 8_500_000_000,
  };
  const freeLimit = Number(limits.storage_free_limit_bytes || 10_000_000_000);
  const warnLimit = Number(limits.storage_warn_bytes || 7_000_000_000);
  const hardCap = Number(limits.storage_hard_cap_bytes || 8_500_000_000);

  const warnPct = freeLimit > 0 ? Math.min(100, Math.max(0, (warnLimit / freeLimit) * 100)) : 70;
  const capPct = freeLimit > 0 ? Math.min(100, Math.max(0, (hardCap / freeLimit) * 100)) : 85;
  if (warnMarker) {
    warnMarker.style.left = `${warnPct}%`;
    warnMarker.title = `Warning threshold (${formatGbLimit(warnLimit)})`;
  }
  if (capMarker) {
    capMarker.style.left = `${capPct}%`;
    capMarker.title = `Hard cap threshold (${formatGbLimit(hardCap)})`;
  }

  if (bucketEl) {
    bucketEl.textContent = s?.bucket || "curionila-media";
  }
  if (modeBadge) {
    if (!s) {
      modeBadge.textContent = "Preview Only";
      modeBadge.className = "status-tag";
    } else if (s.mode === "delete") {
      modeBadge.textContent = "Cleanup: Delete Mode";
      modeBadge.className = "status-tag status-warn";
    } else {
      modeBadge.textContent = "Preview Only · Read-Only";
      modeBadge.className = "status-tag";
    }
  }

  if (errEl) {
    if (state.r2Error) {
      errEl.hidden = false;
      errEl.textContent = state.r2Error;
    } else {
      errEl.hidden = true;
      errEl.textContent = "";
    }
  }

  if (refreshBtn) {
    refreshBtn.disabled = Boolean(state.r2Loading || !s || !s.r2_configured);
    refreshBtn.textContent = state.r2Loading ? "Scanning R2..." : "Refresh Live R2 Quota";
  }

  if (!s) {
    statVal.textContent = "Unavailable";
    statSub.textContent = "Server update needed";
    statSub.className = "stat-sub";
    statusBadge.textContent = "Status Unavailable";
    statusBadge.className = "status-tag";
    checkedEl.textContent = "Not synced";
    trackEl.setAttribute("aria-valuenow", "0");
    fillEl.style.width = "0%";
    fillEl.style.minWidth = "0";
    fillEl.className = "r2-meter-fill r2-fill-ok";
    metaEl.innerHTML = "<span>Waiting for updated R2 storage status endpoint.</span>";
    return;
  }

  if (!s.r2_configured) {
    statVal.textContent = "Not set";
    statSub.textContent = "Local media mode";
    statSub.className = "stat-sub";
    statusBadge.textContent = "R2 Not Configured";
    statusBadge.className = "status-tag";
    checkedEl.textContent = "Local storage";
    trackEl.setAttribute("aria-valuenow", "0");
    fillEl.style.width = "0%";
    fillEl.style.minWidth = "0";
    fillEl.className = "r2-meter-fill r2-fill-ok";
    metaEl.innerHTML =
      `<span>R2 credentials are not configured on this runtime.</span>` +
      `<span>Free-tier thresholds: <strong>${esc(formatGbLimit(freeLimit))}</strong> (Warn ${esc(formatGbLimit(warnLimit))} · Cap ${esc(formatGbLimit(hardCap))})</span>`;
    return;
  }

  if (!plan?.r2_live_listed) {
    statVal.textContent = state.r2Loading ? "Scanning..." : "Not scanned";
    statSub.textContent = `0% of ${formatGbLimit(freeLimit)}`;
    statSub.className = "stat-sub";
    statusBadge.textContent = state.r2Loading ? "Scanning..." : "Pending Scan";
    statusBadge.className = "status-tag status-warn";
    checkedEl.textContent = s.last_run_at ? `Last DB check ${formatUtcShort(s.last_run_at)}` : "Not scanned yet";
    trackEl.setAttribute("aria-valuenow", "0");
    fillEl.style.width = "0%";
    fillEl.style.minWidth = "0";
    fillEl.className = "r2-meter-fill r2-fill-ok";
    metaEl.innerHTML =
      `<span>Free Tier: <strong>${esc(formatGbLimit(freeLimit))}</strong></span>` +
      `<span>Warn: <strong>${esc(formatGbLimit(warnLimit))}</strong></span>` +
      `<span>Hard Cap: <strong>${esc(formatGbLimit(hardCap))}</strong></span>` +
      `<span>Click <strong>Refresh Live R2 Quota</strong> to inspect live bucket usage.</span>`;
    return;
  }

  const budget = plan.free_tier_budget || limits;
  const usedBytes = Number(budget.current_bytes ?? plan.total_bucket_bytes ?? 0);
  const pct = freeLimit > 0 ? (usedBytes / freeLimit) * 100 : 0;
  const pctLabel =
    usedBytes > 0 && pct < 0.1
      ? "<0.1%"
      : `${(pct < 10 ? pct.toFixed(2) : pct.toFixed(1))}%`;
  const barPct = Math.min(100, Math.max(0, pct));
  const objs = Number(plan.total_bucket_objects || 0);
  const headroomBytes = Number(budget.remaining_before_hard_cap_bytes ?? Math.max(0, hardCap - usedBytes));
  const reclaimCount = Number(plan.eligible_count || 0);
  const reclaimBytes = Number(budget.reclaimable_bytes ?? plan.eligible_total_bytes ?? 0);
  const retentionDays = Number(s.retention_days ?? plan.retention_days ?? 7);

  let badgeText = "Healthy";
  let badgeCls = "status-ok";
  let fillCls = "r2-fill-ok";
  let subCls = "stat-sub-ok";
  if (budget.status === "hard_cap_reached") {
    badgeText = "Hard Cap Reached";
    badgeCls = "status-bad";
    fillCls = "r2-fill-bad";
    subCls = "stat-sub-bad";
  } else if (budget.status === "warning") {
    badgeText = "Approaching Limit";
    badgeCls = "status-warn";
    fillCls = "r2-fill-warn";
    subCls = "stat-sub-warn";
  }

  statVal.textContent = formatBytesSi(usedBytes);
  statSub.textContent = `${pctLabel} of ${formatGbLimit(freeLimit)}`;
  statSub.className = `stat-sub ${subCls}`;
  statusBadge.textContent = badgeText;
  statusBadge.className = `status-tag ${badgeCls}`;
  checkedEl.textContent = `Checked ${formatUtcShort(s.last_run_at || plan.now)}`;

  trackEl.setAttribute("aria-valuenow", String(Math.round(barPct)));
  fillEl.style.width = `${barPct}%`;
  fillEl.style.minWidth = usedBytes > 0 ? "4px" : "0";
  fillEl.className = `r2-meter-fill ${fillCls}`;

  metaEl.innerHTML = [
    `<span>Used: <strong>${esc(formatBytesSi(usedBytes))}</strong> / ${esc(formatGbLimit(freeLimit))} (${esc(pctLabel)})</span>`,
    `<span>Objects: <strong>${objs}</strong></span>`,
    `<span>Headroom to hard cap: <strong>${esc(formatBytesSi(headroomBytes))}</strong></span>`,
    `<span>Reclaimable (&ge;${retentionDays}d verified): <strong>${reclaimCount} objs (${esc(formatBytesSi(reclaimBytes))})</strong></span>`,
    `<span>Thresholds: <strong>Warn ${esc(formatGbLimit(warnLimit))} · Cap ${esc(formatGbLimit(hardCap))}</strong></span>`,
  ].join("");
}

async function refreshLiveR2Quota({ silent = false } = {}) {
  if (state.r2Loading) return;
  state.r2Loading = true;
  state.r2Error = "";
  renderR2Quota();

  try {
    const status = await api("/api/storage/r2-cleanup/status?live=1", { cache: "no-store" });
    const plan = status?.last_report?.plan;
    state.r2Status = {
      ...status,
      r2_configured: Boolean(status?.r2_configured || plan?.r2_configured),
    };

    if (!silent && plan?.r2_live_listed) {
      const used = Number(plan.total_bucket_bytes || 0);
      const limit = Number(plan.free_tier_budget?.storage_free_limit_bytes || 10_000_000_000);
      const objs = Number(plan.total_bucket_objects || 0);
      toast(`R2 quota synced: ${formatBytesSi(used)} / ${formatGbLimit(limit)} (${objs} objects)`);
    }
  } catch (err) {
    state.r2Error = err?.message || "Failed to scan R2 storage";
    if (!silent) {
      toast(state.r2Error);
    }
  } finally {
    state.r2Loading = false;
    renderR2Quota();
  }
}

function updateChannelFilter(id) {
  const select = document.getElementById(id);
  const previous = select.value;
  select.innerHTML = '<option value="">All channels</option>' + state.channels
    .map(channel => `<option value="${esc(channel.slug)}">${esc(channel.brand_name)}</option>`).join("");
  if (previous && state.channels.some(channel => channel.slug === previous)) select.value = previous;
}

function scheduleStateLabel(row) {
  if (row.state === "publishing" && Date.now() - Date.parse(row.updated_at || "") > 30 * 60 * 1000) {
    return "Check platform before retrying";
  }
  if (row.platform === "tiktok" && row.state === "published" && !row.live_url) return "Uploaded manually (no link)";
  return row.state;
}

function externalWebLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function displayScheduleTime(value, timezone) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Not available";
  if (timezone === "utc") return date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(date);
}


function renderJobs() {
  const filter = document.getElementById("filter-job-status").value;
  const list = document.getElementById("jobs-list");
  const channel = document.getElementById("filter-job-channel").value;
  const title = document.getElementById("filter-job-search").value.trim().toLowerCase();
  const filtered = state.jobs.filter(job => (!filter || job.status === filter)
    && (!channel || job.channel_slug === channel) && (!title || String(job.title || "").toLowerCase().includes(title)));
  if (filtered.length === 0) {
    list.innerHTML = `<article class="card"><p class="panel-desc">No video jobs match this filter yet. Render and submit a job via the CLI or Antigravity studio skill.</p></article>`;
    return;
  }

  list.innerHTML = filtered
    .map((j) => {
      const rampBadge =
        j.approval_mode === "ramp"
          ? `<span class="status-tag ${j.verified_published_count >= j.human_verify_first_n ? "status-ok" : "status-warn"}">Verify Ramp: ${j.verified_published_count}/${j.human_verify_first_n}</span>`
          : `<span class="status-tag">${esc(j.approval_mode)}</span>`;
      const qaBadge = j.qa_passed
        ? `<span class="status-tag status-ok">QA PASS</span>`
        : `<span class="status-tag status-bad">QA FAIL</span>`;
      const statusCls =
        j.status === "published" || j.status === "auto_scheduled" || j.status === "scheduled"
          ? "status-ok"
          : j.status === "rejected"
          ? "status-bad"
          : "status-warn";
      const sheets = Object.entries(j.qa_sheets || {})
        .filter(([, v]) => Boolean(v))
        .map(([k, v]) => `<button type="button" class="sheet-btn" data-sheet-title="${esc(j.title)} — ${esc(k)}" data-sheet-url="${esc(v)}">${esc(k)}</button>`)
        .join("");

      const destSummary = (j.scheduled_posts || [])
        .map((sp) => `<span class="status-tag">${esc(sp.platform)}: ${esc(sp.state)} (${esc(sp.publish_at.slice(0, 16).replace("T", " "))}Z)</span>`)
        .join("");

      return `
      <article class="card">
        <div class="job-layout">
          <div class="media-preview">
            <video controls preload="metadata" poster="${esc(j.cover_url || "")}" src="${esc(j.video_url)}"></video>
          </div>
          <div>
            <div class="meta-row">
              <span class="status-tag ${statusCls}">${esc(j.status)}</span>
              <span class="status-tag">${esc(j.brand_name)}</span>
              <span class="status-tag">${j.format === "long" ? "16:9 Long-Form" : "9:16 Short"}</span>
              <span class="status-tag">${esc(j.language)}</span>
              ${qaBadge}
              ${rampBadge}
              ${j.experiment_id ? `<span class="status-tag">${esc(j.experiment_id)}:${esc(j.experiment_arm)}</span>` : ""}
            </div>
            <h3>${esc(j.title)}</h3>
            <p class="panel-desc">Duration: ${Number(j.duration_seconds || 0).toFixed(1)}s · Style: ${esc(j.style_family)} · SHA256: <code>${esc((j.video_sha256 || "").slice(0, 12))}</code></p>
            ${sheets ? `<div class="sheet-strip">${sheets}</div>` : ""}
            ${destSummary ? `<div class="meta-row">${destSummary}</div>` : ""}
            <details>
              <summary style="cursor:pointer;font-size:0.85rem;font-weight:600;margin-top:6px;">Inspect YouTube &amp; Facebook-Scrubbed Captions</summary>
              <div class="caption-box"><strong>Facebook Safe Caption (URLs &amp; internal notes scrubbed):</strong>\n${esc(j.facebook_scrubbed_preview || "(empty)")}</div>
              <div class="caption-box"><strong>Full Caption:</strong>\n${esc(j.caption || "(empty)")}</div>
            </details>
            ${
              j.status === "pending_review"
                ? `<div class="form-row">
                    <label>Custom Slot (UTC, optional)
                      <input type="datetime-local" class="text-input" id="approve-at-${j.id}" />
                    </label>
                    <button type="button" class="btn btn-primary approve-btn" data-id="${j.id}">Approve &amp; Schedule</button>
                    <button type="button" class="btn btn-danger reject-btn" data-id="${j.id}">Reject</button>
                  </div>`
                : ""
            }
          </div>
        </div>
      </article>`;
    })
    .join("");

  list.querySelectorAll(".sheet-btn").forEach((b) => {
    b.addEventListener("click", () => openSheet(b.dataset.sheetTitle, b.dataset.sheetUrl));
  });
  list.querySelectorAll(".approve-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const id = b.dataset.id;
      const val = document.getElementById(`approve-at-${id}`).value;
      try {
        await api(`/api/jobs/${id}/approve`, {
          method: "POST",
          body: { actor: "owner", publish_at: val ? new Date(val + "Z").toISOString() : undefined },
        });
        toast("Job approved and scheduled");
        await refreshAll();
      } catch (err) {
        toast(err.message);
      }
    });
  });
  list.querySelectorAll(".reject-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        await api(`/api/jobs/${b.dataset.id}/reject`, { method: "POST", body: { reason: "Owner rejected" } });
        toast("Job rejected");
        await refreshAll();
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

function renderCalendar() {
  const wrap = document.getElementById("calendar-list");
  const channel = document.getElementById("filter-calendar-channel").value;
  const postState = document.getElementById("filter-calendar-state").value;
  const timezone = document.getElementById("filter-calendar-timezone").value;
  const search = document.getElementById("filter-calendar-search").value.trim().toLowerCase();
  const rows = state.calendar.filter(row => (!channel || row.channel_slug === channel)
    && (!postState || row.state === postState)
    && (!search || [row.title, row.platform, row.brand_name].join(" ").toLowerCase().includes(search)));
  if (rows.length === 0) {
    wrap.innerHTML = `<p style="padding:16px;" class="panel-desc">No scheduled posts match these filters.</p>`;
    return;
  }
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Publish (${timezone === "local" ? "local time" : "UTC"})</th>
          <th>Channel</th>
          <th>Platform</th>
          <th>Format</th>
          <th>Title</th>
          <th>State / Live Link</th>
        </tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (row) => `
          <tr>
            <td><code>${esc(displayScheduleTime(row.publish_at, timezone))}</code></td>
            <td>${esc(row.brand_name)}</td>
            <td><span class="status-tag">${esc(row.platform)}</span></td>
            <td>${row.format === "long" ? "16:9 Long" : "9:16 Short"}</td>
            <td>${esc(row.title)}</td>
            <td>
              <span class="status-tag ${row.state === "published" ? "status-ok" : row.state === "failed" ? "status-bad" : "status-warn"}">${esc(scheduleStateLabel(row))}</span>
              ${externalWebLink(row.live_url) ? ` <a href="${esc(externalWebLink(row.live_url))}" target="_blank" rel="noopener noreferrer">View</a>` : ""}
              ${row.error_message ? `<div style="color:var(--red);font-size:0.78rem;">${esc(row.error_message)}</div>` : ""}
            </td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
}

function renderGrowth() {
  const number = (value) => {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const missing = '<span aria-label="Not available">&mdash;</span>';
  const metric = (value, decimals = 0, suffix = "") => {
    const n = number(value);
    return n === null ? missing : esc(n.toLocaleString(undefined, { maximumFractionDigits: decimals }) + suffix);
  };
  const channel = (slug) => state.channels.find((c) => c.slug === slug || c.channel_slug === slug);

  const collection = state.growth?.youtube_analytics;
  const collectionLabel = document.getElementById("growth-collect-status");
  if (!document.getElementById("growth-collect-btn").disabled) {
    collectionLabel.textContent = !collection ? "No scan recorded yet."
      : !collection.connected ? "No verified YouTube connections."
      : "Last checked " + new Date(collection.checked_at).toLocaleString() + ": " + collection.scanned + " of " +
        collection.connected + " channels checked, " + collection.saved + " new snapshots." +
        (collection.failed.length ? " Could not check: " + collection.failed.join(", ") + "." : "") +
        (collection.uploads_capped.length ? " Latest 100 uploads checked for high-volume channels." : "");
  }
  const ownerRows = state.growth?.youtube_owner_analytics || [];
  document.getElementById("growth-owner-analytics").innerHTML = ownerRows.length
    ? '<table><thead><tr><th>Channel</th><th>Requested dates</th><th>Avg. viewed</th><th>Subscribers gained</th><th>Status</th></tr></thead><tbody>' +
      ownerRows.map(row => '<tr><td>' + esc(row.brand_name) + '</td><td>' + esc(row.start + ' to ' + row.end) +
        '</td><td>' + metric(row.avg_pct_viewed, 1, "%") + '</td><td>' + metric(row.subs_gained) +
        '</td><td>' + esc({ok: "YouTube Analytics", no_data: "No data reported", permission_required: "Existing connection lacks analytics access", unavailable: "Analytics unavailable"}[row.status] || "Unavailable") + '</td></tr>').join("") + '</tbody></table>'
    : '<p class="panel-desc">Waiting for the first YouTube Analytics check.</p>';
  const rangeEl = document.getElementById("growth-scorecard-range");
  const scoreEl = document.getElementById("growth-scorecards");
  const renderScorecard = () => {
    const period = rangeEl.value === "7d" ? "7d" : "24h";
    const label = period === "7d" ? "7 days" : "24 hours";
    const rows = state.growth?.scorecards?.[period];
    const hasMeasurements = Array.isArray(rows) && rows.some(row => row.videos > 0);
    scoreEl.innerHTML = hasMeasurements
      ? '<table><thead><tr>' +
        '<th scope="col">Channel</th><th scope="col">Videos</th><th scope="col">Views</th>' +
        '<th scope="col">Avg. viewed</th><th scope="col">Subscribers gained</th>' +
        '</tr></thead><tbody>' +
        rows.map((row) =>
          '<tr><td>' + esc(row.brand_name || channel(row.channel_slug)?.brand_name || row.channel_slug || "Unknown channel") +
          '</td><td>' + metric(row.videos) + '</td><td>' + metric(row.views) +
          '</td><td>' + metric(row.avg_pct_viewed, 1, "%") + '</td><td>' + metric(row.subs_gained) + '</td></tr>'
        ).join("") + '</tbody></table>'
      : '<p class="panel-desc">Waiting for YouTube snapshots at ' + label + '.</p>';
  };
  rangeEl.onchange = renderScorecard;
  renderScorecard();

  const expEl = document.getElementById("experiments-list");
  const exps = state.experiments?.experiments || [];
  expEl.innerHTML = exps.length ? exps.map((e) => {
    const arms = Object.entries(e.stats || {});
    const primaryMetric = e.metric_label || "Median YouTube views near 48 hours";
    const varied = e.varied_dimension || e.variable || "Not specified";
    let result = "Too early to call";
    // Keep the public verdict conservative if the configured arms disagree.

    const measured = arms.map(([key, st]) => ({
      key,
      count: number(st.measured_48h),
      median: number(st.median_views_48h),
    }));
    const known = measured.length >= 2 && measured.every((a) => a.count >= 6 && a.median !== null && a.median > 0);
    if (known && typeof e.recommendation === "string") {
      const winner = measured.find((a) => e.recommendation === "adopt_" + a.key);
      if (winner && measured.every((a) => a === winner || winner.median >= a.median * 1.5)) {
        result = "Arm " + winner.key + " leads";
      } else if (e.recommendation === "no_difference" && measured.every((a) => a.count >= 10)) {
        const medians = measured.map((a) => a.median);
        if (Math.max(...medians) < Math.min(...medians) * 1.5) result = "No clear difference";
      }
    }
    const armHtml = arms.map(([key, st]) =>
      '<div class="notice-box"><strong>Arm ' + esc(key) + '</strong>' +
      (st.label ? ' (' + esc(st.label) + ')' : '') + '<br>Tagged: ' + metric(st.total_tagged) +
      ' &middot; Measured at 48h: ' + metric(st.measured_48h) +
      ' &middot; Median views: ' + metric(st.median_views_48h, 1) +
      ' &middot; Subs/1K: ' + metric(st.median_subs_per_1k, 2) + '</div>'
    ).join("");
    return '<div><strong>' + esc(e.id) + '</strong> &middot; ' +
      esc(channel(e.channel_slug)?.brand_name || e.channel_slug) +
      ' <span class="status-tag">' + esc(result) + '</span>' +
      '<div class="panel-desc">Primary metric: ' + esc(primaryMetric) +
      '<br>What varies: ' + esc(varied) + '</div>' + armHtml + '</div>';
  }).join("") : '<p class="panel-desc">No active A/B experiments.</p>';

  const colEl = document.getElementById("collabs-list");
  const collabs = state.growth?.collab_alerts || [];
  colEl.innerHTML = collabs.length ? collabs.map((c) => {
    const source = channel(c.source_channel_slug)?.brand_name || c.source_channel_slug;
    const target = channel(c.target_channel_slug)?.brand_name || c.target_channel_slug;
    const title = c.video_title || state.jobs.find((job) => job.content_id === c.content_id)?.title;
    const subject = title ? '“' + title + '”' : (c.content_id ? 'the breakout video (' + c.content_id + ')' : 'the breakout video');
    const idea = c.suggested_idea ||
      "Make a two-part follow-up to " + subject + ": " + (source || "the source channel") +
      " explains what viewers saw; " + (target || "the partner channel") + " shows a practical example.";
    const hasBaseline = number(c.views_24h) !== null && number(c.channel_median_24h) !== null;
    const reason = c.fit_reason ? esc(c.fit_reason) : hasBaseline
      ? metric(c.views_24h) + " views vs. a channel median of " + metric(c.channel_median_24h) + "."
      : "The alert was flagged for cross-channel review; no view comparison is available.";
    return '<div class="notice-box"><strong>' + esc(source) + '</strong> &rarr; <strong>' + esc(target) +
      '</strong><div><strong>Why:</strong> ' + reason + '</div><div><strong>Suggested video:</strong> ' +
      esc(idea) + '</div><div class="btn-group" style="margin-top:6px;"><span class="status-tag">' +
      esc(c.status) + '</span>' + (c.status === "pending"
        ? '<button type="button" class="btn btn-secondary collab-done-btn" data-id="' + esc(c.id) + '">Mark Done</button>'
        : '') + '</div></div>';
  }).join("") : '<p class="panel-desc">No collaboration alerts yet. Sync 24h metrics to trigger matches.</p>';

  colEl.querySelectorAll(".collab-done-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/growth/collabs/${b.dataset.id}/done`, { method: "POST" });
      toast("Collaboration marked done");
      await refreshAll();
    });
  });

  const lfEl = document.getElementById("longform-candidates");
  const cands = state.growth?.longform_candidates || [];
  lfEl.innerHTML = cands.length
    ? cands.map((x) => `<div class="notice-box">${esc(x.brand_name || x.channel_slug)}: <strong>${esc(x.title)}</strong> (${x.views} views, ${x.avg_pct_viewed}% avg viewed)</div>`).join("")
    : `<p class="panel-desc">No unexpanded breakout Shorts flagged yet.</p>`;

  const trendsWrap = document.getElementById("trends-list");
  const ideaFilter = document.getElementById("trend-filter");
  const selectedIdeaChannel = ideaFilter.value;
  ideaFilter.innerHTML = '<option value="">All channels</option>' + state.channels.map(c => '<option value="' + esc(c.slug) + '">' + esc(c.brand_name) + '</option>').join("");
  ideaFilter.value = selectedIdeaChannel;
  ideaFilter.onchange = renderGrowth;
  trendsWrap.innerHTML = `
    <table>
      <thead><tr><th>Channel</th><th>Series</th><th>Idea</th><th>Status</th><th>Source</th><th>Actions</th></tr></thead>
      <tbody>
        ${state.trends
          .filter(t => !selectedIdeaChannel || t.channel_slug === selectedIdeaChannel)
          .map(
            (t) => `
          <tr>
            <td>${esc(channel(t.channel_slug)?.brand_name || t.channel_slug)}</td>
            <td>${esc(t.series)}</td>
            <td>${esc(t.idea)}</td>
            <td><span class="status-tag ${t.status === "done" || t.status === "approved" ? "status-ok" : ""}">${esc(t.status)}</span></td>
            <td>${esc(t.source_note)}</td>
            <td>${t.status === "todo" && !t.job_content_id ? `<button type="button" class="btn btn-secondary archive-trend-btn" data-id="${t.id}">Remove idea</button>` : ""}</td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
  trendsWrap.querySelectorAll(".archive-trend-btn").forEach(button => {
    button.addEventListener("click", async () => {
      if (!window.confirm("Remove this idea from the queue? The original comment and any scheduled posts will stay unchanged.")) return;
      button.disabled = true;
      try {
        await api(`/api/trends/${button.dataset.id}/archive`, { method: "POST" });
        state.trends = await api("/api/trends");
        renderGrowth();
        toast("Removed from video ideas");
      } catch (err) {
        toast(err.message);
      } finally {
        button.disabled = false;
      }
    });
  });

}

function renderPollsAndTikTok() {
  const pollsEl = document.getElementById("polls-list");
  pollsEl.innerHTML = state.polls.length
    ? state.polls
        .map(
          (p) => `
        <div class="notice-box">
          <div class="meta-row">
            <span class="status-tag">${esc(p.channel_slug)}</span>
            <span class="status-tag">${esc(p.language)}</span>
            ${p.threads_live_url || p.threads_published_at ? `<span class="status-tag status-ok">Threads posted</span>` : p.threads_attempted_at ? `<span class="status-tag status-warn">Check Threads for the result</span>` : ""}
            ${p.youtube_marked_posted ? `<span class="status-tag status-ok">YT Community Posted</span>` : ""}
          </div>
          <strong>${esc(p.question)}</strong>
          <div class="poll-cards-grid">
            ${(p.card_image_urls || []).map((u) => `<img src="${esc(u)}" alt="Poll option card" />`).join("")}
          </div>
          <div class="btn-group">
            <button type="button" class="btn btn-secondary copy-poll-btn" data-copy="${esc(p.youtube_community_copy)}">Copy YT Poll Text</button>
            ${!p.threads_live_url && !p.threads_published_at && !p.threads_attempted_at ? `<button type="button" class="btn btn-primary threads-poll-btn" data-id="${p.id}">${state.health?.dry_run ? "Preview Threads publish" : "Publish to Threads"}</button>` : ""}
            ${!p.youtube_marked_posted ? `<button type="button" class="btn btn-secondary yt-poll-done-btn" data-id="${p.id}">Mark YT Posted</button>` : ""}
          </div>
        </div>`
        )
        .join("")
    : `<p class="panel-desc">No Poll Packs generated yet. Run <code>studio poll-pack</code> + <code>submit-poll</code>.</p>`;

  pollsEl.querySelectorAll(".copy-poll-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await navigator.clipboard.writeText(b.dataset.copy);
      toast("YouTube Community Poll text copied");
    });
  });
  pollsEl.querySelectorAll(".threads-poll-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        if (!state.health?.dry_run && !window.confirm("Publish this poll to Threads now?")) return;
        b.disabled = true;
        const res = await api(`/api/polls/${b.dataset.id}/publish-threads`, { method: "POST" });
        toast(res.dry_run ? "Dry run: poll was not published." : res.already_published ? "This poll was already published." : "Threads poll published.");
        await refreshAll();
      } catch (err) {
        toast(err.message);
        await refreshAll().catch(() => {});
      } finally {
        b.disabled = false;
      }
    });
  });
  pollsEl.querySelectorAll(".yt-poll-done-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/polls/${b.dataset.id}/mark-youtube`, { method: "POST" });
      toast("Marked posted to YouTube Community");
      await refreshAll();
    });
  });

  const ttEl = document.getElementById("tiktok-list");
  ttEl.innerHTML = state.tiktok.length
    ? state.tiktok
        .map(
          (t) => `
        <div class="notice-box">
          <div class="meta-row">
            <span class="status-tag">${esc(t.brand_name)}</span>
            <span class="status-tag">${esc(t.publish_at.slice(0, 10))}</span>
            <span class="status-tag ${t.state === "published" ? "status-ok" : "status-warn"}">${esc(t.state)}</span>
          </div>
          <strong>${esc(t.title)}</strong>
          <div class="btn-group" style="margin-top:8px;">
            <a class="btn btn-secondary" href="${esc(t.video_url)}" download>Download MP4</a>
            <button type="button" class="btn btn-secondary copy-tt-btn" data-copy="${esc(t.title + "\n\n" + (t.caption || ""))}">Copy Caption</button>
            ${t.state !== "published" ? `<button type="button" class="btn btn-primary tt-done-btn" data-id="${t.id}">Mark Uploaded</button>` : ""}
          </div>
        </div>`
        )
        .join("")
    : `<p class="panel-desc">TikTok queue is empty.</p>`;

  ttEl.querySelectorAll(".copy-tt-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await navigator.clipboard.writeText(b.dataset.copy);
      toast("TikTok caption copied");
    });
  });
  ttEl.querySelectorAll(".tt-done-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/tiktok/${b.dataset.id}/mark-done`, { method: "POST", body: {} });
      toast("TikTok marked uploaded");
      await refreshAll();
    });
  });
}

let inboxRequest = 0;
const unsavedCommentDrafts = new Map();
const commentFilters = { channel: "", review: "all" };
let commentPage = 1;
let hasMoreComments = false;
function showCommentSyncStatus(report) {
  if (!report) return;
  const status = document.getElementById("comments-sync-status");
  const time = new Date(report.checked_at).toLocaleString();
  status.textContent = !report.connected
    ? "No verified YouTube connections. Connect a channel under Channels & OAuth."
    : "YouTube checked " + time + ": " + report.synced + " of " + report.connected + " channels, " +
      report.changed + " new or updated." +
      (report.failed.length ? " Could not check: " + report.failed.join(", ") + "." : "") +
      (report.capped?.length ? " Limited to the latest 150 on high-volume channels." : "");
}
function acceptCommentPage(value) {
  state.comments = value.rows;
  hasMoreComments = value.has_more;
  if (!commentSyncRunning) showCommentSyncStatus(value.youtube_sync);
}

function commentInboxUrl() {
  const query = new URLSearchParams({ page: commentPage });
  if (commentFilters.channel) query.set("channel", commentFilters.channel);
  if (commentFilters.review !== "all") query.set("review", commentFilters.review);
  return "/api/comments" + (query.size ? "?" + query.toString() : "");
}

async function reloadCommentInbox() {
  const request = ++inboxRequest;
  const rows = await api(commentInboxUrl());
  if (request !== inboxRequest) return;
  if (!rows.rows.length && commentPage > 1) {
    commentPage--;
    return reloadCommentInbox();
  }
  acceptCommentPage(rows);
  renderComments();
}

function commentVideoLink(c) {
  if (c.platform !== "youtube" || !/^[A-Za-z0-9_-]{11}$/.test(c.video_content_id || "")) return "";
  const url = "https://www.youtube.com/watch?v=" + encodeURIComponent(c.video_content_id) +
    "&lc=" + encodeURIComponent(c.remote_comment_id || "");
  return `<p class="panel-desc">${c.video_title ? `<strong>${esc(c.video_title)}</strong> · ` : ""}<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open on YouTube</a></p>`;
}

function populateCommentChannels() {
  const picker = document.getElementById("comments-channel-filter");
  if (!picker) return;
  picker.innerHTML = '<option value="">All channels</option>' + state.channels.map(c =>
    `<option value="${esc(c.slug)}">${esc(c.brand_name)}</option>`).join("");
  picker.value = commentFilters.channel;
}


let commentSyncRunning = false;
let commentAutoSyncAttempted = false;

async function syncYouTubeComments() {
  if (commentSyncRunning || (state.health?.auth_protected && !getStudioSecret())) return;
  const button = document.getElementById("comments-sync-btn");
  const status = document.getElementById("comments-sync-status");
  if (!button || !status) return;
  commentSyncRunning = true;
  commentAutoSyncAttempted = true;
  button.disabled = true;
  status.textContent = "Checking connected YouTube channels…";
  try {
    const report = await api("/api/comments/sync-youtube", { method: "POST" });
    await reloadCommentInbox();
    showCommentSyncStatus(report);

  } catch (err) {
    status.textContent = err.message || "Could not sync YouTube comments.";
  } finally {
    commentSyncRunning = false;
    button.disabled = false;
  }
}


function renderComments() {
  const el = document.getElementById("comments-list");
  document.getElementById("comments-prev-page").disabled = commentPage <= 1;
  document.getElementById("comments-next-page").disabled = !hasMoreComments;
  document.getElementById("comments-page-label").textContent = "Page " + commentPage;
  el.innerHTML = state.comments.length
    ? state.comments
        .map(
          (c) => `
        <article class="card">
          <div class="meta-row">
            <span class="status-tag">${esc(c.channel_slug)}</span>
            <span class="status-tag">${esc(c.platform)}</span>
            ${c.promoted_to_sprint ? `<span class="status-tag status-ok">Saved as video idea</span>` : ""}
          </div>
          ${commentVideoLink(c)}
          <p><strong>${esc(c.author)}:</strong> ${esc(c.text)}</p>
          <div class="form-row">
            ${!c.promoted_to_sprint ? `<button type="button" class="btn btn-secondary promote-cmt-btn" data-id="${c.id}">Save as video idea</button>` : ""}
            <button type="button" class="btn btn-secondary review-cmt-btn" data-id="${c.id}" data-reviewed="${c.reviewed_at ? "1" : "0"}">${c.reviewed_at ? "Mark as needing review" : "Mark reviewed"}</button>
            <input type="text" class="text-input grow comment-draft-input" data-id="${c.id}" id="reply-txt-${c.id}" value="${esc(unsavedCommentDrafts.get(String(c.id)) ?? c.reply_text ?? "")}" placeholder="Draft reply..." />
            <button type="button" class="btn btn-primary reply-cmt-btn" data-id="${c.id}">Save Reply Draft</button>
          </div>
        </article>`
        )
        .join("")
    : `<article class="card"><p class="panel-desc">${commentFilters.channel || commentFilters.review !== "all" ? "No comments match these filters." : "No comments are in the inbox yet."}</p></article>`;

  el.querySelectorAll(".comment-draft-input").forEach(input => {
    input.addEventListener("input", () => unsavedCommentDrafts.set(input.dataset.id, input.value));
  });
  el.querySelectorAll(".review-cmt-btn").forEach(button => {
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        const reviewed = button.dataset.reviewed !== "1";
        await api(`/api/comments/${button.dataset.id}/review`, { method: "PATCH", body: { reviewed } });
        await reloadCommentInbox();
        toast(reviewed ? "Marked as reviewed" : "Moved back to Needs review");
      } catch (err) {
        toast(err.message);
      } finally {
        button.disabled = false;
      }
    });
  });

  el.querySelectorAll(".promote-cmt-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/comments/${b.dataset.id}/promote`, { method: "POST" });
      toast("Saved as video idea");
      await refreshAll();
    });
  });
  el.querySelectorAll(".reply-cmt-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const txt = document.getElementById(`reply-txt-${b.dataset.id}`).value.trim();
      if (!txt) return;
      await api(`/api/comments/${b.dataset.id}/reply`, { method: "POST", body: { reply_text: txt } });
      unsavedCommentDrafts.delete(b.dataset.id);
      toast("Draft saved locally; nothing posted");
      await refreshAll();
    });
  });
}

const ytSummaries = new Map();
const ytVideos = new Map();
const ytBusy = new Set();
const ytCount = new Intl.NumberFormat();
let loadingYouTubeSummaries = false;

function youtubeCount(value) {
  return value == null ? "Unavailable" : ytCount.format(BigInt(value));
}

function paintYouTubeStats(section) {
  const slug = section.dataset.slug;
  const summary = ytSummaries.get(slug);
  const result = summary?.data;
  const summaryBox = section.querySelector(".yt-summary");
  const listBox = section.querySelector(".yt-videos");
  const videosButton = section.querySelector(".yt-video-btn");
  if (result?.status === "ok") {
    summaryBox.innerHTML = `<dl class="yt-metrics">
      <div><dt>Subscribers</dt><dd title="YouTube rounds subscriber counts to three significant figures">${result.subscribers_hidden ? "Hidden" : youtubeCount(result.subscribers)}</dd></div>
      <div><dt>Public uploads</dt><dd>${youtubeCount(result.uploads)}</dd></div>
      <div><dt>Channel views</dt><dd>${youtubeCount(result.views)}</dd></div>
    </dl>`;
  } else {
    const status = {
      connect_required: "Connect a YouTube channel to load stats.",
      channel_not_configured: "No YouTube channel is configured.",
      channel_not_found: "YouTube couldn’t find this channel.",
      youtube_unavailable: "YouTube stats are temporarily unavailable.",
    };
    summaryBox.textContent = summary?.error || status[result?.status] || (ytBusy.has(slug) ? "Loading stats…" : "Stats load when you open Channels.");
  }
  videosButton.hidden = result?.status !== "ok";
  const videos = ytVideos.get(slug);
  videosButton.setAttribute("aria-expanded", String(Boolean(videos?.open)));
  videosButton.textContent = videos?.open ? "Hide recent videos" : "Show recent videos";
  listBox.hidden = !videos?.open;
  if (!videos?.open) return;
  if (videos.pending) {
    listBox.textContent = "Loading recent videos…";
  } else if (videos.error) {
    listBox.textContent = videos.error;
  } else if (!videos.rows?.length) {
    listBox.textContent = "No recent public uploads found.";
  } else {
    listBox.innerHTML = `<ul>${videos.rows.map(video => `<li>
      <a href="https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}" target="_blank" rel="noopener noreferrer">${esc(video.title)}</a>
      <span>${youtubeCount(video.views)}${video.views == null ? "" : " views"}</span>
    </li>`).join("")}</ul>`;
  }
}

function repaintYouTubeStats(slug) {
  document.querySelectorAll(".yt-channel-stats").forEach(section => {
    if (section.dataset.slug === slug) paintYouTubeStats(section);
  });
}

async function loadYouTubeSummaries() {
  if (loadingYouTubeSummaries || !state.channels.length) return;
  const pending = state.channels.map(channel => channel.slug)
    .filter(slug => !ytSummaries.has(slug) || ytSummaries.get(slug).until <= Date.now());
  if (!pending.length) return;
  loadingYouTubeSummaries = true;
  try {
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
      while (pending.length) {
        const slug = pending.shift();
        ytBusy.add(slug);
        repaintYouTubeStats(slug);
        try {
          const data = await api(`/api/channels/${encodeURIComponent(slug)}/youtube-stats`);
          ytSummaries.set(slug, { data, until: Date.now() + (data.status === "ok" ? 600000 : 30000) });
        } catch (err) {
          ytSummaries.set(slug, { error: err.message || "Stats unavailable.", until: Date.now() + 30000 });
        } finally {
          ytBusy.delete(slug);
          repaintYouTubeStats(slug);
        }
      }
    }));
  } finally {
    loadingYouTubeSummaries = false;
    orderChannelCards();
  }
}

async function toggleRecentYouTubeVideos(slug) {
  const current = ytVideos.get(slug);
  if (current?.open) {
    current.open = false;
    repaintYouTubeStats(slug);
    return;
  }
  if (current && (current.pending || current.until > Date.now())) {
    current.open = true;
    repaintYouTubeStats(slug);
    return;
  }
  const entry = { open: true, pending: true, until: 0 };
  ytVideos.set(slug, entry);
  repaintYouTubeStats(slug);
  try {
    const data = await api(`/api/channels/${encodeURIComponent(slug)}/youtube-stats?videos=1`);
    if (data.status !== "ok" || data.videos_unavailable) throw new Error("Recent videos are temporarily unavailable.");
    entry.rows = data.videos;
    entry.until = Date.now() + 600000;
  } catch (err) {
    entry.error = err.message || "Recent videos unavailable.";
  } finally {
    entry.pending = false;
    repaintYouTubeStats(slug);
  }
}


function orderChannelCards() {
  const grid = document.getElementById("channels-grid");
  const sort = document.getElementById("channels-sort").value;
  const names = new Map(state.channels.map(c => [c.slug, c.brand_name]));
  const subscriberCount = slug => {
    const count = ytSummaries.get(slug)?.data?.subscribers;
    return count == null ? -1n : BigInt(count);
  };
  const cards = Array.from(grid.children);
  const key = card => card.querySelector(".yt-channel-stats")?.dataset.slug;
  cards.sort((a, b) => {
    const aSlug = key(a), bSlug = key(b);
    if (sort === "subscribers") {
      const x = subscriberCount(aSlug), y = subscriberCount(bSlug);
      if (x !== y) return x > y ? -1 : 1;
    }
    return (names.get(aSlug) || "").localeCompare(names.get(bSlug) || "");
  });
  if (cards.some((card, pos) => grid.children[pos] !== card)) for (const card of cards) grid.append(card);
}
function renderChannels() {
  const grid = document.getElementById("channels-grid");
  grid.innerHTML = state.channels
    .map((c) => {
      const cfg = c.config || {};
      const youtubeToken = (c.tokens || []).find(token => token.provider === "youtube" && token.channel_slug === c.slug);
      const mismatch = Boolean(cfg.youtube_channel_id && youtubeToken?.remote_account_id && cfg.youtube_channel_id !== youtubeToken.remote_account_id);
      const needsAttention = mismatch || !youtubeToken?.remote_account_id || youtubeToken?.status !== "connected";
      const slots = (cfg.short_slots_utc || []).join(", ");
      const lfSlots = (cfg.longform_slots_utc || []).join(", ");
      const tokenChips = (c.destinations || [])
        .map((t) => {
          const cls = t.status === "connected" ? "status-ok" : t.status === "manual" ? "" : "status-warn";
          const idTag = t.remote_account_id ? ` [${t.remote_account_id}]` : "";
          const label = { not_connected: "not connected", manual: "manual upload", expiring_soon: "expiring soon", connected: "connected", configured_unverified: "configured, not verified", configuration_missing: "server configuration missing" }[t.status] || t.status;
          return `<span class="status-tag ${cls}"${t.detail ? ` title="${esc(t.detail)}"` : ""}>${esc(t.platform)}: ${esc(label)}${esc(idTag)}${t.shared ? " (shared)" : ""}</span>`;
        })
        .join("");

      return `
      <article class="card">
        <div class="meta-row">
          <strong>${esc(c.brand_name)}</strong>
          <span class="status-tag">${esc(c.youtube_handle)}</span>
          <span class="status-tag">${esc(c.language)}</span>
        </div>
        <p class="panel-desc">${esc(cfg.audience_region || "")} · Verified: <strong>${c.verified_published_count}/${c.human_verify_first_n}</strong></p>
        <p class="panel-desc">Shorts UTC: <code>${esc(slots || "—")}</code> · Long UTC: <code>${esc(lfSlots || "—")}</code></p>
        <div class="meta-row" style="margin-top:8px;">${tokenChips}</div>
        <p class="panel-desc">${mismatch ? "YouTube connection does not match this channel." : needsAttention ? "YouTube posting connection needs attention. Public statistics may still show." : "YouTube account connected. Public statistics do not confirm posting permissions."}</p>
        <section class="yt-channel-stats" data-slug="${esc(c.slug)}" aria-label="YouTube statistics">
          <div class="yt-summary panel-desc" aria-live="polite"></div>
          <button type="button" class="btn btn-secondary yt-video-btn" aria-expanded="false" hidden>Show recent videos</button>
          <div class="yt-videos panel-desc" hidden></div>
        </section>

        <button type="button" class="btn btn-secondary ch-youtube" data-slug="${esc(c.slug)}">Connect YouTube</button>
        <div class="form-row">
          <label>Approval Mode
            <select class="select-input ch-mode" data-slug="${esc(c.slug)}">
              <option value="ramp" ${c.approval_mode === "ramp" ? "selected" : ""}>Verify First N (Ramp)</option>
              <option value="manual" ${c.approval_mode === "manual" ? "selected" : ""}>Always Manual</option>
              <option value="auto" ${c.approval_mode === "auto" ? "selected" : ""}>Auto-Schedule</option>
            </select>
          </label>
          <label>Verify N
            <input type="number" min="0" max="50" class="text-input ch-n" style="width:74px;" data-slug="${esc(c.slug)}" value="${c.human_verify_first_n}" />
          </label>
          <button type="button" class="btn ${c.paused ? "btn-primary" : "btn-secondary"} ch-pause" data-slug="${esc(c.slug)}" data-paused="${c.paused ? "1" : "0"}">
            ${c.paused ? "Unpause" : "Pause"}
          </button>
        </div>
      </article>`;
    })
    .join("");

  grid.querySelectorAll(".yt-channel-stats").forEach(section => {
    paintYouTubeStats(section);
    section.querySelector(".yt-video-btn").addEventListener("click", () => void toggleRecentYouTubeVideos(section.dataset.slug));
  });
  orderChannelCards();
  document.getElementById("channels-sort").onchange = orderChannelCards;
  if (document.getElementById("panel-channels")?.classList.contains("active")) void loadYouTubeSummaries();
  grid.querySelectorAll(".ch-youtube").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const result = await api(`/api/oauth/google/url?channel_slug=${encodeURIComponent(btn.dataset.slug)}`);
        window.location.assign(result.url);
      } catch (err) {
        toast(err.message);
      }
    });
  });
  grid.querySelectorAll(".ch-mode").forEach((sel) => {
    sel.addEventListener("change", async () => {
      await api(`/api/channels/${sel.dataset.slug}`, { method: "PATCH", body: { approval_mode: sel.value } });
      toast("Channel approval mode updated");
      await refreshAll();
    });
  });
  grid.querySelectorAll(".ch-n").forEach((inp) => {
    inp.addEventListener("change", async () => {
      await api(`/api/channels/${inp.dataset.slug}`, { method: "PATCH", body: { human_verify_first_n: Number(inp.value) } });
      toast("Verify-First-N updated");
      await refreshAll();
    });
  });
  grid.querySelectorAll(".ch-pause").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const next = btn.dataset.paused !== "1";
      await api(`/api/channels/${btn.dataset.slug}`, { method: "PATCH", body: { paused: next } });
      toast(next ? "Channel paused" : "Channel resumed");
      await refreshAll();
    });
  });
}

function populateSelects() {
  updateChannelFilter("filter-job-channel");
  updateChannelFilter("filter-calendar-channel");
  const opts = state.channels.map((c) => `<option value="${esc(c.slug)}">${esc(c.brand_name)} (${esc(c.language)})</option>`).join("");
  for (const id of ["sg-channel", "trend-channel", "native-yt-channel", "studio-upload-channel"]) {
    const sel = document.getElementById(id);
    const prev = sel.value;
    sel.innerHTML = (id === "native-yt-channel" ? '<option value="">All channels</option>' : id === "studio-upload-channel" ? '<option value="">Choose a channel</option>' : "") + opts;
    if (prev) sel.value = prev;
  }
}

let refreshVersion = 0;
let lastFullRefresh = null;

async function refreshAll() {
  const version = ++refreshVersion;
  const commentViewUrl = commentInboxUrl();
  const overview = document.getElementById("studio-refresh-status");
  const refresh = document.getElementById("studio-refresh-btn");
  const failed = [];
  const parts = [
    ["System status", "/api/health", value => state.health = value],
    ["Channels", "/api/channels", value => state.channels = value.channels || []],
    ["Review queue", "/api/jobs", value => state.jobs = value],
    ["Schedule", "/api/calendar", value => state.calendar = value],
    ["Experiments", "/api/experiments", value => state.experiments = value],
    ["Growth", "/api/growth", value => state.growth = value],
    ["Polls", "/api/polls", value => state.polls = value],
    ["TikTok", "/api/tiktok/queue", value => state.tiktok = value],
    ["Comments", commentViewUrl, value => { if (commentViewUrl === commentInboxUrl()) acceptCommentPage(value); }],
    ["Video ideas", "/api/trends", value => state.trends = value],
    ["Storage", "/api/storage/r2-cleanup/status", value => state.r2Status = value],
  ];
  refresh.disabled = true;
  overview.textContent = "Refreshing Studio…";
  try {
    const results = await Promise.allSettled(parts.map(([, url]) =>
      api(url, { cache: "no-store", signal: AbortSignal.timeout(12000) })));
    if (version !== refreshVersion) return;
    if (results.some(result => result.status === "rejected" && /Studio locked/.test(result.reason?.message || ""))) {
      overview.textContent = "Unlock Studio to load your data.";
      throw new Error("Studio locked - enter your Studio key");
    }
    results.forEach((result, i) => {
      if (result.status === "fulfilled") parts[i][2](result.value);
      else failed.push(parts[i][0]);
    });

    if (!failed.length) lastFullRefresh = new Date();
    const last = lastFullRefresh ? lastFullRefresh.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;
    overview.textContent = failed.length
      ? `Couldn't refresh: ${failed.join(", ")}. ${last ? "Last complete refresh " + last + "." : "Some data may be unavailable."}`
      : "Updated " + last + ". No publishing actions run.";
    overview.classList.toggle("refresh-warning", Boolean(failed.length));
    if (failed.includes("System status") && !state.health) document.getElementById("dry-run-badge").textContent = "Status unavailable";

    renderTopStatus();
    renderR2Quota();
    populateSelects();
    populateCommentChannels();
    renderJobs();
    renderCalendar();
    if (document.getElementById("panel-calendar")?.classList.contains("active")) void loadNativeYouTubeSchedule();
    renderGrowth();
    renderPollsAndTikTok();
    renderComments();
    renderChannels();
    if (document.getElementById("panel-comments")?.classList.contains("active") && !commentAutoSyncAttempted) void syncYouTubeComments();

    if (!autoR2ScanAttempted && state.r2Status?.r2_configured && !state.r2Status?.last_report?.plan?.r2_live_listed) {
      autoR2ScanAttempted = true;
      void refreshLiveR2Quota({ silent: true });
    }
  } finally {
    if (version === refreshVersion) refresh.disabled = false;
  }
}


document.addEventListener("DOMContentLoaded", () => {
  setupTabs();
  const tab = window.location.hash.slice(1);
  if (["review","calendar","growth","polls","comments","channels"].includes(tab)) document.getElementById("tab-" + tab)?.click();
    const filters = ["filter-calendar-channel","filter-calendar-state","filter-calendar-timezone"];
    filters.forEach(id => document.getElementById(id).addEventListener("change", renderCalendar));
    document.getElementById("filter-calendar-search").addEventListener("input", renderCalendar);
    document.getElementById("filter-job-channel").addEventListener("change", renderJobs);
    document.getElementById("filter-job-search").addEventListener("input", renderJobs);
    document.getElementById("studio-refresh-btn").addEventListener("click", () => void refreshAll().catch(err => toast(err.message)));

  for (const [id, key] of [["comments-channel-filter", "channel"], ["comments-review-filter", "review"]]) {
    document.getElementById(id)?.addEventListener("change", event => {
      commentFilters[key] = event.target.value;
      commentPage = 1;
      void reloadCommentInbox().catch(err => toast(err.message));
    });
  }

  for (const [id, delta] of [["comments-prev-page", -1], ["comments-next-page", 1]]) {
    document.getElementById(id).addEventListener("click", async () => {
      const initial = commentPage;
      commentPage += delta;
      try { await reloadCommentInbox(); }
      catch (err) { commentPage = initial; renderComments(); toast(err.message); }
    });
  }
  document.getElementById("growth-collect-btn").addEventListener("click", async (event) => {
    const btn = event.currentTarget;
    const status = document.getElementById("growth-collect-status");
    btn.disabled = true;
    status.textContent = "Checking YouTube for videos at their measurement milestones.";
    try {
      const result = await api("/api/analytics/collect-youtube", { method: "POST" });
      [state.growth, state.experiments] = await Promise.all([api("/api/growth"), api("/api/experiments")]);
      btn.disabled = false;
      renderGrowth();
      if (result.cached && !result.report) status.textContent = "A check is already running. Refresh Studio in a minute.";
    } catch (err) { status.textContent = err.message || "Could not check YouTube."; }
    finally { btn.disabled = false; }
  });
  setupNativeYouTubeSchedule();
  document.getElementById("comments-sync-btn")?.addEventListener("click", () => void syncYouTubeComments());
  document.getElementById("modal-close").addEventListener("click", () => document.getElementById("sheet-modal").close());
  document.getElementById("filter-job-status").addEventListener("change", renderJobs);
  document.getElementById("r2-refresh-btn")?.addEventListener("click", () => {
    void refreshLiveR2Quota({ silent: false });
  });

  document.getElementById("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("studio-secret-input");
    const secret = input.value.trim();
    if (!secret) return;
    setStudioSecret(secret);
    input.value = "";
    document.getElementById("auth-modal").close();
    try {
      await refreshAll();
      toast("Studio unlocked");
    } catch (err) {
      toast(err.message);
    }
  });

  document.getElementById("lock-studio-btn").addEventListener("click", () => {
    setStudioSecret("");
    openAuthModal();
    toast("Studio locked");
  });

  document.getElementById("global-pause-btn").addEventListener("click", async () => {
    if (!state.health) return;
    const next = !state.health.global_pause;
    if (!next && !window.confirm("Resume publishing? Due posts may go live on the next worker run.")) return;
    await api("/api/settings/pause", { method: "POST", body: { paused: next } });
    toast(next ? "Global pause enabled" : "Publishing resumed");
    await refreshAll();
  });

  document.getElementById("worker-tick-btn").addEventListener("click", async () => {
    if (!state.health || !window.confirm("Run the publishing worker now? Due posts may go live unless publishing is paused or in dry-run mode.")) return;
    const res = await api("/api/worker/tick", { method: "POST" });
    toast(res.previewDueCount != null ? `Dry run: ${res.previewDueCount} due. Nothing published or moved.` : `Worker finished: ${res.publishedCount} published, ${res.rescheduledAntiBurst} rescheduled.`);
    await refreshAll();
  });

  document.getElementById("oauth-check-btn").addEventListener("click", async () => {
    const res = await api("/api/oauth/check", { method: "POST" });
    toast(`OAuth checked: ${res.checked}, refreshed: ${res.refreshed.length}, alerts: ${res.expiringSoon.length}`);
    await refreshAll();
  });

  document.getElementById("meta-inspect-btn").addEventListener("click", async () => {
    const inp = document.getElementById("meta-token-input");
    const box = document.getElementById("meta-connect-result");
    const token = inp.value.trim();
    if (!token) {
      toast("Paste a Meta User Access Token first");
      return;
    }
    try {
      const res = await api("/api/oauth/meta/inspect", { method: "POST", body: { access_token: token } });
      box.hidden = false;
      box.textContent = JSON.stringify(res, null, 2);
      toast(`Meta verified: ${res.mapped_facebook.filter((m) => m.matched).length} Pages, ${res.mapped_instagram.filter((m) => m.matched).length} IG`);
    } catch (err) {
      box.hidden = false;
      box.textContent = err.message;
      toast(err.message);
    }
  });

  document.getElementById("meta-connect-btn").addEventListener("click", async () => {
    const inp = document.getElementById("meta-token-input");
    const box = document.getElementById("meta-connect-result");
    const token = inp.value.trim();
    if (!token) {
      toast("Paste a Meta User Access Token first");
      return;
    }
    try {
      const res = await api("/api/oauth/meta/connect", { method: "POST", body: { access_token: token, confirm: true } });
      inp.value = "";
      box.hidden = false;
      box.textContent = JSON.stringify(res, null, 2);
      toast(`Encrypted & saved ${res.connected.length} Meta connection(s)`);
      await refreshAll();
    } catch (err) {
      box.hidden = false;
      box.textContent = err.message;
      toast(err.message);
    }
  });

  document.getElementById("threads-inspect-btn").addEventListener("click", async () => {
    const inp = document.getElementById("threads-token-input");
    const box = document.getElementById("threads-connect-result");
    const token = inp.value.trim();
    if (!token) {
      toast("Paste a Threads Access Token first");
      return;
    }
    try {
      const res = await api("/api/oauth/threads/connect", {
        method: "POST",
        body: { access_token: token, verify_only: true, expected_username: "curio3dlab" },
      });
      box.hidden = false;
      box.textContent = JSON.stringify(res, null, 2);
      toast(`Threads verified: ${res.remote_account_name} (${res.remote_account_id})`);
    } catch (err) {
      box.hidden = false;
      box.textContent = err.message;
      toast(err.message);
    }
  });

  document.getElementById("threads-connect-btn").addEventListener("click", async () => {
    const inp = document.getElementById("threads-token-input");
    const box = document.getElementById("threads-connect-result");
    const token = inp.value.trim();
    if (!token) {
      toast("Paste a Threads Access Token first");
      return;
    }
    try {
      const res = await api("/api/oauth/threads/connect", {
        method: "POST",
        body: { access_token: token, verify_only: false, expected_username: "curio3dlab" },
      });
      inp.value = "";
      box.hidden = false;
      box.textContent = JSON.stringify(res, null, 2);
      toast(`Encrypted & saved Threads (${res.remote_account_id})`);
      await refreshAll();
    } catch (err) {
      box.hidden = false;
      box.textContent = err.message;
      toast(err.message);
    }
  });

  document.getElementById("bluesky-connect-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const inp = document.getElementById("bluesky-password-input");
    const status = document.getElementById("bluesky-connect-result");
    const button = event.currentTarget.querySelector("button");
    if (button.disabled || !inp.value.trim()) return;
    button.disabled = true;
    const appPassword = inp.value.trim();
    inp.value = "";
    status.textContent = "Checking the shared account. No post will be sent.";
    try {
      const res = await api("/api/oauth/bluesky/connect", { method: "POST", body: { app_password: appPassword } });
      status.textContent = `Connected @${res.handle}. No post was sent.`;
      void refreshAll().catch(() => {});
    } catch (err) {
      status.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById("sg-find-btn").addEventListener("click", async () => {
    const slug = document.getElementById("sg-channel").value;
    const fmt = document.getElementById("sg-format").value;
    const lang = document.getElementById("sg-lang").value;
    const title = document.getElementById("sg-title").value || "Curiosity preview question?";
    const res = await api(`/api/calendar/next-slot?channel_slug=${encodeURIComponent(slug)}&format=${fmt}&language=${encodeURIComponent(lang)}&title=${encodeURIComponent(title)}`);
    document.getElementById("sg-at").value = res.next_slot_utc.slice(0, 16);
    const box = document.getElementById("sg-result");
    box.hidden = false;
    box.textContent = `Next legal slot: ${res.next_slot_utc}`;
  });

  document.getElementById("sg-check-btn").addEventListener("click", async () => {
    const atVal = document.getElementById("sg-at").value;
    const box = document.getElementById("sg-result");
    if (!atVal) {
      box.hidden = false;
      box.textContent = "Pick or find a slot time first.";
      return;
    }
    const res = await api("/api/calendar/validate", {
      method: "POST",
      body: {
        channel_slug: document.getElementById("sg-channel").value,
        format: document.getElementById("sg-format").value,
        language: document.getElementById("sg-lang").value,
        title: document.getElementById("sg-title").value || "Untitled?",
        publish_at: new Date(atVal + "Z").toISOString(),
      },
    });
    box.hidden = false;
    box.textContent = res.ok
      ? `VALID SLOT${res.warnings.length ? " (Warnings: " + res.warnings.join("; ") + ")" : ""}`
      : `BLOCKED: ${res.errors.join("; ")}`;
  });

  document.getElementById("trend-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await api("/api/trends", {
      method: "POST",
      body: {
        channel_slug: document.getElementById("trend-channel").value,
        language: state.channels.find(c => c.slug === document.getElementById("trend-channel").value)?.language || "es-419",
        idea: document.getElementById("trend-idea").value,
        source_note: document.getElementById("trend-source").value || "Owner",
      },
    });
    document.getElementById("trend-idea").value = "";
    toast("Added idea to Sprint Queue");
    await refreshAll();
  });

  refreshAll().catch((err) => toast(err.message));
});
