'use strict';

const crypto = require('node:crypto');

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const RECORD_SIZE = 4096;

function b64u(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function fromB64u(value) {
  const text = String(value || '');
  if (!text || !BASE64URL.test(text)) throw new Error('invalid base64url value');
  return Buffer.from(text, 'base64url');
}

function hkdfExtract(salt, ikm) {
  return crypto.createHmac('sha256', salt).update(ikm).digest();
}

function hkdfExpand(prk, info, length) {
  const chunks = [];
  let previous = Buffer.alloc(0);
  let total = 0;
  for (let counter = 1; total < length; counter += 1) {
    previous = crypto.createHmac('sha256', prk).update(Buffer.concat([previous, info, Buffer.from([counter])])).digest();
    chunks.push(previous);
    total += previous.length;
  }
  return Buffer.concat(chunks).subarray(0, length);
}

function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64u(ecdh.getPublicKey()),
    privateKey: b64u(ecdh.getPrivateKey()),
  };
}

function validVapidPair(publicKey, privateKey) {
  try {
    return fromB64u(publicKey).length === 65 && fromB64u(privateKey).length === 32;
  } catch {
    return false;
  }
}

function getVapidKeys(store) {
  let publicKey = String(process.env.RELAY_VAPID_PUBLIC_KEY || '').trim();
  let privateKey = String(process.env.RELAY_VAPID_PRIVATE_KEY || '').trim();
  if (!validVapidPair(publicKey, privateKey)) {
    publicKey = store.getMeta('vapid_public_key') || '';
    privateKey = store.getMeta('vapid_private_key') || '';
    if (!validVapidPair(publicKey, privateKey)) {
      const generated = generateVapidKeys();
      publicKey = generated.publicKey;
      privateKey = generated.privateKey;
      store.setMeta('vapid_public_key', publicKey);
      store.setMeta('vapid_private_key', privateKey);
    }
  }
  return {
    publicKey,
    privateKey,
    subject: String(process.env.RELAY_VAPID_SUBJECT || 'mailto:admin@example.com'),
  };
}

function vapidPrivateKeyObject(vapid) {
  const pub = fromB64u(vapid.publicKey);
  const rawPrivate = fromB64u(vapid.privateKey);
  if (pub.length !== 65 || pub[0] !== 4 || rawPrivate.length !== 32) throw new Error('invalid VAPID key pair');
  return crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64u(pub.subarray(1, 33)),
      y: b64u(pub.subarray(33, 65)),
      d: b64u(rawPrivate),
    },
    format: 'jwk',
  });
}

function vapidAuthorization(endpoint, vapid) {
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: vapid.subject,
  };
  const input = `${b64u(Buffer.from(JSON.stringify(header)))}.${b64u(Buffer.from(JSON.stringify(payload)))}`;
  const signature = crypto.sign('sha256', Buffer.from(input), {
    key: vapidPrivateKeyObject(vapid),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${input}.${b64u(signature)}, k=${vapid.publicKey}`;
}

function encryptPayload(subscription, payload, options = {}) {
  const clientPublic = fromB64u(subscription.p256dh);
  const authSecret = fromB64u(subscription.auth);
  if (clientPublic.length !== 65 || clientPublic[0] !== 4) throw new Error('invalid subscription public key');
  if (authSecret.length !== 16) throw new Error('invalid subscription auth secret');

  const local = crypto.createECDH('prime256v1');
  if (options.ephemeralPrivateKey) local.setPrivateKey(fromB64u(options.ephemeralPrivateKey));
  else local.generateKeys();
  const localPublic = local.getPublicKey();
  const shared = local.computeSecret(clientPublic);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\u0000', 'utf8'),
    clientPublic,
    localPublic,
  ]);
  const ikm = hkdfExpand(hkdfExtract(authSecret, shared), keyInfo, 32);
  const salt = options.salt ? fromB64u(options.salt) : crypto.randomBytes(16);
  if (salt.length !== 16) throw new Error('invalid salt');
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\u0000', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\u0000', 'utf8'), 12);

  const plaintext = Buffer.concat([Buffer.from(String(payload), 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21 + localPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = localPublic.length;
  localPublic.copy(header, 21);
  return Buffer.concat([header, ciphertext]);
}

const PUSH_SERVICE_HOSTS = new Set([
  'web.push.apple.com',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
]);

/**
 * Subscription endpoints are only accepted for known Web Push services.
 * This keeps a signed-in user from turning the server into an SSRF probe
 * against arbitrary internal or third-party HTTPS URLs.
 */
function isAllowedPushEndpoint(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint || ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (PUSH_SERVICE_HOSTS.has(host)) return true;
  return host === 'notify.windows.com' || host.endsWith('.notify.windows.com');
}

function topicForChat(chatId) {
  return b64u(crypto.createHash('sha256').update(`chat:${chatId}`).digest()).slice(0, 32);
}

async function sendPush(subscription, payload, vapid, fetchImpl = fetch) {
  const body = encryptPayload(subscription, typeof payload === 'string' ? payload : JSON.stringify(payload));
  const headers = {
    Authorization: vapidAuthorization(subscription.endpoint, vapid),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: '86400',
    Urgency: 'normal',
  };
  if (payload && payload.chatId !== undefined && payload.chatId !== null) {
    headers.Topic = topicForChat(payload.chatId);
  }
  const response = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers,
    body,
    redirect: 'error',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
  });
  if (!response.ok) {
    const error = new Error(`push endpoint answered ${response.status}`);
    error.status = response.status;
    error.gone = response.status === 404 || response.status === 410;
    throw error;
  }
  return response.status;
}

module.exports = {
  b64u,
  fromB64u,
  generateVapidKeys,
  getVapidKeys,
  vapidAuthorization,
  encryptPayload,
  isAllowedPushEndpoint,
  topicForChat,
  sendPush,
};
