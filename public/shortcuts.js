// Single source of truth for Relay's keyboard shortcuts.
// Loaded by Node (views.js renders the shortcut sheet) and by the browser
// (public/relay.js handles the keys). Keep platform wording in `mac`/`other`.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RelayShortcuts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var groups = [
    {
      title: 'Navigation',
      items: [
        {
          id: 'search',
          mac: '⌘ K',
          other: 'Ctrl K',
          action: 'Search chats',
          match: { key: 'k', mod: true, allowInField: true },
        },
        {
          id: 'shortcuts',
          mac: '?',
          other: '?',
          action: 'Open keyboard shortcuts',
          match: { key: '?', mod: false },
        },
        {
          id: 'toggle-sidebar',
          mac: '⌘ \\',
          other: 'Ctrl \\',
          action: 'Show or hide sidebar',
          match: { key: '\\', code: 'Backslash', mod: true, allowInField: true, desktopOnly: true },
        },
        {
          id: 'toggle-groups',
          mac: 'E',
          other: 'E',
          action: 'Expand or collapse all groups',
          match: { key: 'e', mod: false },
        },
        {
          id: 'prev-tab',
          mac: '←',
          other: '←',
          action: 'Previous tab',
          match: { key: 'ArrowLeft', mod: false, desktopOnly: true },
        },
        {
          id: 'next-tab',
          mac: '→',
          other: '→',
          action: 'Next tab',
          match: { key: 'ArrowRight', mod: false, desktopOnly: true },
        },
        {
          id: 'prev-chat',
          mac: '↑',
          other: '↑',
          action: 'Previous chat or item in sidebar',
          match: { key: 'ArrowUp', mod: false, desktopOnly: true },
        },
        {
          id: 'next-chat',
          mac: '↓',
          other: '↓',
          action: 'Next chat or item in sidebar',
          match: { key: 'ArrowDown', mod: false, desktopOnly: true },
        },
      ],
    },
    {
      title: 'Chat',
      items: [
        {
          id: 'new-chat',
          mac: 'N',
          other: 'N',
          action: 'New chat — choose a group',
          match: { key: 'n', mod: false },
        },
        {
          id: 'new-quick-chat',
          mac: 'Q',
          other: 'Q',
          action: 'New quick chat',
          match: { key: 'q', mod: false },
        },
        {
          id: 'escape',
          mac: 'Esc',
          other: 'Esc',
          action: 'Close menu, search, paste or dialog; back out of Settings',
          match: { key: 'Escape', mod: false, allowInField: true },
        },
      ],
    },
    {
      title: 'Composer',
      items: [
        {
          id: 'send',
          mac: 'Enter',
          other: 'Enter',
          action: 'Send message',
          match: { context: 'composer' },
        },
        {
          id: 'newline',
          mac: 'Shift Enter',
          other: 'Shift Enter',
          action: 'New line in message',
          match: { context: 'composer' },
        },
      ],
    },
  ];

  return { groups: groups };
});
