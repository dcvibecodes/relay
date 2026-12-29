// Long public pages: fade in a floating "Scroll to top" arrow after one screen.
(function () {
  'use strict';
  if (!document._relayLinkPreviewImagesBound) {
    document._relayLinkPreviewImagesBound = true;
    document.addEventListener(
      'error',
      function (event) {
        var image = event.target;
        if (!image || image.tagName !== 'IMG' || !image.matches || !image.matches('img[data-link-preview-image]')) return;
        var media = image.closest ? image.closest('.msg-link-preview-media') : null;
        if (media) media.hidden = true;
      },
      true,
    );
  }
  var button = document.querySelector('[data-to-top]');
  if (!button) return;
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
  function sync() {
    var show = window.scrollY > window.innerHeight;
    button.classList.toggle('is-visible', show);
    button.tabIndex = show ? 0 : -1;
    if (show) button.removeAttribute('aria-hidden');
    else button.setAttribute('aria-hidden', 'true');
  }
  window.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  sync();
  button.addEventListener('click', function () {
    if (reduceMotion && reduceMotion.matches) window.scrollTo(0, 0);
    else window.scrollTo({ top: 0, behavior: 'smooth' });
  });
})();
