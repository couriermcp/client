/**
 * Public Hong Kong SF Express self-pickup point code syntax guards & formatting helpers.
 * Strictly code-pattern based (zero carrier secrets, zero Worker imports).
 */

export const SF_POINT_CODE_RE = /^(?:H852[A-Z0-9]{4,8}|852[A-Z][A-Z0-9]{0,8})$/i;
export const SF_BARE_POINT_CODE_RE = /^\s*\^?((?:H852[A-Z0-9]{4,8}|852[A-Z][A-Z0-9]{0,8}))\^?\s*$/i;
export const SF_CARET_CODE_RE = /\^((?:H852[A-Z0-9]{4,8}|852[A-Z][A-Z0-9]{0,8}))\^\s*$/i;
export const SF_LOCKER_CODE_RE = /(?<![A-Z0-9])(H852[A-Z0-9]{4,8})(?![A-Z0-9])/i;
export const SF_ANY_CODE_GLOBAL_RE = /(?<![A-Z0-9])(H852[A-Z0-9]{4,8}|852[A-Z][A-Z0-9]{0,8})(?![A-Z0-9])/gi;

export function normalizeSfPointCode(raw) {
  if (raw == null) return '';
  const stripped = String(raw).trim().replace(/^\^+|\^+$/g, '').toUpperCase();
  return SF_POINT_CODE_RE.test(stripped) ? stripped : '';
}

export function extractCaretSfPointCode(address) {
  if (typeof address !== 'string' || !address) return '';
  const match = SF_CARET_CODE_RE.exec(address);
  return match ? match[1].toUpperCase() : '';
}

/**
 * Code-only guard for JD Logistics HK: blocks explicit pickupPointCode, bare
 * SF point codes, caret-marked addresses, or H852 locker codes — never blocks
 * ordinary street addresses that merely mention a landmark like "順豐站對面".
 */
export function looksLikeSfPickupForJd(recipient = {}) {
  if (!recipient || typeof recipient !== 'object') return {blocked: false, code: null};
  const explicit = String(recipient.pickupPointCode || recipient.serviceCode || recipient.pointCode || '').trim();
  if (explicit) return {blocked: true, code: normalizeSfPointCode(explicit) || explicit.toUpperCase()};
  const address = String(recipient.address || '').trim();
  if (!address) return {blocked: false, code: null};
  const bare = SF_BARE_POINT_CODE_RE.exec(address);
  if (bare) return {blocked: true, code: bare[1].toUpperCase()};
  const caret = SF_CARET_CODE_RE.exec(address);
  if (caret) return {blocked: true, code: caret[1].toUpperCase()};
  const locker = SF_LOCKER_CODE_RE.exec(address);
  if (locker) return {blocked: true, code: locker[1].toUpperCase()};
  return {blocked: false, code: null};
}

/** Removes trailing ^CODE^ and decorative * / *^ suffixes for clean packing-slip text. */
export function stripSfAddressDecorators(address) {
  return String(address ?? '')
    .replace(/\^[^^]+\^\s*$/, '')
    .replace(/[*^]+\s*$/, '')
    .trim();
}
