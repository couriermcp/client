# Changelog

All notable changes to `@couriermcp/client` are documented in this file.

## [1.4.0] - 2026-12-23

### Added
- **CourierMCP Free Web Shop & Desktop Printer 1.4.0 Ecosystem**:
  - Native Windows printing support, vector packing-slip checkboxes, large-print mode, and in-process integration for **CourierMCP Desktop Printer** (Windows Setup/Portable `.exe` & Apple-notarized macOS Apple Silicon / Intel `.dmg` with bundled standalone Python + Noto Sans CJK HK font).
  - Live Chinese & English Hong Kong address lookup support via HK Government ALS.

### Changed
- **Removed Legacy Phone Pairing (`couriermcp pair` / `send.html`)**: `couriermcp pair` now exits cleanly with `pair_removed` directing shop owners to the free web shop (`https://seller.couriermcp.com`) and remote AI users to `couriermcp agent link`. `couriermcp watch`, Remote MCP (`https://api.couriermcp.com/mcp`), `couriermcp_create_order_link` (`order.html`), local MCP, REST API, CLI, and Desktop Printer workflows remain 100% intact.

## [1.3.0] - 2026-12-22

### Added
- **Version Discovery & Safe Client Updater (`couriermcp update`)**:
  - Client advertises `clientVersion` on Relay WebSocket `hello` and HTTP polls, reads Worker version policy (`min_client_version` / `latest_client_version`), and surfaces clear update notices in `couriermcp doctor`, `couriermcp status`, `couriermcp watch`, and the paired phone console (`send.html`).
  - New `couriermcp update [--check] [--to X.Y.Z] [--force]` verifies exact release semver, refuses implicit downgrades, blocks updates while local booking/batch/print locks are active, and validates the installed binary on `PATH`.
- **Always-On Background Service Installer (`couriermcp service`) & `watch` Templates**:
  - Added `service/macos/com.couriermcp.watch.plist` and `service/linux/couriermcp-watch.service` alongside existing `serve` templates so mobile one-off links and Remote MCP stay online across reboots.
  - Added `couriermcp service install|status|uninstall [--target watch|serve|both] [--dry-run] [--force]` with XML/systemd escaping and overwrite protection.
- **Complete `/desk` Web Order Helper**:
  - Editable parsed order cards (name, phone, district, address, weight, cargo, remark) with JD cash support, live quote readout, explicit human confirmation button (`POST /desk/commit`, restricted strictly to `desk_chat` drafts), full-resolution `2970×2100` half-page A4 sheet preview & driver-free browser printing (`GET /desk/label-sheet/:id` with `@page { size: A4 landscape; margin: 0 }`), and optional local CUPS/WSL2 spooling (`POST /desk/label-print`).
  - Hardened `/desk` request body handling with a 128 KiB cap (`413`) and safe JSON parsing (`400`).
- **Scriptable CLI Subcommands & Local REST Print/Track Routes**:
  - Added CLI subcommands `couriermcp draft`, `commit`, `track`, two-step `cancel` (`--commit <id>`), and `print` (`--preview-only`).
  - Added Local REST routes `GET /api/v1/shipments/:waybill/track`, `POST /api/v1/shipments/label/preview`, `POST /api/v1/shipments/label/print`, and `POST /api/v1/shipments/:waybill/print`, matching updated OpenAPI 3.1 metadata.
- **Local Customer PII Retention & Cleanup (`couriermcp privacy`)**:
  - Added `couriermcp privacy status|purge [--days 30] [--dry-run]` and automatic daily maintenance inside `couriermcp watch` (configurable via `retentionDays` in `config.json`), purging expired/old finished previews and redacting old finished inbox/batch recipient fields while preserving `jobs/` duplicate and `book_uncertain` safety locks and the 7-day label cache TTL.
- **Shop Key Protection & Replacement PC Recovery**:
  - `couriermcp login` refuses to overwrite a valid active shop key unless `--force` is passed (preventing accidental stranding of paired phones and remote AI connections), while automatically allowing re-login if the stored key is no longer accepted.
  - Added `couriermcp watch --replace-key` to cleanly register a replacement shop PC's E2EE key when recovering from `pc_key_mismatch`.

### Fixed
- **JD Cash & Receiver-Pay Mobile Links (`watch.mjs`)**: channel-aware session detection (`jd.web_send` for cash/receiver-pay vs `jd.app` for monthly), throttled automatic `sf.website` renewal during `retryBlocked()`, quota release on pre-send / rejected non-auto commits, and weight validation on JD receiver-pay links.
- **Hong Kong 18-District Normalization (`hk-district.mjs`)**: unified Traditional/Simplified/legacy-code normalization across `jd-web.mjs` and `watch.mjs` so legacy short district codes (`KT`, `CW`, `KTW`, etc.) never fail booking or print raw codes on packing slips.
- **Batch Totals, Concurrency & Crash Recovery (`batch-store.mjs`, `engine.mjs`)**: `batchReview` now reports `quotedCount`, `unquotedCount`, `knownSubtotalHkd`, `quoteComplete`, and sets `totalHkd: null` whenever any item lacks a quote; duplicate references are enforced inside the locked queue mutation; `batchCommit` holds a refreshed `batch` lock and startup recovery reconciles interrupted `preparing`/`submitting` items without deadlocking.
- **Remote MCP `couriermcp_shipment_print` Ownership**: restricted waybill printing strictly to bookings owned by the calling connection.
- **Safe Claude Desktop Config Merge (`host-setup.mjs`)**: `couriermcp setup --host claude` now refuses invalid JSON without wiping or modifying existing `claude_desktop_config.json`, and backs up before writing.
- **Diagnostic Schema Alignment (`doctor.mjs`)**: added top-level `ok`, `cloudSyncWarning`, `worker` (`reachable`, `minClientVersion`, `latestClientVersion`, `minClientSatisfied`, `updateAvailable`), and `update` fields.
- **Device Login Polling & Packaging Hygiene**: device login honors server poll intervals and backs off cleanly on HTTP 429; excluded Python `__pycache__` / `*.pyc` artifacts from published npm tarballs and enforced via `repo-hygiene.test.mjs`.

## [1.2.3] - 2026-12-15

### Added
- **Google Gemini CLI auto-setup (`couriermcp setup --host gemini` / `gemini-cli`)**: safely merges `mcpServers.couriermcp` (`stdio`) into `~/.gemini/settings.json` with automatic timestamped backup, no-overwrite protection for existing entries, and fail-safe rejection of invalid JSON without touching the file.
- **Google Gemini Web/Mobile Remote MCP documentation & CLI help**: updated CLI help (`couriermcp setup` / `couriermcp agent link`) and `README.md` alongside Antigravity (AGY) for Google Gemini Custom App OAuth 2.1 (`https://api.couriermcp.com/mcp`) and `gemini mcp add -s user`.

## [1.2.2] - 2026-12-11

### Changed
- **`couriermcp watch` idle polling cut by ~97%**: while the WebSocket Hibernation channel is healthy, the `POST /v1/relay/poll` safety backstop now runs every 30 minutes instead of every 60 seconds (at most 48 idle polls/day per shop instead of 1,440), greatly reducing idle Cloudflare Workers / Durable Object / KV requests. The 25-second `ping`/`pong` keepalive (Durable Object auto-response, no DO request cost) is unchanged.
- Local upkeep (dirty status flush + `blocked_session` retry) runs on its own 60-second timer and only when local work is pending. It never calls `/v1/relay/poll`.

### Added
- **WebSocket `pong` timeout detection**: a half-open or zombie socket with no activity for 60 seconds is closed (`4000 pong_timeout`, logged as `ws_pong_timeout`) and reconnected with backoff.
- **Automatic catch-up on reconnect**: every `hello.ok` after a disconnect immediately runs a catch-up poll, status flush and blocked-job retry, so orders missed while offline are recovered at once. When the socket drops, the watcher returns to `intervalMs` (3 s) HTTP polling until it reconnects.

### Unchanged
- HTTP fallback behaviour when the WebSocket is unavailable or not ready (`intervalMs` = 3000 ms).

## [1.2.1] - 2026-12-10

### Highlights
- **Unified Local Engine for Hong Kong SF Express & JD Logistics**: Full 5-channel lifecycle (`sf.app`, `sf.website`, `jd.app`, `jd.web_send`, `jd.portal`) with monthly, sender-pay cash, and receiver-pay booking, live tracking, verified cancellation, and carrier listing (`sf.app`, `jd.app`, `jd.web_send`).
- **Zero-Credential-Custody Architecture**: Dual-firewall egress guard (`src/core/egress-guard.mjs`) verified by canary leak tests (`tests/zero-credential-leak.test.mjs`), Option B-1 partial-hash SF App signing (`src/auth/sf-app-sign.mjs`), and Ed25519-pinned declarative Chrome CDP browser steps (`src/browser/cdp.mjs`).
- **All-5-Channel Local & Remote Mobile Sign-In Portal**:
  - Modern local sign-in portal (`src/auth/portal.mjs`) supporting SF password/SMS/Geetest v4/QR and JD `39/2`+JCap+`39/3`+`2/9` native auth, plus automatic silent `sf.website` renewal.
  - Live CDP remote browser streaming (`src/browser/remote-view.mjs`) over temporary `trycloudflare.com` quick tunnels (verified via Cloudflare `1.1.1.1` DoH readiness polling) so operators can complete JD Portal (`wl.jdl.com`) and JD Web-Send (`www.jdl.com`) sign-ins directly from a phone or remote browser with an in-page **"✓ 我已登入・驗證"** confirmation button.
  - macOS Aqua Keychain session guard preventing silent Chrome cookie loss from headless SSH sessions.
- **Unified Half-Page A4 Composer & Pixel-for-Pixel Paper Guard**:
  - `2970×2100 px` @ 254 DPI landscape A4 waybill + Traditional Chinese packing slip (`src/print/render-half-page.py`), supporting both SF 100mm cloud-print rendering and JD HK's official 100×100mm PDF labels (including 2026 template validation & local canonical caching).
  - Isolated per-preview directories (`print-previews/<id>/`), `packingListText` truncation guard (`12 → 11.5 → 11 pt`), inline Pillow `ImageContent` thumbnails (≤180 KiB), and 2-phase `PrintJournal` across macOS/Linux CUPS and Windows WSL2.
- **Full Local & Remote MCP Surface**:
  - **24 annotated local MCP tools** over stdio (`couriermcp mcp`) and Streamable HTTP (`127.0.0.1:3781/mcp`, `Mcp-Session-Id`, `2025-03-26` / `2025-06-18` negotiation), **5 read-only Resources**, and **4 workflow Prompts**.
  - **23 scoped Remote MCP tools** via `couriermcp watch` + OAuth 2.1 / revocable Bearer tokens (`https://api.couriermcp.com/mcp`) and **Mobile One-Off E2EE Order Links** (`couriermcp pair`).
- **Batch Queue & Local Tools**:
  - Mixed SF + JD batch queue (`src/core/batch-store.mjs`) with 15-minute single-use `batchReviewId`, per-item `book_uncertain` fault isolation, HMAC-signed idempotency store, and `SF-AUTO-*` fallback.
  - First-class auto-setup (`couriermcp setup --host ...`) for Antigravity (AGY), Claude Desktop, OpenAI Codex, Cursor, Grok Bot, Hermes Agent, Muse Code CLI, and WSL2, plus local Web Order Helper (`couriermcp desk`), REST API (`couriermcp serve`), and background service templates (`service/macos/com.couriermcp.server.plist`, `service/linux/couriermcp.service`).
