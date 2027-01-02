'use strict';

// Single source for Relay's two chrome colours. The browser receives these as
// data attributes on <html> (theme.js uses them for meta theme-color and the
// manifest cookie); /manifest.webmanifest uses the same constants. CSS keeps
// literal --bg values (no build step), and the test suite asserts they match.
const THEME_COLORS = Object.freeze({
  light: Object.freeze({ chrome: '#f5efe6' }),
  dark: Object.freeze({ chrome: '#000000' }),
});
const THEME_COOKIE = 'relay_theme';

function normalizeTheme(value) {
  return String(value || '').trim().toLowerCase() === 'dark' ? 'dark' : 'light';
}

module.exports = { THEME_COLORS, THEME_COOKIE, normalizeTheme };
