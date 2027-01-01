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
  var typeSelect = form.querySelector('select[name="type"]');
  var emailInput = form.querySelector('input[name="email"]');

  function selectedInquiry() {
    var option = typeSelect && typeSelect.options[typeSelect.selectedIndex];
    return option ? option.getAttribute('data-inquiry') || '' : '';
  }

  function syncEmailRequirement() {
    if (!emailInput) return;
    var required = Boolean(selectedInquiry());
    emailInput.required = required;
    emailInput.setAttribute('aria-required', required ? 'true' : 'false');
    emailInput.placeholder = required ? 'Email (required for plan inquiries)' : 'Email, optional';
  }

  if (typeSelect) typeSelect.addEventListener('change', syncEmailRequirement);
  syncEmailRequirement();

  function show(text, state) {
    if (!status) return;
    status.classList.remove('is-error', 'is-success');
    if (state) status.classList.add('is-' + state);
    status.setAttribute('role', state === 'error' ? 'alert' : 'status');
    status.textContent = text;
  }

  function errorText(code) {
    if (code === 'type') return 'Please choose a feedback type.';
    if (code === 'message') return 'Please enter a message of 5,000 characters or fewer.';
    if (code === 'email') return 'Please enter a valid email address, or leave it blank.';
    if (code === 'spam') return 'That message has too many links. Please shorten it and try again.';
    return 'Could not send. Please try again.';
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (sending) return;
    send();
  });

  function send() {
    if (selectedInquiry() && emailInput && !emailInput.value.trim()) {
      show('Please enter your email so we can reply about this plan.', 'error');
      emailInput.focus();
      return;
    }
    sending = true;
    if (button) {
      button.disabled = true;
      button.textContent = button.getAttribute('data-busy-label') || 'Sending…';
    }
    show('Sending…', '');
    var data = {};
    new FormData(form).forEach(function (value, key) {
      data[key] = value;
    });
    data.source = 'relay';
    var inquiry = selectedInquiry();
    if (inquiry && data.message && data.message.indexOf('[' + inquiry + ']') !== 0) {
      data.message = '[' + inquiry + '] ' + data.message;
    }
    fetch('/api/contact', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(data),
    })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (payload) {
            if (response.ok) {
              form.reset();
              syncEmailRequirement();
              show('Sent. Thank you.', 'success');
              return;
            }
            if (response.status === 429) {
              show('Too many messages. Please try again later.', 'error');
              return;
            }
            show(response.status === 503 ? 'The inbox is busy. Please try again in a moment.' : errorText(payload && payload.error), 'error');
          });
      })
      .catch(function () {
        show('Could not send. Please check your connection and try again.', 'error');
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
