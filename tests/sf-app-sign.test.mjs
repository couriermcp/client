import test from 'node:test';
import assert from 'node:assert/strict';
import {createDecipheriv, createHash} from 'node:crypto';
import {encryptSfAppSecret, sfBodyMd5, signSfAppRequest} from '../src/auth/sf-app-sign.mjs';

const md5 = text => createHash('md5').update(text).digest('hex');
const testKey = {key: '0123456789abcdef', iv: 'fedcba9876543210'};

test('B-1 client half: AES-128-OFB/PKCS#7 secret cipher and the local bodyMd5 recipe', () => {
  const hex = encryptSfAppSecret('pw-Example-1', testKey);
  assert.match(hex, /^[0-9a-f]{32}$/);
  const decipher = createDecipheriv('aes-128-ofb', Buffer.from(testKey.key), Buffer.from(testKey.iv));
  const plain = Buffer.concat([decipher.update(Buffer.from(hex, 'hex')), decipher.final()]);
  assert.equal(plain.subarray(0, plain.length - plain.at(-1)).toString(), 'pw-Example-1');
  assert.equal(plain.at(-1), 4);
  assert.equal(sfBodyMd5('{"a":1}', 'salt'), md5('{"a":1}&salt'));
});

test('B-1: only the six header fields plus bodyMd5 reach the Worker; the body and password never do', async () => {
  const posts = [];
  const worker = {
    async post(path, body) {
      posts.push([path, body]);
      if (path.endsWith('/bootstrap')) return {data: {saltBody: 'test-salt', passwordKey: testKey, clientVersion: '3.14.0', jsbundle: 'a'.repeat(32)}};
      return {data: {ok: true, state: 'sf_app_signed', encryptMD5: 'b'.repeat(32), sytToken: 'b'.repeat(32), mediaCode: 'MEDIA', timeInterval: body.timeInterval}};
    },
  };
  const password = encryptSfAppSecret('pw-Example-1', testKey);
  const bodyText = JSON.stringify({mobile: '91234567', password});
  const signed = await signSfAppRequest(worker, {bodyText, deviceId: 'a1b2c3d4e5f60718', now: 1765314000000});
  const [, signBody] = posts.find(([path]) => path === '/v1/sf/app/auth/sign');
  assert.deepEqual(Object.keys(signBody).sort(), ['bodyMd5', 'clientVersion', 'deviceId', 'jsbundle', 'languageCode', 'regionCode', 'timeInterval']);
  assert.equal(signBody.bodyMd5, md5(`${bodyText}&test-salt`));
  assert.equal(JSON.stringify(posts).includes(password), false);
  assert.equal(JSON.stringify(posts).includes('91234567'), false);
  assert.deepEqual(signed.headers, {
    deviceId: 'a1b2c3d4e5f60718',
    timeInterval: '1765314000000',
    clientVersion: '3.14.0',
    regionCode: 'HK',
    languageCode: 'tc',
    jsbundle: 'a'.repeat(32),
    screenSize: '1080x2400',
    mediaCode: 'MEDIA',
    systemVersion: '14',
    model: 'Pixel 6',
    encryptMD5: 'b'.repeat(32),
    sytToken: 'b'.repeat(32),
  });

  const bad = {async post(path) { return path.endsWith('/bootstrap') ? {data: {saltBody: 's', passwordKey: testKey, jsbundle: 'a'.repeat(32), clientVersion: '3.14.0'}} : {data: {state: 'nope'}}; }};
  await assert.rejects(signSfAppRequest(bad, {bodyText: '{}', deviceId: 'a1b2c3d4e5f60718'}), {code: 'sf_app_sign_failed'});
});
