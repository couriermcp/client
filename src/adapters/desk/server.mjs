import {createServer} from 'node:http';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parseLocalChatOrders} from './chat-parser.mjs';
import {verifyPrintPreviewId} from '../../print/paper-guard.mjs';
import {previewDirForId} from '../../print/pipeline.mjs';

const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const DESK_MAX_BODY_BYTES = 128 * 1024;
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

async function readDeskJson(req, maxBytes = DESK_MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Request body exceeds 128 KiB limit.');
      err.code = 'payload_too_large';
      err.httpStatus = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not_object');
    }
    return parsed;
  } catch {
    const err = new Error('Request body must be a valid JSON object.');
    err.code = 'invalid_json';
    err.httpStatus = 400;
    throw err;
  }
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
    <header class="no-print">
      <h1>CourierMCP 網頁打單工具</h1>
      <p class="badge">100% 本機整理 · 客人對話絕不上雲 · 必須人手核對確認</p>
    </header>
    <section class="panel no-print">
      <label for="raw">貼上 WhatsApp / IG DM 客人資料（多張訂單請用空行分隔）</label>
      <textarea id="raw" rows="8" placeholder="陳大文 91234567&#10;觀塘巧明街111號3樓A室&#10;要：手沖咖啡濾杯禮盒 x1"></textarea>
      <div class="row">
        <select id="carrier">
          <option value="sf">順豐速運 (SF Express HK)</option>
          <option value="jd">京東物流 (JD Logistics HK)</option>
        </select>
        <select id="payMethod">
          <option value="sender">寄付（SF 現結 / JD 月結）</option>
          <option value="cash">寄付現結（JD 網頁現結）</option>
          <option value="receiver">運費到付</option>
          <option value="monthly">企業月結</option>
        </select>
        <button id="parseBtn" type="button">本機解析預覽</button>
      </div>
    </section>
    <section id="results" class="panel no-print"></section>
    <section id="printStage" class="print-stage"></section>
  </main>
  <script src="/desk/app.js"></script>
</body>
</html>`;

const DESK_CSS = `body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}.wrap{max-width:900px;margin:0 auto}.badge{color:#34d399;font-size:14px}.panel{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:18px;margin:16px 0}textarea,input,select{box-sizing:border-box;background:#0f172a;color:#f8fafc;border:1px solid #475569;border-radius:8px;padding:8px 10px;font-size:14px}textarea{width:100%;padding:12px}.row{display:flex;gap:10px;margin-top:12px;flex-wrap:wrap;align-items:center}button,.btn-link{padding:9px 14px;border-radius:8px;background:#10b981;color:#022c22;font-weight:700;border:none;cursor:pointer;text-decoration:none;display:inline-block;font-size:14px}button.secondary,.btn-link.secondary{background:#334155;color:#f8fafc}button.warn-btn{background:#f59e0b;color:#1c1917}button:disabled{opacity:.5;cursor:not-allowed}.card{border:1px solid #334155;border-radius:10px;padding:14px;margin-top:12px;background:#0f172a}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;margin:10px 0}.field label{display:block;font-size:12px;color:#94a3b8;margin-bottom:4px}.field input{width:100%}.warn{color:#fbbf24;font-size:13px}.ok{color:#34d399;font-size:14px}.err{color:#f87171;font-size:14px}.sheet-wrap{margin-top:12px;border:1px solid #475569;border-radius:8px;padding:10px;background:#1e293b}.sheet-img{max-width:100%;height:auto;border:1px solid #334155;background:#fff;display:block;margin-top:8px}.print-stage{display:none}@page{size:A4 landscape;margin:0}@media print{body{background:#fff;margin:0;padding:0}.wrap{max-width:none;margin:0;padding:0}.no-print{display:none !important}.print-stage{display:block !important;width:297mm;height:210mm;margin:0;padding:0}.print-stage img{width:297mm;height:210mm;object-fit:contain;display:block}}`;

// Strictly uses textContent / DOM APIs (zero innerHTML) to neutralize XSS from hostile pasted chat.
const DESK_JS = `(() => {
  const rawEl = document.getElementById('raw');
  const parseBtn = document.getElementById('parseBtn');
  const resultsEl = document.getElementById('results');
  const printStage = document.getElementById('printStage');
  const carrierEl = document.getElementById('carrier');
  const payEl = document.getElementById('payMethod');
  let csrf = '';

  async function initSession() {
    const r = await fetch('/desk/session');
    const j = await r.json();
    csrf = j.csrf || '';
  }

  async function postJson(path, body) {
    const r = await fetch(path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Desk-CSRF': csrf},
      body: JSON.stringify(body),
    });
    return r.json();
  }

  function makeField(labelText, value, type = 'text', extra = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    const lab = document.createElement('label');
    lab.textContent = labelText;
    const inp = document.createElement('input');
    inp.type = type;
    inp.value = value == null ? '' : String(value);
    for (const [k, v] of Object.entries(extra)) inp[k] = v;
    wrap.append(lab, inp);
    return {wrap, inp};
  }

  function renderCards(orders) {
    resultsEl.textContent = '';
    if (!orders.length) {
      const empty = document.createElement('p');
      empty.className = 'warn';
      empty.textContent = '未能從輸入文字識別到任何訂單，請檢查內容後重試。';
      resultsEl.append(empty);
      return;
    }
    for (const o of orders) {
      const card = document.createElement('div');
      card.className = 'card';
      const h = document.createElement('strong');
      h.textContent = '訂單 #' + o.index + '（可直接修改以下欄位再建立草稿）';
      card.append(h);

      const grid = document.createElement('div');
      grid.className = 'grid';
      const nameF = makeField('收件人姓名 *', o.recipient.name || '');
      const phoneF = makeField('香港電話 (8位) *', o.recipient.phone || '');
      const pointF = makeField('順豐自取點編號（選填，如 H852BB86P / 852M）', o.recipient.pickupPointCode || '');
      const distF = makeField('香港 18 區（可留空自動辨識）', o.recipient.district || '');
      const addrF = makeField('詳細地址（填了自取點可留空）', o.recipient.address || '');
      const weightF = makeField('重量 (kg)', '1', 'number', {step: '0.1', min: '0.1', max: '70'});
      const cargoF = makeField('貨品名稱', o.items.join(', ') || '一般包裹');
      const remarkF = makeField('備註（選填）', '');
      const pointHint = document.createElement('div');
      pointHint.className = 'warn';
      pointF.wrap.append(pointHint);
      grid.append(nameF.wrap, phoneF.wrap, pointF.wrap, distF.wrap, addrF.wrap, weightF.wrap, cargoF.wrap, remarkF.wrap);
      card.append(grid);

      if (o.warnings.length) {
        const w = document.createElement('p');
        w.className = 'warn';
        w.textContent = '解析提醒：' + o.warnings.join(', ');
        card.append(w);
      }

      const actions = document.createElement('div');
      actions.className = 'row';
      const statusBox = document.createElement('div');
      const previewBox = document.createElement('div');

      const draftBtn = document.createElement('button');
      draftBtn.type = 'button';
      draftBtn.textContent = '1. 建立草稿並報價（未落單）';

      const commitBtn = document.createElement('button');
      commitBtn.type = 'button';
      commitBtn.className = 'warn-btn';
      commitBtn.textContent = '2. 確認落單（正式向快遞下單）';
      commitBtn.disabled = true;

      const labelBtn = document.createElement('button');
      labelBtn.type = 'button';
      labelBtn.className = 'secondary';
      labelBtn.textContent = '3. 預覽半頁 A4 運單（免驅動瀏覽器列印）';
      labelBtn.disabled = true;

      let activeDraft = null;
      let activeBooking = null;
      let cardRev = 0;
      let committing = false;
      let lockedUncertain = false;

      const cardInputs = [nameF.inp, phoneF.inp, pointF.inp, distF.inp, addrF.inp, weightF.inp, cargoF.inp, remarkF.inp];
      function setInputsDisabled(disabled) {
        for (const inp of cardInputs) inp.disabled = disabled;
      }

      let pointSearchTimer = null;
      pointF.inp.addEventListener('input', () => {
        if (pointSearchTimer) clearTimeout(pointSearchTimer);
        const raw = pointF.inp.value.trim();
        if (!raw || carrierEl.value !== 'sf') {
          pointHint.textContent = '';
          return;
        }
        pointSearchTimer = setTimeout(async () => {
          try {
            const isCode = /^(?:H852[A-Z0-9]{4,8}|852[A-Z][A-Z0-9]{0,8})$/i.test(raw);
            const r = await postJson('/desk/sf-points/search', isCode ? {code: raw.toUpperCase()} : {query: raw, limit: 3});
            if (!r.ok || !r.result || !Array.isArray(r.result.points) || !r.result.points.length) {
              pointHint.textContent = isCode ? '靜態目錄未找到此點碼（建立草稿時將即時向順豐核對）' : '';
              return;
            }
            const top = r.result.points[0];
            pointHint.textContent = top.serviceCode + ' · ' + top.name + (top.restricted ? '（⚠️只供住戶／指定人士）' : '');
          } catch {}
        }, 300);
      });

      function readCardSnapshot() {
        const itemsList = cargoF.inp.value.split(',').map(s => s.trim()).filter(Boolean);
        const pointCode = pointF.inp.value.trim().toUpperCase();
        return {
          carrier: carrierEl.value,
          payMethod: payEl.value,
          weightKg: Number(weightF.inp.value) || 1,
          cargoName: cargoF.inp.value.trim() || '包裹',
          items: itemsList.length ? itemsList : ['包裹'],
          remark: remarkF.inp.value.trim() || undefined,
          recipient: {
            name: nameF.inp.value.trim(),
            phone: phoneF.inp.value.trim(),
            district: distF.inp.value.trim() || undefined,
            address: addrF.inp.value.trim(),
            ...(pointCode ? {pickupPointCode: pointCode} : {}),
          },
        };
      }

      function onCardEdit() {
        if (committing || activeBooking || lockedUncertain) return;
        cardRev += 1;
        if (!activeDraft) return;
        activeDraft = null;
        commitBtn.disabled = true;
        statusBox.className = 'warn';
        statusBox.textContent = '欄位或快遞選項已修改，請重新點擊「1. 建立草稿並報價」後再落單。';
      }
      for (const inp of cardInputs) {
        inp.addEventListener('input', onCardEdit);
      }
      carrierEl.addEventListener('change', onCardEdit);
      payEl.addEventListener('change', onCardEdit);

      draftBtn.addEventListener('click', async () => {
        if (committing || activeBooking || lockedUncertain) return;
        const draftRev = cardRev;
        const snapshot = readCardSnapshot();
        activeDraft = null;
        draftBtn.disabled = true;
        commitBtn.disabled = true;
        statusBox.textContent = '正在查詢地區與報價…';
        statusBox.className = '';
        let j;
        try {
          j = await postJson('/desk/draft', snapshot);
        } catch (err) {
          draftBtn.disabled = false;
          statusBox.className = 'err';
          statusBox.textContent = '建立草稿失敗：' + ((err && err.message) || 'network_error');
          return;
        }
        draftBtn.disabled = false;
        if (committing || activeBooking) return;
        if (cardRev !== draftRev) {
          activeDraft = null;
          commitBtn.disabled = true;
          statusBox.className = 'warn';
          statusBox.textContent = '欄位已於報價期間修改，已作廢舊草稿，請重新點擊「1. 建立草稿並報價」。';
          return;
        }
        if (!j.ok) {
          statusBox.className = 'err';
          statusBox.textContent = '建立草稿失敗：' + ((j.error && j.error.message) || 'unknown_error');
          return;
        }
        activeDraft = {draft: j.result, snapshot, rev: draftRev};
        const quoteHkd = j.result.quote && j.result.quote.amountHkd != null ? ('HK$' + j.result.quote.amountHkd) : '（網頁表單／待快遞確認）';
        const pt = j.result.summary && j.result.summary.pickupPoint ? j.result.summary.pickupPoint : null;
        const ptLabel = pt ? (' · 自取點：' + pt.serviceCode + ' ' + pt.name + (pt.restricted ? '（⚠️只供住戶／指定人士）' : '')) : '';
        statusBox.className = 'ok';
        statusBox.textContent = '草稿已就緒：' + j.result.draftId + ' · 快遞：' + j.result.carrier.toUpperCase() + ptLabel + ' · 估價：' + quoteHkd + '（尚未落單，請核對後按「確認落單」）';
        commitBtn.disabled = false;
      });

      commitBtn.addEventListener('click', async () => {
        if (!activeDraft || committing || activeBooking || lockedUncertain) return;
        const pending = activeDraft;
        committing = true;
        commitBtn.disabled = true;
        draftBtn.disabled = true;
        setInputsDisabled(true);
        statusBox.className = '';
        statusBox.textContent = '正在向快遞提交正式訂單…';
        let j;
        try {
          j = await postJson('/desk/commit', {draftId: pending.draft.draftId});
        } catch (err) {
          committing = false;
          lockedUncertain = true;
          activeDraft = null;
          activeBooking = null;
          statusBox.className = 'warn';
          statusBox.textContent = '與本機服務連線中斷，落單狀態未明 (book_uncertain)：切勿重試，請先到快遞訂單紀錄核實！';
          return;
        }
        committing = false;
        if (!j.ok) {
          if (j.error && (j.error.outcomeUnknown || j.error.code === 'book_uncertain')) {
            lockedUncertain = true;
            activeDraft = null;
            activeBooking = null;
            statusBox.className = 'warn';
            statusBox.textContent = '落單狀態未明 (book_uncertain)：切勿重試，請先到快遞訂單紀錄核實！' + (j.error.message ? ('（' + j.error.message + '）') : '');
            return;
          }
          activeDraft = null;
          draftBtn.disabled = false;
          setInputsDisabled(false);
          statusBox.className = 'err';
          statusBox.textContent = '落單失敗：' + ((j.error && j.error.message) || 'commit_failed');
          return;
        }
        const res = j.result || j;
        if (res.state === 'book_uncertain') {
          lockedUncertain = true;
          activeDraft = null;
          activeBooking = null;
          statusBox.className = 'warn';
          statusBox.textContent = '落單狀態未明 (book_uncertain)：切勿重試，請先到快遞訂單紀錄核實！';
          return;
        }
        if (res.state === 'book_rejected') {
          activeDraft = null;
          activeBooking = null;
          draftBtn.disabled = false;
          setInputsDisabled(false);
          statusBox.className = 'err';
          statusBox.textContent = '快遞拒絕落單 (book_rejected)：' + (res.reason || res.message || '請檢查資料後重新建立草稿。');
          return;
        }
        activeDraft = null;
        activeBooking = {
          carrier: pending.draft.carrier,
          waybillNo: res.waybillNo || null,
          appointmentNo: res.appointmentNo || null,
          items: pending.snapshot.items,
          recipient: {
            name: pending.snapshot.recipient.name,
            phone: pending.snapshot.recipient.phone,
            district: pending.snapshot.recipient.district || '',
            address: pending.snapshot.recipient.address,
            ...(pending.snapshot.recipient.pickupPointCode ? {pickupPointCode: pending.snapshot.recipient.pickupPointCode} : {}),
            ...(pending.draft.summary && pending.draft.summary.pickupPoint ? {pickupPoint: pending.draft.summary.pickupPoint} : {}),
          },
          remark: pending.snapshot.remark || null,
        };
        statusBox.className = 'ok';
        statusBox.textContent = '已成功落單！運單號：' + (activeBooking.waybillNo || '(待生成)');
        if (activeBooking.waybillNo) labelBtn.disabled = false;
      });

      labelBtn.addEventListener('click', async () => {
        if (!activeBooking || !activeBooking.waybillNo) return;
        labelBtn.disabled = true;
        previewBox.textContent = '正在本機渲染 2970×2100 半頁 A4 運單…';
        const j = await postJson('/desk/label-preview', activeBooking);
        labelBtn.disabled = false;
        previewBox.textContent = '';
        if (!j.ok) {
          const e = document.createElement('p');
          e.className = 'err';
          e.textContent = '渲染預覽失敗：' + ((j.error && j.error.message) || 'label_unavailable');
          previewBox.append(e);
          return;
        }
        const pv = j.result;
        const wrap = document.createElement('div');
        wrap.className = 'sheet-wrap';
        const info = document.createElement('p');
        info.className = pv.textFit === 'truncated' ? 'warn' : 'ok';
        info.textContent = '已生成原尺寸半頁 A4 運單（' + pv.waybillNo + '）· 文字排版：' + pv.textFit + (pv.textLinesOmitted ? ('（截斷 ' + pv.textLinesOmitted + ' 行）') : '');
        const dupWarn = document.createElement('p');
        dupWarn.className = 'warn';
        dupWarn.textContent = '提示：瀏覽器列印不會寫入本機防重印紀錄 (PrintJournal)，請自行避免重複列印同一運單。';

        const btnRow = document.createElement('div');
        btnRow.className = 'row';
        const browserPrintBtn = document.createElement('button');
        browserPrintBtn.type = 'button';
        browserPrintBtn.textContent = '瀏覽器直接列印 A4 橫向';
        browserPrintBtn.addEventListener('click', () => {
          printStage.textContent = '';
          const fullImg = document.createElement('img');
          fullImg.src = pv.sheetUrl;
          fullImg.alt = pv.waybillNo;
          fullImg.onload = () => window.print();
          printStage.append(fullImg);
        });

        const dlLink = document.createElement('a');
        dlLink.className = 'btn-link secondary';
        dlLink.href = pv.sheetUrl;
        dlLink.download = pv.waybillNo + '-half-page.png';
        dlLink.textContent = '下載高解析度 PNG';

        const spoolBtn = document.createElement('button');
        spoolBtn.type = 'button';
        spoolBtn.className = 'secondary';
        spoolBtn.textContent = '送至本機預設印表機 (CUPS / WSL)';
        spoolBtn.addEventListener('click', async () => {
          spoolBtn.disabled = true;
          const sp = await postJson('/desk/label-print', {
            printPreviewId: pv.printPreviewId,
            ...(pv.textLinesOmitted > 0 ? {acknowledgeTruncatedLines: pv.textLinesOmitted} : {}),
          });
          const spMsg = document.createElement('p');
          spMsg.className = sp.ok ? 'ok' : 'err';
          spMsg.textContent = sp.ok ? ('已送出本機列印：' + (sp.result && sp.result.printer ? sp.result.printer : 'OK')) : ('本機列印失敗：' + ((sp.error && sp.error.message) || 'print_failed'));
          wrap.append(spMsg);
        });

        btnRow.append(browserPrintBtn, dlLink, spoolBtn);
        const img = document.createElement('img');
        img.className = 'sheet-img';
        img.src = pv.sheetUrl;
        img.alt = pv.waybillNo;
        wrap.append(info, dupWarn, btnRow, img);
        previewBox.append(wrap);
      });

      actions.append(draftBtn, commitBtn, labelBtn);
      card.append(actions, statusBox, previewBox);
      resultsEl.append(card);
    }
  }

  parseBtn.addEventListener('click', async () => {
    const j = await postJson('/desk/parse', {rawText: rawEl.value});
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

  const sendJson = (res, status, payload) => {
    res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify(payload));
  };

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

    // All mutating/session/sheet endpoints enforce SameSite cookie.
    const cookies = parseCookies(req.headers.cookie);
    if (!safeEqual(cookies.desk_sid, sessionToken)) {
      sendJson(res, 403, {ok: false, error: {code: 'desk_session_required', message: 'Open /desk first'}});
      return;
    }

    if (req.method === 'GET' && url.pathname === '/desk/session') {
      sendJson(res, 200, {ok: true, csrf: csrfToken});
      return;
    }

    // Full-resolution 2970x2100 half-page PNG sheet for driver-free browser A4 printing.
    if (req.method === 'GET' && url.pathname.startsWith('/desk/label-sheet/')) {
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        sendJson(res, 403, {ok: false, error: {code: 'cross_site_blocked', message: 'Cross-site request blocked'}});
        return;
      }
      try {
        const printPreviewId = decodeURIComponent(url.pathname.slice('/desk/label-sheet/'.length));
        const payload = await verifyPrintPreviewId(engine.dataDir, printPreviewId);
        const sheetPath = join(previewDirForId(engine.dataDir, printPreviewId), `${payload.waybillNo}-half-page.png`);
        const png = await readFile(sheetPath);
        res.writeHead(200, {'Content-Type': 'image/png', 'Content-Length': String(png.length)});
        res.end(png);
      } catch (err) {
        sendJson(res, 404, {ok: false, error: {code: err?.code || 'sheet_not_found', message: 'Label sheet not found or expired.'}});
      }
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin') {
      sendJson(res, 403, {ok: false, error: {code: 'cross_site_blocked', message: 'Cross-site request blocked'}});
      return;
    }
    if (!safeEqual(req.headers['x-desk-csrf'], csrfToken)) {
      sendJson(res, 403, {ok: false, error: {code: 'invalid_csrf', message: 'Invalid CSRF token'}});
      return;
    }

    let body;
    try {
      body = await readDeskJson(req);
    } catch (err) {
      sendJson(res, err.httpStatus || 400, {ok: false, error: {code: err.code || 'invalid_json', message: err.message}});
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/parse') {
      const orders = parseLocalChatOrders(body.rawText || '');
      sendJson(res, 200, {ok: true, orders});
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/sf-points/search') {
      try {
        const result = await engine.searchSfPoints(body);
        sendJson(res, 200, {ok: true, result});
      } catch (err) {
        sendJson(res, err.httpStatus || 400, {ok: false, error: {code: err.code || 'search_failed', message: err.message}});
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/draft') {
      try {
        const result = await engine.draftShipment(body, {source: 'desk_chat'});
        sendJson(res, 200, {ok: true, result});
      } catch (err) {
        sendJson(res, err.httpStatus || 400, {ok: false, error: {code: err.code || 'draft_failed', message: err.message}});
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/commit') {
      try {
        const draftId = typeof body.draftId === 'string' ? body.draftId.trim() : '';
        const preview = draftId ? await engine.safety.getPreview(draftId) : null;
        if (!preview || preview.kind !== 'draft' || preview.source !== 'desk_chat') {
          sendJson(res, 403, {ok: false, error: {code: 'desk_draft_required', message: 'Only drafts created in /desk can be committed here.'}});
          return;
        }
        const out = await engine.commitShipment({draftId, auto: false});
        sendJson(res, 200, {ok: true, ...out});
      } catch (err) {
        const outcomeUnknown = err?.carrierContacted === true || err?.code === 'book_uncertain' || err?.state === 'book_uncertain';
        sendJson(res, err.httpStatus || 400, {
          ok: false,
          error: {
            code: err.code || 'commit_failed',
            message: err.message,
            outcomeUnknown,
          },
        });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/label-preview') {
      try {
        const preview = await engine.labelPreview({...body, includeThumbnail: false});
        const {sheet: _sheet, ...safe} = preview || {};
        sendJson(res, 200, {
          ok: true,
          result: {
            ...safe,
            sheetUrl: `/desk/label-sheet/${encodeURIComponent(preview.printPreviewId)}`,
          },
        });
      } catch (err) {
        sendJson(res, err.httpStatus || 400, {ok: false, error: {code: err.code || 'label_unavailable', message: err.message}});
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/desk/label-print') {
      try {
        const result = await engine.labelPrint({
          printPreviewId: body.printPreviewId,
          acknowledgeTruncatedLines: body.acknowledgeTruncatedLines ?? null,
          allowReprint: Boolean(body.allowReprint),
        });
        sendJson(res, 200, {ok: true, result});
      } catch (err) {
        sendJson(res, err.httpStatus || 400, {ok: false, error: {code: err.code || 'print_failed', message: err.message}});
      }
      return;
    }

    sendJson(res, 404, {ok: false, error: {code: 'not_found', message: 'Not Found'}});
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
