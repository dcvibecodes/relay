// Landing page: Invite someone reveals the invite card; the card's copy icon copies it.
(function () {
  'use strict';
  function closeInvites() {
    document.querySelectorAll('details.landing-invite[open]').forEach(function (details) {
      details.removeAttribute('open');
    });
  }
  document.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('[data-copy-invite]') : null;
    if (button) {
      event.preventDefault();
      var value = button.getAttribute('data-invite-message') || '';
      var done = function () {
        button.classList.add('is-copied');
        button.setAttribute('title', 'Copied');
        button.setAttribute('aria-label', 'Copied');
        if (button.relayCopyTimer) window.clearTimeout(button.relayCopyTimer);
        button.relayCopyTimer = window.setTimeout(function () {
          button.classList.remove('is-copied');
          button.setAttribute('title', 'Copy invite');
          button.setAttribute('aria-label', 'Copy invite');
          button.relayCopyTimer = null;
        }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(done, function () {});
        return;
      }
      var area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', '');
      area.className = 'copy-fallback';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
        done();
      } catch (error) {
        /* clipboard unavailable */
      }
      document.body.removeChild(area);
      return;
    }
    if (!event.target || !event.target.closest || !event.target.closest('details.landing-invite')) closeInvites();
  });
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') closeInvites();
  });
})();
