'use strict';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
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
      var suppress = false;
      if (chatPath && self.clients && self.clients.matchAll) {
        try {
          var windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          suppress = windows.some(function (client) {
            if (!client.focused) return false;
            try {
              var pathname = new URL(client.url).pathname;
              return pathname === chatPath || (data.kind === 'chat-started' && pathname === '/start');
            } catch (error) {
              return false;
            }
          });
        } catch (error) {
          suppress = false;
        }
      }
      if (suppress) return;
      await self.registration.showNotification(title, {
        body: body,
        tag: tag,
        data: { url: url },
        icon: '/icon-dark-192.png',
        badge: '/icon-dark-32.png',
      });
    })(),
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || '/start';
  var target = new URL(url, self.location.origin).href;
  event.waitUntil(
    (async function () {
      var windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (var i = 0; i < windows.length; i += 1) {
        var client = windows[i];
        try {
          if (new URL(client.url).origin !== self.location.origin) continue;
          await client.focus();
          if (typeof client.navigate === 'function') {
            try {
              await client.navigate(target);
              return;
            } catch (error) {
              /* fall through to opening a window */
            }
          }
          if (client.url !== target) await self.clients.openWindow(target);
          return;
        } catch (error) {
          /* try the next window */
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
