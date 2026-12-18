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
      return 'auto';
    }
  }

  function applyThemeLabel() {
    var theme = storedTheme();
    document.querySelectorAll('[data-theme-label]').forEach(function (node) {
      node.textContent = theme;
    });
  }

  function syncThemeChoice(choice) {
    document.querySelectorAll('[data-theme-choice]').forEach(function (button) {
      button.setAttribute('aria-pressed', button.getAttribute('data-theme-choice') === choice ? 'true' : 'false');
    });
  }

  function grow(field) {
    if (!field.offsetParent) return;
    field.style.height = 'auto';
    var border = field.offsetHeight - field.clientHeight;
    var next = Math.min(field.scrollHeight + border, 180);
    field.style.height = next + 'px';
  }

  function setupComposer(field) {
    grow(field);
    field.addEventListener('input', function () {
      grow(field);
    });
    if (!field.closest('.composer-row')) return;
    var form = field.closest('form');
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
        if (row.hidden) {
          row.hidden = false;
          input.focus();
          return;
        }
        input.value = '';
        document.querySelectorAll('.chat-row').forEach(function (chatRow) {
          chatRow.style.display = '';
        });
        row.hidden = true;
        toggle.focus();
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
        if (!panel.hidden && textarea) {
          grow(textarea);
          textarea.focus();
        }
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
    syncThemeChoice(choice);
  }

  function setupTheme() {
    applyThemeLabel();
    syncThemeChoice(storedTheme());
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
      var label = button.querySelector('span');
      var original = label ? label.textContent : '';
      var timer = null;
      button.addEventListener('click', function () {
        var value = button.getAttribute('data-copy') || '';
        var done = function () {
          if (!label) return;
          label.textContent = 'Copied';
          if (timer) window.clearTimeout(timer);
          timer = window.setTimeout(function () {
            label.textContent = original;
          }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(value).then(done, function () {});
        }
      });
    });
  }

  function setupMenus() {
    document.addEventListener('click', function (event) {
      document.querySelectorAll('details.menu[open], details.chat-row-menu[open]').forEach(function (menu) {
        if (!menu.contains(event.target)) menu.removeAttribute('open');
      });
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      document.querySelectorAll('details.menu[open], details.chat-row-menu[open]').forEach(function (menu) {
        menu.removeAttribute('open');
      });
    });
  }

  function setupDeleteConfirm() {
    document.querySelectorAll('[data-delete-form]').forEach(function (form) {
      var trigger = form.querySelector('[data-delete-trigger]');
      var confirm = form.querySelector('[data-delete-confirm]');
      if (!trigger || !confirm) return;
      var timer = null;
      trigger.addEventListener('click', function (event) {
        event.preventDefault();
        trigger.hidden = true;
        confirm.hidden = false;
        confirm.focus();
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          confirm.hidden = true;
          trigger.hidden = false;
        }, 4000);
      });
    });
  }

  function setupChatRename() {
    function cancelRename(shell, form) {
      form.hidden = true;
      shell.classList.remove('is-renaming');
      var more = shell.querySelector('.chat-row-more');
      if (more && typeof more.focus === 'function') more.focus();
    }

    document.querySelectorAll('[data-rename-trigger]').forEach(function (button) {
      button.addEventListener('click', function () {
        var shell = button.closest('.chat-row-shell');
        if (!shell) return;
        var menu = button.closest('details.chat-row-menu');
        if (menu) menu.removeAttribute('open');
        var form = shell.querySelector('.chat-rename-form');
        if (!form) return;
        shell.classList.add('is-renaming');
        form.hidden = false;
        var input = form.querySelector('input[name="title"]');
        if (input) {
          input.focus();
          input.select();
        }
      });
    });

    document.querySelectorAll('.chat-rename-form').forEach(function (form) {
      var shell = form.closest('.chat-row-shell');
      var cancel = form.querySelector('[data-rename-cancel]');
      var input = form.querySelector('input[name="title"]');
      if (!shell) return;
      if (cancel) {
        cancel.addEventListener('click', function () {
          cancelRename(shell, form);
        });
      }
      if (input) {
        input.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancelRename(shell, form);
          }
        });
      }
    });
  }

  function setupRowMenuPosition() {
    document.addEventListener(
      'toggle',
      function (event) {
        var menu = event.target;
        if (!menu || !menu.classList || !menu.classList.contains('chat-row-menu') || !menu.open) return;
        var shell = menu.closest('.chat-row-shell');
        var list = menu.closest('.chat-list');
        if (!shell || !list) return;
        var rowRect = shell.getBoundingClientRect();
        var listRect = list.getBoundingClientRect();
        var spaceBelow = listRect.bottom - rowRect.bottom;
        var spaceAbove = rowRect.top - listRect.top;
        menu.classList.toggle('opens-up', spaceBelow < 92 && spaceAbove > spaceBelow);
      },
      true,
    );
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
    var openMenus = document.querySelectorAll('details.menu[open], details.chat-row-menu[open]');
    if (openMenus.length === 0) return false;
    openMenus.forEach(function (menu) {
      menu.removeAttribute('open');
    });
    return true;
  }

  function closePaste() {
    var panel = document.querySelector('.paste-form');
    if (!panel || panel.hidden) return false;
    panel.hidden = true;
    var toggle = document.querySelector('[data-action="toggle-paste"]');
    if (toggle) toggle.focus();
    return true;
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
    if (toggle && toggle.offsetParent !== null) toggle.focus();
    return true;
  }


  // ---- phone drawer -------------------------------------------------------
  var drawerReturnFocus = null;

  function drawerOpen() {
    var app = document.querySelector('.app');
    return Boolean(app && app.classList.contains('drawer-open'));
  }

  function openDrawer(returnTo) {
    var app = document.querySelector('.app');
    var drawer = document.getElementById('chats-drawer');
    var backdrop = document.querySelector('.drawer-backdrop');
    if (!app || !drawer || drawerOpen()) return;
    drawerReturnFocus = returnTo || document.activeElement;
    app.classList.add('drawer-open');
    document.body.classList.add('drawer-open');
    if (backdrop) backdrop.hidden = false;
    document.querySelectorAll('[data-action="toggle-drawer"]').forEach(function (btn) {
      btn.setAttribute('aria-expanded', 'true');
    });
    // Focus lands inside the drawer, whatever it holds.
    requestAnimationFrame(function () {
      var candidates = drawer.querySelectorAll('input:not([type=hidden]), a, button');
      var target = null;
      for (var i = 0; i < candidates.length; i += 1) {
        if (candidates[i].offsetParent !== null) {
          target = candidates[i];
          break;
        }
      }
      if (!target) {
        drawer.setAttribute('tabindex', '-1');
        target = drawer;
      }
      target.focus({ preventScroll: true });
    });
  }

  function closeDrawer() {
    var app = document.querySelector('.app');
    var backdrop = document.querySelector('.drawer-backdrop');
    if (!app || !drawerOpen()) return;
    app.classList.remove('drawer-open');
    document.body.classList.remove('drawer-open');
    if (backdrop) backdrop.hidden = true;
    document.querySelectorAll('[data-action="toggle-drawer"]').forEach(function (btn) {
      btn.setAttribute('aria-expanded', 'false');
    });
    if (drawerReturnFocus && typeof drawerReturnFocus.focus === 'function') {
      drawerReturnFocus.focus({ preventScroll: true });
    }
    drawerReturnFocus = null;
  }

  function setupDrawer() {
    document.addEventListener('click', function (event) {
      var toggle = event.target.closest('[data-action="toggle-drawer"]');
      if (toggle) {
        event.preventDefault();
        if (drawerOpen()) closeDrawer();
        else openDrawer(toggle);
        return;
      }
      var drawerSearch = event.target.closest('[data-action="open-drawer-search"]');
      if (drawerSearch) {
        event.preventDefault();
        openDrawer(drawerSearch);
        var field = document.getElementById('chat-filter');
        var row = document.querySelector('.filter-row');
        if (row && field) {
          row.hidden = false;
          // After the drawer's own focus pass, so the field wins.
          requestAnimationFrame(function () {
            field.focus({ preventScroll: true });
          });
        }
        return;
      }
      if (event.target.closest('[data-action="close-drawer"]')) {
        event.preventDefault();
        closeDrawer();
        return;
      }
      // Choosing a chat closes the drawer; the link still navigates.
      var row = event.target.closest('#chats-drawer a.chat-row');
      if (row && drawerOpen()) closeDrawer();
    });

    // An edge swipe opens it, and a swipe left on the open drawer closes it.
    // It starts a little inside the edge so the browser's own back gesture keeps
    // the strip that belongs to it.
    var startX = null;
    var startY = null;
    var tracking = false;
    document.addEventListener(
      'touchstart',
      function (event) {
        if (event.touches.length !== 1) return;
        var t = event.touches[0];
        var fromEdge = t.clientX <= 44 && t.clientX >= 12;
        if (!drawerOpen() && fromEdge) {
          startX = t.clientX;
          startY = t.clientY;
          tracking = true;
        } else if (drawerOpen() && t.clientX < 320) {
          startX = t.clientX;
          startY = t.clientY;
          tracking = true;
        }
      },
      { passive: true },
    );
    document.addEventListener(
      'touchend',
      function (event) {
        if (!tracking || startX === null) return;
        var t = event.changedTouches[0];
        var dx = t.clientX - startX;
        var dy = Math.abs(t.clientY - startY);
        tracking = false;
        startX = null;
        if (dy > 60) return;
        if (!drawerOpen() && dx > 40) openDrawer();
        else if (drawerOpen() && dx < -40) closeDrawer();
      },
      { passive: true },
    );
  }

  function setupShortcuts() {
    if (!document.querySelector('.app')) return;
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
          if (input.offsetParent !== null) {
            input.focus();
            input.select();
          } else {
            window.location.href = '/chats#search';
          }
        }
        return;
      }
      if (event.key === 'Escape') {
        // A panel closes first, then search, then Settings backs out to the app.
        if (drawerOpen()) {
          closeDrawer();
          return;
        }
        if (closeOpenPanel()) return;
        if (closePaste()) {
          event.preventDefault();
          return;
        }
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
        var isNewPane = window.location.pathname === '/chats' && topic && topic.offsetParent !== null;
        event.preventDefault();
        if (isNewPane) {
          topic.focus();
        } else {
          window.location.href = '/chats?new=1';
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
    setupDeleteConfirm();
    setupChatRename();
    setupRowMenuPosition();
    setupFocus();
    setupSearchLanding();
    setupShortcuts();
  setupDrawer();
    setupScroll();
  });
})();
