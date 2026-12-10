import {runtimePaths} from '../core/paths.mjs';
import {codeError, loadSignedWebConfig, pageCall, readAcrossRedirect, withChromeSession} from '../browser/cdp.mjs';

/**
 * jd.web_send: cash-prepaid and receiver-pay bookings on JD's HK/Macau web
 * form, web tracking through the order list's own search call, and web cancel
 * verified by re-reading the order list. Monthly (寄付月結) stays on jd.app.
 * Every URL, label, selector and page-API name comes from the signed config.
 */

export const WEB_CHANNEL = 'jd.web_send';
export const APP_CHANNEL = 'jd.app';
export const PORTAL_CHANNEL = 'jd.portal';
const CM3_PER_M3 = 1000000;

const HK_DISTRICT_MAP = Object.freeze({
  中西: '中西區', 中西區: '中西區', 中西区: '中西區',
  灣仔: '灣仔區', 灣仔區: '灣仔區', 湾仔: '灣仔區', 湾仔区: '灣仔區',
  東: '東區', 東區: '東區', 东: '東區', 东区: '東區',
  南: '南區', 南區: '南區', 南区: '南區',
  油尖旺: '油尖旺區', 油尖旺區: '油尖旺區', 油尖旺区: '油尖旺區',
  深水埗: '深水埗區', 深水埗區: '深水埗區', 深水埗区: '深水埗區',
  九龍城: '九龍城區', 九龍城區: '九龍城區', 九龙城: '九龍城區', 九龙城区: '九龍城區',
  黃大仙: '黃大仙區', 黃大仙區: '黃大仙區', 黄大仙: '黃大仙區', 黄大仙区: '黃大仙區',
  觀塘: '觀塘區', 觀塘區: '觀塘區', 观塘: '觀塘區', 观塘区: '觀塘區',
  荃灣: '荃灣區', 荃灣區: '荃灣區', 荃湾: '荃灣區', 荃湾区: '荃灣區',
  屯門: '屯門區', 屯門區: '屯門區', 屯门: '屯門區', 屯门区: '屯門區',
  元朗: '元朗區', 元朗區: '元朗區', 元朗区: '元朗區',
  北: '北區', 北區: '北區', 北区: '北區',
  大埔: '大埔區', 大埔區: '大埔區', 大埔区: '大埔區',
  西貢: '西貢區', 西貢區: '西貢區', 西贡: '西貢區', 西贡区: '西貢區',
  沙田: '沙田區', 沙田區: '沙田區', 沙田区: '沙田區',
  葵青: '葵青區', 葵青區: '葵青區', 葵青区: '葵青區',
  離島: '離島區', 離島區: '離島區', 离岛: '離島區', 离岛区: '離島區',
});

export function normalizeHkDistrict(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  return HK_DISTRICT_MAP[trimmed] || trimmed;
}

// Client payMethod -> JD pay mode. 'sender' on JD means 寄付月結 (monthly).
export function normalizeJdPayMethod(value) {
  const raw = String(value ?? 'sender').trim();
  const pay = raw.toLowerCase();
  if (pay === 'sender' || pay === 'monthly' || ['寄付', '寄付月結', '寄付月结', '月結', '月结'].includes(raw)) return 'monthly';
  if (pay === 'cash' || ['現結', '现结', '寄付現結', '寄付现结'].includes(raw)) return 'cash';
  if (pay === 'receiver' || ['到付', '收方付'].includes(raw)) return 'receiver';
  throw codeError('validation_error', {reason: 'pay_method'});
}

/** 'web' for cash/receiver or an explicit web request; 'app' for monthly. */
export function resolveJdBookChannel(input = {}) {
  const pay = normalizeJdPayMethod(input.payMethod);
  const requested = input.bookChannel == null ? null : String(input.bookChannel);
  if (requested != null && requested !== 'web' && requested !== 'app') throw codeError('validation_error', {reason: 'book_channel'});
  if (requested === 'web' && pay === 'monthly') throw codeError('web_monthly_unavailable', {notSent: true});
  if (requested === 'app' && pay !== 'monthly') throw codeError('validation_error', {reason: 'book_channel'});
  return pay === 'monthly' ? 'app' : 'web';
}

const missing = fields => codeError('parcel_required', {missing: fields, notSent: true});

export function hkMobile(value) {
  const digits = String(value || '').replace(/[\s-]/g, '').replace(/^(\+?852)/, '');
  return /^\d{8}$/.test(digits) ? digits : null;
}

function webParty(value, side) {
  const mobile = hkMobile(value?.phone ?? value?.mobile);
  const gaps = [...(value?.name ? [] : [`${side}.name`]), ...(value?.address ? [] : [`${side}.address`]), ...(mobile ? [] : [`${side}.phone`])];
  if (gaps.length) throw missing(gaps);
  return {name: String(value.name), mobile, address: String(value.address), district: value.district ? normalizeHkDistrict(value.district) : null, townHints: []};
}

export function webCubicMetres(input, send) {
  let cubic;
  let defaulted = false;
  if (input.volumeM3 != null) cubic = Number(input.volumeM3);
  else if (input.volumeCm3 != null) cubic = Number(input.volumeCm3) / CM3_PER_M3;
  else {
    cubic = send.webVolumeMinM3;
    defaulted = true;
  }
  if (!Number.isFinite(cubic) || cubic <= 0) throw missing(['cargo.volume']);
  if (cubic < send.webVolumeMinM3) throw codeError('web_volume_below_minimum', {notSent: true});
  return {value: Number(cubic.toFixed(6)), unit: 'm³', defaulted};
}

/** Validated booking plan for the web form. Throws notSent stops on any gap. */
export function webSendPlan(input, webConfig) {
  const send = webConfig.send;
  if (resolveJdBookChannel(input) !== 'web') throw codeError('book_channel_invalid', {notSent: true});
  const payMethod = normalizeJdPayMethod(input.payMethod);
  if (!send.payLabel[payMethod]) throw codeError('web_monthly_unavailable', {notSent: true});
  const service = input.service ?? 'standard';
  if (service !== 'standard' && service !== 'express') throw missing(['service']);
  const itemsName = Array.isArray(input.items) ? input.items.map(item => (typeof item === 'string' ? item : item?.name)).filter(Boolean).join('、') : '';
  const cargoName = String(input.cargoName || itemsName || '').slice(0, 60);
  const weightKg = Number(input.weightKg);
  const gaps = [...(cargoName ? [] : ['cargo.name']), ...(Number.isFinite(weightKg) && weightKg > 0 ? [] : ['cargo.weight'])];
  if (gaps.length) throw missing(gaps);
  return {
    url: send.url,
    channel: WEB_CHANNEL,
    bookChannel: 'web',
    books: false,
    payMethod,
    payLabel: send.payLabel[payMethod],
    service,
    productNeedle: send.productNeedle[service],
    sender: webParty(input.sender, 'sender'),
    receiver: webParty(input.recipient, 'recipient'),
    cargo: {name: cargoName, weightKg, quantity: 1, volume: webCubicMetres(input, send)},
  };
}

/** Fills a missing district on either side from the HK district resolver, or stops. */
export async function resolveWebDistricts(plan, resolveDistrict) {
  const evidence = {};
  for (const side of ['sender', 'receiver']) {
    const party = plan[side];
    if (party.district) continue;
    const found = resolveDistrict ? await resolveDistrict(party.address) : null;
    if (!found?.district) throw codeError('web_district_uncommitted', {notSent: true, detail: `${side}:${found?.reason || 'no_match'}`});
    party.district = normalizeHkDistrict(found.district);
    party.townHints = [found.match?.street, ...(found.match?.names || [])].filter(name => typeof name === 'string' && name);
    evidence[side] = {district: found.district, ...(found.provider ? {provider: found.provider} : {})};
  }
  return evidence;
}

// --- Page scripts (self-contained; run through pageCall) ---

/** Waits for the HK order form or a login surface on the send page and reports both. */
export async function sendSessionScript(cfg) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const read = () => {
    let preferred = null;
    let fallback = null;
    const walk = (vm, depth) => {
      if (!vm || depth > cfg.vm.maxDepth || preferred) return;
      const data = vm.$data || {};
      const props = vm.$props || {};
      const name = vm.$options && vm.$options.name;
      const value = data[cfg.vm.orderTypeKey] ?? props[cfg.vm.orderTypeKey];
      const hant = vm[cfg.vm.hantKey] ?? data[cfg.vm.hantKey] ?? props[cfg.vm.hantKey] ?? null;
      if (name === cfg.vm.formComponent || name === 'SingleHKMO') {
        preferred = {orderType: value == null ? null : String(value), hant};
        return;
      }
      if (!fallback && value != null) {
        fallback = {orderType: String(value), hant};
      }
      for (const child of vm.$children || []) walk(child, depth + 1);
    };
    for (const selector of cfg.vm.rootSelectors) {
      const root = document.querySelector(selector);
      if (root && root.__vue__) walk(root.__vue__, 0);
      if (preferred) break;
    }
    const row = preferred || fallback;
    return {href: String(location.href || ''), password: Boolean(document.querySelector(cfg.session.passwordSelector)), orderType: row ? row.orderType : null, hant: row ? row.hant : null};
  };
  const loginHref = new RegExp(cfg.session.loginHrefPattern, 'i');
  let last = read();
  for (let attempt = 0; attempt < 20 && !last.password && last.orderType == null && !loginHref.test(last.href); attempt += 1) {
    await sleep(300);
    last = read();
  }
  return last;
}

export function classifySendSession(seen, send) {
  const href = String(seen?.href || '');
  if (seen?.password === true || new RegExp(send.session.loginHrefPattern, 'i').test(href)) return 'signed_out';
  if (String(seen?.orderType) === send.orderType) return 'signed_in';
  return 'unknown';
}

export function assertHkOrigin(seen, send) {
  if (String(seen?.orderType) !== send.orderType || seen?.hant === false) throw codeError('web_order_type_mismatch', {notSent: true});
  return seen;
}

export function codesScript(pattern) {
  return ((document.body && document.body.innerText) || '').match(new RegExp(pattern, 'g')) || [];
}

/**
 * Fills the HK form without submitting. It first installs a guard on
 * HTMLElement.prototype.click that swallows any click on a submit-labelled
 * element (counted in window.__blockedSubmit) unless the submit step allows it.
 */
export async function sendFillScript(cfg, plan) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const squash = value => String(value || '').replace(/\s/g, '');
  const blocked = cfg.blockedSubmitText.map(squash);
  if (!window.__couriermcpWebGuard) {
    window.__couriermcpWebGuard = true;
    const original = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function guardedClick() {
      const label = squash(this.innerText);
      if (!window.__couriermcpAllowSubmit && label && blocked.some(b => label.includes(b))) {
        window.__blockedSubmit = (window.__blockedSubmit || 0) + 1;
        return undefined;
      }
      return original.apply(this, arguments);
    };
  }
  window.__couriermcpAllowSubmit = false;
  const text = el => ((el && el.innerText) || '').replace(/\s+/g, ' ').trim();
  const visible = el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 8 && rect.height > 8;
  };
  const setValue = (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    for (const type of ['input', 'change', 'blur']) el.dispatchEvent(new Event(type, {bubbles: true}));
  };
  const regionPattern = new RegExp(cfg.region.inputPlaceholderPattern);
  const regionInputs = () => [...document.querySelectorAll('input')].filter(el => regionPattern.test(el.placeholder || ''));
  const readyAt = Date.now();
  while (Date.now() - readyAt < cfg.timing.readyMs) {
    const found = regionInputs();
    if (found.length >= 2 && (found.some(el => (el.value || '').includes(cfg.region.valueContains)) || Date.now() - readyAt > cfg.timing.readyMs / 2)) break;
    await sleep(300);
  }
  const regions = regionInputs();
  // Each region input owns its picker; lookups stay inside the opened picker.
  const chosenTown = new Map();
  const mentions = (party, name) => [party.address, ...(party.townHints || [])].some(hint => hint.includes(name));
  const committed = (value, party) => {
    const parts = String(value || '').split(/\s+/).filter(Boolean);
    const town = parts[parts.length - 1];
    return parts.includes(party.district) && town !== party.district && (mentions(party, town) || chosenTown.get(party) === town);
  };
  const fillRegion = async (index, party) => {
    const input = regions[index];
    if (!input) return '';
    const picker = input.closest(cfg.region.pickerSelector) || input.parentElement.parentElement;
    const modal = () => picker.querySelector(cfg.region.modalSelector);
    const isOpen = () => {
      const node = modal();
      return Boolean(node) && node.style.display !== 'none';
    };
    const pick = (selector, label) => {
      const node = [...picker.querySelectorAll(selector)].find(el => text(el) === label);
      if (!node) return false;
      node.click();
      return true;
    };
    // body.click() would be swallowed by the submit guard; close through the picker's own handler.
    const close = async () => {
      if (!isOpen()) return;
      const vm = picker.__vue__;
      if (vm && typeof vm[cfg.region.closeMethod] === 'function') vm[cfg.region.closeMethod]();
      else document.dispatchEvent(new MouseEvent('click', {bubbles: true}));
      await sleep(300);
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (committed(input.value, party)) break;
      input.scrollIntoView({block: 'center'});
      if (!isOpen()) input.click();
      await sleep(900);
      if (![...picker.querySelectorAll(cfg.region.optionSelector)].some(el => text(el) === cfg.regionTabs.hk)) {
        if (!pick(cfg.region.tabSelector, cfg.regionTabs.hk) && pick(cfg.region.tabSelector, cfg.regionTabs.hkmoTab)) {
          await sleep(800);
          pick(cfg.region.optionSelector, cfg.regionTabs.hkmoTab);
        }
        await sleep(800);
      }
      pick(cfg.region.optionSelector, cfg.regionTabs.hk);
      await sleep(1000);
      if (!pick(cfg.region.optionSelector, party.district)) {
        await close();
        continue;
      }
      await sleep(1000);
      const towns = [...picker.querySelectorAll(cfg.region.optionSelector)].map(el => text(el)).filter(Boolean);
      const town = towns.filter(name => mentions(party, name)).sort((a, b) => b.length - a.length)[0] || (towns.length === 1 ? towns[0] : null);
      if (!town || !pick(cfg.region.optionSelector, town)) {
        await close();
        continue;
      }
      chosenTown.set(party, town);
      await sleep(600);
    }
    await close();
    return input.value || '';
  };
  const senderRegion = await fillRegion(0, plan.sender);
  const receiverRegion = await fillRegion(1, plan.receiver);
  const namePattern = new RegExp(cfg.fields.namePlaceholderPattern);
  const detailPattern = new RegExp(cfg.fields.detailPlaceholderPattern);
  const names = [...document.querySelectorAll('input')].filter(el => namePattern.test(el.placeholder || ''));
  const details = [...document.querySelectorAll('textarea')].filter(el => detailPattern.test(el.placeholder || ''));
  if (names[0]) setValue(names[0], plan.sender.name);
  if (names[1]) setValue(names[1], plan.receiver.name);
  if (details[0]) setValue(details[0], plan.sender.address);
  if (details[1]) setValue(details[1], plan.receiver.address);
  const phoneItems = [...document.querySelectorAll(cfg.fields.formItemSelector)].filter(el => text(el.querySelector(cfg.fields.formLabelSelector)) === cfg.fields.phoneLabel);
  for (const item of phoneItems) {
    const select = item.querySelector(cfg.fields.selectSelector);
    if (!select || !text(select).includes(cfg.fields.phonePrefix)) {
      const opener = item.querySelector(`${cfg.fields.selectSelector} input`);
      if (opener) opener.click();
      await sleep(500);
      const option = [...document.querySelectorAll(cfg.fields.dropdownItemSelector)].find(el => text(el).includes(cfg.fields.phonePrefix) && el.offsetParent);
      if (option) option.click();
      await sleep(300);
    }
    const field = [...item.querySelectorAll('input')].find(el => !el.closest(cfg.fields.selectSelector));
    if (field) setValue(field, item === phoneItems[0] ? plan.sender.mobile : plan.receiver.mobile);
  }
  await sleep(2000);
  const allChips = [...document.querySelectorAll('span,div,li')].filter(el => {
    const value = text(el);
    return el.children.length === 0 && visible(el) && value.length >= cfg.goodsChip.minLength && value.length <= cfg.goodsChip.maxLength;
  });
  let chips = allChips
    .filter(el => plan.cargo.name.includes(text(el)))
    .sort((a, b) => text(b).length - text(a).length);
  if (!chips.length) {
    const cargoLower = String(plan.cargo.name || '').toLowerCase();
    const aliasGroups = [
      [/文件|書|紙|合約|證件|doc|paper/i, ['文件']],
      [/日用|文具|家居|雜貨|樣品|禮品|生活|日常|杯|壺|濾紙/i, ['日用品', '日用百貨', '生活用品', '生活日用', '家居日用', '家居', '日用']],
      [/電子|電器|數碼|充電|配件|手機|電腦|耳機|線|3c|cable|charger/i, ['數碼產品', '數碼家電', '數碼電子', '數碼', '電子產品', '電子', '3C']],
      [/服|衣|衫|褲|鞋|帽|袋|包|飾/i, ['服飾', '服裝', '服飾鞋包', '服裝鞋帽', '鞋靴']],
      [/食|茶|咖啡|零食|飲|餅|糖|果/i, ['食品', '生鮮', '食品飲料']],
      [/美妝|護膚|化妝|個護|香水/i, ['美妝', '美妝個護', '個護', '化妝品']],
    ];
    for (const [re, targets] of aliasGroups) {
      if (!re.test(cargoLower)) continue;
      chips = allChips.filter(el => !el.closest('a, nav, header, footer, [class*="menu"]') && targets.some(t => text(el) === t || text(el).includes(t)));
      if (chips.length) break;
    }
  }
  if (!chips.length) {
    chips = allChips.filter(el => !el.closest('a, nav, header, footer, [class*="menu"]') && /^(其他|其它|其他物品|其它物品|日用品|日用百貨|生活用品)$/.test(text(el)));
  }
  const goodsType = chips[0] ? text(chips[0]) : '';
  if (chips[0]) chips[0].click();
  const labeled = title => [...document.querySelectorAll('div')].find(el => text(el).startsWith(title) && text(el).length < 40);
  const weight = labeled(cfg.fields.weightLabel) && labeled(cfg.fields.weightLabel).querySelector('input');
  const volume = labeled(cfg.fields.volumeLabel) && labeled(cfg.fields.volumeLabel).querySelector('input');
  if (weight) setValue(weight, String(plan.cargo.weightKg));
  if (volume) setValue(volume, String(plan.cargo.volume.value));
  await sleep(500);
  const slice = ([start, end]) => {
    const body = document.body ? document.body.innerText : '';
    const at = body.indexOf(start);
    if (at < 0) return '';
    const stop = end ? body.indexOf(end, at + start.length) : -1;
    return body.slice(at, stop > at ? stop : at + 700).replace(/\s+/g, ' ').trim();
  };
  const product = slice(cfg.sections.product);
  const extra = slice(cfg.sections.extra);
  const pay = slice(cfg.sections.pay);
  const ship = slice(cfg.sections.ship);
  const productNode = [...document.querySelectorAll('div,label,span,button')].filter(el => {
    const value = squash(el.innerText);
    if (el.tagName === 'A' || el.closest(cfg.productCard.excludeAncestors)) return false;
    return value.includes(plan.productNeedle) && !cfg.productCard.excludeTexts.some(item => value.includes(item)) && value.length < cfg.productCard.maxLength;
  }).sort((a, b) => (b.classList.contains(cfg.productCard.preferClass) - a.classList.contains(cfg.productCard.preferClass)) || ((a.innerText || '').length - (b.innerText || '').length))[0];
  if (productNode) productNode.click();
  const payNode = [...document.querySelectorAll('label,span,div')].find(el => squash(el.innerText) === plan.payLabel);
  if (payNode) payNode.click();
  let form = null;
  let validation = null;
  const findForm = () => {
    form = null;
    const walk = (vm, depth) => {
      if (!vm || depth > cfg.vm.maxDepth || form) return;
      if (vm.$options && vm.$options.name === cfg.vm.formComponent) form = vm;
      for (const child of vm.$children || []) walk(child, depth + 1);
    };
    for (const selector of cfg.vm.rootSelectors) {
      const root = document.querySelector(selector);
      if (root && root.__vue__) walk(root.__vue__, 0);
      if (form) break;
    }
  };
  for (let i = 0; i < 8; i += 1) {
    findForm();
    if (form && form.agreeChecked === false) {
      const protoBox = [...document.querySelectorAll('label.el-checkbox, .el-checkbox')].find(el => visible(el) && /同意|條款|協議/.test(text(el)));
      if (protoBox && !protoBox.classList.contains('is-checked')) {
        protoBox.click();
      }
      if (form.agreeChecked === false) {
        try { form.agreeChecked = true; } catch { /* ignore */ }
      }
      await sleep(250);
    }
    validation = form && typeof form[cfg.vm.validateMethod] === 'function' ? form[cfg.vm.validateMethod]() : null;
    if (validation && validation.flag) break;
    await sleep(500);
  }
  const productName = cfg.vm.currentProductPath.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), form) || '';
  const button = [...document.querySelectorAll('button')].find(el => squash(el.innerText) === squash(cfg.submitButtonText));
  const enabled = Boolean(button && !button.classList.contains(cfg.disabledClass));
  const shownProduct = productName || product;
  const formComplete = committed(senderRegion, plan.sender) && committed(receiverRegion, plan.receiver) && String(shownProduct).includes(plan.productNeedle) && pay.includes(plan.payLabel) && enabled && Boolean(validation && validation.flag);
  const get = (obj, path) => String(path).split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  const api = get(window[cfg.pageApi.root], cfg.pageApi.apiPath);
  return {
    href: location.href, senderRegion, receiverRegion, goodsType, product: shownProduct, extra, pay, ship, formComplete,
    orderError: (validation && validation.errorText) || '', blocked: window.__blockedSubmit || 0, orderForm: Boolean(form),
    pageApi: Boolean(api && typeof api[cfg.pageApi.createMethod] === 'function'),
    riskToken: Boolean(get(window[cfg.pageApi.root], cfg.pageApi.riskTokenPath)),
  };
}

/** Clicks submit once and watches the page's own create call (plus XHR fallback) for the answer. */
export async function sendSubmitScript(cfg, vars) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const squash = value => String(value || '').replace(/\s/g, '');
  const pattern = new RegExp(vars.pattern, 'g');
  const exact = new RegExp(cfg.waybillExact);
  const get = (obj, path) => String(path).split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  const api = get(window[cfg.pageApi.root], cfg.pageApi.apiPath);
  const created = [];
  if (api && typeof api[cfg.pageApi.createMethod] === 'function' && !api.__couriermcpWrapped) {
    const original = api[cfg.pageApi.createMethod];
    api[cfg.pageApi.createMethod] = function wrappedCreate() {
      const entry = {done: false, result: null};
      created.push(entry);
      const pending = original.apply(this, arguments);
      Promise.resolve(pending).then(result => { entry.result = result; entry.done = true; }, () => { entry.done = true; });
      return pending;
    };
    api.__couriermcpWrapped = true;
  }
  // XHR fallback capture in case the page invokes create outside the wrapped proxy method.
  const xhrResults = [];
  const hasXhr = typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype;
  const origXhrOpen = hasXhr ? XMLHttpRequest.prototype.open : null;
  const origXhrSend = hasXhr ? XMLHttpRequest.prototype.send : null;
  if (hasXhr && origXhrOpen && origXhrSend) {
    XMLHttpRequest.prototype.open = function wrappedOpen(method, url) {
      this.__cmcpMethod = String(method || '').toUpperCase();
      this.__cmcpUrl = String(url || '');
      return origXhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function wrappedSend() {
      if (this.__cmcpMethod === 'POST') {
        const entry = {done: false, result: null};
        this.addEventListener('loadend', () => {
          try {
            const parsed = JSON.parse(this.responseText || '');
            if (parsed && typeof parsed === 'object') {
              const hasHint = cfg.createdKeys.some(k => parsed.data && parsed.data[k]) || typeof parsed[cfg.statusCodeKey] === 'number';
              if (hasHint) {
                entry.result = parsed;
                entry.done = true;
                xhrResults.push(entry);
              }
            }
          } catch { /* non-json */ }
        });
      }
      return origXhrSend.apply(this, arguments);
    };
  }
  const restoreXhr = () => {
    if (hasXhr && origXhrOpen && origXhrSend) {
      XMLHttpRequest.prototype.open = origXhrOpen;
      XMLHttpRequest.prototype.send = origXhrSend;
    }
  };
  const button = [...document.querySelectorAll('button')].find(el => squash(el.innerText) === squash(cfg.submitButtonText));
  const errorText = ((document.querySelector(cfg.errorSelector) || {}).innerText || '').trim();
  if (!button || button.classList.contains(cfg.disabledClass)) {
    restoreXhr();
    return {clicked: false, sent: false, deliveryId: null, href: location.href, message: errorText};
  }
  const before = new Set(((document.body && document.body.innerText) || '').match(pattern) || []);
  window.__couriermcpAllowSubmit = true;
  try {
    button.click();
    let deliveryId = null;
    let statusCode = null;
    let message = null;
    let sent = false;
    for (let i = 0; i < 30; i += 1) {
      await sleep(500);
      if (i === 0) window.__couriermcpAllowSubmit = false;
      for (const entry of [...created, ...xhrResults]) {
        // A create call was made, so the order may exist even if the answer is unreadable.
        sent = true;
        const result = entry.result;
        if (!result || typeof result !== 'object') continue;
        if (typeof result[cfg.statusCodeKey] === 'number') statusCode = result[cfg.statusCodeKey];
        const firstMsg = cfg.statusMessageKeys.map(key => result[key]).find(Boolean);
        if (firstMsg) message = String(firstMsg);
        for (const key of cfg.createdKeys) {
          const waybill = result.data && result.data[key];
          if (waybill && exact.test(String(waybill))) deliveryId = String(waybill);
        }
      }
      if (!deliveryId) {
        const fresh = (((document.body && document.body.innerText) || '').match(pattern) || []).find(code => !before.has(code));
        if (fresh) {
          deliveryId = fresh;
          sent = true;
        }
      }
      const alert = document.querySelector(cfg.alertSelector);
      if (!sent && alert && alert.innerText.trim()) message = alert.innerText.trim();
      if (deliveryId || (sent && statusCode != null && statusCode !== 0) || (!sent && message)) break;
    }
    if (!sent && message) return {clicked: true, sent: false, deliveryId: null, href: location.href, message};
    return {clicked: true, sent: sent || !message, deliveryId, href: location.href, statusCode, message: message || (sent ? null : 'no_create_response')};
  } finally {
    window.__couriermcpAllowSubmit = false;
    restoreXhr();
  }
}

/** The order list's own search call. searchKey is a waybill, or null for the list. */
export async function trackQueryScript(cfg, vars) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const get = (obj, path) => String(path || '').split('.').filter(Boolean).reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  const fill = template => {
    if (Array.isArray(template)) return template.map(fill);
    if (template && typeof template === 'object') {
      const keys = Object.keys(template);
      if (keys.length === 1 && typeof template.$var === 'string') return vars[template.$var] ?? undefined;
      const out = {};
      for (const key of keys) {
        const value = fill(template[key]);
        if (value !== undefined) out[key] = value;
      }
      return out;
    }
    return template;
  };
  const started = Date.now();
  let api = null;
  while (Date.now() - started < 8000) {
    api = get(window[cfg.pageApi.root], cfg.pageApi.apiPath);
    if (api && typeof api[cfg.pageApi.searchMethod] === 'function') break;
    api = null;
    await sleep(300);
  }
  if (!api) return {state: 'page_changed'};
  let answer;
  try {
    answer = await api[cfg.pageApi.searchMethod](fill(cfg.request));
  } catch {
    return {state: 'unavailable'};
  }
  const list = get(answer, cfg.rowsPath);
  if (!Array.isArray(list)) return {state: 'unavailable'};
  const exact = new RegExp(cfg.waybillExact);
  const cancelledText = new RegExp(cfg.cancelledTextPattern);
  const rows = list.map(row => {
    const code = cfg.rowFields.code.map(path => get(row, path)).find(Boolean) || '';
    const status = Number(get(row, cfg.rowFields.status));
    const statusName = String(get(row, cfg.rowFields.statusName) || '');
    return {waybillNo: String(code), status: Number.isFinite(status) ? status : null, statusName, cancelled: status === cfg.cancelledStatus || cancelledText.test(statusName)};
  }).filter(row => exact.test(row.waybillNo));
  return {state: 'ok', total: Number(get(answer, cfg.totalPath)) || 0, rows};
}

/** Searches the order list UI and describes the one on-screen row for this waybill. */
export async function cancelSearchScript(cfg, vars) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const text = el => ((el && el.innerText) || '').replace(/\s+/g, ' ').trim();
  const code = vars.code;
  const searchPattern = new RegExp(cfg.searchPlaceholderPattern);
  const started = Date.now();
  let box = null;
  while (Date.now() - started < 8000) {
    box = [...document.querySelectorAll('input')].find(el => searchPattern.test(el.placeholder || ''));
    if (box) break;
    await sleep(300);
  }
  if (!box) return {found: false, actions: 0};
  box.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, code);
  box.dispatchEvent(new InputEvent('input', {bubbles: true, data: code, inputType: 'insertText'}));
  box.dispatchEvent(new Event('change', {bubbles: true}));
  const query = [...document.querySelectorAll('button')].find(el => text(el) === cfg.searchButtonText);
  if (query) query.click();
  await sleep(3000);
  const marks = [...document.querySelectorAll('a,span,div')].filter(el => text(el) === code);
  if (!marks.length) return {found: false, actions: 0};
  const middle = rect => (rect.top + rect.bottom) / 2;
  const allActions = [...document.querySelectorAll(cfg.actionSelector)].filter(el => {
    if (el.closest(cfg.dialogSelector)) return false;
    return text(el) === cfg.cancelActionText;
  });
  const matched = new Set();
  for (const mark of marks) {
    const markRect = mark.getBoundingClientRect();
    if (!markRect || (markRect.width === 0 && markRect.height === 0)) continue;
    const rowEl = mark.closest('tr, .el-table__row, li');
    for (const el of allActions) {
      const inlineMatch = Boolean(rowEl && rowEl.contains(el));
      const fixedRightMatch = Math.abs(middle(el.getBoundingClientRect()) - middle(markRect)) < 80;
      if (inlineMatch || fixedRightMatch) {
        matched.add(el.closest(`.${cfg.actionPreferClass}`) || el);
      }
    }
  }
  return {found: true, actions: matched.size};
}

/** Clicks 取消 for this row, the retention step if shown, the reason, then confirm. */
export async function cancelConfirmScript(cfg, vars) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const text = el => ((el && el.innerText) || '').replace(/\s+/g, ' ').trim();
  const code = vars.code;
  const pattern = new RegExp(vars.pattern, 'g');
  const get = (obj, path) => String(path).split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  const api = get(globalThis[cfg.pageApi.root], cfg.pageApi.apiPath);
  const calls = [];
  if (api && typeof api[cfg.pageApi.cancelMethod] === 'function' && !api.__couriermcpCancelWrapped) {
    const original = api[cfg.pageApi.cancelMethod];
    api[cfg.pageApi.cancelMethod] = function wrappedCancel() {
      const entry = {done: false, result: null};
      calls.push(entry);
      const pending = original.apply(this, arguments);
      Promise.resolve(pending).then(result => { entry.result = result; entry.done = true; }, () => { entry.done = true; });
      return pending;
    };
    api.__couriermcpCancelWrapped = true;
  }
  const marks = [...document.querySelectorAll('a,span,div')].filter(el => text(el) === code);
  if (!marks.length) return {confirmed: false};
  const middle = rect => (rect.top + rect.bottom) / 2;
  const visibleMarks = marks.filter(el => {
    const r = el.getBoundingClientRect();
    return r && (r.width > 0 || r.height > 0);
  });
  const anchor = visibleMarks[0] || marks[0];
  const anchorRect = anchor.getBoundingClientRect();
  let actions = [...document.querySelectorAll(cfg.actionSelector)].filter(el => !el.closest(cfg.dialogSelector) && text(el) === cfg.cancelActionText);
  actions.sort((a, b) => Math.abs(middle(a.getBoundingClientRect()) - middle(anchorRect)) - Math.abs(middle(b.getBoundingClientRect()) - middle(anchorRect)));
  const preferred = actions.find(el => el.classList && el.classList.contains(cfg.actionPreferClass) && Math.abs(middle(el.getBoundingClientRect()) - middle(anchorRect)) < 80)
    || actions.find(el => el.classList && el.classList.contains(cfg.actionPreferClass));
  if (preferred) actions = [preferred, ...actions.filter(el => el !== preferred)];
  const button = actions[0];
  if (!button) return {confirmed: false};
  button.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'});
  await sleep(400);
  const maskStarted = Date.now();
  while (Date.now() - maskStarted < 8000) {
    const masks = [...document.querySelectorAll(cfg.loadingMaskSelector)].filter(el => {
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0.05 && el.getClientRects().length;
    });
    if (!masks.length) break;
    await sleep(200);
  }
  await sleep(200);
  button.click();
  await sleep(1200);
  const visible = el => {
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
  };
  const disabled = new RegExp(cfg.disabledClassPattern);
  const enabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !disabled.test(el.className || '');
  const onlyThisWaybill = el => !(text(el).match(pattern) || []).some(item => item !== code);
  const waitForPrompt = async (allowRetention = true) => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      for (const wrap of [...document.querySelectorAll(cfg.dialogSelector)].filter(visible)) {
        const isRetention = el => visible(el) && text(el) === cfg.retentionText;
        const retention = allowRetention && ([...wrap.querySelectorAll('button,a')].find(isRetention) || [...wrap.querySelectorAll('span,div')].find(el => el.children.length === 0 && isRetention(el)));
        if (retention) return {wrap, retention};
        if (text(wrap).includes(vars.reason) && text(wrap).includes(cfg.confirmButtonText)) return {wrap};
      }
      await sleep(200);
    }
    return null;
  };
  let prompt = await waitForPrompt();
  if (!prompt) {
    const inner = button.querySelector(cfg.actionTextSelector);
    if (inner) inner.click();
    prompt = await waitForPrompt();
  }
  if (!prompt || !onlyThisWaybill(prompt.wrap)) return {confirmed: false};
  if (prompt.retention) {
    if (!enabled(prompt.retention)) return {confirmed: false};
    prompt.retention.click();
    prompt = await waitForPrompt(false);
  }
  const wrap = prompt && prompt.wrap;
  if (!wrap || !onlyThisWaybill(wrap)) return {confirmed: false};
  const choice = [...wrap.querySelectorAll('label,span')].find(el => text(el) === vars.reason);
  if (!choice) return {confirmed: false};
  choice.click();
  await sleep(400);
  const confirm = [...wrap.querySelectorAll('button')].find(el => text(el) === cfg.confirmButtonText);
  if (!confirm || !visible(confirm) || !enabled(confirm)) return {confirmed: false};
  confirm.click();
  for (let i = 0; i < 40 && !(calls.length && calls.every(entry => entry.done)); i += 1) await sleep(200);
  await sleep(500);
  const message = text(document.querySelector(cfg.messageSelector));
  const last = calls[calls.length - 1];
  const answer = last && last.result && typeof last.result === 'object' ? last.result : null;
  return {
    confirmed: true, message: message.slice(0, 180), called: calls.length > 0,
    answerCode: answer && answer.code != null ? Number(answer.code) : null,
    answerMessage: String((answer && ((answer.data && answer.data.message) || answer.message)) || '').slice(0, 180),
  };
}

// --- Node-side flows ---

/**
 * Classifies one submit click. A click that never left the browser is a precise
 * stop (notSent). book_uncertain is only for a click that may have created an
 * order, and it carries the page URL and the create answer as evidence.
 */
export function webSubmitOutcome(click, polledId = null) {
  const deliveryId = polledId || click?.deliveryId || null;
  if (!click || click.clicked === false) return {kind: 'stop', error: click?.message ? 'web_form_incomplete' : 'web_submit_unavailable', detail: click?.message || ''};
  if (click.sent === false) return {kind: 'stop', error: 'web_submit_rejected', detail: click.message || ''};
  if (deliveryId) return {kind: 'created', deliveryId};
  if (click.sent === true && click.statusCode != null && Number(click.statusCode) !== 0) return {kind: 'stop', error: 'web_submit_rejected', detail: click.message || ''};
  return {kind: 'uncertain', evidence: {href: click.href || null, statusCode: click.statusCode ?? null, message: click.message || null}};
}

function withTimeout(promise, ms) {
  let timer;
  const expired = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(codeError('page_timeout')), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

const stopBeforeSend = (code, detail) => codeError(code, {notSent: true, ...(detail ? {detail: String(detail).slice(0, 120)} : {})});

async function waitForNewCode(page, before, pattern, {waitMs, pollMs}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const codes = await withTimeout(page.evaluate(pageCall(codesScript, pattern)), Math.max(deadline - Date.now(), pollMs));
      const fresh = (Array.isArray(codes) ? codes : []).filter(code => !before.includes(code));
      if (fresh.length === 1) return fresh[0];
      if (fresh.length > 1) return null;
    } catch { /* the page may be navigating; read again */ }
    if (Date.now() >= deadline) return null;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

const submitCfg = config => ({...config.send, waybillExact: config.waybillPattern});

/**
 * Fills the form; with submit:false returns the dry fill (nothing sent). With
 * submit:true it refuses any blocked submit, calls onSubmitting before the one
 * click, and returns created or book_uncertain. Every throw is notSent.
 */
export async function runWebSend(page, plan, config, {submit = false, onSubmitting = null, waitMs, pollMs, clickTimeoutMs} = {}) {
  const send = config.send;
  await page.navigate(plan.url);
  const seen = await readAcrossRedirect(page, pageCall(sendSessionScript, send));
  const session = classifySendSession(seen, send);
  if (session === 'signed_out') throw stopBeforeSend('send_session_expired');
  assertHkOrigin(seen, send);
  const filled = await page.evaluate(pageCall(sendFillScript, send, plan));
  assertHkOrigin(await readAcrossRedirect(page, pageCall(sendSessionScript, send)), send);
  if (filled?.orderForm !== true || filled?.pageApi !== true) throw stopBeforeSend('web_page_changed', filled?.orderForm !== true ? 'order_form' : 'create_call');
  const regions = `sender=${filled.senderRegion || ''} receiver=${filled.receiverRegion || ''}`;
  if (!String(filled.senderRegion || '').includes(plan.sender.district)) throw stopBeforeSend('web_district_uncommitted', regions);
  if (!String(filled.receiverRegion || '').includes(plan.receiver.district)) throw stopBeforeSend('web_district_uncommitted', regions);
  if (!filled.goodsType) throw stopBeforeSend('web_goods_type_unmatched', plan.cargo.name);
  if (!String(filled.product || '').includes(plan.productNeedle)) throw stopBeforeSend('product_unavailable', `shown=${String(filled.product || '').slice(0, 40)}`);
  if (!String(filled.pay || '').includes(plan.payLabel)) throw stopBeforeSend('pay_method_unsupported', `shown=${String(filled.pay || '').slice(0, 40)}`);
  const view = {
    channel: WEB_CHANNEL, bookChannel: 'web', payMethod: plan.payMethod, payLabel: plan.payLabel, service: plan.service,
    senderRegion: filled.senderRegion, receiverRegion: filled.receiverRegion, goodsType: filled.goodsType,
    product: filled.product, pay: filled.pay, volume: plan.cargo.volume, weightKg: plan.cargo.weightKg,
  };
  if (!submit) {
    return {state: 'dry_fill', books: false, ...view, formComplete: filled.formComplete === true, orderError: filled.orderError || '', blocked: filled.blocked || 0, riskToken: filled.riskToken === true};
  }
  // The preview guard caught a submit click during the fill: the page tried to send by itself.
  if (filled.blocked) throw stopBeforeSend('web_submit_blocked', `blocked=${filled.blocked}`);
  if (filled.formComplete !== true) throw stopBeforeSend('web_form_incomplete', filled.orderError || '');
  const before = await page.evaluate(pageCall(codesScript, config.pageWaybillPattern));
  if (!Array.isArray(before)) throw stopBeforeSend('web_submit_unavailable');
  if (onSubmitting) await onSubmitting();
  let click;
  try {
    click = await withTimeout(page.evaluate(pageCall(sendSubmitScript, submitCfg(config), {pattern: config.pageWaybillPattern})), clickTimeoutMs ?? send.timing.clickTimeoutMs);
  } catch (err) {
    return {state: 'book_uncertain', books: true, ...view, evidence: {href: null, statusCode: null, message: err?.code || 'page_timeout'}};
  }
  const outcome = webSubmitOutcome(click);
  if (outcome.kind === 'stop') throw stopBeforeSend(outcome.error, outcome.detail);
  const waybillNo = outcome.deliveryId || (await waitForNewCode(page, before, config.pageWaybillPattern, {waitMs: waitMs ?? send.timing.waybillWaitMs, pollMs: pollMs ?? send.timing.pollMs}));
  if (!waybillNo) return {state: 'book_uncertain', books: true, ...view, evidence: outcome.evidence || {href: click?.href || null, statusCode: click?.statusCode ?? null, message: click?.message || null}};
  return {state: 'created', books: true, ...view, waybillNo};
}

const trackCfg = (config, section = config.track) => ({...section, waybillExact: config.waybillPattern});

async function queryOrders(page, config, vars) {
  const cfg = trackCfg(config);
  let seen;
  try {
    seen = await page.evaluate(pageCall(trackQueryScript, cfg, {pageNum: 1, ...vars}));
  } catch (err) {
    if (await signedOut(page, config)) throw codeError('send_session_expired');
    throw err;
  }
  if (seen?.state === 'ok') return seen;
  if (await signedOut(page, config)) throw codeError('send_session_expired');
  throw codeError('web_order_list_unavailable', {detail: seen?.state === 'page_changed' ? 'page_changed' : 'search'});
}

async function signedOut(page, config) {
  try {
    return classifySendSession(await readAcrossRedirect(page, pageCall(sendSessionScript, config.send), 2, 500), config.send) === 'signed_out';
  } catch {
    return false;
  }
}

export async function listWebOrders(page, config, pageNum = 1) {
  await page.navigate(config.track.url);
  const seen = await queryOrders(page, config, {searchKey: null, pageNum});
  const rows = seen.rows.map(row => ({
    ...row,
    statusName: row.statusName || config.track.statusMap[String(row.status)] || '',
  }));
  return {state: 'ok', found: rows.length > 0, channel: WEB_CHANNEL, page: pageNum, total: seen.total, rows};
}

export async function trackWebWaybill(page, config, waybillNo) {
  await page.navigate(config.track.url);
  const seen = await queryOrders(page, config, {searchKey: waybillNo});
  const rows = seen.rows.filter(row => row.waybillNo === waybillNo);
  if (!rows.length && (await signedOut(page, config))) throw codeError('send_session_expired');
  if (!rows.length) return {state: 'not_found', found: false, channel: WEB_CHANNEL, waybillNo};
  if (rows.length !== 1) throw codeError('result_not_unique');
  const [row] = rows;
  return {state: 'sent', found: true, channel: WEB_CHANNEL, waybillNo, cancelled: row.cancelled, status: row.status, statusName: row.statusName || config.track.statusMap[String(row.status)] || ''};
}

export async function cancelWebWaybill(page, config, waybillNo) {
  const cancel = config.cancel;
  const out = cancel.outcomes;
  await page.navigate(cancel.url);
  let before;
  try {
    before = await queryOrders(page, config, {searchKey: waybillNo});
  } catch (err) {
    if (err?.code === 'web_order_list_unavailable') throw codeError(out.unavailable, {notSent: true});
    throw err;
  }
  const rows = before.rows.filter(row => row.waybillNo === waybillNo);
  if (rows.length !== 1) throw codeError(out.unavailable, {notSent: true});
  if (rows[0].cancelled) return {state: out.verified, cancels: false, clicked: false, channel: WEB_CHANNEL, waybillNo};
  const found = await page.evaluate(pageCall(cancelSearchScript, cancel, {code: waybillNo}));
  if (!found?.found || found.actions !== 1) throw codeError(out.unavailable, {notSent: true});
  let confirm;
  try {
    confirm = await page.evaluate(pageCall(cancelConfirmScript, cancel, {code: waybillNo, reason: cancel.reason, pattern: config.pageWaybillPattern}));
  } catch {
    return {state: out.unverified, cancels: true, clicked: true, channel: WEB_CHANNEL, waybillNo};
  }
  if (confirm?.confirmed !== true) throw codeError(out.unavailable, {notSent: true});
  // JD answered, and not with success: nothing was cancelled.
  if (confirm.called && confirm.answerCode != null && confirm.answerCode !== cancel.successCode) {
    throw codeError(out.rejected, {detail: (confirm.answerMessage || confirm.message || '').slice(0, 120)});
  }
  let after = null;
  try {
    after = (await queryOrders(page, config, {searchKey: waybillNo})).rows.find(row => row.waybillNo === waybillNo);
  } catch {
    after = null;
  }
  if (after?.cancelled) return {state: out.verified, cancels: true, clicked: true, channel: WEB_CHANNEL, waybillNo};
  return {state: out.unverified, cancels: true, clicked: true, channel: WEB_CHANNEL, waybillNo};
}

/** Stops at the first lookup that has the record; later lookups are not called. */
export async function trackFirst(waybillNo, lookups) {
  if (!/^JD[A-Z0-9]+$/.test(String(waybillNo || ''))) throw codeError('invalid_tracking_code');
  if (!Array.isArray(lookups) || !lookups.length) throw codeError('tracking_unavailable');
  let queried = 0;
  const misses = [];
  for (const {channel, lookup} of lookups) {
    queried += 1;
    try {
      const result = await lookup(waybillNo);
      if (result?.found) return {...result, found: true, channel: result.channel || channel, queried};
      misses.push({channel, state: result?.state || 'not_found'});
    } catch (err) {
      misses.push({channel, state: err?.code || 'tracking_unavailable'});
    }
  }
  return {state: 'not_found', found: false, waybillNo, queried, misses};
}

export class JdWebChannel {
  constructor({dataDir, engine = null, loadConfig = null, session = withChromeSession, resolveDistrict = null, timing = {}} = {}) {
    this.dataDir = dataDir;
    this.engine = engine;
    this.loadConfig = loadConfig || (() => loadSignedWebConfig(engine));
    this.session = session;
    this.resolveDistrict = resolveDistrict;
    this.timing = timing;
    this._config = null;
  }

  async config() {
    if (!this._config) this._config = await this.loadConfig();
    return this._config;
  }

  sessionOptions(config) {
    return {dataDir: this.dataDir, profileDir: runtimePaths(this.dataDir).chromeSendProfile, profileName: config.send.profile, allowedOrigins: config.allowedOrigins};
  }

  async plan(input) {
    const config = await this.config();
    const plan = webSendPlan(input, config);
    const districtEvidence = await resolveWebDistricts(plan, this.resolveDistrict);
    return {config, plan, districtEvidence};
  }

  async _markIfExpired(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err?.code === 'send_session_expired') {
        await this.engine?.sessions?.markBrowserChannel?.(WEB_CHANNEL, 'signed_out').catch(() => {});
      }
      throw err;
    }
  }

  /** Dry fill only: nothing is submitted. */
  async preview(input) {
    const {config, plan, districtEvidence} = await this.plan(input);
    const filled = await this._markIfExpired(() => this.session(this.sessionOptions(config), page => runWebSend(page, plan, config, {submit: false, ...this.timing})));
    return {...filled, ...(Object.keys(districtEvidence).length ? {districtEvidence} : {})};
  }

  async book(input, {onSubmitting = null} = {}) {
    const {config, plan} = await this.plan(input);
    return this._markIfExpired(() => this.session(this.sessionOptions(config), page => runWebSend(page, plan, config, {submit: true, onSubmitting, ...this.timing})));
  }

  /** Headless check that the saved send profile is still signed in. */
  async checkSession() {
    const config = await this.config();
    return this.session(this.sessionOptions(config), async page => {
      try {
        await page.navigate(config.send.url);
      } catch (err) {
        if (err?.code !== 'page_timeout') throw err;
      }
      const state = classifySendSession(await readAcrossRedirect(page, pageCall(sendSessionScript, config.send)), config.send);
      if (state === 'signed_out') {
        await this.engine?.sessions?.markBrowserChannel?.(WEB_CHANNEL, 'signed_out').catch(() => {});
      }
      return {state: state === 'unknown' ? 'unknown' : state, channel: WEB_CHANNEL};
    });
  }

  async track(waybillNo) {
    const config = await this.config();
    return this._markIfExpired(() => this.session(this.sessionOptions(config), page => trackWebWaybill(page, config, waybillNo)));
  }

  async list(pageNum = 1) {
    const config = await this.config();
    return this._markIfExpired(() => this.session(this.sessionOptions(config), page => listWebOrders(page, config, pageNum)));
  }

  async cancel(waybillNo) {
    const config = await this.config();
    return this._markIfExpired(() => this.session(this.sessionOptions(config), page => cancelWebWaybill(page, config, waybillNo)));
  }
}
