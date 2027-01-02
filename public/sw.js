'use strict';

var SW_VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
var ASSET_CACHE = 'relay-assets-' + SW_VERSION;
var ASSET_PATHS = [
  '/styles.css',
  '/theme.js',
  '/time.js',
  '/shortcuts.js',
  '/fuzzy-search.js',
  '/relay.js',
  '/auth.js',
  '/landing.js',
  '/to-top.js',
  '/login-panel.js',
  '/starter-noscript.css',
  '/relay-icon-dark.svg',
  '/relay-mark.svg',
  '/icon-dark-16.png',
  '/icon-dark-32.png',
  '/icon-dark-180.png',
  '/icon-dark-192.png',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(ASSET_CACHE)
      .then(function (cache) {
        return Promise.allSettled(
          ASSET_PATHS.map(function (path) {
            var url = path + '?v=' + encodeURIComponent(SW_VERSION);
            return cache.add(new Request(url, { credentials: 'same-origin', cache: 'reload' }));
          }),
        );
      })
      .then(function () {
        return self.skipWaiting();
      }),
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (key) {
              return key.indexOf('relay-assets-') === 0 && key !== ASSET_CACHE;
            })
            .map(function (key) {
              return caches.delete(key);
            }),
        );
      })
      .then(function () {
        return self.clients.claim();
      }),
  );
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/api/') === 0 || url.pathname === '/sw.js' || url.pathname === '/manifest.webmanifest') return;
  if (request.mode === 'navigate' || request.destination === 'document') return;
  var isStaticAsset = /\.(?:css|js|svg|png|ico|webp|woff2?)$/i.test(url.pathname);
  if (!isStaticAsset) return;
  event.respondWith(
    caches.match(request).then(function (cached) {
      if (cached) return cached;
      return fetch(request).then(function (response) {
        if (response && response.ok && response.type === 'basic') {
          var copy = response.clone();
          caches.open(ASSET_CACHE).then(function (cache) {
            cache.put(request, copy);
          });
        }
        return response;
      });
    }),
  );
});

var PUSH_CONFIG_DB = 'relay-push';
var PUSH_CONFIG_STORE = 'config';

function readPushConfig() {
  return new Promise(function (resolve) {
    try {
      if (!self.indexedDB) return resolve(null);
      var request = self.indexedDB.open(PUSH_CONFIG_DB, 1);
      request.onupgradeneeded = function () {
        if (!request.result.objectStoreNames.contains(PUSH_CONFIG_STORE)) {
          request.result.createObjectStore(PUSH_CONFIG_STORE);
        }
      };
      request.onsuccess = function () {
        var db = request.result;
        try {
          var tx = db.transaction(PUSH_CONFIG_STORE, 'readonly');
          var get = tx.objectStore(PUSH_CONFIG_STORE).get('config');
          get.onsuccess = function () {
            db.close();
            resolve(get.result || null);
          };
          get.onerror = function () {
            db.close();
            resolve(null);
          };
        } catch (error) {
          db.close();
          resolve(null);
        }
      };
      request.onerror = function () {
        resolve(null);
      };
    } catch (error) {
      resolve(null);
    }
  });
}

function applyPushBadge(value) {
  try {
    if (typeof value !== 'number' || !isFinite(value)) return Promise.resolve();
    var count = Math.max(0, Math.floor(value));
    var nav = self.navigator || {};
    if (count > 0) {
      if (typeof nav.setAppBadge === 'function') return Promise.resolve(nav.setAppBadge(count)).catch(function () {});
    } else if (typeof nav.clearAppBadge === 'function') {
      return Promise.resolve(nav.clearAppBadge()).catch(function () {});
    }
  } catch (error) {
    /* Badging is best-effort and never blocks notifications. */
  }
  return Promise.resolve();
}

function b64uToBytes(value) {
  var padding = '='.repeat((4 - (value.length % 4)) % 4);
  var base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
  var raw = self.atob(base64);
  var output = new Uint8Array(raw.length);
  for (var i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

self.addEventListener('pushsubscriptionchange', function (event) {
  event.waitUntil(
    (async function () {
      var config = await readPushConfig();
      if (!config || !config.enabled || !config.vapidKey) return;
      var subscription = event.newSubscription;
      if (!subscription) {
        subscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: b64uToBytes(config.vapidKey),
        });
      }
      var json = subscription.toJSON ? subscription.toJSON() : {};
      var endpoint = json.endpoint || subscription.endpoint || '';
      var p256dh = (json.keys && json.keys.p256dh) || '';
      var auth = (json.keys && json.keys.auth) || '';
      if (!endpoint || !p256dh || !auth) return;
      await fetch('/settings/notifications', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          csrf: config.csrf || '',
          device_id: config.deviceId || '',
          enabled: true,
          subscription: { endpoint: endpoint, keys: { p256dh: p256dh, auth: auth } },
        }),
      });
    })().catch(function () {
      /* the next app load re-syncs the current subscription */
    }),
  );
});

self.addEventListener('push', function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (error) {
    data = {};
  }
  var title = data.title || 'Relay';
  var body = data.body || '';
  var url = data.url || '/start';
  var chatPath = data.chatId !== undefined && data.chatId !== null ? '/chats/' + data.chatId : '';
  var tag = data.tag || 'relay-chat';
  event.waitUntil(
    (async function () {
      // Apply the owner's server-computed unread count before any banner
      // suppression decision. Unsupported browsers or rejected calls fail
      // silently and never block notification handling.
      await applyPushBadge(data.badge);
      var suppress = Boolean(data.suppress);
      var windows = [];
      if (self.clients && self.clients.matchAll) {
        try {
          windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          if (chatPath && !suppress) {
            suppress = windows.some(function (client) {
              if (!client.focused) return false;
              try {
                return new URL(client.url).pathname === chatPath;
              } catch (error) {
                return false;
              }
            });
          }
        } catch (error) {
          suppress = Boolean(data.suppress);
          windows = [];
        }
      }
      windows.forEach(function (client) {
        try {
          client.postMessage({ type: 'relay-push', chatId: data.chatId ?? null, messageId: data.messageId ?? null, url: url });
        } catch (error) {
          /* ignore closed clients */
        }
      });
      if (suppress) return;
      await self.registration.showNotification(title, {
        body: body,
        tag: tag,
        data: { url: url, chatId: data.chatId ?? null, messageId: data.messageId ?? null },
        icon: '/icon-dark-192.png',
        badge: '/icon-dark-32.png',
      });
    })(),
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var data = event.notification.data || {};
  var url = data.url || '/start';
  var target = new URL(url, self.location.origin);
  var targetHref = target.href;
  var pathMatch = /^\/chats\/(\d+)$/.exec(target.pathname);
  var chatId = data.chatId ?? (pathMatch ? Number(pathMatch[1]) : null);
  var messageId = data.messageId ?? (target.searchParams.get('notify') ? Number(target.searchParams.get('notify')) : null);
  var openMessage = { type: 'relay-push', url: url, chatId: chatId, messageId: messageId, open: true };
  event.waitUntil(
    (async function () {
      var windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (var i = 0; i < windows.length; i += 1) {
        var client = windows[i];
        try {
          var clientUrl = new URL(client.url);
          if (clientUrl.origin !== self.location.origin) continue;
          await client.focus();
          try {
            client.postMessage(openMessage);
          } catch (error) {
            /* ignore closed clients */
          }
          if (clientUrl.pathname === target.pathname && !clientUrl.search) return;
          if (typeof client.navigate === 'function') {
            try {
              await client.navigate(targetHref);
              return;
            } catch (error) {
              /* fall through to opening a window */
            }
          }
          if (client.url !== targetHref) await self.clients.openWindow(targetHref);
          return;
        } catch (error) {
          /* try the next window */
        }
      }
      await self.clients.openWindow(targetHref);
    })(),
  );
});
