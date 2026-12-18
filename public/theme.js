// Applied before first paint so the stored theme never flashes.
(function () {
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
  var stored = null;
  try {
    stored = window.localStorage.getItem('relay-theme');
  } catch (error) {
    stored = null;
  }
  // ?theme=dark|light opens a link in a given theme without changing the stored choice.
  var fromLink = null;
  try {
    fromLink = new URLSearchParams(window.location.search).get('theme');
  } catch (error) {
    fromLink = null;
  }
  if (fromLink === 'light' || fromLink === 'dark') {
    document.documentElement.dataset.theme = fromLink;
    return;
  }
  if (stored === 'system') stored = 'auto';
  if (stored === 'light' || stored === 'dark') {
    document.documentElement.dataset.theme = stored;
  }
})();
