/**
 * 100% LOCAL Cantonese / English WhatsApp & IG DM Order Parser.
 * Raw customer chat logs NEVER leave the user's machine.
 * Drafts created from pasted chat NEVER auto-commit (defeats prompt injection).
 */

const HK_DISTRICTS = [
  '中西區', '灣仔區', '東區', '南區', '油尖旺區', '深水埗區', '九龍城區', '黃大仙區', '觀塘區',
  '葵青區', '荃灣區', '屯門區', '元朗區', '北區', '大埔區', '沙田區', '西貢區', '離島區',
];

const PHONE_RE = /(?:\+?852[\s-]?)?([456789]\d{3})[\s-]?(\d{4})/;

function extractDistrict(text) {
  const clean = text.replace(/\s+/g, '');
  for (const d of HK_DISTRICTS) {
    if (clean.includes(d) || clean.includes(d.replace(/區$/, ''))) return d;
  }
  return '';
}

function parseSingleBlock(block) {
  const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const full = lines.join(' ');
  const phoneMatch = PHONE_RE.exec(full);
  const phone = phoneMatch ? `${phoneMatch[1]}${phoneMatch[2]}` : '';

  let name = '';
  let address = '';
  const items = [];

  for (const line of lines) {
    const nameLabeled = /^(?:收件人|姓名|name|聯絡人|contact)[:：\s]+(.+)$/i.exec(line);
    if (nameLabeled) {
      name = nameLabeled[1].replace(PHONE_RE, '').trim();
      continue;
    }
    const addrLabeled = /^(?:地址|送貨地址|收貨地址|address|addr)[:：\s]+(.+)$/i.exec(line);
    if (addrLabeled) {
      address = addrLabeled[1].trim();
      continue;
    }
    const itemLabeled = /^(?:貨品|產品|商品|內容|要|items?|order|qty)[:：\s]+(.+)$/i.exec(line);
    if (itemLabeled) {
      items.push(itemLabeled[1].trim());
      continue;
    }
    // Heuristic fallback for unlabeled Cantonese messages
    if (!address && /(?:街|道|路|廣場|大廈|邨|苑|樓|室|號|座|工業中心|工廈|Centre|Center|Building|Tower|Road|Street|Flat|Room|Unit)/i.test(line)) {
      address = line.replace(PHONE_RE, '').trim();
      continue;
    }
    if (!name) {
      const candidate = line.replace(PHONE_RE, '').replace(/[，,]/g, ' ').trim();
      if (candidate.length >= 2 && candidate.length <= 24) {
        name = candidate;
        continue;
      }
    }
    const cleaned = line.replace(PHONE_RE, '').trim();
    if (cleaned) items.push(cleaned);
  }

  const district = extractDistrict(address || full);
  const warnings = [];
  if (!name) warnings.push('missing_recipient_name');
  if (!phone) warnings.push('missing_hk_phone');
  if (!address) warnings.push('missing_address');
  if (!district) warnings.push('district_needs_resolution');

  return {
    recipient: {name, phone, address, district},
    items,
    warnings,
    readyForDraft: Boolean(name && phone && address),
  };
}

/**
 * Splits a raw multi-order paste (separated by blank lines or `---`) into candidate orders.
 */
export function parseLocalChatOrders(rawText) {
  const blocks = String(rawText || '')
    .split(/\n\s*(?:---+|\n)\s*\n?/)
    .map(b => b.trim())
    .filter(Boolean);
  return blocks.map((block, index) => ({
    index: index + 1,
    ...parseSingleBlock(block),
  }));
}
