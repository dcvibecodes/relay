// The whole client: layered navigation and live updates over the
// server-rendered app, plus auto-growing composer, chat filter, the paste
// panel, the theme switch and copy buttons. Every action also still works
// without JS through the normal links and forms.
(function () {
  'use strict';

  var THEME_ORDER = ['auto', 'light', 'dark'];
  var CLIENT_ID = (function () {
    try {
      var existing = window.sessionStorage.getItem('relay-client');
      if (existing) return existing;
      var fresh =
        window.crypto && typeof window.crypto.randomUUID === 'function'
          ? window.crypto.randomUUID()
          : 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2);
      window.sessionStorage.setItem('relay-client', fresh);
      return fresh;
    } catch (error) {
      return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    }
  })();

  var liveState = {
    sse: null,
    connectedOnce: false,
    timer: null,
    loading: false,
    pending: false,
  };
  var LIVE_RETRY_MS = 2000;
  var LIVE_POLL_MS = 30000;
  var globalsReady = false;
  var shareSheetOpen = false;
  var shareSheetKeepOpen = false;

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
    var list = document.querySelector('.chat-list');
    var noMatch = document.getElementById('chat-filter-empty');
    if (!row || !input) return;

    var shells = Array.prototype.slice.call(document.querySelectorAll('.chat-row-shell'));
    var records = shells.map(function (shell, index) {
      var title = shell.querySelector('.chat-title');
      var preview = shell.querySelector('.chat-preview');
      return {
        shell: shell,
        index: index,
        title: title ? title.textContent : '',
        notes: preview ? preview.textContent : '',
      };
    });

    function restoreAll() {
      records.forEach(function (record) {
        record.shell.style.display = '';
      });
      if (list) {
        records
          .slice()
          .sort(function (a, b) {
            return a.index - b.index;
          })
          .forEach(function (record) {
            list.appendChild(record.shell);
          });
      }
      if (noMatch) noMatch.hidden = true;
    }

    function applyFilter() {
      var query = input.value.trim();
      if (!query) {
        restoreAll();
        return;
      }
      if (!records.length) {
        if (noMatch) noMatch.hidden = true;
        return;
      }
      var ranked = [];
      if (window.RelayFuzzy && typeof window.RelayFuzzy.rank === 'function') {
        ranked = window.RelayFuzzy.rank(records, query, {
          tieBreak: function (a, b) {
            return a.index - b.index;
          },
        });
      } else {
        var needle = query.toLowerCase();
        ranked = records
          .filter(function (record) {
            return (record.title + ' ' + record.notes).toLowerCase().indexOf(needle) !== -1;
          })
          .map(function (record) {
            return { reminder: record, score: 1 };
          });
      }
      records.forEach(function (record) {
        record.shell.style.display = 'none';
      });
      ranked.forEach(function (entry) {
        var record = entry.reminder;
        record.shell.style.display = '';
        if (list) list.appendChild(record.shell);
      });
      if (noMatch) noMatch.hidden = ranked.length > 0;
    }

    if (toggle) {
      toggle.addEventListener('click', function () {
        if (row.hidden) {
          row.hidden = false;
          input.focus();
          return;
        }
        input.value = '';
        applyFilter();
        row.hidden = true;
        toggle.focus();
      });
    }

    input.addEventListener('input', applyFilter);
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

  function closeShareDeleteDialog(restoreFocus) {
    var modal = document.querySelector('[data-share-delete-modal]');
    if (!modal || modal.hidden) return false;
    var trigger = modal._relayTrigger;
    modal.hidden = true;
    modal._relayForm = null;
    modal._relayTrigger = null;
    document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && typeof trigger.focus === 'function') {
      trigger.focus({ preventScroll: true });
    }
    return true;
  }

  function setupDeleteConfirm() {
    var modal = document.querySelector('[data-share-delete-modal]');
    if (modal) {
      var cancelButton = modal.querySelector('[data-share-delete-cancel]');
      var confirmButton = modal.querySelector('[data-share-delete-confirm]');
      if (cancelButton) {
        cancelButton.addEventListener('click', function () {
          closeShareDeleteDialog(true);
        });
      }
      if (confirmButton) {
        confirmButton.addEventListener('click', function () {
          var form = modal._relayForm;
          modal.hidden = true;
          modal._relayForm = null;
          modal._relayTrigger = null;
          document.body.classList.remove('modal-open');
          if (form) {
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.submit();
          }
        });
      }
      modal.addEventListener('click', function (event) {
        if (event.target === modal) closeShareDeleteDialog(true);
      });
    }

    document.querySelectorAll('[data-delete-form]').forEach(function (form) {
      var trigger = form.querySelector('[data-delete-trigger]');
      var confirm = form.querySelector('[data-delete-confirm]');
      if (!trigger || !confirm) return;
      var timer = null;
      trigger.addEventListener('click', function (event) {
        event.preventDefault();
        if (form.getAttribute('data-shared') === 'true' && modal) {
          modal._relayForm = form;
          modal._relayTrigger = trigger;
          modal.hidden = false;
          document.body.classList.add('modal-open');
          var modalConfirm = modal.querySelector('[data-share-delete-confirm]');
          if (modalConfirm) modalConfirm.focus({ preventScroll: true });
          return;
        }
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
    if (input) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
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

  function syncShareSheet() {
    var sheet = document.querySelector('.share-bar');
    if (!sheet) {
      shareSheetOpen = false;
      document.body.classList.remove('share-sheet-open');
      return;
    }
    var backdrop = document.querySelector('.share-sheet-backdrop');
    var trigger = document.querySelector('[data-action="open-share-sheet"]');
    if (shareSheetOpen) {
      sheet.classList.add('is-open');
      sheet.removeAttribute('inert');
      sheet.removeAttribute('aria-hidden');
      if (backdrop) backdrop.hidden = false;
      document.body.classList.add('share-sheet-open');
      if (trigger) trigger.setAttribute('aria-expanded', 'true');
    } else {
      sheet.classList.remove('is-open');
      sheet.setAttribute('inert', '');
      sheet.setAttribute('aria-hidden', 'true');
      if (backdrop) backdrop.hidden = true;
      document.body.classList.remove('share-sheet-open');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    }
  }

  function openShareSheet() {
    shareSheetOpen = true;
    syncShareSheet();
    var close = document.querySelector('.share-sheet-close');
    if (close) close.focus({ preventScroll: true });
  }

  function closeShareSheet(restoreFocus) {
    if (!shareSheetOpen) return;
    shareSheetOpen = false;
    syncShareSheet();
    if (restoreFocus) {
      var trigger = document.querySelector('[data-action="open-share-sheet"]');
      if (trigger) trigger.focus({ preventScroll: true });
    }
  }

  function setupShareSheet() {
    document.addEventListener('click', function (event) {
      var open = event.target.closest && event.target.closest('[data-action="open-share-sheet"]');
      if (open) {
        event.preventDefault();
        openShareSheet();
        return;
      }
      var close = event.target.closest && event.target.closest('[data-action="close-share-sheet"]');
      if (close) {
        event.preventDefault();
        closeShareSheet(true);
      }
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || !shareSheetOpen) return;
      event.preventDefault();
      closeShareSheet(true);
    });
    window.addEventListener('resize', function () {
      syncShareSheet();
    });
    syncShareSheet();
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
      var row = event.target.closest('#chats-drawer a.chat-row');
      if (row && drawerOpen()) closeDrawer();
    });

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

  // ---- layered navigation, live refresh ----------------------------------

  function navigateTo(url) {
    var target = new URL(url, location.href);
    loadWithStatus(target.href, { history: 'push' }).catch(function () {
      window.location.href = target.href;
    });
  }

  function fieldSelector(field) {
    if (field.closest('.paste-form')) return '.paste-form .composer-input';
    if (field.id === 'topic') return '#topic';
    return '.composer-row .composer-input';
  }

  function captureDraft() {
    var fields = [];
    document.querySelectorAll('.composer-input').forEach(function (field) {
      fields.push({
        selector: fieldSelector(field),
        value: field.value,
        focused: field === document.activeElement,
        start: typeof field.selectionStart === 'number' ? field.selectionStart : null,
        end: typeof field.selectionEnd === 'number' ? field.selectionEnd : null,
      });
    });
    var paste = document.querySelector('.paste-form');
    return { fields: fields, pasteOpen: Boolean(paste && !paste.hidden) };
  }

  function restoreDraft(draft) {
    draft.fields.forEach(function (item) {
      var field = document.querySelector(item.selector);
      if (field) field.value = item.value;
    });
    if (draft.pasteOpen) {
      var paste = document.querySelector('.paste-form');
      if (paste) paste.hidden = false;
    }
  }

  function restoreFocus(draft) {
    for (var i = 0; i < draft.fields.length; i += 1) {
      var item = draft.fields[i];
      if (!item.focused) continue;
      var field = document.querySelector(item.selector);
      if (!field) return;
      field.focus({ preventScroll: true });
      if (item.start !== null && typeof field.setSelectionRange === 'function') {
        try {
          field.setSelectionRange(item.start, item.end);
        } catch (error) {
          /* not a text control */
        }
      }
      return;
    }
  }

  function initAppDom() {
    document.querySelectorAll('.composer-input').forEach(setupComposer);
    setupFilter();
    setupPaste();
    setupTheme();
    setupCopy();
    setupDeleteConfirm();
    setupChatRename();
    setupFocus();
    setupSearchLanding();
    syncShareSheet();
    if (typeof window.relayLocalizeTimes === 'function') window.relayLocalizeTimes();
  }

  function finishLoading() {
    liveState.loading = false;
    if (liveState.pending) {
      liveState.pending = false;
      scheduleLiveRefresh(60);
    }
  }

  function updateHistory(finalUrl, mode) {
    if (!mode || mode === 'none') return;
    var dest = finalUrl.pathname + finalUrl.search + finalUrl.hash;
    try {
      if (mode === 'push') history.pushState({}, '', dest);
      else history.replaceState({}, '', dest);
    } catch (error) {
      /* history may be unavailable in a sandbox */
    }
  }

  function swapPage(doc, finalUrl, opts) {
    var oldApp = document.querySelector('.app');
    var newApp = doc.querySelector('.app');
    if (!oldApp || !newApp) {
      window.location.href = finalUrl.href;
      return;
    }
    var draft = opts.preserveDraft ? captureDraft() : null;
    var oldThread = document.querySelector('.thread');
    var oldScroll = oldThread
      ? {
          path: location.pathname,
          top: oldThread.scrollTop,
          nearBottom: oldThread.scrollHeight - oldThread.scrollTop - oldThread.clientHeight < 80,
        }
      : null;
    var keepShareSheet = shareSheetKeepOpen;
    shareSheetKeepOpen = false;
    document.body.className = doc.body.className;
    oldApp.replaceWith(document.importNode(newApp, true));
    document.title = doc.title;
    shareSheetOpen = keepShareSheet;
    if (draft) restoreDraft(draft);
    initAppDom();
    if (wasDrawerOpen) {
      var newFilter = document.getElementById('chat-filter');
      if (newFilter && filterValue.trim() !== '') {
        newFilter.value = filterValue;
        newFilter.dispatchEvent(new Event('input', { bubbles: true }));
      }
      openDrawer();
      var newList =
        document.querySelector('[data-chat-panel]:not([hidden]) .chat-list') ||
        document.querySelector('.chat-list');
      if (newList) newList.scrollTop = drawerScroll;
    }
    var newThread = document.querySelector('.thread');
    if (newThread) {
      if (opts.preserveScroll && oldScroll && oldScroll.path === finalUrl.pathname) {
        newThread.scrollTop = oldScroll.nearBottom ? newThread.scrollHeight : oldScroll.top;
      } else if (opts.scrollBottom || !opts.preserveScroll) {
        newThread.scrollTop = newThread.scrollHeight;
      }
    }
    if (draft) {
      restoreFocus(draft);
    } else if (window.location.hash !== '#search') {
      var auto = document.querySelector('.app [autofocus]');
      if (auto) auto.focus({ preventScroll: true });
    }
    updateHistory(finalUrl, opts.history);
  }

  async function loadPage(url, opts = {}) {
    var target = new URL(url, location.href);
    var response = await fetch(target.href, {
      credentials: 'same-origin',
      redirect: 'follow',
      headers: { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID },
    });
    var html = await response.text();
    var finalUrl = new URL(response.url || target.href, location.href);
    if (!finalUrl.hash && target.pathname === finalUrl.pathname && target.search === finalUrl.search) {
      finalUrl.hash = target.hash;
    }
    var doc = new DOMParser().parseFromString(html, 'text/html');
    if (!doc.querySelector('.app') || !document.querySelector('.app')) {
      window.location.href = finalUrl.href;
      return;
    }
    swapPage(doc, finalUrl, opts || {});
  }

  async function loadWithStatus(url, opts = {}) {
    liveState.loading = true;
    try {
      await loadPage(url, opts);
    } finally {
      finishLoading();
    }
  }

  async function submitFormAjax(form, url, submitter) {
    var method = String(form.getAttribute('method') || 'GET').toUpperCase();
    var headers = { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID };
    var body = null;
    if (method !== 'GET') body = new URLSearchParams(new FormData(form));
    liveState.loading = true;
    try {
      var response = await fetch(url.href, {
        method: method,
        body: body,
        headers: headers,
        credentials: 'same-origin',
        redirect: 'follow',
      });
      var html = await response.text();
      var finalUrl = new URL(response.url || url.href, location.href);
      var doc = new DOMParser().parseFromString(html, 'text/html');
      if (!doc.querySelector('.app') || !document.querySelector('.app')) {
        window.location.href = finalUrl.href;
        return;
      }
      var scrollBottom = /\/(messages|paste)$/.test(url.pathname) || url.pathname === '/chats';
      swapPage(doc, finalUrl, { history: 'push', preserveScroll: false, scrollBottom: scrollBottom });
    } catch (error) {
      if (submitter) submitter.disabled = false;
      HTMLFormElement.prototype.submit.call(form);
    } finally {
      finishLoading();
    }
  }

  function setupNavigation() {
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!link || !link.closest('.app')) return;
      if (link.target && link.target !== '_self') return;
      if (link.hasAttribute('download')) return;
      var href = link.getAttribute('href') || '';
      if (!href || href.charAt(0) === '#' || /^(mailto|tel|javascript):/i.test(href)) return;
      var url = new URL(link.href, location.href);
      if (url.origin !== location.origin) return;
      if (url.pathname.indexOf('/api/') === 0 || url.pathname === '/agents.md') return;
      event.preventDefault();
      loadWithStatus(url.href, { history: 'push' }).catch(function () {
        window.location.href = url.href;
      });
    });

    document.addEventListener('submit', function (event) {
      if (event.defaultPrevented) return;
      var form = event.target && event.target.closest ? event.target.closest('form') : null;
      if (!form || !form.closest('.app')) return;
      var action = form.getAttribute('action') || '';
      if (action === '/logout') return;
      if (form.target && form.target !== '_self') return;
      var url = new URL(form.action, location.href);
      if (url.origin !== location.origin) return;
      event.preventDefault();
      if (form._relaySubmitting) return;
      form._relaySubmitting = true;
      var submitter = event.submitter || null;
      shareSheetKeepOpen = Boolean(shareSheetOpen && form.closest('.share-bar'));
      if (submitter) submitter.disabled = true;
      submitFormAjax(form, url, submitter);
    });

    window.addEventListener('popstate', function () {
      loadWithStatus(location.href, { history: 'none' }).catch(function () {
        window.location.reload();
      });
    });
  }

  function livePath() {
    var path = location.pathname;
    return path === '/start' || /^\/chats\/\d+$/.test(path);
  }

  function liveRefreshSafe() {
    if (!livePath()) return false;
    var active = document.activeElement;
    if (active && active.closest && active.closest('.app')) {
      if (typingInField(active) && !active.closest('.composer-row') && !active.closest('.paste-form')) return false;
      if (active.closest('.chat-rename-form')) return false;
    }
    var filterRow = document.querySelector('.filter-row');
    if (filterRow && !filterRow.hidden) return false;
    if (document.querySelector('.app details[open]')) return false;
    return true;
  }

  function scheduleLiveRefresh(delay) {
    if (!document.querySelector('.app') || !livePath()) return;
    if (!liveRefreshSafe()) {
      liveState.pending = true;
      return;
    }
    if (document.hidden || liveState.loading) {
      liveState.pending = true;
      return;
    }
    if (liveState.timer) window.clearTimeout(liveState.timer);
    liveState.timer = window.setTimeout(function () {
      liveState.timer = null;
      runLiveRefresh();
    }, delay || 0);
  }

  async function runLiveRefresh() {
    if (!document.querySelector('.app') || !liveRefreshSafe()) return;
    liveState.loading = true;
    try {
      await loadPage(location.href, { history: 'none', preserveDraft: true, preserveScroll: true });
    } catch (error) {
      /* keep the current view; the next event or focus retries */
    } finally {
      finishLoading();
    }
  }

  function setupLiveUpdates() {
    if (!document.querySelector('.app')) return;
    if (window.EventSource && !liveState.sse) {
      var source = new EventSource('/api/events?client=' + encodeURIComponent(CLIENT_ID));
      liveState.sse = source;
      source.addEventListener('open', function () {
        if (liveState.connectedOnce) scheduleLiveRefresh(0);
        liveState.connectedOnce = true;
      });
      source.addEventListener('update', function (event) {
        var payload = null;
        try {
          payload = JSON.parse(event.data);
        } catch (error) {
          return;
        }
        if (!payload || (payload.type !== 'chat' && payload.type !== 'keys')) return;
        scheduleLiveRefresh(60);
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (liveState.pending) {
        liveState.pending = false;
        scheduleLiveRefresh(0);
      } else {
        scheduleLiveRefresh(0);
      }
    });
    window.addEventListener('focus', function () {
      if (!document.hidden) scheduleLiveRefresh(0);
    });
    document.addEventListener('focusout', function () {
      window.setTimeout(function () {
        if (liveState.pending && liveRefreshSafe()) {
          liveState.pending = false;
          scheduleLiveRefresh(30);
        }
      }, 0);
    });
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
          if (input.offsetParent !== null) {
            input.focus();
            input.select();
          } else {
            navigateTo('/start#search');
          }
        }
        return;
      }
      if (event.key === 'Escape') {
        if (closeShareDeleteDialog(true)) {
          event.preventDefault();
          return;
        }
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
          navigateTo('/start');
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (typingInField(event.target) || typingInField(document.activeElement)) return;
      if (key === 'n') {
        var topic = document.querySelector('.composer-row .composer-input');
        var onNew = window.location.pathname === '/start' && topic && topic.offsetParent !== null;
        event.preventDefault();
        if (onNew) topic.focus();
        else navigateTo('/start');
      }
    });
  }

  function setupAppGlobals() {
    if (globalsReady || !document.querySelector('.app')) return;
    globalsReady = true;
    setupMenus();
    setupRowMenuPosition();
    setupShortcuts();
    setupShareSheet();
    setupDrawer();
    setupNavigation();
  }

  function setupScroll() {
    var thread = document.querySelector('.thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
  }

  document.addEventListener('DOMContentLoaded', function () {
    initAppDom();
    setupScroll();
    setupAppGlobals();
    setupLiveUpdates();
  });
})();
