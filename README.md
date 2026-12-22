# @couriermcp/client

**Open-source, zero-credential-custody local client for [CourierMCP](https://couriermcp.com)** — Hong Kong SF Express & JD Logistics shipping automation for AI agents (MCP), mobile one-off links, local REST API / CLI, and half-page A4 waybill + packing slip printing.

> **香港網店順豐／京東快遞本機開源用戶端（MIT）** — 密碼、SMS 驗證碼與登入 Session 100% 留於本機，零依賴（zero npm dependencies），每件包裹 HK$0 附加費，普通 A4 紙一頁印出左邊運單＋右邊繁體執貨清單。

---

## Why This Client Is Open-Source (MIT)

You should never have to trust a black box with your courier accounts or customer delivery chats. Every byte that leaves your computer is auditable right here:

- **Zero Credential Custody**: Carrier passwords, SMS OTPs, cookies, and auth tokens **never** leave your machine. All live requests to SF Express HK and JD Logistics HK are sent directly from your local Hong Kong IP.
- **Dual Firewall Protection**: `src/core/egress-guard.mjs` blocks every credential key/header before any request is sent to `https://api.couriermcp.com` (verified by `tests/zero-credential-leak.test.mjs`).
- **Signed Declarative Browser Config**: Local Chrome CDP steps for JD Logistics verify Ed25519 signatures against `PINNED_WEB_CONFIG_PUBLIC_KEYS` (`src/browser/cdp.mjs`) — no executable JS is ever shipped from the server (`noRemoteCodeExecution: true`).
- **Option B-1 Partial-Hash Signing**: SF Express App auth encrypts passwords locally and sends only a `bodyMd5` digest (`src/auth/sf-app-sign.mjs`).
- **Pixel-for-Pixel Paper Guard**: `src/print/paper-guard.mjs` & `src/print/render-half-page.py` verify PNG marks, SHA-256 checksums, left-half waybill rebuilds, and a 2-phase `PrintJournal` before spooling to macOS/Linux CUPS or Windows WSL2 printers.

---

## Supported AI Agents & Workflows (All First-Class)

CourierMCP treats every MCP-capable AI agent and automation workflow equally:

| Agent / Workflow | Local Auto-Setup | Remote MCP (`https://api.couriermcp.com/mcp`) | Shop-Owner Guide |
|---|---|---|---|
| **Antigravity (AGY) & Google Gemini** | `couriermcp setup --host antigravity` / `--host gemini` | Supported (AGY) / OAuth 2.1 Custom App (`gemini.google.com`) | [docs/antigravity.html](https://couriermcp.com/docs/antigravity.html) |
| **Claude (Desktop & Mobile)** | `couriermcp setup --host claude` | OAuth 2.1 Custom Connector | [docs/claude.html](https://couriermcp.com/docs/claude.html) |
| **OpenAI Codex & ChatGPT** | `couriermcp setup --host codex` | OAuth 2.1 Connector | [docs/codex.html](https://couriermcp.com/docs/codex.html) |
| **Cursor IDE** | `couriermcp setup --host cursor` | Supported | [docs/cursor.html](https://couriermcp.com/docs/cursor.html) |
| **Grok Bot** | `couriermcp setup --host grokbot` | Supported | [docs/grok-bot.html](https://couriermcp.com/docs/grok-bot.html) |
| **Hermes Agent** | `couriermcp setup --host hermes` | Bearer / Config YAML | [docs/hermes.html](https://couriermcp.com/docs/hermes.html) |
| **Meta Muse (WhatsApp & CLI)** | `couriermcp setup --host muse` | OAuth 2.1 Custom Connector | [docs/meta-muse.html](https://couriermcp.com/docs/meta-muse.html) |
| **Free Web Shop + Desktop Printer** | Browser (`seller.couriermcp.com`) + Windows `.exe` / macOS `.dmg` | Built-In E2EE | [shop-guide.html](https://couriermcp.com/shop-guide.html) |
| **Local Web Order Helper** | `couriermcp desk` (`127.0.0.1:3782/desk`) | 100% Local | [setup.html](https://couriermcp.com/setup.html) |
| **REST API / CLI / n8n** | `couriermcp serve` (`127.0.0.1:3781/api/v1/*`) | Loopback Only | [docs/rest-api-cli.html](https://couriermcp.com/docs/rest-api-cli.html) |

---

## Requirements

- **Node.js >= 22.0.0** (zero npm runtime dependencies)
- **macOS, Linux, or Windows (WSL2)**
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

### Free Web Shop (Zero Terminal Needed)

Running an IG shop, FB/IG Live, or WhatsApp group buy? Open your free shop directly in your browser at **https://seller.couriermcp.com**, follow the [5-Step Guide](https://couriermcp.com/shop-guide.html), and pair the free **CourierMCP Desktop Printer** (Windows `.exe` / macOS `.dmg`).

---

## Key Features

- **SF Express HK**: Monthly, cash/prepaid, and receiver-pay pickups; live tracking; verified cancellation; native 100mm cloud-print rendering (Code128 + QR + HTTPS `sf-express.com`-only image allowlist); Option B-1 `sf.app` password/SMS/Geetest login + silent `sf.website` renewal.
- **JD Logistics HK**: Monthly App booking (`jd.app`), cash & receiver-pay web booking (`jd.web_send`), multi-channel tracking, verified cancellation, and official 100×100mm Portal PDF capture with local canonical caching (`~/.couriermcp/label-cache/jd/`).
- **All-5-Channel Zero-Secret & Remote Mobile Sign-In**: Built-in local sign-in portal plus optional temporary `trycloudflare.com` remote browser streaming (`mobileUrl`) so operators can sign into SF and JD (including JD Portal & Web-Send) from a phone or remote device without sharing passwords, OTPs, or cookies in chat.
- **Unified Half-Page A4 Composer**: `2970×2100 px` @ 254 DPI landscape A4 — left half official carrier waybill, right half Traditional Chinese packing slip (`12 → 11.5 → 11 pt` truncation guard, inline preview thumbnail ≤180 KiB), verified pixel-for-pixel before spooling.
- **Batch Queue**: Queue mixed SF + JD parcels (`couriermcp_batch_add`), freeze a 15-minute single-use `batchReviewId` (`couriermcp_batch_review`), commit once (`couriermcp_batch_commit`) with per-item `book_uncertain` fault isolation.
- **MCP Surface**: 24 annotated local MCP tools (stdio + Streamable HTTP `127.0.0.1:3781/mcp`), 5 read-only Resources (`couriermcp://status`, `couriermcp://config`, `couriermcp://schema/sf`, `couriermcp://schema/jd`, `couriermcp://batch/queue`), 4 Prompts (`courier-setup`, `ship-parcel`, `batch-ship`, `troubleshoot-session`), and 23 scoped Remote MCP tools (`LOCAL_ONLY_TOOLS` strictly blocked remotely).
- **Background Service Templates**: Ships ready-to-use macOS Aqua `LaunchAgent` (`service/macos/com.couriermcp.server.plist`, preserving macOS Keychain cookies) and Linux `systemd` (`service/linux/couriermcp.service`).

---

## Independent Verification & Testing

```bash
npm test
```

Inspect every outgoing request yourself with `mitmproxy` or Charles Proxy — see our [Security & Audit Guide](https://couriermcp.com/docs/security.html) and [SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE) © 2026 CourierMCP
