// Applied before first paint so the stored theme never flashes.
(function () {
  try {
    var platform = String(
      (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '',
    );
    document.documentElement.dataset.platform = /Mac|iPhone|iPad|iPod/i.test(platform) ? 'mac' : 'other';
    var agent = String(navigator.userAgent || '');
    if (/iPhone|iPad|iPod/i.test(agent) || (/Macintosh/i.test(agent) && /Mobile/i.test(agent))) {
      document.documentElement.dataset.ios = 'true';
    }
  } catch (error) {
    document.documentElement.dataset.platform = 'other';
  }
  // Remember the visual viewport before any keyboard opens. On iOS the layout
  // viewport may also shrink with the keyboard, so a later innerHeight gap is
  // not reliable; this early baseline is captured before autofocus can open it.
  try {
    var initialVv = window.visualViewport;
    window.__relayInitialViewportHeight = initialVv ? initialVv.height : window.innerHeight;
    document.addEventListener(
      'focusin',
      function () {
        if (window.__relayInitialFocusHeight != null) return;
        var focusVv = window.visualViewport;
        window.__relayInitialFocusHeight = focusVv ? focusVv.height : window.innerHeight;
      },
      { capture: true, once: true },
    );
  } catch (error) {
    /* optional keyboard baseline */
  }
  // iOS Home Screen / standalone PWAs can report 100dvh shorter than the real
  // screen; expose a root flag so CSS can pin the shell to 100lvh instead.
  try {
    var standalone =
      Boolean(window.navigator && window.navigator.standalone) ||
      Boolean(
        window.matchMedia &&
          (window.matchMedia('(display-mode: standalone)').matches ||
            window.matchMedia('(display-mode: fullscreen)').matches),
      );
    if (standalone) document.documentElement.dataset.standalone = 'true';
  } catch (error) {
    /* optional standalone detection */
  }
  // Device-local desktop sidebar preferences. Mobile CSS ignores both.
  try {
    var sidebarWidth = Number(window.localStorage.getItem('relay-sidebar-width') || 0);
    if (Number.isFinite(sidebarWidth) && sidebarWidth > 320) {
      sidebarWidth = Math.min(416, Math.round(sidebarWidth));
      document.documentElement.style.setProperty('--sidebar-width', sidebarWidth + 'px');
    }
    if (window.localStorage.getItem('relay-sidebar-hidden') === '1') {
      document.documentElement.dataset.sidebarHidden = '1';
    }
  } catch (error) {
    /* private mode: defaults */
  }
  // App skeleton: show before first paint until relay.js finishes setup.
  // If relay.js is still downloading, keep the skeleton: never expose an
  // unhydrated app with dead buttons. Reveal early only when the script failed.
  if (document.documentElement.hasAttribute('data-app-skeleton')) {
    document.documentElement.classList.add('relay-loading');
    window.__relayReady = false;
    window.__relayScriptLoaded = false;
    window.__relayScriptFailed = false;
    var revealFallback = function () {
      if (!window.__relayReady) document.documentElement.classList.remove('relay-loading');
    };
    window.addEventListener(
      'error',
      function (event) {
        var target = event && event.target;
        var isRelayScript =
          (target && target.tagName === 'SCRIPT' && /\/relay\.js(?:\?|$)/.test(target.src || '')) ||
          (event && typeof event.filename === 'string' && /\/relay\.js(?:\?|$)/.test(event.filename));
        if (isRelayScript) {
          window.__relayScriptFailed = true;
          window.setTimeout(revealFallback, 0);
        }
      },
      true,
    );
    window.addEventListener('DOMContentLoaded', function () {
      window.setTimeout(function () {
        if (!window.__relayReady && (window.__relayScriptFailed || !window.__relayScriptLoaded)) revealFallback();
      }, 2500);
    });
    window.setTimeout(function () {
      if (!window.__relayReady && window.__relayScriptFailed) revealFallback();
    }, 7000);
    window.setTimeout(function () {
      if (!window.__relayReady && !window.__relayScriptLoaded) revealFallback();
    }, 25000);
  }
  // In-app text size step (0 = default 14px, 5 = 19px). Applied before first paint.
  try {
    var textStep = Number(window.localStorage.getItem('relay-text-size') || 0);
    if (Number.isFinite(textStep) && textStep > 0) {
      textStep = Math.min(5, Math.round(textStep));
      document.documentElement.dataset.textSize = String(textStep);
    }
  } catch (error) {
    /* private mode: default text size */
  }
  var root = document.documentElement;
  var stored = null;
  try {
    stored = window.localStorage.getItem('relay-theme');
  } catch (error) {
    stored = null;
  }
  function resolvedTheme(darkSystem) {
    var explicit = root.dataset.theme;
    if (explicit === 'light' || explicit === 'dark') return explicit;
    return darkSystem ? 'dark' : 'light';
  }
  function syncThemeColorMeta(dark, color) {
    var metas = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('meta[name="theme-color"]') : [];
    if (metas && metas.length) {
      for (var index = 0; index < metas.length; index++) {
        var item = metas[index];
        if (metas.length === 1) {
          item.setAttribute('content', color);
          continue;
        }
        var itemDark = item.getAttribute('data-theme-color') === 'dark';
        if (itemDark === dark) {
          item.setAttribute('content', color);
          item.removeAttribute('media');
        } else {
          item.setAttribute('media', 'not all');
        }
      }
      return;
    }
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && color) meta.setAttribute('content', color);
  }
  function syncManifestThemeLink(theme) {
    var link = document.querySelector ? document.querySelector('link[rel="manifest"]') : null;
    if (!link) return;
    var versionNode = document.querySelector('meta[name="relay-asset-version"]');
    var version = versionNode ? versionNode.getAttribute('content') || '' : '';
    var href = '/manifest.webmanifest?theme=' + encodeURIComponent(theme) + (version ? '&v=' + encodeURIComponent(version) : '');
    if (link.getAttribute('href') !== href) link.setAttribute('href', href);
  }
  function syncThemeColor() {
    var darkSystem = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var theme = resolvedTheme(darkSystem);
    var dark = theme === 'dark';
    var color = root.getAttribute(dark ? 'data-theme-dark-color' : 'data-theme-light-color');
    syncThemeColorMeta(dark, color);
    syncManifestThemeLink(theme);
    try {
      var cookieName = root.getAttribute('data-theme-cookie') || 'relay_theme';
      var secure = window.location && window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie =
        cookieName + '=' + theme + '; Path=/; Max-Age=31536000; SameSite=Lax' + secure;
    } catch (error) {
      /* cookie unavailable: the meta colour still follows the theme */
    }
    return theme;
  }
  window.relaySyncThemeColor = syncThemeColor;
  // ?theme=dark|light opens a link in a given theme without changing the stored choice.
  var fromLink = null;
  try {
    fromLink = new URLSearchParams(window.location.search).get('theme');
  } catch (error) {
    fromLink = null;
  }
  if (fromLink === 'light' || fromLink === 'dark') {
    root.dataset.theme = fromLink;
    syncThemeColor();
    return;
  }
  if (stored === 'system') stored = 'auto';
  if (stored === 'light' || stored === 'dark') {
    root.dataset.theme = stored;
  }
  syncThemeColor();
  try {
    var darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
    if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', syncThemeColor);
  } catch (error) {
    /* optional system-theme listener */
  }
})();
