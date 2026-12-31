# Video Studio Portal (GitHub Pages + Cloudflare Workers + Google Drive)

Self-hosted Streamable-style video portal running on **GitHub Pages**, powered by a **Cloudflare Worker** + **Cloudflare KV** and backed by your personal **Google Drive** storage.

## Features
- **Google Drive Storage Engine**:
  - Direct MP4 streaming with HTTP `Range` (`206 Partial Content`) seeking — files in Drive can remain private.
  - Automatic HD thumbnail proxy (`/thumb/:id`) + local canvas preview capture on upload.
  - One-click **Drive Folder Auto-Sync** (each subfolder inside your Drive Root Folder becomes a Project section).
  - **Drag & Drop Resumable MP4 Upload** directly from the Studio Admin Panel to Google Drive (chunked upload supporting large files).
- **Streamable-Style Sharing & Playback**:
  - Direct shareable watch pages (`?v=<shortCode>`) with related videos, description, playback speed (`0.5x–2x`), loop toggle, Picture-in-Picture, and MP4 download.
  - Clean full-viewport embed mode (`?embed=<shortCode>`) with one-click responsive `<iframe>` copy.
  - Full support for **Google Drive MP4**, **YouTube**, **Streamable**, and **Direct MP4** links.
- **Modern Studio UI & Admin**:
  - Sticky search bar (`/` shortcut), project filter pills, Grid/List toggle, theme presets, live color customization, analytics dashboard, and JSON backup/restore.

## Setup
See [GOOGLE_DRIVE_SETUP.md](./GOOGLE_DRIVE_SETUP.md) for the step-by-step Google OAuth & Cloudflare Wrangler deployment instructions.
