// Landing page: Sign in opens the panel; the cross and Escape close it. Focus
// moves into the form when it opens and returns to Sign in when it closes.
(function () {
  'use strict';
  var toggle = document.getElementById('login-toggle');
  if (!toggle) return;
  var card = document.querySelector('.login-card');
  var backdrop = document.querySelector('.login-backdrop');
  var openers = Array.prototype.slice.call(document.querySelectorAll('.login-open'));
  var opener = openers[0] || null;

  function focusField() {
    if (!card) return;
    var field = card.querySelector('input[name="username"]');
    if (field) field.focus({ preventScroll: true });
  }

  function focusOpener() {
    if (opener) opener.focus({ preventScroll: true });
  }

  function setLock(open) {
    document.documentElement.classList.toggle('login-open-lock', Boolean(open));
  }

  function syncFocus(open) {
    setLock(open);
    if (open) focusField();
    else focusOpener();
  }

  toggle.addEventListener('change', function () {
    syncFocus(toggle.checked);
  });

  openers.forEach(function (control) {
    control.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!toggle.checked) toggle.click();
    });
  });

  if (backdrop) {
    backdrop.addEventListener('pointerdown', function (event) {
      event.preventDefault();
    });
  }

  document.addEventListener('keydown', function (event) {
    if (!toggle.checked) return;
    if (event.key === 'Escape') {
      toggle.checked = false;
      syncFocus(false);
      return;
    }
    if (event.key !== 'Tab' || !card) return;
    var items = Array.prototype.filter.call(
      card.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])'),
      function (item) { return !item.hidden; },
    );
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    var active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !card.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !card.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  });

  if (toggle.checked) {
    setLock(true);
    focusField();
  }
})();
