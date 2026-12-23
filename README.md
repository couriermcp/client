# @couriermcp/client

**Open-source, zero-credential-custody local client for [CourierMCP](https://couriermcp.com)** — Hong Kong SF Express & JD Logistics shipping automation for AI agents (MCP), single-use AI address links (`order.html`), local REST API / CLI, and half-page A4 waybill + packing slip printing (also powering the free **CourierMCP Desktop Printer** for [seller.couriermcp.com](https://seller.couriermcp.com)).

> **香港網店順豐／京東快遞本機開源用戶端（MIT）** — 密碼、SMS 驗證碼與登入 Session 100% 留於本機，零依賴（zero npm dependencies），完全免費、每件包裹 HK$0 附加費，普通 A4 紙一頁印出左邊運單＋右邊大字體打剔繁體執貨清單。

---

## Non-Technical HK Shop Owner? (Zero Terminal Needed)

Running an IG shop, FB/IG Live, or WhatsApp group buy? You do **not** need Node.js or a terminal:

- **Open your free shop in 30 seconds**: **[https://seller.couriermcp.com](https://seller.couriermcp.com)** (Live consecutive stickers, DM presets, Group-Buy stock reservations, 1,600+ HK SF lockers, Chinese/English HK address verification, encrypted PayMe/FPS payment slips, hold & merge, and live helpers)
- **Step-by-step illustrated guide**: **[https://couriermcp.com/shop-guide](https://couriermcp.com/shop-guide)**
- **Free CourierMCP Desktop Printer** (scan QR to pair, local SF/JD login, half-page A4 print on any A4 printer):
  - **macOS (Apple Silicon, Apple Notarized)**: https://couriermcp.com/downloads/mac-arm64
  - **macOS (Intel, Apple Notarized)**: https://couriermcp.com/downloads/mac-x64
  - **Windows (Setup `.exe`, native print — no WSL2 required)**: https://couriermcp.com/downloads/win-setup
  - **Windows (Portable `.exe`, no install / no WSL2)**: https://couriermcp.com/downloads/win-portable

---

## Why This Client Is Open-Source (MIT)

You should never have to trust a black box with your courier accounts or customer delivery chats. Every byte that leaves your computer is auditable right here:

- **Zero Credential Custody**: Carrier passwords, SMS OTPs, cookies, and auth tokens **never** leave your machine. All live requests to SF Express HK and JD Logistics HK are sent directly from your local Hong Kong IP.
- **Dual Firewall Protection**: `src/core/egress-guard.mjs` blocks every credential key/header before any request is sent to `https://api.couriermcp.com` (verified by `tests/zero-credential-leak.test.mjs`).
- **Signed Declarative Browser Config**: Local Chrome CDP steps for JD Logistics verify Ed25519 signatures against `PINNED_WEB_CONFIG_PUBLIC_KEYS` (`src/browser/cdp.mjs`) — no executable JS is ever shipped from the server (`noRemoteCodeExecution: true`).
- **Option B-1 Partial-Hash Signing**: SF Express App auth encrypts passwords locally and sends only a `bodyMd5` digest (`src/auth/sf-app-sign.mjs`).
- **Pixel-for-Pixel Paper Guard**: `src/print/paper-guard.mjs` & `src/print/render-half-page.py` verify PNG marks, SHA-256 checksums, left-half waybill rebuilds, and a 2-phase `PrintJournal` before spooling to macOS/Linux CUPS or native Windows / WSL2 printers.

---

## Supported AI Agents & Workflows (All First-Class)

CourierMCP treats every MCP-capable AI agent and automation workflow equally:

| Agent / Workflow | Local Auto-Setup | Remote MCP (`https://api.couriermcp.com/mcp`) | Guide |
|---|---|---|---|
| **Antigravity (AGY) & Google Gemini** | `couriermcp setup --host antigravity` / `--host gemini` | Supported (AGY) / OAuth 2.1 Custom App (`gemini.google.com`) | [docs/antigravity](https://couriermcp.com/docs/antigravity) |
| **Claude (Desktop & Mobile)** | `couriermcp setup --host claude` | OAuth 2.1 Custom Connector | [docs/claude](https://couriermcp.com/docs/claude) |
| **OpenAI Codex & ChatGPT** | `couriermcp setup --host codex` | OAuth 2.1 Connector | [docs/codex](https://couriermcp.com/docs/codex) |
| **Cursor IDE** | `couriermcp setup --host cursor` | Supported | [docs/cursor](https://couriermcp.com/docs/cursor) |
| **Grok Bot** | `couriermcp setup --host grokbot` | Supported | [docs/grok-bot](https://couriermcp.com/docs/grok-bot) |
| **Hermes Agent** | `couriermcp setup --host hermes` | Bearer / Config YAML | [docs/hermes](https://couriermcp.com/docs/hermes) |
| **Meta Muse (WhatsApp & CLI)** | `couriermcp setup --host muse` | OAuth 2.1 Custom Connector | [docs/meta-muse](https://couriermcp.com/docs/meta-muse) |
| **Free Web Shop + Desktop Printer** | Browser (`seller.couriermcp.com`) + macOS `.dmg` / Windows `.exe` | Per-Shop Account-Synced Envelope Encryption | [shop-guide](https://couriermcp.com/shop-guide) |
| **Local Web Order Helper** | `couriermcp desk` (`127.0.0.1:3782/desk`) | 100% Local | [setup](https://couriermcp.com/setup) |
| **REST API / CLI / n8n** | `couriermcp serve` (`127.0.0.1:3781/api/v1/*`) | Loopback Only | [docs/rest-api-cli](https://couriermcp.com/docs/rest-api-cli) |

---

## Requirements

- **Node.js >= 22.0.0** (zero npm runtime dependencies)
- **macOS, Linux, or Windows** (native Windows printing supported directly, plus WSL2)
- For half-page A4 printing: **Python 3** with `Pillow` and `pypdf` (plus `pypdfium2`, `pdftoppm`, or macOS built-in `sips`). Run `couriermcp doctor --json` to check local readiness.
- For JD Logistics portal labels & cash/collect web booking: **Google Chrome** installed locally.

---

## Quick Start

```bash
# 1. Install
npm install -g @couriermcp/client

# 2. Initialize ~/.couriermcp/ (mode 0600, never inside cloud-sync folders)
couriermcp init

# 3. Activate free API key via browser device flow (no credit card)
couriermcp login

# 4. Run diagnostics
couriermcp doctor --json

# 5. Configure your preferred AI agent(s)
couriermcp setup --host antigravity
couriermcp setup --host gemini
couriermcp setup --host claude
couriermcp setup --host codex
couriermcp setup --host cursor
couriermcp setup --host grokbot
couriermcp setup --host hermes
couriermcp setup --host muse
```

### Remote MCP (Mobile / Cloud AI with Zero Port Forwarding)

```bash
# Keep outbound hibernating WebSocket running on your shop computer
couriermcp watch

# In your own interactive terminal, mint a single-use 8-char OAuth 2.1 pairing code
couriermcp agent link --label "My Remote AI"

# Or mint a revocable scoped Bearer token (for clients without OAuth)
couriermcp agent token --label "Hermes Gateway"
```

---

## Key Features

- **SF Express HK**: Monthly, cash/prepaid, and receiver-pay pickups; **1,600+ Hong Kong SF lockers & self-pickup points**; Chinese & English Hong Kong address routing; live tracking; verified cancellation; native 100mm cloud-print rendering (Code128 + QR + HTTPS `sf-express.com`-only image allowlist); Option B-1 `sf.app` password/SMS/Geetest login + silent `sf.website` renewal.
- **JD Logistics HK**: Monthly App booking (`jd.app`), cash & receiver-pay web booking (`jd.web_send`), multi-channel tracking, verified cancellation, and official 100×100mm Portal PDF capture with local canonical caching (`~/.couriermcp/label-cache/jd/`).
- **All-5-Channel Zero-Secret & Remote Mobile Sign-In**: Built-in local sign-in portal plus optional temporary `trycloudflare.com` remote browser streaming (`mobileUrl`) so operators can sign into SF and JD (including JD Portal & Web-Send) from a phone or remote device without sharing passwords, OTPs, or cookies in chat.
- **Unified Half-Page A4 Composer**: `2970×2100 px` @ 254 DPI landscape A4 — left half official carrier waybill, right half Traditional Chinese packing slip with **vector checkbox squares**, **large-print mode**, per-order shop/sender overrides, inline preview thumbnail ≤180 KiB, and pixel-for-pixel verification before spooling (macOS/Linux CUPS + native Windows print without WSL2).
- **Batch Queue**: Queue mixed SF + JD parcels (`couriermcp_batch_add`), freeze a 15-minute single-use `batchReviewId` (`couriermcp_batch_review`), commit once (`couriermcp_batch_commit`) with per-item `book_uncertain` fault isolation.
- **MCP Surface**: 24 annotated local MCP tools (stdio + Streamable HTTP `127.0.0.1:3781/mcp`), 5 read-only Resources (`couriermcp://status`, `couriermcp://config`, `couriermcp://schema/sf`, `couriermcp://schema/jd`, `couriermcp://batch/queue`), 4 Prompts (`courier-setup`, `ship-parcel`, `batch-ship`, `troubleshoot-session`), and 23 scoped Remote MCP tools (`LOCAL_ONLY_TOOLS` strictly blocked remotely, plus single-use encrypted address links via `couriermcp_create_order_link`).
- **Background Service Installer**: Run `couriermcp service install --target watch` (or `--target both`) to install macOS Aqua `LaunchAgent` (`com.couriermcp.watch.plist` / `com.couriermcp.server.plist`, preserving macOS Keychain cookies) or Linux `systemd` user units (`couriermcp-watch.service` / `couriermcp.service`).

---

## Independent Verification & Testing

```bash
npm test
```

Inspect every outgoing request yourself with `mitmproxy` or Charles Proxy — see our [Security & Audit Guide](https://couriermcp.com/docs/security) and [SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE) © 2026 CourierMCP
