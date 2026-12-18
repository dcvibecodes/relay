// The whole client: auto-growing composer, chat filter, the paste panel,
// the theme switch and a copy button. Every action also works without JS,
// except the filter and the two toggles, which only hide things.
(function () {
  'use strict';

  var THEME_ORDER = ['auto', 'light', 'dark'];

  function storedTheme() {
    try {
      var stored = window.localStorage.getItem('relay-theme');
      if (stored === 'system') stored = 'auto';
      return stored || 'auto';
    } catch (error) {
      return 'system';
    }
  }

  function applyThemeLabel() {
    var theme = storedTheme();
    document.querySelectorAll('[data-theme-label]').forEach(function (node) {
      node.textContent = theme;
    });
  }

  function grow(field) {
    field.style.height = 'auto';
    var next = Math.min(field.scrollHeight, 180);
    field.style.height = (next > 44 ? next : 40) + 'px';
  }

  function setupComposer(field) {
    grow(field);
    field.addEventListener('input', function () {
      grow(field);
    });
    var form = field.closest('.composer-row');
    if (!form) return;
    field.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (field.value.trim() !== '') form.requestSubmit();
      }
    });
  }

  function setupFilter() {
    var row = document.querySelector('.filter-row');
    var input = document.getElementById('chat-filter');
    var toggle = document.querySelector('[data-action="toggle-filter"]');
    if (!row || !input) return;

    if (toggle) {
      toggle.addEventListener('click', function () {
        row.hidden = !row.hidden;
        if (!row.hidden) input.focus();
      });
    }

    input.addEventListener('input', function () {
      var needle = input.value.trim().toLowerCase();
      document.querySelectorAll('.chat-row').forEach(function (chatRow) {
        var haystack = chatRow.textContent.toLowerCase();
        chatRow.style.display = needle === '' || haystack.indexOf(needle) !== -1 ? '' : 'none';
      });
    });
  }

  function setupPaste() {
    var panel = document.querySelector('.paste-form');
    if (!panel) return;
    var textarea = panel.querySelector('textarea');

    document.querySelectorAll('[data-action="toggle-paste"]').forEach(function (button) {
      button.addEventListener('click', function () {
        panel.hidden = !panel.hidden;
        if (!panel.hidden && textarea) textarea.focus();
      });
    });

    var cancel = panel.querySelector('[data-action="cancel-paste"]');
    if (cancel) {
      cancel.addEventListener('click', function () {
        panel.hidden = true;
      });
    }
  }

  function applyTheme(choice) {
    try {
      if (choice === 'auto') window.localStorage.removeItem('relay-theme');
      else window.localStorage.setItem('relay-theme', choice);
    } catch (error) {
      /* private mode: the choice just does not persist */
    }
    if (choice === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = choice;
    applyThemeLabel();
    document.querySelectorAll('[data-theme-choice]').forEach(function (button) {
      button.setAttribute('aria-pressed', button.getAttribute('data-theme-choice') === choice ? 'true' : 'false');
    });
  }

  function setupTheme() {
    applyThemeLabel();
    document.querySelectorAll('[data-theme-choice]').forEach(function (button) {
      button.addEventListener('click', function () {
        applyTheme(button.getAttribute('data-theme-choice'));
      });
    });
    document.querySelectorAll('[data-action="toggle-theme"]').forEach(function (button) {
      button.addEventListener('click', function () {
        var next = THEME_ORDER[(THEME_ORDER.indexOf(storedTheme()) + 1) % THEME_ORDER.length];
        applyTheme(next);
      });
    });
  }

  function setupCopy() {
    document.querySelectorAll('[data-copy]').forEach(function (button) {
      button.addEventListener('click', function () {
        var value = button.getAttribute('data-copy') || '';
        var label = button.querySelector('span');
        var done = function () {
          if (label) {
            label.textContent = 'Copied';
            window.setTimeout(function () {
              label.textContent = 'Copy';
            }, 1600);
          }
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(value).then(done, function () {});
        }
      });
    });
  }

  function setupMenus() {
    document.addEventListener('click', function (event) {
      document.querySelectorAll('details.menu[open]').forEach(function (menu) {
        if (!menu.contains(event.target)) menu.removeAttribute('open');
      });
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      document.querySelectorAll('details.menu[open]').forEach(function (menu) {
        menu.removeAttribute('open');
      });
    });
  }

  function setupFocus() {
    document.querySelectorAll('[data-action="focus-topic"]').forEach(function (button) {
      button.addEventListener('click', function () {
        var field = document.querySelector('.composer-input');
        if (field) field.focus();
      });
    });
  }

  function setupSearchLanding() {
    if (window.location.hash !== '#search') return;
    var row = document.querySelector('.filter-row');
    var input = document.getElementById('chat-filter');
    if (!row || !input) return;
    row.hidden = false;
    input.focus();
  }

  function typingInField(target) {
    if (!target) return false;
    var tag = (target.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
  }

  function closeOpenPanel() {
    var openMenu = document.querySelector('details.menu[open]');
    if (openMenu) {
      openMenu.removeAttribute('open');
      return true;
    }
    return false;
  }

  function closeSearch() {
    var row = document.querySelector('.filter-row');
    var input = document.getElementById('chat-filter');
    if (!row || row.hidden) return false;
    row.hidden = true;
    if (input) input.value = '';
    document.querySelectorAll('.chat-row').forEach(function (chatRow) {
      chatRow.style.display = '';
    });
    var toggle = document.querySelector('[data-action="toggle-filter"]');
    if (toggle) toggle.focus();
    return true;
  }

  function setupShortcuts() {
    document.addEventListener('keydown', function (event) {
      if (event.defaultPrevented || event.isComposing) return;
      var key = String(event.key || '').toLowerCase();
      var commandK = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 'k';
      if (commandK) {
        event.preventDefault();
        var row = document.querySelector('.filter-row');
        var input = document.getElementById('chat-filter');
        if (row && input) {
          row.hidden = false;
          input.focus();
          input.select();
        }
        return;
      }
      if (event.key === 'Escape') {
        // A panel closes first, then search, then Settings backs out to the app.
        if (closeOpenPanel()) return;
        if (closeSearch()) {
          event.preventDefault();
          return;
        }
        if (window.location.pathname === '/settings') {
          event.preventDefault();
          window.location.href = '/chats';
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (typingInField(event.target) || typingInField(document.activeElement)) return;
      if (key === 'n') {
        var topic = document.querySelector('.composer-input');
        if (topic && window.location.pathname === '/chats') {
          event.preventDefault();
          topic.focus();
        } else if (!topic) {
          event.preventDefault();
          window.location.href = '/chats';
        }
      }
    });
  }

  function setupScroll() {
    var thread = document.querySelector('.thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
  }

  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('.composer-input').forEach(setupComposer);
    setupFilter();
    setupPaste();
    setupTheme();
    setupCopy();
    setupMenus();
    setupFocus();
    setupSearchLanding();
    setupShortcuts();
    setupScroll();
  });
})();
