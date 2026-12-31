// ======= CONFIGURE THESE TWO VALUES AFTER DEPLOYING THE WORKER =======
const API_BASE = "https://video-gallery-api.kobihemed.workers.dev";

// SHA-256 hash of "kobiadmin"
const TRIGGER_HASH = "0c81d72d645b6f16b0c724269b7a3ae14105fb382826351a037e50a5037e3155";
// =======================================================================

const DEFAULT_SETTINGS = {
  pageTitle: "Video Gallery",
  columns: 4,
  gap: 20,
  cellHeight: "auto",
  padding: 0,
  pageBg: "#0b0d12",
  headerColor: "#f3f4f6",
  bgColor: "#131720",
  cardTextColor: "#f3f4f6",
  accentColor: "#3b82f6",
  borderWidth: 1,
  borderColor: "#232938",
  badgeBg: "#090b10",
  badgeText: "#ffffff",
  driveRootFolderId: ""
};

const THEME_PRESETS = {
  midnight: {
    pageBg: "#0b0d12",
    headerColor: "#f3f4f6",
    bgColor: "#131720",
    cardTextColor: "#f3f4f6",
    accentColor: "#3b82f6",
    borderWidth: 1,
    borderColor: "#232938",
    badgeBg: "#090b10",
    badgeText: "#ffffff"
  },
  ocean: {
    pageBg: "#07111d",
    headerColor: "#e2f1ff",
    bgColor: "#0e1c2f",
    cardTextColor: "#e2f1ff",
    accentColor: "#06b6d4",
    borderWidth: 1,
    borderColor: "#1b3352",
    badgeBg: "#050d17",
    badgeText: "#e0f2fe"
  },
  cinema: {
    pageBg: "#120e0d",
    headerColor: "#f5efe6",
    bgColor: "#1d1715",
    cardTextColor: "#f5efe6",
    accentColor: "#f59e0b",
    borderWidth: 1,
    borderColor: "#332824",
    badgeBg: "#0d0908",
    badgeText: "#fef3c7"
  },
  light: {
    pageBg: "#f4f6fb",
    headerColor: "#0f172a",
    bgColor: "#ffffff",
    cardTextColor: "#0f172a",
    accentColor: "#2563eb",
    borderWidth: 1,
    borderColor: "#e2e8f0",
    badgeBg: "#0f172a",
    badgeText: "#ffffff"
  }
};

// Chunk size for Google Drive Resumable Uploads (must be multiple of 256 KB; 8 MB is ideal for Workers)
const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;

let adminToken = sessionStorage.getItem("vg_admin_token") || null;
let currentVideos = [];
let sections = [{ id: "default", title: "All Videos" }];
let gridSettings = { ...DEFAULT_SETTINGS };
let analyticsCache = { totalPlays: 0, playCounts: {} };

let currentActiveVideoIndex = -1;
let activeSectionFilter = "all";
let collapsedSections = new Set();
let isListView = false;
let currentWatchVideo = null;

// ================= UTILITIES =================

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hashBuffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(8px)";
    toast.style.transition = "all 0.2s ease";
    setTimeout(() => toast.remove(), 220);
  }, 2800);
}

async function copyToClipboard(text, successMsg = "Copied to clipboard!") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "success");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(successMsg, "success");
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function formatDurationSeconds(sec) {
  const total = Math.floor(Number(sec) || 0);
  if (total <= 0) return "";
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

function extractYouTubeId(url) {
  if (!url) return null;
  const m = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|v\/|shorts\/))([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

function extractStreamableId(url) {
  if (!url) return null;
  const m = url.match(/streamable\.com\/(?:e\/)?([a-zA-Z0-9]+)/);
  return m ? m[1] : null;
}

function extractDriveFileId(url) {
  if (!url) return null;
  const patterns = [
    /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/uc\?[^#]*id=([a-zA-Z0-9_-]{10,})/,
    /^gdrive:([a-zA-Z0-9_-]{10,})$/
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function getVideoSource(video) {
  if (video.source) return video.source;
  if (video.driveFileId || extractDriveFileId(video.url)) return "gdrive";
  if (extractYouTubeId(video.url)) return "youtube";
  if (extractStreamableId(video.url)) return "streamable";
  return "direct";
}

function getSourceLabel(source) {
  if (source === "gdrive") return "Drive";
  if (source === "youtube") return "YouTube";
  if (source === "streamable") return "Streamable";
  return "MP4";
}

function getShortCode(video) {
  return video.shortCode || (video.id ? video.id.slice(0, 8) : "");
}

function getBaseSiteUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

function getWatchUrl(video) {
  return `${getBaseSiteUrl()}?v=${encodeURIComponent(getShortCode(video))}`;
}

function getEmbedPageUrl(video) {
  return `${getBaseSiteUrl()}?embed=${encodeURIComponent(getShortCode(video))}`;
}

function getEmbedSnippet(video) {
  const src = getEmbedPageUrl(video);
  const title = (video.title || "Video").replace(/"/g, "&quot;");
  return `<div style="position:relative;padding-bottom:56.25%;height:0;overflow:hidden;border-radius:12px;"><iframe src="${src}" title="${title}" style="position:absolute;top:0;left:0;width:100%;height:100%;border:0;" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe></div>`;
}

function getVideoThumbnail(video) {
  if (video.thumbnail) return video.thumbnail;
  const ytId = extractYouTubeId(video.url);
  if (ytId) return `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
  if (getVideoSource(video) === "gdrive") {
    return `${API_BASE}/thumb/${encodeURIComponent(video.id)}`;
  }
  return "";
}

function getPlaybackSource(video) {
  const source = getVideoSource(video);
  let rawUrl = video.url || "";

  if (rawUrl.includes("github.com/") && rawUrl.includes("/blob/")) {
    rawUrl = rawUrl.replace("github.com", "raw.githubusercontent.com").replace("/blob/", "/");
  }

  const ytId = extractYouTubeId(rawUrl);
  if (ytId) {
    return { type: "iframe", url: `https://www.youtube-nocookie.com/embed/${ytId}?autoplay=1&rel=0` };
  }

  const streamableId = extractStreamableId(rawUrl);
  if (streamableId) {
    return { type: "iframe", url: `https://streamable.com/e/${streamableId}?autoplay=1` };
  }

  if (source === "gdrive" || !rawUrl.startsWith("http")) {
    return {
      type: "video",
      url: `${API_BASE}/stream/${encodeURIComponent(video.id)}`,
      downloadable: true
    };
  }

  return { type: "video", url: rawUrl, downloadable: true };
}

// ================= SECRET ADMIN TRIGGER & SHORTCUTS =================

let keyBuffer = "";
window.addEventListener("keydown", async (e) => {
  const targetTag = e.target ? e.target.tagName : "";
  const isTyping = ["INPUT", "TEXTAREA", "SELECT"].includes(targetTag);

  // Quick "/" search focus
  if (e.key === "/" && !isTyping && document.getElementById("player-modal").classList.contains("hidden") && document.getElementById("admin-modal").classList.contains("hidden")) {
    e.preventDefault();
    document.getElementById("gallery-search")?.focus();
    return;
  }

  // Player modal keyboard controls
  const playerModalOpen = !document.getElementById("player-modal").classList.contains("hidden");
  if (playerModalOpen && !isTyping) {
    const videoEl = document.getElementById("player");
    const isHtml5 = !videoEl.classList.contains("hidden");

    if (e.key === "Escape") {
      closePlayerModal();
      return;
    }
    if (e.shiftKey && e.key === "ArrowLeft") {
      if (currentActiveVideoIndex > 0) playVideoAtIndex(currentActiveVideoIndex - 1);
      return;
    }
    if (e.shiftKey && e.key === "ArrowRight") {
      if (currentActiveVideoIndex < currentVideos.length - 1) playVideoAtIndex(currentActiveVideoIndex + 1);
      return;
    }
    if (isHtml5) {
      if (e.key === " " || e.key.toLowerCase() === "k") {
        e.preventDefault();
        videoEl.paused ? videoEl.play().catch(() => {}) : videoEl.pause();
        return;
      }
      if (e.key === "ArrowRight") {
        videoEl.currentTime = Math.min(videoEl.duration || 0, videoEl.currentTime + 5);
        return;
      }
      if (e.key === "ArrowLeft") {
        videoEl.currentTime = Math.max(0, videoEl.currentTime - 5);
        return;
      }
      if (e.key.toLowerCase() === "m") {
        videoEl.muted = !videoEl.muted;
        return;
      }
      if (e.key.toLowerCase() === "f") {
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else videoEl.requestFullscreen?.().catch(() => {});
        return;
      }
    }
  }

  if (e.key === "Escape" && !document.getElementById("admin-modal").classList.contains("hidden")) {
    closeAdminModal();
    return;
  }

  if (isTyping) return;
  if (e.key.length > 1 && e.key !== "Backspace") return;

  keyBuffer = (keyBuffer + e.key.toLowerCase()).slice(-20);
  const hash = await sha256(keyBuffer);
  if (hash === TRIGGER_HASH) {
    keyBuffer = "";
    openAdminModal();
  }
});

// Convenient mobile / Shift+double-click trigger on brand logo
document.getElementById("portal-brand")?.addEventListener("dblclick", (e) => {
  if (e.shiftKey) openAdminModal();
});

// ================= STYLING & SETTINGS =================

function getHexLuminance(hex) {
  const clean = (hex || "").replace("#", "").trim();
  if (clean.length !== 6) return 0.05;
  const rgb = [0, 2, 4].map((i) => {
    const c = parseInt(clean.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function applyGridStyles() {
  const root = document.documentElement;
  const pageBg = gridSettings.pageBg || DEFAULT_SETTINGS.pageBg;
  const lum = getHexLuminance(pageBg);

  root.style.setProperty("--page-bg", pageBg);
  root.style.setProperty("--header-color", gridSettings.headerColor || DEFAULT_SETTINGS.headerColor);
  root.style.setProperty("--grid-columns", gridSettings.columns || 4);
  root.style.setProperty("--grid-gap", `${gridSettings.gap ?? 20}px`);
  root.style.setProperty("--cell-height", gridSettings.cellHeight || "auto");
  root.style.setProperty("--card-padding", `${gridSettings.padding ?? 0}px`);
  root.style.setProperty("--card-bg", gridSettings.bgColor || DEFAULT_SETTINGS.bgColor);
  root.style.setProperty("--card-text-color", gridSettings.cardTextColor || DEFAULT_SETTINGS.cardTextColor);
  root.style.setProperty("--accent", gridSettings.accentColor || DEFAULT_SETTINGS.accentColor);
  root.style.setProperty("--card-border-width", `${gridSettings.borderWidth ?? 1}px`);
  root.style.setProperty("--card-border-color", gridSettings.borderColor || DEFAULT_SETTINGS.borderColor);
  root.style.setProperty("--badge-bg", gridSettings.badgeBg || DEFAULT_SETTINGS.badgeBg);
  root.style.setProperty("--badge-text", gridSettings.badgeText || DEFAULT_SETTINGS.badgeText);

  // Adaptive high-contrast chrome tokens for dark, medium (e.g. blue), or light backgrounds
  if (lum >= 0.52) {
    root.style.setProperty("--topbar-bg", "rgba(248, 250, 252, 0.88)");
    root.style.setProperty("--control-bg", "rgba(15, 23, 42, 0.06)");
    root.style.setProperty("--control-bg-hover", "rgba(15, 23, 42, 0.12)");
    root.style.setProperty("--control-border", "rgba(15, 23, 42, 0.14)");
    root.style.setProperty("--control-text", "#1e293b");
    root.style.setProperty("--muted-text", "#475569");
  } else if (lum >= 0.12) {
    root.style.setProperty("--topbar-bg", "rgba(11, 16, 29, 0.78)");
    root.style.setProperty("--control-bg", "rgba(9, 13, 24, 0.42)");
    root.style.setProperty("--control-bg-hover", "rgba(9, 13, 24, 0.62)");
    root.style.setProperty("--control-border", "rgba(255, 255, 255, 0.22)");
    root.style.setProperty("--control-text", "#f1f5f9");
    root.style.setProperty("--muted-text", "#cbd5e1");
  } else {
    root.style.setProperty("--topbar-bg", "rgba(11, 13, 18, 0.84)");
    root.style.setProperty("--control-bg", "rgba(255, 255, 255, 0.06)");
    root.style.setProperty("--control-bg-hover", "rgba(255, 255, 255, 0.12)");
    root.style.setProperty("--control-border", "rgba(255, 255, 255, 0.12)");
    root.style.setProperty("--control-text", "#cbd5e1");
    root.style.setProperty("--muted-text", "#94a3b8");
  }

  const title = gridSettings.pageTitle || "Video Gallery";
  const headingEl = document.getElementById("page-title-heading");
  const watchBrandTitle = document.getElementById("watch-brand-title");
  if (headingEl) headingEl.textContent = title;
  if (watchBrandTitle) watchBrandTitle.textContent = title;
  if (!currentWatchVideo) document.title = title;
}

function syncSettingsInputs() {
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val !== undefined && val !== null) el.value = val;
  };
  setVal("setting-page-title", gridSettings.pageTitle);
  setVal("setting-columns", gridSettings.columns);
  setVal("setting-gap", gridSettings.gap);
  setVal("setting-cell-height", gridSettings.cellHeight);
  setVal("setting-padding", gridSettings.padding);
  setVal("setting-page-bg", gridSettings.pageBg);
  setVal("setting-header-color", gridSettings.headerColor);
  setVal("setting-bg-color", gridSettings.bgColor);
  setVal("setting-card-text-color", gridSettings.cardTextColor);
  setVal("setting-accent-color", gridSettings.accentColor || DEFAULT_SETTINGS.accentColor);
  setVal("setting-border-width", gridSettings.borderWidth);
  setVal("setting-border-color", gridSettings.borderColor);
  setVal("setting-badge-bg", gridSettings.badgeBg);
  setVal("setting-badge-text", gridSettings.badgeText);
  setVal("drive-root-folder-input", gridSettings.driveRootFolderId || "");
}

function bindLiveColorPickers() {
  const map = [
    { id: "setting-page-bg", key: "pageBg" },
    { id: "setting-header-color", key: "headerColor" },
    { id: "setting-bg-color", key: "bgColor" },
    { id: "setting-card-text-color", key: "cardTextColor" },
    { id: "setting-accent-color", key: "accentColor" },
    { id: "setting-border-color", key: "borderColor" },
    { id: "setting-badge-bg", key: "badgeBg" },
    { id: "setting-badge-text", key: "badgeText" }
  ];
  map.forEach(({ id, key }) => {
    document.getElementById(id)?.addEventListener("input", (e) => {
      gridSettings[key] = e.target.value;
      applyGridStyles();
    });
  });

  document.getElementById("setting-page-title")?.addEventListener("input", (e) => {
    gridSettings.pageTitle = e.target.value;
    applyGridStyles();
  });

  document.querySelectorAll(".preset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const preset = THEME_PRESETS[chip.dataset.preset];
      if (!preset) return;
      gridSettings = { ...gridSettings, ...preset };
      applyGridStyles();
      syncSettingsInputs();
      showToast(`Applied "${chip.textContent}" theme preview`, "info");
    });
  });
}

async function saveRemoteSettings() {
  gridSettings.sections = sections;
  if (!adminToken) return false;
  try {
    const res = await fetch(`${API_BASE}/save-grid-settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify(gridSettings)
    });
    if (res.status === 401) {
      handleExpiredSession();
      return false;
    }
    return res.ok;
  } catch (err) {
    console.warn("Unable to save settings remotely", err);
    return false;
  }
}

// ================= DATA LOADING & ROUTING =================

async function loadGallery() {
  try {
    const [vidRes, setRes] = await Promise.all([
      fetch(`${API_BASE}/videos`),
      fetch(`${API_BASE}/grid-settings`).catch(() => null)
    ]);

    currentVideos = vidRes && vidRes.ok ? await vidRes.json() : [];

    if (setRes && setRes.ok) {
      const saved = await setRes.json();
      if (Array.isArray(saved.sections) && saved.sections.length > 0) {
        sections = saved.sections;
      }
      // Merge saved settings, keeping modern defaults for any newly added fields
      gridSettings = { ...DEFAULT_SETTINGS, ...saved };
      // Upgrade legacy default borderWidth=0 if using old defaults
      if (!saved.accentColor) gridSettings.accentColor = DEFAULT_SETTINGS.accentColor;
    }

    applyGridStyles();
    syncSettingsInputs();
    populateSectionDropdowns();
    renderSectionList();
    updateAdminHeaderButtons();

    const params = new URLSearchParams(window.location.search);
    const embedCode = params.get("embed");
    const watchCode = params.get("v");

    if (embedCode) {
      await openEmbedView(embedCode);
      return;
    }

    if (watchCode) {
      await openWatchView(watchCode);
      return;
    }

    showPortalView();
    renderGallery();

    if (adminToken) renderAdminList();
    if (window.location.hash === "#admin") openAdminModal();
  } catch (err) {
    console.error("Failed to load gallery:", err);
    const container = document.getElementById("gallery-container");
    if (container) {
      container.innerHTML = `<div class="empty-state"><h3>Could not reach video API</h3><p>Check your connection or Cloudflare Worker URL.</p></div>`;
    }
  }
}

function findVideoByKey(key) {
  if (!key) return null;
  return currentVideos.find(
    (v) => v.id === key || v.shortCode === key || (v.id && v.id.startsWith(key))
  ) || null;
}

function showPortalView() {
  currentWatchVideo = null;
  document.getElementById("embed-view").classList.add("hidden");
  document.getElementById("watch-view").classList.add("hidden");
  document.getElementById("portal-view").classList.remove("hidden");
  stopWatchPlayers();
  document.title = gridSettings.pageTitle || "Video Gallery";
}

async function openEmbedView(code) {
  document.getElementById("portal-view").classList.add("hidden");
  document.getElementById("watch-view").classList.add("hidden");
  document.getElementById("embed-view").classList.remove("hidden");

  let video = findVideoByKey(code);
  if (!video) {
    try {
      const r = await fetch(`${API_BASE}/video/${encodeURIComponent(code)}`);
      if (r.ok) video = await r.json();
    } catch {}
  }

  const videoEl = document.getElementById("embed-video");
  const iframeEl = document.getElementById("embed-iframe");
  const errEl = document.getElementById("embed-error");

  if (!video) {
    errEl.classList.remove("hidden");
    return;
  }

  document.title = video.title || "Embedded Video";
  const pb = getPlaybackSource(video);
  if (pb.type === "iframe") {
    iframeEl.src = pb.url;
    iframeEl.classList.remove("hidden");
  } else {
    videoEl.src = pb.url;
    videoEl.classList.remove("hidden");
    videoEl.load();
  }

  incrementVideoPlay(video.id);
}

async function openWatchView(code) {
  document.getElementById("portal-view").classList.add("hidden");
  document.getElementById("embed-view").classList.add("hidden");
  document.getElementById("watch-view").classList.remove("hidden");

  let video = findVideoByKey(code);
  if (!video) {
    try {
      const r = await fetch(`${API_BASE}/video/${encodeURIComponent(code)}`);
      if (r.ok) video = await r.json();
    } catch {}
  }

  if (!video) {
    document.getElementById("watch-title").textContent = "Video not found";
    return;
  }

  currentWatchVideo = video;
  document.title = `${video.title} — ${gridSettings.pageTitle || "Video Gallery"}`;

  const sec = sections.find((s) => s.id === video.sectionId) || { title: "Videos" };
  const source = getVideoSource(video);

  document.getElementById("watch-title").textContent = video.title;
  document.getElementById("watch-section-badge").textContent = sec.title;
  document.getElementById("watch-source-badge").textContent = getSourceLabel(source);

  const metaParts = [];
  if (video.plays !== undefined) metaParts.push(`${video.plays} plays`);
  if (video.duration) metaParts.push(video.duration);
  if (video.size) metaParts.push(formatBytes(video.size));
  document.getElementById("watch-meta-text").textContent = metaParts.join(" · ");

  const descEl = document.getElementById("watch-description");
  if (video.description) {
    descEl.textContent = video.description;
    descEl.classList.remove("hidden");
  } else {
    descEl.classList.add("hidden");
  }

  const videoEl = document.getElementById("watch-player");
  const iframeEl = document.getElementById("watch-iframe");
  const html5Ctrls = document.getElementById("watch-html5-controls");
  const downloadBtn = document.getElementById("watch-download-btn");

  const pb = getPlaybackSource(video);
  if (pb.type === "iframe") {
    videoEl.pause();
    videoEl.removeAttribute("src");
    videoEl.classList.add("hidden");
    html5Ctrls.classList.add("hidden");

    iframeEl.src = pb.url;
    iframeEl.classList.remove("hidden");
  } else {
    iframeEl.removeAttribute("src");
    iframeEl.classList.add("hidden");

    videoEl.src = pb.url;
    videoEl.playbackRate = Number(document.getElementById("watch-speed-select")?.value || 1);
    videoEl.classList.remove("hidden");
    html5Ctrls.classList.remove("hidden");
    videoEl.load();
    videoEl.play().catch(() => {});

    if (pb.downloadable) {
      downloadBtn.href = pb.url;
      downloadBtn.setAttribute("download", `${video.title || "video"}.mp4`);
      downloadBtn.classList.remove("hidden");
    } else {
      downloadBtn.classList.add("hidden");
    }
  }

  // Render related videos from same section
  const related = currentVideos.filter((v) => v.id !== video.id && (v.sectionId || "default") === (video.sectionId || "default")).slice(0, 4);
  const relatedSec = document.getElementById("watch-related-section");
  const relatedGrid = document.getElementById("watch-related-grid");
  relatedGrid.innerHTML = "";
  if (related.length > 0) {
    related.forEach((v) => relatedGrid.appendChild(createVideoCard(v, true)));
    relatedSec.classList.remove("hidden");
  } else {
    relatedSec.classList.add("hidden");
  }

  incrementVideoPlay(video.id);
}

function stopWatchPlayers() {
  const wp = document.getElementById("watch-player");
  const wi = document.getElementById("watch-iframe");
  if (wp) { wp.pause(); wp.removeAttribute("src"); }
  if (wi) { wi.removeAttribute("src"); }
}

function navigateBackToGallery() {
  window.history.pushState({}, "", getBaseSiteUrl());
  showPortalView();
  renderGallery();
}

document.getElementById("watch-back-btn")?.addEventListener("click", navigateBackToGallery);
document.getElementById("watch-brand-btn")?.addEventListener("click", navigateBackToGallery);

document.getElementById("watch-copy-link-btn")?.addEventListener("click", () => {
  if (currentWatchVideo) copyToClipboard(getWatchUrl(currentWatchVideo), "Share link copied!");
});

document.getElementById("watch-copy-embed-btn")?.addEventListener("click", () => {
  if (currentWatchVideo) copyToClipboard(getEmbedSnippet(currentWatchVideo), "Embed HTML copied!");
});

document.getElementById("watch-speed-select")?.addEventListener("change", (e) => {
  const v = document.getElementById("watch-player");
  if (v) v.playbackRate = Number(e.target.value) || 1;
});

document.getElementById("watch-loop-btn")?.addEventListener("click", (e) => {
  const v = document.getElementById("watch-player");
  if (!v) return;
  v.loop = !v.loop;
  e.currentTarget.classList.toggle("active", v.loop);
  showToast(v.loop ? "Loop enabled" : "Loop disabled", "info");
});

document.getElementById("watch-pip-btn")?.addEventListener("click", async () => {
  const v = document.getElementById("watch-player");
  if (v && document.pictureInPictureEnabled) {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch {}
  }
});

// ================= MAIN GALLERY RENDERING =================

function renderSectionNav(sectionMap, totalFiltered) {
  const navBar = document.getElementById("section-nav");
  const navLinks = document.getElementById("section-nav-links");
  if (!navBar || !navLinks) return;

  const activeSections = sections.filter((sec) => sectionMap[sec.id] && sectionMap[sec.id].videos.length > 0);
  if (activeSections.length <= 1) {
    navBar.classList.add("hidden");
    return;
  }

  navLinks.innerHTML = "";

  // "All Projects" pill
  const allBtn = document.createElement("button");
  allBtn.className = `section-nav-btn ${activeSectionFilter === "all" ? "active" : ""}`;
  allBtn.innerHTML = `All Projects <span class="section-nav-badge">${totalFiltered}</span>`;
  allBtn.addEventListener("click", () => {
    activeSectionFilter = "all";
    renderGallery();
  });
  navLinks.appendChild(allBtn);

  activeSections.forEach((sec) => {
    const count = sectionMap[sec.id].videos.length;
    const btn = document.createElement("button");
    btn.className = `section-nav-btn ${activeSectionFilter === sec.id ? "active" : ""}`;
    btn.innerHTML = `${escapeHtml(sec.title)} <span class="section-nav-badge">${count}</span>`;
    btn.addEventListener("click", () => {
      activeSectionFilter = activeSectionFilter === sec.id ? "all" : sec.id;
      collapsedSections.delete(sec.id);
      renderGallery();
    });
    navLinks.appendChild(btn);
  });

  navBar.classList.remove("hidden");
}

function createVideoCard(video, navigateToWatch = false) {
  const globalIdx = currentVideos.findIndex((item) => item.id === video.id);
  const source = getVideoSource(video);
  const thumbUrl = getVideoThumbnail(video);

  const card = document.createElement("article");
  card.className = "card";

  const metaItems = [];
  if (video.plays) metaItems.push(`${video.plays} plays`);
  if (video.size) metaItems.push(formatBytes(video.size));

  card.innerHTML = `
    <div class="thumb-container">
      <div class="thumb">
        ${thumbUrl ? "" : `<svg class="thumb-placeholder-icon" width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`}
      </div>
      <span class="card-source-badge ${source}">${getSourceLabel(source)}</span>
      <button class="card-quick-share" title="Copy Share Link" aria-label="Copy Share Link">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
      </button>
      <div class="thumb-play-overlay">
        <div class="play-circle">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
        </div>
      </div>
      ${video.duration ? `<span class="duration-badge">${escapeHtml(video.duration)}</span>` : ""}
    </div>
    <div class="card-body">
      <div class="title" title="${escapeHtml(video.title)}">${escapeHtml(video.title)}</div>
      ${metaItems.length ? `<div class="card-meta-row"><span class="card-meta-items">${escapeHtml(metaItems.join(" · "))}</span></div>` : ""}
    </div>
  `;

  // Load thumbnail cleanly with fallback if broken
  if (thumbUrl) {
    const thumbEl = card.querySelector(".thumb");
    const img = new Image();
    img.onload = () => {
      thumbEl.style.backgroundImage = `url('${thumbUrl.replace(/'/g, "\\'")}')`;
    };
    img.onerror = () => {
      thumbEl.innerHTML = `<svg class="thumb-placeholder-icon" width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
    };
    img.src = thumbUrl;
  }

  card.querySelector(".card-quick-share").addEventListener("click", (e) => {
    e.stopPropagation();
    copyToClipboard(getWatchUrl(video), "Share link copied!");
  });

  card.addEventListener("click", () => {
    if (navigateToWatch) {
      window.history.pushState({}, "", getWatchUrl(video));
      openWatchView(getShortCode(video));
    } else {
      playVideoAtIndex(globalIdx);
    }
  });

  return card;
}

function renderGallery() {
  const container = document.getElementById("gallery-container");
  if (!container) return;
  container.innerHTML = "";

  const searchInput = document.getElementById("gallery-search");
  const searchQuery = (searchInput?.value || "").toLowerCase().trim();
  const sortMode = document.getElementById("gallery-sort-select")?.value || "default";

  // Toggle clear search button & kbd hint
  document.getElementById("clear-search-btn")?.classList.toggle("hidden", !searchQuery);
  document.querySelector(".search-kbd")?.classList.toggle("hidden", Boolean(searchQuery));

  const countPill = document.getElementById("total-videos-pill");
  if (countPill) {
    countPill.textContent = `${currentVideos.length} ${currentVideos.length === 1 ? "video" : "videos"}`;
  }

  const collapseLabel = document.getElementById("collapse-btn-label");
  if (collapseLabel) {
    const allCollapsed = sections.every((sec) => collapsedSections.has(sec.id));
    collapseLabel.textContent = allCollapsed ? "Expand" : "Collapse";
  }

  let filtered = currentVideos.filter((v) => {
    if (!searchQuery) return true;
    const titleMatch = (v.title || "").toLowerCase().includes(searchQuery);
    const descMatch = (v.description || "").toLowerCase().includes(searchQuery);
    const secObj = sections.find((s) => s.id === v.sectionId);
    const secMatch = secObj && secObj.title.toLowerCase().includes(searchQuery);
    return titleMatch || descMatch || secMatch;
  });

  if (sortMode === "title-asc") {
    filtered = [...filtered].sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  } else if (sortMode === "plays") {
    filtered = [...filtered].sort((a, b) => (b.plays || 0) - (a.plays || 0));
  } else if (sortMode === "newest") {
    filtered = [...filtered].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  }

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>${currentVideos.length === 0 ? "Your video studio is empty" : "No matching videos"}</h3>
        <p>${currentVideos.length === 0 ? "Upload MP4 files or sync your Google Drive folder from Admin Studio." : "Try a different search keyword or clear your project filter."}</p>
      </div>`;
    renderSectionNav({}, 0);
    return;
  }

  const sectionMap = {};
  sections.forEach((sec) => { sectionMap[sec.id] = { title: sec.title, videos: [] }; });
  if (!sectionMap.default) sectionMap.default = { title: "All Videos", videos: [] };

  filtered.forEach((v) => {
    const secId = v.sectionId && sectionMap[v.sectionId] ? v.sectionId : "default";
    sectionMap[secId].videos.push(v);
  });

  renderSectionNav(sectionMap, filtered.length);

  sections.forEach((sec) => {
    if (activeSectionFilter !== "all" && activeSectionFilter !== sec.id) return;
    const secData = sectionMap[sec.id];
    if (!secData || secData.videos.length === 0) return;

    const isCollapsed = searchQuery ? false : collapsedSections.has(sec.id);

    const block = document.createElement("section");
    block.className = "section-block";

    if (sections.length > 1 || sec.id !== "default") {
      const headerWrapper = document.createElement("div");
      headerWrapper.className = "section-header-wrapper";
      headerWrapper.id = `section-target-${sec.id}`;
      headerWrapper.innerHTML = `
        <div class="section-header-left">
          <h2>${escapeHtml(secData.title)}</h2>
          <span class="section-count-tag">${secData.videos.length}</span>
        </div>
        <span class="toggle-arrow ${isCollapsed ? "collapsed" : ""}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
        </span>
      `;
      headerWrapper.addEventListener("click", () => {
        if (collapsedSections.has(sec.id)) collapsedSections.delete(sec.id);
        else collapsedSections.add(sec.id);
        renderGallery();
      });
      block.appendChild(headerWrapper);
    }

    if (!isCollapsed) {
      const grid = document.createElement("div");
      grid.className = `grid ${isListView ? "list-view" : ""}`;
      secData.videos.forEach((v) => grid.appendChild(createVideoCard(v, false)));
      block.appendChild(grid);
    }

    container.appendChild(block);
  });
}

// ================= PLAYER MODAL =================

function playVideoAtIndex(index) {
  if (index < 0 || index >= currentVideos.length) return;
  currentActiveVideoIndex = index;
  const video = currentVideos[index];

  const player = document.getElementById("player");
  const iframe = document.getElementById("iframe-player");
  const html5Ctrls = document.getElementById("modal-html5-controls");
  const downloadBtn = document.getElementById("player-download-btn");

  const sec = sections.find((s) => s.id === video.sectionId) || { title: "All Videos" };
  const source = getVideoSource(video);

  document.getElementById("player-title").textContent = video.title;
  document.getElementById("player-section-badge").textContent = sec.title;
  document.getElementById("player-source-badge").textContent = getSourceLabel(source);

  const metaParts = [];
  if (video.plays !== undefined) metaParts.push(`${video.plays} plays`);
  if (video.duration) metaParts.push(video.duration);
  if (video.size) metaParts.push(formatBytes(video.size));
  document.getElementById("player-stats-text").textContent = metaParts.join(" · ");

  document.getElementById("player-watch-page-btn").href = getWatchUrl(video);

  const descEl = document.getElementById("player-description");
  if (video.description) {
    descEl.textContent = video.description;
    descEl.classList.remove("hidden");
  } else {
    descEl.classList.add("hidden");
  }

  const pb = getPlaybackSource(video);
  if (pb.type === "iframe") {
    player.pause();
    player.removeAttribute("src");
    player.classList.add("hidden");
    html5Ctrls.classList.add("hidden");

    iframe.src = pb.url;
    iframe.classList.remove("hidden");
  } else {
    iframe.removeAttribute("src");
    iframe.classList.add("hidden");

    player.src = pb.url;
    player.playbackRate = Number(document.getElementById("player-speed-select")?.value || 1);
    player.classList.remove("hidden");
    html5Ctrls.classList.remove("hidden");
    player.load();
    player.play().catch(() => {});

    if (pb.downloadable) {
      downloadBtn.href = pb.url;
      downloadBtn.setAttribute("download", `${video.title || "video"}.mp4`);
      downloadBtn.classList.remove("hidden");
    } else {
      downloadBtn.classList.add("hidden");
    }
  }

  document.getElementById("prev-video-btn").disabled = index <= 0;
  document.getElementById("next-video-btn").disabled = index >= currentVideos.length - 1;
  document.getElementById("player-modal").classList.remove("hidden");

  incrementVideoPlay(video.id);
}

function incrementVideoPlay(videoId) {
  fetch(`${API_BASE}/increment-play`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId })
  }).catch(() => {});
}

function closePlayerModal() {
  const player = document.getElementById("player");
  const iframe = document.getElementById("iframe-player");
  player.pause();
  player.removeAttribute("src");
  iframe.removeAttribute("src");
  player.classList.add("hidden");
  iframe.classList.add("hidden");
  document.getElementById("player-modal").classList.add("hidden");
}

document.getElementById("close-player")?.addEventListener("click", closePlayerModal);
document.getElementById("player-modal-backdrop")?.addEventListener("click", closePlayerModal);

document.getElementById("prev-video-btn")?.addEventListener("click", () => {
  if (currentActiveVideoIndex > 0) playVideoAtIndex(currentActiveVideoIndex - 1);
});

document.getElementById("next-video-btn")?.addEventListener("click", () => {
  if (currentActiveVideoIndex < currentVideos.length - 1) playVideoAtIndex(currentActiveVideoIndex + 1);
});

document.getElementById("player-speed-select")?.addEventListener("change", (e) => {
  const v = document.getElementById("player");
  if (v) v.playbackRate = Number(e.target.value) || 1;
});

document.getElementById("player-loop-btn")?.addEventListener("click", (e) => {
  const v = document.getElementById("player");
  if (!v) return;
  v.loop = !v.loop;
  e.currentTarget.classList.toggle("active", v.loop);
  showToast(v.loop ? "Loop enabled" : "Loop disabled", "info");
});

document.getElementById("player-pip-btn")?.addEventListener("click", async () => {
  const v = document.getElementById("player");
  if (v && document.pictureInPictureEnabled) {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch {}
  }
});

document.getElementById("player-copy-link-btn")?.addEventListener("click", () => {
  const v = currentVideos[currentActiveVideoIndex];
  if (v) copyToClipboard(getWatchUrl(v), "Share link copied!");
});

document.getElementById("player-copy-embed-btn")?.addEventListener("click", () => {
  const v = currentVideos[currentActiveVideoIndex];
  if (v) copyToClipboard(getEmbedSnippet(v), "Embed HTML copied!");
});

// ================= TOPBAR CONTROLS =================

document.getElementById("gallery-search")?.addEventListener("input", renderGallery);
document.getElementById("gallery-sort-select")?.addEventListener("change", renderGallery);

document.getElementById("clear-search-btn")?.addEventListener("click", () => {
  const input = document.getElementById("gallery-search");
  if (input) {
    input.value = "";
    renderGallery();
    input.focus();
  }
});

document.getElementById("toggle-collapse-btn")?.addEventListener("click", () => {
  const allCollapsed = sections.every((sec) => collapsedSections.has(sec.id));
  if (allCollapsed) collapsedSections.clear();
  else sections.forEach((sec) => collapsedSections.add(sec.id));
  renderGallery();
});

document.getElementById("toggle-view-btn")?.addEventListener("click", () => {
  isListView = !isListView;
  document.getElementById("view-icon-list")?.classList.toggle("hidden", isListView);
  document.getElementById("view-icon-grid")?.classList.toggle("hidden", !isListView);
  renderGallery();
});

// ================= ADMIN MODAL & TABS =================

function updateAdminHeaderButtons() {
  const loggedIn = Boolean(adminToken);
  document.getElementById("header-upload-btn")?.classList.toggle("hidden", !loggedIn);
  document.getElementById("header-admin-btn")?.classList.toggle("hidden", !loggedIn);
}

function openAdminModal(initialTab = "upload") {
  document.getElementById("admin-modal").classList.remove("hidden");
  if (adminToken) {
    document.getElementById("login-form").classList.add("hidden");
    document.getElementById("admin-dashboard").classList.remove("hidden");
    switchAdminTab(initialTab);
    renderAdminList();
    renderSectionList();
    populateSectionDropdowns();
    refreshDriveStatus();
  } else {
    document.getElementById("login-form").classList.remove("hidden");
    document.getElementById("admin-dashboard").classList.add("hidden");
    setTimeout(() => document.getElementById("admin-password")?.focus(), 50);
  }
}

function closeAdminModal() {
  document.getElementById("admin-modal").classList.add("hidden");
}

function handleExpiredSession() {
  adminToken = null;
  sessionStorage.removeItem("vg_admin_token");
  updateAdminHeaderButtons();
  document.getElementById("login-form")?.classList.remove("hidden");
  document.getElementById("admin-dashboard")?.classList.add("hidden");
  showToast("Admin session expired — please sign in again", "error");
}

function switchAdminTab(tabName) {
  document.querySelectorAll(".admin-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".admin-tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-panel-${tabName}`);
  });
  if (tabName === "analytics") loadAnalytics();
  if (tabName === "upload") refreshDriveStatus();
}

document.querySelectorAll(".admin-tab").forEach((btn) => {
  btn.addEventListener("click", () => switchAdminTab(btn.dataset.tab));
});

document.getElementById("header-upload-btn")?.addEventListener("click", () => openAdminModal("upload"));
document.getElementById("header-admin-btn")?.addEventListener("click", () => openAdminModal("library"));
document.getElementById("close-admin")?.addEventListener("click", closeAdminModal);
document.getElementById("admin-modal-backdrop")?.addEventListener("click", closeAdminModal);

document.getElementById("login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = document.getElementById("admin-password").value;
  const errEl = document.getElementById("login-error");
  errEl.textContent = "";

  try {
    const res = await fetch(`${API_BASE}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    const data = await res.json();
    if (res.ok && data.token) {
      adminToken = data.token;
      sessionStorage.setItem("vg_admin_token", adminToken);
      updateAdminHeaderButtons();
      document.getElementById("login-form").classList.add("hidden");
      document.getElementById("admin-dashboard").classList.remove("hidden");
      renderAdminList();
      renderSectionList();
      populateSectionDropdowns();
      refreshDriveStatus();
      showToast("Signed in to Video Studio", "success");
    } else {
      errEl.textContent = data.error || "Invalid password";
    }
  } catch {
    errEl.textContent = "Network error reaching API";
  }
});

// ================= GOOGLE DRIVE STATUS & SYNC =================

async function refreshDriveStatus() {
  if (!adminToken) return;
  const pill = document.getElementById("drive-status-pill");
  const accountBox = document.getElementById("drive-account-box");
  if (!pill) return;

  pill.className = "status-pill status-checking";
  pill.textContent = "Checking Drive...";

  try {
    const res = await fetch(`${API_BASE}/drive/status`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    if (res.status === 401) return handleExpiredSession();
    if (!res.ok) {
      pill.className = "status-pill status-warn";
      pill.textContent = "Worker Update Required";
      return;
    }

    const data = await res.json();
    if (data.rootFolderId && !document.getElementById("drive-root-folder-input").value) {
      document.getElementById("drive-root-folder-input").value = data.rootFolderId;
    }

    if (data.connected) {
      pill.className = "status-pill status-ok";
      pill.textContent = "Google Drive Connected";

      const usage = Number(data.storageQuota?.usage || 0);
      const limit = Number(data.storageQuota?.limit || 0);
      const pct = limit > 0 ? Math.min(100, Math.round((usage / limit) * 100)) : 0;

      accountBox.innerHTML = `
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <span><strong>${escapeHtml(data.user?.displayName || "Google Drive")}</strong> (${escapeHtml(data.user?.emailAddress || "")})</span>
          <span class="meta-muted">Root Folder: <strong>${escapeHtml(data.rootFolderName || data.rootFolderId || "Not set")}</strong></span>
        </div>
        ${limit > 0 ? `
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
          <span class="meta-muted">Drive Storage: ${formatBytes(usage)} used of ${formatBytes(limit)} (${pct}%)</span>
        ` : ""}
      `;
      accountBox.classList.remove("hidden");
    } else {
      pill.className = "status-pill status-warn";
      pill.textContent = data.configured ? "Drive Auth Error" : "Drive Not Configured";
      accountBox.innerHTML = `<span class="meta-muted">${escapeHtml(data.message || "Configure Google OAuth secrets on your Cloudflare Worker (see GOOGLE_DRIVE_SETUP.md).")}</span>`;
      accountBox.classList.remove("hidden");
    }
  } catch {
    pill.className = "status-pill status-warn";
    pill.textContent = "Drive Offline";
  }
}

document.getElementById("refresh-drive-status-btn")?.addEventListener("click", refreshDriveStatus);

document.getElementById("sync-drive-btn")?.addEventListener("click", async () => {
  if (!adminToken) return;
  const folderInput = document.getElementById("drive-root-folder-input");
  const rootFolderId = extractFolderIdFromInput(folderInput.value);
  const pruneMissing = document.getElementById("drive-prune-checkbox").checked;
  const btn = document.getElementById("sync-drive-btn");
  const resultEl = document.getElementById("drive-sync-result");

  if (!rootFolderId) {
    showToast("Enter a Google Drive Root Folder ID or folder URL first", "error");
    return;
  }

  folderInput.value = rootFolderId;
  btn.disabled = true;
  btn.textContent = "Syncing...";
  resultEl.textContent = "Scanning Drive folders...";

  try {
    const res = await fetch(`${API_BASE}/drive/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ rootFolderId, pruneMissing })
    });
    if (res.status === 401) return handleExpiredSession();
    const data = await res.json();

    if (!res.ok) {
      resultEl.textContent = data.error || "Sync failed";
      showToast(data.error || "Drive sync failed", "error");
    } else {
      gridSettings.driveRootFolderId = rootFolderId;
      resultEl.textContent = `Synced ${data.foldersSynced} folders · +${data.added} added, ${data.updated} updated${data.removed ? `, -${data.removed} removed` : ""}`;
      showToast(`Google Drive synced (${data.totalDriveVideos} videos)`, "success");
      await loadGallery();
      refreshDriveStatus();
    }
  } catch (err) {
    resultEl.textContent = "Network error during sync";
    showToast("Sync network error", "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Sync from Drive";
  }
});

function extractFolderIdFromInput(raw) {
  const val = (raw || "").trim();
  const m = val.match(/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]{10,})/);
  return m ? m[1] : val;
}

// ================= STREAMABLE-STYLE MP4 UPLOAD TO GOOGLE DRIVE =================

const dropzone = document.getElementById("upload-dropzone");
const uploadFileInput = document.getElementById("upload-file-input");

dropzone?.addEventListener("click", () => uploadFileInput?.click());
dropzone?.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});
dropzone?.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone?.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  if (e.dataTransfer?.files?.length) handleUploadFiles(Array.from(e.dataTransfer.files));
});

uploadFileInput?.addEventListener("change", (e) => {
  if (e.target.files?.length) {
    handleUploadFiles(Array.from(e.target.files));
    e.target.value = "";
  }
});

// Extract duration and a clean JPEG thumbnail frame locally in browser before upload
function extractLocalVideoMetadata(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(result);
    };

    const timeout = setTimeout(() => finish({ duration: "", thumbnail: null }), 8000);

    video.onloadedmetadata = () => {
      const durationStr = formatDurationSeconds(video.duration);
      const seekTo = Math.min(Math.max(video.duration * 0.15, 0.5), Math.max(0, video.duration - 0.5));
      if (Number.isFinite(seekTo) && seekTo > 0) {
        video.currentTime = seekTo;
      } else {
        clearTimeout(timeout);
        finish({ duration: durationStr, thumbnail: null });
      }
    };

    video.onseeked = () => {
      clearTimeout(timeout);
      try {
        const w = 640;
        const h = video.videoWidth ? Math.round((video.videoHeight / video.videoWidth) * w) : 360;
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(video, 0, 0, w, h);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
        finish({ duration: formatDurationSeconds(video.duration), thumbnail: dataUrl });
      } catch {
        finish({ duration: formatDurationSeconds(video.duration), thumbnail: null });
      }
    };

    video.onerror = () => {
      clearTimeout(timeout);
      finish({ duration: "", thumbnail: null });
    };

    video.src = url;
  });
}

async function handleUploadFiles(files) {
  if (!adminToken) return;
  const queueEl = document.getElementById("upload-queue");
  queueEl.classList.remove("hidden");

  const sectionId = document.getElementById("upload-section-select")?.value || "default";
  const customTitle = files.length === 1 ? (document.getElementById("upload-title-input")?.value || "").trim() : "";
  const description = (document.getElementById("upload-desc-input")?.value || "").trim();
  const rootFolderId = extractFolderIdFromInput(document.getElementById("drive-root-folder-input")?.value);

  for (const file of files) {
    await uploadSingleFileToDrive(file, { sectionId, customTitle, description, rootFolderId, queueEl });
  }

  document.getElementById("upload-title-input").value = "";
  document.getElementById("upload-desc-input").value = "";
  await loadGallery();
}

async function uploadSingleFileToDrive(file, opts) {
  const item = document.createElement("div");
  item.className = "upload-item";
  item.innerHTML = `
    <div class="upload-item-top">
      <span class="upload-item-name">${escapeHtml(file.name)} (${formatBytes(file.size)})</span>
      <span class="upload-status meta-muted">Preparing...</span>
    </div>
    <div class="progress-track"><div class="progress-fill"></div></div>
    <div class="upload-done-actions hidden"></div>
  `;
  opts.queueEl.prepend(item);

  const statusEl = item.querySelector(".upload-status");
  const fillEl = item.querySelector(".progress-fill");
  const actionsEl = item.querySelector(".upload-done-actions");

  try {
    statusEl.textContent = "Capturing preview frame...";
    const meta = await extractLocalVideoMetadata(file);

    statusEl.textContent = "Starting Drive upload...";
    const initRes = await fetch(`${API_BASE}/drive/upload/init`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({
        fileName: file.name,
        mimeType: file.type || "video/mp4",
        fileSize: file.size,
        sectionId: opts.sectionId,
        rootFolderId: opts.rootFolderId
      })
    });

    if (initRes.status === 401) return handleExpiredSession();
    const initData = await initRes.json();
    if (!initRes.ok) throw new Error(initData.error || "Could not start Drive upload");

    const uploadUrl = initData.uploadUrl;
    let uploadedFile = null;
    let offset = 0;

    while (offset < file.size) {
      const end = Math.min(offset + UPLOAD_CHUNK_SIZE, file.size);
      const chunk = file.slice(offset, end);
      const contentRange = `bytes ${offset}-${end - 1}/${file.size}`;

      let chunkResult = null;
      let attempts = 0;
      while (attempts < 3) {
        attempts++;
        try {
          const chunkRes = await fetch(`${API_BASE}/drive/upload/chunk`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": file.type || "video/mp4",
              "X-Upload-Url": uploadUrl,
              "X-Content-Range": contentRange
            },
            body: chunk
          });
          const data = await chunkRes.json();
          if (!chunkRes.ok) throw new Error(data.error || "Chunk upload failed");
          chunkResult = data;
          break;
        } catch (err) {
          if (attempts >= 3) throw err;
          await new Promise((r) => setTimeout(r, 800 * attempts));
        }
      }

      offset = end;
      const pct = Math.round((offset / file.size) * 100);
      fillEl.style.width = `${pct}%`;
      statusEl.textContent = `${pct}% (${formatBytes(offset)} / ${formatBytes(file.size)})`;

      if (chunkResult?.complete && chunkResult?.file) {
        uploadedFile = chunkResult.file;
      }
    }

    if (!uploadedFile?.id) {
      throw new Error("Upload finished but Drive did not return a file ID");
    }

    statusEl.textContent = "Finalizing video...";
    const completeRes = await fetch(`${API_BASE}/drive/upload/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({
        driveFileId: uploadedFile.id,
        fileName: file.name,
        title: opts.customTitle || file.name.replace(/\.[^/.]+$/, "").replace(/_/g, " "),
        description: opts.description,
        duration: meta.duration,
        thumbnail: meta.thumbnail,
        size: file.size,
        sectionId: opts.sectionId
      })
    });

    const completeData = await completeRes.json();
    if (!completeRes.ok) throw new Error(completeData.error || "Could not register video");

    const newVideo = completeData.video;
    fillEl.style.width = "100%";
    fillEl.classList.add("done");
    statusEl.textContent = "Ready to share";

    actionsEl.innerHTML = `
      <button class="btn btn-primary btn-sm copy-new-link">Copy Share Link</button>
      <button class="btn btn-secondary btn-sm copy-new-embed">Copy Embed</button>
      <a class="btn btn-ghost btn-sm" href="${getWatchUrl(newVideo)}" target="_blank" rel="noopener">Open Watch Page ↗</a>
    `;
    actionsEl.querySelector(".copy-new-link").addEventListener("click", () => {
      copyToClipboard(getWatchUrl(newVideo), "Share link copied!");
    });
    actionsEl.querySelector(".copy-new-embed").addEventListener("click", () => {
      copyToClipboard(getEmbedSnippet(newVideo), "Embed HTML copied!");
    });
    actionsEl.classList.remove("hidden");
    showToast(`Uploaded "${newVideo.title}" to Google Drive!`, "success");
  } catch (err) {
    fillEl.classList.add("failed");
    statusEl.textContent = `Error: ${err.message}`;
    showToast(err.message, "error");
  }
}

// ================= ANALYTICS TAB =================

async function loadAnalytics() {
  if (!adminToken) return;
  try {
    const res = await fetch(`${API_BASE}/analytics-stats`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    if (res.status === 401) return handleExpiredSession();
    if (res.ok) {
      analyticsCache = await res.json();
      document.getElementById("stat-total-videos").textContent = currentVideos.length;
      document.getElementById("stat-total-sections").textContent = sections.length;
      document.getElementById("stat-total-plays").textContent = analyticsCache.totalPlays || 0;
      renderAnalyticsTable();
    }
  } catch {
    showToast("Could not load analytics", "error");
  }
}

function renderAnalyticsTable() {
  const tbody = document.getElementById("analytics-table-body");
  if (!tbody) return;
  const query = (document.getElementById("analytics-search-input")?.value || "").toLowerCase().trim();
  const playCounts = analyticsCache.playCounts || {};

  const rows = currentVideos
    .map((v) => ({ video: v, plays: Number(playCounts[v.id] ?? v.plays ?? 0) }))
    .filter(({ video }) => !query || (video.title || "").toLowerCase().includes(query))
    .sort((a, b) => b.plays - a.plays);

  const maxPlays = Math.max(1, ...rows.map((r) => r.plays));
  tbody.innerHTML = "";

  rows.forEach(({ video, plays }) => {
    const sec = sections.find((s) => s.id === video.sectionId);
    const pct = Math.round((plays / maxPlays) * 100);
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(video.title)}</td>
      <td class="meta-muted">${escapeHtml(sec ? sec.title : "All Videos")}</td>
      <td><span class="source-pill">${getSourceLabel(getVideoSource(video))}</span></td>
      <td>
        <div class="play-bar-wrap">
          <div class="play-bar"><div class="play-bar-fill" style="width:${pct}%"></div></div>
          <strong>${plays}</strong>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

document.getElementById("analytics-search-input")?.addEventListener("input", renderAnalyticsTable);
document.getElementById("refresh-analytics-btn")?.addEventListener("click", loadAnalytics);

// ================= APPEARANCE & BACKUP =================

document.getElementById("save-grid-settings-btn")?.addEventListener("click", async () => {
  gridSettings = {
    ...gridSettings,
    pageTitle: document.getElementById("setting-page-title")?.value || "Video Gallery",
    columns: parseInt(document.getElementById("setting-columns")?.value, 10) || 4,
    gap: parseInt(document.getElementById("setting-gap")?.value, 10) || 20,
    cellHeight: document.getElementById("setting-cell-height")?.value || "auto",
    padding: parseInt(document.getElementById("setting-padding")?.value, 10) || 0,
    pageBg: document.getElementById("setting-page-bg")?.value || DEFAULT_SETTINGS.pageBg,
    headerColor: document.getElementById("setting-header-color")?.value || DEFAULT_SETTINGS.headerColor,
    bgColor: document.getElementById("setting-bg-color")?.value || DEFAULT_SETTINGS.bgColor,
    cardTextColor: document.getElementById("setting-card-text-color")?.value || DEFAULT_SETTINGS.cardTextColor,
    accentColor: document.getElementById("setting-accent-color")?.value || DEFAULT_SETTINGS.accentColor,
    borderWidth: parseInt(document.getElementById("setting-border-width")?.value, 10) || 0,
    borderColor: document.getElementById("setting-border-color")?.value || DEFAULT_SETTINGS.borderColor,
    badgeBg: document.getElementById("setting-badge-bg")?.value || DEFAULT_SETTINGS.badgeBg,
    badgeText: document.getElementById("setting-badge-text")?.value || DEFAULT_SETTINGS.badgeText
  };

  applyGridStyles();
  const ok = await saveRemoteSettings();
  showToast(ok ? "Appearance settings saved!" : "Failed to save settings", ok ? "success" : "error");
});

document.getElementById("reset-design-btn")?.addEventListener("click", async () => {
  if (!confirm("Reset layout and design colors to Midnight Studio defaults?")) return;
  gridSettings = { ...DEFAULT_SETTINGS, sections, driveRootFolderId: gridSettings.driveRootFolderId || "" };
  applyGridStyles();
  syncSettingsInputs();
  await saveRemoteSettings();
  showToast("Design reset to defaults", "info");
});

document.getElementById("export-json-btn")?.addEventListener("click", () => {
  const data = { gridSettings, sections, videos: currentVideos };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `video-gallery-backup-${Date.now()}.json`;
  a.click();
  showToast("Backup JSON downloaded", "success");
});

document.getElementById("import-json-btn")?.addEventListener("click", () => {
  document.getElementById("import-file-input")?.click();
});

document.getElementById("import-file-input")?.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async (event) => {
    try {
      const imported = JSON.parse(event.target.result);
      if (imported.gridSettings) gridSettings = { ...DEFAULT_SETTINGS, ...imported.gridSettings };
      if (Array.isArray(imported.sections)) sections = imported.sections;
      applyGridStyles();
      await saveRemoteSettings();
      showToast("Backup restored!", "success");
      loadGallery();
    } catch {
      showToast("Invalid JSON backup file", "error");
    }
  };
  reader.readAsText(file);
});

// ================= SECTION / PROJECT MANAGEMENT =================

document.getElementById("add-section-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("new-section-title");
  const title = input.value.trim();
  if (!title) return;

  sections.push({ id: `sec-${Date.now()}`, title });
  input.value = "";
  renderSectionList();
  populateSectionDropdowns();
  renderGallery();
  await saveRemoteSettings();
  showToast(`Project "${title}" created`, "success");
});

function renderSectionList() {
  const listEl = document.getElementById("admin-section-list");
  if (!listEl) return;
  listEl.innerHTML = "";

  sections.forEach((sec, idx) => {
    const li = document.createElement("li");
    li.className = "admin-item";
    li.innerHTML = `
      <span class="admin-item-title">
        ${escapeHtml(sec.title)}
        ${sec.driveFolderId ? `<span class="source-pill" style="margin-left:8px;">Drive Synced</span>` : ""}
      </span>
      <div class="admin-item-controls">
        <button class="btn btn-ghost btn-sm rename-sec-btn">Rename</button>
        ${sec.id !== "default" ? `<button class="btn btn-danger btn-sm delete-sec-btn">Delete</button>` : `<span class="meta-muted">Default</span>`}
      </div>
    `;

    li.querySelector(".rename-sec-btn").addEventListener("click", async () => {
      const next = prompt("Rename project:", sec.title);
      if (!next || !next.trim()) return;
      sec.title = next.trim();
      renderSectionList();
      populateSectionDropdowns();
      renderGallery();
      await saveRemoteSettings();
      showToast("Project renamed", "success");
    });

    if (sec.id !== "default") {
      li.querySelector(".delete-sec-btn").addEventListener("click", async () => {
        if (!confirm(`Delete project "${sec.title}"? Videos inside will move to Default.`)) return;
        sections.splice(idx, 1);
        collapsedSections.delete(sec.id);
        renderSectionList();
        populateSectionDropdowns();
        renderGallery();
        await saveRemoteSettings();
        showToast("Project deleted", "info");
      });
    }

    listEl.appendChild(li);
  });
}

function populateSectionDropdowns() {
  const ids = ["video-section-select", "bulk-move-section-select", "upload-section-select"];
  ids.forEach((id) => {
    const select = document.getElementById(id);
    if (!select) return;
    const prev = select.value;
    select.innerHTML = "";
    sections.forEach((sec) => {
      const opt = document.createElement("option");
      opt.value = sec.id;
      opt.textContent = sec.title;
      select.appendChild(opt);
    });
    if (prev && sections.some((s) => s.id === prev)) select.value = prev;
  });
}

// ================= LIBRARY MANAGER =================

document.getElementById("auto-fetch-thumb-btn")?.addEventListener("click", () => {
  const url = document.getElementById("video-url").value.trim();
  const thumbInput = document.getElementById("video-thumb");
  if (!url) return showToast("Enter a video URL first", "error");

  const ytId = extractYouTubeId(url);
  if (ytId) {
    thumbInput.value = `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
    showToast("YouTube thumbnail populated!", "success");
    return;
  }

  const driveId = extractDriveFileId(url);
  if (driveId) {
    thumbInput.value = "";
    showToast("Google Drive thumbnails are fetched automatically on save!", "info");
    return;
  }

  showToast("No auto-thumbnail available for this URL — paste an image URL manually", "info");
});

document.getElementById("video-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("video-id").value;
  const payload = {
    id: id || undefined,
    title: document.getElementById("video-title").value.trim(),
    url: document.getElementById("video-url").value.trim(),
    thumbnail: document.getElementById("video-thumb").value.trim(),
    duration: document.getElementById("video-duration").value.trim(),
    description: document.getElementById("video-description").value.trim(),
    sectionId: document.getElementById("video-section-select").value
  };

  const endpoint = id ? `${API_BASE}/edit-video` : `${API_BASE}/add-video`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify(payload)
  });

  if (res.status === 401) return handleExpiredSession();
  if (res.ok) {
    resetForm();
    await loadGallery();
    showToast(id ? "Video updated!" : "Video added!", "success");
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || "Failed to save video", "error");
  }
});

function resetForm() {
  document.getElementById("video-form")?.reset();
  document.getElementById("video-id").value = "";
  document.getElementById("form-heading").textContent = "Add Video by URL (Drive, YouTube, Streamable, MP4)";
  document.getElementById("save-video-btn").textContent = "Save Video";
  document.getElementById("cancel-edit-btn")?.classList.add("hidden");
}

function startEditVideo(video) {
  document.getElementById("video-id").value = video.id;
  document.getElementById("video-title").value = video.title || "";
  document.getElementById("video-url").value = video.url || "";
  document.getElementById("video-thumb").value = video.thumbnail || "";
  document.getElementById("video-duration").value = video.duration || "";
  document.getElementById("video-description").value = video.description || "";
  document.getElementById("video-section-select").value = video.sectionId || "default";
  document.getElementById("form-heading").textContent = `Editing: ${video.title}`;
  document.getElementById("save-video-btn").textContent = "Update Video";
  document.getElementById("cancel-edit-btn")?.classList.remove("hidden");
  document.getElementById("video-title")?.focus();
}

document.getElementById("cancel-edit-btn")?.addEventListener("click", resetForm);

function renderAdminList() {
  const container = document.getElementById("admin-section-accordions");
  if (!container) return;
  container.innerHTML = "";

  const query = (document.getElementById("admin-search-input")?.value || "").toLowerCase();
  const sortMode = document.getElementById("admin-sort-select")?.value || "default";

  let filtered = currentVideos.filter((v) => (v.title || "").toLowerCase().includes(query));
  if (sortMode === "title-asc") filtered = [...filtered].sort((a, b) => a.title.localeCompare(b.title));
  if (sortMode === "title-desc") filtered = [...filtered].sort((a, b) => b.title.localeCompare(a.title));
  if (sortMode === "plays-desc") filtered = [...filtered].sort((a, b) => (b.plays || 0) - (a.plays || 0));

  sections.forEach((sec) => {
    const secVideos = filtered.filter((v) => (v.sectionId || "default") === sec.id);
    const accWrapper = document.createElement("div");

    const header = document.createElement("div");
    header.className = "admin-accordion-header";
    header.innerHTML = `<span>${escapeHtml(sec.title)} (${secVideos.length})</span><span>▾</span>`;

    const body = document.createElement("div");
    body.className = "admin-accordion-body";

    secVideos.forEach((video) => {
      const globalIdx = currentVideos.findIndex((v) => v.id === video.id);
      const source = getVideoSource(video);

      const item = document.createElement("div");
      item.className = "admin-item";
      item.innerHTML = `
        <input type="checkbox" class="bulk-select-chk" data-id="${video.id}" />
        <span class="source-pill">${getSourceLabel(source)}</span>
        <span class="admin-item-title" title="${escapeHtml(video.title)}">${escapeHtml(video.title)}</span>
        <div class="admin-item-controls">
          <input type="number" class="pos-input" title="Order Position" value="${globalIdx + 1}" min="1" max="${currentVideos.length}" />
          <button class="btn btn-ghost btn-sm share-btn" title="Copy Share Link">Link</button>
          <button class="btn btn-ghost btn-sm edit-btn">Edit</button>
          <button class="btn btn-danger btn-sm delete-btn">Delete</button>
        </div>
      `;

      item.querySelector(".pos-input").addEventListener("change", (e) => {
        const newPos = parseInt(e.target.value, 10) - 1;
        if (!isNaN(newPos)) moveVideoToPosition(globalIdx, newPos);
      });
      item.querySelector(".share-btn").addEventListener("click", () => {
        copyToClipboard(getWatchUrl(video), "Share link copied!");
      });
      item.querySelector(".edit-btn").addEventListener("click", () => startEditVideo(video));
      item.querySelector(".delete-btn").addEventListener("click", () => deleteVideo(video));

      body.appendChild(item);
    });

    header.addEventListener("click", () => body.classList.toggle("hidden"));
    accWrapper.appendChild(header);
    accWrapper.appendChild(body);
    container.appendChild(accWrapper);
  });
}

document.getElementById("admin-search-input")?.addEventListener("input", renderAdminList);
document.getElementById("admin-sort-select")?.addEventListener("change", renderAdminList);

document.getElementById("select-all-videos")?.addEventListener("change", (e) => {
  document.querySelectorAll(".bulk-select-chk").forEach((chk) => { chk.checked = e.target.checked; });
});

document.getElementById("apply-bulk-move-btn")?.addEventListener("click", async () => {
  const selectedIds = Array.from(document.querySelectorAll(".bulk-select-chk:checked")).map((chk) => chk.dataset.id);
  const targetSecId = document.getElementById("bulk-move-section-select").value;
  if (selectedIds.length === 0) return showToast("Select at least one video first", "error");

  for (const id of selectedIds) {
    const video = currentVideos.find((v) => v.id === id);
    if (!video) continue;
    video.sectionId = targetSecId;
    await fetch(`${API_BASE}/edit-video`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify(video)
    });
  }

  await loadGallery();
  showToast(`Moved ${selectedIds.length} video(s)`, "success");
});

async function moveVideoToPosition(fromIndex, toIndex) {
  const clamped = Math.max(0, Math.min(currentVideos.length - 1, toIndex));
  const [item] = currentVideos.splice(fromIndex, 1);
  currentVideos.splice(clamped, 0, item);
  renderGallery();
  renderAdminList();

  await fetch(`${API_BASE}/reorder-videos`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({ orderedIds: currentVideos.map((v) => v.id) })
  });
}

async function deleteVideo(video) {
  const isDrive = getVideoSource(video) === "gdrive";
  if (!confirm(`Remove "${video.title}" from the portal?`)) return;

  let deleteFromDrive = false;
  if (isDrive) {
    deleteFromDrive = confirm("Also move the original MP4 file to Google Drive Trash? (Cancel = keep file in Drive)");
  }

  const res = await fetch(`${API_BASE}/delete-video`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`
    },
    body: JSON.stringify({ id: video.id, deleteFromDrive })
  });
  if (res.status === 401) return handleExpiredSession();

  await loadGallery();
  showToast("Video removed", "info");
}

// Handle browser back/forward between Watch page and Gallery
window.addEventListener("popstate", () => {
  const params = new URLSearchParams(window.location.search);
  const v = params.get("v");
  if (v) openWatchView(v);
  else {
    showPortalView();
    renderGallery();
  }
});

// Support navigating directly to #admin without a full page refresh
window.addEventListener("hashchange", () => {
  if (window.location.hash === "#admin") openAdminModal();
});

// ================= INIT =================
bindLiveColorPickers();
loadGallery();
