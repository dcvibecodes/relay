'use strict';

const { THEME_COLORS, normalizeTheme } = require('./theme-colors');

// iPhone/iPad keep the exact pre-8.1.1 install snapshot (cream theme colour,
// #1B1815 splash/background) so iOS launch/standalone appearance is untouched.
const IOS_MANIFEST_BACKGROUND = '#1B1815';

// Icons/metadata stay shared; only the chrome colours vary with the resolved
// Relay theme. Both manifest colours matter on Android: theme_color paints the
// installed navigation bar on Chrome 153+, while Chrome 155+ transparent-bar
// edge-to-edge can show background_color behind the gesture bar. Android
// Chrome fetches the manifest without cookies, so the page links a
// theme-specific manifest URL (?theme=light|dark); a cookie (when a client
// sends it) or a colour-scheme client hint remain non-required fallbacks.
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

function themeChoice(value) {
  const cleaned = String(value || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
  return cleaned === 'light' || cleaned === 'dark' ? cleaned : null;
}

function resolveManifestTheme(signals = {}) {
  return (
    themeChoice(signals.queryTheme) ||
    themeChoice(signals.cookieTheme) ||
    themeChoice(signals.colorSchemeHint) ||
    'light'
  );
}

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

module.exports = {
  MANIFEST_BASE,
  IOS_MANIFEST_BACKGROUND,
  themeChoice,
  resolveManifestTheme,
  isIosManifestRequest,
  manifestFor,
};
