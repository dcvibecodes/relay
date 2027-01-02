'use strict';

const { THEME_COLORS, normalizeTheme } = require('./theme-colors');

// iPhone/iPad keep the exact pre-8.1.1 install snapshot (cream theme colour,
// #1B1815 splash/background) so iOS launch/standalone appearance is untouched.
const IOS_MANIFEST_BACKGROUND = '#1B1815';

// Icons/metadata stay shared; only the chrome colours vary with the resolved
// Relay theme. Both manifest colours matter on Android: theme_color paints the
// installed navigation bar on Chrome 153+, while Chrome 155+ transparent-bar
// edge-to-edge can show background_color behind the gesture bar.
const MANIFEST_BASE = Object.freeze({
  id: '/',
  name: 'Relay',
  short_name: 'Relay',
  description: 'A turn-based chat space where one person and several AI agents take turns.',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait-primary',
  icons: Object.freeze([
    Object.freeze({ src: '/icon-dark-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }),
    Object.freeze({ src: '/icon-dark-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }),
    Object.freeze({ src: '/icon-dark-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
  ]),
});

function isIosManifestRequest(userAgent) {
  const ua = String(userAgent || '');
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua));
}

function manifestFor(theme, options = {}) {
  const key = normalizeTheme(theme);
  if (options && options.ios) {
    return {
      ...MANIFEST_BASE,
      background_color: IOS_MANIFEST_BACKGROUND,
      theme_color: THEME_COLORS.light.chrome,
    };
  }
  return {
    ...MANIFEST_BASE,
    background_color: THEME_COLORS[key].chrome,
    theme_color: THEME_COLORS[key].chrome,
  };
}

module.exports = { MANIFEST_BASE, IOS_MANIFEST_BACKGROUND, isIosManifestRequest, manifestFor };
