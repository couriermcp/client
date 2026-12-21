/**
 * Canonical Hong Kong 18-district mapping (Traditional, Simplified, short names,
 * and legacy 2-3 letter order-form codes -> official Traditional Chinese district).
 */
export const HK_DISTRICT_CODES = Object.freeze({
  CW: '中西區',
  WC: '灣仔區',
  EA: '東區',
  SO: '南區',
  YTM: '油尖旺區',
  SSP: '深水埗區',
  KC: '九龍城區',
  WTS: '黃大仙區',
  KT: '觀塘區',
  KTW: '葵青區',
  TW: '荃灣區',
  TM: '屯門區',
  YL: '元朗區',
  NO: '北區',
  TP: '大埔區',
  ST: '沙田區',
  SK: '西貢區',
  IS: '離島區',
});

export const HK_OFFICIAL_DISTRICTS = Object.freeze(Object.values(HK_DISTRICT_CODES));

export const HK_DISTRICT_MAP = Object.freeze({
  ...HK_DISTRICT_CODES,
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
  return HK_DISTRICT_MAP[trimmed] || HK_DISTRICT_CODES[trimmed.toUpperCase()] || trimmed;
}
