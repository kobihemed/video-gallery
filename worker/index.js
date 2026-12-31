/**
 * Streamable-Style Video Portal API (Cloudflare Worker)
 * Backed by Cloudflare KV (curated lists, custom thumbnails, analytics) + Google Drive API (MP4 storage & streaming)
 */

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const SHORTCODE_CHARS = "abcdefghijkmnopqrstuvwxyz23456789";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const corsHeaders = buildCorsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      const path = url.pathname.replace(/\/+$/, "") || "/";

      // ---- Public Gallery & Solo Watch Endpoints ----
      if (path === "/videos" && request.method === "GET") {
        return await listVideos(env, corsHeaders);
      }
      if (path === "/grid-settings" && request.method === "GET") {
        return await getGridSettings(env, corsHeaders);
      }
      if (path.startsWith("/video/") && !path.endsWith("/thumbnail") && request.method === "GET") {
        const key = decodeURIComponent(path.slice("/video/".length));
        return await getSingleVideo(key, env, corsHeaders);
      }
      if (path.startsWith("/stream/") && (request.method === "GET" || request.method === "HEAD")) {
        const key = decodeURIComponent(path.slice("/stream/".length));
        return await streamVideo(request, url, key, env, corsHeaders);
      }
      if (path.startsWith("/thumb/") && request.method === "GET") {
        const key = decodeURIComponent(path.slice("/thumb/".length));
        return await serveThumbnail(key, env, corsHeaders);
      }
      if (path === "/increment-play" && request.method === "POST") {
        return await incrementPlay(request, env, corsHeaders);
      }

      // ---- Auth ----
      if (path === "/login" && request.method === "POST") {
        return await login(request, env, corsHeaders);
      }

      // ---- Admin Video, Thumbnail & List CRUD ----
      if (path === "/add-video" && request.method === "POST") {
        return await addVideo(request, env, corsHeaders);
      }
      if (path === "/edit-video" && request.method === "POST") {
        return await editVideo(request, env, corsHeaders);
      }
      if (path === "/reorder-videos" && request.method === "POST") {
        return await reorderVideos(request, env, corsHeaders);
      }
      if (path === "/delete-video" && request.method === "POST") {
        return await deleteVideoFromBody(request, env, corsHeaders);
      }
      if (path.startsWith("/video/") && path.endsWith("/thumbnail") && request.method === "POST") {
        const id = decodeURIComponent(path.slice("/video/".length, -"/thumbnail".length));
        return await setCustomThumbnail(request, id, env, corsHeaders);
      }
      if (path.startsWith("/video/") && path.endsWith("/thumbnail") && request.method === "DELETE") {
        const id = decodeURIComponent(path.slice("/video/".length, -"/thumbnail".length));
        return await deleteCustomThumbnail(request, id, env, corsHeaders);
      }
      if (path.startsWith("/video/") && request.method === "DELETE") {
        const id = decodeURIComponent(path.slice("/video/".length));
        return await deleteVideoById(request, id, false, env, corsHeaders);
      }
      if (path === "/save-grid-settings" && request.method === "POST") {
        return await saveGridSettings(request, env, corsHeaders);
      }
      if (path === "/analytics-stats" && request.method === "GET") {
        return await getAnalyticsStats(request, env, corsHeaders);
      }

      // ---- Google Drive Full Browser, Curation, Sync & Chunked Upload (Admin) ----
      if (path === "/drive/status" && request.method === "GET") {
        return await driveStatus(request, env, corsHeaders);
      }
      if (path === "/drive/videos" && request.method === "GET") {
        return await driveListVideos(request, url, env, corsHeaders);
      }
      if (path === "/drive/folders" && request.method === "GET") {
        return await driveListFolders(request, env, corsHeaders);
      }
      if (path === "/drive/curate" && request.method === "POST") {
        return await driveCurateVideo(request, env, corsHeaders);
      }
      if (path === "/drive/sync" && request.method === "POST") {
        return await driveSync(request, env, corsHeaders);
      }
      if (path === "/drive/upload/init" && request.method === "POST") {
        return await driveUploadInit(request, env, corsHeaders);
      }
      if (path === "/drive/upload/chunk" && request.method === "PUT") {
        return await driveUploadChunk(request, env, corsHeaders);
      }
      if (path === "/drive/upload/complete" && request.method === "POST") {
        return await driveUploadComplete(request, env, corsHeaders);
      }

      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    } catch (err) {
      const status = err.status || 500;
      console.error(JSON.stringify({ level: "error", path: url.pathname, status, message: err.message }));
      return jsonResponse({ error: err.message || "Internal server error" }, status, corsHeaders);
    }
  },
};

// ---------- HTTP & CORS Helpers ----------

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const rawAllowed = (env.ALLOWED_ORIGIN || "*").split(",").map((s) => s.trim()).filter(Boolean);

  let allowOrigin = rawAllowed[0] || "*";
  if (rawAllowed.includes("*")) {
    allowOrigin = origin || "*";
  } else if (origin && rawAllowed.includes(origin)) {
    allowOrigin = origin;
  } else if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    allowOrigin = origin;
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET,HEAD,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, X-Upload-Url, X-Content-Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition",
    "Vary": "Origin",
  };
}

function jsonResponse(data, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ---------- Crypto & Auth Helpers ----------

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hashBuffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function generateShortCode(len = 8) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += SHORTCODE_CHARS[bytes[i] % SHORTCODE_CHARS.length];
  }
  return out;
}

function b64url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function b64urlDecode(str) {
  const padLen = (4 - (str.length % 4)) % 4;
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function signJWT(payload, secret) {
  const header = { alg: "HS256", typ: "JWT" };
  const encHeader = b64url(new TextEncoder().encode(JSON.stringify(header)));
  const encPayload = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const unsigned = `${encHeader}.${encPayload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

async function verifyJWT(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) throw Object.assign(new Error("Malformed token"), { status: 401 });
  const [headerB64, payloadB64, sigB64] = parts;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    b64urlDecode(sigB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`)
  );
  if (!valid) throw Object.assign(new Error("Invalid signature"), { status: 401 });
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(payloadB64)));
  if (payload.exp && Date.now() > payload.exp) {
    throw Object.assign(new Error("Token expired"), { status: 401 });
  }
  return payload;
}

async function requireAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!token) throw Object.assign(new Error("Missing token"), { status: 401 });
  const payload = await verifyJWT(token, env.JWT_SECRET);
  if (payload.role !== "admin") throw Object.assign(new Error("Not authorized"), { status: 403 });
  return payload;
}

// ---------- URL & Metadata Helpers ----------

function extractDriveFileId(input) {
  if (!input || typeof input !== "string") return null;
  const patterns = [
    /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/open\?id=([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/uc\?[^#]*id=([a-zA-Z0-9_-]{10,})/,
    /docs\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/,
    /^gdrive:([a-zA-Z0-9_-]{10,})$/,
  ];
  for (const re of patterns) {
    const m = input.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function detectSource(url, driveFileId) {
  if (driveFileId || extractDriveFileId(url)) return "gdrive";
  if (!url) return "direct";
  if (/youtu\.be\/|youtube\.com\//i.test(url)) return "youtube";
  if (/streamable\.com\//i.test(url)) return "streamable";
  return "direct";
}

function formatDurationMs(ms) {
  const totalSec = Math.floor(Number(ms) / 1000);
  if (!Number.isFinite(totalSec) || totalSec <= 0) return "";
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

function cleanVideoTitle(filename) {
  return (filename || "Untitled Video")
    .replace(/\.[^/.]+$/, "")
    .replace(/[_]+/g, " ")
    .trim();
}

function sanitizeFilename(title) {
  const clean = (title || "video")
    .replace(/[\\/:*?"<>|]+/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 80);
  return clean || "video";
}

function normalizeSectionIds(v) {
  if (Array.isArray(v.sectionIds) && v.sectionIds.length > 0) {
    return [...new Set(v.sectionIds.filter(Boolean))];
  }
  if (v.sectionId) return [v.sectionId];
  return ["default"];
}

function serializeVideo(id, v, playCount = 0) {
  const driveFileId = v.driveFileId || extractDriveFileId(v.url) || null;
  const source = v.source || detectSource(v.url, driveFileId);
  const sectionIds = normalizeSectionIds(v);
  return {
    id,
    shortCode: v.shortCode || id.slice(0, 8),
    title: v.title || "Untitled",
    url: v.url || (driveFileId ? `gdrive:${driveFileId}` : ""),
    thumbnail: v.thumbnail || null,
    hasCustomThumb: Boolean(v.hasCustomThumb),
    thumbVersion: v.thumbVersion || null,
    duration: v.duration || "",
    sectionId: sectionIds[0] || "default",
    sectionIds,
    description: v.description || "",
    source,
    driveFileId,
    size: v.size || null,
    width: v.width || null,
    height: v.height || null,
    createdAt: v.createdAt || null,
    plays: playCount,
  };
}

async function resolveVideoRecord(key, env) {
  if (!key) return null;
  let id = key;
  let record = await env.VIDEOS_KV.get(`video:${id}`, "json");
  if (!record) {
    const mappedId = await env.VIDEOS_KV.get(`short:${key}`);
    if (mappedId) {
      id = mappedId;
      record = await env.VIDEOS_KV.get(`video:${id}`, "json");
    }
  }
  if (!record) {
    const index = (await env.VIDEOS_KV.get("index", "json")) || [];
    const match = index.find((vid) => vid === key || vid.startsWith(key));
    if (match) {
      id = match;
      record = await env.VIDEOS_KV.get(`video:${id}`, "json");
    }
  }
  return record ? { id, record } : null;
}

// ---------- Google Drive OAuth & API Helpers ----------

function isDriveConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
}

async function getGoogleAccessToken(env) {
  if (!isDriveConfigured(env)) {
    throw Object.assign(
      new Error("Google Drive credentials are not configured on this Worker."),
      { status: 503 }
    );
  }

  const cached = await env.VIDEOS_KV.get("gdrive:access_token");
  if (cached) return cached;

  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: env.GOOGLE_REFRESH_TOKEN,
    grant_type: "refresh_token",
  });

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw Object.assign(
      new Error(`Google OAuth token refresh failed (${res.status}): ${errText.slice(0, 200)}`),
      { status: 502 }
    );
  }

  const data = await res.json();
  if (!data.access_token) {
    throw Object.assign(new Error("Google OAuth returned no access_token"), { status: 502 });
  }

  const ttl = Math.max(60, Math.min(3300, (Number(data.expires_in) || 3600) - 300));
  await env.VIDEOS_KV.put("gdrive:access_token", data.access_token, { expirationTtl: ttl });
  return data.access_token;
}

async function driveJsonFetch(path, token, options = {}) {
  const res = await fetch(`${DRIVE_API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw Object.assign(
      new Error(`Google Drive API error (${res.status}): ${errText.slice(0, 240)}`),
      { status: res.status === 404 ? 404 : 502 }
    );
  }
  return res.json();
}

async function getEffectiveRootFolderId(env, explicitFolderId) {
  if (explicitFolderId) return explicitFolderId.trim();
  const settings = (await env.VIDEOS_KV.get("grid_settings", "json")) || {};
  if (settings.driveRootFolderId) return settings.driveRootFolderId.trim();
  if (env.GOOGLE_DRIVE_ROOT_FOLDER_ID) return env.GOOGLE_DRIVE_ROOT_FOLDER_ID.trim();
  return "";
}

async function listAllDriveFiles(query, fields, token) {
  const items = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q: query,
      fields: `nextPageToken,files(${fields})`,
      pageSize: "100",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await driveJsonFetch(`/files?${params.toString()}`, token);
    if (Array.isArray(data.files)) items.push(...data.files);
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return items;
}

// ---------- Public Route Handlers ----------

async function listVideos(env, corsHeaders) {
  const [list, playCounts] = await Promise.all([
    env.VIDEOS_KV.get("index", "json"),
    env.VIDEOS_KV.get("analytics:plays", "json"),
  ]);
  const ids = Array.isArray(list) ? list : [];
  const playsMap = playCounts || {};

  const records = await Promise.all(ids.map((id) => env.VIDEOS_KV.get(`video:${id}`, "json")));
  const videos = [];
  for (let i = 0; i < ids.length; i++) {
    const v = records[i];
    if (v) videos.push(serializeVideo(ids[i], v, playsMap[ids[i]] || 0));
  }

  return jsonResponse(videos, 200, corsHeaders);
}

async function getSingleVideo(key, env, corsHeaders) {
  const found = await resolveVideoRecord(key, env);
  if (!found) return jsonResponse({ error: "Video not found" }, 404, corsHeaders);

  const playsMap = (await env.VIDEOS_KV.get("analytics:plays", "json")) || {};
  return jsonResponse(serializeVideo(found.id, found.record, playsMap[found.id] || 0), 200, corsHeaders);
}

async function getGridSettings(env, corsHeaders) {
  const settings = (await env.VIDEOS_KV.get("grid_settings", "json")) || {};
  return jsonResponse(settings, 200, corsHeaders);
}

async function incrementPlay(request, env, corsHeaders) {
  const body = await request.json().catch(() => ({}));
  const key = body.id;
  if (!key) return jsonResponse({ error: "Missing video id" }, 400, corsHeaders);

  const found = await resolveVideoRecord(key, env);
  const videoId = found ? found.id : key;

  const playsMap = (await env.VIDEOS_KV.get("analytics:plays", "json")) || {};
  playsMap[videoId] = (Number(playsMap[videoId]) || 0) + 1;
  await env.VIDEOS_KV.put("analytics:plays", JSON.stringify(playsMap));

  return jsonResponse({ success: true, plays: playsMap[videoId] }, 200, corsHeaders);
}

// ---------- Streaming, Download & Thumbnail Serving ----------

async function streamVideo(request, url, key, env, corsHeaders) {
  let driveFileId = null;
  let remoteUrl = null;
  let title = "video";

  // Allow direct preview/streaming of un-curated Drive files if key starts with gdrive:
  if (key.startsWith("gdrive:")) {
    driveFileId = key.slice("gdrive:".length);
  } else {
    const found = await resolveVideoRecord(key, env);
    if (!found) {
      return new Response("Video not found", { status: 404, headers: corsHeaders });
    }
    const v = found.record;
    driveFileId = v.driveFileId || extractDriveFileId(v.url);
    remoteUrl = v.url;
    title = v.title || "video";
  }

  const isDownload = url.searchParams.get("download") === "1";
  const range = isDownload ? null : request.headers.get("Range");

  let upstream;
  if (driveFileId) {
    const token = await getGoogleAccessToken(env);
    const upstreamHeaders = { Authorization: `Bearer ${token}` };
    if (range) upstreamHeaders["Range"] = range;

    upstream = await fetch(
      `${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}?alt=media&acknowledgeAbuse=true`,
      { method: request.method === "HEAD" ? "HEAD" : "GET", headers: upstreamHeaders }
    );

    if (upstream.status === 401) {
      await env.VIDEOS_KV.delete("gdrive:access_token");
      const freshToken = await getGoogleAccessToken(env);
      upstreamHeaders.Authorization = `Bearer ${freshToken}`;
      upstream = await fetch(
        `${DRIVE_API_BASE}/files/${encodeURIComponent(driveFileId)}?alt=media&acknowledgeAbuse=true`,
        { method: request.method === "HEAD" ? "HEAD" : "GET", headers: upstreamHeaders }
      );
    }
  } else if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
    const upstreamHeaders = {};
    if (range) upstreamHeaders["Range"] = range;
    upstream = await fetch(remoteUrl, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: upstreamHeaders,
    });
  } else {
    return new Response("No streamable source for this video", { status: 400, headers: corsHeaders });
  }

  if (!upstream.ok && upstream.status !== 206) {
    return new Response(`Upstream video error (${upstream.status})`, {
      status: upstream.status === 404 ? 404 : 502,
      headers: corsHeaders,
    });
  }

  const headers = new Headers(corsHeaders);
  headers.set("Content-Type", upstream.headers.get("Content-Type") || "video/mp4");
  headers.set("Accept-Ranges", "bytes");

  if (isDownload) {
    const safeName = sanitizeFilename(title);
    headers.set("Content-Disposition", `attachment; filename="${safeName}.mp4"`);
    headers.set("Cache-Control", "no-store");
  } else {
    headers.set("Content-Disposition", "inline");
    headers.set("Cache-Control", "private, max-age=300");
  }

  const cl = upstream.headers.get("Content-Length");
  if (cl) headers.set("Content-Length", cl);

  const cr = upstream.headers.get("Content-Range");
  if (cr) headers.set("Content-Range", cr);

  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

async function serveThumbnail(key, env, corsHeaders) {
  // 1. Direct Drive file preview (for Google Drive Browser UI)
  if (key.startsWith("gdrive:")) {
    const fileId = key.slice("gdrive:".length);
    return await proxyDriveThumbnailByFileId(fileId, env, corsHeaders);
  }

  const found = await resolveVideoRecord(key, env);
  if (!found) {
    return new Response("Not found", { status: 404, headers: corsHeaders });
  }

  // 2. Check for custom uploaded/captured thumbnail stored in KV
  const custom = await env.VIDEOS_KV.getWithMetadata(`thumb:${found.id}`, "arrayBuffer");
  if (custom && custom.value) {
    const headers = new Headers(corsHeaders);
    headers.set("Content-Type", custom.metadata?.contentType || "image/jpeg");
    headers.set("Cache-Control", "public, max-age=86400");
    return new Response(custom.value, { status: 200, headers });
  }

  // 3. Fallback to Google Drive auto-generated thumbnail
  const driveFileId = found.record.driveFileId || extractDriveFileId(found.record.url);
  if (driveFileId) {
    return await proxyDriveThumbnailByFileId(driveFileId, env, corsHeaders);
  }

  return new Response("No thumbnail available", { status: 404, headers: corsHeaders });
}

async function proxyDriveThumbnailByFileId(fileId, env, corsHeaders) {
  if (!fileId || !isDriveConfigured(env)) {
    return new Response("Thumbnail unavailable", { status: 404, headers: corsHeaders });
  }

  const token = await getGoogleAccessToken(env);
  const meta = await driveJsonFetch(
    `/files/${encodeURIComponent(fileId)}?fields=thumbnailLink&supportsAllDrives=true`,
    token
  );

  if (!meta.thumbnailLink) {
    return new Response("Thumbnail not yet ready", { status: 404, headers: corsHeaders });
  }

  const hiResThumbUrl = meta.thumbnailLink.replace(/=s\d+$/, "=s800");
  const imgRes = await fetch(hiResThumbUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!imgRes.ok) {
    return new Response("Failed to fetch thumbnail", { status: 502, headers: corsHeaders });
  }

  const headers = new Headers(corsHeaders);
  headers.set("Content-Type", imgRes.headers.get("Content-Type") || "image/jpeg");
  headers.set("Cache-Control", "public, max-age=86400");
  return new Response(imgRes.body, { status: 200, headers });
}

// ---------- Custom Thumbnail Admin Endpoints ----------

async function setCustomThumbnail(request, id, env, corsHeaders) {
  await requireAdmin(request, env);
  const existing = await env.VIDEOS_KV.get(`video:${id}`, "json");
  if (!existing) return jsonResponse({ error: "Video not found" }, 404, corsHeaders);

  const body = await request.json();

  if (body.dataUrl && typeof body.dataUrl === "string") {
    const match = body.dataUrl.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/i);
    if (!match) {
      return jsonResponse({ error: "Invalid image format. Use JPEG, PNG, or WebP." }, 400, corsHeaders);
    }
    const contentType = match[1].toLowerCase();
    const binaryStr = atob(match[2]);
    if (binaryStr.length > 2 * 1024 * 1024) {
      return jsonResponse({ error: "Thumbnail too large (max 2MB)." }, 400, corsHeaders);
    }
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);

    const version = Date.now();
    await env.VIDEOS_KV.put(`thumb:${id}`, bytes.buffer, { metadata: { contentType } });
    existing.hasCustomThumb = true;
    existing.thumbVersion = version;
    existing.thumbnail = null; // Served cleanly via /thumb/:id?v=version
    await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(existing));

    return jsonResponse({ success: true, thumbVersion: version, video: serializeVideo(id, existing) }, 200, corsHeaders);
  }

  if (body.url !== undefined) {
    await env.VIDEOS_KV.delete(`thumb:${id}`);
    existing.hasCustomThumb = false;
    existing.thumbVersion = Date.now();
    existing.thumbnail = (body.url || "").trim() || null;
    await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(existing));
    return jsonResponse({ success: true, video: serializeVideo(id, existing) }, 200, corsHeaders);
  }

  return jsonResponse({ error: "Provide dataUrl or url" }, 400, corsHeaders);
}

async function deleteCustomThumbnail(request, id, env, corsHeaders) {
  await requireAdmin(request, env);
  const existing = await env.VIDEOS_KV.get(`video:${id}`, "json");
  if (!existing) return jsonResponse({ error: "Video not found" }, 404, corsHeaders);

  await env.VIDEOS_KV.delete(`thumb:${id}`);
  existing.hasCustomThumb = false;
  existing.thumbnail = null;
  existing.thumbVersion = Date.now();
  await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(existing));

  return jsonResponse({ success: true, video: serializeVideo(id, existing) }, 200, corsHeaders);
}

// ---------- Admin Auth & CRUD Handlers ----------

async function login(request, env, corsHeaders) {
  const body = await request.json().catch(() => ({}));
  const password = body.password || "";
  const hash = await sha256(password + env.PASSWORD_SALT);

  if (!timingSafeEqualHex(hash, env.ADMIN_PASSWORD_HASH || "")) {
    return jsonResponse({ error: "Invalid password" }, 401, corsHeaders);
  }

  const token = await signJWT(
    { role: "admin", exp: Date.now() + 1000 * 60 * 60 * 24 },
    env.JWT_SECRET
  );
  return jsonResponse({ token }, 200, corsHeaders);
}

async function addVideo(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const body = await request.json();
  const title = (body.title || "").trim();
  const url = (body.url || "").trim();

  if (!title || !url) {
    return jsonResponse({ error: "Title and URL are required" }, 400, corsHeaders);
  }

  const id = crypto.randomUUID();
  const shortCode = generateShortCode(8);
  const driveFileId = body.driveFileId || extractDriveFileId(url) || null;
  const source = detectSource(url, driveFileId);
  const sectionIds = Array.isArray(body.sectionIds) && body.sectionIds.length > 0
    ? [...new Set(body.sectionIds)]
    : [body.sectionId || "default"];

  const record = {
    title,
    url: driveFileId ? `gdrive:${driveFileId}` : url,
    thumbnail: (body.thumbnail || "").trim() || null,
    duration: (body.duration || "").trim(),
    sectionId: sectionIds[0],
    sectionIds,
    description: (body.description || "").trim(),
    source,
    driveFileId,
    shortCode,
    size: body.size || null,
    createdAt: new Date().toISOString(),
  };

  await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(record));
  await env.VIDEOS_KV.put(`short:${shortCode}`, id);

  const list = (await env.VIDEOS_KV.get("index", "json")) || [];
  list.unshift(id);
  await env.VIDEOS_KV.put("index", JSON.stringify(list));

  return jsonResponse({ success: true, id, shortCode, video: serializeVideo(id, record, 0) }, 200, corsHeaders);
}

async function editVideo(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const body = await request.json();
  const id = body.id;
  if (!id) return jsonResponse({ error: "ID is required" }, 400, corsHeaders);

  const existing = (await env.VIDEOS_KV.get(`video:${id}`, "json")) || {};
  const title = (body.title !== undefined ? body.title : existing.title || "").trim();
  const url = (body.url !== undefined ? body.url : existing.url || "").trim();

  if (!title || !url) {
    return jsonResponse({ error: "Title and URL are required" }, 400, corsHeaders);
  }

  const driveFileId = body.driveFileId !== undefined
    ? body.driveFileId
    : (extractDriveFileId(url) || existing.driveFileId || null);
  const shortCode = existing.shortCode || generateShortCode(8);

  let sectionIds;
  if (Array.isArray(body.sectionIds) && body.sectionIds.length > 0) {
    sectionIds = [...new Set(body.sectionIds)];
  } else if (body.sectionId) {
    sectionIds = [body.sectionId];
  } else {
    sectionIds = normalizeSectionIds(existing);
  }

  const updated = {
    ...existing,
    title,
    url: driveFileId && !/^https?:\/\//i.test(url) ? `gdrive:${driveFileId}` : url,
    thumbnail: body.thumbnail !== undefined ? (body.thumbnail || null) : (existing.thumbnail || null),
    duration: body.duration !== undefined ? body.duration : (existing.duration || ""),
    sectionId: sectionIds[0] || "default",
    sectionIds,
    description: body.description !== undefined ? body.description : (existing.description || ""),
    driveFileId,
    source: detectSource(url, driveFileId),
    shortCode,
  };

  await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(updated));
  await env.VIDEOS_KV.put(`short:${shortCode}`, id);

  return jsonResponse({ success: true, video: serializeVideo(id, updated) }, 200, corsHeaders);
}

async function reorderVideos(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const { orderedIds } = await request.json();
  if (!Array.isArray(orderedIds)) {
    return jsonResponse({ error: "orderedIds must be an array" }, 400, corsHeaders);
  }
  await env.VIDEOS_KV.put("index", JSON.stringify(orderedIds));
  return jsonResponse({ success: true }, 200, corsHeaders);
}

async function deleteVideoFromBody(request, env, corsHeaders) {
  const body = await request.json().catch(() => ({}));
  if (!body.id) return jsonResponse({ error: "ID required" }, 400, corsHeaders);
  return await deleteVideoById(request, body.id, Boolean(body.deleteFromDrive), env, corsHeaders);
}

async function deleteVideoById(request, id, deleteFromDrive, env, corsHeaders) {
  await requireAdmin(request, env);
  const existing = await env.VIDEOS_KV.get(`video:${id}`, "json");

  if (deleteFromDrive && existing?.driveFileId && isDriveConfigured(env)) {
    try {
      const token = await getGoogleAccessToken(env);
      await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(existing.driveFileId)}?supportsAllDrives=true`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ trashed: true }),
      });
    } catch (err) {
      console.warn("Could not trash Drive file:", err.message);
    }
  }

  await env.VIDEOS_KV.delete(`video:${id}`);
  await env.VIDEOS_KV.delete(`thumb:${id}`);
  if (existing?.shortCode) {
    await env.VIDEOS_KV.delete(`short:${existing.shortCode}`);
  }

  let list = (await env.VIDEOS_KV.get("index", "json")) || [];
  list = list.filter((v) => v !== id);
  await env.VIDEOS_KV.put("index", JSON.stringify(list));

  return jsonResponse({ success: true }, 200, corsHeaders);
}

async function saveGridSettings(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const settings = await request.json();
  await env.VIDEOS_KV.put("grid_settings", JSON.stringify(settings));
  return jsonResponse({ success: true }, 200, corsHeaders);
}

async function getAnalyticsStats(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const playCounts = (await env.VIDEOS_KV.get("analytics:plays", "json")) || {};
  const totalPlays = Object.values(playCounts).reduce((sum, n) => sum + (Number(n) || 0), 0);
  return jsonResponse({ totalPlays, playCounts }, 200, corsHeaders);
}

// ---------- Google Drive Full Browser & Curation Endpoints ----------

async function driveStatus(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const rootFolderId = await getEffectiveRootFolderId(env);

  if (!isDriveConfigured(env)) {
    return jsonResponse({
      connected: false,
      configured: false,
      rootFolderId,
      message: "Missing Google Drive secrets on Cloudflare Worker.",
    }, 200, corsHeaders);
  }

  try {
    const token = await getGoogleAccessToken(env);
    const about = await driveJsonFetch("/about?fields=user(displayName,emailAddress),storageQuota(limit,usage)", token);

    let rootFolderName = null;
    if (rootFolderId) {
      try {
        const folder = await driveJsonFetch(`/files/${encodeURIComponent(rootFolderId)}?fields=id,name&supportsAllDrives=true`, token);
        rootFolderName = folder.name || null;
      } catch {
        rootFolderName = "(Folder not accessible)";
      }
    }

    return jsonResponse({
      connected: true,
      configured: true,
      user: about.user || null,
      storageQuota: about.storageQuota || null,
      rootFolderId,
      rootFolderName,
      rootFolderUrl: rootFolderId ? `https://drive.google.com/drive/folders/${rootFolderId}` : null,
    }, 200, corsHeaders);
  } catch (err) {
    return jsonResponse({
      connected: false,
      configured: true,
      rootFolderId,
      message: err.message,
    }, 200, corsHeaders);
  }
}

// Browse ALL videos across the user's entire Google Drive (with optional search & folder filter)
async function driveListVideos(request, url, env, corsHeaders) {
  await requireAdmin(request, env);
  const token = await getGoogleAccessToken(env);

  const search = (url.searchParams.get("q") || "").trim();
  const folderId = (url.searchParams.get("folderId") || "").trim();
  const pageToken = (url.searchParams.get("pageToken") || "").trim();
  const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get("pageSize")) || 48));

  const clauses = ["mimeType contains 'video/'", "trashed = false"];
  if (folderId) {
    clauses.push(`'${folderId.replace(/'/g, "\\'")}' in parents`);
  }
  if (search) {
    const safeQ = search.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    clauses.push(`name contains '${safeQ}'`);
  }

  const params = new URLSearchParams({
    q: clauses.join(" and "),
    fields: "nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,parents,videoMediaMetadata(durationMillis,width,height),hasThumbnail)",
    orderBy: "modifiedTime desc",
    pageSize: String(pageSize),
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  if (pageToken) params.set("pageToken", pageToken);

  const data = await driveJsonFetch(`/files?${params.toString()}`, token);

  // Cross-reference with currently curated portal videos
  const index = (await env.VIDEOS_KV.get("index", "json")) || [];
  const records = await Promise.all(index.map((id) => env.VIDEOS_KV.get(`video:${id}`, "json")));
  const byDriveId = new Map();
  for (let i = 0; i < index.length; i++) {
    const r = records[i];
    if (r?.driveFileId) {
      byDriveId.set(r.driveFileId, {
        portalId: index[i],
        shortCode: r.shortCode || index[i].slice(0, 8),
        sectionIds: normalizeSectionIds(r),
        title: r.title,
      });
    }
  }

  const files = (data.files || []).map((f) => {
    const curated = byDriveId.get(f.id) || null;
    return {
      driveFileId: f.id,
      name: f.name,
      title: curated ? curated.title : cleanVideoTitle(f.name),
      mimeType: f.mimeType,
      size: f.size ? Number(f.size) : null,
      createdTime: f.createdTime,
      modifiedTime: f.modifiedTime,
      duration: formatDurationMs(f.videoMediaMetadata?.durationMillis),
      width: f.videoMediaMetadata?.width || null,
      height: f.videoMediaMetadata?.height || null,
      parents: f.parents || [],
      included: Boolean(curated),
      portalId: curated?.portalId || null,
      shortCode: curated?.shortCode || null,
      sectionIds: curated ? curated.sectionIds : [],
    };
  });

  return jsonResponse({
    files,
    nextPageToken: data.nextPageToken || null,
  }, 200, corsHeaders);
}

// List folders in Google Drive for the Drive Browser folder filter
async function driveListFolders(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const token = await getGoogleAccessToken(env);
  const rootFolderId = await getEffectiveRootFolderId(env);

  const params = new URLSearchParams({
    q: "mimeType = 'application/vnd.google-apps.folder' and trashed = false",
    fields: "files(id,name,parents,modifiedTime)",
    orderBy: "modifiedTime desc",
    pageSize: "100",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });

  const data = await driveJsonFetch(`/files?${params.toString()}`, token);
  return jsonResponse({
    rootFolderId,
    folders: data.files || [],
  }, 200, corsHeaders);
}

// Toggle inclusion or assign a Google Drive video to one or more custom lists (never deletes Drive file)
async function driveCurateVideo(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const body = await request.json();
  const driveFileId = body.driveFileId;
  if (!driveFileId) return jsonResponse({ error: "driveFileId required" }, 400, corsHeaders);

  const index = (await env.VIDEOS_KV.get("index", "json")) || [];
  const records = await Promise.all(index.map((id) => env.VIDEOS_KV.get(`video:${id}`, "json")));

  let existingId = null;
  let existingRec = null;
  for (let i = 0; i < index.length; i++) {
    if (records[i]?.driveFileId === driveFileId) {
      existingId = index[i];
      existingRec = records[i];
      break;
    }
  }

  const sectionIds = Array.isArray(body.sectionIds)
    ? [...new Set(body.sectionIds.filter(Boolean))]
    : [];
  const shouldInclude = body.included !== undefined ? Boolean(body.included) : sectionIds.length > 0;

  if (!shouldInclude) {
    if (existingId) {
      await env.VIDEOS_KV.delete(`video:${existingId}`);
      await env.VIDEOS_KV.delete(`thumb:${existingId}`);
      if (existingRec?.shortCode) await env.VIDEOS_KV.delete(`short:${existingRec.shortCode}`);
      const nextIndex = index.filter((id) => id !== existingId);
      await env.VIDEOS_KV.put("index", JSON.stringify(nextIndex));
    }
    return jsonResponse({ success: true, included: false }, 200, corsHeaders);
  }

  const finalSections = sectionIds.length > 0 ? sectionIds : ["default"];

  if (existingId && existingRec) {
    const updated = {
      ...existingRec,
      title: (body.title || existingRec.title || cleanVideoTitle(body.name)).trim(),
      duration: body.duration || existingRec.duration || "",
      size: body.size || existingRec.size || null,
      sectionId: finalSections[0],
      sectionIds: finalSections,
    };
    await env.VIDEOS_KV.put(`video:${existingId}`, JSON.stringify(updated));
    return jsonResponse({ success: true, included: true, video: serializeVideo(existingId, updated) }, 200, corsHeaders);
  }

  const id = crypto.randomUUID();
  const shortCode = generateShortCode(8);
  const newRec = {
    title: (body.title || cleanVideoTitle(body.name)).trim(),
    url: `gdrive:${driveFileId}`,
    thumbnail: null,
    duration: body.duration || "",
    sectionId: finalSections[0],
    sectionIds: finalSections,
    description: (body.description || "").trim(),
    source: "gdrive",
    driveFileId,
    shortCode,
    size: body.size ? Number(body.size) : null,
    width: body.width || null,
    height: body.height || null,
    createdAt: body.createdTime || new Date().toISOString(),
  };

  await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(newRec));
  await env.VIDEOS_KV.put(`short:${shortCode}`, id);
  index.unshift(id);
  await env.VIDEOS_KV.put("index", JSON.stringify(index));

  return jsonResponse({ success: true, included: true, video: serializeVideo(id, newRec) }, 200, corsHeaders);
}

// Keep folder sync available as optional bulk import
async function driveSync(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const body = await request.json().catch(() => ({}));
  const rootFolderId = await getEffectiveRootFolderId(env, body.rootFolderId);
  const pruneMissing = Boolean(body.pruneMissing);

  if (!rootFolderId) {
    return jsonResponse({ error: "Please set a Google Drive Root Folder ID first." }, 400, corsHeaders);
  }

  const token = await getGoogleAccessToken(env);
  const settings = (await env.VIDEOS_KV.get("grid_settings", "json")) || {};
  let sections = Array.isArray(settings.sections) && settings.sections.length > 0
    ? settings.sections
    : [{ id: "default", title: "General" }];

  settings.driveRootFolderId = rootFolderId;

  const subfolders = await listAllDriveFiles(
    `'${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    "id,name",
    token
  );

  const folderToSectionId = new Map();
  folderToSectionId.set(rootFolderId, "default");

  for (const folder of subfolders) {
    let existingSec = sections.find(
      (s) => s.driveFolderId === folder.id || s.title.toLowerCase() === folder.name.toLowerCase()
    );
    if (!existingSec) {
      existingSec = { id: `sec-drv-${folder.id.slice(0, 10)}`, title: folder.name, driveFolderId: folder.id };
      sections.push(existingSec);
    } else {
      existingSec.driveFolderId = folder.id;
    }
    folderToSectionId.set(folder.id, existingSec.id);
  }

  const folderIds = [rootFolderId, ...subfolders.map((f) => f.id)];
  const discoveredFiles = [];
  for (const fid of folderIds) {
    const files = await listAllDriveFiles(
      `'${fid}' in parents and mimeType contains 'video/' and trashed = false`,
      "id,name,mimeType,size,createdTime,videoMediaMetadata(durationMillis,width,height),parents",
      token
    );
    for (const file of files) {
      discoveredFiles.push({ file, sectionId: folderToSectionId.get(fid) || "default" });
    }
  }

  let index = (await env.VIDEOS_KV.get("index", "json")) || [];
  const existingRecords = await Promise.all(index.map((id) => env.VIDEOS_KV.get(`video:${id}`, "json")));
  const driveIdToLocalId = new Map();
  const recordById = new Map();

  for (let i = 0; i < index.length; i++) {
    const rec = existingRecords[i];
    if (rec) recordById.set(index[i], rec);
    if (rec?.driveFileId) driveIdToLocalId.set(rec.driveFileId, { id: index[i], record: rec });
  }

  const seenDriveIds = new Set();
  let added = 0;
  let updated = 0;
  let removed = 0;

  for (const { file, sectionId } of discoveredFiles) {
    if (seenDriveIds.has(file.id)) continue;
    seenDriveIds.add(file.id);

    const duration = formatDurationMs(file.videoMediaMetadata?.durationMillis);
    const size = file.size ? Number(file.size) : null;
    const existing = driveIdToLocalId.get(file.id);

    if (existing) {
      const mergedSections = [...new Set([...normalizeSectionIds(existing.record), sectionId])];
      const merged = {
        ...existing.record,
        sectionId: mergedSections[0],
        sectionIds: mergedSections,
        duration: duration || existing.record.duration || "",
        size: size || existing.record.size || null,
        source: "gdrive",
        driveFileId: file.id,
        shortCode: existing.record.shortCode || generateShortCode(8),
      };
      await env.VIDEOS_KV.put(`video:${existing.id}`, JSON.stringify(merged));
      await env.VIDEOS_KV.put(`short:${merged.shortCode}`, existing.id);
      updated++;
    } else {
      const id = crypto.randomUUID();
      const shortCode = generateShortCode(8);
      const newRec = {
        title: cleanVideoTitle(file.name),
        url: `gdrive:${file.id}`,
        thumbnail: null,
        duration,
        sectionId,
        sectionIds: [sectionId],
        description: "",
        source: "gdrive",
        driveFileId: file.id,
        shortCode,
        size,
        createdAt: file.createdTime || new Date().toISOString(),
        syncedFromDrive: true,
      };
      await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(newRec));
      await env.VIDEOS_KV.put(`short:${shortCode}`, id);
      index.unshift(id);
      added++;
    }
  }

  if (pruneMissing) {
    const keepIds = [];
    for (const id of index) {
      const rec = recordById.get(id);
      if (rec?.syncedFromDrive && rec?.driveFileId && !seenDriveIds.has(rec.driveFileId)) {
        await env.VIDEOS_KV.delete(`video:${id}`);
        if (rec.shortCode) await env.VIDEOS_KV.delete(`short:${rec.shortCode}`);
        removed++;
      } else {
        keepIds.push(id);
      }
    }
    index = keepIds;
  }

  settings.sections = sections;
  await env.VIDEOS_KV.put("grid_settings", JSON.stringify(settings));
  await env.VIDEOS_KV.put("index", JSON.stringify(index));

  return jsonResponse({ success: true, added, updated, removed, foldersSynced: subfolders.length, totalDriveVideos: seenDriveIds.size }, 200, corsHeaders);
}

// ---------- Chunked Resumable Upload to Google Drive ----------

async function driveUploadInit(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const body = await request.json();
  const fileName = (body.fileName || "video.mp4").trim();
  const mimeType = body.mimeType || "video/mp4";
  const fileSize = Number(body.fileSize) || 0;
  const sectionId = body.sectionId || "default";

  const rootFolderId = await getEffectiveRootFolderId(env, body.rootFolderId);
  if (!rootFolderId) {
    return jsonResponse({ error: "Please configure a Google Drive Root Folder ID before uploading." }, 400, corsHeaders);
  }

  const token = await getGoogleAccessToken(env);
  const settings = (await env.VIDEOS_KV.get("grid_settings", "json")) || {};
  const sections = Array.isArray(settings.sections) ? settings.sections : [];
  const targetSec = sections.find((s) => s.id === sectionId);

  let targetFolderId = rootFolderId;

  if (targetSec && targetSec.id !== "default") {
    if (targetSec.driveFolderId) {
      targetFolderId = targetSec.driveFolderId;
    } else {
      const folderRes = await driveJsonFetch("/files?fields=id,name&supportsAllDrives=true", token, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: targetSec.title,
          mimeType: "application/vnd.google-apps.folder",
          parents: [rootFolderId],
        }),
      });
      targetFolderId = folderRes.id;
      targetSec.driveFolderId = folderRes.id;
      settings.sections = sections;
      await env.VIDEOS_KV.put("grid_settings", JSON.stringify(settings));
    }
  }

  const initHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json; charset=UTF-8",
    "X-Upload-Content-Type": mimeType,
  };
  if (fileSize > 0) initHeaders["X-Upload-Content-Length"] = String(fileSize);

  const initRes = await fetch(
    `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,createdTime,videoMediaMetadata`,
    {
      method: "POST",
      headers: initHeaders,
      body: JSON.stringify({ name: fileName, mimeType, parents: [targetFolderId] }),
    }
  );

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => "");
    throw Object.assign(new Error(`Drive upload init failed (${initRes.status}): ${errText.slice(0, 200)}`), { status: 502 });
  }

  const uploadUrl = initRes.headers.get("Location");
  if (!uploadUrl) {
    throw Object.assign(new Error("Google Drive did not return a resumable upload URL"), { status: 502 });
  }

  return jsonResponse({ uploadUrl, targetFolderId }, 200, corsHeaders);
}

async function driveUploadChunk(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const uploadUrl = request.headers.get("X-Upload-Url") || "";
  const contentRange = request.headers.get("X-Content-Range") || "";
  const contentType = request.headers.get("Content-Type") || "video/mp4";

  if (!uploadUrl.startsWith("https://www.googleapis.com/upload/drive/")) {
    return jsonResponse({ error: "Invalid Google Drive upload URL" }, 400, corsHeaders);
  }

  const upstreamHeaders = { "Content-Type": contentType };
  if (contentRange) upstreamHeaders["Content-Range"] = contentRange;
  const cl = request.headers.get("Content-Length");
  if (cl) upstreamHeaders["Content-Length"] = cl;

  const res = await fetch(uploadUrl, {
    method: "PUT",
    headers: upstreamHeaders,
    body: request.body,
  });

  if (res.status === 308) {
    return jsonResponse({ complete: false, range: res.headers.get("Range") || null }, 200, corsHeaders);
  }

  if (res.ok) {
    const file = await res.json();
    return jsonResponse({ complete: true, file }, 200, corsHeaders);
  }

  const errText = await res.text().catch(() => "");
  return jsonResponse({ error: `Chunk upload failed (${res.status}): ${errText.slice(0, 200)}` }, 502, corsHeaders);
}

async function driveUploadComplete(request, env, corsHeaders) {
  await requireAdmin(request, env);
  const body = await request.json();
  const driveFileId = body.driveFileId;
  if (!driveFileId) return jsonResponse({ error: "driveFileId is required" }, 400, corsHeaders);

  const id = crypto.randomUUID();
  const shortCode = generateShortCode(8);
  const title = (body.title || cleanVideoTitle(body.fileName)).trim();
  const sectionIds = Array.isArray(body.sectionIds) && body.sectionIds.length > 0
    ? [...new Set(body.sectionIds)]
    : [body.sectionId || "default"];

  let hasCustomThumb = false;
  let thumbVersion = null;

  if (body.thumbnail && typeof body.thumbnail === "string" && body.thumbnail.startsWith("data:image/")) {
    const match = body.thumbnail.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/i);
    if (match) {
      const binaryStr = atob(match[2]);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      await env.VIDEOS_KV.put(`thumb:${id}`, bytes.buffer, { metadata: { contentType: match[1] } });
      hasCustomThumb = true;
      thumbVersion = Date.now();
    }
  }

  const record = {
    title,
    url: `gdrive:${driveFileId}`,
    thumbnail: hasCustomThumb ? null : (body.thumbnail || null),
    hasCustomThumb,
    thumbVersion,
    duration: body.duration || "",
    sectionId: sectionIds[0],
    sectionIds,
    description: (body.description || "").trim(),
    source: "gdrive",
    driveFileId,
    shortCode,
    size: body.size ? Number(body.size) : null,
    createdAt: new Date().toISOString(),
  };

  await env.VIDEOS_KV.put(`video:${id}`, JSON.stringify(record));
  await env.VIDEOS_KV.put(`short:${shortCode}`, id);

  const list = (await env.VIDEOS_KV.get("index", "json")) || [];
  list.unshift(id);
  await env.VIDEOS_KV.put("index", JSON.stringify(list));

  return jsonResponse({ success: true, id, shortCode, video: serializeVideo(id, record, 0) }, 200, corsHeaders);
}
