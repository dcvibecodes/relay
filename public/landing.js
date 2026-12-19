// Landing page: the quiet Invite someone link copies the invite message.
(function () {
  'use strict';
  document.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('[data-copy-invite]') : null;
    if (!button) return;
    event.preventDefault();
    var value = button.getAttribute('data-invite-message') || '';
    var hint = button.querySelector('.invite-click-hint');
    var original = hint ? hint.textContent : '';
    var timer = null;
    function done() {
      if (!hint) return;
      hint.textContent = 'Copied';
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(function () {
        hint.textContent = original;
      }, 1600);
    }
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
  });
})();
