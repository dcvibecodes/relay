// Sign-in, registration and recovery forms: show a busy label while the native
// form submit navigates to the server response.
(function () {
  'use strict';

  function authForm(target) {
    return target && target.closest ? target.closest('.login-card, .auth-card') : null;
  }

  document.addEventListener('submit', function (event) {
    var form = authForm(event.target);
    if (!form) return;
    if (form._relaySubmitting) {
      event.preventDefault();
      return;
    }
    form._relaySubmitting = true;

    var button =
      event.submitter ||
      form.querySelector('button[type="submit"][data-busy-label]') ||
      form.querySelector('button[type="submit"]');
    if (!button) return;

    var label = button.getAttribute('data-busy-label');
    if (label) button.textContent = label;
    button.classList.add('is-busy');
    button.setAttribute('aria-busy', 'true');

    // Let the native submit start serializing before disabling the button.
    window.setTimeout(function () {
      button.disabled = true;
    }, 0);
  });
})();
