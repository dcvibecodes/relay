// Applied before first paint so the stored theme never flashes.
(function () {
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
