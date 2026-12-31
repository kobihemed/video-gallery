// ======= CONFIGURE THESE TWO VALUES =======
const API_BASE = "https://video-gallery-api.kobihemed.workers.dev";
// SHA-256 hash of "kobiadmin"
const TRIGGER_HASH = "0c81d72d645b6f16b0c724269b7a3ae14105fb382826351a037e50a5037e3155";
// ==========================================

const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;
const VIDEOS_PER_PAGE = 12;

let adminToken = sessionStorage.getItem("vg_admin_token") || null;
let currentUser = null; // { role: "admin"|"user", userId, username, displayName, canUpload, allowedLabelIds, canSeePublic }
let managedUsers = [];
let currentVideos = [];

function isAuthenticated() { return Boolean(adminToken && currentUser); }
function isAdminUser() { return Boolean(currentUser && currentUser.role === "admin"); }
function canUserUpload() { return Boolean(currentUser && (currentUser.role === "admin" || currentUser.canUpload)); }
function canEditVideo(video) {
  if (!currentUser || !video) return false;
  if (currentUser.role === "admin") return true;
  return Boolean(video.canEdit || (video.ownerId && video.ownerId === currentUser.userId));
}
let labels = []; // Streamable Labels (stored in grid_settings.sections, excluding "default")
let userLabels = []; // Managed users' personal labels (visible to Admin)
function getAllKnownLabels() { return [...labels, ...userLabels]; }
let settings = {
  pageTitle: "Kobi's Video Gallery",
  darkMode: true,
  driveRootFolderId: "",
  defaultPrivacy: { visibility: "unlisted", allowDownload: true, allowShare: true },
  playerAppearance: { playerColor: "#0f90fa", watermarkEnabled: false, watermarkText: "", removeBranding: true }
};

let driveInfo = null;
let collectionsList = [];

// Navigation & View State
let activeView = "library"; // "library" | "drive" | "collections" | "settings"
let activeFilter = "all"; // "all" | "unlabeled" | label.id
let currentPage = 1;
let selectedVideoIds = new Set();

// Drive Browser & Collapsible Folder Tree State
let driveVideos = [];
let driveNextPageToken = null;
let driveBrowserLoaded = false;
let driveTreeLoaded = false;
let driveUploadRootFolderId = "";
let selectedDriveFolderId = ""; // "" = All Drive Videos, "root" = My Drive root, or specific folder ID
let selectedDrivePath = "All Drive Videos";
let driveChildrenCache = new Map(); // parentId -> Array<{ id, name }>
let driveLocationCache = new Map(); // driveFileId -> { folderPath, folderUrl, folderName, fileUrl }
let driveLoadingNodes = new Set();
let expandedDriveFolders = new Set(["root"]);

// Active Modal Targets
let modalPlayerVideo = null;
let embedTargetVideo = null;
let downloadTargetVideo = null;
let labelsTargetVideoIds = [];
let thumbTargetVideo = null;
let pendingThumbDataUrl = null;
let privacyTargetVideo = null;
let replaceTargetVideo = null;
let watchCurrentVideo = null;
let watchUnlockToken = null;

// ================= UTILITIES =================

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hashBuffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str || "";
  return d.innerHTML;
}

function showToast(message, type = "info", durationMs = 2800) {
  const container = document.getElementById("toast-container");
  if (!container) return null;
  const t = document.createElement("div");
  t.className = `toast ${type}`;
  t.textContent = message;
  container.appendChild(t);
  if (durationMs > 0) {
    setTimeout(() => {
      t.style.opacity = "0";
      t.style.transition = "opacity 0.2s";
      setTimeout(() => t.remove(), 220);
    }, durationMs);
  }
  return t;
}

async function copyToClipboard(text, msg = "Copied to clipboard!") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(msg, "success");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(msg, "success");
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)}${units[i]}`;
}

function formatDurationSeconds(sec) {
  const total = Math.floor(Number(sec) || 0);
  if (total <= 0) return "0:00";
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${String(mins).padStart(2, "0")}:${ss}` : `${mins}:${ss}`;
}

function extractYouTubeId(url) {
  const m = (url || "").match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|v\/|shorts\/))([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

function extractStreamableId(url) {
  const m = (url || "").match(/streamable\.com\/(?:e\/)?([a-zA-Z0-9]+)/);
  return m ? m[1] : null;
}

function extractDriveFileId(url) {
  const patterns = [
    /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/uc\?[^#]*id=([a-zA-Z0-9_-]{10,})/,
    /^gdrive:([a-zA-Z0-9_-]{10,})$/
  ];
  for (const re of patterns) {
    const m = (url || "").match(re);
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

function getVideoLabels(video) {
  if (Array.isArray(video.sectionIds)) return video.sectionIds.filter((id) => id && id !== "default");
  if (video.sectionId && video.sectionId !== "default") return [video.sectionId];
  return [];
}

function getShortCode(video) {
  return video.shortCode || (video.id ? video.id.slice(0, 6) : "");
}

function getBaseSiteUrl() {
  return `${window.location.origin}${window.location.pathname}`;
}

function getSoloWatchUrl(video) {
  return `${getBaseSiteUrl()}?v=${encodeURIComponent(getShortCode(video))}`;
}

function getCollectionUrl(code) {
  return `${getBaseSiteUrl()}?c=${encodeURIComponent(code)}`;
}

function getVideoThumbnail(video) {
  if (video.hasCustomThumb) {
    const t = video.thumbVersion ? `?t=${video.thumbVersion}` : "";
    return `${API_BASE}/thumb/${encodeURIComponent(video.id)}${t}`;
  }
  if (video.thumbnail) return video.thumbnail;
  const ytId = extractYouTubeId(video.url);
  if (ytId) return `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`;
  if (getVideoSource(video) === "gdrive") return `${API_BASE}/thumb/${encodeURIComponent(video.id)}`;
  return "";
}

function getPlaybackSource(video, unlockToken = null) {
  const source = getVideoSource(video);
  let rawUrl = video.url || "";
  if (rawUrl.includes("github.com/") && rawUrl.includes("/blob/")) {
    rawUrl = rawUrl.replace("github.com", "raw.githubusercontent.com").replace("/blob/", "/");
  }

  const ytId = extractYouTubeId(rawUrl);
  if (ytId) return { type: "iframe", url: `https://www.youtube-nocookie.com/embed/${ytId}?autoplay=1&rel=0`, downloadable: false };

  const stId = extractStreamableId(rawUrl);
  if (stId) return { type: "iframe", url: `https://streamable.com/e/${stId}?autoplay=1`, downloadable: false };

  const tokenParam = unlockToken ? `token=${encodeURIComponent(unlockToken)}` : "";
  if (source === "gdrive" || !rawUrl.startsWith("http")) {
    const base = `${API_BASE}/stream/${encodeURIComponent(video.id)}`;
    return {
      type: "video",
      url: tokenParam ? `${base}?${tokenParam}` : base,
      downloadUrl: tokenParam ? `${base}?download=1&${tokenParam}` : `${base}?download=1`,
      downloadable: true
    };
  }

  const dlBase = `${API_BASE}/stream/${encodeURIComponent(video.id)}?download=1`;
  return {
    type: "video",
    url: rawUrl,
    downloadUrl: tokenParam ? `${dlBase}&${tokenParam}` : dlBase,
    downloadable: true
  };
}

function safeFileBase(title) {
  return (title || "video").replace(/[\\/:*?"<>|]+/g, "").trim().replace(/\s+/g, "_") || "video";
}

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (adminToken) h.Authorization = `Bearer ${adminToken}`;
  return h;
}

// ================= VIDEO MP4 & AUDIO-ONLY (MP3) DOWNLOAD =================

function triggerVideoDownload(video, unlockToken = null) {
  const pb = getPlaybackSource(video, unlockToken);
  if (!pb.downloadable) return showToast("Direct download is only available for Google Drive & MP4 videos", "error");
  showToast(`Downloading MP4: ${video.title || "video"}`, "info");
  const a = document.createElement("a");
  a.href = pb.downloadUrl || pb.url;
  a.download = `${safeFileBase(video.title)}.mp4`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function triggerAudioOnlyDownload(video, unlockToken = null) {
  const pb = getPlaybackSource(video, unlockToken);
  if (!pb.downloadable) return showToast("Audio extraction is only available for Google Drive & MP4 videos", "error");

  const toast = showToast("Fetching video to extract MP3 audio...", "info", 0);
  try {
    const res = await fetch(pb.url);
    if (!res.ok) throw new Error(`Stream fetch failed (${res.status})`);
    const arrayBuffer = await res.arrayBuffer();

    if (toast) toast.textContent = "Decoding audio track...";
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    await ctx.close().catch(() => {});

    let blob;
    let ext;
    if (window.lamejs && window.lamejs.Mp3Encoder) {
      if (toast) toast.textContent = "Encoding MP3 (192kbps)...";
      blob = await encodeMp3Async(audioBuffer, (pct) => {
        if (toast) toast.textContent = `Encoding MP3... ${pct}%`;
      });
      ext = "mp3";
    } else {
      blob = encodeWav(audioBuffer);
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
    if (toast) toast.remove();
    showToast(`Downloaded audio (${ext.toUpperCase()})!`, "success");
  } catch (err) {
    if (toast) toast.remove();
    showToast(`Audio extraction failed: ${err.message}`, "error", 4500);
  }
}

function floatToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

async function encodeMp3Async(audioBuffer, onProgress) {
  const ch = Math.min(2, audioBuffer.numberOfChannels);
  const encoder = new window.lamejs.Mp3Encoder(ch, audioBuffer.sampleRate, 192);
  const left = floatToInt16(audioBuffer.getChannelData(0));
  const right = ch > 1 ? floatToInt16(audioBuffer.getChannelData(1)) : left;
  const chunks = [];
  let lastYield = performance.now();

  for (let i = 0; i < left.length; i += 1152) {
    const l = left.subarray(i, i + 1152);
    const r = right.subarray(i, i + 1152);
    const b = ch === 1 ? encoder.encodeBuffer(l) : encoder.encodeBuffer(l, r);
    if (b.length > 0) chunks.push(b);
    if (performance.now() - lastYield > 40) {
      if (onProgress) onProgress(Math.min(99, Math.round((i / left.length) * 100)));
      await new Promise((r2) => setTimeout(r2, 0));
      lastYield = performance.now();
    }
  }
  const flush = encoder.flush();
  if (flush.length > 0) chunks.push(flush);
  return new Blob(chunks, { type: "audio/mpeg" });
}

function encodeWav(audioBuffer) {
  const ch = Math.min(2, audioBuffer.numberOfChannels);
  const sr = audioBuffer.sampleRate;
  const len = audioBuffer.length;
  const buf = new ArrayBuffer(44 + len * ch * 2);
  const view = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); view.setUint32(4, buf.byteLength - 8, true); w(8, "WAVE"); w(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
  view.setUint32(24, sr, true); view.setUint32(28, sr * ch * 2, true);
  view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true); w(36, "data");
  view.setUint32(40, len * ch * 2, true);
  const data = [];
  for (let c = 0; c < ch; c++) data.push(audioBuffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, data[c][i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return new Blob([buf], { type: "audio/wav" });
}

// ================= THEME & SETTINGS =================

function applySettings() {
  const isDark = settings.darkMode !== false;
  document.body.classList.toggle("theme-dark", isDark);
  document.documentElement.style.setProperty("--player-accent", settings.playerAppearance?.playerColor || "#0f90fa");

  const dm1 = document.getElementById("dark-mode-checkbox");
  const dm2 = document.getElementById("profile-dark-mode-toggle");
  if (dm1) dm1.checked = isDark;
  if (dm2) dm2.checked = isDark;

  const title = settings.pageTitle || "Kobi's Video Gallery";
  const heading = document.getElementById("page-title-heading");
  if (heading) heading.textContent = title;
  if (!watchCurrentVideo) document.title = title;

  // Populate settings inputs
  const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v; };
  setVal("setting-page-title", title);
  setVal("setting-player-color", settings.playerAppearance?.playerColor || "#0f90fa");
  setVal("setting-watermark-text", settings.playerAppearance?.watermarkText || "");
  setVal("drive-root-folder-input", settings.driveRootFolderId || "");

  const wmChk = document.getElementById("setting-watermark-enabled");
  if (wmChk) wmChk.checked = Boolean(settings.playerAppearance?.watermarkEnabled);
  const rbChk = document.getElementById("setting-remove-branding");
  if (rbChk) rbChk.checked = settings.playerAppearance?.removeBranding !== false;

  const defVis = settings.defaultPrivacy?.visibility || "unlisted";
  document.querySelectorAll('input[name="def-visibility"]').forEach((r) => { r.checked = r.value === defVis; });
  const defDl = document.getElementById("def-allow-download");
  if (defDl) defDl.checked = settings.defaultPrivacy?.allowDownload !== false;
  const defSh = document.getElementById("def-allow-share");
  if (defSh) defSh.checked = settings.defaultPrivacy?.allowShare !== false;
}

async function saveRemoteSettings() {
  if (!adminToken) return false;
  const payload = { ...settings, sections: labels };
  const res = await fetch(`${API_BASE}/save-grid-settings`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload)
  });
  if (res.status === 401) { handleExpiredSession(); return false; }
  return res.ok;
}

// ================= INITIALIZATION & ROUTING =================

async function initApp() {
  const params = new URLSearchParams(window.location.search);
  const embedCode = params.get("embed");
  const watchCode = params.get("v");
  const colCode = params.get("c");

  if (embedCode) {
    await openEmbedMode(embedCode, params);
    return;
  }
  if (watchCode) {
    await openSoloWatchMode(watchCode);
    return;
  }
  if (colCode) {
    await openPublicCollectionMode(colCode);
    return;
  }

  await loadDashboardData();
  if (window.location.hash === "#admin" && !adminToken) openModal("admin-modal");
}

async function loadDashboardData() {
  try {
    // Verify current session and live role/permissions first
    if (adminToken) {
      const meRes = await fetch(`${API_BASE}/me`, { headers: authHeaders() }).catch(() => null);
      if (meRes && meRes.ok) {
        const me = await meRes.json();
        if (me.authenticated && me.user) {
          currentUser = me.user;
        } else {
          adminToken = null;
          currentUser = null;
          sessionStorage.removeItem("vg_admin_token");
        }
      }
    } else {
      currentUser = null;
    }

    const [vidRes, setRes] = await Promise.all([
      fetch(`${API_BASE}/videos`, { headers: authHeaders() }),
      fetch(`${API_BASE}/grid-settings`, { headers: authHeaders() }).catch(() => null)
    ]);

    currentVideos = vidRes && vidRes.ok ? await vidRes.json() : [];

    if (setRes && setRes.ok) {
      const saved = await setRes.json();
      labels = Array.isArray(saved.sections)
        ? saved.sections.filter((s) => s && s.id && s.id !== "default")
        : [];
      userLabels = Array.isArray(saved.userLabels) ? saved.userLabels : [];
      settings = {
        pageTitle: saved.pageTitle || "Kobi's Video Gallery",
        darkMode: saved.darkMode !== undefined ? Boolean(saved.darkMode) : true,
        driveRootFolderId: saved.driveRootFolderId || "",
        defaultPrivacy: { visibility: "unlisted", allowDownload: true, allowShare: true, ...(saved.defaultPrivacy || {}) },
        playerAppearance: { playerColor: "#0f90fa", watermarkEnabled: false, watermarkText: "", removeBranding: true, ...(saved.playerAppearance || {}) }
      };
    }

    applySettings();
    updateAdminVisibility();
    renderSidebarLabels();
    renderLibrary();

    if (isAdminUser()) refreshDriveStatus();
  } catch (err) {
    console.error("Failed to load dashboard:", err);
    document.getElementById("gallery-container").innerHTML = `<div class="empty-state"><h3>Could not load videos</h3><p class="muted-label">Check your connection and reload.</p></div>`;
  }
}

// ================= CLEAN EMBED (?embed=CODE) & SOLO WATCH (?v=CODE) =================

async function openEmbedMode(code, params) {
  document.getElementById("portal-view").classList.add("hidden");
  document.getElementById("embed-view").classList.remove("hidden");

  try {
    const res = await fetch(`${API_BASE}/video/${encodeURIComponent(code)}`, { headers: authHeaders() });
    if (!res.ok) throw new Error();
    const video = await res.json();
    if (video.passwordRequired) {
      document.getElementById("embed-error").textContent = "This video is password protected.";
      document.getElementById("embed-error").classList.remove("hidden");
      return;
    }

    const app = video.playerAppearance || {};
    if (app.watermarkEnabled && app.watermarkText) {
      const wm = document.getElementById("embed-watermark");
      wm.textContent = app.watermarkText;
      wm.classList.remove("hidden");
    }

    const pb = getPlaybackSource(video);
    const vEl = document.getElementById("embed-video");
    const iEl = document.getElementById("embed-iframe");

    if (pb.type === "iframe") {
      iEl.src = pb.url;
      iEl.classList.remove("hidden");
    } else {
      vEl.src = pb.url;
      vEl.loop = params.get("loop") === "1";
      vEl.muted = params.get("muted") === "1" || params.get("autoplay") === "1";
      vEl.controls = params.get("controls") !== "0";
      vEl.classList.remove("hidden");
      vEl.load();
      if (params.get("autoplay") === "1") vEl.play().catch(() => {});
    }
    incrementPlay(video.id);
  } catch {
    document.getElementById("embed-error").classList.remove("hidden");
  }
}

async function openSoloWatchMode(code) {
  document.getElementById("portal-view").classList.add("hidden");
  document.getElementById("watch-view").classList.remove("hidden");

  try {
    const res = await fetch(`${API_BASE}/video/${encodeURIComponent(code)}`, { headers: authHeaders() });
    if (!res.ok) {
      document.getElementById("watch-player-section").classList.remove("hidden");
      document.getElementById("watch-not-found").classList.remove("hidden");
      return;
    }
    const video = await res.json();

    if (video.playerAppearance?.playerColor) {
      document.documentElement.style.setProperty("--player-accent", video.playerAppearance.playerColor);
    }

    if (video.passwordRequired) {
      document.getElementById("gate-video-title").textContent = video.title || "Password Protected Video";
      document.getElementById("watch-password-gate").classList.remove("hidden");
      document.getElementById("watch-unlock-form").onsubmit = async (e) => {
        e.preventDefault();
        const pw = document.getElementById("watch-unlock-password").value;
        const errEl = document.getElementById("watch-unlock-error");
        errEl.textContent = "";
        const ur = await fetch(`${API_BASE}/video/${encodeURIComponent(code)}/unlock`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: pw })
        });
        const ud = await ur.json();
        if (!ur.ok) {
          errEl.textContent = ud.error || "Incorrect password";
          return;
        }
        watchUnlockToken = ud.unlockToken;
        document.getElementById("watch-password-gate").classList.add("hidden");
        renderSoloWatchVideo(ud);
      };
      return;
    }

    renderSoloWatchVideo(video);
  } catch {
    document.getElementById("watch-player-section").classList.remove("hidden");
    document.getElementById("watch-not-found").classList.remove("hidden");
  }
}

function renderSoloWatchVideo(video) {
  watchCurrentVideo = video;
  document.title = video.title || "Watch Video";
  document.getElementById("watch-player-section").classList.remove("hidden");
  document.getElementById("watch-title").textContent = video.title || "Untitled Video";
  document.getElementById("watch-views-text").textContent = `${video.plays || 0} views`;

  const app = video.playerAppearance || {};
  if (app.playerColor) {
    document.documentElement.style.setProperty("--player-accent", app.playerColor);
  }
  const wm = document.getElementById("watch-watermark");
  if (app.watermarkEnabled && app.watermarkText) {
    wm.textContent = app.watermarkText;
    wm.classList.remove("hidden");
  }

  const allowDl = video.privacy?.allowDownload !== false;
  const allowShare = video.privacy?.allowShare !== false;
  const pb = getPlaybackSource(video, watchUnlockToken || adminToken || null);

  const vEl = document.getElementById("watch-player");
  const iEl = document.getElementById("watch-iframe");
  const html5Ctrls = document.getElementById("watch-html5-controls");
  const dlV = document.getElementById("watch-download-video-btn");
  const dlA = document.getElementById("watch-download-audio-btn");
  const cpBtn = document.getElementById("watch-copy-link-btn");

  cpBtn.classList.toggle("hidden", !allowShare);

  if (pb.type === "iframe") {
    vEl.classList.add("hidden");
    html5Ctrls.classList.add("hidden");
    dlV.classList.add("hidden");
    dlA.classList.add("hidden");
    iEl.src = pb.url;
    iEl.classList.remove("hidden");
  } else {
    iEl.classList.add("hidden");
    vEl.src = pb.url;
    vEl.classList.remove("hidden");
    html5Ctrls.classList.remove("hidden");
    dlV.classList.toggle("hidden", !(pb.downloadable && allowDl));
    dlA.classList.toggle("hidden", !(pb.downloadable && allowDl));
    vEl.load();
    vEl.play().catch(() => {});
  }

  incrementPlay(video.id);
}

document.getElementById("watch-copy-link-btn")?.addEventListener("click", () => {
  if (watchCurrentVideo) copyToClipboard(getSoloWatchUrl(watchCurrentVideo), "Video link copied!");
});
document.getElementById("watch-download-video-btn")?.addEventListener("click", () => {
  if (watchCurrentVideo) triggerVideoDownload(watchCurrentVideo, watchUnlockToken);
});
document.getElementById("watch-download-audio-btn")?.addEventListener("click", () => {
  if (watchCurrentVideo) triggerAudioOnlyDownload(watchCurrentVideo, watchUnlockToken);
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
    try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else await v.requestPictureInPicture(); } catch {}
  }
});

// ================= PUBLIC COLLECTION VIEW (?c=CODE) =================

async function openPublicCollectionMode(code) {
  document.getElementById("portal-view").classList.add("hidden");
  document.getElementById("collection-view").classList.remove("hidden");

  try {
    const res = await fetch(`${API_BASE}/collection/${encodeURIComponent(code)}`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Collection not found");
    const col = await res.json();
    document.title = col.title || "Collection";
    document.getElementById("col-public-title").textContent = col.title || "Untitled collection";
    document.getElementById("col-public-copy-btn").onclick = () => copyToClipboard(getCollectionUrl(code), "Collection link copied!");

    const listEl = document.getElementById("col-public-videos");
    listEl.innerHTML = "";
    (col.videos || []).forEach((v) => {
      const pb = getPlaybackSource(v, adminToken || null);
      const wrap = document.createElement("div");
      wrap.className = "col-video-item";
      wrap.innerHTML = `
        ${pb.type === "iframe"
          ? `<iframe src="${pb.url.replace("autoplay=1", "autoplay=0")}" frameborder="0" allowfullscreen></iframe>`
          : `<video controls playsinline crossorigin="anonymous" src="${pb.url}"></video>`}
        <div class="col-video-caption">
          <strong>${escapeHtml(v.title || "Untitled")}</strong>
          <div style="display:flex;gap:8px;">
            ${pb.downloadable ? `<button class="st-btn st-btn-secondary st-btn-sm col-dl-v">MP4</button><button class="st-btn st-btn-secondary st-btn-sm col-dl-a">MP3</button>` : ""}
            <a class="st-btn st-btn-secondary st-btn-sm" href="${getSoloWatchUrl(v)}" target="_blank">Solo Link ↗</a>
          </div>
        </div>`;
      wrap.querySelector(".col-dl-v")?.addEventListener("click", () => triggerVideoDownload(v));
      wrap.querySelector(".col-dl-a")?.addEventListener("click", () => triggerAudioOnlyDownload(v));
      listEl.appendChild(wrap);
    });
  } catch {
    document.getElementById("col-public-videos").innerHTML = `<div class="empty-state"><h3>Collection not found</h3></div>`;
  }
}

// ================= SIDEBAR, NAVBAR & VIEW SWITCHING =================

function updateAdminVisibility() {
  const loggedIn = isAuthenticated();
  const isAdmin = isAdminUser();
  const canUp = canUserUpload();

  // Topbar sign-in vs account menu
  document.getElementById("navbar-signin-btn")?.classList.toggle("hidden", loggedIn);
  document.getElementById("account-menu-wrap")?.classList.toggle("hidden", !loggedIn);
  const accLabel = document.getElementById("account-trigger-label");
  if (accLabel) accLabel.textContent = isAdmin ? "My Account" : (currentUser?.displayName || "Account");

  // Admin-only sections inside My Account dropdown
  document.getElementById("account-admin-settings-group")?.classList.toggle("hidden", !isAdmin);
  document.getElementById("menu-open-drive")?.classList.toggle("hidden", !isAdmin);

  // Sidebar: hidden for anonymous; role-tailored for logged-in users
  document.getElementById("app-sidebar")?.classList.toggle("hidden", !loggedIn);
  document.getElementById("sidebar-toggle-btn")?.classList.toggle("hidden", !loggedIn);
  document.getElementById("nav-my-uploads")?.classList.toggle("hidden", !loggedIn || isAdmin);
  document.getElementById("nav-unlabeled")?.classList.toggle("hidden", !isAdmin);
  // Both Admin and managed users can create their own labels
  document.getElementById("create-label-btn")?.classList.toggle("hidden", !loggedIn);
  document.getElementById("sidebar-drive-section")?.classList.toggle("hidden", !isAdmin);

  // Upload banner: shown for Admin OR users granted canUpload
  document.getElementById("upload-banner")?.classList.toggle("hidden", !canUp);
}

function switchView(viewName, filterKey = null) {
  if ((viewName === "drive" || viewName === "settings") && !isAdminUser()) {
    viewName = "library";
  }
  activeView = viewName;
  if (filterKey !== null) {
    activeFilter = filterKey;
    currentPage = 1;
  }

  document.getElementById("view-library").classList.toggle("hidden", viewName !== "library");
  document.getElementById("view-drive").classList.toggle("hidden", viewName !== "drive");
  document.getElementById("view-collections").classList.toggle("hidden", viewName !== "collections");
  document.getElementById("view-settings").classList.toggle("hidden", viewName !== "settings");

  document.querySelectorAll(".sidebar .sidebar-item").forEach((el) => el.classList.remove("active"));
  document.querySelectorAll(".sidebar-label-row").forEach((el) => el.classList.remove("active"));

  if (viewName === "library") {
    if (activeFilter === "all") document.getElementById("nav-all-videos")?.classList.add("active");
    else if (activeFilter === "mine") document.getElementById("nav-my-uploads")?.classList.add("active");
    else if (activeFilter === "unlabeled") document.getElementById("nav-unlabeled")?.classList.add("active");
    else {
      const btn = document.querySelector(`.sidebar-item[data-label-id="${activeFilter}"]`);
      btn?.classList.add("active");
      btn?.closest(".sidebar-label-row")?.classList.add("active");
    }
    renderLibrary();
  } else if (viewName === "drive") {
    document.getElementById("nav-drive-browser")?.classList.add("active");
    if (!driveBrowserLoaded) loadDriveBrowser(true);
  } else if (viewName === "collections") {
    document.getElementById("nav-collections")?.classList.add("active");
    loadCollectionsView();
  }

  closeAllPopovers();
}

function renderSidebarLabels() {
  const allCount = document.getElementById("count-all-videos");
  const myCount = document.getElementById("count-my-uploads");
  const unlCount = document.getElementById("count-unlabeled");
  if (allCount) allCount.textContent = currentVideos.length;
  if (myCount && currentUser) {
    myCount.textContent = currentVideos.filter((v) => v.ownerId === currentUser.userId).length;
  }
  if (unlCount) unlCount.textContent = currentVideos.filter((v) => getVideoLabels(v).length === 0).length;

  const list = document.getElementById("sidebar-labels-list");
  if (!list) return;
  list.innerHTML = "";
  const isAdmin = isAdminUser();

  labels.forEach((lbl) => {
    const cnt = currentVideos.filter((v) => getVideoLabels(v).includes(lbl.id)).length;
    const isAct = activeView === "library" && activeFilter === lbl.id;

    const row = document.createElement("div");
    row.className = `sidebar-label-row ${isAct ? "active" : ""}`;

    const btn = document.createElement("button");
    btn.className = `sidebar-item ${isAct ? "active" : ""}`;
    btn.dataset.labelId = lbl.id;
    btn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5" fill="currentColor"/></svg>
      <span class="sidebar-item-label">${escapeHtml(lbl.title)}</span>
      <span class="sidebar-count">${cnt}</span>
    `;
    btn.addEventListener("click", () => switchView("library", lbl.id));
    row.appendChild(btn);

    const canManageLabel = isAdmin || Boolean(lbl.personal);
    if (canManageLabel) {
      const moreBtn = document.createElement("button");
      moreBtn.className = "label-more-btn";
      moreBtn.title = "Rename or delete label";
      moreBtn.textContent = "⋯";
      moreBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const choice = prompt(`Label "${lbl.title}" — type a new name to rename, or type DELETE to remove this label:`, lbl.title);
        if (!choice) return;
        if (choice.trim().toUpperCase() === "DELETE") {
          const r = await fetch(`${API_BASE}/user/labels/${encodeURIComponent(lbl.id)}`, {
            method: "DELETE",
            headers: authHeaders()
          });
          if (r.ok) {
            labels = labels.filter((l) => l.id !== lbl.id);
            if (activeFilter === lbl.id) activeFilter = "all";
            renderSidebarLabels();
            renderLibrary();
            showToast("Label deleted", "info");
          } else {
            showToast("Could not delete label", "error");
          }
        } else if (choice.trim() !== lbl.title) {
          const nextName = choice.trim();
          const r = await fetch(`${API_BASE}/user/labels/${encodeURIComponent(lbl.id)}`, {
            method: "PUT",
            headers: authHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ title: nextName })
          });
          if (r.ok) {
            lbl.title = nextName;
            renderSidebarLabels();
            renderLibrary();
            showToast("Label renamed", "success");
          } else {
            showToast("Could not rename label", "error");
          }
        }
      });
      row.appendChild(moreBtn);
    }

    list.appendChild(row);
  });

  // Admin: also render all managed users' personal labels in "User Labels" section
  const userSec = document.getElementById("sidebar-user-labels-section");
  const userListEl = document.getElementById("sidebar-user-labels-list");
  if (userSec && userListEl) {
    if (isAdmin && userLabels.length > 0) {
      userSec.classList.remove("hidden");
      userListEl.innerHTML = "";
      userLabels.forEach((lbl) => {
        const cnt = currentVideos.filter((v) => getVideoLabels(v).includes(lbl.id)).length;
        const isAct = activeView === "library" && activeFilter === lbl.id;
        const row = document.createElement("div");
        row.className = `sidebar-label-row ${isAct ? "active" : ""}`;

        const btn = document.createElement("button");
        btn.className = `sidebar-item ${isAct ? "active" : ""}`;
        btn.dataset.labelId = lbl.id;
        btn.title = `${lbl.title} (by ${lbl.ownerName || lbl.ownerUsername})`;
        btn.innerHTML = `
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5" fill="currentColor"/></svg>
          <span class="sidebar-item-label">${escapeHtml(lbl.title)} <span style="opacity:0.65;font-size:11px;">· ${escapeHtml(lbl.ownerName || lbl.ownerUsername)}</span></span>
          <span class="sidebar-count">${cnt}</span>
        `;
        btn.addEventListener("click", () => switchView("library", lbl.id));
        row.appendChild(btn);

        const moreBtn = document.createElement("button");
        moreBtn.className = "label-more-btn";
        moreBtn.title = "Rename or delete user label";
        moreBtn.textContent = "⋯";
        moreBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          const choice = prompt(`User label "${lbl.title}" (${lbl.ownerName}) — type a new name or DELETE:`, lbl.title);
          if (!choice) return;
          if (choice.trim().toUpperCase() === "DELETE") {
            const r = await fetch(`${API_BASE}/user/labels/${encodeURIComponent(lbl.id)}`, { method: "DELETE", headers: authHeaders() });
            if (r.ok) {
              userLabels = userLabels.filter((l) => l.id !== lbl.id);
              if (activeFilter === lbl.id) activeFilter = "all";
              renderSidebarLabels();
              renderLibrary();
              showToast("User label deleted", "info");
            }
          } else if (choice.trim() !== lbl.title) {
            const nextName = choice.trim();
            const r = await fetch(`${API_BASE}/user/labels/${encodeURIComponent(lbl.id)}`, {
              method: "PUT",
              headers: authHeaders({ "Content-Type": "application/json" }),
              body: JSON.stringify({ title: nextName })
            });
            if (r.ok) {
              lbl.title = nextName;
              renderSidebarLabels();
              renderLibrary();
              showToast("User label renamed", "success");
            }
          }
        });
        row.appendChild(moreBtn);
        userListEl.appendChild(row);
      });
    } else {
      userSec.classList.add("hidden");
    }
  }
}

// Sidebar & Topbar Events
document.getElementById("navbar-signin-btn")?.addEventListener("click", () => openModal("admin-modal"));
document.getElementById("sidebar-toggle-btn")?.addEventListener("click", () => {
  document.getElementById("app-sidebar")?.classList.toggle("collapsed");
});
document.getElementById("nav-all-videos")?.addEventListener("click", () => switchView("library", "all"));
document.getElementById("nav-my-uploads")?.addEventListener("click", () => switchView("library", "mine"));
document.getElementById("nav-unlabeled")?.addEventListener("click", () => switchView("library", "unlabeled"));
document.getElementById("nav-drive-browser")?.addEventListener("click", () => switchView("drive"));
document.getElementById("nav-users-access")?.addEventListener("click", () => {
  switchView("settings");
  switchSettingsTab("users");
});
document.getElementById("nav-collections")?.addEventListener("click", () => switchView("collections"));
document.getElementById("menu-open-collections")?.addEventListener("click", () => switchView("collections"));
document.getElementById("menu-open-drive")?.addEventListener("click", () => switchView("drive"));
document.getElementById("back-from-collections-btn")?.addEventListener("click", () => switchView("library", activeFilter));
document.getElementById("settings-back-btn")?.addEventListener("click", () => switchView("library", activeFilter));

// My Account Dropdown
document.getElementById("account-menu-btn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  document.getElementById("account-dropdown")?.classList.toggle("hidden");
});

document.querySelectorAll("[data-settings-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchView("settings");
    switchSettingsTab(btn.dataset.settingsView);
  });
});

document.querySelectorAll(".settings-nav-btn[data-settings-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchSettingsTab(btn.dataset.settingsTab));
});

function switchSettingsTab(tab) {
  document.querySelectorAll(".settings-nav-btn[data-settings-tab]").forEach((b) => b.classList.toggle("active", b.dataset.settingsTab === tab));
  document.querySelectorAll(".settings-pane").forEach((p) => p.classList.toggle("active", p.id === `settings-pane-${tab}`));
  if (tab === "usage") refreshDriveStatus();
  if (tab === "users") loadUsersList();
}

function toggleDarkMode(enabled) {
  settings.darkMode = Boolean(enabled);
  applySettings();
  if (isAdminUser()) saveRemoteSettings();
}
document.getElementById("dark-mode-checkbox")?.addEventListener("change", (e) => toggleDarkMode(e.target.checked));
document.getElementById("profile-dark-mode-toggle")?.addEventListener("change", (e) => toggleDarkMode(e.target.checked));

document.getElementById("menu-logout-btn")?.addEventListener("click", () => {
  adminToken = null;
  currentUser = null;
  sessionStorage.removeItem("vg_admin_token");
  selectedVideoIds.clear();
  updateAdminVisibility();
  switchView("library", "all");
  loadDashboardData();
  showToast("Logged out", "info");
});

// ================= VIDEO LIBRARY GRID & EXACT STREAMABLE CARD =================

function getFilteredLibraryVideos() {
  const q = (document.getElementById("gallery-search")?.value || "").toLowerCase().trim();
  const sortMode = document.getElementById("gallery-sort-select")?.value || "newest";

  let list = currentVideos.filter((v) => {
    const vLabels = getVideoLabels(v);
    if (activeFilter === "mine" && currentUser && v.ownerId !== currentUser.userId) return false;
    if (activeFilter === "unlabeled" && vLabels.length > 0) return false;
    if (activeFilter !== "all" && activeFilter !== "unlabeled" && activeFilter !== "mine" && !vLabels.includes(activeFilter)) return false;
    if (q && !(v.title || "").toLowerCase().includes(q)) return false;
    return true;
  });

  if (sortMode === "plays") list = [...list].sort((a, b) => (b.plays || 0) - (a.plays || 0));
  else if (sortMode === "title-asc") list = [...list].sort((a, b) => (a.title || "").localeCompare(b.title || ""));
  else if (sortMode === "newest") list = [...list].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  return list;
}

function renderLibrary() {
  const loggedIn = isAuthenticated();
  const isAdmin = isAdminUser();
  const filtered = getFilteredLibraryVideos();
  const headingEl = document.getElementById("category-heading");
  const filterBarEl = document.querySelector(".filter-bar");

  if (!loggedIn) {
    headingEl.textContent = currentVideos.length > 0 ? `Public Videos (${filtered.length})` : "";
    if (filterBarEl) filterBarEl.classList.toggle("hidden", currentVideos.length === 0);
  } else {
    if (filterBarEl) filterBarEl.classList.remove("hidden");
    if (activeFilter === "all") headingEl.textContent = `All Videos (${filtered.length})`;
    else if (activeFilter === "mine") headingEl.textContent = `My uploads (${filtered.length})`;
    else if (activeFilter === "unlabeled") headingEl.textContent = `Unlabeled videos (${filtered.length})`;
    else {
      const lbl = getAllKnownLabels().find((l) => l.id === activeFilter);
      const ownerSuffix = lbl?.ownerName ? ` (${lbl.ownerName})` : "";
      headingEl.textContent = `${lbl ? lbl.title + ownerSuffix : "Label"} (${filtered.length})`;
    }
  }

  updateBulkBar();

  const container = document.getElementById("gallery-container");
  const pagBar = document.getElementById("pagination-bar");
  container.innerHTML = "";

  if (!loggedIn && currentVideos.length === 0) {
    pagBar.classList.add("hidden");
    container.innerHTML = `
      <div class="private-portal-gate">
        <div class="lock-icon-badge" style="margin-bottom:12px;">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </div>
        <h2>Private Video Portal</h2>
        <p class="muted-label">Sign in with your account to view authorized videos or upload your own. Direct shared video links work automatically.</p>
        <button id="gate-open-login-btn" class="st-btn st-btn-primary">Sign In</button>
      </div>`;
    container.querySelector("#gate-open-login-btn")?.addEventListener("click", () => openModal("admin-modal"));
    return;
  }

  if (filtered.length === 0) {
    pagBar.classList.add("hidden");
    container.innerHTML = `
      <div class="empty-state">
        <h3>No videos here yet</h3>
        <p class="muted-label">${canUserUpload() ? 'Click "Upload video" or paste a URL above to add your first video.' : "No matching videos found."}</p>
      </div>`;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / VIDEOS_PER_PAGE));
  if (currentPage > totalPages) currentPage = totalPages;
  const start = (currentPage - 1) * VIDEOS_PER_PAGE;
  const pageItems = filtered.slice(start, start + VIDEOS_PER_PAGE);

  const grid = document.createElement("div");
  grid.className = "video-grid";
  pageItems.forEach((v) => grid.appendChild(createStreamableVideoCard(v)));
  container.appendChild(grid);

  // Pagination (Streamable style: Previous | 1 2 3 ... | Next)
  if (totalPages > 1) {
    pagBar.innerHTML = "";
    const prev = document.createElement("button");
    prev.className = "page-btn";
    prev.textContent = "Previous";
    prev.disabled = currentPage <= 1;
    prev.onclick = () => { currentPage--; renderLibrary(); window.scrollTo({ top: 0, behavior: "smooth" }); };
    pagBar.appendChild(prev);

    for (let p = 1; p <= totalPages; p++) {
      if (totalPages > 7 && p > 3 && p < totalPages - 1 && Math.abs(p - currentPage) > 1) {
        if (p === 4 || p === totalPages - 2) {
          const dots = document.createElement("span");
          dots.className = "muted-label";
          dots.textContent = "...";
          pagBar.appendChild(dots);
        }
        continue;
      }
      const b = document.createElement("button");
      b.className = `page-btn ${p === currentPage ? "active" : ""}`;
      b.textContent = String(p);
      b.onclick = () => { currentPage = p; renderLibrary(); window.scrollTo({ top: 0, behavior: "smooth" }); };
      pagBar.appendChild(b);
    }

    const next = document.createElement("button");
    next.className = "page-btn";
    next.textContent = "Next";
    next.disabled = currentPage >= totalPages;
    next.onclick = () => { currentPage++; renderLibrary(); window.scrollTo({ top: 0, behavior: "smooth" }); };
    pagBar.appendChild(next);
    pagBar.classList.remove("hidden");
  } else {
    pagBar.classList.add("hidden");
  }
}

function createStreamableVideoCard(video) {
  const loggedIn = isAuthenticated();
  const isAdmin = isAdminUser();
  const canEdit = canEditVideo(video);
  const isSelected = selectedVideoIds.has(video.id);
  const thumbUrl = getVideoThumbnail(video);
  const soloUrl = getSoloWatchUrl(video);
  const shortDisplay = soloUrl.replace(/^https?:\/\//, "");
  const vLabels = getVideoLabels(video);
  const allKnown = getAllKnownLabels();
  const labelNames = vLabels.map((id) => {
    const found = allKnown.find((l) => l.id === id);
    if (!found) return null;
    return isAdmin && found.ownerName ? `${found.title} (${found.ownerName})` : found.title;
  }).filter(Boolean);
  const labelText = labelNames.length > 0 ? labelNames.join(", ") : "None";

  const vis = video.privacy?.visibility || "unlisted";
  let privacyBadge = "";
  let privacyBadgeClass = "";
  if (canEdit) {
    if (vis === "public") { privacyBadge = "Public"; privacyBadgeClass = "public"; }
    else if (vis === "private") { privacyBadge = "Private"; privacyBadgeClass = "private"; }
    else if (video.privacy?.hasPassword) { privacyBadge = "Password"; }
  }

  const ownerBadgeHtml = isAdmin && video.ownerId && video.ownerId !== "admin"
    ? `<span class="card-owner-tag">By ${escapeHtml(video.ownerName || video.ownerId)}</span>`
    : (loggedIn && !isAdmin && !canEdit ? `<span class="card-owner-tag">View only</span>` : "");

  const card = document.createElement("article");
  card.className = `video-card ${isSelected ? "selected" : ""}`;

  card.innerHTML = `
    <div class="card-thumb-wrap">
      <div class="card-thumb">
        ${thumbUrl ? "" : `<svg class="thumb-placeholder" width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`}
      </div>
      ${canEdit ? `<input type="checkbox" class="card-checkbox" ${isSelected ? "checked" : ""} aria-label="Select video" />` : ""}
      <button class="card-views-badge" title="View analytics">${video.plays || 0} ${video.plays === 1 ? "view" : "views"}</button>
      ${privacyBadge ? `<span class="card-privacy-badge ${privacyBadgeClass}">${privacyBadge}</span>` : ""}
      ${video.duration ? `<span class="card-duration">${escapeHtml(video.duration)}</span>` : ""}
      <div class="card-play-overlay">
        <div class="card-play-circle">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
        </div>
      </div>
    </div>

    <div class="card-meta-block">
      <input type="text" class="card-title-input" value="${escapeHtml(video.title || "")}" placeholder="${canEdit ? "Add a title" : "Untitled"}" ${canEdit ? "" : "readonly"} />

      <div class="card-link-row">
        <a class="card-shortlink" href="${soloUrl}" target="_blank" rel="noopener" title="${soloUrl}">${escapeHtml(shortDisplay)}</a>
        <button class="copy-link-inline-btn">Copy Link</button>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          ${loggedIn ? `
          <button class="card-label-pill" title="${canEdit ? "Edit labels" : "Assigned labels"}" ${canEdit ? "" : "style='cursor:default;'"}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5" fill="currentColor"/></svg>
            <span>${escapeHtml(labelText)}</span>
          </button>` : ""}
          ${ownerBadgeHtml}
        </div>
        ${canEdit ? `<button class="card-in-portal-btn" title="In Portal — click to remove from portal (keeps file in Google Drive)">✓ In Portal &times;</button>` : ""}
      </div>

      ${isAdmin && video.driveFileId ? `
      <div class="card-drive-loc-row">
        <span class="card-drive-path" title="Google Drive location">📁 Loading Drive path...</span>
        <a class="drive-open-btn card-drive-folder-link" href="https://drive.google.com/file/d/${encodeURIComponent(video.driveFileId)}/view" target="_blank" rel="noopener" title="Open containing folder in Google Drive">Open Drive ↗</a>
      </div>` : ""}
    </div>

    <div class="card-action-bar">
      <button class="card-bar-btn btn-embed" title="Embed video">&lt;/&gt; Embed</button>
      <button class="card-bar-btn btn-download" title="Download MP4 or Audio MP3">⬇ Download</button>
      <div class="dropdown-wrap">
        <button class="card-bar-btn btn-more" title="More options">⋯ More</button>
        <div class="card-dropdown-menu hidden more-menu">
          <button class="card-menu-item opt-analytics">Analytics</button>
          ${isAdmin ? `<button class="card-menu-item opt-toggle-public">${vis === "public" ? "🔒 Hide from Public Page" : "🌐 Show on Public Page"}</button>` : ""}
          ${isAdmin && video.driveFileId ? `<a class="card-menu-item opt-drive-folder" href="https://drive.google.com/file/d/${encodeURIComponent(video.driveFileId)}/view" target="_blank" rel="noopener" style="text-decoration:none;">📁 Open Drive Folder ↗</a>` : ""}
          ${canEdit ? `
            <button class="card-menu-item opt-thumb">Edit thumbnail</button>
            <button class="card-menu-item opt-labels">Edit labels</button>
            <button class="card-menu-item opt-privacy">Privacy</button>
            ${canUserUpload() ? `<button class="card-menu-item opt-replace">Replace video</button>` : ""}
          ` : ""}
          <button class="card-menu-item opt-dl-links">Download links</button>
          ${canEdit ? `<button class="card-menu-item warn opt-remove-portal" title="Keep original file in Google Drive">✕ Remove from Portal</button>` : ""}
          ${canEdit ? `<button class="card-menu-item danger opt-delete">Delete</button>` : ""}
        </div>
      </div>
    </div>
  `;

  if (thumbUrl) {
    const tEl = card.querySelector(".card-thumb");
    const img = new Image();
    img.onload = () => { tEl.style.backgroundImage = `url('${thumbUrl.replace(/'/g, "\\'")}')`; };
    img.onerror = () => {
      tEl.innerHTML = `<svg class="thumb-placeholder" width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
    };
    img.src = thumbUrl;
  }

  // Click thumbnail -> play in modal
  card.querySelector(".card-thumb-wrap").addEventListener("click", (e) => {
    if (e.target.closest(".card-checkbox") || e.target.closest(".card-views-badge")) return;
    openPlayerModal(video);
  });

  // Bulk Checkbox
  card.querySelector(".card-checkbox")?.addEventListener("change", (e) => {
    if (e.target.checked) selectedVideoIds.add(video.id);
    else selectedVideoIds.delete(video.id);
    card.classList.toggle("selected", e.target.checked);
    updateBulkBar();
  });

  // Views badge -> Analytics modal
  card.querySelector(".card-views-badge").addEventListener("click", (e) => {
    e.stopPropagation();
    openAnalyticsModal(video);
  });

  // Inline title auto-save (Owner or Admin only)
  if (canEdit) {
    const titleInput = card.querySelector(".card-title-input");
    let lastSaved = video.title || "";
    const commitTitle = async () => {
      const next = titleInput.value.trim();
      if (next === lastSaved) return;
      lastSaved = next;
      video.title = next;
      const r = await fetch(`${API_BASE}/edit-video`, {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ id: video.id, title: next })
      });
      if (r.ok) showToast("Title saved", "success", 1600);
      else showToast("Not allowed to edit this video", "error");
    };
    titleInput.addEventListener("blur", commitTitle);
    titleInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); titleInput.blur(); } });
  }

  // Copy Solo Link
  card.querySelector(".copy-link-inline-btn").addEventListener("click", () => {
    copyToClipboard(soloUrl, "Solo watch link copied!");
  });

  // Label selector pill (Owner or Admin only)
  card.querySelector(".card-label-pill")?.addEventListener("click", () => {
    if (!canEdit) return;
    openLabelsModal([video.id], vLabels);
  });

  // Bottom 3-Button Bar
  card.querySelector(".btn-embed").addEventListener("click", () => openEmbedModal(video));
  card.querySelector(".btn-download").addEventListener("click", () => openDownloadModal(video));

  // More Menu
  const moreMenu = card.querySelector(".more-menu");
  card.querySelector(".btn-more").addEventListener("click", (e) => {
    e.stopPropagation();
    const hidden = moreMenu.classList.contains("hidden");
    closeAllPopovers();
    if (hidden) moreMenu.classList.remove("hidden");
  });

  card.querySelector(".opt-analytics").addEventListener("click", () => { closeAllPopovers(); openAnalyticsModal(video); });
  card.querySelector(".opt-toggle-public")?.addEventListener("click", async () => {
    closeAllPopovers();
    const nextVis = vis === "public" ? "unlisted" : "public";
    await fetch(`${API_BASE}/video/${encodeURIComponent(video.id)}/privacy`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        useDefault: false,
        visibility: nextVis,
        allowDownload: video.privacy?.allowDownload !== false,
        allowShare: video.privacy?.allowShare !== false
      })
    });
    await refreshVideosQuiet();
    renderLibrary();
    showToast(nextVis === "public" ? "Video is now shown on Public Page" : "Video hidden from Public Page (Link Only)", "success");
  });
  card.querySelector(".opt-thumb")?.addEventListener("click", () => { closeAllPopovers(); openThumbModal(video); });
  card.querySelector(".opt-labels")?.addEventListener("click", () => { closeAllPopovers(); openLabelsModal([video.id], vLabels); });
  card.querySelector(".opt-privacy")?.addEventListener("click", () => { closeAllPopovers(); openPrivacyModal(video); });
  card.querySelector(".opt-replace")?.addEventListener("click", () => { closeAllPopovers(); openReplaceModal(video); });
  card.querySelector(".opt-dl-links").addEventListener("click", () => { closeAllPopovers(); openDownloadModal(video); });
  card.querySelector(".card-in-portal-btn")?.addEventListener("click", (e) => { e.stopPropagation(); removeFromPortal(video); });
  card.querySelector(".opt-remove-portal")?.addEventListener("click", () => { closeAllPopovers(); removeFromPortal(video); });
  card.querySelector(".opt-delete")?.addEventListener("click", () => { closeAllPopovers(); deleteSingleVideo(video); });

  // Admin: Resolve and display exact Google Drive folder path + direct folder link
  if (isAdmin && video.driveFileId) {
    resolveDriveLocation(video.driveFileId).then((loc) => {
      if (!loc) return;
      const pathEl = card.querySelector(".card-drive-path");
      const linkEl = card.querySelector(".card-drive-folder-link");
      const menuLinkEl = card.querySelector(".opt-drive-folder");
      if (pathEl) {
        pathEl.textContent = `📁 ${loc.folderPath}`;
        pathEl.title = loc.folderPath;
      }
      if (linkEl && loc.folderUrl) linkEl.href = loc.folderUrl;
      if (menuLinkEl && loc.folderUrl) menuLinkEl.href = loc.folderUrl;
    });
  }

  return card;
}

async function resolveDriveLocation(fileId) {
  if (!fileId || !isAdminUser()) return null;
  if (driveLocationCache.has(fileId)) return driveLocationCache.get(fileId);
  try {
    const res = await fetch(`${API_BASE}/drive/location/${encodeURIComponent(fileId)}`, { headers: authHeaders() });
    if (!res.ok) return null;
    const data = await res.json();
    driveLocationCache.set(fileId, data);
    return data;
  } catch {
    return null;
  }
}

// Search & Sort Controls
document.getElementById("search-toggle-btn")?.addEventListener("click", () => {
  const input = document.getElementById("gallery-search");
  input.classList.toggle("hidden");
  if (!input.classList.contains("hidden")) input.focus();
  else { input.value = ""; renderLibrary(); }
});
document.getElementById("gallery-search")?.addEventListener("input", () => { currentPage = 1; renderLibrary(); });
document.getElementById("gallery-sort-select")?.addEventListener("change", () => { currentPage = 1; renderLibrary(); });

// ================= BULK SELECTION BAR =================

function updateBulkBar() {
  const bar = document.getElementById("bulk-bar");
  const count = selectedVideoIds.size;
  if (!bar) return;
  bar.classList.toggle("hidden", count === 0);
  document.getElementById("bulk-count-text").textContent = `${count} ${count === 1 ? "item" : "items"} selected`;
  document.getElementById("bulk-share-collection-btn").disabled = count < 2;
}

document.getElementById("bulk-clear-btn")?.addEventListener("click", () => {
  selectedVideoIds.clear();
  renderLibrary();
});

document.getElementById("bulk-edit-labels-btn")?.addEventListener("click", () => {
  openLabelsModal(Array.from(selectedVideoIds), []);
});

document.getElementById("bulk-share-collection-btn")?.addEventListener("click", async () => {
  const ids = Array.from(selectedVideoIds);
  if (ids.length < 2) return;
  const title = prompt("Collection title:", "Shared Collection");
  if (title === null) return;
  const res = await fetch(`${API_BASE}/collections`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ title: title.trim() || "Untitled collection", videoIds: ids })
  });
  if (res.ok) {
    const col = await res.json();
    const url = getCollectionUrl(col.code);
    selectedVideoIds.clear();
    renderLibrary();
    copyToClipboard(url, "Collection created & link copied!");
  }
});

document.getElementById("bulk-remove-portal-btn")?.addEventListener("click", async () => {
  const ids = Array.from(selectedVideoIds);
  if (ids.length === 0) return;
  if (!confirm(`Remove ${ids.length} selected video(s) from the portal?\n\nThe original files will stay safe in Google Drive.`)) return;
  const removedDriveIds = currentVideos.filter((v) => selectedVideoIds.has(v.id) && v.driveFileId).map((v) => v.driveFileId);
  const res = await fetch(`${API_BASE}/bulk-delete`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ ids, deleteFromDrive: false })
  });
  if (!res.ok) return showToast("Failed to remove selected videos", "error");
  syncDriveStateAfterRemoval(removedDriveIds);
  selectedVideoIds.clear();
  await loadDashboardData();
  showToast(`Removed ${ids.length} video(s) from Portal (kept in Drive)`, "success");
});

document.getElementById("bulk-delete-btn")?.addEventListener("click", async () => {
  const ids = Array.from(selectedVideoIds);
  if (ids.length === 0) return;
  if (!confirm(`Remove ${ids.length} selected video(s) from the portal?`)) return;
  const trashDrive = confirm("Also move Google Drive files to Trash? (Cancel = keep files in Drive)");
  const removedDriveIds = currentVideos.filter((v) => selectedVideoIds.has(v.id) && v.driveFileId).map((v) => v.driveFileId);
  await fetch(`${API_BASE}/bulk-delete`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ ids, deleteFromDrive: trashDrive })
  });
  syncDriveStateAfterRemoval(removedDriveIds);
  selectedVideoIds.clear();
  await loadDashboardData();
  showToast(`Deleted ${ids.length} video(s)`, "info");
});

// ================= UPLOAD BANNER & PASTE URL =================

const uploadBanner = document.getElementById("upload-banner");
const uploadFileInput = document.getElementById("upload-file-input");

document.getElementById("upload-video-cta")?.addEventListener("click", () => uploadFileInput?.click());
uploadBanner?.addEventListener("dragover", (e) => { e.preventDefault(); uploadBanner.classList.add("dragover"); });
uploadBanner?.addEventListener("dragleave", () => uploadBanner.classList.remove("dragover"));
uploadBanner?.addEventListener("drop", (e) => {
  e.preventDefault();
  uploadBanner.classList.remove("dragover");
  if (e.dataTransfer?.files?.length) uploadFilesToDrive(Array.from(e.dataTransfer.files));
});
uploadFileInput?.addEventListener("change", (e) => {
  if (e.target.files?.length) { uploadFilesToDrive(Array.from(e.target.files)); e.target.value = ""; }
});

document.getElementById("paste-url-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!adminToken) return;
  const input = document.getElementById("paste-url-input");
  const url = input.value.trim();
  if (!url) return;

  const sectionIds = activeFilter !== "all" && activeFilter !== "unlabeled" ? [activeFilter] : [];
  const res = await fetch(`${API_BASE}/add-video`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ title: "New Video", url, sectionIds })
  });
  if (res.ok) {
    input.value = "";
    await loadDashboardData();
    showToast("Video added from URL!", "success");
  } else {
    const err = await res.json().catch(() => ({}));
    showToast(err.error || "Could not add URL", "error");
  }
});

async function uploadChunkedToGoogleDrive(file, sectionId, onProgress) {
  const initRes = await fetch(`${API_BASE}/drive/upload/init`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ fileName: file.name, mimeType: file.type || "video/mp4", fileSize: file.size, sectionId })
  });
  if (initRes.status === 401) { handleExpiredSession(); throw new Error("Session expired"); }
  const initData = await initRes.json();
  if (!initRes.ok) throw new Error(initData.error || "Upload init failed");

  let offset = 0;
  let uploadedFile = null;
  while (offset < file.size) {
    const end = Math.min(offset + UPLOAD_CHUNK_SIZE, file.size);
    const chunk = file.slice(offset, end);
    const range = `bytes ${offset}-${end - 1}/${file.size}`;
    let result = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetch(`${API_BASE}/drive/upload/chunk`, {
          method: "PUT",
          headers: authHeaders({
            "Content-Type": file.type || "video/mp4",
            "X-Upload-Url": initData.uploadUrl,
            "X-Content-Range": range
          }),
          body: chunk
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || "Chunk failed");
        result = d;
        break;
      } catch (e) {
        if (attempt === 3) throw e;
        await new Promise((res) => setTimeout(res, 700 * attempt));
      }
    }

    offset = end;
    if (onProgress) onProgress(Math.round((offset / file.size) * 100), offset);
    if (result?.complete && result?.file) uploadedFile = result.file;
  }

  if (!uploadedFile?.id) throw new Error("Google Drive did not return file ID");
  return uploadedFile;
}

function extractLocalVideoMetadata(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const vid = document.createElement("video");
    vid.preload = "metadata";
    vid.muted = true;
    vid.playsInline = true;
    let done = false;
    const finish = (r) => { if (done) return; done = true; URL.revokeObjectURL(url); resolve(r); };
    const timer = setTimeout(() => finish({ duration: "", thumbnail: null }), 7000);

    vid.onloadedmetadata = () => {
      const dur = formatDurationSeconds(vid.duration);
      const t = Math.min(Math.max(vid.duration * 0.15, 0.5), Math.max(0, vid.duration - 0.5));
      if (Number.isFinite(t) && t > 0) vid.currentTime = t;
      else { clearTimeout(timer); finish({ duration: dur, thumbnail: null }); }
    };
    vid.onseeked = () => {
      clearTimeout(timer);
      try {
        const w = 640;
        const h = vid.videoWidth ? Math.round((vid.videoHeight / vid.videoWidth) * w) : 360;
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        c.getContext("2d").drawImage(vid, 0, 0, w, h);
        finish({ duration: formatDurationSeconds(vid.duration), thumbnail: c.toDataURL("image/jpeg", 0.78) });
      } catch {
        finish({ duration: formatDurationSeconds(vid.duration), thumbnail: null });
      }
    };
    vid.onerror = () => { clearTimeout(timer); finish({ duration: "", thumbnail: null }); };
    vid.src = url;
  });
}

async function uploadFilesToDrive(files) {
  const queue = document.getElementById("upload-queue");
  queue.classList.remove("hidden");
  const targetLabelId = activeFilter !== "all" && activeFilter !== "unlabeled" ? activeFilter : "";

  for (const file of files) {
    const item = document.createElement("div");
    item.className = "upload-item";
    item.innerHTML = `
      <div class="upload-item-top">
        <strong>${escapeHtml(file.name)} (${formatBytes(file.size)})</strong>
        <span class="up-status muted-label">Capturing preview...</span>
      </div>
      <div class="progress-track"><div class="progress-fill"></div></div>`;
    queue.prepend(item);

    const statusEl = item.querySelector(".up-status");
    const fillEl = item.querySelector(".progress-fill");

    try {
      const meta = await extractLocalVideoMetadata(file);
      statusEl.textContent = "Uploading to Google Drive...";
      const uploaded = await uploadChunkedToGoogleDrive(file, targetLabelId, (pct, bytes) => {
        fillEl.style.width = `${pct}%`;
        statusEl.textContent = `${pct}% (${formatBytes(bytes)} / ${formatBytes(file.size)})`;
      });

      statusEl.textContent = "Finishing...";
      const comp = await fetch(`${API_BASE}/drive/upload/complete`, {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          driveFileId: uploaded.id,
          fileName: file.name,
          title: file.name.replace(/\.[^/.]+$/, "").replace(/_/g, " "),
          duration: meta.duration,
          thumbnail: meta.thumbnail,
          size: file.size,
          sectionIds: targetLabelId ? [targetLabelId] : []
        })
      });
      if (!comp.ok) throw new Error("Finalize failed");
      fillEl.style.width = "100%";
      fillEl.classList.add("done");
      statusEl.textContent = "Uploaded to Drive!";
      showToast(`Uploaded "${file.name}"`, "success");
    } catch (err) {
      fillEl.classList.add("failed");
      statusEl.textContent = `Error: ${err.message}`;
      showToast(err.message, "error");
    }
  }

  driveBrowserLoaded = false;
  await loadDashboardData();
}

// ================= FULL GOOGLE DRIVE BROWSER & COLLAPSIBLE FOLDER TREE =================

async function fetchDriveFolderChildren(parentId, forceRefresh = false) {
  if (!forceRefresh && driveChildrenCache.has(parentId)) return driveChildrenCache.get(parentId);
  driveLoadingNodes.add(parentId);
  renderDriveFolderTree();
  try {
    const refreshParam = forceRefresh ? "&refresh=1" : "";
    const res = await fetch(`${API_BASE}/drive/folders?parentId=${encodeURIComponent(parentId)}${refreshParam}`, { headers: authHeaders() });
    if (res.status === 401) { handleExpiredSession(); return []; }
    const data = await res.json();
    if (data.rootFolderId) driveUploadRootFolderId = data.rootFolderId;
    const list = Array.isArray(data.folders) ? data.folders : [];
    driveChildrenCache.set(parentId, list);
    return list;
  } catch {
    return [];
  } finally {
    driveLoadingNodes.delete(parentId);
    renderDriveFolderTree();
  }
}

async function initDriveFolderTree(forceRefresh = false) {
  if (!forceRefresh && driveTreeLoaded) {
    renderDriveFolderTree();
    return;
  }
  driveTreeLoaded = true;
  await Promise.all([
    fetchDriveFolderChildren("root", forceRefresh),
    fetchDriveFolderChildren("__computers__", forceRefresh)
  ]);
}

function renderDriveFolderTree() {
  const treeEl = document.getElementById("drive-folder-tree");
  if (!treeEl) return;
  treeEl.innerHTML = "";

  // Shortcut 1: All Drive Videos (entire Drive)
  const allRow = document.createElement("div");
  allRow.className = `tree-node-row ${selectedDriveFolderId === "" ? "active" : ""}`;
  allRow.innerHTML = `
    <span class="tree-chevron-btn empty">•</span>
    <button class="tree-folder-btn">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>
      <span class="tree-folder-name">All Drive Videos</span>
    </button>`;
  allRow.querySelector(".tree-folder-btn").addEventListener("click", () => selectDriveFolder("", "All Drive Videos"));
  treeEl.appendChild(allRow);

  // Shortcut 2: Video Portal Upload Folder (if known)
  if (driveUploadRootFolderId) {
    const upRow = document.createElement("div");
    upRow.className = `tree-node-row ${selectedDriveFolderId === driveUploadRootFolderId ? "active" : ""}`;
    upRow.innerHTML = `
      <span class="tree-chevron-btn empty">★</span>
      <button class="tree-folder-btn">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
        <span class="tree-folder-name">Video Portal (Uploads)</span>
      </button>`;
    upRow.querySelector(".tree-folder-btn").addEventListener("click", () => selectDriveFolder(driveUploadRootFolderId, "My Drive › Video Portal"));
    treeEl.appendChild(upRow);
  }

  // Recursive My Drive Folder Tree
  treeEl.appendChild(buildTreeNode({ id: "root", name: "My Drive" }, "My Drive"));

  // Recursive Computers (Synced Desktop Folders) Tree
  treeEl.appendChild(buildTreeNode({ id: "__computers__", name: "Computers", isComputerIcon: true }, "Computers"));
}

function buildTreeNode(folder, pathLabel) {
  const wrapper = document.createElement("div");
  const isExpanded = expandedDriveFolders.has(folder.id);
  const isLoading = driveLoadingNodes.has(folder.id);
  const cachedChildren = driveChildrenCache.get(folder.id);
  const knownEmpty = Array.isArray(cachedChildren) && cachedChildren.length === 0;

  const row = document.createElement("div");
  row.className = `tree-node-row ${selectedDriveFolderId === folder.id ? "active" : ""}`;

  const chevBtn = document.createElement("button");
  chevBtn.className = `tree-chevron-btn ${isExpanded ? "expanded" : ""} ${knownEmpty ? "empty" : ""}`;
  chevBtn.title = isExpanded ? "Collapse folder" : "Expand folder";
  chevBtn.textContent = knownEmpty ? "•" : "▸";
  chevBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (knownEmpty) return;
    if (expandedDriveFolders.has(folder.id)) {
      expandedDriveFolders.delete(folder.id);
      renderDriveFolderTree();
    } else {
      expandedDriveFolders.add(folder.id);
      if (!driveChildrenCache.has(folder.id)) {
        await fetchDriveFolderChildren(folder.id);
      } else {
        renderDriveFolderTree();
      }
    }
  });

  const folderBtn = document.createElement("button");
  folderBtn.className = "tree-folder-btn";
  folderBtn.title = pathLabel;
  const isComputerNode = folder.isComputerIcon || folder.id === "__computers__" || (pathLabel.startsWith("Computers › ") && pathLabel.split(" › ").length === 2);
  const iconSvg = isComputerNode
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
  folderBtn.innerHTML = `
    ${iconSvg}
    <span class="tree-folder-name">${escapeHtml(folder.name)}</span>
  `;
  folderBtn.addEventListener("click", async () => {
    // Also expand on click if not loaded yet so navigating feels effortless
    if (!expandedDriveFolders.has(folder.id)) {
      expandedDriveFolders.add(folder.id);
      if (!driveChildrenCache.has(folder.id)) fetchDriveFolderChildren(folder.id);
    }
    selectDriveFolder(folder.id, pathLabel);
  });

  row.appendChild(chevBtn);
  row.appendChild(folderBtn);
  wrapper.appendChild(row);

  if (isExpanded) {
    const childContainer = document.createElement("div");
    childContainer.className = "tree-children";

    if (isLoading) {
      childContainer.innerHTML = `<div class="tree-loading-row">Loading subfolders...</div>`;
    } else if (Array.isArray(cachedChildren) && cachedChildren.length > 0) {
      cachedChildren.forEach((child) => {
        childContainer.appendChild(buildTreeNode(child, `${pathLabel} › ${child.name}`));
      });
    } else if (Array.isArray(cachedChildren) && cachedChildren.length === 0) {
      childContainer.innerHTML = `<div class="tree-loading-row">No subfolders</div>`;
    }

    wrapper.appendChild(childContainer);
  }

  return wrapper;
}

function updateDriveFolderActionsBar() {
  const bar = document.getElementById("drive-folder-actions-bar");
  if (!bar) return;
  const isSpecificFolder = Boolean(selectedDriveFolderId) && selectedDriveFolderId !== "__computers__";
  bar.classList.toggle("hidden", !isSpecificFolder);
  if (!isSpecificFolder) return;

  const folderName = (selectedDrivePath || "Folder").split(" › ").pop() || "Folder";
  const lblEl = document.getElementById("drive-folder-actions-label");
  if (lblEl) lblEl.textContent = `📁 ${folderName}:`;

  const sel = document.getElementById("drive-folder-label-select");
  if (sel) {
    const prev = sel.value;
    sel.innerHTML = `<option value="">No label (Unlabeled)</option>` +
      `<option value="__create_from_folder__">+ Create label "${escapeHtml(folderName)}"</option>` +
      labels.map((l) => `<option value="${escapeHtml(l.id)}">Label: ${escapeHtml(l.title)}</option>`).join("");
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }
}

function selectDriveFolder(folderId, pathLabel) {
  selectedDriveFolderId = folderId;
  selectedDrivePath = pathLabel;
  const bc = document.getElementById("drive-breadcrumb");
  if (bc) bc.textContent = pathLabel;
  updateDriveFolderActionsBar();
  renderDriveFolderTree();
  loadDriveBrowser(true);
}

async function loadDriveBrowser(reset = true) {
  if (!adminToken) return;
  const grid = document.getElementById("drive-videos-grid");
  const moreWrap = document.getElementById("drive-load-more-wrap");

  if (reset) {
    driveVideos = [];
    driveNextPageToken = null;
    grid.innerHTML = `<div class="empty-state"><h3>Loading videos from Google Drive...</h3></div>`;
    initDriveFolderTree();
  }

  const q = (document.getElementById("drive-search-input")?.value || "").trim();
  const params = new URLSearchParams({ pageSize: "36" });
  if (q) params.set("q", q);
  if (selectedDriveFolderId) params.set("folderId", selectedDriveFolderId);
  if (!reset && driveNextPageToken) params.set("pageToken", driveNextPageToken);

  try {
    const res = await fetch(`${API_BASE}/drive/videos?${params.toString()}`, { headers: authHeaders() });
    if (res.status === 401) return handleExpiredSession();
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Drive load failed");

    driveVideos = reset ? data.files : [...driveVideos, ...data.files];
    driveNextPageToken = data.nextPageToken || null;
    driveBrowserLoaded = true;
    moreWrap.classList.toggle("hidden", !driveNextPageToken);
    renderDriveBrowserGrid();
  } catch (err) {
    grid.innerHTML = `<div class="empty-state"><h3>Could not load Google Drive</h3><p class="muted-label">${escapeHtml(err.message)}</p></div>`;
  }
}

document.getElementById("drive-tree-collapse-all")?.addEventListener("click", () => {
  expandedDriveFolders.clear();
  expandedDriveFolders.add("root");
  renderDriveFolderTree();
});

function renderDriveBrowserGrid() {
  const grid = document.getElementById("drive-videos-grid");
  grid.innerHTML = "";
  if (driveVideos.length === 0) {
    const hasSubfolders = selectedDriveFolderId && Array.isArray(driveChildrenCache.get(selectedDriveFolderId)) && driveChildrenCache.get(selectedDriveFolderId).length > 0;
    const hint = (selectedDriveFolderId === "__computers__" || hasSubfolders)
      ? `<p class="muted-label">Expand this folder in the tree on the left to browse its subfolders.</p>`
      : "";
    grid.innerHTML = `<div class="empty-state"><h3>No videos directly in this folder</h3>${hint}</div>`;
    return;
  }

  driveVideos.forEach((file) => {
    const card = document.createElement("div");
    card.className = `drive-card ${file.included ? "included" : ""}`;
    const thumbUrl = `${API_BASE}/thumb/gdrive:${encodeURIComponent(file.driveFileId)}`;
    const selSet = new Set(file.sectionIds || []);

    card.innerHTML = `
      <div class="card-thumb-wrap">
        <div class="card-thumb"></div>
        ${file.duration ? `<span class="card-duration">${escapeHtml(file.duration)}</span>` : ""}
      </div>
      <div class="drive-card-body">
        <div class="drive-card-head">
          <div class="drive-card-title">${escapeHtml(file.title)}</div>
          <span class="${file.included ? "pill-ok" : "pill-dim"}">${file.included ? "In Portal" : "Not Added"}</span>
        </div>
        <div class="muted-label" style="display:flex;justify-content:space-between;">
          <span>${formatBytes(file.size) || "Video"}</span>
          <a href="https://drive.google.com/file/d/${encodeURIComponent(file.driveFileId)}/view" target="_blank" style="color:#3b82f6;text-decoration:none;">Open in Drive ↗</a>
        </div>
        <div class="drive-labels-wrap">
          <label class="label-toggle-chip ${file.included && selSet.size === 0 ? "checked" : ""}">
            <input type="checkbox" class="chk-unlabeled" ${file.included ? "checked" : ""} />
            In Portal
          </label>
          ${labels.map((lbl) => `
            <label class="label-toggle-chip ${selSet.has(lbl.id) ? "checked" : ""}">
              <input type="checkbox" class="chk-label" value="${lbl.id}" ${selSet.has(lbl.id) ? "checked" : ""} />
              ${escapeHtml(lbl.title)}
            </label>`).join("")}
        </div>
      </div>`;

    const tEl = card.querySelector(".card-thumb");
    const img = new Image();
    img.onload = () => { tEl.style.backgroundImage = `url('${thumbUrl}')`; };
    img.src = thumbUrl;

    card.querySelector(".card-thumb-wrap").addEventListener("click", () => {
      openPlayerModal({
        id: file.portalId || `gdrive:${file.driveFileId}`,
        title: file.title,
        url: `gdrive:${file.driveFileId}`,
        source: "gdrive",
        driveFileId: file.driveFileId,
        shortCode: file.shortCode || file.driveFileId.slice(0, 6),
        size: file.size,
        duration: file.duration
      });
    });

    const syncCuration = async (included) => {
      const checkedLabels = Array.from(card.querySelectorAll(".chk-label:checked")).map((c) => c.value);
      const isInc = included !== undefined ? included : (checkedLabels.length > 0 || card.querySelector(".chk-unlabeled").checked);
      const res = await fetch(`${API_BASE}/drive/curate`, {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          driveFileId: file.driveFileId,
          name: file.name,
          title: file.title,
          duration: file.duration,
          size: file.size,
          createdTime: file.createdTime,
          sectionIds: isInc ? checkedLabels : [],
          included: isInc
        })
      });
      if (!res.ok) return showToast("Update failed", "error");
      const data = await res.json();
      file.included = isInc;
      file.sectionIds = isInc ? checkedLabels : [];
      if (data.video) { file.portalId = data.video.id; file.shortCode = data.video.shortCode; }
      card.classList.toggle("included", isInc);
      card.querySelector(".chk-unlabeled").checked = isInc;
      if (!isInc) card.querySelectorAll(".chk-label").forEach((c) => { c.checked = false; });
      card.querySelectorAll(".label-toggle-chip").forEach((l) => l.classList.toggle("checked", l.querySelector("input").checked));
      const pill = card.querySelector(".pill-ok, .pill-dim");
      pill.className = isInc ? "pill-ok" : "pill-dim";
      pill.textContent = isInc ? "In Portal" : "Not Added";
      await refreshVideosQuiet();
      showToast(isInc ? `Saved "${file.title}"` : `Removed "${file.title}" from portal`, "success", 1800);
    };

    card.querySelector(".chk-unlabeled").addEventListener("change", (e) => syncCuration(e.target.checked));
    card.querySelectorAll(".chk-label").forEach((chk) => chk.addEventListener("change", () => {
      const any = card.querySelectorAll(".chk-label:checked").length > 0;
      if (any) card.querySelector(".chk-unlabeled").checked = true;
      syncCuration(any || card.querySelector(".chk-unlabeled").checked);
    }));

    grid.appendChild(card);
  });
}

async function curateEntireDriveFolder(included) {
  if (!selectedDriveFolderId || selectedDriveFolderId === "__computers__") return;
  const folderName = (selectedDrivePath || "this folder").split(" › ").pop() || "this folder";
  const includeSubfolders = Boolean(document.getElementById("drive-folder-subfolders-chk")?.checked);
  const labelSel = document.getElementById("drive-folder-label-select");
  const chosenLabel = labelSel ? labelSel.value : "";

  const subNote = includeSubfolders ? " (including nested subfolders)" : "";
  const confirmMsg = included
    ? `Add ALL videos from "${folderName}"${subNote} to the portal?`
    : `Remove ALL videos from "${folderName}"${subNote} from the portal?\n\n(All original files stay safe in Google Drive.)`;
  if (!confirm(confirmMsg)) return;

  const addBtn = document.getElementById("drive-folder-add-btn");
  const remBtn = document.getElementById("drive-folder-remove-btn");
  if (addBtn) addBtn.disabled = true;
  if (remBtn) remBtn.disabled = true;
  const busyToast = showToast(included ? `Adding videos from "${folderName}"...` : `Removing videos from "${folderName}"...`, "info", 0);

  try {
    let sectionIds = [];
    if (included && chosenLabel === "__create_from_folder__") {
      // Reuse existing label with exact same name if it exists, otherwise create a new global label
      const existingLbl = labels.find((l) => (l.title || "").trim().toLowerCase() === folderName.trim().toLowerCase());
      if (existingLbl) {
        sectionIds = [existingLbl.id];
      } else {
        const lRes = await fetch(`${API_BASE}/user/labels`, {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ title: folderName.trim() })
        });
        if (!lRes.ok) throw new Error("Failed to create folder label");
        const lData = await lRes.json();
        if (lData.label?.id) {
          labels.push(lData.label);
          sectionIds = [lData.label.id];
        }
      }
    } else if (included && chosenLabel) {
      sectionIds = [chosenLabel];
    }

    const res = await fetch(`${API_BASE}/drive/curate-folder`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        folderId: selectedDriveFolderId,
        included,
        includeSubfolders,
        sectionIds
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Folder action failed");

    if (busyToast) busyToast.remove();
    if (included) {
      const parts = [];
      if (data.addedCount) parts.push(`${data.addedCount} added`);
      if (data.updatedCount) parts.push(`${data.updatedCount} labeled`);
      if (data.skippedCount) parts.push(`${data.skippedCount} already in portal`);
      showToast(
        data.totalFound === 0
          ? `No videos found in "${folderName}"${subNote}`
          : `"${folderName}": ${parts.join(", ") || `${data.totalFound} processed`}`,
        data.totalFound === 0 ? "info" : "success",
        4000
      );
    } else {
      showToast(
        `Removed ${data.removedCount || 0} video(s) from Portal (kept in Drive)`,
        "success",
        3500
      );
    }

    await refreshVideosQuiet();
    updateDriveFolderActionsBar();
    await loadDriveBrowser(true);
  } catch (err) {
    if (busyToast) busyToast.remove();
    showToast(err.message || "Folder update failed", "error");
  } finally {
    if (addBtn) addBtn.disabled = false;
    if (remBtn) remBtn.disabled = false;
  }
}

document.getElementById("drive-folder-add-btn")?.addEventListener("click", () => curateEntireDriveFolder(true));
document.getElementById("drive-folder-remove-btn")?.addEventListener("click", () => curateEntireDriveFolder(false));
document.getElementById("drive-search-btn")?.addEventListener("click", () => loadDriveBrowser(true));
document.getElementById("drive-refresh-btn")?.addEventListener("click", () => {
  driveChildrenCache.clear();
  driveTreeLoaded = false;
  initDriveFolderTree(true);
  loadDriveBrowser(true);
});
document.getElementById("drive-search-input")?.addEventListener("keydown", (e) => { if (e.key === "Enter") loadDriveBrowser(true); });
document.getElementById("drive-load-more-btn")?.addEventListener("click", () => loadDriveBrowser(false));

// ================= COLLECTIONS MANAGEMENT VIEW =================

async function loadCollectionsView() {
  const card = document.getElementById("collections-list-card");
  card.innerHTML = `<p class="muted-label">Loading collections...</p>`;
  const res = await fetch(`${API_BASE}/collections`, { headers: authHeaders() });
  if (!res.ok) { card.innerHTML = `<p class="muted-label">Could not load collections.</p>`; return; }
  collectionsList = await res.json();

  if (collectionsList.length === 0) {
    card.innerHTML = `<p class="muted-label">No collections yet. Select 2+ videos in your library and click "Share Collection".</p>`;
    return;
  }

  card.innerHTML = "";
  collectionsList.forEach((col) => {
    const url = getCollectionUrl(col.code);
    const row = document.createElement("div");
    row.className = "collection-row";
    row.innerHTML = `
      <div class="collection-row-meta">
        <strong>${escapeHtml(col.title)}</strong>
        <a href="${url}" target="_blank" style="font-size:12.5px;color:#3b82f6;text-decoration:none;">${escapeHtml(url)}</a>
        <span class="muted-label">${(col.videoIds || []).length} videos</span>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="st-btn st-btn-secondary st-btn-sm col-copy">Copy Link</button>
        <button class="st-btn st-btn-secondary st-btn-sm col-rename">Rename</button>
        <button class="st-btn st-btn-danger st-btn-sm col-del">Delete</button>
      </div>`;
    row.querySelector(".col-copy").onclick = () => copyToClipboard(url, "Collection link copied!");
    row.querySelector(".col-rename").onclick = async () => {
      const next = prompt("Collection title:", col.title);
      if (!next || !next.trim()) return;
      await fetch(`${API_BASE}/collection/${encodeURIComponent(col.code)}`, {
        method: "PUT",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ title: next.trim() })
      });
      loadCollectionsView();
    };
    row.querySelector(".col-del").onclick = async () => {
      if (!confirm(`Delete collection "${col.title}"?`)) return;
      await fetch(`${API_BASE}/collection/${encodeURIComponent(col.code)}`, { method: "DELETE", headers: authHeaders() });
      loadCollectionsView();
      showToast("Collection deleted", "info");
    };
    card.appendChild(row);
  });
}

// ================= MODALS: PLAYER, EMBED, DOWNLOAD, LABELS, THUMBNAIL, PRIVACY, REPLACE =================

function openModal(id) { document.getElementById(id)?.classList.remove("hidden"); }
function closeModal(id) {
  document.getElementById(id)?.classList.add("hidden");
  if (id === "player-modal") {
    const p = document.getElementById("player");
    const i = document.getElementById("iframe-player");
    p.pause(); p.removeAttribute("src"); i.removeAttribute("src");
    p.classList.add("hidden"); i.classList.add("hidden");
  }
  if (id === "thumb-modal") {
    const tv = document.getElementById("thumb-frame-video");
    tv.pause(); tv.removeAttribute("src");
  }
}

document.querySelectorAll("[data-close-modal]").forEach((el) => {
  el.addEventListener("click", () => closeModal(el.dataset.closeModal));
});

function closeAllPopovers() {
  document.getElementById("account-dropdown")?.classList.add("hidden");
  document.querySelectorAll(".card-dropdown-menu").forEach((m) => m.classList.add("hidden"));
}
document.addEventListener("click", closeAllPopovers);

// 1. Player Modal
function openPlayerModal(video) {
  modalPlayerVideo = video;
  document.getElementById("player-title").textContent = video.title || "Untitled Video";
  document.getElementById("player-stats-text").textContent = [
    video.plays !== undefined ? `${video.plays} views` : "",
    video.duration || "",
    formatBytes(video.size)
  ].filter(Boolean).join(" · ");
  const inPortal = Boolean(video.id) && !String(video.id).startsWith("gdrive:");
  const watchPageBtn = document.getElementById("player-watch-page-btn");
  if (watchPageBtn) {
    watchPageBtn.href = inPortal ? getSoloWatchUrl(video) : "#";
    watchPageBtn.classList.toggle("hidden", !inPortal);
  }
  const copyLinkBtn = document.getElementById("player-copy-link-btn");
  if (copyLinkBtn) copyLinkBtn.classList.toggle("hidden", !inPortal);

  // Admin: show Google Drive path + Open Folder button in Player Modal
  const locRow = document.getElementById("player-drive-loc-row");
  if (locRow) {
    if (isAdminUser() && video.driveFileId) {
      locRow.classList.remove("hidden");
      document.getElementById("player-drive-path").textContent = "📁 Loading Google Drive location...";
      const linkEl = document.getElementById("player-drive-folder-link");
      linkEl.href = `https://drive.google.com/file/d/${encodeURIComponent(video.driveFileId)}/view`;
      resolveDriveLocation(video.driveFileId).then((loc) => {
        if (!loc) return;
        document.getElementById("player-drive-path").textContent = `📁 ${loc.folderPath}`;
        if (loc.folderUrl) linkEl.href = loc.folderUrl;
      });
    } else {
      locRow.classList.add("hidden");
    }
  }

  const pb = getPlaybackSource(video, adminToken || null);
  const p = document.getElementById("player");
  const i = document.getElementById("iframe-player");
  const dlV = document.getElementById("player-download-video-btn");
  const dlA = document.getElementById("player-download-audio-btn");
  const rmPortalBtn = document.getElementById("player-remove-portal-btn");
  if (rmPortalBtn) {
    rmPortalBtn.classList.toggle("hidden", !(inPortal && canEditVideo(video)));
  }

  if (pb.type === "iframe") {
    p.classList.add("hidden");
    dlV.classList.add("hidden");
    dlA.classList.add("hidden");
    i.src = pb.url;
    i.classList.remove("hidden");
  } else {
    i.classList.add("hidden");
    p.src = pb.url;
    p.classList.remove("hidden");
    dlV.classList.toggle("hidden", !pb.downloadable);
    dlA.classList.toggle("hidden", !pb.downloadable);
    p.load();
    p.play().catch(() => {});
  }

  openModal("player-modal");
  if (!String(video.id).startsWith("gdrive:")) incrementPlay(video.id);
}

document.getElementById("player-copy-link-btn")?.addEventListener("click", () => { if (modalPlayerVideo) copyToClipboard(getSoloWatchUrl(modalPlayerVideo), "Solo link copied!"); });
document.getElementById("player-remove-portal-btn")?.addEventListener("click", () => { if (modalPlayerVideo) removeFromPortal(modalPlayerVideo, { closePlayer: true }); });
document.getElementById("player-download-video-btn")?.addEventListener("click", () => { if (modalPlayerVideo) triggerVideoDownload(modalPlayerVideo, adminToken || null); });
document.getElementById("player-download-audio-btn")?.addEventListener("click", () => { if (modalPlayerVideo) triggerAudioOnlyDownload(modalPlayerVideo, adminToken || null); });

// 2. Embed Modal (Exact Streamable Options!)
function openEmbedModal(video) {
  embedTargetVideo = video;
  updateEmbedCodeBox();
  openModal("embed-modal");
}

function updateEmbedCodeBox() {
  if (!embedTargetVideo) return;
  const sizeMode = document.querySelector('input[name="embed-size"]:checked')?.value || "responsive";
  document.getElementById("embed-fixed-dims").classList.toggle("hidden", sizeMode !== "fixed");

  const loop = document.getElementById("embed-opt-loop").checked ? "1" : "0";
  const autoplay = document.getElementById("embed-opt-autoplay").checked ? "1" : "0";
  const muted = document.getElementById("embed-opt-muted").checked ? "1" : "0";
  const controls = document.getElementById("embed-opt-controls").checked ? "1" : "0";

  const src = `${getBaseSiteUrl()}?embed=${encodeURIComponent(getShortCode(embedTargetVideo))}&loop=${loop}&autoplay=${autoplay}&muted=${muted}&controls=${controls}`;
  let code;
  if (sizeMode === "fixed") {
    const w = Number(document.getElementById("embed-width").value) || 640;
    const h = Number(document.getElementById("embed-height").value) || 360;
    code = `<iframe src="${src}" width="${w}" height="${h}" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
  } else {
    code = `<div style="position:relative;width:100%;height:0;padding-bottom:56.25%;"><iframe src="${src}" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen style="position:absolute;top:0;left:0;width:100%;height:100%;"></iframe></div>`;
  }
  document.getElementById("embed-code-textarea").value = code;
}

["embed-opt-loop", "embed-opt-autoplay", "embed-opt-muted", "embed-opt-controls", "embed-width", "embed-height"].forEach((id) => {
  document.getElementById(id)?.addEventListener("input", updateEmbedCodeBox);
  document.getElementById(id)?.addEventListener("change", updateEmbedCodeBox);
});
document.querySelectorAll('input[name="embed-size"]').forEach((r) => r.addEventListener("change", updateEmbedCodeBox));
document.getElementById("copy-embed-modal-btn")?.addEventListener("click", () => {
  copyToClipboard(document.getElementById("embed-code-textarea").value, "Embed code copied!");
});

// 3. Download Modal
function openDownloadModal(video) {
  downloadTargetVideo = video;
  const pb = getPlaybackSource(video);
  document.getElementById("download-modal-title").textContent = video.title || "Untitled Video";
  document.getElementById("download-options-list").classList.toggle("hidden", !pb.downloadable);
  document.getElementById("download-unavailable-msg").classList.toggle("hidden", pb.downloadable);
  document.getElementById("download-video-meta").textContent = [
    video.width && video.height ? `${video.width} × ${video.height}` : "Original quality",
    formatBytes(video.size)
  ].filter(Boolean).join(" / ");
  openModal("download-modal");
}

document.getElementById("dl-modal-video-btn")?.addEventListener("click", () => { if (downloadTargetVideo) triggerVideoDownload(downloadTargetVideo, adminToken || null); });
document.getElementById("dl-modal-audio-btn")?.addEventListener("click", () => { if (downloadTargetVideo) triggerAudioOnlyDownload(downloadTargetVideo, adminToken || null); });
document.getElementById("dl-modal-copy-url-btn")?.addEventListener("click", () => {
  if (!downloadTargetVideo) return;
  const pb = getPlaybackSource(downloadTargetVideo);
  copyToClipboard(pb.url, "Direct MP4 stream URL copied!");
});

// 4. Labels Modal (Exact Streamable "Labels" modal)
function openLabelsModal(videoIds, currentLabelIds) {
  labelsTargetVideoIds = videoIds;
  const selected = new Set(currentLabelIds || []);
  const searchInput = document.getElementById("labels-modal-search");
  searchInput.value = "";

  const renderList = () => {
    const q = searchInput.value.toLowerCase().trim();
    const listEl = document.getElementById("labels-modal-list");
    listEl.innerHTML = "";
    const pool = isAdminUser() ? getAllKnownLabels() : labels;
    const filtered = pool.filter((l) => !q || l.title.toLowerCase().includes(q) || (l.ownerName || "").toLowerCase().includes(q));
    if (filtered.length === 0) {
      listEl.innerHTML = `<p class="muted-label" style="padding:8px;">No labels found. Create one using "+" in the sidebar.</p>`;
      return;
    }
    filtered.forEach((lbl) => {
      const row = document.createElement("label");
      row.className = "labels-check-item";
      const suffix = isAdminUser() && lbl.ownerName ? ` <span class="muted-label">(${escapeHtml(lbl.ownerName)})</span>` : "";
      row.innerHTML = `<input type="checkbox" value="${lbl.id}" ${selected.has(lbl.id) ? "checked" : ""} /> <span>${escapeHtml(lbl.title)}${suffix}</span>`;
      row.querySelector("input").addEventListener("change", (e) => {
        if (e.target.checked) selected.add(lbl.id);
        else selected.delete(lbl.id);
      });
      listEl.appendChild(row);
    });
  };

  searchInput.oninput = renderList;
  renderList();

  document.getElementById("labels-modal-save-btn").onclick = async () => {
    const nextLabels = Array.from(selected);
    await fetch(`${API_BASE}/bulk-labels`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ videoIds: labelsTargetVideoIds, sectionIds: nextLabels })
    });
    closeModal("labels-modal");
    selectedVideoIds.clear();
    await loadDashboardData();
    showToast("Labels updated!", "success");
  };

  openModal("labels-modal");
}

// 5. Create Label Modal
document.getElementById("create-label-btn")?.addEventListener("click", () => {
  document.getElementById("edit-label-id").value = "";
  document.getElementById("label-name-input").value = "";
  document.getElementById("label-form-heading").textContent = "Create new label";
  openModal("create-label-modal");
  setTimeout(() => document.getElementById("label-name-input")?.focus(), 40);
});

document.getElementById("label-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("label-name-input").value.trim();
  if (!name) return;
  const res = await fetch(`${API_BASE}/user/labels`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ title: name })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.label) {
    showToast(data.error || "Could not create label", "error");
    return;
  }
  labels.push(data.label);
  closeModal("create-label-modal");
  renderSidebarLabels();
  if (activeView === "drive") renderDriveBrowserGrid();
  showToast(`Label "${name}" created`, "success");
});

// 6. Edit Thumbnail Modal (Streamable Timeline Scrubber + Upload Image)
function openThumbModal(video) {
  thumbTargetVideo = video;
  pendingThumbDataUrl = null;
  document.getElementById("thumb-modal-video-name").textContent = video.title || "Untitled Video";
  document.getElementById("thumb-url-input").value = video.thumbnail || "";
  document.getElementById("thumb-preview-wrap").classList.add("hidden");

  const pb = getPlaybackSource(video, adminToken || null);
  const frameSec = document.getElementById("thumb-frame-section");
  const vid = document.getElementById("thumb-frame-video");
  const slider = document.getElementById("thumb-timeline-slider");
  const tsLabel = document.getElementById("thumb-timestamp-label");

  if (pb.type === "video") {
    frameSec.classList.remove("hidden");
    vid.src = pb.url;
    vid.onloadedmetadata = () => {
      slider.max = vid.duration || 100;
      slider.value = Math.min(2, (vid.duration || 0) * 0.15);
      vid.currentTime = Number(slider.value);
      tsLabel.textContent = formatDurationSeconds(vid.currentTime);
    };
    slider.oninput = () => {
      vid.currentTime = Number(slider.value);
      tsLabel.textContent = formatDurationSeconds(vid.currentTime);
    };
  } else {
    frameSec.classList.add("hidden");
    vid.removeAttribute("src");
  }

  openModal("thumb-modal");
}

function showThumbPreview(src) {
  document.getElementById("thumb-preview-img").src = src;
  document.getElementById("thumb-preview-wrap").classList.remove("hidden");
}

document.getElementById("capture-frame-btn")?.addEventListener("click", () => {
  const vid = document.getElementById("thumb-frame-video");
  if (!vid || !vid.videoWidth) return showToast("Wait for video frame to load", "error");
  const w = 640;
  const h = Math.round((vid.videoHeight / vid.videoWidth) * w) || 360;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  c.getContext("2d").drawImage(vid, 0, 0, w, h);
  pendingThumbDataUrl = c.toDataURL("image/jpeg", 0.85);
  showThumbPreview(pendingThumbDataUrl);
});

document.getElementById("thumb-upload-img-btn")?.addEventListener("click", () => document.getElementById("thumb-file-input")?.click());
document.getElementById("thumb-file-input")?.addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const w = 640, h = 360;
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const sc = Math.max(w / img.width, h / img.height);
      const sw = w / sc, sh = h / sc;
      c.getContext("2d").drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, w, h);
      pendingThumbDataUrl = c.toDataURL("image/jpeg", 0.85);
      showThumbPreview(pendingThumbDataUrl);
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(f);
  e.target.value = "";
});

document.getElementById("thumb-url-input")?.addEventListener("input", (e) => {
  const u = e.target.value.trim();
  if (u) { pendingThumbDataUrl = null; showThumbPreview(u); }
});

document.getElementById("save-thumb-btn")?.addEventListener("click", async () => {
  if (!thumbTargetVideo || !adminToken) return;
  const urlVal = document.getElementById("thumb-url-input").value.trim();
  const payload = pendingThumbDataUrl ? { dataUrl: pendingThumbDataUrl } : (urlVal ? { url: urlVal } : null);
  if (!payload) return showToast("Pick a frame, upload an image, or paste a URL", "error");

  const res = await fetch(`${API_BASE}/video/${encodeURIComponent(thumbTargetVideo.id)}/thumbnail`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    closeModal("thumb-modal");
    await refreshVideosQuiet();
    renderLibrary();
    showToast("Thumbnail saved!", "success");
  }
});

document.getElementById("reset-thumb-btn")?.addEventListener("click", async () => {
  if (!thumbTargetVideo || !adminToken) return;
  await fetch(`${API_BASE}/video/${encodeURIComponent(thumbTargetVideo.id)}/thumbnail`, { method: "DELETE", headers: authHeaders() });
  closeModal("thumb-modal");
  await refreshVideosQuiet();
  renderLibrary();
  showToast("Reset to auto thumbnail", "info");
});

// 7. Per-Video Privacy Modal
function openPrivacyModal(video) {
  privacyTargetVideo = video;
  const pv = video.privacy || settings.defaultPrivacy;
  document.getElementById("privacy-default-banner").classList.toggle("hidden", pv.useDefault === false);
  // Only Admin can mark a video as globally Public on the homepage
  const publicRadio = document.querySelector('input[name="vid-visibility"][value="public"]');
  if (publicRadio) publicRadio.closest(".radio-row").classList.toggle("hidden", !isAdminUser());
  document.querySelectorAll('input[name="vid-visibility"]').forEach((r) => { r.checked = r.value === (pv.visibility || "unlisted"); });
  document.getElementById("vid-allow-download").checked = pv.allowDownload !== false;
  document.getElementById("vid-allow-share").checked = pv.allowShare !== false;
  document.getElementById("vid-password-toggle").checked = Boolean(pv.hasPassword);
  document.getElementById("vid-password-input").value = "";
  document.getElementById("vid-password-input-wrap").classList.toggle("hidden", !pv.hasPassword);
  openModal("privacy-modal");
}

document.getElementById("vid-password-toggle")?.addEventListener("change", (e) => {
  document.getElementById("vid-password-input-wrap").classList.toggle("hidden", !e.target.checked);
});

document.getElementById("save-privacy-modal-btn")?.addEventListener("click", async () => {
  if (!privacyTargetVideo || !adminToken) return;
  const visibility = document.querySelector('input[name="vid-visibility"]:checked')?.value || "public";
  const allowDownload = document.getElementById("vid-allow-download").checked;
  const allowShare = document.getElementById("vid-allow-share").checked;
  const pwEnabled = document.getElementById("vid-password-toggle").checked;
  const pwVal = document.getElementById("vid-password-input").value.trim();

  const res = await fetch(`${API_BASE}/video/${encodeURIComponent(privacyTargetVideo.id)}/privacy`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      useDefault: false,
      visibility,
      allowDownload,
      allowShare,
      password: pwEnabled ? pwVal : "",
      clearPassword: !pwEnabled
    })
  });
  if (res.ok) {
    closeModal("privacy-modal");
    await refreshVideosQuiet();
    renderLibrary();
    showToast("Privacy settings saved!", "success");
  }
});

// 8. Replace Video Modal
function openReplaceModal(video) {
  replaceTargetVideo = video;
  document.getElementById("replace-progress-wrap").classList.add("hidden");
  openModal("replace-modal");
}

const replaceDrop = document.getElementById("replace-dropzone");
const replaceInput = document.getElementById("replace-file-input");
document.getElementById("replace-select-btn")?.addEventListener("click", () => replaceInput?.click());
replaceDrop?.addEventListener("dragover", (e) => e.preventDefault());
replaceDrop?.addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer?.files?.[0]) executeReplaceVideo(e.dataTransfer.files[0]); });
replaceInput?.addEventListener("change", (e) => { if (e.target.files?.[0]) executeReplaceVideo(e.target.files[0]); e.target.value = ""; });

async function executeReplaceVideo(file) {
  if (!replaceTargetVideo || !adminToken) return;
  const wrap = document.getElementById("replace-progress-wrap");
  const status = document.getElementById("replace-status-text");
  const fill = document.getElementById("replace-progress-fill");
  wrap.classList.remove("hidden");
  fill.style.width = "0%";

  try {
    const meta = await extractLocalVideoMetadata(file);
    const uploaded = await uploadChunkedToGoogleDrive(file, getVideoLabels(replaceTargetVideo)[0] || "", (pct) => {
      fill.style.width = `${pct}%`;
      status.textContent = `Uploading replacement... ${pct}%`;
    });

    status.textContent = "Swapping video source...";
    const res = await fetch(`${API_BASE}/video/${encodeURIComponent(replaceTargetVideo.id)}/replace`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ driveFileId: uploaded.id, duration: meta.duration, size: file.size })
    });
    if (!res.ok) throw new Error("Replace failed");
    closeModal("replace-modal");
    await refreshVideosQuiet();
    renderLibrary();
    showToast("Video replaced — URL & views preserved!", "success");
  } catch (err) {
    status.textContent = `Error: ${err.message}`;
    showToast(err.message, "error");
  }
}

// 9. Video Analytics Modal
async function openAnalyticsModal(video) {
  document.getElementById("analytics-modal-title").textContent = `Analytics — ${video.title || "Untitled"}`;
  document.getElementById("am-video-views").textContent = video.plays || 0;
  document.getElementById("am-file-size").textContent = formatBytes(video.size) || "—";
  document.getElementById("am-total-views").textContent = currentVideos.reduce((s, v) => s + (v.plays || 0), 0);
  document.getElementById("am-extra-info").textContent = `Shortlink: ${getSoloWatchUrl(video)} · Source: ${getVideoSource(video)}`;
  openModal("analytics-modal");
}

// ================= DELETE, SETTINGS SAVE & DRIVE STATUS =================

function syncDriveStateAfterRemoval(driveFileIds) {
  const idSet = new Set((driveFileIds || []).filter(Boolean));
  if (idSet.size === 0 || !Array.isArray(driveVideos) || driveVideos.length === 0) return;
  let changed = false;
  driveVideos.forEach((f) => {
    if (idSet.has(f.driveFileId)) {
      f.included = false;
      f.sectionIds = [];
      f.portalId = null;
      changed = true;
    }
  });
  if (changed && currentView === "drive") {
    renderDriveBrowserGrid();
  }
}

async function removeFromPortal(video, opts = {}) {
  if (!video || !video.id || String(video.id).startsWith("gdrive:")) return;
  const keepNote = getVideoSource(video) === "gdrive" ? "\n\nThe original file will stay safe in Google Drive." : "";
  if (!confirm(`Remove "${video.title || "this video"}" from the portal?${keepNote}`)) return;
  const res = await fetch(`${API_BASE}/delete-video`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ id: video.id, deleteFromDrive: false })
  });
  if (!res.ok) return showToast("Could not remove video from portal", "error");
  if (opts.closePlayer) closeModal("player-modal");
  selectedVideoIds.delete(video.id);
  syncDriveStateAfterRemoval([video.driveFileId]);
  await loadDashboardData();
  showToast(`Removed "${video.title || "video"}" from Portal (kept in Drive)`, "success");
}

async function deleteSingleVideo(video) {
  if (!confirm(`Delete "${video.title || "this video"}" from the portal?`)) return;
  let deleteFromDrive = false;
  if (getVideoSource(video) === "gdrive") {
    deleteFromDrive = confirm("Also move the original file to Google Drive Trash? (Cancel = keep in Drive)");
  }
  await fetch(`${API_BASE}/delete-video`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ id: video.id, deleteFromDrive })
  });
  selectedVideoIds.delete(video.id);
  syncDriveStateAfterRemoval([video.driveFileId]);
  await loadDashboardData();
  showToast("Video deleted", "info");
}

async function refreshVideosQuiet() {
  const res = await fetch(`${API_BASE}/videos`, { headers: authHeaders() });
  if (res.ok) {
    currentVideos = await res.json();
    renderSidebarLabels();
  }
}

function incrementPlay(videoId) {
  fetch(`${API_BASE}/increment-play`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: videoId })
  }).catch(() => {});
}

async function refreshDriveStatus() {
  if (!adminToken) return;
  const res = await fetch(`${API_BASE}/drive/status`, { headers: authHeaders() });
  if (res.status === 401) return handleExpiredSession();
  if (!res.ok) return;
  driveInfo = await res.json();

  if (driveInfo.rootFolderUrl) {
    document.getElementById("nav-open-drive-folder").href = driveInfo.rootFolderUrl;
    document.getElementById("drive-open-root-btn").href = driveInfo.rootFolderUrl;
  }

  const box = document.getElementById("usage-drive-summary");
  if (box) {
    if (driveInfo.connected) {
      const used = Number(driveInfo.storageQuota?.usage || 0);
      const limit = Number(driveInfo.storageQuota?.limit || 0);
      const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
      box.innerHTML = `
        <div><strong>Google Drive Connected</strong> — ${escapeHtml(driveInfo.user?.emailAddress || "")}</div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        <div class="muted-label">${formatBytes(used)} used of ${formatBytes(limit)} (${pct}%) · Upload Folder: <strong>${escapeHtml(driveInfo.rootFolderName || "Video Portal")}</strong></div>`;
    } else {
      box.textContent = "Google Drive is not connected.";
    }
  }
}

// Settings Save Handlers
document.getElementById("save-profile-btn")?.addEventListener("click", async () => {
  settings.pageTitle = document.getElementById("setting-page-title").value.trim() || "Video Gallery";
  settings.darkMode = document.getElementById("profile-dark-mode-toggle").checked;
  applySettings();
  await saveRemoteSettings();
  showToast("Profile saved!", "success");
});

document.getElementById("save-appearance-btn")?.addEventListener("click", async () => {
  settings.playerAppearance = {
    playerColor: document.getElementById("setting-player-color").value || "#0f90fa",
    watermarkEnabled: document.getElementById("setting-watermark-enabled").checked,
    watermarkText: document.getElementById("setting-watermark-text").value.trim(),
    removeBranding: document.getElementById("setting-remove-branding").checked
  };
  applySettings();
  await saveRemoteSettings();
  showToast("Player Appearance saved!", "success");
});

document.getElementById("save-default-privacy-btn")?.addEventListener("click", async () => {
  settings.defaultPrivacy = {
    visibility: document.querySelector('input[name="def-visibility"]:checked')?.value || "public",
    allowDownload: document.getElementById("def-allow-download").checked,
    allowShare: document.getElementById("def-allow-share").checked
  };
  await saveRemoteSettings();
  showToast("Default privacy settings saved!", "success");
});

document.getElementById("reset-all-privacy-btn")?.addEventListener("click", async () => {
  if (!confirm("Reset individual privacy overrides on all videos back to defaults?")) return;
  await fetch(`${API_BASE}/privacy/reset-all`, { method: "POST", headers: authHeaders() });
  await loadDashboardData();
  showToast("All video privacy settings reset to default", "success");
});

document.getElementById("save-drive-folder-btn")?.addEventListener("click", async () => {
  settings.driveRootFolderId = document.getElementById("drive-root-folder-input").value.trim();
  await saveRemoteSettings();
  refreshDriveStatus();
  showToast("Upload root folder updated!", "success");
});

document.getElementById("sync-drive-btn")?.addEventListener("click", async () => {
  const res = await fetch(`${API_BASE}/drive/sync`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ rootFolderId: document.getElementById("drive-root-folder-input").value.trim() })
  });
  const d = await res.json();
  if (res.ok) {
    document.getElementById("drive-sync-result").textContent = `Synced ${d.foldersSynced} folders · +${d.added} added, ${d.updated} updated.`;
    await loadDashboardData();
    showToast("Upload folder synced!", "success");
  } else {
    showToast(d.error || "Sync failed", "error");
  }
});

document.getElementById("export-json-btn")?.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ settings, labels, videos: currentVideos }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `streamable-portal-backup-${Date.now()}.json`;
  a.click();
});
document.getElementById("import-json-btn")?.addEventListener("click", () => document.getElementById("import-file-input")?.click());
document.getElementById("import-file-input")?.addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = async (ev) => {
    try {
      const imp = JSON.parse(ev.target.result);
      if (imp.settings) settings = { ...settings, ...imp.settings };
      if (Array.isArray(imp.labels)) labels = imp.labels;
      await saveRemoteSettings();
      await loadDashboardData();
      showToast("Backup restored!", "success");
    } catch { showToast("Invalid backup JSON", "error"); }
  };
  r.readAsText(f);
});

// ================= USERS & ACCESS MANAGEMENT (ADMIN ONLY) =================

async function loadUsersList() {
  if (!isAdminUser()) return;
  const container = document.getElementById("users-list-container");
  if (!container) return;
  container.innerHTML = `<p class="muted-label">Loading users...</p>`;

  try {
    const res = await fetch(`${API_BASE}/users`, { headers: authHeaders() });
    if (res.status === 401) return handleExpiredSession();
    managedUsers = res.ok ? await res.json() : [];

    if (managedUsers.length === 0) {
      container.innerHTML = `<div class="empty-state" style="padding:32px;"><h3>No users yet</h3><p class="muted-label">Click "+ Add User" to grant someone access to specific labels or let them upload their own videos.</p></div>`;
      return;
    }

    container.innerHTML = "";
    managedUsers.forEach((u) => {
      const labelNames = (u.allowedLabelIds || []).map((id) => labels.find((l) => l.id === id)?.title).filter(Boolean);
      const card = document.createElement("div");
      card.className = "user-row-card";
      card.innerHTML = `
        <div class="user-row-info">
          <div class="user-row-title">
            <strong>${escapeHtml(u.displayName)}</strong>
            <span class="muted-label">@${escapeHtml(u.username)}</span>
            <span class="user-perm-pill ${u.active ? "" : "disabled"}">${u.active ? "Active" : "Disabled"}</span>
            ${u.canUpload ? `<span class="user-perm-pill upload">Can Upload</span>` : `<span class="user-perm-pill">View Only</span>`}
          </div>
          <div class="user-badges-row">
            <span class="muted-label">${u.videoCount || 0} uploads · Authorized Labels: ${labelNames.length > 0 ? escapeHtml(labelNames.join(", ")) : "Own uploads only"}</span>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="st-btn st-btn-secondary st-btn-sm edit-user-btn">Edit</button>
          <button class="st-btn st-btn-secondary st-btn-sm toggle-user-btn">${u.active ? "Disable" : "Enable"}</button>
          <button class="st-btn st-btn-danger st-btn-sm del-user-btn">Delete</button>
        </div>
      `;

      card.querySelector(".edit-user-btn").addEventListener("click", () => openUserModal(u));
      card.querySelector(".toggle-user-btn").addEventListener("click", async () => {
        await fetch(`${API_BASE}/users/${encodeURIComponent(u.id)}`, {
          method: "PUT",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ active: !u.active })
        });
        loadUsersList();
        showToast(u.active ? `Disabled @${u.username}` : `Enabled @${u.username}`, "info");
      });
      card.querySelector(".del-user-btn").addEventListener("click", async () => {
        if (!confirm(`Delete user "@${u.username}"? Videos they uploaded will remain in your library.`)) return;
        await fetch(`${API_BASE}/users/${encodeURIComponent(u.id)}`, { method: "DELETE", headers: authHeaders() });
        loadUsersList();
        showToast(`Deleted @${u.username}`, "info");
      });

      container.appendChild(card);
    });
  } catch {
    container.innerHTML = `<p class="error-text">Failed to load users.</p>`;
  }
}

function openUserModal(user = null) {
  document.getElementById("edit-user-id").value = user ? user.id : "";
  document.getElementById("user-modal-heading").textContent = user ? `Edit User — @${user.username}` : "Create User";
  document.getElementById("user-display-name").value = user ? (user.displayName || "") : "";
  const unameInput = document.getElementById("user-username");
  unameInput.value = user ? user.username : "";
  unameInput.disabled = Boolean(user);
  document.getElementById("user-password").value = "";
  document.getElementById("user-password").required = !user;
  document.getElementById("user-pw-hint").textContent = user ? "(leave blank to keep current)" : "(required)";
  document.getElementById("user-active-chk").checked = user ? user.active !== false : true;
  document.getElementById("user-can-upload-chk").checked = user ? Boolean(user.canUpload) : true;
  document.getElementById("user-can-see-public-chk").checked = user ? Boolean(user.canSeePublic) : false;
  document.getElementById("user-form-error").textContent = "";

  const allowedSet = new Set(user ? (user.allowedLabelIds || []) : []);
  const wrap = document.getElementById("user-labels-checklist");
  if (labels.length === 0) {
    wrap.innerHTML = `<span class="muted-label">No labels created yet. You can still allow uploading (they'll see only their own uploads).</span>`;
  } else {
    wrap.innerHTML = labels.map((lbl) => {
      const checked = allowedSet.has(lbl.id);
      return `
        <label class="label-toggle-chip ${checked ? "checked" : ""}">
          <input type="checkbox" value="${lbl.id}" ${checked ? "checked" : ""} />
          ${escapeHtml(lbl.title)}
        </label>`;
    }).join("");
    wrap.querySelectorAll("input").forEach((c) => {
      c.addEventListener("change", () => c.closest("label").classList.toggle("checked", c.checked));
    });
  }

  openModal("user-modal");
}

document.getElementById("open-create-user-btn")?.addEventListener("click", () => openUserModal(null));

document.getElementById("user-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("user-form-error");
  errEl.textContent = "";

  const id = document.getElementById("edit-user-id").value;
  const payload = {
    displayName: document.getElementById("user-display-name").value.trim(),
    username: document.getElementById("user-username").value.trim().toLowerCase(),
    password: document.getElementById("user-password").value,
    active: document.getElementById("user-active-chk").checked,
    canUpload: document.getElementById("user-can-upload-chk").checked,
    canSeePublic: document.getElementById("user-can-see-public-chk").checked,
    allowedLabelIds: Array.from(document.querySelectorAll("#user-labels-checklist input:checked")).map((c) => c.value)
  };

  const res = await fetch(id ? `${API_BASE}/users/${encodeURIComponent(id)}` : `${API_BASE}/users`, {
    method: id ? "PUT" : "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    errEl.textContent = data.error || "Could not save user";
    return;
  }

  closeModal("user-modal");
  loadUsersList();
  showToast(id ? "User updated!" : `User "@${payload.username}" created!`, "success");
});

// ================= LOGIN & SECRET TRIGGERS =================

function handleExpiredSession() {
  adminToken = null;
  currentUser = null;
  sessionStorage.removeItem("vg_admin_token");
  updateAdminVisibility();
  openModal("admin-modal");
  showToast("Session expired — please sign in again", "error");
}

document.getElementById("login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = (document.getElementById("login-username")?.value || "").trim();
  const pw = document.getElementById("admin-password").value;
  const errEl = document.getElementById("login-error");
  errEl.textContent = "";
  try {
    const res = await fetch(`${API_BASE}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password: pw })
    });
    const d = await res.json();
    if (res.ok && d.token) {
      adminToken = d.token;
      currentUser = d.user || null;
      sessionStorage.setItem("vg_admin_token", adminToken);
      document.getElementById("admin-password").value = "";
      closeModal("admin-modal");
      switchView("library", "all");
      await loadDashboardData();
      showToast(`Welcome, ${currentUser?.displayName || "Admin"}!`, "success");
    } else {
      errEl.textContent = d.error || "Invalid credentials";
    }
  } catch { errEl.textContent = "Network error"; }
});

let keyBuffer = "";
window.addEventListener("keydown", async (e) => {
  const tag = e.target ? e.target.tagName : "";
  if (e.key === "Escape") {
    ["player-modal", "embed-modal", "download-modal", "labels-modal", "create-label-modal", "thumb-modal", "privacy-modal", "replace-modal", "analytics-modal", "admin-modal", "user-modal"].forEach(closeModal);
    closeAllPopovers();
    return;
  }
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag) || e.key.length > 1) return;
  keyBuffer = (keyBuffer + e.key.toLowerCase()).slice(-20);
  if ((await sha256(keyBuffer)) === TRIGGER_HASH) {
    keyBuffer = "";
    if (!adminToken) openModal("admin-modal");
  }
});

document.getElementById("portal-brand")?.addEventListener("dblclick", (e) => {
  if (e.shiftKey && !adminToken) openModal("admin-modal");
});
window.addEventListener("hashchange", () => {
  if (window.location.hash === "#admin" && !adminToken) openModal("admin-modal");
});

initApp();
