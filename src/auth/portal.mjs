import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync} from 'node:fs';

const PORTAL_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; script-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export const CREDENTIAL_CSP = PORTAL_CSP;

export const REMOTE_BROWSER_CSP = [
  "default-src 'none'",
  "img-src 'self' blob: data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const SLIDER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://static.geetest.com https://gcaptcha4.geetest.com https://*.geetest.com",
  "connect-src 'self' https://gcaptcha4.geetest.com https://static.geetest.com https://*.geetest.com",
  "img-src 'self' https://static.geetest.com https://gcaptcha4.geetest.com https://*.geetest.com data:",
  "style-src 'unsafe-inline' https://static.geetest.com https://*.geetest.com",
  "frame-src https://*.geetest.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

const MAX_FORM_BYTES = 16 * 1024;
const MAX_REMOTE_INPUT_BYTES = 8 * 1024;
const MAX_PROXY_BYTES = 1024 * 1024;
const QUICK_TUNNEL_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i;
const QUICK_TUNNEL_HOST_RE = /^[a-z0-9-]+\.trycloudflare\.com$/i;

export function isQuickTunnelOrigin(origin) {
  return QUICK_TUNNEL_ORIGIN_RE.test(String(origin || '').trim());
}

export function isLoopbackAddress(remoteAddress) {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
}

export function allowHost(hostHeader, localPort, publicOrigin = '', extraHosts = null) {
  const host = String(hostHeader || '').trim().toLowerCase();
  if (!host) return false;
  if (localPort != null && (host === `127.0.0.1:${localPort}` || host === `localhost:${localPort}`)) return true;
  if (extraHosts && extraHosts.has(host)) return true;
  if (publicOrigin) {
    try {
      const u = /^https?:\/\//i.test(publicOrigin) ? new URL(publicOrigin) : new URL(`https://${publicOrigin}`);
      if (host === u.host.toLowerCase() || host === u.hostname.toLowerCase()) return true;
    } catch { /* ignore invalid */ }
  }
  return false;
}

export function allowOrigin(originHeader, localPort, publicOrigin = '', extraHosts = null) {
  const raw = String(originHeader || '').trim();
  if (!raw) return true;
  if (localPort != null && (raw === `http://127.0.0.1:${localPort}` || raw === `http://localhost:${localPort}`)) return true;
  if (publicOrigin) {
    const normalizedPublic = String(publicOrigin).trim().replace(/\/$/, '').toLowerCase();
    if (raw.toLowerCase() === normalizedPublic) return true;
  }
  if (isQuickTunnelOrigin(raw)) {
    try {
      const originHost = new URL(raw).host.toLowerCase();
      if (extraHosts && extraHosts.has(originHost)) return true;
      if (publicOrigin && isQuickTunnelOrigin(publicOrigin)) {
        if (new URL(publicOrigin).host.toLowerCase() === originHost) return true;
      }
    } catch { /* ignore */ }
  }
  return false;
}

function htmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

function originAndWildcard(urlOrHost) {
  const out = [];
  if (!urlOrHost) return out;
  try {
    const u = /^https?:\/\//i.test(urlOrHost) ? new URL(urlOrHost) : new URL(`https://${urlOrHost}`);
    if (u.protocol !== 'https:') return out;
    out.push(u.origin);
    const parts = u.hostname.toLowerCase().split('.').filter(Boolean);
    if (parts.length >= 2) {
      out.push(`https://*.${parts.slice(-2).join('.')}`);
    }
  } catch { /* ignore invalid */ }
  return out;
}

/**
 * Declarative CSP for interactive JCap captcha stage, derived strictly from
 * Worker-supplied `jcap` config (zero hardcoded carrier domains in client/).
 */
export function buildCaptchaCsp(jcap = {}) {
  const origins = new Set();
  for (const src of [
    jcap.scriptUrl,
    jcap.origin,
    jcap.referer,
    jcap.proxyHost,
    ...(Array.isArray(jcap.cspOrigins) ? jcap.cspOrigins : []),
  ]) {
    for (const o of originAndWildcard(src)) origins.add(o);
  }
  const list = [...origins].join(' ');
  const ext = list ? ` ${list}` : '';
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'${ext}`,
    `connect-src 'self' data:${ext}`,
    `img-src 'self' data: blob:${ext}`,
    `style-src 'unsafe-inline'${ext}`,
    `font-src 'self' data:${ext}`,
    `frame-src 'self'${ext}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

function inferCarrierMeta(title, carrier = null) {
  const c = String(carrier || '').toLowerCase();
  const t = String(title || '').toLowerCase();
  if (c === 'sf' || t.includes('sf ') || t.includes('sf express') || t.includes('順豐')) {
    return {
      key: 'sf',
      badge: 'SF Express HK · 順豐香港',
      accent: '#0f172a',
      badgeBg: '#eef2ff',
      badgeFg: '#1e3a8a',
      accountLabel: '香港手機號碼 / HK Mobile Number',
      accountPlaceholder: '例如 91234567',
      passwordLabel: '順豐 App 密碼 / Password',
      passwordPlaceholder: '請輸入順豐登入密碼',
    };
  }
  if (c === 'jd' || t.includes('jd ') || t.includes('jd logistics') || t.includes('京東')) {
    return {
      key: 'jd',
      badge: 'JD Logistics HK · 京東快遞',
      accent: '#1d4ed8',
      badgeBg: '#fef2f2',
      badgeFg: '#991b1b',
      accountLabel: '京東帳號 / JD Account (手機或用戶名)',
      accountPlaceholder: '輸入京東手機號碼或帳號',
      passwordLabel: '京東密碼 / Password',
      passwordPlaceholder: '請輸入京東登入密碼',
    };
  }
  return {
    key: 'generic',
    badge: 'CourierMCP HK',
    accent: '#1d4ed8',
    badgeBg: '#eff6ff',
    badgeFg: '#1d4ed8',
    accountLabel: '帳號 / Account',
    accountPlaceholder: 'Enter account or mobile number',
    passwordLabel: '密碼 / Password',
    passwordPlaceholder: 'Enter password',
  };
}

const PORTAL_CSS = `
*,*::before,*::after{box-sizing:border-box}
:root{
  --bg:#f3f6fb;--card:#ffffff;--ink:#0f172a;--muted:#475569;--subtle:#64748b;
  --line:#e2e8f0;--input-line:#cbd5e1;--cobalt:#1d4ed8;--cobalt-hover:#1e40af;
  --green-bg:#ecfdf5;--green-fg:#047857;--green-bd:#a7f3d0;
  --amber-bg:#fffbeb;--amber-fg:#92400e;--amber-bd:#fde68a;
  --red-bg:#fef2f2;--red-fg:#b91c1c;--red-bd:#fecaca;
}
html,body{margin:0;padding:0;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang HK","Noto Sans TC",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
body{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 16px}
.shell{width:100%;max-width:460px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;box-shadow:0 12px 32px rgba(15,23,42,.08);overflow:hidden}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:16px 22px;border-bottom:1px solid var(--line);background:linear-gradient(180deg,#ffffff 0%,#f8fafc 100%)}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
.brand-name{font-weight:700;font-size:15px;letter-spacing:-0.01em;color:var(--ink)}
.shield{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;background:var(--green-bg);color:var(--green-fg);border:1px solid var(--green-bd);font-size:11.5px;font-weight:600;white-space:nowrap}
.body{padding:22px 24px 24px}
.carrier-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:14px;flex-wrap:wrap}
.carrier-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;font-size:12px;font-weight:600}
.steps{display:flex;align-items:center;gap:6px;margin:0 0 18px;padding:0;list-style:none}
.step{flex:1;display:flex;align-items:center;gap:6px;padding:6px 9px;border-radius:10px;font-size:11.5px;font-weight:600;background:#f8fafc;color:var(--subtle);border:1px solid var(--line)}
.step .num{width:18px;height:18px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;background:#e2e8f0;color:var(--muted);flex-shrink:0}
.step.active{background:#eff6ff;color:var(--cobalt);border-color:#bfdbfe}
.step.active .num{background:var(--cobalt);color:#fff}
.step.done{background:var(--green-bg);color:var(--green-fg);border-color:var(--green-bd)}
.step.done .num{background:#10b981;color:#fff}
h1{margin:0 0 6px;font-size:20px;line-height:1.3;font-weight:700;letter-spacing:-0.015em}
.lead{margin:0 0 18px;font-size:13.5px;line-height:1.55;color:var(--muted)}
.alert{padding:11px 13px;border-radius:10px;font-size:13px;line-height:1.5;margin-bottom:16px;border:1px solid}
.alert-warn{background:var(--amber-bg);color:var(--amber-fg);border-color:var(--amber-bd)}
.alert-err{background:var(--red-bg);color:var(--red-fg);border-color:var(--red-bd)}
.alert-info{background:#eff6ff;color:#1e40af;border-color:#bfdbfe}
.field{display:block;margin-bottom:14px}
.field-label{display:block;font-size:13px;font-weight:600;color:var(--ink);margin-bottom:6px}
.input{width:100%;padding:11px 14px;font-size:15px;line-height:1.4;color:var(--ink);background:#fff;border:1.5px solid var(--input-line);border-radius:10px;outline:none;transition:border-color .15s,box-shadow .15s}
.input:focus{border-color:var(--cobalt);box-shadow:0 0 0 3px rgba(29,78,216,.14)}
.input-otp{letter-spacing:0.28em;font-size:20px;font-weight:700;text-align:center;font-variant-numeric:tabular-nums}
.btn{width:100%;display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:12px 16px;border-radius:10px;font-size:14.5px;font-weight:600;cursor:pointer;border:1.5px solid transparent;text-decoration:none;transition:background .15s,border-color .15s,transform .05s}
.btn:active{transform:translateY(1px)}
.btn-primary{background:var(--cobalt);color:#fff}
.btn-primary:hover{background:var(--cobalt-hover)}
.btn-primary:disabled{opacity:.6;cursor:not-allowed}
.btn-secondary{background:#f8fafc;color:var(--ink);border-color:var(--input-line);margin-top:10px}
.btn-secondary:hover{background:#f1f5f9;border-color:#94a3b8}
.divider{display:flex;align-items:center;gap:10px;margin:14px 0 4px;color:var(--subtle);font-size:12px}
.divider::before,.divider::after{content:"";flex:1;height:1px;background:var(--line)}
.qr-wrap{display:flex;flex-direction:column;align-items:center;margin:10px 0 18px}
.qr-frame{background:#fff;border:1.5px solid var(--line);border-radius:14px;padding:14px;box-shadow:0 4px 14px rgba(15,23,42,.05)}
.qr-frame img{display:block;width:220px;height:220px;object-fit:contain;border-radius:6px}
.qr-steps{margin:0;padding:12px 14px 12px 30px;background:#f8fafc;border:1px solid var(--line);border-radius:10px;font-size:13px;line-height:1.65;color:var(--muted)}
.status-box{display:flex;flex-direction:column;align-items:center;text-align:center;padding:14px 4px 6px}
.spinner{width:38px;height:38px;border:3.5px solid #dbeafe;border-top-color:var(--cobalt);border-radius:50%;animation:cmcp-spin .85s linear infinite;margin-bottom:14px}
@keyframes cmcp-spin{to{transform:rotate(360deg)}}
.icon-circle{width:54px;height:54px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;margin-bottom:14px}
.icon-ok{background:var(--green-bg);color:var(--green-fg);border:1.5px solid var(--green-bd)}
.icon-err{background:var(--red-bg);color:var(--red-fg);border:1.5px solid var(--red-bd)}
.icon-warn{background:var(--amber-bg);color:var(--amber-fg);border:1.5px solid var(--amber-bd)}
.status-pill{display:inline-flex;align-items:center;gap:8px;padding:10px 14px;border-radius:10px;background:#f8fafc;border:1px solid var(--line);font-size:13.5px;font-weight:500;color:var(--ink);width:100%;margin:4px 0 14px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--cobalt);flex-shrink:0}
.foot{margin-top:14px;text-align:center;font-size:12px;line-height:1.5;color:var(--subtle);padding:0 8px}
.foot strong{color:var(--muted);font-weight:600}
`;

const EMBLEM_SVG = `<svg width="26" height="26" viewBox="0 0 28 28" fill="none" aria-hidden="true"><rect width="28" height="28" rx="8" fill="#1d4ed8"/><path d="M7.5 11.2 14 7.5l6.5 3.7v7.6L14 22.5l-6.5-3.7v-7.6Z" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/><path d="M7.5 11.2 14 14.9l6.5-3.7M14 14.9v7.6" stroke="#93c5fd" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const SHIELD_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 1.5 13.5 3.6v4.1c0 3.3-2.3 5.8-5.5 6.8C4.8 13.5 2.5 11 2.5 7.7V3.6L8 1.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="m5.8 8.1 1.5 1.5 3-3.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHECK_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12.5 9.8 17.3 19 8" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ERR_SVG = `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 8v5m0 3.5h.01" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/></svg>`;

function renderSteps(stepIndex) {
  const labels = ['登入', '安全驗證', '完成'];
  return `<ol class="steps" aria-label="Progress">${labels.map((label, idx) => {
    const num = idx + 1;
    const cls = num < stepIndex ? 'step done' : num === stepIndex ? 'step active' : 'step';
    const mark = num < stepIndex ? '✓' : String(num);
    return `<li class="${cls}"><span class="num">${mark}</span><span>${label}</span></li>`;
  }).join('')}</ol>`;
}

function renderShell({title, carrier = null, step = 1, heading, lead = '', body, refresh = null, scripts = ''}) {
  const meta = inferCarrierMeta(title, carrier);
  const refreshTag = refresh ? `<meta http-equiv="refresh" content="${refresh.seconds};url=${htmlEscape(refresh.url)}">` : '';
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refreshTag}<title>${htmlEscape(title)}</title><style>${PORTAL_CSS}</style></head><body><main class="shell"><section class="card"><header class="topbar"><div class="brand">${EMBLEM_SVG}<span class="brand-name">CourierMCP</span></div><span class="shield">${SHIELD_SVG}本機零憑證 · Local Only</span></header><div class="body"><div class="carrier-row"><span class="carrier-pill" style="background:${meta.badgeBg};color:${meta.badgeFg}">${htmlEscape(meta.badge)}</span></div>${step ? renderSteps(step) : ''}${heading ? `<h1>${htmlEscape(heading)}</h1>` : ''}${lead ? `<p class="lead">${htmlEscape(lead)}</p>` : ''}${body}</div></section><p class="foot"><strong>Zero-Credential Custody</strong> · 你輸入的密碼、驗證碼及工作階段只會在本機直接傳送至快遞公司，絕不經過 CourierMCP 伺服器或 AI 對話。</p></main>${scripts}</body></html>`;
}

/**
 * Listener #1: Ephemeral Protected Local Action Portal.
 * - Random loopback port (127.0.0.1:0)
 * - 256-bit unguessable URL prefix (/a/<nonce>/...)
 * - Strict CSP (no scripts), single-use CSRF token, PRG 303 redirect, Buffer zeroing
 * - Credentials submitted here NEVER leave this machine
 */
export async function startLocalActionPortal({title = 'CourierMCP Local Login', carrier = null, mode = 'sf_qr', qrDataUrl = '', onSubmit = null, onPoll = null, timeoutMs = 5 * 60 * 1000} = {}) {
  const nonce = randomBytes(32).toString('hex');
  let csrf = randomBytes(24).toString('hex');
  let state = {done: false, status: 'pending', message: ''};

  const server = createServer(async (req, res) => {
    const port = server.address()?.port;
    const remote = req.socket?.remoteAddress;
    res.setHeader('Content-Security-Policy', PORTAL_CSP);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');

    if (remote && !isLoopbackAddress(remote)) {
      res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Forbidden');
      return;
    }
    if (!allowHost(req.headers.host, port)) {
      res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Forbidden');
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const prefix = `/a/${nonce}`;
    if (url.pathname === prefix) {
      res.writeHead(302, {Location: `${prefix}/`});
      res.end();
      return;
    }
    if (!url.pathname.startsWith(`${prefix}/`)) {
      res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Not Found');
      return;
    }

    const sub = url.pathname.slice(prefix.length) || '/';

    if ((req.method === 'GET' || req.method === 'HEAD') && sub === '/status') {
      if (req.method === 'GET' && onPoll && !state.done) {
        try {
          const polled = await onPoll();
          if (polled?.done) state = {done: true, status: 'ok', message: polled.message || 'Signed in locally.'};
        } catch (err) {
          state = {done: false, status: 'error', message: err.message};
        }
      }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const isOk = state.done || state.status === 'ok';
      const isErr = state.status === 'error';
      const statusHtml = isOk
        ? `<div class="status-box"><div class="icon-circle icon-ok">${CHECK_SVG}</div><h1>登入完成 · Signed In</h1><p class="lead">${htmlEscape(state.message || '已於本機安全儲存登入工作階段，你可以關閉此視窗。')}</p></div>`
        : isErr
          ? `<div class="status-box"><div class="icon-circle icon-err">${ERR_SVG}</div><h1>登入未完成 · Sign-In Failed</h1><p class="lead">${htmlEscape(state.message || '請返回並重試。')}</p></div>`
          : `<div class="status-box"><div class="spinner" role="status" aria-label="Loading"></div><h1>等待確認中…</h1><p class="lead">${htmlEscape(state.message || '正在向快遞公司確認登入狀態，頁面會自動重新整理。')}</p></div>`;
      res.end(renderShell({
        title,
        carrier: carrier || (mode === 'sf_qr' ? 'sf' : null),
        step: isOk ? 3 : 2,
        heading: '',
        body: statusHtml,
        refresh: !isOk && !isErr ? {seconds: 2, url: `${prefix}/status`} : null,
      }));
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && sub === '/') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      if (mode === 'sf_qr') {
        const qrBody = `<div class="qr-wrap"><div class="qr-frame">${qrDataUrl ? `<img src="${htmlEscape(qrDataUrl)}" alt="SF Login QR">` : '<div class="spinner"></div>'}</div></div><ol class="qr-steps"><li>打開手機上的<strong>順豐香港 App (SFHK)</strong></li><li>點擊右上角<strong>掃一掃</strong>並對準上方二維碼</li><li>在手機點按<strong>確認登入</strong>，此頁面會自動完成</li></ol><div style="margin-top:16px"><a class="btn btn-secondary" href="${prefix}/status">立即檢查登入狀態 · Check status</a></div>`;
        res.end(renderShell({
          title,
          carrier: carrier || 'sf',
          step: 2,
          heading: '手機掃碼登入順豐香港',
          lead: '使用官方順豐手機 App 掃描二維碼，登入工作階段僅保存於本機（約 7 天有效）。',
          body: qrBody,
          refresh: {seconds: 3, url: `${prefix}/status`},
        }));
      } else {
        const meta = inferCarrierMeta(title, carrier);
        const formBody = `<form method="POST" action="${prefix}/submit"><input type="hidden" name="csrf" value="${csrf}"><label class="field"><span class="field-label">${htmlEscape(meta.accountLabel)}</span><input class="input" name="username" required autocomplete="username" placeholder="${htmlEscape(meta.accountPlaceholder)}"></label><label class="field"><span class="field-label">${htmlEscape(meta.passwordLabel)}</span><input class="input" type="password" name="password" required autocomplete="current-password" placeholder="${htmlEscape(meta.passwordPlaceholder)}"></label><button class="btn btn-primary" type="submit">本機安全登入 · Sign In Locally</button></form>`;
        res.end(renderShell({
          title,
          carrier,
          step: 1,
          heading: '本機安全登入 · Local Sign-In',
          lead: '憑證只於此電腦本機加密封裝並直接送往快遞公司，不會上傳至任何伺服器。',
          body: formBody,
        }));
      }
      return;
    }

    if (req.method === 'POST' && sub === '/submit') {
      if (!allowOrigin(req.headers.origin, port)) {
        res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Forbidden');
        return;
      }
      const chunks = [];
      try {
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks);
        const params = new URLSearchParams(raw.toString('utf8'));
        const token = params.get('csrf') || '';
        if (!safeEqual(token, csrf)) {
          res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Invalid CSRF token');
          return;
        }
        csrf = randomBytes(24).toString('hex');
        const creds = {
          username: params.get('username') || '',
          password: params.get('password') || '',
        };
        if (onSubmit) {
          const result = await onSubmit(creds);
          state = {done: true, status: 'ok', message: result?.message || 'Signed in locally.'};
        }
        res.writeHead(303, {Location: `${prefix}/status`});
        res.end();
      } catch (err) {
        state = {done: false, status: 'error', message: err.message};
        res.writeHead(303, {Location: `${prefix}/status`});
        res.end();
      } finally {
        for (const c of chunks) c.fill(0);
      }
      return;
    }

    res.writeHead(405, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Method Not Allowed');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/a/${nonce}/`;
  const timer = setTimeout(() => {
    server.close();
  }, timeoutMs);
  timer.unref?.();

  return {
    url,
    port: addr.port,
    close: () => new Promise(resolve => {
      clearTimeout(timer);
      server.close(() => resolve());
    }),
  };
}

const STAGE_FORMS = Object.freeze({
  credentials: {
    fields: [
      {name: 'account', label: 'Account / mobile', type: 'text', autocomplete: 'username'},
      {name: 'secret', label: 'Password', type: 'password', autocomplete: 'current-password'},
    ],
    secret: 'secret',
  },
  slider: {
    fields: [
      {name: 'lot_number', label: 'lot_number', type: 'hidden', autocomplete: 'off'},
      {name: 'captcha_output', label: 'captcha_output', type: 'hidden', autocomplete: 'off'},
      {name: 'pass_token', label: 'pass_token', type: 'hidden', autocomplete: 'off'},
      {name: 'gen_time', label: 'gen_time', type: 'hidden', autocomplete: 'off'},
    ],
    secret: null,
  },
  captcha: {
    fields: [
      {name: 'vt', label: 'vt', type: 'hidden', autocomplete: 'off'},
    ],
    secret: 'vt',
  },
  sms: {
    fields: [{name: 'code', label: 'SMS code', type: 'text', autocomplete: 'one-time-code'}],
    secret: 'code',
  },
  qr: {
    fields: [],
    secret: null,
  },
  remote_browser: {
    fields: [],
    secret: null,
  },
});

function credentialsStageHtml(title, prefix, stage, carrier) {
  const meta = inferCarrierMeta(title, carrier);
  const alertHtml = stage.error
    ? `<div class="alert alert-err">${htmlEscape(stage.error)}</div>`
    : stage.warning
      ? `<div class="alert alert-warn">${htmlEscape(stage.warning)}</div>`
      : '';
  const prefillAccount = stage.account ? ` value="${htmlEscape(stage.account)}"` : '';
  const smsSecondary = stage.allowSmsFallback
    ? `<div class="divider">或者 · OR</div><button class="btn btn-secondary" type="submit" name="mode" value="sms" formnovalidate>改用短訊驗證碼登入 · Sign in with SMS instead</button>`
    : '';
  const body = `${alertHtml}<form method="POST" action="${prefix}/submit/credentials"><input type="hidden" name="csrf" value="${stage.csrf}"><label class="field"><span class="field-label">${htmlEscape(meta.accountLabel)}</span><input class="input" name="account" type="text" required autocomplete="username" placeholder="${htmlEscape(meta.accountPlaceholder)}"${prefillAccount}></label><label class="field"><span class="field-label">${htmlEscape(meta.passwordLabel)}</span><input class="input" name="secret" type="password" required autocomplete="current-password" placeholder="${htmlEscape(meta.passwordPlaceholder)}"></label><button class="btn btn-primary" type="submit" name="mode" value="password">繼續本機登入 · Continue</button>${smsSecondary}</form>`;
  return renderShell({
    title,
    carrier,
    step: 1,
    heading: '本機安全登入 · Sign In Locally',
    lead: stage.note || '輸入你的快遞帳號，所有憑證只會在本機直接送往快遞公司。',
    body,
  });
}

function smsStageHtml(title, prefix, stage, carrier) {
  const alertHtml = stage.warning
    ? `<div class="alert alert-warn">${htmlEscape(stage.warning)}</div>`
    : stage.error
      ? `<div class="alert alert-err">${htmlEscape(stage.error)}</div>`
      : '';
  const body = `${alertHtml}<form method="POST" action="${prefix}/submit/sms"><input type="hidden" name="csrf" value="${stage.csrf}"><label class="field"><span class="field-label">6 位數短訊驗證碼 / 6-Digit SMS Code</span><input class="input input-otp" name="code" type="text" inputmode="numeric" maxlength="8" required autocomplete="one-time-code" placeholder="••••••"></label><button class="btn btn-primary" type="submit">驗證並登入 · Verify &amp; Sign In</button></form>`;
  return renderShell({
    title,
    carrier,
    step: 2,
    heading: '輸入短訊驗證碼 · Enter SMS Code',
    lead: stage.note || '請輸入你手機收到的 6 位數短訊驗證碼以完成裝置驗證。',
    body,
  });
}

function qrStageHtml(title, prefix, stage, carrier) {
  const qrDataUrl = stage.qrDataUrl || '';
  const body = `<div class="qr-wrap"><div class="qr-frame">${qrDataUrl ? `<img src="${htmlEscape(qrDataUrl)}" alt="SF Login QR">` : '<div class="spinner" role="status"></div>'}</div></div><ol class="qr-steps"><li>打開手機上的<strong>順豐香港 App (SFHK)</strong></li><li>點擊右上角<strong>掃一掃</strong>並掃描上方二維碼</li><li>在手機點按<strong>確認登入</strong>，此頁面會自動更新並完成</li></ol>`;
  return renderShell({
    title,
    carrier: carrier || 'sf',
    step: 2,
    heading: '手機掃碼登入順豐網站 · Scan QR Code',
    lead: stage.note || '掃描二維碼後即可於本機保存約 7 天有效的順豐香港網站登入狀態。',
    body,
    refresh: {seconds: 2, url: `${prefix}/`},
  });
}

function sliderStageHtml(title, prefix, stage, carrier) {
  const captchaId = String(stage.captcha?.captchaId || '');
  const language = String(stage.captcha?.language || 'zho-hk');
  const scriptSrc = String(stage.captcha?.scriptUrl || 'https://static.geetest.com/v4/gt4.js');
  const body = `<div class="status-pill"><span class="dot"></span><span id="status">正在載入安全滑塊驗證…</span></div><button id="again" hidden type="button" class="btn btn-secondary">重新開啟滑塊驗證 · Try again</button><form id="f" method="POST" action="${prefix}/submit/slider" hidden><input name="csrf" value="${stage.csrf}"><input id="i_lot" name="lot_number"><input id="i_out" name="captcha_output"><input id="i_tok" name="pass_token"><input id="i_gen" name="gen_time"></form>`;
  const scripts = `<script src="${htmlEscape(scriptSrc)}"></script><script>(function(){var s=document.getElementById('status'),b=document.getElementById('again'),f=document.getElementById('f');if(typeof initGeetest4!=='function'){s.textContent='滑塊元件未載入，請重新整理頁面。';return;}initGeetest4({captchaId:${JSON.stringify(captchaId)},product:'bind',language:${JSON.stringify(language)},protocol:'https://'},function(c){b.onclick=function(){c.showCaptcha();};c.onReady(function(){b.hidden=false;s.textContent='請拖動滑塊完成安全驗證，完成後將自動發送短訊驗證碼。';c.showCaptcha();}).onSuccess(function(){var r=c.getValidate()||{};document.getElementById('i_lot').value=String(r.lot_number||'');document.getElementById('i_out').value=String(r.captcha_output||'');document.getElementById('i_tok').value=String(r.pass_token||'');document.getElementById('i_gen').value=String(r.gen_time||'');b.hidden=true;s.textContent='驗證完成，正在發送短訊驗證碼…';f.submit();}).onClose(function(){s.textContent='請按「重新開啟滑塊驗證」完成驗證。';}).onError(function(){s.textContent='驗證載入失敗，請按「重新開啟滑塊驗證」。';});});})();</script>`;
  return renderShell({
    title,
    carrier: carrier || 'sf',
    step: 2,
    heading: '安全滑塊驗證 · Security Verification',
    lead: stage.note || '請完成下方滑塊驗證以發送 6 位數短訊驗證碼。',
    body,
    scripts,
  });
}

function captchaStageHtml(title, prefix, stage, carrier) {
  const cfg = stage.captcha || {};
  const jcap = cfg.jcap || {};
  const profile = cfg.profile || {};
  const ctx = {
    sid: String(cfg.sid || ''),
    account: String(cfg.account || ''),
    uuid: String(cfg.uuid || profile.uuid || ''),
    countryCode: String(jcap.countryCode || '852'),
    scriptUrl: String(jcap.scriptUrl || ''),
    proxyHost: String(jcap.proxyHost || ''),
    proxyPathPrefix: String(jcap.proxyPathPrefix || '/cgi-bin/'),
    appName: String(profile.appDisplayName || profile.appName || ''),
    appVersion: String(profile.appVersion || ''),
    build: String(profile.build || ''),
    bundleId: String(jcap.bundleId || profile.bundleId || ''),
    osVersion: String(profile.osVersion || '13'),
    sdkVersion: String(jcap.sdkVersion || profile.jcapSdkVersion || ''),
  };
  const body = `<div class="status-pill"><span class="dot"></span><span id="status">正在載入京東安全驗證…</span></div><button id="again" type="button" class="btn btn-primary">開始／重試驗證 · Start Verification</button><form id="f" method="POST" action="${prefix}/submit/captcha" hidden><input name="csrf" value="${stage.csrf}"><input id="i_vt" name="vt"></form>`;
  const scripts = `<script>(function(){
var status=document.getElementById('status'),btn=document.getElementById('again'),form=document.getElementById('f'),vtInput=document.getElementById('i_vt');
var BASE=${JSON.stringify(prefix)};
var CTX=${JSON.stringify(ctx)};
var fp='',created=false,loaded=false;
var origOpen=XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open=function(method,url){
  try{
    var parsed=new URL(url,location.href);
    if(CTX.proxyHost&&parsed.hostname===CTX.proxyHost&&parsed.pathname.indexOf(CTX.proxyPathPrefix)===0){
      url=location.origin+BASE+'/jcap'+parsed.pathname+parsed.search;
    }
  }catch(_){}
  var args=Array.prototype.slice.call(arguments);
  args[1]=url;
  return origOpen.apply(this,args);
};
window.device={
  appConfig:function(){return JSON.stringify({sessionId:CTX.sid,udid:CTX.uuid,platform:'android',version:'1.0'});},
  deviceInfo:function(){return JSON.stringify({uid:CTX.uuid,din:'',dnm:'',dbn:'',did:'',dmd:'',anm:CTX.appName,avs:CTX.appVersion,abd:CTX.build,abu:CTX.bundleId,os:'android',osv:CTX.osVersion,sdv:CTX.sdkVersion,lan:'zh_HK',pt:'android',ua:'',uemps:'0',sen:'',tiny:'0'});},
  language:function(){return 'tc';},
  getFp:function(){return fp;},
  setFp:function(v){fp=v;},
  getAddtion:function(){return '';},
  readyCheck:function(){return '{}';},
  startCheck:function(){},
  onLoad:function(){
    if(created)return;
    created=true;
    var tries=0;
    var ready=setInterval(function(){
      if(typeof Jcap!=='undefined'&&typeof Jcap.appCreate==='function'&&typeof create==='function'){
        clearInterval(ready);
        status.textContent='請完成拼圖／滑塊驗證…';
        try{create(CTX.sid,JSON.stringify({account:CTX.account,countryCode:CTX.countryCode}));}
        catch(_){created=false;btn.disabled=false;status.textContent='驗證未完成，請按「開始／重試驗證」。';}
      }else if(++tries>=200){
        clearInterval(ready);
        created=false;
        btn.disabled=false;
        status.textContent='驗證元件載入逾時，請按「開始／重試驗證」。';
      }
    },50);
  },
  onSuccess:function(raw){
    try{
      var data=typeof raw==='string'?JSON.parse(raw):raw;
      if(!data||!data.vt)throw Error('vt');
      vtInput.value=String(data.vt);
      btn.hidden=true;
      status.textContent='驗證完成，正在本機完成登入…';
      form.submit();
    }catch(_){
      created=false;
      btn.disabled=false;
      status.textContent='驗證結果無效，請再試一次。';
    }
  },
  onFailure:function(){created=false;btn.disabled=false;status.textContent='驗證未完成，請按「開始／重試驗證」。';},
  showWebviewCaptcha:function(){},
  closeWebview:function(){},
  captchaType:function(){},
  loadError:function(){created=false;btn.disabled=false;status.textContent='驗證頁載入失敗，請再試一次。';},
  log:function(){},
  appCheck:function(){},
  destory:function(){}
};
function startVerify(){
  if(!CTX.scriptUrl){status.textContent='驗證設定缺失，請關閉並重試。';return;}
  btn.disabled=true;
  status.textContent='正在開啟京東安全驗證…';
  if(loaded&&typeof create==='function'){
    try{create(CTX.sid,JSON.stringify({account:CTX.account,countryCode:CTX.countryCode}));return;}catch(_){}
  }
  loaded=true;
  var s=document.createElement('script');
  s.src=CTX.scriptUrl;
  s.onerror=function(){loaded=false;btn.disabled=false;status.textContent='驗證腳本載入失敗，請檢查網絡後重試。';};
  document.head.appendChild(s);
}
btn.onclick=startVerify;
startVerify();
})();</script>`;
  return renderShell({
    title,
    carrier: carrier || 'jd',
    step: 2,
    heading: '京東安全驗證 · Security Challenge',
    lead: stage.note || '請完成京東互動驗證以繼續本機登入。',
    body,
    scripts,
  });
}

function remoteBrowserStageHtml(title, prefix, stage, carrier) {
  const meta = inferCarrierMeta(title, carrier || 'jd');
  const safePrefix = JSON.stringify(prefix);
  const safeCsrf = JSON.stringify(stage.csrf);
  const noteText = stage.note || '正在串流本機 Chrome 安全登入畫面。你可以直接點擊、輸入、拖拉滑塊，或直接掃描畫面上的 QR Code；登入完成後會自動保存並驗證，無需手動關閉視窗。';
  return `<!doctype html>
<html lang="zh-HK">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="robots" content="noindex,nofollow">
<title>${htmlEscape(title)}</title>
<style>
  *,*::before,*::after{box-sizing:border-box}
  body{margin:0;min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang HK","Noto Sans TC",sans-serif;background:#f4f6f9;color:#0f172a;display:flex;flex-direction:column;align-items:center;padding:16px 12px 28px}
  .wrap{width:100%;max-width:1040px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;box-shadow:0 12px 32px rgba(15,23,42,.08);overflow:hidden}
  .top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:14px 18px;border-bottom:1px solid #e2e8f0;background:#f8fafc}
  .brand{display:flex;align-items:center;gap:10px}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;background:${meta.accentBg};color:${meta.accent}}
  .host{font-size:12px;color:#475569;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#e2e8f0;padding:3px 8px;border-radius:6px}
  .status{font-size:13px;font-weight:600;color:#0f172a;display:flex;align-items:center;gap:8px}
  .dot{width:9px;height:9px;border-radius:50%;background:#10b981;display:inline-block}
  .dot.warn{background:#f59e0b}
  .note{margin:0;padding:10px 18px;font-size:13px;line-height:1.5;color:#334155;background:#f8fafc;border-bottom:1px solid #e2e8f0}
  .stage{position:relative;width:100%;background:#0f172a;display:flex;align-items:center;justify-content:center;min-height:420px;touch-action:none;user-select:none;-webkit-user-select:none;outline:none}
  .stage img{display:block;max-width:100%;max-height:76vh;width:auto;height:auto;cursor:pointer;touch-action:none;-webkit-user-drag:none}
  .overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#e2e8f0;font-size:14px;background:rgba(15,23,42,.55);pointer-events:none}
  .overlay.hidden{display:none}
  .bar{display:flex;flex-wrap:wrap;gap:8px;padding:12px 16px;border-top:1px solid #e2e8f0;background:#f8fafc;align-items:center}
  .bar input{flex:1 1 220px;min-width:160px;padding:9px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:14px;background:#fff;color:#0f172a}
  .bar button{padding:9px 13px;border-radius:10px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;font-size:13px;font-weight:600;cursor:pointer}
  .bar button:hover{background:#f1f5f9}
  .bar button.primary{background:${meta.accent};border-color:${meta.accent};color:#fff}
  .bar button.primary:hover{opacity:.92}
  .bar button.ok{background:#059669;border-color:#059669;color:#fff}
  .foot{padding:10px 18px;font-size:12px;color:#64748b;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;border-top:1px solid #f1f5f9}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="brand">
      <span class="badge">${htmlEscape(meta.badge)}</span>
      <span class="host" id="host">連線中…</span>
    </div>
    <div class="status"><span class="dot warn" id="dot"></span><span id="statusText">正在開啟安全瀏覽器畫面…</span></div>
  </div>
  <p class="note">${htmlEscape(noteText)}</p>
  <div class="stage" id="stage" tabindex="0">
    <img id="screen" alt="Remote secure sign-in viewport">
    <div class="overlay" id="overlay">正在載入登入畫面，請稍候…</div>
  </div>
  <div class="bar">
    <input id="textInput" type="text" autocomplete="off" placeholder="手機或快速輸入文字／手機號／驗證碼，然後按「傳送」">
    <button type="button" class="primary" id="sendTextBtn">傳送文字</button>
    <button type="button" id="bsBtn" title="Backspace">⌫</button>
    <button type="button" id="enterBtn" title="Enter">↵ Enter</button>
    <button type="button" id="backBtn">← 返回</button>
    <button type="button" id="reloadBtn">↻ 重新整理</button>
    <button type="button" class="ok" id="finishBtn">✓ 我已登入・驗證</button>
  </div>
  <div class="foot">
    <span>🔒 本機 Chrome 直連官網，憑證僅存於本機，絕不上傳伺服器</span>
    <span id="metaInfo">等待畫面…</span>
  </div>
</div>
<script>
(function(){
  var PREFIX=${safePrefix}, CSRF=${safeCsrf};
  var img=document.getElementById('screen'), stage=document.getElementById('stage'), overlay=document.getElementById('overlay');
  var hostEl=document.getElementById('host'), statusEl=document.getElementById('statusText'), dotEl=document.getElementById('dot'), metaEl=document.getElementById('metaInfo');
  var textInput=document.getElementById('textInput');
  var seq=0, vw=1280, vh=820, lastBlobUrl=null, stopped=false, dragging=false, lastMoveAt=0;

  function sendInput(payload){
    if(stopped) return Promise.resolve();
    return fetch(PREFIX+'/remote/input',{
      method:'POST',
      headers:{'Content-Type':'application/json','X-CSRF-Token':CSRF},
      body:JSON.stringify(payload)
    }).catch(function(){});
  }

  function mapCoords(e){
    var rect=img.getBoundingClientRect();
    if(!rect.width || !rect.height) return {x:0,y:0};
    var x=Math.max(0,Math.min(vw,(e.clientX-rect.left)*(vw/rect.width)));
    var y=Math.max(0,Math.min(vh,(e.clientY-rect.top)*(vh/rect.height)));
    return {x:Math.round(x),y:Math.round(y)};
  }

  img.addEventListener('pointerdown',function(e){
    e.preventDefault();
    stage.focus();
    dragging=true;
    try{img.setPointerCapture(e.pointerId);}catch(_){}
    var p=mapCoords(e);
    sendInput({kind:'mouse',type:'mousePressed',x:p.x,y:p.y,button:'left',buttons:1,clickCount:1});
  });

  img.addEventListener('pointermove',function(e){
    var now=Date.now();
    var minGap=dragging?28:110;
    if(now-lastMoveAt<minGap) return;
    lastMoveAt=now;
    if(dragging) e.preventDefault();
    var p=mapCoords(e);
    sendInput({kind:'mouse',type:'mouseMoved',x:p.x,y:p.y,button:dragging?'left':'none',buttons:dragging?1:0});
  });

  function endDrag(e){
    if(!dragging) return;
    dragging=false;
    e.preventDefault();
    try{img.releasePointerCapture(e.pointerId);}catch(_){}
    var p=mapCoords(e);
    sendInput({kind:'mouse',type:'mouseReleased',x:p.x,y:p.y,button:'left',buttons:0,clickCount:1});
  }
  img.addEventListener('pointerup',endDrag);
  img.addEventListener('pointercancel',endDrag);

  img.addEventListener('wheel',function(e){
    e.preventDefault();
    var p=mapCoords(e);
    sendInput({kind:'mouse',type:'mouseWheel',x:p.x,y:p.y,deltaX:Math.round(e.deltaX),deltaY:Math.round(e.deltaY)});
  },{passive:false});

  stage.addEventListener('keydown',function(e){
    if(document.activeElement===textInput) return;
    if((e.metaKey||e.ctrlKey) && (e.key==='v'||e.key==='V')) return; // handled by paste event
    if(e.metaKey||e.ctrlKey) return;
    e.preventDefault();
    if(e.key.length===1){
      sendInput({kind:'text',text:e.key});
    }else{
      sendInput({kind:'key',type:'keyDown',key:e.key,code:e.code,keyCode:e.keyCode});
      sendInput({kind:'key',type:'keyUp',key:e.key,code:e.code,keyCode:e.keyCode});
    }
  });

  stage.addEventListener('paste',function(e){
    if(document.activeElement===textInput) return;
    var txt=(e.clipboardData||window.clipboardData).getData('text');
    if(!txt) return;
    e.preventDefault();
    sendInput({kind:'text',text:txt});
  });

  function flushTextInput(){
    var val=textInput.value;
    if(!val) return;
    textInput.value='';
    sendInput({kind:'text',text:val});
  }
  document.getElementById('sendTextBtn').onclick=flushTextInput;
  textInput.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();flushTextInput();}});
  document.getElementById('bsBtn').onclick=function(){sendInput({kind:'key',type:'keyDown',key:'Backspace',code:'Backspace',keyCode:8});sendInput({kind:'key',type:'keyUp',key:'Backspace',code:'Backspace',keyCode:8});};
  document.getElementById('enterBtn').onclick=function(){sendInput({kind:'key',type:'keyDown',key:'Enter',code:'Enter',keyCode:13});sendInput({kind:'key',type:'keyUp',key:'Enter',code:'Enter',keyCode:13});};
  document.getElementById('backBtn').onclick=function(){sendInput({kind:'back'});};
  document.getElementById('reloadBtn').onclick=function(){sendInput({kind:'reload'});};
  document.getElementById('finishBtn').onclick=function(){
    statusEl.textContent='正在關閉瀏覽器並驗證登入狀態…';
    dotEl.className='dot warn';
    sendInput({kind:'finish'});
  };

  function pollFrame(){
    if(stopped) return;
    fetch(PREFIX+'/remote/frame?after='+seq,{cache:'no-store'}).then(function(res){
      if(stopped) return;
      if(res.status===200){
        var nextSeq=Number(res.headers.get('X-Frame-Seq')||0);
        var w=Number(res.headers.get('X-Viewport-W')||0);
        var h=Number(res.headers.get('X-Viewport-H')||0);
        var host=res.headers.get('X-Page-Host')||'';
        if(w>0) vw=w;
        if(h>0) vh=h;
        if(nextSeq>seq) seq=nextSeq;
        if(host) hostEl.textContent=host;
        return res.blob().then(function(blob){
          if(stopped) return;
          var url=URL.createObjectURL(blob);
          img.onload=function(){
            if(lastBlobUrl) URL.revokeObjectURL(lastBlobUrl);
            lastBlobUrl=url;
            overlay.classList.add('hidden');
            dotEl.className='dot';
            metaEl.textContent=vw+'×'+vh+' · 即時串流中';
          };
          img.src=url;
        });
      }
    }).catch(function(){}).finally(function(){
      if(!stopped) setTimeout(pollFrame,60);
    });
  }

  function pollState(){
    if(stopped) return;
    fetch(PREFIX+'/remote/state',{cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(function(st){
      if(!st||stopped) return;
      if(st.pageHost) hostEl.textContent=st.pageHost;
      if(st.terminal){
        stopped=true;
        window.location.replace(PREFIX+'/');
        return;
      }
      if(st.signedInDetected){
        statusEl.textContent='已偵測到登入跳轉！確認已進入後台後，請按右下角綠色「✓ 我已登入・驗證」按鈕';
        dotEl.className='dot';
      }else if(st.message){
        statusEl.textContent=st.message;
      }
    }).catch(function(){}).finally(function(){
      if(!stopped) setTimeout(pollState,1100);
    });
  }

  pollFrame();
  pollState();
})();
</script>
</body>
</html>`;
}

function statusOrTerminalHtml(title, prefix, {terminal, message, carrier}) {
  if (!terminal) {
    const body = `<div class="status-box"><div class="spinner" role="status" aria-label="Loading"></div><h1>處理中… · Working</h1><p class="lead">${htmlEscape(message || '正在與快遞公司安全連線，請稍候，頁面將自動更新。')}</p></div>`;
    return renderShell({
      title,
      carrier,
      step: 2,
      heading: '',
      body,
      refresh: {seconds: 1, url: `${prefix}/`},
    });
  }
  const st = terminal.status;
  if (st === 'completed') {
    const body = `<div class="status-box"><div class="icon-circle icon-ok">${CHECK_SVG}</div><h1>登入成功 · All Set</h1><p class="lead">${htmlEscape(terminal.message || '工作階段已安全儲存於本機，你可以關閉此視窗並回到 AI 對話。')}</p></div>`;
    return renderShell({title, carrier, step: 3, heading: '', body});
  }
  const isWarn = st === 'expired' || st === 'cancelled' || st === 'verify_pending';
  const heading = st === 'expired' ? '登入已逾時 · Session Expired' : st === 'cancelled' ? '已取消登入 · Cancelled' : '登入未完成 · Sign-In Failed';
  const body = `<div class="status-box"><div class="icon-circle ${isWarn ? 'icon-warn' : 'icon-err'}">${ERR_SVG}</div><h1>${heading}</h1><p class="lead">${htmlEscape(terminal.message || st)}</p></div>`;
  return renderShell({title, carrier, step: 0, heading: '', body});
}

async function readRequestBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    chunks.push(chunk);
    if (size > limit) break;
  }
  return {chunks, size};
}

async function proxyJcapRequest(req, res, {sub, search, jcap, fetchImpl}) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.writeHead(405, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Method Not Allowed');
    return;
  }
  const proxyHost = String(jcap?.proxyHost || '').trim();
  const proxyPathPrefix = String(jcap?.proxyPathPrefix || '/cgi-bin/');
  if (!proxyHost) {
    res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Forbidden');
    return;
  }
  const relPath = sub.slice('/jcap'.length) + (search || '');
  let target;
  try {
    target = new URL(relPath, `https://${proxyHost}`);
  } catch {
    res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Forbidden');
    return;
  }
  if (
    target.origin !== `https://${proxyHost}`
    || !target.pathname.startsWith(proxyPathPrefix)
    || target.pathname.includes('..')
    || !/^\/[a-zA-Z0-9/._-]+$/.test(target.pathname)
  ) {
    res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Forbidden');
    return;
  }

  const {chunks, size} = await readRequestBody(req, MAX_PROXY_BYTES);
  if (size > MAX_PROXY_BYTES) {
    res.writeHead(413, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Payload Too Large');
    return;
  }
  try {
    const body = Buffer.concat(chunks);
    const headers = {
      'Content-Type': req.headers['content-type'] || 'application/x-www-form-urlencoded',
      'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0',
    };
    if (jcap.referer) headers.Referer = jcap.referer;
    if (jcap.origin) headers.Origin = jcap.origin;
    const upstream = await fetchImpl(target.href, {
      method: req.method,
      headers,
      ...(req.method === 'POST' ? {body} : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.writeHead(upstream.status);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    if (!res.headersSent) res.writeHead(502, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end();
  } finally {
    for (const c of chunks) c.fill(0);
  }
}

/**
 * Staged credential form for async auth actions. Each stage gets its own
 * single-use CSRF token; credentials/sms/qr run with script-src 'none'; only
 * the loopback Host (or an allowed tunnel host) is served; secret fields are
 * handed to the action as Buffers and request buffers are zeroed.
 */
export async function startCredentialPortal({title = 'CourierMCP Local Sign-In', carrier = null, host = '127.0.0.1', createServerImpl = createServer, fetchImpl = fetch} = {}) {
  const nonce = randomBytes(32).toString('hex');
  const prefix = `/a/${nonce}`;
  const allowedHosts = new Set();
  let publicOrigin = '';
  let stage = null;
  let terminal = null;
  let message = 'Starting…';
  let remoteBrowser = null;

  const server = createServerImpl(async (req, res) => {
    const localPort = server.address()?.port;
    const remote = req.socket?.remoteAddress;
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('Content-Security-Policy', CREDENTIAL_CSP);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');

    if (remote && !isLoopbackAddress(remote)) {
      res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Forbidden');
      return;
    }

    const hostAllowed = allowHost(req.headers.host, localPort, publicOrigin, allowedHosts);
    if (!hostAllowed) {
      res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Not Found');
      return;
    }
    if (url.pathname === prefix) {
      res.writeHead(302, {Location: `${prefix}/`});
      res.end();
      return;
    }
    if (!url.pathname.startsWith(`${prefix}/`)) {
      res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Not Found');
      return;
    }

    const sub = url.pathname.slice(prefix.length);

    // Local JCap proxy route (active ONLY during the interactive JD captcha stage).
    if (!terminal && stage?.name === 'captcha' && sub.startsWith('/jcap/')) {
      if (!allowOrigin(req.headers.origin, localPort, publicOrigin, allowedHosts)) {
        res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Forbidden');
        return;
      }
      await proxyJcapRequest(req, res, {sub, search: url.search, jcap: stage.captcha?.jcap, fetchImpl});
      return;
    }

    // Remote browser screencast & input relay routes (active ONLY during remote_browser stage).
    if (sub === '/remote/state' && req.method === 'GET') {
      const bridgeState = remoteBrowser?.state?.() || null;
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify({
        stage: stage?.name || null,
        terminal: terminal ? {status: terminal.status, message: terminal.message} : null,
        message,
        ...(bridgeState || {}),
      }));
      return;
    }

    if (!terminal && stage?.name === 'remote_browser' && remoteBrowser && sub === '/remote/frame' && req.method === 'GET') {
      const after = Math.max(0, Number(url.searchParams.get('after') || 0) || 0);
      const frame = await remoteBrowser.waitForFrame(after, 2500);
      if (!frame || terminal) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(frame.bytes.length),
        'X-Frame-Seq': String(frame.seq),
        'X-Viewport-W': String(frame.width),
        'X-Viewport-H': String(frame.height),
        'X-Page-Host': String(frame.pageHost || ''),
      });
      res.end(frame.bytes);
      return;
    }

    if (!terminal && stage?.name === 'remote_browser' && remoteBrowser && sub === '/remote/input' && req.method === 'POST') {
      if (!allowOrigin(req.headers.origin, localPort, publicOrigin, allowedHosts)) {
        res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Forbidden');
        return;
      }
      if (!safeEqual(req.headers['x-csrf-token'], stage.csrf)) {
        res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Invalid CSRF token');
        return;
      }
      const {chunks, size} = await readRequestBody(req, MAX_REMOTE_INPUT_BYTES);
      try {
        if (size > MAX_REMOTE_INPUT_BYTES) {
          res.writeHead(413, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Payload Too Large');
          return;
        }
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Bad Request');
          return;
        }
        const out = await remoteBrowser.dispatchInput(payload);
        res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify(out));
      } finally {
        for (const chunk of chunks) chunk.fill(0);
      }
      return;
    }

    // GET / HEAD never mutate or consume stages (link-preview safe).
    if ((req.method === 'GET' || req.method === 'HEAD') && (sub === '/' || sub === '/status')) {
      const isHead = req.method === 'HEAD';
      if (!terminal && stage?.name === 'remote_browser') {
        res.setHeader('Content-Security-Policy', REMOTE_BROWSER_CSP);
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(isHead ? undefined : remoteBrowserStageHtml(title, prefix, stage, carrier));
        return;
      }
      if (!terminal && stage?.name === 'slider') {
        res.setHeader('Content-Security-Policy', SLIDER_CSP);
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(isHead ? undefined : sliderStageHtml(title, prefix, stage, carrier));
        return;
      }
      if (!terminal && stage?.name === 'captcha') {
        res.setHeader('Content-Security-Policy', buildCaptchaCsp(stage.captcha?.jcap));
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(isHead ? undefined : captchaStageHtml(title, prefix, stage, carrier));
        return;
      }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      if (isHead) {
        res.end();
        return;
      }
      if (terminal || !stage) {
        res.end(statusOrTerminalHtml(title, prefix, {terminal, message, carrier}));
        return;
      }
      if (stage.name === 'credentials') {
        res.end(credentialsStageHtml(title, prefix, stage, carrier));
        return;
      }
      if (stage.name === 'sms') {
        res.end(smsStageHtml(title, prefix, stage, carrier));
        return;
      }
      if (stage.name === 'qr') {
        res.end(qrStageHtml(title, prefix, stage, carrier));
        return;
      }
      res.end(statusOrTerminalHtml(title, prefix, {terminal: null, message, carrier}));
      return;
    }

    const match = /^\/submit\/([a-z]+)$/.exec(sub);
    if (req.method === 'POST' && match) {
      if (!allowOrigin(req.headers.origin, localPort, publicOrigin, allowedHosts)) {
        res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Forbidden');
        return;
      }
      const {chunks, size} = await readRequestBody(req, MAX_FORM_BYTES);
      try {
        const current = stage;
        if (size > MAX_FORM_BYTES || !current || current.name !== match[1] || !String(req.headers['content-type'] || '').startsWith('application/x-www-form-urlencoded')) {
          res.writeHead(400, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Bad Request');
          return;
        }
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        if (!safeEqual(params.get('csrf'), current.csrf)) {
          res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Invalid CSRF token');
          return;
        }
        stage = null;
        message = '正在安全驗證中… · Working…';
        const form = STAGE_FORMS[current.name];
        const fields = {};
        for (const field of form.fields) {
          const value = params.get(field.name) || '';
          fields[field.name === form.secret ? `${field.name}Buf` : field.name] = field.name === form.secret ? Buffer.from(value, 'utf8') : value;
        }
        if (current.name === 'credentials') {
          fields.mode = params.get('mode') === 'sms' ? 'sms' : 'password';
        }
        current.resolve(fields);
        res.writeHead(303, {Location: `${prefix}/status`});
        res.end();
      } finally {
        for (const chunk of chunks) chunk.fill(0);
      }
      return;
    }

    res.writeHead(405, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Method Not Allowed');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const {port} = server.address();
  allowedHosts.add(`127.0.0.1:${port}`);
  allowedHosts.add(`localhost:${port}`);

  return {
    nonce,
    port,
    desktopUrl: `http://127.0.0.1:${port}${prefix}/`,
    pathPrefix: `${prefix}/`,
    allowHost(name) {
      const raw = String(name || '').trim();
      if (!raw) return;
      if (/^https?:\/\//i.test(raw)) {
        try {
          const u = new URL(raw);
          allowedHosts.add(u.host.toLowerCase());
          allowedHosts.add(u.hostname.toLowerCase());
          publicOrigin = u.origin;
        } catch { /* ignore */ }
        return;
      }
      const lower = raw.toLowerCase();
      allowedHosts.add(lower);
      if (QUICK_TUNNEL_HOST_RE.test(lower)) {
        publicOrigin = `https://${lower}`;
      }
    },
    setPublicOrigin(origin) {
      const raw = String(origin || '').trim().replace(/\/$/, '');
      if (!raw) return;
      try {
        const u = new URL(raw);
        publicOrigin = u.origin;
        allowedHosts.add(u.host.toLowerCase());
        allowedHosts.add(u.hostname.toLowerCase());
      } catch { /* ignore */ }
    },
    /** Opens a stage form; resolves with its fields ({account, secretBuf, mode}, slider proof, {vtBuf}, or {codeBuf}). */
    setStage(name, {note = null, captcha = null, qrDataUrl = null, allowSmsFallback = false, warning = null, error = null, account = null} = {}) {
      if (!STAGE_FORMS[name]) throw Object.assign(new Error('unknown_stage'), {code: 'validation_error'});
      stage?.reject?.(Object.assign(new Error('stage_replaced'), {code: 'stage_replaced'}));
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => {});
      stage = {name, note, captcha, qrDataUrl, allowSmsFallback, warning, error, account, csrf: randomBytes(32).toString('hex'), resolve, reject};
      return {promise};
    },
    setMessage(text) {
      message = String(text || '');
    },
    setRemoteBrowser(bridge) {
      remoteBrowser = bridge || null;
    },
    setTerminal(status, text) {
      terminal = {status, message: String(text || status)};
      remoteBrowser = null;
      stage?.reject?.(Object.assign(new Error('portal_closed'), {code: 'portal_closed'}));
      stage = null;
    },
    close() {
      remoteBrowser = null;
      stage?.reject?.(Object.assign(new Error('portal_closed'), {code: 'portal_closed'}));
      stage = null;
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

const TUNNEL_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const CLOUDFLARED_PATHS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];

export function resolveCloudflaredBinary(binary = 'cloudflared', {exists = existsSync} = {}) {
  if (binary && binary !== 'cloudflared') return binary;
  for (const candidate of CLOUDFLARED_PATHS) {
    if (exists(candidate)) return candidate;
  }
  return 'cloudflared';
}

/**
 * Optional phone/external link through a cloudflared quick tunnel to the loopback
 * portal. Resolves {url, host} or null when cloudflared is missing or slow.
 */
export function startCloudflaredTunnel({port, spawnImpl, binary = 'cloudflared', timeoutMs = 45000, exists = existsSync, waitForConnection = false} = {}) {
  let child = null;
  let reason = null;
  const cmd = resolveCloudflaredBinary(binary, {exists});
  const ready = new Promise(resolve => {
    let settled = false;
    let foundUrl = null;
    let registered = !waitForConnection;
    let timer = null;
    let fallbackTimer = null;
    const done = (val, failReason = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      if (failReason) reason = failReason;
      resolve(val);
    };
    let finalizing = false;
    async function finalizeIfReady() {
      if (settled || finalizing || !foundUrl || !registered) return;
      finalizing = true;
      const host = new URL(foundUrl).host;
      if (waitForConnection) {
        // Poll Cloudflare DoH directly (never OS mDNSResponder) until the quick-tunnel
        // A/AAAA record is live globally, preventing first-click NXDOMAIN cache poisoning.
        const deadline = Date.now() + 12000;
        while (!settled && Date.now() < deadline) {
          try {
            const r = await fetch(`https://1.1.1.1/dns-query?name=${encodeURIComponent(host)}&type=A`, {
              headers: {Accept: 'application/dns-json'},
              signal: AbortSignal.timeout(2500),
            });
            if (r.ok) {
              const j = await r.json();
              if (Array.isArray(j?.Answer) && j.Answer.length > 0) break;
            }
          } catch { /* fall through and retry */ }
          await new Promise(r => setTimeout(r, 500));
        }
        await new Promise(r => setTimeout(r, 1000));
      }
      done({url: foundUrl, host});
    }
    try {
      child = spawnImpl(cmd, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {stdio: ['ignore', 'pipe', 'pipe']});
    } catch (err) {
      const isMissing = err?.code === 'ENOENT' || /ENOENT/i.test(String(err?.message || ''));
      done(null, isMissing ? 'cloudflared_missing' : 'tunnel_failed');
      return;
    }
    timer = setTimeout(() => done(null, 'tunnel_failed'), timeoutMs);
    timer.unref?.();
    const onData = chunk => {
      const text = String(chunk);
      if (!foundUrl) {
        const found = text.match(TUNNEL_URL_RE);
        if (found) {
          foundUrl = found[0];
          if (waitForConnection && !registered) {
            fallbackTimer = setTimeout(() => {
              registered = true;
              finalizeIfReady();
            }, 4000);
            fallbackTimer.unref?.();
          }
        }
      }
      if (waitForConnection && !registered && /Registered tunnel connection/i.test(text)) {
        registered = true;
      }
      if (foundUrl && registered) {
        finalizeIfReady();
      }
    };
    child.stdout?.on?.('data', onData);
    child.stderr?.on?.('data', onData);
    child.on?.('error', err => {
      const isMissing = err?.code === 'ENOENT' || /ENOENT/i.test(String(err?.message || ''));
      done(null, isMissing ? 'cloudflared_missing' : 'tunnel_failed');
    });
    child.on?.('exit', () => { done(null, 'tunnel_failed'); });
  });
  return {
    ready,
    getReason() {
      return reason;
    },
    stop() {
      try { child?.kill?.(); } catch { /* already gone */ }
    },
  };
}
