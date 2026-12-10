import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {parseLocalChatOrders} from './chat-parser.mjs';

const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const DESK_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

const DESK_HTML = `<!doctype html>
<html lang="zh-HK">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>CourierMCP 網頁打單工具 (Web Order Helper)</title>
  <link rel="stylesheet" href="/desk/app.css">
</head>
<body>
  <main class="wrap">
    <header>
      <h1>CourierMCP 網頁打單工具</h1>
      <p class="badge">100% 本機整理 · 客人對話絕不上雲 · 必須人手核對確認</p>
    </header>
    <section class="panel">
      <label for="raw">貼上 WhatsApp / IG DM 客人資料（多張訂單請用空行分隔）</label>
      <textarea id="raw" rows="8" placeholder="陳大文 91234567&#10;觀塘巧明街111號3樓A室&#10;要：手沖咖啡濾杯禮盒 x1"></textarea>
      <div class="row">
        <select id="carrier">
          <option value="sf">順豐速運 (SF Express HK)</option>
          <option value="jd">京東物流 (JD Logistics HK)</option>
        </select>
        <select id="payMethod">
          <option value="sender">寄付現結 / 月結</option>
          <option value="receiver">運費到付</option>
          <option value="monthly">企業月結</option>
        </select>
        <button id="parseBtn" type="button">本機解析預覽</button>
      </div>
    </section>
    <section id="results" class="panel"></section>
  </main>
  <script src="/desk/app.js"></script>
</body>
</html>`;

const DESK_CSS = `body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}.wrap{max-width:860px;margin:0 auto}.badge{color:#34d399;font-size:14px}.panel{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:18px;margin:16px 0}textarea{width:100%;box-sizing:border-box;background:#0f172a;color:#f8fafc;border:1px solid #475569;border-radius:8px;padding:12px;font-size:14px}.row{display:flex;gap:10px;margin-top:12px;flex-wrap:wrap}select,button{padding:10px 14px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;cursor:pointer}button{background:#10b981;color:#022c22;font-weight:700;border:none}.card{border:1px solid #334155;border-radius:8px;padding:12px;margin-top:10px}.warn{color:#fbbf24;font-size:13px}`;

// Strictly uses textContent only (zero innerHTML) to neutralize XSS from hostile pasted chat.
const DESK_JS = `(() => {
  const rawEl = document.getElementById('raw');
  const parseBtn = document.getElementById('parseBtn');
  const resultsEl = document.getElementById('results');
  const carrierEl = document.getElementById('carrier');
  const payEl = document.getElementById('payMethod');
  let csrf = '';

  async function initSession() {
    const r = await fetch('/desk/session');
    const j = await r.json();
    csrf = j.csrf || '';
  }

  function renderCards(orders) {
    resultsEl.textContent = '';
    for (const o of orders) {
      const card = document.createElement('div');
      card.className = 'card';
      const h = document.createElement('strong');
      h.textContent = '訂單 #' + o.index + ' — ' + (o.recipient.name || '(未識別姓名)') + ' / ' + (o.recipient.phone || '(無電話)');
      const p = document.createElement('p');
      p.textContent = '地址：' + (o.recipient.address || '(未識別)') + (o.recipient.district ? ' [' + o.recipient.district + ']' : '');
      const items = document.createElement('p');
      items.textContent = '貨品：' + (o.items.join(', ') || '一般包裹');
      card.append(h, p, items);
      if (o.warnings.length) {
        const w = document.createElement('p');
        w.className = 'warn';
        w.textContent = '提醒：' + o.warnings.join(', ');
        card.append(w);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '建立草稿預覽（未落單）';
      btn.disabled = !o.readyForDraft;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const r = await fetch('/desk/draft', {
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'X-Desk-CSRF': csrf},
          body: JSON.stringify({
            carrier: carrierEl.value,
            payMethod: payEl.value,
            recipient: o.recipient,
            cargoName: o.items.join(', ') || '包裹',
          }),
        });
        const j = await r.json();
        const status = document.createElement('p');
        status.textContent = j.ok ? ('草稿已建立：' + j.result.draftId) : ('錯誤：' + (j.error && j.error.message));
        card.append(status);
      });
      card.append(btn);
      resultsEl.append(card);
    }
  }

  parseBtn.addEventListener('click', async () => {
    const r = await fetch('/desk/parse', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Desk-CSRF': csrf},
      body: JSON.stringify({rawText: rawEl.value}),
    });
    const j = await r.json();
    if (j.ok) renderCards(j.orders);
  });

  initSession();
})();`;

/**
 * Listener #3: Hardened Web Order Helper (`127.0.0.1:3782/desk`).
 * - Separate loopback port from API/MCP
 * - SameSite=Strict HttpOnly cookie + CSRF header + Sec-Fetch-Site: same-origin
 * - Strict CSP (no inline scripts) + textContent-only DOM (XSS-safe)
 * - 100% local chat parsing; drafts created here carry source='desk_chat' and NEVER auto-commit
 */
export async function startLocalDeskServer({engine, port = 3782}) {
  const sessionToken = randomBytes(24).toString('hex');
  const csrfToken = randomBytes(24).toString('hex');

  const server = createServer(async (req, res) => {
    const host = req.headers.host || '';
    if (!ALLOWED_HOST_RE.test(host)) {
      res.writeHead(403, {'Content-Type': 'text/plain'});
      res.end('Forbidden Host');
      return;
    }

    const url = new URL(req.url || '/', `http://${host}`);
    res.setHeader('Content-Security-Policy', DESK_CSP);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/desk')) {
      res.setHeader('Set-Cookie', `desk_sid=${sessionToken}; HttpOnly; SameSite=Strict; Path=/desk`);
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(DESK_HTML);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/desk/app.css') {
      res.writeHead(200, {'Content-Type': 'text/css; charset=utf-8'});
      res.end(DESK_CSS);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/desk/app.js') {
      res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8'});
      res.end(DESK_JS);
      return;
    }

    // All mutating/session endpoints enforce SameSite cookie + same-origin + CSRF token.
    const cookies = parseCookies(req.headers.cookie);
    if (!safeEqual(cookies.desk_sid, sessionToken)) {
      res.writeHead(403, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: false, error: {code: 'desk_session_required', message: 'Open /desk first'}}));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/desk/session') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: true, csrf: csrfToken}));
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin') {
      res.writeHead(403, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: false, error: {code: 'cross_site_blocked', message: 'Cross-site request blocked'}}));
      return;
    }
    if (!safeEqual(req.headers['x-desk-csrf'], csrfToken)) {
      res.writeHead(403, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: false, error: {code: 'invalid_csrf', message: 'Invalid CSRF token'}}));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (req.method === 'POST' && url.pathname === '/desk/parse') {
      const orders = parseLocalChatOrders(body.rawText || '');
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({ok: true, orders}));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/draft') {
      try {
        const result = await engine.draftShipment(body, {source: 'desk_chat'});
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true, result}));
      } catch (err) {
        res.writeHead(err.httpStatus || 400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: false, error: {code: err.code || 'draft_failed', message: err.message}}));
      }
      return;
    }

    res.writeHead(404, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({ok: false, error: {code: 'not_found', message: 'Not Found'}}));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}/desk`,
    sessionToken,
    csrfToken,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}
