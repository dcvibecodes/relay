// Private feedback form: JSON POST to /api/contact. Loaded as an external
// same-origin script so the page's script-src 'self' CSP allows it.
(function () {
  'use strict';
  var form = document.getElementById('feedback-form');
  if (!form) return;
  var status = document.getElementById('feedback-status');
  var button = form.querySelector('button[type="submit"]');
  var label = button ? button.textContent : 'Send feedback';
  var sending = false;

  function show(text) {
    if (status) status.textContent = text;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (sending) return;
    send();
  });

  function send() {
    sending = true;
    if (button) {
      button.disabled = true;
      button.textContent = button.getAttribute('data-busy-label') || 'Sending…';
    }
    show('Sending…');
    var data = {};
    new FormData(form).forEach(function (value, key) {
      data[key] = value;
    });
    data.source = 'relay';
    fetch('/api/contact', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(data),
    })
      .then(function (response) {
        if (response.ok) {
          form.reset();
          show('Sent. Thank you.');
          return;
        }
        show(response.status === 429 ? 'Too many messages. Please try again later.' : 'Could not send. Please try again.');
      })
      .catch(function () {
        show('Could not send. Please try again.');
      })
      .finally(function () {
        sending = false;
        if (button) {
          button.disabled = false;
          button.textContent = label;
        }
      });
  }
})();
