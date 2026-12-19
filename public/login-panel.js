// Landing page: Escape closes the sign-in panel. The cross closes it too.
(function () {
  'use strict';
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    var toggle = document.getElementById('login-toggle');
    if (!toggle || !toggle.checked) return;
    toggle.checked = false;
    var opener = document.querySelector('.login-open');
    if (opener) opener.focus();
  });
})();
