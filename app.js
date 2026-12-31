// ======= CONFIGURE THESE TWO VALUES =======
const API_BASE = "https://video-gallery-api.kobihemed.workers.dev";
// SHA-256 hash of "kobiadmin"
const TRIGGER_HASH = "0c81d72d645b6f16b0c724269b7a3ae14105fb382826351a037e50a5037e3155";
// ==========================================

const DEFAULT_SETTINGS = {
  pageTitle: "Video Gallery",
  theme: "streamable", // "streamable" (light) | "streamableDark"
  columns: 3,
  accentColor: "#0f90fa",
  driveRootFolderId: ""
};

const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;

let adminToken = sessionStorage.getItem("vg_admin_token") || null;
let currentVideos = [];
let sections = [{ id: "default", title: "General" }];
let gridSettings = { ...DEFAULT_SETTINGS };
let driveInfo = null;
let analyticsCache = { totalPlays: 0, playCounts: {} };

// Active Workspace State
let activeWorkspaceView = "library"; // "library" | "drive" | "analytics" | "settings"
let activeListFilter = "all"; // "all" | section.id
let isListView = false;
let currentActiveVideoIndex = -1;
let currentWatchVideo = null;

// Google Drive Browser State
let driveVideos = [];
let driveFolders = [];
let driveNextPageToken = null;
let driveBrowserLoaded = false;

// Custom Thumbnail Modal State
let thumbTargetVideo = null;
let pendingThumbDataUrl = null;
let pendingThumbUrl = null;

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

function showToast(message, type = "info", durationMs = 3000) {
  const container = document.getElementById("toast-container");
  if (!container) return null;
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  if (durationMs > 0) {
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.2s ease";
      setTimeout(() => toast.remove(), 220);
    }, durationMs);
  }
  return toast;
}

async function copyToClipboard(text, successMsg = "Copied!") {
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
  if (source === "gdrive") return "Google Drive";
  if (source === "youtube") return "YouTube";
  if (source === "streamable") return "Streamable";
  return "MP4";
}

function getVideoSectionIds(video) {
  if (Array.isArray(video.sectionIds) && video.sectionIds.length > 0) return video.sectionIds;
  return [video.sectionId || "default"];
}

function getShortCode(video) {
  return video.shortCode || (video.id ? video.id.slice(0, 8) : "");
}

function getBaseSiteUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

function getSoloWatchUrl(video) {
  return `${getBaseSiteUrl()}?v=${encodeURIComponent(getShortCode(video))}`;
}

function getEmbedPageUrl(video) {
  return `${getBaseSiteUrl()}?embed=${encodeURIComponent(getShortCode(video))}`;
}

function getEmbedSnippet(video) {
  const src = getEmbedPageUrl(video);
  const title = (video.title || "Video").replace(/"/g, "&quot;");
  return `<div style="position:relative;padding-bottom:56.25%;height:0;overflow:hidden;border-radius:10px;"><iframe src="${src}" title="${title}" style="position:absolute;top:0;left:0;width:100%;height:100%;border:0;" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe></div>`;
}

function getVideoThumbnail(video) {
  if (video.hasCustomThumb) {
    const vq = video.thumbVersion ? `?t=${video.thumbVersion}` : "";
    return `${API_BASE}/thumb/${encodeURIComponent(video.id)}${vq}`;
  }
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
    return { type: "iframe", url: `https://www.youtube-nocookie.com/embed/${ytId}?autoplay=1&rel=0`, downloadable: false };
  }

  const streamableId = extractStreamableId(rawUrl);
  if (streamableId) {
    return { type: "iframe", url: `https://streamable.com/e/${streamableId}?autoplay=1`, downloadable: false };
  }

  if (source === "gdrive" || !rawUrl.startsWith("http")) {
    const streamUrl = `${API_BASE}/stream/${encodeURIComponent(video.id)}`;
    return { type: "video", url: streamUrl, downloadUrl: `${streamUrl}?download=1`, downloadable: true };
  }

  return { type: "video", url: rawUrl, downloadUrl: `${API_BASE}/stream/${encodeURIComponent(video.id)}?download=1`, downloadable: true };
}

function safeFileBase(title) {
  return (title || "video").replace(/[\\/:*?"<>|]+/g, "").trim().replace(/\s+/g, "_") || "video";
}

// ================= VIDEO & AUDIO-ONLY (MP3) DOWNLOADERS =================

function triggerVideoDownload(video) {
  const pb = getPlaybackSource(video);
  if (!pb.downloadable) {
    showToast("Direct download is only available for Google Drive & MP4 videos", "error");
    return;
  }
  showToast(`Starting MP4 download: ${video.title}`, "info");
  const a = document.createElement("a");
  a.href = pb.downloadUrl || pb.url;
  a.download = `${safeFileBase(video.title)}.mp4`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function triggerAudioOnlyDownload(video) {
  const pb = getPlaybackSource(video);
  if (!pb.downloadable) {
    showToast("Audio extraction is only available for Google Drive & MP4 videos", "error");
    return;
  }

  const progressToast = showToast(`Downloading video to extract audio...`, "info", 0);
  try {
    const res = await fetch(pb.url);
    if (!res.ok) throw new Error(`Stream fetch failed (${res.status})`);
    const arrayBuffer = await res.arrayBuffer();

    if (progressToast) progressToast.textContent = "Decoding audio track...";
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const audioCtx = new AudioCtx();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    await audioCtx.close().catch(() => {});

    let blob;
    let ext;
    if (window.lamejs && window.lamejs.Mp3Encoder) {
      if (progressToast) progressToast.textContent = "Encoding MP3 audio...";
      blob = await encodeAudioBufferToMp3Async(audioBuffer, (pct) => {
        if (progressToast) progressToast.textContent = `Encoding MP3 audio... ${pct}%`;
      });
      ext = "mp3";
    } else {
      if (progressToast) progressToast.textContent = "Building WAV audio...";
      blob = encodeAudioBufferToWav(audioBuffer);
      ext = "wav";
    }

    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = `${safeFileBase(video.title)}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);

    if (progressToast) progressToast.remove();
    showToast(`Audio (${ext.toUpperCase()}) downloaded!`, "success");
  } catch (err) {
    if (progressToast) progressToast.remove();
    showToast(`Could not extract audio: ${err.message}`, "error", 4500);
  }
}

function floatToInt16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

async function encodeAudioBufferToMp3Async(audioBuffer, onProgress) {
  const channels = Math.min(2, audioBuffer.numberOfChannels);
  const sampleRate = audioBuffer.sampleRate;
  const encoder = new window.lamejs.Mp3Encoder(channels, sampleRate, 192);
  const left = floatToInt16(audioBuffer.getChannelData(0));
  const right = channels > 1 ? floatToInt16(audioBuffer.getChannelData(1)) : left;

  const blockSize = 1152;
  const chunks = [];
  const total = left.length;
  let lastYield = performance.now();

  for (let i = 0; i < total; i += blockSize) {
    const l = left.subarray(i, i + blockSize);
    const r = right.subarray(i, i + blockSize);
    const buf = channels === 1 ? encoder.encodeBuffer(l) : encoder.encodeBuffer(l, r);
    if (buf.length > 0) chunks.push(buf);

    if (performance.now() - lastYield > 40) {
      if (onProgress) onProgress(Math.min(99, Math.round((i / total) * 100)));
      await new Promise((res) => setTimeout(res, 0));
      lastYield = performance.now();
    }
  }

  const end = encoder.flush();
  if (end.length > 0) chunks.push(end);
  return new Blob(chunks, { type: "audio/mpeg" });
}

function encodeAudioBufferToWav(audioBuffer) {
  const numCh = Math.min(2, audioBuffer.numberOfChannels);
  const sampleRate = audioBuffer.sampleRate;
  const len = audioBuffer.length;
  const byteLength = 44 + len * numCh * 2;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

  writeStr(0, "RIFF");
  view.setUint32(4, byteLength - 8, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numCh * 2, true);
  view.setUint16(32, numCh * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, len * numCh * 2, true);

  const chData = [];
  for (let c = 0; c < numCh; c++) chData.push(audioBuffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, chData[c][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

// ================= THEME & SETTINGS =================

function applyThemeAndBranding() {
  const root = document.documentElement;
  const isDark = gridSettings.theme === "streamableDark";
  document.body.classList.toggle("theme-dark", isDark);

  root.style.setProperty("--accent", gridSettings.accentColor || DEFAULT_SETTINGS.accentColor);
  root.style.setProperty("--grid-columns", Math.max(2, Math.min(5, Number(gridSettings.columns) || 3)));

  const title = gridSettings.pageTitle || "Video Gallery";
  const heading = document.getElementById("page-title-heading");
  if (heading) heading.textContent = title;
  if (!currentWatchVideo) document.title = title;
}

function syncSettingsInputs() {
  const setVal = (id, val) => { const el = document.getElementById(id); if (el && val !== undefined) el.value = val; };
  setVal("setting-page-title", gridSettings.pageTitle || "Video Gallery");
  setVal("setting-columns", gridSettings.columns || 3);
  setVal("setting-accent-color", gridSettings.accentColor || "#0f90fa");
  setVal("drive-root-folder-input", gridSettings.driveRootFolderId || "");
}

async function saveRemoteSettings() {
  gridSettings.sections = sections;
  if (!adminToken) return false;
  try {
    const res = await fetch(`${API_BASE}/save-grid-settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(gridSettings)
    });
    if (res.status === 401) { handleExpiredSession(); return false; }
    return res.ok;
  } catch {
    return false;
  }
}

// ================= INITIALIZATION & ROUTING =================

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
      gridSettings = {
        ...DEFAULT_SETTINGS,
        pageTitle: saved.pageTitle || DEFAULT_SETTINGS.pageTitle,
        theme: saved.theme === "streamableDark" ? "streamableDark" : "streamable",
        columns: saved.columns && saved.columns <= 5 ? saved.columns : 3,
        accentColor: saved.theme ? (saved.accentColor || DEFAULT_SETTINGS.accentColor) : DEFAULT_SETTINGS.accentColor,
        driveRootFolderId: saved.driveRootFolderId || ""
      };
    }

    applyThemeAndBranding();
    syncSettingsInputs();

    const params = new URLSearchParams(window.location.search);
    const embedCode = params.get("embed");
    const watchCode = params.get("v");

    if (embedCode) {
      await openEmbedView(embedCode);
      return;
    }

    if (watchCode) {
      await openSoloWatchView(watchCode);
      return;
    }

    showPortalView();
    updateAdminUI();
    renderSidebarLists();
    populateUploadSectionSelect();
    renderGallery();

    if (adminToken) refreshDriveStatus();
    if (window.location.hash === "#admin" && !adminToken) openLoginModal();
  } catch (err) {
    console.error("Failed to load portal:", err);
    const container = document.getElementById("gallery-container");
    if (container) {
      container.innerHTML = `<div class="empty-state"><h3>Could not load videos</h3><p>Check your internet connection and reload.</p></div>`;
    }
  }
}

function findVideoByKey(key) {
  if (!key) return null;
  return currentVideos.find((v) => v.id === key || v.shortCode === key || (v.id && v.id.startsWith(key))) || null;
}

function showPortalView() {
  currentWatchVideo = null;
  document.getElementById("embed-view").classList.add("hidden");
  document.getElementById("watch-view").classList.add("hidden");
  document.getElementById("portal-view").classList.remove("hidden");
  document.title = gridSettings.pageTitle || "Video Gallery";
}

// ================= CLEAN EMBED & SOLO WATCH PAGES =================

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
  if (!video) {
    document.getElementById("embed-error").classList.remove("hidden");
    return;
  }

  document.title = video.title || "Video";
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

// ULTRA-CLEAN SOLO WATCH PAGE (?v=CODE) — shows ONLY the shared video, nothing else
async function openSoloWatchView(code) {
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
    document.getElementById("watch-title").textContent = "Video unavailable";
    document.getElementById("watch-not-found").classList.remove("hidden");
    return;
  }

  currentWatchVideo = video;
  document.title = video.title || "Watch Video";
  document.getElementById("watch-title").textContent = video.title || "Untitled Video";

  const metaParts = [];
  if (video.plays !== undefined) metaParts.push(`${video.plays} views`);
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
  const dlVideoBtn = document.getElementById("watch-download-video-btn");
  const dlAudioBtn = document.getElementById("watch-download-audio-btn");

  const pb = getPlaybackSource(video);
  if (pb.type === "iframe") {
    videoEl.classList.add("hidden");
    html5Ctrls.classList.add("hidden");
    dlVideoBtn.classList.add("hidden");
    dlAudioBtn.classList.add("hidden");
    iframeEl.src = pb.url;
    iframeEl.classList.remove("hidden");
  } else {
    iframeEl.classList.add("hidden");
    videoEl.src = pb.url;
    videoEl.classList.remove("hidden");
    html5Ctrls.classList.remove("hidden");
    dlVideoBtn.classList.toggle("hidden", !pb.downloadable);
    dlAudioBtn.classList.toggle("hidden", !pb.downloadable);
    videoEl.load();
    videoEl.play().catch(() => {});
  }

  incrementVideoPlay(video.id);
}

document.getElementById("watch-copy-link-btn")?.addEventListener("click", () => {
  if (currentWatchVideo) copyToClipboard(getSoloWatchUrl(currentWatchVideo), "Video link copied!");
});
document.getElementById("watch-download-video-btn")?.addEventListener("click", () => {
  if (currentWatchVideo) triggerVideoDownload(currentWatchVideo);
});
document.getElementById("watch-download-audio-btn")?.addEventListener("click", () => {
  if (currentWatchVideo) triggerAudioOnlyDownload(currentWatchVideo);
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

// ================= SIDEBAR & WORKSPACE NAVIGATION =================

function updateAdminUI() {
  const isAdmin = Boolean(adminToken);
  document.getElementById("sidebar-upload-btn")?.classList.toggle("hidden", !isAdmin);
  document.getElementById("sidebar-new-list-btn")?.classList.toggle("hidden", !isAdmin);
  document.getElementById("sidebar-admin-group")?.classList.toggle("hidden", !isAdmin);
  document.getElementById("sidebar-studio-group")?.classList.toggle("hidden", !isAdmin);
  document.getElementById("sidebar-footer")?.classList.toggle("hidden", !isAdmin);
  document.getElementById("inline-upload-banner")?.classList.toggle("hidden", !isAdmin);
}

function setWorkspaceView(view, listId = null) {
  activeWorkspaceView = view;
  if (listId !== null) activeListFilter = listId;

  document.getElementById("panel-library")?.classList.toggle("hidden", view !== "library");
  document.getElementById("panel-drive")?.classList.toggle("hidden", view !== "drive");
  document.getElementById("panel-analytics")?.classList.toggle("hidden", view !== "analytics");
  document.getElementById("panel-settings")?.classList.toggle("hidden", view !== "settings");
  document.getElementById("library-toolbar-controls")?.classList.toggle("hidden", view !== "library");

  // Update sidebar active states
  document.querySelectorAll(".sidebar .nav-item").forEach((el) => el.classList.remove("active"));
  if (view === "library") {
    if (activeListFilter === "all") {
      document.getElementById("nav-all-videos")?.classList.add("active");
      document.getElementById("workspace-title").textContent = "All Videos";
    } else {
      const sec = sections.find((s) => s.id === activeListFilter);
      document.querySelector(`.nav-item[data-list="${activeListFilter}"]`)?.classList.add("active");
      document.getElementById("workspace-title").textContent = sec ? sec.title : "Videos";
    }
    renderGallery();
  } else if (view === "drive") {
    document.getElementById("nav-drive-browser")?.classList.add("active");
    document.getElementById("workspace-title").textContent = "My Google Drive";
    document.getElementById("workspace-count-badge").textContent = `${driveVideos.length} loaded`;
    if (!driveBrowserLoaded) loadDriveBrowser(true);
  } else if (view === "analytics") {
    document.getElementById("nav-analytics")?.classList.add("active");
    document.getElementById("workspace-title").textContent = "Analytics";
    document.getElementById("workspace-count-badge").textContent = `${currentVideos.length} videos`;
    loadAnalytics();
  } else if (view === "settings") {
    document.getElementById("nav-settings")?.classList.add("active");
    document.getElementById("workspace-title").textContent = "Settings";
    document.getElementById("workspace-count-badge").textContent = "Studio";
  }

  closeMobileSidebar();
}

function renderSidebarLists() {
  const container = document.getElementById("sidebar-lists-container");
  const allCount = document.getElementById("nav-count-all");
  if (allCount) allCount.textContent = currentVideos.length;
  if (!container) return;

  container.innerHTML = "";
  const isAdmin = Boolean(adminToken);

  sections.forEach((sec, idx) => {
    const count = currentVideos.filter((v) => getVideoSectionIds(v).includes(sec.id)).length;
    const row = document.createElement("div");
    row.className = "nav-list-row";

    const btn = document.createElement("button");
    btn.className = `nav-item ${activeWorkspaceView === "library" && activeListFilter === sec.id ? "active" : ""}`;
    btn.dataset.list = sec.id;
    btn.innerHTML = `
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
      <span class="nav-label">${escapeHtml(sec.title)}</span>
      <span class="nav-count">${count}</span>
    `;
    btn.addEventListener("click", () => setWorkspaceView("library", sec.id));
    row.appendChild(btn);

    if (isAdmin) {
      const actions = document.createElement("div");
      actions.className = "nav-list-actions";
      actions.innerHTML = `
        <button class="mini-icon-btn rename-list" title="Rename List">✎</button>
        ${sec.id !== "default" ? `<button class="mini-icon-btn danger delete-list" title="Delete List">×</button>` : ""}
      `;
      actions.querySelector(".rename-list").addEventListener("click", async (e) => {
        e.stopPropagation();
        const next = prompt("Rename list:", sec.title);
        if (!next || !next.trim()) return;
        sec.title = next.trim();
        await saveRemoteSettings();
        renderSidebarLists();
        populateUploadSectionSelect();
        renderGallery();
        if (activeWorkspaceView === "drive") renderDriveBrowserGrid();
        showToast("List renamed", "success");
      });
      actions.querySelector(".delete-list")?.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete list "${sec.title}"? Videos themselves won't be deleted.`)) return;
        sections.splice(idx, 1);
        if (activeListFilter === sec.id) activeListFilter = "all";
        await saveRemoteSettings();
        renderSidebarLists();
        populateUploadSectionSelect();
        renderGallery();
        if (activeWorkspaceView === "drive") renderDriveBrowserGrid();
        showToast("List deleted", "info");
      });
      row.appendChild(actions);
    }

    container.appendChild(row);
  });
}

document.getElementById("nav-all-videos")?.addEventListener("click", () => setWorkspaceView("library", "all"));
document.getElementById("nav-drive-browser")?.addEventListener("click", () => setWorkspaceView("drive"));
document.getElementById("nav-analytics")?.addEventListener("click", () => setWorkspaceView("analytics"));
document.getElementById("nav-settings")?.addEventListener("click", () => setWorkspaceView("settings"));
document.getElementById("nav-add-url")?.addEventListener("click", () => openVideoEditModal(null));

document.getElementById("sidebar-new-list-btn")?.addEventListener("click", async () => {
  const name = prompt("New list / category name:");
  if (!name || !name.trim()) return;
  const newSec = { id: `sec-${Date.now()}`, title: name.trim() };
  sections.push(newSec);
  await saveRemoteSettings();
  renderSidebarLists();
  populateUploadSectionSelect();
  if (activeWorkspaceView === "drive") renderDriveBrowserGrid();
  showToast(`List "${newSec.title}" created!`, "success");
});

document.getElementById("sidebar-upload-btn")?.addEventListener("click", () => {
  setWorkspaceView("library", activeListFilter);
  document.getElementById("upload-file-input")?.click();
});

document.getElementById("sidebar-logout-btn")?.addEventListener("click", () => {
  adminToken = null;
  sessionStorage.removeItem("vg_admin_token");
  updateAdminUI();
  setWorkspaceView("library", "all");
  renderSidebarLists();
  renderGallery();
  showToast("Signed out", "info");
});

// Mobile Sidebar
function closeMobileSidebar() {
  document.getElementById("app-sidebar")?.classList.remove("open");
  document.getElementById("sidebar-backdrop")?.classList.add("hidden");
}
document.getElementById("mobile-menu-btn")?.addEventListener("click", () => {
  document.getElementById("app-sidebar")?.classList.toggle("open");
  document.getElementById("sidebar-backdrop")?.classList.toggle("hidden");
});
document.getElementById("sidebar-backdrop")?.addEventListener("click", closeMobileSidebar);

// ================= STREAMABLE VIDEO CARDS & LIBRARY =================

function closeAllDropdowns() {
  document.querySelectorAll(".dropdown-menu").forEach((m) => m.classList.add("hidden"));
}
document.addEventListener("click", closeAllDropdowns);

function renderGallery() {
  const container = document.getElementById("gallery-container");
  if (!container) return;

  const query = (document.getElementById("gallery-search")?.value || "").toLowerCase().trim();
  const sortMode = document.getElementById("gallery-sort-select")?.value || "default";
  document.getElementById("clear-search-btn")?.classList.toggle("hidden", !query);

  let filtered = currentVideos.filter((v) => {
    const inList = activeListFilter === "all" || getVideoSectionIds(v).includes(activeListFilter);
    if (!inList) return false;
    if (!query) return true;
    return (v.title || "").toLowerCase().includes(query) || (v.description || "").toLowerCase().includes(query);
  });

  if (sortMode === "title-asc") filtered = [...filtered].sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  else if (sortMode === "plays") filtered = [...filtered].sort((a, b) => (b.plays || 0) - (a.plays || 0));
  else if (sortMode === "newest") filtered = [...filtered].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  document.getElementById("workspace-count-badge").textContent = `${filtered.length}`;
  container.innerHTML = "";

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>${currentVideos.length === 0 ? "No videos in this list yet" : "No videos match your filter"}</h3>
        <p>${adminToken ? "Upload MP4 files above or pick videos from My Google Drive in the sidebar." : "Try a different search term or list."}</p>
      </div>`;
    return;
  }

  const grid = document.createElement("div");
  grid.className = `video-grid ${isListView ? "list-view" : ""}`;
  filtered.forEach((v) => grid.appendChild(createStreamableCard(v)));
  container.appendChild(grid);
}

function createStreamableCard(video) {
  const isAdmin = Boolean(adminToken);
  const globalIdx = currentVideos.findIndex((item) => item.id === video.id);
  const pb = getPlaybackSource(video);
  const thumbUrl = getVideoThumbnail(video);
  const secIds = getVideoSectionIds(video);
  const listNames = secIds.map((id) => sections.find((s) => s.id === id)?.title).filter(Boolean);

  const metaParts = [];
  if (video.plays !== undefined) metaParts.push(`${video.plays} views`);
  if (video.size) metaParts.push(formatBytes(video.size));

  const card = document.createElement("article");
  card.className = "video-card";

  card.innerHTML = `
    <div class="card-thumb-wrap">
      <div class="card-thumb">
        ${thumbUrl ? "" : `<svg class="thumb-placeholder" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`}
      </div>
      <div class="card-play-hover">
        <div class="play-pill-icon">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
        </div>
      </div>
      ${video.duration ? `<span class="card-duration">${escapeHtml(video.duration)}</span>` : ""}
      ${isAdmin ? `
        <button class="card-thumb-edit-btn" title="Set Custom Thumbnail">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
          Thumbnail
        </button>` : ""}
    </div>

    <div class="card-content">
      <div>
        <div class="card-title" title="${escapeHtml(video.title)}">${escapeHtml(video.title)}</div>
        <div class="card-meta">
          <span>${escapeHtml(metaParts.join(" · ") || getSourceLabel(getVideoSource(video)))}</span>
          ${listNames.slice(0, 2).map((n) => `<span class="list-chip">${escapeHtml(n)}</span>`).join("")}
        </div>
      </div>

      <div class="card-actions">
        <button class="st-btn st-btn-primary st-btn-sm copy-link-btn" title="Copy Solo Watch Link">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          Copy Link
        </button>

        <div class="dropdown-wrap">
          <button class="st-btn st-btn-outline st-btn-sm dl-toggle-btn" title="Download Video or Audio">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            Download ▾
          </button>
          <div class="dropdown-menu hidden dl-menu">
            <button class="dropdown-item dl-video-opt" ${pb.downloadable ? "" : "disabled"}>
              🎬 Full Video (MP4)
            </button>
            <button class="dropdown-item dl-audio-opt" ${pb.downloadable ? "" : "disabled"}>
              🎵 Audio Only (MP3)
            </button>
          </div>
        </div>

        <div class="dropdown-wrap">
          <button class="st-btn st-btn-ghost st-btn-icon more-toggle-btn" title="More Options">⋯</button>
          <div class="dropdown-menu hidden more-menu">
            <a class="dropdown-item" href="${getSoloWatchUrl(video)}" target="_blank" rel="noopener">↗ Open Solo Watch Page</a>
            <button class="dropdown-item copy-embed-opt">&lt;/&gt; Copy Embed Code</button>
            ${isAdmin ? `
              <div class="dropdown-sep"></div>
              <button class="dropdown-item set-thumb-opt">🖼 Set Thumbnail</button>
              <button class="dropdown-item edit-video-opt">✎ Edit / Assign Lists</button>
              ${video.driveFileId ? `<a class="dropdown-item" href="https://drive.google.com/file/d/${encodeURIComponent(video.driveFileId)}/view" target="_blank" rel="noopener">☁ Open in Google Drive</a>` : ""}
              <button class="dropdown-item danger delete-video-opt">🗑 Remove Video</button>
            ` : ""}
          </div>
        </div>
      </div>
    </div>
  `;

  if (thumbUrl) {
    const thumbEl = card.querySelector(".card-thumb");
    const img = new Image();
    img.onload = () => { thumbEl.style.backgroundImage = `url('${thumbUrl.replace(/'/g, "\\'")}')`; };
    img.onerror = () => {
      thumbEl.innerHTML = `<svg class="thumb-placeholder" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
    };
    img.src = thumbUrl;
  }

  // Open Player Modal
  card.querySelector(".card-thumb-wrap").addEventListener("click", () => playVideoAtIndex(globalIdx));
  card.querySelector(".card-title").addEventListener("click", () => playVideoAtIndex(globalIdx));

  // Quick Thumbnail Button
  card.querySelector(".card-thumb-edit-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openThumbModal(video);
  });

  // Copy Solo Watch Link
  card.querySelector(".copy-link-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    copyToClipboard(getSoloWatchUrl(video), "Solo watch link copied!");
  });

  // Download Menu Toggle
  const dlMenu = card.querySelector(".dl-menu");
  card.querySelector(".dl-toggle-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const wasHidden = dlMenu.classList.contains("hidden");
    closeAllDropdowns();
    if (wasHidden) dlMenu.classList.remove("hidden");
  });

  card.querySelector(".dl-video-opt").addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllDropdowns();
    triggerVideoDownload(video);
  });
  card.querySelector(".dl-audio-opt").addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllDropdowns();
    triggerAudioOnlyDownload(video);
  });

  // More Menu Toggle
  const moreMenu = card.querySelector(".more-menu");
  card.querySelector(".more-toggle-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const wasHidden = moreMenu.classList.contains("hidden");
    closeAllDropdowns();
    if (wasHidden) moreMenu.classList.remove("hidden");
  });

  card.querySelector(".copy-embed-opt").addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllDropdowns();
    copyToClipboard(getEmbedSnippet(video), "Embed HTML copied!");
  });
  card.querySelector(".set-thumb-opt")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllDropdowns();
    openThumbModal(video);
  });
  card.querySelector(".edit-video-opt")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllDropdowns();
    openVideoEditModal(video);
  });
  card.querySelector(".delete-video-opt")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeAllDropdowns();
    deleteVideo(video);
  });

  return card;
}

document.getElementById("gallery-search")?.addEventListener("input", renderGallery);
document.getElementById("gallery-sort-select")?.addEventListener("change", renderGallery);
document.getElementById("clear-search-btn")?.addEventListener("click", () => {
  const input = document.getElementById("gallery-search");
  if (input) { input.value = ""; renderGallery(); input.focus(); }
});
document.getElementById("toggle-view-btn")?.addEventListener("click", () => {
  isListView = !isListView;
  document.getElementById("view-icon-list")?.classList.toggle("hidden", isListView);
  document.getElementById("view-icon-grid")?.classList.toggle("hidden", !isListView);
  renderGallery();
});

// ================= FULL GOOGLE DRIVE BROWSER & LIST CURATOR =================

async function loadDriveBrowser(reset = true) {
  if (!adminToken) return;
  const grid = document.getElementById("drive-videos-grid");
  const loadMoreWrap = document.getElementById("drive-load-more-wrap");

  if (reset) {
    driveVideos = [];
    driveNextPageToken = null;
    grid.innerHTML = `<div class="empty-state"><h3>Loading videos from your Google Drive...</h3></div>`;
    loadDriveFoldersDropdown();
  }

  const q = (document.getElementById("drive-search-input")?.value || "").trim();
  const folderId = (document.getElementById("drive-folder-filter")?.value || "").trim();

  const params = new URLSearchParams({ pageSize: "36" });
  if (q) params.set("q", q);
  if (folderId) params.set("folderId", folderId);
  if (!reset && driveNextPageToken) params.set("pageToken", driveNextPageToken);

  try {
    const res = await fetch(`${API_BASE}/drive/videos?${params.toString()}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    if (res.status === 401) return handleExpiredSession();
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to list Google Drive videos");

    driveVideos = reset ? data.files : [...driveVideos, ...data.files];
    driveNextPageToken = data.nextPageToken || null;
    driveBrowserLoaded = true;

    document.getElementById("workspace-count-badge").textContent = `${driveVideos.length} videos`;
    loadMoreWrap.classList.toggle("hidden", !driveNextPageToken);
    renderDriveBrowserGrid();
  } catch (err) {
    grid.innerHTML = `<div class="empty-state"><h3>Could not load Google Drive</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

async function loadDriveFoldersDropdown() {
  if (!adminToken) return;
  const select = document.getElementById("drive-folder-filter");
  if (!select || driveFolders.length > 0) return;

  try {
    const res = await fetch(`${API_BASE}/drive/folders`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    if (!res.ok) return;
    const data = await res.json();
    driveFolders = data.folders || [];
    const currentVal = select.value;
    select.innerHTML = `<option value="">All Google Drive Folders</option>`;
    driveFolders.forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f.id;
      opt.textContent = f.id === data.rootFolderId ? `★ ${f.name} (Upload Folder)` : f.name;
      select.appendChild(opt);
    });
    if (currentVal) select.value = currentVal;
  } catch {}
}

function renderDriveBrowserGrid() {
  const grid = document.getElementById("drive-videos-grid");
  if (!grid) return;
  grid.innerHTML = "";

  if (driveVideos.length === 0) {
    grid.innerHTML = `<div class="empty-state"><h3>No videos found in Google Drive</h3><p>Try clearing your search or selecting "All Google Drive Folders".</p></div>`;
    return;
  }

  driveVideos.forEach((file) => {
    const card = document.createElement("div");
    card.className = `drive-card ${file.included ? "included" : ""}`;
    const thumbUrl = `${API_BASE}/thumb/gdrive:${encodeURIComponent(file.driveFileId)}`;
    const selectedSet = new Set(file.sectionIds || []);

    card.innerHTML = `
      <div class="card-thumb-wrap">
        <div class="card-thumb"></div>
        ${file.duration ? `<span class="card-duration">${escapeHtml(file.duration)}</span>` : ""}
      </div>
      <div class="drive-card-body">
        <div class="drive-card-head">
          <div class="drive-card-title" title="${escapeHtml(file.name)}">${escapeHtml(file.title)}</div>
          <span class="${file.included ? "published-pill" : "hidden-pill"}">${file.included ? "In Portal" : "Not Added"}</span>
        </div>
        <div class="card-meta">
          <span>${escapeHtml(formatBytes(file.size) || "Video")}</span>
          <a href="https://drive.google.com/file/d/${encodeURIComponent(file.driveFileId)}/view" target="_blank" rel="noopener" style="color:var(--accent);text-decoration:none;">Open in Drive ↗</a>
        </div>
        <div class="drive-lists-picker">
          ${sections.map((sec) => {
            const checked = selectedSet.has(sec.id);
            return `
              <label class="list-toggle-pill ${checked ? "checked" : ""}">
                <input type="checkbox" value="${sec.id}" ${checked ? "checked" : ""} />
                ${escapeHtml(sec.title)}
              </label>`;
          }).join("")}
        </div>
      </div>
    `;

    // Lazy thumbnail load
    const thumbEl = card.querySelector(".card-thumb");
    const img = new Image();
    img.onload = () => { thumbEl.style.backgroundImage = `url('${thumbUrl}')`; };
    img.onerror = () => {
      thumbEl.innerHTML = `<svg class="thumb-placeholder" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
    };
    img.src = thumbUrl;

    // Preview video in player modal when clicking Drive thumbnail
    card.querySelector(".card-thumb-wrap").addEventListener("click", () => {
      const existingIdx = currentVideos.findIndex((v) => v.driveFileId === file.driveFileId);
      if (existingIdx >= 0) {
        playVideoAtIndex(existingIdx);
      } else {
        previewDriveFile(file);
      }
    });

    // Toggle list inclusion immediately on checkbox click
    card.querySelectorAll(".list-toggle-pill input").forEach((chk) => {
      chk.addEventListener("change", async () => {
        const checkedIds = Array.from(card.querySelectorAll(".list-toggle-pill input:checked")).map((c) => c.value);
        card.querySelectorAll(".list-toggle-pill").forEach((lbl) => {
          lbl.classList.toggle("checked", lbl.querySelector("input").checked);
        });

        try {
          const res = await fetch(`${API_BASE}/drive/curate`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
            body: JSON.stringify({
              driveFileId: file.driveFileId,
              name: file.name,
              title: file.title,
              duration: file.duration,
              size: file.size,
              width: file.width,
              height: file.height,
              createdTime: file.createdTime,
              sectionIds: checkedIds,
              included: checkedIds.length > 0
            })
          });
          if (res.status === 401) return handleExpiredSession();
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Update failed");

          file.included = checkedIds.length > 0;
          file.sectionIds = checkedIds;
          card.classList.toggle("included", file.included);
          const badge = card.querySelector(".published-pill, .hidden-pill");
          badge.className = file.included ? "published-pill" : "hidden-pill";
          badge.textContent = file.included ? "In Portal" : "Not Added";

          await refreshVideosSilently();
          showToast(file.included ? `Updated lists for "${file.title}"` : `Removed "${file.title}" from portal`, "success", 2000);
        } catch (err) {
          showToast(err.message, "error");
        }
      });
    });

    grid.appendChild(card);
  });
}

function previewDriveFile(file) {
  const tempVideo = {
    id: `gdrive:${file.driveFileId}`,
    title: file.title,
    url: `gdrive:${file.driveFileId}`,
    source: "gdrive",
    driveFileId: file.driveFileId,
    duration: file.duration,
    size: file.size
  };
  openPlayerModalWithVideo(tempVideo, -1);
}

async function refreshVideosSilently() {
  const res = await fetch(`${API_BASE}/videos`);
  if (res.ok) {
    currentVideos = await res.json();
    renderSidebarLists();
  }
}

document.getElementById("drive-search-btn")?.addEventListener("click", () => loadDriveBrowser(true));
document.getElementById("drive-refresh-btn")?.addEventListener("click", () => loadDriveBrowser(true));
document.getElementById("drive-folder-filter")?.addEventListener("change", () => loadDriveBrowser(true));
document.getElementById("drive-search-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") loadDriveBrowser(true);
});
document.getElementById("drive-load-more-btn")?.addEventListener("click", () => loadDriveBrowser(false));

// ================= CUSTOM THUMBNAIL MODAL =================

function openThumbModal(video) {
  thumbTargetVideo = video;
  pendingThumbDataUrl = null;
  pendingThumbUrl = null;

  document.getElementById("thumb-modal-video-name").textContent = video.title;
  document.getElementById("thumb-url-input").value = video.thumbnail || "";
  document.getElementById("thumb-preview-wrap").classList.add("hidden");

  const pb = getPlaybackSource(video);
  const frameTabBtn = document.getElementById("thumb-tab-frame-btn");
  const frameVideo = document.getElementById("thumb-frame-video");

  if (pb.type === "video") {
    frameTabBtn.classList.remove("hidden");
    frameVideo.src = pb.url;
  } else {
    frameTabBtn.classList.add("hidden");
    frameVideo.removeAttribute("src");
  }

  switchThumbTab("upload");
  document.getElementById("thumb-modal").classList.remove("hidden");
}

function closeThumbModal() {
  const frameVideo = document.getElementById("thumb-frame-video");
  frameVideo.pause();
  frameVideo.removeAttribute("src");
  document.getElementById("thumb-modal").classList.add("hidden");
  thumbTargetVideo = null;
}

function switchThumbTab(tab) {
  document.querySelectorAll(".seg-tab").forEach((b) => b.classList.toggle("active", b.dataset.thumbTab === tab));
  document.querySelectorAll(".thumb-tab-pane").forEach((p) => p.classList.toggle("active", p.id === `thumb-pane-${tab}`));
}

document.querySelectorAll(".seg-tab").forEach((btn) => {
  btn.addEventListener("click", () => switchThumbTab(btn.dataset.thumbTab));
});

function setThumbPreview(src) {
  const wrap = document.getElementById("thumb-preview-wrap");
  const img = document.getElementById("thumb-preview-img");
  img.src = src;
  wrap.classList.remove("hidden");
}

function processImageFileTo16x9(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const w = 640;
        const h = 360;
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");

        // Cover-crop cleanly to 16:9
        const scale = Math.max(w / img.width, h / img.height);
        const sw = w / scale;
        const sh = h / scale;
        const sx = (img.width - sw) / 2;
        const sy = (img.height - sh) / 2;
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.84));
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const thumbDropzone = document.getElementById("thumb-dropzone");
const thumbFileInput = document.getElementById("thumb-file-input");

thumbDropzone?.addEventListener("click", () => thumbFileInput?.click());
thumbDropzone?.addEventListener("dragover", (e) => { e.preventDefault(); });
thumbDropzone?.addEventListener("drop", async (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) {
    pendingThumbDataUrl = await processImageFileTo16x9(f);
    pendingThumbUrl = null;
    setThumbPreview(pendingThumbDataUrl);
  }
});

thumbFileInput?.addEventListener("change", async (e) => {
  const f = e.target.files?.[0];
  if (f) {
    pendingThumbDataUrl = await processImageFileTo16x9(f);
    pendingThumbUrl = null;
    setThumbPreview(pendingThumbDataUrl);
    e.target.value = "";
  }
});

document.getElementById("capture-frame-btn")?.addEventListener("click", () => {
  const vid = document.getElementById("thumb-frame-video");
  if (!vid || !vid.videoWidth) return showToast("Wait for the video frame to load first", "error");
  const w = 640;
  const h = Math.round((vid.videoHeight / vid.videoWidth) * w) || 360;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").drawImage(vid, 0, 0, w, h);
  pendingThumbDataUrl = canvas.toDataURL("image/jpeg", 0.84);
  pendingThumbUrl = null;
  setThumbPreview(pendingThumbDataUrl);
  showToast("Frame captured!", "success");
});

document.getElementById("thumb-url-input")?.addEventListener("input", (e) => {
  const val = e.target.value.trim();
  if (val) {
    pendingThumbUrl = val;
    pendingThumbDataUrl = null;
    setThumbPreview(val);
  }
});

document.getElementById("save-thumb-btn")?.addEventListener("click", async () => {
  if (!thumbTargetVideo || !adminToken) return;
  const urlVal = document.getElementById("thumb-url-input").value.trim();
  const payload = pendingThumbDataUrl ? { dataUrl: pendingThumbDataUrl } : (urlVal ? { url: urlVal } : null);
  if (!payload) return showToast("Choose an image, capture a frame, or paste an image URL", "error");

  const btn = document.getElementById("save-thumb-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const res = await fetch(`${API_BASE}/video/${encodeURIComponent(thumbTargetVideo.id)}/thumbnail`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(payload)
    });
    if (res.status === 401) return handleExpiredSession();
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to save thumbnail");

    closeThumbModal();
    await refreshVideosSilently();
    renderGallery();
    showToast("Custom thumbnail saved!", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Thumbnail";
  }
});

document.getElementById("reset-thumb-btn")?.addEventListener("click", async () => {
  if (!thumbTargetVideo || !adminToken) return;
  const res = await fetch(`${API_BASE}/video/${encodeURIComponent(thumbTargetVideo.id)}/thumbnail`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  if (res.ok) {
    closeThumbModal();
    await refreshVideosSilently();
    renderGallery();
    showToast("Reverted to automatic thumbnail", "info");
  }
});

document.getElementById("close-thumb-modal")?.addEventListener("click", closeThumbModal);
document.getElementById("cancel-thumb-btn")?.addEventListener("click", closeThumbModal);
document.getElementById("thumb-modal-backdrop")?.addEventListener("click", closeThumbModal);

// ================= IN-PORTAL PLAYER MODAL =================

function playVideoAtIndex(index) {
  if (index < 0 || index >= currentVideos.length) return;
  openPlayerModalWithVideo(currentVideos[index], index);
}

let modalActiveVideo = null;

function openPlayerModalWithVideo(video, index) {
  currentActiveVideoIndex = index;
  modalActiveVideo = video;

  const player = document.getElementById("player");
  const iframe = document.getElementById("iframe-player");
  const html5Ctrls = document.getElementById("modal-html5-controls");
  const dlVideoBtn = document.getElementById("player-download-video-btn");
  const dlAudioBtn = document.getElementById("player-download-audio-btn");

  document.getElementById("player-title").textContent = video.title;
  const meta = [];
  if (video.plays !== undefined) meta.push(`${video.plays} views`);
  if (video.duration) meta.push(video.duration);
  if (video.size) meta.push(formatBytes(video.size));
  document.getElementById("player-stats-text").textContent = meta.join(" · ");
  document.getElementById("player-watch-page-btn").href = getSoloWatchUrl(video);

  const pb = getPlaybackSource(video);
  if (pb.type === "iframe") {
    player.pause();
    player.removeAttribute("src");
    player.classList.add("hidden");
    html5Ctrls.classList.add("hidden");
    dlVideoBtn.classList.add("hidden");
    dlAudioBtn.classList.add("hidden");

    iframe.src = pb.url;
    iframe.classList.remove("hidden");
  } else {
    iframe.removeAttribute("src");
    iframe.classList.add("hidden");
    player.src = pb.url;
    player.playbackRate = Number(document.getElementById("player-speed-select")?.value || 1);
    player.classList.remove("hidden");
    html5Ctrls.classList.remove("hidden");
    dlVideoBtn.classList.toggle("hidden", !pb.downloadable);
    dlAudioBtn.classList.toggle("hidden", !pb.downloadable);
    player.load();
    player.play().catch(() => {});
  }

  document.getElementById("prev-video-btn").disabled = index <= 0;
  document.getElementById("next-video-btn").disabled = index < 0 || index >= currentVideos.length - 1;
  document.getElementById("player-modal").classList.remove("hidden");

  if (index >= 0) incrementVideoPlay(video.id);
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
  modalActiveVideo = null;
}

function incrementVideoPlay(videoId) {
  fetch(`${API_BASE}/increment-play`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId })
  }).catch(() => {});
}

document.getElementById("close-player")?.addEventListener("click", closePlayerModal);
document.getElementById("player-modal-backdrop")?.addEventListener("click", closePlayerModal);
document.getElementById("prev-video-btn")?.addEventListener("click", () => { if (currentActiveVideoIndex > 0) playVideoAtIndex(currentActiveVideoIndex - 1); });
document.getElementById("next-video-btn")?.addEventListener("click", () => { if (currentActiveVideoIndex < currentVideos.length - 1) playVideoAtIndex(currentActiveVideoIndex + 1); });
document.getElementById("player-copy-link-btn")?.addEventListener("click", () => { if (modalActiveVideo) copyToClipboard(getSoloWatchUrl(modalActiveVideo), "Solo watch link copied!"); });
document.getElementById("player-copy-embed-btn")?.addEventListener("click", () => { if (modalActiveVideo) copyToClipboard(getEmbedSnippet(modalActiveVideo), "Embed HTML copied!"); });
document.getElementById("player-download-video-btn")?.addEventListener("click", () => { if (modalActiveVideo) triggerVideoDownload(modalActiveVideo); });
document.getElementById("player-download-audio-btn")?.addEventListener("click", () => { if (modalActiveVideo) triggerAudioOnlyDownload(modalActiveVideo); });
document.getElementById("player-speed-select")?.addEventListener("change", (e) => { const v = document.getElementById("player"); if (v) v.playbackRate = Number(e.target.value) || 1; });
document.getElementById("player-loop-btn")?.addEventListener("click", (e) => { const v = document.getElementById("player"); if (!v) return; v.loop = !v.loop; e.currentTarget.classList.toggle("active", v.loop); });
document.getElementById("player-pip-btn")?.addEventListener("click", async () => {
  const v = document.getElementById("player");
  if (v && document.pictureInPictureEnabled) {
    try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else await v.requestPictureInPicture(); } catch {}
  }
});

// ================= STREAMABLE INLINE MP4 UPLOAD TO GOOGLE DRIVE =================

function populateUploadSectionSelect() {
  const sel = document.getElementById("upload-section-select");
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = "";
  sections.forEach((sec) => {
    const opt = document.createElement("option");
    opt.value = sec.id;
    opt.textContent = `List: ${sec.title}`;
    sel.appendChild(opt);
  });
  if (activeListFilter !== "all" && sections.some((s) => s.id === activeListFilter)) {
    sel.value = activeListFilter;
  } else if (prev && sections.some((s) => s.id === prev)) {
    sel.value = prev;
  }
}

const dropzone = document.getElementById("upload-dropzone");
const uploadFileInput = document.getElementById("upload-file-input");

dropzone?.addEventListener("click", () => uploadFileInput?.click());
document.getElementById("browse-upload-btn")?.addEventListener("click", () => uploadFileInput?.click());
dropzone?.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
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

function extractLocalVideoMetadata(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    let done = false;
    const finish = (r) => { if (done) return; done = true; URL.revokeObjectURL(url); resolve(r); };
    const timer = setTimeout(() => finish({ duration: "", thumbnail: null }), 8000);

    video.onloadedmetadata = () => {
      const dur = formatDurationSeconds(video.duration);
      const seekTo = Math.min(Math.max(video.duration * 0.15, 0.5), Math.max(0, video.duration - 0.5));
      if (Number.isFinite(seekTo) && seekTo > 0) video.currentTime = seekTo;
      else { clearTimeout(timer); finish({ duration: dur, thumbnail: null }); }
    };
    video.onseeked = () => {
      clearTimeout(timer);
      try {
        const w = 640;
        const h = video.videoWidth ? Math.round((video.videoHeight / video.videoWidth) * w) : 360;
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        c.getContext("2d").drawImage(video, 0, 0, w, h);
        finish({ duration: formatDurationSeconds(video.duration), thumbnail: c.toDataURL("image/jpeg", 0.78) });
      } catch {
        finish({ duration: formatDurationSeconds(video.duration), thumbnail: null });
      }
    };
    video.onerror = () => { clearTimeout(timer); finish({ duration: "", thumbnail: null }); };
    video.src = url;
  });
}

async function handleUploadFiles(files) {
  if (!adminToken) return;
  const queueEl = document.getElementById("upload-queue");
  queueEl.classList.remove("hidden");
  const sectionId = document.getElementById("upload-section-select")?.value || "default";

  for (const file of files) {
    await uploadSingleFileToDrive(file, sectionId, queueEl);
  }
  await refreshVideosSilently();
  renderGallery();
  driveBrowserLoaded = false;
}

async function uploadSingleFileToDrive(file, sectionId, queueEl) {
  const item = document.createElement("div");
  item.className = "upload-item";
  item.innerHTML = `
    <div class="upload-item-top">
      <strong>${escapeHtml(file.name)} (${formatBytes(file.size)})</strong>
      <span class="upload-status muted-sub">Preparing...</span>
    </div>
    <div class="progress-track"><div class="progress-fill"></div></div>
    <div class="upload-done-actions hidden"></div>
  `;
  queueEl.prepend(item);

  const statusEl = item.querySelector(".upload-status");
  const fillEl = item.querySelector(".progress-fill");
  const actionsEl = item.querySelector(".upload-done-actions");

  try {
    statusEl.textContent = "Capturing preview...";
    const meta = await extractLocalVideoMetadata(file);

    statusEl.textContent = "Starting Google Drive upload...";
    const initRes = await fetch(`${API_BASE}/drive/upload/init`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ fileName: file.name, mimeType: file.type || "video/mp4", fileSize: file.size, sectionId })
    });
    if (initRes.status === 401) return handleExpiredSession();
    const initData = await initRes.json();
    if (!initRes.ok) throw new Error(initData.error || "Upload init failed");

    let offset = 0;
    let uploadedFile = null;
    while (offset < file.size) {
      const end = Math.min(offset + UPLOAD_CHUNK_SIZE, file.size);
      const chunk = file.slice(offset, end);
      const contentRange = `bytes ${offset}-${end - 1}/${file.size}`;

      let chunkResult = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const r = await fetch(`${API_BASE}/drive/upload/chunk`, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${adminToken}`,
              "Content-Type": file.type || "video/mp4",
              "X-Upload-Url": initData.uploadUrl,
              "X-Content-Range": contentRange
            },
            body: chunk
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error || "Chunk failed");
          chunkResult = d;
          break;
        } catch (e) {
          if (attempt === 3) throw e;
          await new Promise((res) => setTimeout(res, 700 * attempt));
        }
      }

      offset = end;
      const pct = Math.round((offset / file.size) * 100);
      fillEl.style.width = `${pct}%`;
      statusEl.textContent = `${pct}% (${formatBytes(offset)} / ${formatBytes(file.size)})`;
      if (chunkResult?.complete && chunkResult?.file) uploadedFile = chunkResult.file;
    }

    if (!uploadedFile?.id) throw new Error("Drive did not return file ID");

    statusEl.textContent = "Finalizing...";
    const completeRes = await fetch(`${API_BASE}/drive/upload/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        driveFileId: uploadedFile.id,
        fileName: file.name,
        title: file.name.replace(/\.[^/.]+$/, "").replace(/_/g, " "),
        duration: meta.duration,
        thumbnail: meta.thumbnail,
        size: file.size,
        sectionIds: [sectionId]
      })
    });
    const completeData = await completeRes.json();
    if (!completeRes.ok) throw new Error(completeData.error || "Could not finalize video");

    const v = completeData.video;
    fillEl.style.width = "100%";
    fillEl.classList.add("done");
    statusEl.textContent = "Uploaded to Google Drive";

    actionsEl.innerHTML = `
      <button class="st-btn st-btn-primary st-btn-sm copy-new-link">Copy Solo Link</button>
      <a class="st-btn st-btn-outline st-btn-sm" href="${getSoloWatchUrl(v)}" target="_blank" rel="noopener">Open Solo Page ↗</a>
    `;
    actionsEl.querySelector(".copy-new-link").addEventListener("click", () => {
      copyToClipboard(getSoloWatchUrl(v), "Solo watch link copied!");
    });
    actionsEl.classList.remove("hidden");
    showToast(`Uploaded "${v.title}" to Google Drive!`, "success");
  } catch (err) {
    fillEl.classList.add("failed");
    statusEl.textContent = `Error: ${err.message}`;
    showToast(err.message, "error");
  }
}

// ================= ADD / EDIT VIDEO & LIST ASSIGNMENT MODAL =================

function openVideoEditModal(video) {
  document.getElementById("video-id").value = video ? video.id : "";
  document.getElementById("video-title").value = video ? (video.title || "") : "";
  document.getElementById("video-url").value = video ? (video.url || "") : "";
  document.getElementById("video-duration").value = video ? (video.duration || "") : "";
  document.getElementById("video-thumb").value = video ? (video.thumbnail || "") : "";
  document.getElementById("video-description").value = video ? (video.description || "") : "";
  document.getElementById("video-edit-heading").textContent = video ? "Edit Video & Lists" : "Add Video by URL";

  const selected = new Set(video ? getVideoSectionIds(video) : [activeListFilter !== "all" ? activeListFilter : "default"]);
  const wrap = document.getElementById("video-lists-checkboxes");
  wrap.innerHTML = sections.map((sec) => {
    const chk = selected.has(sec.id);
    return `
      <label class="list-toggle-pill ${chk ? "checked" : ""}">
        <input type="checkbox" value="${sec.id}" ${chk ? "checked" : ""} />
        ${escapeHtml(sec.title)}
      </label>`;
  }).join("");

  wrap.querySelectorAll("input").forEach((c) => {
    c.addEventListener("change", () => c.closest("label").classList.toggle("checked", c.checked));
  });

  document.getElementById("video-edit-modal").classList.remove("hidden");
}

function closeVideoEditModal() {
  document.getElementById("video-edit-modal").classList.add("hidden");
}

document.getElementById("close-video-edit")?.addEventListener("click", closeVideoEditModal);
document.getElementById("cancel-edit-btn")?.addEventListener("click", closeVideoEditModal);
document.getElementById("video-edit-backdrop")?.addEventListener("click", closeVideoEditModal);

document.getElementById("video-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!adminToken) return;
  const id = document.getElementById("video-id").value;
  const checkedLists = Array.from(document.querySelectorAll("#video-lists-checkboxes input:checked")).map((c) => c.value);
  const sectionIds = checkedLists.length > 0 ? checkedLists : ["default"];

  const payload = {
    id: id || undefined,
    title: document.getElementById("video-title").value.trim(),
    url: document.getElementById("video-url").value.trim(),
    duration: document.getElementById("video-duration").value.trim(),
    thumbnail: document.getElementById("video-thumb").value.trim(),
    description: document.getElementById("video-description").value.trim(),
    sectionIds
  };

  const res = await fetch(id ? `${API_BASE}/edit-video` : `${API_BASE}/add-video`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify(payload)
  });

  if (res.status === 401) return handleExpiredSession();
  if (res.ok) {
    closeVideoEditModal();
    await refreshVideosSilently();
    renderGallery();
    showToast(id ? "Video updated!" : "Video added!", "success");
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || "Save failed", "error");
  }
});

async function deleteVideo(video) {
  const isDrive = getVideoSource(video) === "gdrive";
  if (!confirm(`Remove "${video.title}" from the portal?`)) return;
  let deleteFromDrive = false;
  if (isDrive) {
    deleteFromDrive = confirm("Also move the original file to Google Drive Trash? (Cancel = keep file in Drive)");
  }

  const res = await fetch(`${API_BASE}/delete-video`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ id: video.id, deleteFromDrive })
  });
  if (res.status === 401) return handleExpiredSession();
  await refreshVideosSilently();
  renderGallery();
  driveBrowserLoaded = false;
  showToast("Video removed", "info");
}

// ================= DRIVE STATUS, ANALYTICS & SETTINGS =================

async function refreshDriveStatus() {
  if (!adminToken) return;
  try {
    const res = await fetch(`${API_BASE}/drive/status`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    if (res.status === 401) return handleExpiredSession();
    if (!res.ok) return;
    driveInfo = await res.json();

    const dot = document.getElementById("sidebar-drive-status-dot");
    const fill = document.getElementById("sidebar-storage-fill");
    const text = document.getElementById("sidebar-storage-text");
    const folderNote = document.getElementById("sidebar-folder-note");
    const destLabel = document.getElementById("upload-destination-label");
    const openLink1 = document.getElementById("nav-open-drive-folder");
    const openLink2 = document.getElementById("drive-open-root-btn");

    if (driveInfo.connected) {
      dot.className = "status-dot ok";
      const used = Number(driveInfo.storageQuota?.usage || 0);
      const limit = Number(driveInfo.storageQuota?.limit || 0);
      const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
      fill.style.width = `${pct}%`;
      text.textContent = limit > 0 ? `${formatBytes(used)} of ${formatBytes(limit)} used` : "Connected";
      const folderLabel = driveInfo.rootFolderName || "Video Portal";
      folderNote.textContent = `Uploads → Drive / ${folderLabel}`;
      if (destLabel) destLabel.textContent = `Saved in Google Drive → ${folderLabel} (plus list subfolder)`;
      if (driveInfo.rootFolderUrl) {
        if (openLink1) openLink1.href = driveInfo.rootFolderUrl;
        if (openLink2) openLink2.href = driveInfo.rootFolderUrl;
      }
      if (driveInfo.rootFolderId && !document.getElementById("drive-root-folder-input").value) {
        document.getElementById("drive-root-folder-input").value = driveInfo.rootFolderId;
      }
    } else {
      dot.className = "status-dot warn";
      text.textContent = "Drive not connected";
    }
  } catch {}
}

async function loadAnalytics() {
  if (!adminToken) return;
  const res = await fetch(`${API_BASE}/analytics-stats`, { headers: { Authorization: `Bearer ${adminToken}` } });
  if (res.status === 401) return handleExpiredSession();
  if (!res.ok) return;
  analyticsCache = await res.json();
  document.getElementById("stat-total-videos").textContent = currentVideos.length;
  document.getElementById("stat-total-sections").textContent = sections.length;
  document.getElementById("stat-total-plays").textContent = analyticsCache.totalPlays || 0;
  renderAnalyticsTable();
}

function renderAnalyticsTable() {
  const tbody = document.getElementById("analytics-table-body");
  if (!tbody) return;
  const q = (document.getElementById("analytics-search-input")?.value || "").toLowerCase();
  const playsMap = analyticsCache.playCounts || {};
  const rows = currentVideos
    .map((v) => ({ v, plays: Number(playsMap[v.id] ?? v.plays ?? 0) }))
    .filter(({ v }) => !q || (v.title || "").toLowerCase().includes(q))
    .sort((a, b) => b.plays - a.plays);

  tbody.innerHTML = "";
  rows.forEach(({ v, plays }) => {
    const names = getVideoSectionIds(v).map((id) => sections.find((s) => s.id === id)?.title).filter(Boolean).join(", ");
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${escapeHtml(v.title)}</strong></td>
      <td class="muted-sub">${escapeHtml(names || "General")}</td>
      <td class="muted-sub">${getSourceLabel(getVideoSource(v))}</td>
      <td style="text-align:right;font-weight:700;">${plays}</td>
    `;
    tbody.appendChild(tr);
  });
}

document.getElementById("analytics-search-input")?.addEventListener("input", renderAnalyticsTable);
document.getElementById("refresh-analytics-btn")?.addEventListener("click", loadAnalytics);

document.querySelectorAll(".preset-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    gridSettings.theme = chip.dataset.preset;
    applyThemeAndBranding();
    showToast(`Theme preview: ${chip.textContent}`, "info");
  });
});

document.getElementById("save-grid-settings-btn")?.addEventListener("click", async () => {
  gridSettings.pageTitle = document.getElementById("setting-page-title").value.trim() || "Video Gallery";
  gridSettings.columns = parseInt(document.getElementById("setting-columns").value, 10) || 3;
  gridSettings.accentColor = document.getElementById("setting-accent-color").value || "#0f90fa";
  gridSettings.driveRootFolderId = document.getElementById("drive-root-folder-input").value.trim();
  applyThemeAndBranding();
  const ok = await saveRemoteSettings();
  showToast(ok ? "Settings saved!" : "Failed to save settings", ok ? "success" : "error");
});

document.getElementById("reset-design-btn")?.addEventListener("click", async () => {
  gridSettings = { ...DEFAULT_SETTINGS, driveRootFolderId: gridSettings.driveRootFolderId || "" };
  applyThemeAndBranding();
  syncSettingsInputs();
  await saveRemoteSettings();
  showToast("Streamable Light theme restored!", "success");
});

document.getElementById("sync-drive-btn")?.addEventListener("click", async () => {
  if (!adminToken) return;
  const rootFolderId = document.getElementById("drive-root-folder-input").value.trim();
  const btn = document.getElementById("sync-drive-btn");
  btn.disabled = true;
  btn.textContent = "Syncing...";
  try {
    const res = await fetch(`${API_BASE}/drive/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ rootFolderId })
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "Sync failed");
    document.getElementById("drive-sync-result").textContent = `Synced ${d.foldersSynced} folders · +${d.added} added, ${d.updated} updated.`;
    await loadGallery();
    showToast("Upload folder synced!", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Auto-Sync Upload Folder";
  }
});

document.getElementById("export-json-btn")?.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ gridSettings, sections, videos: currentVideos }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `video-portal-backup-${Date.now()}.json`;
  a.click();
});
document.getElementById("import-json-btn")?.addEventListener("click", () => document.getElementById("import-file-input")?.click());
document.getElementById("import-file-input")?.addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = async (ev) => {
    try {
      const imp = JSON.parse(ev.target.result);
      if (imp.gridSettings) gridSettings = { ...DEFAULT_SETTINGS, ...imp.gridSettings };
      if (Array.isArray(imp.sections)) sections = imp.sections;
      applyThemeAndBranding();
      await saveRemoteSettings();
      await loadGallery();
      showToast("Backup restored!", "success");
    } catch {
      showToast("Invalid JSON file", "error");
    }
  };
  reader.readAsText(f);
});

// ================= ADMIN AUTH & SECRET TRIGGERS =================

function openLoginModal() {
  document.getElementById("admin-modal").classList.remove("hidden");
  setTimeout(() => document.getElementById("admin-password")?.focus(), 50);
}

function closeLoginModal() {
  document.getElementById("admin-modal").classList.add("hidden");
}

function handleExpiredSession() {
  adminToken = null;
  sessionStorage.removeItem("vg_admin_token");
  updateAdminUI();
  openLoginModal();
  showToast("Session expired — please sign in again", "error");
}

document.getElementById("close-admin")?.addEventListener("click", closeLoginModal);
document.getElementById("admin-modal-backdrop")?.addEventListener("click", closeLoginModal);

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
      closeLoginModal();
      updateAdminUI();
      renderSidebarLists();
      populateUploadSectionSelect();
      renderGallery();
      refreshDriveStatus();
      showToast("Signed in to Studio!", "success");
    } else {
      errEl.textContent = data.error || "Invalid password";
    }
  } catch {
    errEl.textContent = "Network error";
  }
});

let keyBuffer = "";
window.addEventListener("keydown", async (e) => {
  const tag = e.target ? e.target.tagName : "";
  const isTyping = ["INPUT", "TEXTAREA", "SELECT"].includes(tag);

  if (e.key === "Escape") {
    closePlayerModal();
    closeThumbModal();
    closeVideoEditModal();
    closeLoginModal();
    return;
  }

  if (isTyping || e.key.length > 1) return;
  keyBuffer = (keyBuffer + e.key.toLowerCase()).slice(-20);
  const hash = await sha256(keyBuffer);
  if (hash === TRIGGER_HASH) {
    keyBuffer = "";
    if (!adminToken) openLoginModal();
    else showToast("Already signed in to Studio", "info");
  }
});

document.getElementById("portal-brand")?.addEventListener("dblclick", (e) => {
  if (e.shiftKey && !adminToken) openLoginModal();
});

window.addEventListener("hashchange", () => {
  if (window.location.hash === "#admin" && !adminToken) openLoginModal();
});

// ================= INIT =================
loadGallery();
