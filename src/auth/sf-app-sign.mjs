import {createCipheriv, createHash} from 'node:crypto';

/**
 * sf.app Option B-1, client half. The PC fetches salt.body and the password
 * cipher key from the Worker, encrypts the password / SMS code and computes
 * bodyMd5 over the request body locally, then sends ONLY the six header fields
 * plus bodyMd5 to the Worker, which finishes the outer digest. The request
 * body, the password and the SMS code never leave this machine.
 */

export const SF_APP_HEADER_FIELDS = Object.freeze(['deviceId', 'timeInterval', 'clientVersion', 'regionCode', 'languageCode', 'jsbundle']);
export const SF_APP_DEFAULT_SCREEN_SIZE = '1080x2400';
export const SF_APP_DEFAULT_SYSTEM_VERSION = '14';
export const SF_APP_DEFAULT_MODEL = 'Pixel 6';

const md5Hex = text => createHash('md5').update(text, 'utf8').digest('hex');

export const sfBodyMd5 = (bodyText, saltBody) => md5Hex(`${bodyText}&${saltBody}`);

/** AES-128-OFB with PKCS#7 padding, hex output: the app's password / SMS-code cipher. */
export function encryptSfAppSecret(plain, {key, iv}) {
  const data = Buffer.from(String(plain), 'utf8');
  const pad = 16 - (data.length % 16);
  const padded = Buffer.concat([data, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv('aes-128-ofb', Buffer.from(key, 'utf8'), Buffer.from(iv, 'utf8'));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('hex');
}

export async function sfAppBootstrap(worker, {uat = false} = {}) {
  const {data} = await worker.post('/v1/sf/app/auth/bootstrap', uat ? {uat: true} : {});
  if (!data?.saltBody || !data?.passwordKey?.key || !data?.jsbundle) throw Object.assign(new Error('sf_app_bootstrap_invalid'), {code: 'sf_app_bootstrap_invalid'});
  return data;
}

/**
 * Signs one sf.app request body. Returns the headers to send with it locally;
 * `bodyText` is hashed here and is never part of the Worker request.
 */
export async function signSfAppRequest(worker, {
  bodyText, deviceId, regionCode = 'HK', languageCode = 'tc',
  screenSize = SF_APP_DEFAULT_SCREEN_SIZE, systemVersion = SF_APP_DEFAULT_SYSTEM_VERSION, model = SF_APP_DEFAULT_MODEL,
  now = Date.now(), bootstrap = null,
}) {
  if (typeof bodyText !== 'string') throw Object.assign(new Error('body_required'), {code: 'validation_error'});
  const boot = bootstrap || (await sfAppBootstrap(worker));
  const fields = {
    deviceId: String(deviceId),
    timeInterval: String(now),
    clientVersion: boot.clientVersion,
    regionCode,
    languageCode,
    jsbundle: boot.jsbundle,
    bodyMd5: sfBodyMd5(bodyText, boot.saltBody),
  };
  const {data} = await worker.post('/v1/sf/app/auth/sign', fields);
  if (data?.state !== 'sf_app_signed' || !/^[0-9a-f]{32}$/.test(data.encryptMD5 || '')) throw Object.assign(new Error('sf_app_sign_failed'), {code: 'sf_app_sign_failed'});
  const headers = Object.fromEntries(SF_APP_HEADER_FIELDS.map(name => [name, fields[name]]));
  return {
    headers: {
      ...headers,
      screenSize,
      mediaCode: data.mediaCode,
      systemVersion,
      model,
      encryptMD5: data.encryptMD5,
      sytToken: data.sytToken,
    },
    encryptMD5: data.encryptMD5,
    bodyMd5: fields.bodyMd5,
  };
}
