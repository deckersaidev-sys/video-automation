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
};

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
  if (opts.body && typeof opts.body !== "string") {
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

function setupTabs() {
  const tabs = document.querySelectorAll(".nav-tab");
  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      tabs.forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => {
        p.classList.toggle("active", p.id === `panel-${target}`);
      });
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

function renderJobs() {
  const filter = document.getElementById("filter-job-status").value;
  const list = document.getElementById("jobs-list");
  const filtered = filter ? state.jobs.filter((j) => j.status === filter) : state.jobs;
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
  if (state.calendar.length === 0) {
    wrap.innerHTML = `<p style="padding:16px;" class="panel-desc">No scheduled posts yet.</p>`;
    return;
  }
  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Publish (UTC)</th>
          <th>Channel</th>
          <th>Platform</th>
          <th>Format</th>
          <th>Title</th>
          <th>State / Live Link</th>
        </tr>
      </thead>
      <tbody>
        ${state.calendar
          .map(
            (row) => `
          <tr>
            <td><code>${esc(row.publish_at.slice(0, 16).replace("T", " "))}Z</code></td>
            <td>${esc(row.brand_name)}</td>
            <td><span class="status-tag">${esc(row.platform)}</span></td>
            <td>${row.format === "long" ? "16:9 Long" : "9:16 Short"}</td>
            <td>${esc(row.title)}</td>
            <td>
              <span class="status-tag ${row.state === "published" ? "status-ok" : row.state === "failed" ? "status-bad" : "status-warn"}">${esc(row.state)}</span>
              ${row.live_url ? ` <a href="${esc(row.live_url)}" target="_blank" rel="noopener">View</a>` : ""}
              ${row.error_message ? `<div style="color:var(--red);font-size:0.78rem;">${esc(row.error_message)}</div>` : ""}
            </td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
}

function renderGrowth() {
  const expEl = document.getElementById("experiments-list");
  const exps = state.experiments?.experiments || [];
  expEl.innerHTML = exps
    .map((e) => {
      const armHtml = Object.entries(e.stats || {})
        .map(
          ([k, st]) =>
            `<div class="notice-box"><strong>Arm ${esc(k)}</strong> (${esc(st.label)}) — Tagged: ${st.total_tagged}, 48h Measured: ${st.measured_48h}, Median Views: ${st.median_views_48h ?? "—"}, Subs/1K: ${st.median_subs_per_1k ?? "—"}</div>`
        )
        .join("");
      return `<div><strong>${esc(e.id)}</strong> · ${esc(e.channel_slug)} (${esc(e.variable)}) <span class="status-tag">${esc(e.recommendation)}</span>${armHtml}</div>`;
    })
    .join("");

  const colEl = document.getElementById("collabs-list");
  const collabs = state.growth?.collab_alerts || [];
  colEl.innerHTML = collabs.length
    ? collabs
        .map(
          (c) => `
        <div class="notice-box">
          <strong>${esc(c.source_channel_slug)}</strong> beat median (${c.views_24h} vs ${c.channel_median_24h}) &rarr; Invite <strong>${esc(c.target_channel_slug)}</strong> on <code>${esc(c.content_id)}</code>
          <div class="btn-group" style="margin-top:6px;">
            <span class="status-tag">${esc(c.status)}</span>
            ${c.status === "pending" ? `<button type="button" class="btn btn-secondary collab-done-btn" data-id="${c.id}">Mark Done</button>` : ""}
          </div>
        </div>`
        )
        .join("")
    : `<p class="panel-desc">No pending collaboration alerts yet. Sync 24h metrics to trigger matches.</p>`;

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
  trendsWrap.innerHTML = `
    <table>
      <thead><tr><th>Channel</th><th>Series</th><th>Idea</th><th>Status</th><th>Source</th></tr></thead>
      <tbody>
        ${state.trends
          .slice(0, 40)
          .map(
            (t) => `
          <tr>
            <td>${esc(t.channel_slug)}</td>
            <td>${esc(t.series)}</td>
            <td>${esc(t.idea)}</td>
            <td><span class="status-tag ${t.status === "done" || t.status === "approved" ? "status-ok" : ""}">${esc(t.status)}</span></td>
            <td>${esc(t.source_note)}</td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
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
            ${p.threads_live_url ? `<span class="status-tag status-ok">Threads Live</span>` : ""}
            ${p.youtube_marked_posted ? `<span class="status-tag status-ok">YT Community Posted</span>` : ""}
          </div>
          <strong>${esc(p.question)}</strong>
          <div class="poll-cards-grid">
            ${(p.card_image_urls || []).map((u) => `<img src="${esc(u)}" alt="Poll option card" />`).join("")}
          </div>
          <div class="btn-group">
            <button type="button" class="btn btn-secondary copy-poll-btn" data-copy="${esc(p.youtube_community_copy)}">Copy YT Poll Text</button>
            <button type="button" class="btn btn-primary threads-poll-btn" data-id="${p.id}">Publish to Threads Polls</button>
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
        const res = await api(`/api/polls/${b.dataset.id}/publish-threads`, { method: "POST" });
        toast(`Threads Poll published: ${res.threads_live_url}`);
        await refreshAll();
      } catch (err) {
        toast(err.message);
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

function renderComments() {
  const el = document.getElementById("comments-list");
  el.innerHTML = state.comments.length
    ? state.comments
        .map(
          (c) => `
        <article class="card">
          <div class="meta-row">
            <span class="status-tag">${esc(c.channel_slug)}</span>
            <span class="status-tag">${esc(c.platform)}</span>
            ${c.is_topic_request ? `<span class="status-tag status-warn">Topic Request</span>` : ""}
            ${c.promoted_to_sprint ? `<span class="status-tag status-ok">Added to Sprint</span>` : ""}
          </div>
          <p><strong>${esc(c.author)}:</strong> ${esc(c.text)}</p>
          <div class="form-row">
            ${!c.promoted_to_sprint ? `<button type="button" class="btn btn-secondary promote-cmt-btn" data-id="${c.id}">Promote to Sprint Queue</button>` : ""}
            <input type="text" class="text-input grow" id="reply-txt-${c.id}" value="${esc(c.reply_text || "")}" placeholder="Draft reply..." />
            <button type="button" class="btn btn-primary reply-cmt-btn" data-id="${c.id}">Save Reply</button>
          </div>
        </article>`
        )
        .join("")
    : `<article class="card"><p class="panel-desc">No comments synced yet.</p></article>`;

  el.querySelectorAll(".promote-cmt-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      await api(`/api/comments/${b.dataset.id}/promote`, { method: "POST" });
      toast("Comment promoted to Sprint Queue");
      await refreshAll();
    });
  });
  el.querySelectorAll(".reply-cmt-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const txt = document.getElementById(`reply-txt-${b.dataset.id}`).value.trim();
      if (!txt) return;
      await api(`/api/comments/${b.dataset.id}/reply`, { method: "POST", body: { reply_text: txt } });
      toast("Reply saved");
      await refreshAll();
    });
  });
}

function renderChannels() {
  const grid = document.getElementById("channels-grid");
  grid.innerHTML = state.channels
    .map((c) => {
      const cfg = c.config || {};
      const slots = (cfg.short_slots_utc || []).join(", ");
      const lfSlots = (cfg.longform_slots_utc || []).join(", ");
      const tokenChips = (c.tokens || [])
        .map((t) => {
          const cls = t.status === "connected" ? "status-ok" : t.status === "manual" ? "" : "status-warn";
          const idTag = t.remote_account_id ? ` [${t.remote_account_id}]` : "";
          return `<span class="status-tag ${cls}">${esc(t.provider)}: ${esc(t.status)}${esc(idTag)}</span>`;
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
  const opts = state.channels.map((c) => `<option value="${esc(c.slug)}">${esc(c.brand_name)} (${esc(c.language)})</option>`).join("");
  for (const id of ["sg-channel", "trend-channel"]) {
    const sel = document.getElementById(id);
    const prev = sel.value;
    sel.innerHTML = opts;
    if (prev) sel.value = prev;
  }
}

async function refreshAll() {
  const [health, chData, jobs, calendar, experiments, growth, polls, tiktok, comments, trends] = await Promise.all([
    api("/api/health"),
    api("/api/channels"),
    api("/api/jobs"),
    api("/api/calendar"),
    api("/api/experiments"),
    api("/api/growth"),
    api("/api/polls"),
    api("/api/tiktok/queue"),
    api("/api/comments"),
    api("/api/trends"),
  ]);
  state.health = health;
  state.channels = chData.channels || [];
  state.jobs = jobs;
  state.calendar = calendar;
  state.experiments = experiments;
  state.growth = growth;
  state.polls = polls;
  state.tiktok = tiktok;
  state.comments = comments;
  state.trends = trends;

  renderTopStatus();
  populateSelects();
  renderJobs();
  renderCalendar();
  renderGrowth();
  renderPollsAndTikTok();
  renderComments();
  renderChannels();
}

document.addEventListener("DOMContentLoaded", () => {
  setupTabs();
  document.getElementById("modal-close").addEventListener("click", () => document.getElementById("sheet-modal").close());
  document.getElementById("filter-job-status").addEventListener("change", renderJobs);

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
    const next = !state.health?.global_pause;
    await api("/api/settings/pause", { method: "POST", body: { paused: next } });
    toast(next ? "Global pause enabled" : "Publishing resumed");
    await refreshAll();
  });

  document.getElementById("worker-tick-btn").addEventListener("click", async () => {
    const res = await api("/api/worker/tick", { method: "POST" });
    toast(`Worker tick: published=${res.publishedCount}, rescheduled=${res.rescheduledAntiBurst}`);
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
