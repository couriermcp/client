# Changelog

All notable changes to `@couriermcp/client` are documented in this file.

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
