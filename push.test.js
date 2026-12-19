'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { encryptPayload, generateVapidKeys, isAllowedPushEndpoint, sendPush } = require('./push');

test('encryptPayload matches the RFC 8291 Appendix A known-answer vector', () => {
  const subscription = {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  };
  const body = encryptPayload(subscription, 'When I grow up, I want to be a watermelon', {
    ephemeralPrivateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  });
  const expected =
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';
  assert.equal(body.toString('base64url'), expected);
  assert.equal(body.length, Buffer.from(expected, 'base64url').length);
});

test('sendPush refuses to follow redirects to another host', async (t) => {
  let targetHits = 0;
  const target = http.createServer((req, res) => {
    targetHits += 1;
    res.writeHead(201);
    res.end();
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => new Promise((resolve) => target.close(resolve)));

  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/stolen` });
    res.end();
  });
  redirector.listen(0, '127.0.0.1');
  await once(redirector, 'listening');
  t.after(() => new Promise((resolve) => redirector.close(resolve)));

  const client = generateVapidKeys();
  const vapid = generateVapidKeys();
  const subscription = {
    endpoint: `http://127.0.0.1:${redirector.address().port}/push/redirect`,
    p256dh: client.publicKey,
    auth: crypto.randomBytes(16).toString('base64url'),
  };
  await assert.rejects(() =>
    sendPush(subscription, { title: 'Relay', body: 'hello', url: '/start', chatId: 1 }, vapid, fetch),
  );
  assert.equal(targetHits, 0, 'redirect target was never contacted');
});

test('isAllowedPushEndpoint only accepts known Web Push services', () => {
  assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/QGx'), true);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=abc'), true);
  assert.equal(isAllowedPushEndpoint('https://example.com/push'), false);
  assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc'), false);
  assert.equal(isAllowedPushEndpoint('https://127.0.0.1/push'), false);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com.evil.example/push'), false);
  assert.equal(isAllowedPushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/abc'), false);
});
