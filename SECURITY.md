# Security Policy

## Zero Credential Custody Guarantee

`@couriermcp/client` is designed so that carrier credentials **never** leave the shop computer:

1. **Local-Only Carrier Auth**: SF Express HK and JD Logistics HK passwords, SMS OTPs, CAPTCHA/verification proofs, session cookies, and app auth tokens stay exclusively on your machine under `~/.couriermcp/` (mode `0600`).
2. **Egress Firewall (`src/core/egress-guard.mjs`)**: Every outbound payload to `https://api.couriermcp.com` is recursively scanned before transmission (and before E2EE encryption for relay traffic) to block any credential field, cookie header, or secret token. Verified continuously by `tests/zero-credential-leak.test.mjs`.
3. **Signed Declarative Web Config (`src/browser/cdp.mjs`)**: JD Logistics browser automation uses narrow declarative JSON verified locally with Ed25519 against pinned public keys (`PINNED_WEB_CONFIG_PUBLIC_KEYS`). No executable JavaScript is ever downloaded or evaluated from the server (`noRemoteCodeExecution: true`).
4. **Localhost Listener Isolation**:
   - Ephemeral Action Portal (`127.0.0.1:<random>`): 256-bit nonce path, `script-src 'none'` CSP, single-use per-stage CSRF, password buffer zeroing.
   - Local API & MCP (`127.0.0.1:3781`): high-entropy local Bearer token (`0600`), strict `Host` allowlist, cross-origin rejection. Never expose port `3781` publicly.
   - Local Web Order Helper (`127.0.0.1:3782/desk`): `SameSite=Strict` cookie, session CSRF, strict CSP, `textContent`-only DOM rendering.
5. **Approval & Spending Guardrails**:
   - `approvalMode` defaults to `confirm_each` and is strictly read-only from MCP and REST adapters.
   - Remote AI bookings enforce cumulative daily caps (`remoteLimits`) and single-use immutable `draftId` / `batchReviewId` / `printPreviewId` tokens.
6. **Honest Mode Separation (Local/AI vs. Free Web Shop)**:
   - **Local / AI Mode**: Zero cloud database — recipient details exist only in volatile RAM while compiling the carrier request.
   - **Free Web Shop Mode (`seller.couriermcp.com` / `buyer.couriermcp.com` + Desktop Printer)**: Buyer submissions encrypt in the browser before upload and are stored at rest under per-shop server-managed AES-256-GCM envelope encryption, allowing the server to decrypt daily operational records (orders, customer profiles, and payment slips) strictly for authenticated **shop owners** and **owner-authorized temporary helpers (24h/7d auto-expiring pass) or owner-approved permanent staff** (helpers/staff are strictly blocked from payment settings, sender address, desktop printers, member management, billing, and bulk customer purge; expired temp passes disconnect via server alarm; all mutations record operator attribution), while paired print computers decrypt locally; old payment slips are auto-purged. Carrier credentials remain 100% local on the print computer.

## Reporting a Vulnerability

Please report security issues privately by emailing **hello@couriermcp.com** (or **privacy@couriermcp.com** for data-privacy concerns). Please do **not** open a public GitHub issue for undisclosed security vulnerabilities.

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.
