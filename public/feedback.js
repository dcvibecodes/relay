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
  var successCard = document.querySelector('[data-feedback-success]');
  var anotherButton = document.querySelector('[data-feedback-another]');

  function selectedInquiry() {
    var option = typeSelect && typeSelect.options[typeSelect.selectedIndex];
    return option ? option.getAttribute('data-inquiry') || '' : '';
  }

  function show(text, state) {
    if (!status) return;
    status.classList.remove('is-error');
    if (state === 'error') status.classList.add('is-error');
    status.setAttribute('role', state === 'error' ? 'alert' : 'status');
    status.textContent = text;
  }

  function showSuccess() {
    show('', '');
    form.hidden = true;
    if (successCard) {
      successCard.hidden = false;
      successCard.focus();
    }
  }

  function showForm() {
    if (successCard) successCard.hidden = true;
    form.hidden = false;
    var message = form.querySelector('textarea[name="message"]');
    if (message) message.focus();
  }

  if (anotherButton) {
    anotherButton.addEventListener('click', showForm);
  }

  function errorText(code) {
    if (code === 'type') return 'Please choose a feedback type.';
    if (code === 'message') return 'Please enter a message of 5,000 characters or fewer.';
    if (code === 'email') return 'Please enter a valid email address.';
    if (code === 'spam') return 'That message has too many links. Please shorten it and try again.';
    return 'Could not send. Please try again.';
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (sending) return;
    send();
  });

  function send() {
    if (!emailInput || !emailInput.value.trim() || !emailInput.checkValidity()) {
      show('Please enter a valid email address.', 'error');
      if (emailInput) emailInput.focus();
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
              showSuccess();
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
