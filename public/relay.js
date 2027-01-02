// The whole client: layered navigation and live updates over the
// server-rendered app, plus auto-growing composer, chat filter, the paste
// panel, the theme switch and copy buttons. Every action also still works
// without JS through the normal links and forms.
(function () {
  'use strict';
  window.__relayScriptLoaded = true;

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
    pendingAway: false,
  };
  var thinkingState = { blocks: {}, folds: {} };
  var retainedThinkingState = { entries: {}, blocks: {} };
  var THINKING_FOLD_MS = 180;
  var LIVE_RETRY_MS = 2000;
  var LIVE_POLL_MS = 30000;
  var PRESENCE_POLL_MS = 30000;
  var presenceRefreshInFlight = false;
  var presenceRefreshAgain = false;
  var livePushBound = false;
  var resumeRefreshTimer = null;
  var hiddenAt = 0;
  var lastResumeRefreshAt = 0;
  var pageLoadedAt = Date.now();
  var loadedAssetVersion = '';
  var UPDATE_RELOAD_WATCHDOG_MS = 5000;
  var UPDATE_DISMISS_KEY = 'relay-update-dismissed-version';
  var UPDATE_TIMEOUT_HINT_HTML = 'Reload is taking too long. Tap <strong>Reload now</strong> again, or close and reopen Relay.';
  var UPDATE_OFFLINE_HINT_HTML = 'Offline';
  function readDismissedUpdateVersion() {
    try {
      return window.sessionStorage ? String(window.sessionStorage.getItem(UPDATE_DISMISS_KEY) || '') : '';
    } catch (error) {
      return '';
    }
  }
  function writeDismissedUpdateVersion(version) {
    try {
      if (!window.sessionStorage) return;
      if (version) window.sessionStorage.setItem(UPDATE_DISMISS_KEY, String(version));
      else window.sessionStorage.removeItem(UPDATE_DISMISS_KEY);
    } catch (error) {
      /* private mode: in-memory dismissal still applies */
    }
  }
  var updateState = {
    version: '',
    dismissedVersion: readDismissedUpdateVersion(),
    dismissed: false,
    checking: false,
    reloading: false,
    bound: false,
    timer: null,
    reloadWatchdog: null,
  };
  var globalsReady = false;
  var shareSheetOpen = false;
  var shareSheetKeepOpen = false;
  var attachPickerGuardUntil = 0;
  var paneCache = {};
  var panePrefetch = { queue: [], inFlight: {}, failed: {}, staleInFlight: {}, active: 0, timer: null, idle: null, generation: 0 };
  var PANE_PREFETCH_CONCURRENCY = 1;
  var SYNC_INDICATOR_DELAY_MS = 150;
  var chatSyncState = { pendingChatId: null, pendingIncoming: false, pendingIncomingImmediate: false, attempt: null, timer: null, token: 0 };
  var SIDEBAR_REFRESH_TIMEOUT_MS = 10000;
  var sidebarSyncState = { token: 0, attempt: null, abort: null, failed: false, immediate: false, outage: false, collapsed: false };
  var appLoadingState = { seq: 0, active: {}, timer: null, visible: false };
  var relayAppReady = false;
  var chatRouteSeq = 0;
  var scrollActivity = { threadAt: 0, sidebarAt: 0 };
  var threadScrollState = { atBottom: false, initialized: false, composerFocusPin: false };
  var scrollActivityBound = false;
  var lastSidebarRawHtml = null;
  var LIVE_SCROLL_IDLE_MS = 180;
  var requestSeq = 0;
  var navigationInFlight = 0;
  var HIGHLIGHT_MS = 3200;
  var unreadShownByChat = {};
  var unreadPendingByChat = {};
  var unreadActive = new Map();
  var unreadActiveChatId = null;
  var unreadPageFocused = true;
  var unreadAwayChatId = null;
  var unreadFlushFrame = 0;
  var unreadTrackingBound = false;
  var unreadPendingOpeningByChat = {};
  var unreadOpeningSeenByChat = {};
  var unreadDividerNode = null;
  var unreadDividerChatId = '';
  var appBadgeBound = false;

  // Home-screen app icon badge: one helper for set/clear, feature-detected and
  // best-effort so unsupported browsers never show errors or prompt for permission.
  // The server's unread total counts saved-chat unread agent replies (Quick Chat
  // excluded). Another device may stay stale until this device opens, resumes,
  // refreshes, or receives another push.
  function setAppBadgeCount(count) {
    try {
      var value = Math.max(0, Math.floor(Number(count) || 0));
      var nav = window.navigator || {};
      var setBadge = typeof nav.setAppBadge === 'function' ? nav.setAppBadge.bind(nav) : null;
      var clearBadge = typeof nav.clearAppBadge === 'function' ? nav.clearAppBadge.bind(nav) : null;
      if (!setBadge && !clearBadge) return;
      if (value > 0) {
        if (setBadge) {
          var setResult = setBadge(value);
          if (setResult && typeof setResult.catch === 'function') setResult.catch(function () {});
        }
      } else if (clearBadge) {
        var clearResult = clearBadge();
        if (clearResult && typeof clearResult.catch === 'function') clearResult.catch(function () {});
      } else if (setBadge) {
        var zeroResult = setBadge(0);
        if (zeroResult && typeof zeroResult.catch === 'function') zeroResult.catch(function () {});
      }
    } catch (error) {
      /* Badging is best-effort. */
    }
  }

  function applyUnreadBadgeFromDom() {
    var sidebar = document.querySelector('.sidebar[data-unread-total]');
    if (!sidebar) return;
    var total = Number(sidebar.getAttribute('data-unread-total'));
    if (!isFinite(total)) return;
    setAppBadgeCount(total);
  }

  function refreshOwnerUnreadBadge() {
    if (!document.querySelector('.app')) return;
    fetch('/api/owner/unread-total', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data || typeof data.unread_total !== 'number' || !isFinite(data.unread_total)) return;
        var sidebar = document.querySelector('.sidebar');
        if (sidebar) sidebar.setAttribute('data-unread-total', String(Math.max(0, Math.floor(data.unread_total))));
        setAppBadgeCount(data.unread_total);
      })
      .catch(function () {
        /* offline or unsupported: keep the last known badge */
      });
  }

  function setupAppBadge() {
    if (appBadgeBound) return;
    appBadgeBound = true;
    applyUnreadBadgeFromDom();
    document.addEventListener('submit', function (event) {
      var form = event.target && event.target.closest ? event.target.closest('form[action="/logout"]') : null;
      if (form) setAppBadgeCount(0);
    }, true);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      applyUnreadBadgeFromDom();
      refreshOwnerUnreadBadge();
    });
    window.addEventListener('pageshow', function (event) {
      if (!event.persisted && Date.now() - pageLoadedAt < 1500) return;
      applyUnreadBadgeFromDom();
      refreshOwnerUnreadBadge();
    });
    window.addEventListener('online', function () {
      applyUnreadBadgeFromDom();
      refreshOwnerUnreadBadge();
    });
  }
  var pendingPushOpen = null;
  var incomingReveal = {
    active: false,
    pending: null,
    thread: null,
    chatId: '',
    queue: [],
    durations: {},
    pendingIds: {},
    currentId: null,
    anim: null,
    timer: 0,
    sliding: false,
    slideTimer: 0,
    startedAt: 0,
    bound: false,
  };
  var readingLocks = {};
  var READING_TRUE_BOTTOM_PX = 2;
  var readingAnnounceTimer = 0;
  var declaredPresence = new Map();
  var presenceExpiryTimer = 0;
  var REVEAL_MIN_MS = 300;
  var REVEAL_MAX_MS = 850;
  var REVEAL_BATCH_CAP_MS = 1800;
  var ACTIVE_CHAT_HEARTBEAT_MS = 20000;
  var activeChatPresence = { timer: 0, lastKey: '', lastSentAt: 0, sentAny: false, windowFocused: typeof document.hasFocus === 'function' ? document.hasFocus() : true, bound: false };
  var sendGlides = {};
  var recentSendTokens = {};
  var SEND_GLIDE_MS = 260;
  var SEND_GLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
  var activeReply = null;
  var replyBound = false;
  var openMessageActionsMessage = null;
  var hoverMessageActionsMessage = null;
  var hoverMessageActionsTimer = 0;
  var HOVER_MESSAGE_ACTIONS_CLOSE_MS = 280;
  var messageActionsBound = false;

  var QUICK_PULL_SLOP_PX = 8;
  var QUICK_PULL_TRIGGER_PX = 256;
  var quickPullState = {
    bound: false,
    touchId: null,
    thread: null,
    main: null,
    startX: 0,
    startY: 0,
    progress: 0,
    pendingProgress: 0,
    ready: false,
    frame: 0,
    navigating: false,
  };
  var pendingReactionMessages = new Set();
  var REACTION_ORDER = ['thumbs_up', 'thumbs_down', 'heart'];
  var REACTION_NAMES_VISIBLE = 3;
  var expandedMessageIds = (function () {
    try {
      var saved = JSON.parse(window.sessionStorage.getItem('relay-expanded-messages') || '{}');
      return saved && typeof saved === 'object' ? saved : {};
    } catch (e) { return {}; }
  })();
  function saveExpandedMessageIds() {
    try { window.sessionStorage.setItem('relay-expanded-messages', JSON.stringify(expandedMessageIds)); } catch (e) {}
  }
  var collapsedMessageIds = (function () {
    try {
      var saved = JSON.parse(window.sessionStorage.getItem('relay-collapsed-messages') || '{}');
      return saved && typeof saved === 'object' ? saved : {};
    } catch (e) { return {}; }
  })();
  function saveCollapsedMessageIds() {
    try { window.sessionStorage.setItem('relay-collapsed-messages', JSON.stringify(collapsedMessageIds)); } catch (e) {}
  }
  var messageCollapseBound = false;
  var messageCollapseResizeTimer = null;
  var agentStripBound = false;
  var agentStripObserver = null;
  var agentStripObserved = null;
  function attachStorageKey() { return 'relay-attach:' + location.pathname; }
  function saveStagedAttachment(data) {
    try { window.sessionStorage.setItem(attachStorageKey(), JSON.stringify(data)); } catch (e) {}
  }
  function clearStagedAttachment() {
    try { window.sessionStorage.removeItem(attachStorageKey()); } catch (e) {}
  }
  function loadStagedAttachment() {
    try { return JSON.parse(window.sessionStorage.getItem(attachStorageKey()) || 'null'); } catch (e) { return null; }
  }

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
    var cap = field.classList.contains('topic-input')
      ? Math.max(180, Math.round(window.innerHeight * 0.4))
      : 180;
    var next = Math.min(field.scrollHeight + border, cap);
    field.style.height = next + 'px';
  }

  function mobileChatUi() {
    return Boolean(
      window.matchMedia && window.matchMedia('(max-width: 720px), (hover: none) and (pointer: coarse)').matches,
    );
  }

  function composerEnterAddsNewline() {
    return mobileChatUi();
  }

  var MENTION_WORD_CHAR = /[\p{L}\p{N}_]/u;

  function mentionIsWordChar(ch) {
    return Boolean(ch && MENTION_WORD_CHAR.test(ch));
  }

  function closeMentionPicker(form) {
    var state = form && form._relayMention;
    if (!state) return;
    state.open = false;
    state.matches = [];
    state.activeIndex = 0;
    state.at = -1;
    state.caret = -1;
    state.key = '';
    var picker = form.querySelector('[data-mention-picker]');
    if (picker) picker.hidden = true;
    var field = form.querySelector('.composer-input');
    if (field) field.removeAttribute('aria-activedescendant');
  }

  function mentionQueryAtCaret(field) {
    var caret = field.selectionStart;
    if (caret === null || caret === undefined || caret !== field.selectionEnd) return null;
    var value = field.value;
    var at = -1;
    var limit = Math.max(0, caret - 17);
    for (var i = caret - 1; i >= limit; i -= 1) {
      var ch = value.charAt(i);
      if (ch === '@') {
        at = i;
        break;
      }
      if (ch === '\n' || ch === '\r') break;
    }
    if (at < 0) return null;
    if (at > 0 && /[A-Za-z0-9_]/.test(value.charAt(at - 1))) return null;
    var query = value.slice(at + 1, caret);
    if (query.length > 16 || query.indexOf('@') !== -1) return null;
    return { at: at, caret: caret, query: query };
  }

  function highlightMentionOption(state, picker) {
    state.matches.forEach(function (option, index) {
      var active = index === state.activeIndex;
      option.classList.toggle('is-active', active);
      option.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    var current = state.matches[state.activeIndex];
    if (state.field) {
      if (current && current.id) state.field.setAttribute('aria-activedescendant', current.id);
      else state.field.removeAttribute('aria-activedescendant');
    }
    if (current && picker) {
      var top = current.offsetTop;
      var bottom = top + current.offsetHeight;
      if (top < picker.scrollTop) picker.scrollTop = top;
      else if (bottom > picker.scrollTop + picker.clientHeight) picker.scrollTop = bottom - picker.clientHeight;
    }
  }

  function syncMentionPicker(field) {
    var form = field.closest('.composer-row');
    if (!form) return;
    var picker = form.querySelector('[data-mention-picker]');
    if (!picker) return;
    var state = form._relayMention;
    if (!state) {
      state = form._relayMention = { open: false, matches: [], activeIndex: 0, at: -1, caret: -1, key: '', field: field };
    }
    state.field = field;
    var info = mentionQueryAtCaret(field);
    if (!info) {
      closeMentionPicker(form);
      return;
    }
    var query = info.query.toLowerCase();
    var matches = [];
    picker.querySelectorAll('[data-mention-name]').forEach(function (option) {
      var name = String(option.getAttribute('data-mention-name') || '');
      var hit = name.toLowerCase().indexOf(query) === 0;
      option.hidden = !hit;
      if (hit) matches.push(option);
    });
    if (!matches.length) {
      closeMentionPicker(form);
      return;
    }
    var key = info.at + ':' + query;
    if (state.key !== key) {
      state.key = key;
      state.activeIndex = 0;
    }
    if (state.activeIndex >= matches.length) state.activeIndex = 0;
    state.open = true;
    state.matches = matches;
    state.at = info.at;
    state.caret = info.caret;
    picker.hidden = false;
    highlightMentionOption(state, picker);
  }

  function focusComposerMention(form, field, position) {
    closeMentionPicker(form);
    grow(field);
    field._relayHadFocus = true;
    field.focus({ preventScroll: true });
    if (typeof field.setSelectionRange === 'function') field.setSelectionRange(position, position);
  }

  function insertMentionIntoComposer(form, field, name, at, caret, separator) {
    var value = field.value || '';
    var insertion = (separator ? ' ' : '') + '@' + name + ' ';
    field.value = value.slice(0, at) + insertion + value.slice(caret);
    var position = at + insertion.length;
    focusComposerMention(form, field, position);
    return position;
  }

  function selectMentionOption(option) {
    var picker = option && option.closest ? option.closest('[data-mention-picker]') : null;
    var form = picker && picker.closest ? picker.closest('.composer-row') : null;
    var state = form && form._relayMention;
    if (!form || !state || !state.open) return;
    var field = form.querySelector('.composer-input') || state.field;
    if (!field) return;
    var name = option.getAttribute('data-mention-name') || '';
    var at = state.at;
    var caret = state.caret;
    if (!name || at < 0 || caret < at) return;
    insertMentionIntoComposer(form, field, name, at, caret, false);
  }

  function composerParticipantMentionNames(form) {
    var names = [];
    if (!form) return names;
    form.querySelectorAll('[data-mention-picker] [data-mention-name]').forEach(function (option) {
      var name = option.getAttribute('data-mention-name') || '';
      if (name && names.indexOf(name) === -1) names.push(name);
    });
    return names;
  }

  function findExistingComposerMention(text, targetName, names) {
    var target = String(targetName || '');
    if (!target) return null;
    var lowerTarget = target.toLowerCase();
    var list = Array.isArray(names) ? names.slice() : [];
    if (list.indexOf(target) === -1) list.push(target);
    var entries = list.map(function (name) {
      return { name: String(name), lower: String(name).toLowerCase() };
    });
    entries.sort(function (a, b) {
      return b.name.length - a.name.length || a.name.localeCompare(b.name);
    });
    var value = String(text || '');
    var index = 0;
    while (index < value.length) {
      if (value.charAt(index) !== '@') {
        index += 1;
        continue;
      }
      var previous = index > 0 ? value.charAt(index - 1) : '';
      if (previous && mentionIsWordChar(previous)) {
        index += 1;
        continue;
      }
      var matched = null;
      for (var i = 0; i < entries.length; i += 1) {
        var entry = entries[i];
        var end = index + 1 + entry.name.length;
        if (value.slice(index + 1, end).toLowerCase() !== entry.lower) continue;
        var next = value.charAt(end);
        if (next && mentionIsWordChar(next)) continue;
        matched = { entry: entry, end: end };
        break;
      }
      if (!matched) {
        index += 1;
        continue;
      }
      if (matched.entry.lower === lowerTarget) return { start: index, end: matched.end };
      index = matched.end;
    }
    return null;
  }

  function statusMentionTarget(chip) {
    if (!chip || !chip.isConnected || chip.hidden || chip.hasAttribute('data-status-empty')) return null;
    if (!chip.classList || !chip.classList.contains('move-status-mention')) return null;
    var row = chip.closest('.move-status');
    if (!row || !chip.closest('.move-status-row')) return null;
    var main = chip.closest('.app > .main');
    if (!main || !main.getAttribute('data-chat-id')) return null;
    if (main.querySelector(':scope > .composer.composer-closed')) return null;
    var form = main.querySelector(':scope > .composer > .composer-row');
    if (!form) return null;
    var field = form.querySelector('textarea.composer-input');
    if (!field || field.disabled || field.readOnly) return null;
    return { main: main, form: form, field: field };
  }

  function quickAddMentionFromStatusChip(chip) {
    var target = statusMentionTarget(chip);
    if (!target) return false;
    var name = String(chip.getAttribute('data-mention-agent') || '');
    if (!name) return false;
    var form = target.form;
    var field = target.field;
    var value = field.value || '';
    var existing = findExistingComposerMention(value, name, composerParticipantMentionNames(form));
    if (existing) {
      var afterExisting = existing.end;
      if (value.charAt(afterExisting) === ' ') afterExisting += 1;
      focusComposerMention(form, field, afterExisting);
      return true;
    }
    var hasCaret = Boolean(field._relayHadFocus || document.activeElement === field);
    var start = value.length;
    var end = value.length;
    if (hasCaret) {
      var selectionStart = field.selectionStart;
      var selectionEnd = field.selectionEnd;
      if (
        typeof selectionStart === 'number' &&
        typeof selectionEnd === 'number' &&
        selectionStart >= 0 &&
        selectionEnd >= selectionStart &&
        selectionEnd <= value.length
      ) {
        start = selectionStart;
        end = selectionEnd;
      }
    }
    var separator = start > 0 && mentionIsWordChar(value.charAt(start - 1));
    insertMentionIntoComposer(form, field, name, start, end, separator);
    return true;
  }

  function bindMentionPickerOptions(picker) {
    if (!picker || picker._relayMentionPickerBound) return;
    picker._relayMentionPickerBound = true;
    // iOS Safari does not reliably honor pointerdown preventDefault for focus
    // (WebKit bugs 316402 and 322721); preventing the compatibility mousedown
    // keeps the textarea focused so the keyboard stays open through the tap.
    picker.addEventListener('mousedown', function (event) {
      var option = event.target && event.target.closest ? event.target.closest('[data-mention-name]') : null;
      if (!option) return;
      event.preventDefault();
    });
    picker.addEventListener('click', function (event) {
      var option = event.target && event.target.closest ? event.target.closest('[data-mention-name]') : null;
      if (!option) return;
      event.preventDefault();
      selectMentionOption(option);
    });
  }

  function setupComposer(field) {
    grow(field);
    if (field._relayComposerBound) return;
    field._relayComposerBound = true;
    field.addEventListener('focus', function () {
      field._relayHadFocus = true;
    });
    field.addEventListener('input', function () {
      grow(field);
      if (field.closest('.composer-row')) syncMentionPicker(field);
    });
    field.addEventListener('change', function () {
      grow(field);
    });
    if (!field.closest('.composer-row')) return;
    var form = field.closest('form');
    if (!form) return;
    var picker = form.querySelector('[data-mention-picker]');
    if (picker) {
      bindMentionPickerOptions(picker);
      field.addEventListener('click', function () {
        syncMentionPicker(field);
      });
      field.addEventListener('keyup', function (event) {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
          syncMentionPicker(field);
        }
      });
      field.addEventListener('blur', function () {
        window.setTimeout(function () {
          var state = form._relayMention;
          if (!state || !state.open) return;
          if (document.activeElement !== field) closeMentionPicker(form);
        }, 120);
      });
    }
    field.addEventListener('keydown', function (event) {
      var mentionState = form._relayMention;
      if (picker && mentionState && mentionState.open) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          var count = mentionState.matches.length;
          if (count) {
            mentionState.activeIndex = (mentionState.activeIndex + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
            highlightMentionOption(mentionState, picker);
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeMentionPicker(form);
          return;
        }
        if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && !event.isComposing) {
          var activeOption = mentionState.matches[mentionState.activeIndex];
          if (activeOption) {
            event.preventDefault();
            selectMentionOption(activeOption);
            return;
          }
        }
      }
      if (event.key !== 'Enter' || event.isComposing) return;
      if (event.shiftKey || composerEnterAddsNewline()) return;
      event.preventDefault();
      if (!form._relaySubmitting && !form._attachUploading && field.value.trim() !== '') form.requestSubmit();
    });
  }

  function attachmentScope(form) {
    if (!form) return null;
    if (form.querySelector('[data-attach-status]')) return form;
    return (
      document.querySelector('.thread') ||
      (form.closest && form.closest('.composer')) ||
      form
    );
  }

  function attachmentKindLabel(kind) {
    switch (kind) {
      case 'pdf': return 'PDF';
      case 'md': return 'Markdown';
      case 'txt': return 'Text';
      case 'csv': return 'CSV';
      case 'doc':
      case 'docx': return 'Word';
      case 'xls':
      case 'xlsx': return 'Excel';
      case 'image': return 'Image';
      default: return 'File';
    }
  }

  function attachmentSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function setAttachmentProgress(form, ratio) {
    if (!form) return;
    var scope = attachmentScope(form);
    var progress = scope.querySelector('[data-attach-progress]');
    var bar = scope.querySelector('[data-attach-progress-bar]');
    if (!progress) return;
    progress.hidden = false;
    if (bar) {
      var pct = Math.max(0, Math.min(100, Math.round(Number(ratio || 0) * 100)));
      bar.style.width = pct + '%';
    }
  }

  function resetAttachmentProgress(form) {
    if (!form) return;
    var scope = attachmentScope(form);
    var progress = scope.querySelector('[data-attach-progress]');
    var bar = scope.querySelector('[data-attach-progress-bar]');
    if (progress) progress.hidden = true;
    if (bar) bar.style.width = '0%';
  }

  function dragEventHasFiles(event) {
    var dt = event && event.dataTransfer;
    if (!dt) return false;
    var types = dt.types;
    if (types) {
      var hasType = typeof types.includes === 'function'
        ? types.includes('Files')
        : Array.prototype.indexOf.call(types, 'Files') !== -1;
      if (hasType) return true;
    }
    return Boolean(dt.files && dt.files.length);
  }

  function mainAttachForm(main) {
    if (!main || !main.querySelector) return null;
    var form = main.querySelector('form.new-chat-form') || main.querySelector('form.composer-row');
    if (!form || form.querySelector('.attach-input') === null) return null;
    return form;
  }

  function chatDropAllowed(form) {
    if (!form || !form.getClientRects || form.getClientRects().length === 0) return false;
    if (form._attachUploading || form.classList.contains('is-attaching')) return false;
    if (form.getAttribute('data-submitting') === '1') return false;
    var body = document.body;
    if (body && (body.classList.contains('modal-open') || body.classList.contains('drawer-open') || body.classList.contains('share-sheet-open') || body.classList.contains('sidebar-menu-open'))) return false;
    if (document.querySelector('.modal-backdrop:not([hidden]), .share-sheet-backdrop:not([hidden])')) return false;
    var main = form.closest('.main');
    if (main && main.querySelector('.paste-form:not([hidden])')) return false;
    return true;
  }

  function chatAttachFormForTarget(target) {
    if (!target || !target.closest) target = document.body;
    if (target.closest && target.closest('.paste-form, .modal-backdrop, .share-sheet-backdrop')) return null;
    var body = document.body;
    if (body && (body.classList.contains('modal-open') || body.classList.contains('drawer-open') || body.classList.contains('share-sheet-open') || body.classList.contains('sidebar-menu-open'))) return null;
    if (document.querySelector('.modal-backdrop:not([hidden]), .share-sheet-backdrop:not([hidden])')) return null;
    var main = target.closest ? target.closest('.main') : null;
    if (!main) {
      if (target !== document.body && target !== document.documentElement) return null;
      var candidates = document.querySelectorAll('.app > .main');
      for (var i = 0; i < candidates.length; i += 1) {
        var candidateForm = mainAttachForm(candidates[i]);
        if (candidateForm && candidateForm._relayStageFile && chatDropAllowed(candidateForm)) {
          main = candidates[i];
          break;
        }
      }
      if (!main) return null;
    }
    var form = mainAttachForm(main);
    if (!form || !form._relayStageFile || !chatDropAllowed(form)) return null;
    return form;
  }

  function clipboardFiles(event) {
    var clipboard = event && event.clipboardData;
    if (!clipboard) return [];
    var files = [];
    if (clipboard.items && clipboard.items.length) {
      for (var i = 0; i < clipboard.items.length; i += 1) {
        var item = clipboard.items[i];
        if (!item || item.kind !== 'file' || typeof item.getAsFile !== 'function') continue;
        var file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length && clipboard.files && clipboard.files.length) {
      for (var j = 0; j < clipboard.files.length; j += 1) {
        if (clipboard.files[j]) files.push(clipboard.files[j]);
      }
    }
    return files;
  }

  function normalizeClipboardFile(file, form) {
    if (!file) return null;
    var allowed = String((form && form.getAttribute('data-attach-extensions')) || '')
      .split(',')
      .filter(Boolean);
    var name = String(file.name || '').trim();
    var lower = name.toLowerCase();
    var dot = lower.lastIndexOf('.');
    var ext = dot >= 0 ? lower.slice(dot) : '';
    if (ext && (!allowed.length || allowed.indexOf(ext) !== -1)) return file;
    var type = String(file.type || '').toLowerCase();
    var extensionsByType = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/jpg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/heic': '.heic',
      'image/heif': '.heif',
      'image/bmp': '.bmp',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
      'text/markdown': '.md',
      'text/csv': '.csv',
    };
    var mapped = extensionsByType[type];
    if (!mapped) return file;
    var base = dot > 0 ? name.slice(0, dot) : name;
    base = base.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!base) base = /^image\//.test(type) ? 'pasted-image' : 'pasted-file';
    try {
      return new File([file], base + mapped, {
        type: file.type || 'application/octet-stream',
        lastModified: Date.now(),
      });
    } catch (error) {
      return file;
    }
  }

  function hideChatDropOverlays() {
    document.querySelectorAll('[data-chat-drop-overlay]').forEach(function (overlay) {
      overlay.hidden = true;
    });
  }

  function setupAttachmentInputs() {
    if (!window._relayAttachDelegation) {
      window._relayAttachDelegation = true;
      document.addEventListener('click', function (event) {
        var input = event.target;
        if (input && input.classList && input.classList.contains('attach-input')) {
          attachPickerGuardUntil = Date.now() + 120000;
        }
      }, true);
      window.addEventListener('focus', function () {
        if (attachPickerGuardUntil > Date.now() + 4000) attachPickerGuardUntil = Date.now() + 4000;
      });
      document.addEventListener('change', function (event) {
        var input = event.target;
        if (!input || !input.classList || !input.classList.contains('attach-input')) return;
        attachPickerGuardUntil = Date.now() + 120000;
        if (input._relayAttachBound) return;
        setupAttachmentInputs();
        if (input._relayAttachBound && input.files && input.files.length) {
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
    }
    if (!window._relayChatDropPasteDelegation) {
      window._relayChatDropPasteDelegation = true;
      document.addEventListener('dragover', function (event) {
        if (!dragEventHasFiles(event)) return;
        if (!document.querySelector('.attach-toggle')) return;
        event.preventDefault();
        var form = chatAttachFormForTarget(event.target);
        if (event.dataTransfer) {
          try { event.dataTransfer.dropEffect = form ? 'copy' : 'none'; } catch (error) { /* ignore */ }
        }
      });
      document.addEventListener('drop', function (event) {
        if (!dragEventHasFiles(event)) return;
        if (!document.querySelector('.attach-toggle')) return;
        event.preventDefault();
        hideChatDropOverlays();
      });
      document.addEventListener('paste', function (event) {
        var files = clipboardFiles(event);
        if (!files.length) return;
        var form = chatAttachFormForTarget(event.target);
        if (!form || typeof form._relayStageFile !== 'function') return;
        event.preventDefault();
        if (files.length > 1) {
          if (typeof form._relayShowAttachError === 'function') {
            form._relayShowAttachError(form.getAttribute('data-attach-multiple') || 'Only one file can be attached to a message. Nothing was written.');
          }
          return;
        }
        var file = normalizeClipboardFile(files[0], form);
        if (!file) return;
        if (typeof form._relayShowAttachError === 'function') form._relayShowAttachError('');
        form._relayStageFile(file);
      });
      document.addEventListener('dragleave', function (event) {
        if (event.relatedTarget) return;
        if (dragEventHasFiles(event)) hideChatDropOverlays();
      });
      window.addEventListener('dragend', hideChatDropOverlays);
      window.addEventListener('blur', hideChatDropOverlays);
    }
    document.querySelectorAll('.attach-toggle').forEach(function (label) {
      var input = label.querySelector('.attach-input');
      var form = label.closest('form');
      if (!input || !form) return;
      var scope = attachmentScope(form);
      var status = scope.querySelector('[data-attach-status]');
      var name = scope.querySelector('[data-attach-name]');
      var kindBox = scope.querySelector('[data-attach-kind]');
      var metaBox = scope.querySelector('[data-attach-meta]');
      var stateBox = scope.querySelector('[data-attach-state]');
      var clear = scope.querySelector('[data-action="clear-attachment"]');
      var progress = scope.querySelector('[data-attach-progress]');
      var bar = scope.querySelector('[data-attach-progress-bar]');
      var errorBox = scope.querySelector('[data-attach-error]');
      var tokenInput = form.querySelector('[data-attach-token]');
      var csrfInput = form.querySelector('input[name="csrf"]');
      var stageUrl = form.getAttribute('data-stage-url') || '/attachments/stage';
      var maxBytes = Number(form.getAttribute('data-attach-max') || 0);
      var extensions = String(form.getAttribute('data-attach-extensions') || '')
        .split(',')
        .filter(Boolean);
      var uploadXhr = null;
      var stagedToken = '';

      function sendButton() {
        return form.querySelector('button[type="submit"]');
      }

      function pendingThread() {
        return status && status.closest ? status.closest('.thread') : null;
      }

      function showPending() {
        if (!status) return;
        status.hidden = false;
        var thread = pendingThread();
        if (thread) {
          thread.classList.add('has-pending-attachment');
          thread.scrollTop = thread.scrollHeight;
        }
        syncJumpLatest();
      }

      function hidePending() {
        if (status) status.hidden = true;
        var thread = pendingThread();
        if (thread) thread.classList.remove('has-pending-attachment');
        syncJumpLatest();
      }

      function showError(message) {
        if (!errorBox) return;
        errorBox.textContent = message || '';
        errorBox.hidden = !message;
        if (message) {
          var thread = pendingThread();
          if (thread && status && status.hidden) thread.scrollTop = thread.scrollHeight;
        }
      }

      function setAttaching(on) {
        form._attachUploading = Boolean(on);
        form.classList.toggle('is-attaching', Boolean(on));
        var submit = sendButton();
        if (submit) submit.disabled = Boolean(on);
        input.disabled = Boolean(on);
      }

      function discardToken(token) {
        if (!token || !csrfInput) return;
        try {
          fetch('/attachments/stage/' + encodeURIComponent(token) + '/delete', {
            method: 'POST',
            headers: { Accept: 'application/json' },
            body: new URLSearchParams({ csrf: csrfInput.value }),
            credentials: 'same-origin',
          }).catch(function () {});
        } catch (error) {
          /* the server also cleans staged files after 24 hours */
        }
      }

      function resetSelection() {
        if (tokenInput) tokenInput.value = '';
        stagedToken = '';
        form._relayStagedFile = null;
        if (status) status.removeAttribute('data-attach-preview-kind');
        hidePending();
        if (name) name.textContent = '';
        if (kindBox) kindBox.textContent = 'File';
        if (metaBox) metaBox.textContent = '';
        if (stateBox) stateBox.textContent = 'Uploading…';
        if (progress) progress.hidden = true;
        if (bar) bar.style.width = '0%';
        input.value = '';
        label.classList.remove('has-file');
      }

      function finishStageError(message) {
        attachPickerGuardUntil = 0;
        clearStagedAttachment();
        setAttaching(false);
        resetSelection();
        showError(message || form.getAttribute('data-attach-invalid') || '');
      }

      function stageFile(file) {
        showError('');
        if (stagedToken) {
          discardToken(stagedToken);
          stagedToken = '';
        }
        var lower = file.name.toLowerCase();
        var dot = lower.lastIndexOf('.');
        var ext = dot >= 0 ? lower.slice(dot) : '';
        if (extensions.length && extensions.indexOf(ext) === -1) {
          resetSelection();
          showError(form.getAttribute('data-attach-unsupported') || '');
          return;
        }
        if (maxBytes && file.size > maxBytes) {
          resetSelection();
          showError(form.getAttribute('data-attach-too-large') || '');
          return;
        }
        if (name) name.textContent = file.name;
        if (kindBox) kindBox.textContent = 'File';
        if (metaBox) metaBox.textContent = attachmentSize(file.size);
        if (stateBox) stateBox.textContent = 'Uploading… 0%';
        showPending();
        label.classList.add('has-file');
        if (progress) progress.hidden = false;
        if (bar) bar.style.width = '0%';
        setAttaching(true);
        if (tokenInput) tokenInput.value = '';
        var fd = new FormData();
        if (csrfInput) fd.append('csrf', csrfInput.value);
        var chatId = form.getAttribute('data-chat-id');
        if (chatId) fd.append('chat_id', chatId);
        fd.append('attachment', file, file.name);
        input.value = '';
        var xhr = new XMLHttpRequest();
        uploadXhr = xhr;
        xhr.open('POST', stageUrl, true);
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.upload.addEventListener('progress', function (event) {
          if (event.lengthComputable && event.total > 0) {
            var pct = Math.max(0, Math.min(100, Math.round((event.loaded / event.total) * 100)));
            if (bar) bar.style.width = pct + '%';
            if (stateBox) stateBox.textContent = 'Uploading… ' + pct + '%';
          }
        });
        function finish(responseText) {
          if (uploadXhr !== xhr) return;
          uploadXhr = null;
          var data = null;
          try {
            data = JSON.parse(responseText || '{}');
          } catch (error) {
            data = null;
          }
          if (xhr.status >= 200 && xhr.status < 300 && data && data.token) {
            stagedToken = data.token;
            saveStagedAttachment({
              token: data.token,
              filename: data.filename || file.name,
              size: data.size,
              storedSize: data.stored_size,
              kind: data.kind,
            });
            form._relayStagedFile = file;
            if (status) status.setAttribute('data-attach-preview-kind', previewKindForAttachmentKind(data.kind));
            if (tokenInput) tokenInput.value = data.token;
            if (bar) bar.style.width = '100%';
            if (progress) progress.hidden = true;
            if (name) name.textContent = data.filename || file.name;
            if (kindBox) kindBox.textContent = attachmentKindLabel(data.kind);
            if (metaBox) metaBox.textContent = attachmentSize(data.stored_size > 0 ? data.stored_size : data.size);
            if (stateBox) stateBox.textContent = form.classList.contains('new-chat-form') ? 'Add a topic above, then press Start chat to attach it.' : 'Add a message below, then press Send to attach it.';
            setAttaching(false);
            attachPickerGuardUntil = 0;
            showError('');
            var thread = pendingThread();
            if (thread) thread.scrollTop = thread.scrollHeight;
            if (liveState.pending && liveRefreshSafe()) {
              liveState.pending = false;
              scheduleLiveRefresh(30);
            }
          } else {
            var message =
              data && data.message
                ? data.message
                : xhr.status === 413
                  ? form.getAttribute('data-attach-too-large')
                  : form.getAttribute('data-attach-invalid');
            finishStageError(message || '');
          }
        }
        xhr.addEventListener('load', function () {
          finish(xhr.responseText);
        });
        xhr.addEventListener('error', function () {
          if (uploadXhr === xhr) finishStageError(form.getAttribute('data-attach-invalid'));
        });
        xhr.addEventListener('abort', function () {
          if (uploadXhr === xhr) finishStageError(form.getAttribute('data-attach-invalid'));
        });
        xhr.send(fd);
      }

      if (input._relayAttachBound) return;
      input._relayAttachBound = true;
      input.addEventListener('change', function () {
        showError('');
        var file = input.files && input.files[0];
        if (!file) return;
        stageFile(file);
      });

      form._relayStageFile = stageFile;
      form._relayShowAttachError = showError;
      if (!form._relayDropBound) {
        form._relayDropBound = true;
        var dropMain = form.closest('.main');
        if (dropMain) {
          var dropOverlay = dropMain.querySelector('[data-chat-drop-overlay]');
          var dropDepth = 0;
          var clearDropVisuals = function () {
            dropDepth = 0;
            if (dropOverlay) dropOverlay.hidden = true;
          };
          dropMain.addEventListener('dragenter', function (event) {
            if (!dragEventHasFiles(event) || !chatDropAllowed(form)) return;
            event.preventDefault();
            if (dropOverlay && dropOverlay.hidden) dropDepth = 0;
            dropDepth += 1;
            if (dropOverlay) dropOverlay.hidden = false;
          });
          dropMain.addEventListener('dragover', function (event) {
            if (!dragEventHasFiles(event) || !chatDropAllowed(form)) return;
            event.preventDefault();
            if (event.dataTransfer) {
              try { event.dataTransfer.dropEffect = 'copy'; } catch (error) { /* ignore */ }
            }
            if (dropOverlay) dropOverlay.hidden = false;
          });
          dropMain.addEventListener('dragleave', function (event) {
            if (!dragEventHasFiles(event)) return;
            dropDepth = Math.max(0, dropDepth - 1);
            if (event.relatedTarget && dropMain.contains(event.relatedTarget)) return;
            clearDropVisuals();
          });
          dropMain.addEventListener('drop', function (event) {
            if (!dragEventHasFiles(event)) return;
            event.preventDefault();
            clearDropVisuals();
            if (!chatDropAllowed(form)) return;
            var files = event.dataTransfer && event.dataTransfer.files ? event.dataTransfer.files : [];
            if (!files || !files.length) return;
            if (files.length > 1) {
              showError(form.getAttribute('data-attach-multiple') || 'Only one file can be attached to a message. Nothing was written.');
              return;
            }
            stageFile(files[0]);
          });
        }
      }

      // Recover a staged attachment after reload or PWA restart.
      if (tokenInput && !tokenInput.value) {
        var saved = loadStagedAttachment();
        if (saved && saved.token) {
          fetch('/attachments/stage/' + encodeURIComponent(saved.token) + '/status', {
            headers: { Accept: 'application/json' },
            credentials: 'same-origin',
          }).then(function (res) {
            if (!res.ok) { clearStagedAttachment(); return null; }
            return res.json();
          }).then(function (data) {
            if (!data || !data.token || tokenInput.value) return;
            stagedToken = data.token;
            tokenInput.value = data.token;
            if (name) name.textContent = data.filename || '';
            if (kindBox) kindBox.textContent = attachmentKindLabel(data.kind);
            if (status) status.setAttribute('data-attach-preview-kind', previewKindForAttachmentKind(data.kind));
            if (metaBox) metaBox.textContent = attachmentSize(saved.storedSize || data.stored_size || data.size);
            if (stateBox) stateBox.textContent = form.classList.contains('new-chat-form') ? 'Add a topic above, then press Start chat to attach it.' : 'Add a message below, then press Send to attach it.';
            label.classList.add('has-file');
            showPending();
          }).catch(function () {});
        }
      }
      if (!form._relayAttachFormBound) {
        form._relayAttachFormBound = true;
        form.addEventListener('submit', function () { clearStagedAttachment(); });
      }

      if (clear && !clear._relayClearBound) {
        clear._relayClearBound = true;
        clear.addEventListener('click', function () {
          if (uploadXhr) {
            var pending = uploadXhr;
            uploadXhr = null;
            pending.abort();
            setAttaching(false);
          }
          if (stagedToken) {
            discardToken(stagedToken);
            stagedToken = '';
          } else if (tokenInput && tokenInput.value) {
            discardToken(tokenInput.value);
          }
          if (tokenInput) tokenInput.value = '';
          clearStagedAttachment();
          showError('');
          resetSelection();
          if (liveState.pending && liveRefreshSafe()) {
            liveState.pending = false;
            scheduleLiveRefresh(30);
          }
        });
      }
    });
  }

  var CHAT_TAB_ORDER = ['chats', 'docs'];
  var LIST_VIEWS = ['chats', 'closed', 'shared', 'docs'];
  function normalizeListView(name) {
    return LIST_VIEWS.indexOf(name) !== -1 ? name : 'chats';
  }
  var activeChatTab = 'chats';
  var chatTabsInitialized = false;
  var chatSelection = { active: false, type: null, ids: new Set(), armed: false, timer: null };
  var chatSelectionBound = false;

  function chatTabStorageKey() {
    var sidebar = document.querySelector('.app > .sidebar, .sidebar');
    var ownerId = sidebar ? sidebar.getAttribute('data-owner-id') || '' : '';
    return 'relay-chat-tab:' + (ownerId || 'default');
  }

  function chatTabCookieName() {
    var sidebar = document.querySelector('.app > .sidebar, .sidebar');
    var ownerId = sidebar ? sidebar.getAttribute('data-owner-id') || '' : '';
    return 'relay_chat_tab_' + (ownerId || 'default');
  }

  function readChatTabCookie() {
    var prefix = chatTabCookieName() + '=';
    var parts = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i].trim();
      if (part.indexOf(prefix) === 0) {
        var value = ''; try { value = decodeURIComponent(part.slice(prefix.length)); } catch (error) { return ''; }
        if (value === 'quick' || value === 'private' || value === 'public') return 'chats';
      return CHAT_TAB_ORDER.indexOf(value) !== -1 ? value : '';
      }
    }
    return '';
  }

  function persistChatTab(name) {
    try {
      if (window.localStorage) window.localStorage.setItem(chatTabStorageKey(), name);
    } catch (error) {
      /* storage unavailable: keep this page-session tab in memory */
    }
    document.cookie = chatTabCookieName() + '=' + encodeURIComponent(name) + '; Path=/; Max-Age=31536000; SameSite=Lax' + (window.location.protocol === 'https:' ? '; Secure' : '');
  }

  function readPersistedChatTab() {
    try {
      var raw = window.localStorage ? window.localStorage.getItem(chatTabStorageKey()) : '';
      if (raw === 'quick' || raw === 'private' || raw === 'public') return 'chats';
      return CHAT_TAB_ORDER.indexOf(raw) !== -1 ? raw : '';
    } catch (error) {
      return '';
    }
  }

  var CHAT_TAB_LABELS = { chats: 'Chats', closed: 'Closed Chats', shared: 'Shared chats', docs: 'Docs' };

  function syncTabUnreadDots(sidebar) {
    var root = sidebar || document.querySelector('.app > .sidebar');
    if (!root) return;
    var btn = root.querySelector('[data-chat-tab="chats"]');
    var panel = root.querySelector('[data-chat-panel="chats"]');
    if (!btn || !panel) return;
    var hasUnread = Boolean(panel.querySelector('.chat-list:not(.chat-list-shared) .chat-row-shell.has-unread'));
    var dot = btn.querySelector('.chat-tab-dot');
    btn.classList.toggle('has-unread', hasUnread);
    if (hasUnread && !dot) {
      dot = document.createElement('span');
      dot.className = 'chat-tab-dot';
      dot.setAttribute('data-tab-unread-dot', '');
      dot.setAttribute('aria-hidden', 'true');
      btn.appendChild(dot);
    } else if (!hasUnread && dot) {
      dot.remove();
    }
    if (hasUnread) btn.setAttribute('aria-label', 'Chats — new messages');
    else btn.removeAttribute('aria-label');
  }

  function setSharedView(show) {
    var panel = document.querySelector('[data-chat-panel="chats"]');
    if (!panel) return;
    var normal = panel.querySelector('.chat-list:not(.chat-list-shared)');
    var shared = panel.querySelector('.chat-list-shared');
    if (!normal || !shared) show = false;
    if (normal) normal.hidden = Boolean(show);
    if (shared) shared.hidden = !show;
    document.querySelectorAll('[data-action="open-shared-chats"]').forEach(function (item) {
      item.classList.toggle('is-current', Boolean(show));
    });
  }

  function activateChatTab(name, options) {
    var next = normalizeListView(name);
    if (next !== activeChatTab && chatSelection.active) exitChatSelection();
    activeChatTab = next;
    setSharedView(false);
    if (!options || options.persist !== false) persistChatTab(next);
    document.querySelectorAll('[data-chat-tab]').forEach(function (btn) {
      var on = btn.getAttribute('data-chat-tab') === activeChatTab;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('[data-chat-panel]').forEach(function (panel) {
      var panelName = panel.getAttribute('data-chat-panel');
      if (LIST_VIEWS.indexOf(panelName) !== -1) panel.hidden = panelName !== activeChatTab;
      else panel.hidden = true;
    });
    if (options && options.direction && !prefersReducedMotion()) {
      var panels = document.querySelector('.chat-panels');
      if (panels) {
        panels.classList.remove('tab-swipe-left', 'tab-swipe-right');
        void panels.offsetWidth;
        panels.classList.add(options.direction > 0 ? 'tab-swipe-left' : 'tab-swipe-right');
      }
    }
    syncViewToolbar();
    syncTabUnreadDots();
    schedulePanePrefetch(0);
  }

  function syncViewToolbar() {
    var canGroup = activeChatTab !== 'docs';
    var newGroupMenu = document.querySelector('[data-new-group-menu]');
    if (newGroupMenu) {
      newGroupMenu.hidden = !canGroup;
      if (!canGroup) newGroupMenu.removeAttribute('open');
      var groupTab = newGroupMenu.querySelector('[data-new-group-tab]');
      if (groupTab) groupTab.value = canGroup && (activeChatTab === 'closed' || activeChatTab === 'shared') ? activeChatTab : 'chats';
    }
    document.querySelectorAll('[data-new-chat-link]').forEach(function (link) {
      link.hidden = false;
    });
    syncGroupsToggleAll();
    syncTabUnreadDots();
    syncMobileNavPill();
  }

  function setupChatTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-chat-tab]'));
    if (!tabs.length) {
      var viewSidebar = document.querySelector('.app > .sidebar');
      var serverView = viewSidebar ? viewSidebar.getAttribute('data-chat-view') || '' : '';
      activeChatTab = normalizeListView(serverView);
      syncViewToolbar();
      return;
    }
    tabs.forEach(function (btn) {
      if (btn._relayChatTabBound) return;
      btn._relayChatTabBound = true;
      btn.addEventListener('click', function () {
        activateChatTab(btn.getAttribute('data-chat-tab'));
      });
    });
    var app = document.querySelector('.app');
    var force = app ? app.getAttribute('data-force-tab') || '' : '';
    if (app && force && CHAT_TAB_ORDER.indexOf(force) !== -1 && app._relayAppliedForceTab !== force) {
      app._relayAppliedForceTab = force;
      activeChatTab = force;
      persistChatTab(force);
      chatTabsInitialized = true;
    }
    if (!chatTabsInitialized) {
      chatTabsInitialized = true;
      var cookieTab = readChatTabCookie();
      var saved = cookieTab || readPersistedChatTab();
      if (saved) {
        activeChatTab = saved;
        if (!cookieTab) persistChatTab(saved);
      } else {
        activeChatTab = 'chats';
      }
    }
    activateChatTab(activeChatTab, { persist: false });
  }

  function setupFilter() {
    var input = document.getElementById('chat-filter');
    if (!input) return;
    if (input._relayFilterBound) return;
    input._relayFilterBound = true;
    var sidebar = input.closest('.sidebar') || document;
    var tabs = sidebar.querySelector('.chat-tabs');
    var panels = Array.prototype.slice.call(sidebar.querySelectorAll('[data-chat-panel]'));
    var searchPanel = sidebar.querySelector('[data-chat-panel="search"]');
    var searchList = searchPanel ? searchPanel.querySelector('.chat-list') : null;
    var searchEmpty = searchList ? searchList.querySelector('[data-search-empty]') : null;
    var lists = Array.prototype.slice.call(
      sidebar.querySelectorAll('.chat-panel:not(.chat-panel-search) .chat-list'),
    );
    var records = [];
    var order = 0;
    lists.forEach(function (list) {
      var panel = list.closest('[data-chat-panel]');
      var panelScope = 'work';
      Array.prototype.slice.call(list.querySelectorAll('.chat-row-shell')).forEach(function (shell, index) {
        var title = shell.querySelector('.chat-title');
        var chatId = shell.getAttribute('data-chat-id') || '';
        var link = shell.querySelector('a.chat-row');
        records.push({
          shell: shell,
          parent: shell.parentNode,
          index: index,
          order: (order += 1),
          scope: panelScope,
          chatId: chatId,
          link: link,
          originalHref: link ? link.getAttribute('href') || '/chats/' + chatId : '/chats/' + chatId,
          title: title ? title.textContent : '',
          notes: shell.getAttribute('data-search') || '',
        });
      });
    });
    var recordsByParent = new Map();
    records.forEach(function (record) {
      if (!recordsByParent.has(record.parent)) recordsByParent.set(record.parent, []);
      recordsByParent.get(record.parent).push(record);
    });
    var recordsById = {};
    records.forEach(function (record) {
      if (record.chatId) recordsById[record.chatId] = record;
    });
    var searchMode = false;
    var searchSeq = 0;
    var searchTimer = null;
    var searchAbort = null;
    var searchPending = false;

    function setSearchMode(on) {
      var next = Boolean(on);
      if (searchMode === next) return;
      if (next && chatSelection.active) exitChatSelection();
      searchMode = next;
      if (next) {
        panels.forEach(function (panel) {
          panel.hidden = panel !== searchPanel;
        });
      } else {
        panels.forEach(function (panel) {
          var name = panel.getAttribute('data-chat-panel');
          if (name === 'search') panel.hidden = true;
          else panel.hidden = name !== activeChatTab;
        });
      }
    }

    function restoreRecordHref(record) {
      if (record.link) record.link.setAttribute('href', record.originalHref);
    }

    function applyRecordSearchTarget(record, query, matchedId) {
      if (!record.link) return;
      if (matchedId === null || matchedId === undefined || matchedId === '' || !query) {
        restoreRecordHref(record);
        return;
      }
      var idText = String(matchedId);
      record.link.setAttribute(
        'href',
        '/chats/' + encodeURIComponent(record.chatId) + '?message=' + encodeURIComponent(idText) + '&q=' + encodeURIComponent(query) + '#message-' + encodeURIComponent(idText),
      );
    }

    function restoreAll() {
      searchSeq += 1;
      if (searchTimer) {
        window.clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (searchAbort) {
        try {
          searchAbort.abort();
        } catch (error) {
          /* already aborted */
        }
        searchAbort = null;
      }
      searchPending = false;
      records.forEach(function (record) {
        restoreRecordHref(record);
        record.shell.style.display = '';
      });
      recordsByParent.forEach(function (parentRecords, parent) {
        parentRecords
          .slice()
          .sort(function (a, b) {
            return a.index - b.index;
          })
          .forEach(function (record) {
            parent.appendChild(record.shell);
          });
      });
      if (searchEmpty) searchEmpty.hidden = true;
      setSearchMode(false);
    }

    function searchScope() {
      return 'work';
    }
    function rankLocal(query, scope) {
      var scoped = records.filter(function (record) {
        return record.scope === scope;
      });
      if (window.RelayFuzzy && typeof window.RelayFuzzy.rank === 'function') {
        return window.RelayFuzzy.rank(scoped, query, {
          tieBreak: function (a, b) {
            return a.order - b.order;
          },
        });
      }
      var needle = query.toLowerCase();
      return scoped
        .filter(function (record) {
          return (record.title + ' ' + record.notes).toLowerCase().indexOf(needle) !== -1;
        })
        .map(function (record) {
          return { reminder: record, score: 1 };
        });
    }

    function renderResults(query, serverMatches) {
      var scope = searchScope();
      records.forEach(function (record) {
        restoreRecordHref(record);
        record.shell.style.display = 'none';
      });
      var ranked = rankLocal(query, scope);
      var ordered = [];
      var seen = {};
      ranked.forEach(function (entry) {
        var record = entry.reminder;
        var key = record.chatId || 'r' + record.order;
        if (seen[key]) return;
        seen[key] = true;
        ordered.push(record);
      });
      (serverMatches || []).forEach(function (hit) {
        var id = hit && typeof hit === 'object' ? hit.id : hit;
        var record = recordsById[String(id)];
        if (!record || record.scope !== scope) return;
        if (hit && typeof hit === 'object' && hit.matched_message_id !== null && hit.matched_message_id !== undefined) {
          applyRecordSearchTarget(record, query, hit.matched_message_id);
        }
        var key = record.chatId || 'r' + record.order;
        if (seen[key]) return;
        seen[key] = true;
        ordered.push(record);
      });
      ordered.forEach(function (record) {
        record.shell.style.display = '';
        searchList.appendChild(record.shell);
      });
      if (searchEmpty) searchEmpty.hidden = ordered.length > 0 || searchPending;
    }

    function requestServerSearch(query, seq) {
      if (typeof fetch !== 'function') {
        searchPending = false;
        renderResults(query, []);
        return;
      }
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      searchAbort = controller;
      var opts = {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json', 'X-Relay-Client': CLIENT_ID },
      };
      if (controller) opts.signal = controller.signal;
      fetch('/api/chats/search?q=' + encodeURIComponent(query) + '&scope=' + encodeURIComponent(searchScope()), opts)
        .then(function (response) {
          return response.ok ? response.json() : null;
        })
        .then(function (data) {
          if (!input.isConnected || seq !== searchSeq || input.value.trim() !== query) return;
          searchPending = false;
          if (searchAbort === controller) searchAbort = null;
          var matches =
            data && Array.isArray(data.chats)
              ? data.chats
                  .filter(function (chat) {
                    return chat && chat.id !== null && chat.id !== undefined && chat.id !== '';
                  })
                  .map(function (chat) {
                    return {
                      id: chat.id,
                      matched_message_id:
                        chat.matched_message_id === null || chat.matched_message_id === undefined
                          ? null
                          : chat.matched_message_id,
                    };
                  })
              : [];
          renderResults(query, matches);
        })
        .catch(function () {
          if (!input.isConnected || seq !== searchSeq) return;
          searchPending = false;
          if (searchAbort === controller) searchAbort = null;
          if (input.value.trim() === query) renderResults(query, []);
        });
    }

    function applyFilter() {
      var query = input.value.trim();
      searchSeq += 1;
      var seq = searchSeq;
      if (searchTimer) {
        window.clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (searchAbort) {
        try {
          searchAbort.abort();
        } catch (error) {
          /* already aborted */
        }
        searchAbort = null;
      }
      if (!query) {
        restoreAll();
        return;
      }
      if (!searchList) return;
      setSearchMode(true);
      searchPending = true;
      renderResults(query, []);
      searchTimer = window.setTimeout(function () {
        searchTimer = null;
        if (!input.isConnected || seq !== searchSeq || input.value.trim() !== query) return;
        requestServerSearch(query, seq);
      }, 140);
    }

    input.addEventListener('input', applyFilter);
  }

  function setPasteOpen(open) {
    var panel = document.querySelector('.paste-form');
    if (!panel) return;
    var row = document.querySelector('.composer-row');
    var toggle = document.querySelector('[data-action="toggle-paste"]');
    panel.hidden = !open;
    if (row) row.hidden = open;
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      var textarea = panel.querySelector('textarea');
      if (textarea) {
        grow(textarea);
        textarea.focus();
      }
    } else {
      var field = document.querySelector('.composer-row .composer-input');
      if (field) field.focus({ preventScroll: true });
    }
  }

  function setupPaste() {
    var panel = document.querySelector('.paste-form');
    if (!panel) return;

    document.querySelectorAll('[data-action="toggle-paste"]').forEach(function (button) {
      if (button._relayPasteBound) return;
      button._relayPasteBound = true;
      button.addEventListener('click', function () {
        var menu = button.closest('details.menu');
        if (menu) menu.removeAttribute('open');
        setPasteOpen(button.getAttribute('aria-expanded') !== 'true');
      });
    });

    var cancel = panel.querySelector('[data-action="cancel-paste"]');
    if (cancel && !cancel._relayPasteBound) {
      cancel._relayPasteBound = true;
      cancel.addEventListener('click', function () {
        setPasteOpen(false);
      });
    }
  }

  function setupAgentPicker() {
    document.querySelectorAll('[data-agent-picker]').forEach(function (picker) {
      if (picker._relayPickerBound) return;
      picker._relayPickerBound = true;
      var wrap = picker.closest('.paste-who') || picker;
      var input = wrap.querySelector('input[name="key_id"]');
      var value = picker.querySelector('.agent-picker-value');
      var toggle = picker.querySelector('summary');

      picker.querySelectorAll('.agent-picker-option').forEach(function (option) {
        option.addEventListener('click', function () {
          if (input) input.value = option.getAttribute('data-agent-id') || '';
          if (value) value.textContent = option.textContent.trim();
          picker.querySelectorAll('.agent-picker-option').forEach(function (other) {
            other.setAttribute('aria-selected', other === option ? 'true' : 'false');
          });
          picker.removeAttribute('open');
          if (toggle) toggle.focus();
        });
      });
    });
  }

  function setupStarterOptions() {
    document.querySelectorAll('[data-starter]').forEach(function (box) {
      if (box._relayStarterBound) return;
      box._relayStarterBound = true;
      var options = box.querySelectorAll('[data-starter-option]');
      var text = box.querySelector('[data-starter-text]');
      var hint = box.querySelector('[data-starter-hint]');
      var copy = box.querySelector('[data-copy]');
      options.forEach(function (option) {
        option.addEventListener('click', function () {
          options.forEach(function (other) {
            var active = other === option;
            other.classList.toggle('is-active', active);
            other.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          var message = option.getAttribute('data-message') || '';
          var messageHtml = option.getAttribute('data-message-html');
          if (text) {
            if (messageHtml !== null) text.innerHTML = messageHtml;
            else text.textContent = message;
          }
          if (hint) hint.textContent = option.getAttribute('data-hint') || '';
          if (copy) copy.setAttribute('data-copy', message);
        });
      });
    });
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
    if (typeof window.relaySyncThemeColor === 'function') window.relaySyncThemeColor();
    applyThemeLabel();
    syncThemeChoice(choice);
  }

  function setupTextSize() {
    var root = document.documentElement;
    function currentStep() {
      var value = Number(root.dataset.textSize || 0);
      return Number.isFinite(value) ? Math.max(0, Math.min(5, Math.round(value))) : 0;
    }
    function sync() {
      var step = currentStep();
      document.querySelectorAll('[data-text-size-step]').forEach(function (button) {
        var direction = Number(button.getAttribute('data-text-size-step'));
        button.disabled = direction < 0 ? step <= 0 : step >= 5;
      });
      document.querySelectorAll('[data-text-size-value]').forEach(function (label) {
        label.textContent = String(14 + step);
      });
    }
    document.querySelectorAll('[data-text-size-step]').forEach(function (button) {
      if (button._relayTextSizeBound) return;
      button._relayTextSizeBound = true;
      button.addEventListener('click', function () {
        var direction = Number(button.getAttribute('data-text-size-step'));
        var next = Math.max(0, Math.min(5, currentStep() + direction));
        if (next > 0) root.dataset.textSize = String(next);
        else delete root.dataset.textSize;
        try {
          if (next > 0) window.localStorage.setItem('relay-text-size', String(next));
          else window.localStorage.removeItem('relay-text-size');
        } catch (error) {
          /* private mode: keeps working for this page only */
        }
        sync();
        setupMessageCollapse();
      });
    });
    sync();
  }

  function setupTheme() {
    applyThemeLabel();
    syncThemeChoice(storedTheme());
    document.querySelectorAll('[data-theme-choice]').forEach(function (button) {
      if (button._relayThemeBound) return;
      button._relayThemeBound = true;
      button.addEventListener('click', function () {
        applyTheme(button.getAttribute('data-theme-choice'));
      });
    });
    document.querySelectorAll('[data-action="toggle-theme"]').forEach(function (button) {
      if (button._relayThemeBound) return;
      button._relayThemeBound = true;
      button.addEventListener('click', function () {
        var next = THEME_ORDER[(THEME_ORDER.indexOf(storedTheme()) + 1) % THEME_ORDER.length];
        applyTheme(next);
      });
    });
  }

  var copyActionsBound = false;
  var copyAnnounceTimer = 0;
  var copyFeedbackTimer = 0;

  function copyAnnouncer() {
    var region = document.querySelector('[data-copy-announcer]');
    if (!region) {
      region = document.createElement('span');
      region.className = 'sr-only';
      region.setAttribute('data-copy-announcer', '');
      region.setAttribute('role', 'status');
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'true');
      (document.querySelector('.app') || document.body).appendChild(region);
    }
    return region;
  }

  function announceCopy(text) {
    var region = copyAnnouncer();
    if (copyAnnounceTimer) window.clearTimeout(copyAnnounceTimer);
    region.textContent = '';
    copyAnnounceTimer = window.setTimeout(function () {
      copyAnnounceTimer = 0;
      var current = document.querySelector('[data-copy-announcer]');
      if (current) current.textContent = text;
    }, 30);
  }

  function showCopyFeedback(text, isError) {
    var host = document.querySelector('.app > .main > .composer');
    if (!host) host = document.querySelector('.app > .main') || document.querySelector('.app') || document.body;
    var box = host.querySelector(':scope > [data-copy-feedback]');
    if (!box) {
      box = document.createElement('p');
      box.className = 'banner copy-feedback';
      box.setAttribute('data-copy-feedback', '');
      host.insertBefore(box, host.firstChild);
    }
    box.classList.toggle('is-error', Boolean(isError));
    box.setAttribute('role', isError ? 'alert' : 'status');
    box.setAttribute('aria-live', isError ? 'assertive' : 'polite');
    box.setAttribute('aria-atomic', 'true');
    box.textContent = text;
    if (copyFeedbackTimer) window.clearTimeout(copyFeedbackTimer);
    copyFeedbackTimer = window.setTimeout(function () {
      copyFeedbackTimer = 0;
      if (box && box.parentNode) box.remove();
    }, isError ? 3600 : 2200);
  }

  function legacyCopyText(text) {
    var active = document.activeElement;
    var selection = null;
    if (active && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
      try {
        selection = [active.selectionStart, active.selectionEnd];
      } catch (error) {
        selection = null;
      }
    }
    var area = document.createElement('textarea');
    area.value = String(text ?? '');
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.tabIndex = -1;
    area.className = 'copy-fallback';
    document.body.appendChild(area);
    var ok = false;
    try {
      area.focus({ preventScroll: true });
      area.select();
      ok = document.execCommand('copy');
    } catch (error) {
      ok = false;
    }
    area.remove();
    if (active && active.isConnected && typeof active.focus === 'function') {
      try {
        active.focus({ preventScroll: true });
        if (selection && typeof active.setSelectionRange === 'function') active.setSelectionRange(selection[0], selection[1]);
      } catch (error) {
        /* focus restore is best-effort */
      }
    }
    return ok;
  }

  function writeClipboardText(text) {
    var fallback = function () {
      if (legacyCopyText(text)) return Promise.resolve();
      return Promise.reject(new Error('copy_failed'));
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        return Promise.resolve(navigator.clipboard.writeText(text)).catch(fallback);
      } catch (error) {
        return fallback();
      }
    }
    return fallback();
  }

  /**
   * Copy fetched text while the click's user gesture is still active.
   * ClipboardItem accepts a promise, so navigator.clipboard.write() is called
   * synchronously before any await; if that path is unavailable/rejected we
   * fall back to fetch-then-write and finally a legacy textarea copy.
   */
  function copyFetchedText(textPromise) {
    var promise = Promise.resolve(textPromise);
    if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof window.ClipboardItem === 'function') {
      try {
        var blobPromise = promise.then(function (text) {
          return new Blob([String(text ?? '')], { type: 'text/plain' });
        });
        blobPromise.catch(function () {});
        var clipboardWrite = navigator.clipboard.write([new window.ClipboardItem({ 'text/plain': blobPromise })]);
        return Promise.resolve(clipboardWrite).catch(function (error) {
          return promise.then(writeClipboardText).catch(function () {
            throw error || new Error('copy_failed');
          });
        });
      } catch (error) {
        /* fall through to fetch-then-write */
      }
    }
    return promise.then(writeClipboardText);
  }

  function fetchCopyText(url) {
    return fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json', 'X-Relay-Client': CLIENT_ID },
    }).then(function (response) {
      return response.json().then(
        function (data) {
          if (!response.ok || !data || data.ok !== true || typeof data.text !== 'string' || data.text === '') {
            throw new Error((data && data.error) || 'copy_failed');
          }
          return data.text;
        },
        function () {
          throw new Error('copy_failed');
        },
      );
    });
  }

  function handleCopyMessage(button) {
    var chatId = currentMainChatId();
    var messageId = button.getAttribute('data-copy-message') || '';
    if (!chatId || !messageId || button.classList.contains('is-copying')) return;
    if (button._relayCopyTimer) {
      window.clearTimeout(button._relayCopyTimer);
      button._relayCopyTimer = null;
    }
    button.classList.remove('is-copied', 'is-copy-error');
    button.classList.add('is-copying');
    var textPromise = fetchCopyText('/chats/' + encodeURIComponent(chatId) + '/messages/' + encodeURIComponent(messageId) + '/copy');
    copyFetchedText(textPromise).then(
      function () {
        button.classList.remove('is-copying');
        button.classList.add('is-copied');
        button._relayCopyTimer = window.setTimeout(function () {
          button.classList.remove('is-copied');
          button._relayCopyTimer = null;
        }, 1600);
        announceCopy('Message copied');
      },
      function () {
        button.classList.remove('is-copying', 'is-copied');
        button.classList.add('is-copy-error');
        button._relayCopyTimer = window.setTimeout(function () {
          button.classList.remove('is-copy-error');
          button._relayCopyTimer = null;
        }, 1600);
        showCopyFeedback("Copy failed", true);
      },
    );
  }

  function handleCopyChat(button) {
    var menu = button.closest ? button.closest('details.menu') : null;
    var focusWasInMenu = Boolean(menu && document.activeElement && menu.contains(document.activeElement));
    if (menu) menu.removeAttribute('open');
    if (focusWasInMenu) {
      var summary = menu.querySelector(':scope > summary');
      if (summary && typeof summary.focus === 'function') summary.focus({ preventScroll: true });
    }
    var chatId = button.getAttribute('data-copy-chat') || currentMainChatId();
    if (!chatId || button.classList.contains('is-copying')) return;
    button.classList.add('is-copying');
    var textPromise = fetchCopyText('/chats/' + encodeURIComponent(chatId) + '/copy');
    copyFetchedText(textPromise).then(
      function () {
        button.classList.remove('is-copying');
        showCopyFeedback('Chat copied', false);
      },
      function () {
        button.classList.remove('is-copying');
        showCopyFeedback("Copy failed", true);
      },
    );
  }

  function setupCopyActions() {
    if (copyActionsBound) return;
    copyActionsBound = true;
    document.addEventListener('click', function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var copyMessage = target.closest('[data-copy-message]');
      if (copyMessage) {
        event.preventDefault();
        handleCopyMessage(copyMessage);
        return;
      }
      var copyChat = target.closest('[data-copy-chat]');
      if (copyChat) {
        event.preventDefault();
        handleCopyChat(copyChat);
      }
    });
    document.addEventListener(
      'pointerdown',
      function (event) {
        var target = event.target;
        var control = target && target.closest ? target.closest('[data-copy-message], [data-copy-chat]') : null;
        if (!control) return;
        var active = document.activeElement;
        if (active && active !== control && active.matches && active.matches('textarea, input, [contenteditable="true"]')) {
          event.preventDefault();
        }
      },
      { capture: true, passive: false },
    );
  }

  function setupCopy() {
    document.querySelectorAll('[data-copy]').forEach(function (button) {
      if (button._relayCopyBound) return;
      button._relayCopyBound = true;
      var label = button.querySelector('span:not(.copy-icon):not(.check-icon)');
      var original = label ? label.textContent : '';
      var timer = null;
      button.addEventListener('click', function () {
        var value = button.getAttribute('data-copy') || '';
        var finish = function (ok) {
          if (label) label.textContent = ok ? 'Copied' : 'Copy failed';
          if (ok) button.classList.add('is-copied');
          else button.classList.remove('is-copied');
          if (timer) window.clearTimeout(timer);
          timer = window.setTimeout(function () {
            if (label) label.textContent = original;
            button.classList.remove('is-copied');
          }, 1600);
        };
        writeClipboardText(value).then(
          function () {
            finish(true);
          },
          function () {
            finish(false);
          },
        );
      });
    });
  }

  function clearReactionError() {
    var box = document.querySelector('[data-reaction-error]');
    if (box) box.remove();
  }

  function showReactionError(message) {
    var composer = document.querySelector('.app > .main > .composer');
    if (!composer) return;
    var box = composer.querySelector('[data-reaction-error]');
    if (!box) {
      box = document.createElement('p');
      box.className = 'banner';
      box.setAttribute('role', 'alert');
      box.setAttribute('data-reaction-error', '');
      composer.insertBefore(box, composer.firstChild);
    }
    box.textContent = message || 'Reaction not saved';
  }

  function messageBubbleEl(message) {
    return (message && message.querySelector(':scope > .msg-bubble-wrap > .msg-bubble')) || message;
  }

  function insertReactionContainer(message, node) {
    var bubble = messageBubbleEl(message);
    if (!bubble) return;
    var attachments = bubble.querySelector(':scope > .msg-attachments');
    if (attachments) bubble.insertBefore(node, attachments);
    else bubble.appendChild(node);
  }

  function readReactionGroups(message) {
    var bubble = messageBubbleEl(message);
    var groups = {};
    if (!bubble) return groups;
    bubble.querySelectorAll(':scope > .msg-reactions .msg-reaction-chip').forEach(function (chip) {
      var key = chip.getAttribute('data-reaction') || '';
      if (!key) return;
      var actors = [];
      try {
        var parsed = JSON.parse(chip.getAttribute('data-actors') || '[]');
        if (Array.isArray(parsed)) {
          actors = parsed.filter(function (name) {
            return typeof name === 'string';
          });
        }
      } catch (error) {
        actors = [];
      }
      groups[key] = {
        key: key,
        label: chip.getAttribute('data-label') || key,
        actors: actors,
        ownerReacted: chip.classList.contains('is-owner'),
      };
    });
    return groups;
  }

  function currentOwnerReaction(message) {
    var bubble = messageBubbleEl(message);
    var chip = bubble ? bubble.querySelector(':scope > .msg-reactions .msg-reaction-chip.is-owner') : null;
    return chip ? chip.getAttribute('data-reaction') || null : null;
  }

  function syncReactionPicker(message, activeKey) {
    message.querySelectorAll('.msg-react-option').forEach(function (button) {
      var key = button.getAttribute('data-reaction-key') || '';
      var on = Boolean(activeKey && key === activeKey);
      button.classList.toggle('is-active', on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
      var label = button.getAttribute('data-reaction-label') || '';
      var meaning = button.getAttribute('data-reaction-meaning') || '';
      if (label && meaning) {
        button.setAttribute('title', label + ' — ' + meaning + (on ? ' Click again to remove.' : ''));
      }
    });
  }

  function cloneReactionIcon(message, key, className) {
    if (!message) return null;
    var source = message.querySelector('.msg-react-option[data-reaction-key="' + key + '"] .reaction-icon');
    if (!source) return null;
    var icon = source.cloneNode(true);
    icon.classList.remove('msg-react-icon');
    if (className) icon.classList.add(className);
    return icon;
  }

  function reactionSummaryLabel(group) {
    var names = group.actors || [];
    if (names.length > REACTION_NAMES_VISIBLE) {
      return (
        group.label +
        ': ' +
        names.slice(0, REACTION_NAMES_VISIBLE).join(', ') +
        ' and ' +
        (names.length - REACTION_NAMES_VISIBLE) +
        ' more'
      );
    }
    return group.label + ': ' + names.join(', ');
  }

  function toggleReactionMore(button) {
    var row = button.closest ? button.closest('.msg-reaction-person') : null;
    var rest = row ? row.querySelector('.msg-reaction-rest') : null;
    if (!rest) return;
    var next = button.getAttribute('aria-expanded') !== 'true';
    rest.hidden = !next;
    button.setAttribute('aria-expanded', next ? 'true' : 'false');
    button.textContent = next ? 'Show less' : button.getAttribute('data-more-label') || '+more';
    var label = next ? button.getAttribute('data-less-aria') : button.getAttribute('data-more-aria');
    if (label) button.setAttribute('aria-label', label);
  }

  function buildReactionChips(groups, pendingKey, message) {
    var details = document.createElement('details');
    details.className = 'menu msg-reactions';
    details.setAttribute('data-reaction-summary', '');
    var summary = document.createElement('summary');
    summary.className = 'msg-reactions-summary';
    var people = document.createElement('div');
    people.className = 'msg-reaction-people';
    people.setAttribute('role', 'group');
    people.setAttribute('aria-label', 'Who reacted');
    var summaryLabels = [];
    var hasPending = false;
    REACTION_ORDER.forEach(function (key) {
      var group = groups[key];
      if (!group) return;
      var pending = Boolean(pendingKey && key === pendingKey && group.ownerReacted);
      if (pending) hasPending = true;
      var names = group.actors.join(', ');
      var label = reactionSummaryLabel(group);
      var chip = document.createElement('span');
      chip.className = 'msg-reaction-chip' + (group.ownerReacted ? ' is-owner' : '') + (pending ? ' is-pending' : '');
      chip.setAttribute('data-reaction', key);
      chip.setAttribute('data-label', group.label);
      chip.setAttribute('data-actors', JSON.stringify(group.actors));
      chip.setAttribute('title', label);
      chip.setAttribute('aria-label', label);
      var icon = cloneReactionIcon(message, key, 'msg-reaction-icon');
      if (icon) chip.appendChild(icon);
      summary.appendChild(chip);
      var row = document.createElement('span');
      row.className = 'msg-reaction-person';
      var rowIcon = cloneReactionIcon(message, key, 'msg-reaction-person-icon');
      if (rowIcon) row.appendChild(rowIcon);
      var rowNames = document.createElement('span');
      rowNames.className = 'msg-reaction-names';
      if (group.actors.length > REACTION_NAMES_VISIBLE) {
        var visible = document.createElement('span');
        visible.className = 'msg-reaction-visible';
        visible.textContent = group.actors.slice(0, REACTION_NAMES_VISIBLE).join(', ');
        var rest = document.createElement('span');
        rest.className = 'msg-reaction-rest';
        rest.hidden = true;
        rest.textContent = ', ' + group.actors.slice(REACTION_NAMES_VISIBLE).join(', ');
        var extra = group.actors.length - REACTION_NAMES_VISIBLE;
        var moreLabel = '+' + extra + ' more';
        var showLabel = 'Show all ' + group.actors.length + ' people who reacted with ' + group.label;
        var lessLabel = 'Show fewer people who reacted with ' + group.label;
        var more = document.createElement('button');
        more.type = 'button';
        more.className = 'msg-reaction-more';
        more.setAttribute('data-reaction-more', '');
        more.setAttribute('aria-expanded', 'false');
        more.setAttribute('data-more-label', moreLabel);
        more.setAttribute('data-more-aria', showLabel);
        more.setAttribute('data-less-aria', lessLabel);
        more.setAttribute('aria-label', showLabel);
        more.textContent = moreLabel;
        rowNames.appendChild(visible);
        rowNames.appendChild(rest);
        rowNames.appendChild(document.createTextNode(' '));
        rowNames.appendChild(more);
      } else {
        rowNames.textContent = names;
      }
      row.appendChild(rowNames);
      people.appendChild(row);
      summaryLabels.push(label);
    });
    summary.setAttribute('aria-label', summaryLabels.join('. ') + '. Show who reacted.');
    details.appendChild(summary);
    details.appendChild(people);
    if (hasPending) {
      details.classList.add('is-pending');
      details.setAttribute('aria-busy', 'true');
    }
    return details;
  }

  function restoreReactions(message, snapshot) {
    var bubble = messageBubbleEl(message);
    var current = bubble ? bubble.querySelector(':scope > .msg-reactions') : null;
    if (snapshot && snapshot.html) {
      var template = document.createElement('template');
      template.innerHTML = snapshot.html;
      var restored = template.content.querySelector('.msg-reactions');
      if (current) current.replaceWith(restored);
      else if (restored) insertReactionContainer(message, restored);
    } else if (current) {
      current.remove();
    }
  }

  function applyOptimisticReaction(message, key, label, ownerName) {
    var groups = readReactionGroups(message);
    var currentKey = currentOwnerReaction(message);
    var removing = currentKey === key;
    if (currentKey) {
      var previous = groups[currentKey];
      if (previous) {
        previous.ownerReacted = false;
        previous.actors = previous.actors.filter(function (name) {
          return name !== ownerName;
        });
        if (!previous.actors.length) delete groups[currentKey];
      }
    }
    if (!removing) {
      var next = groups[key] || { key: key, label: label, actors: [], ownerReacted: false };
      if (!next.label) next.label = label;
      if (ownerName && next.actors.indexOf(ownerName) === -1) next.actors.push(ownerName);
      next.ownerReacted = true;
      groups[key] = next;
    }
    var bubble = messageBubbleEl(message);
    var existing = bubble ? bubble.querySelector(':scope > .msg-reactions') : null;
    var hasAny = REACTION_ORDER.some(function (orderKey) {
      return Boolean(groups[orderKey]);
    });
    if (!hasAny) {
      if (existing) existing.remove();
    } else {
      var container = buildReactionChips(groups, removing ? '' : key, message);
      if (existing) existing.replaceWith(container);
      else insertReactionContainer(message, container);
    }
    return removing ? null : key;
  }

  function submitReactionForm(form, submitter) {
    var message = form.closest('.msg[data-message-id]');
    if (!message) return;
    var messageId = message.getAttribute('data-message-id') || '';
    if (!messageId || pendingReactionMessages.has(messageId)) return;
    var reactionInput = form.querySelector('input[name="reaction"]');
    var key = reactionInput ? reactionInput.value : '';
    var button = form.querySelector('.msg-react-option') || submitter;
    if (!key || !button) return;
    var label = button.getAttribute('data-reaction-label') || key;
    var menu = form.closest('details.msg-react-menu');
    var ownerName = menu ? menu.getAttribute('data-owner-name') || '' : '';
    var messageBubble = messageBubbleEl(message);
    var current = messageBubble ? messageBubble.querySelector(':scope > .msg-reactions') : null;
    var snapshot = current ? { html: current.outerHTML } : null;
    var previousOwnerKey = currentOwnerReaction(message);
    if (menu) menu.removeAttribute('open');
    var toggle = message.querySelector('[data-react-toggle]');
    if (toggle && typeof toggle.focus === 'function') toggle.focus({ preventScroll: true });
    pendingReactionMessages.add(messageId);
    message.classList.add('is-reacting');
    clearReactionError();
    var optimisticOwnerKey = applyOptimisticReaction(message, key, label, ownerName);
    syncReactionPicker(message, optimisticOwnerKey);

    var body = new URLSearchParams();
    body.append('csrf', ((form.querySelector('input[name="csrf"]') || {}).value || ''));
    body.append('reaction', key);
    fetch(form.action, {
      method: 'POST',
      headers: { Accept: 'application/json', 'X-Relay-Client': CLIENT_ID },
      body: body,
      credentials: 'same-origin',
    })
      .then(function (response) {
        return response.text().then(function (text) {
          var data = null;
          try {
            data = JSON.parse(text);
          } catch (error) {
            data = null;
          }
          return { ok: response.ok, status: response.status, data: data };
        });
      })
      .then(function (result) {
        if (!result.ok || !result.data || !result.data.ok) {
          if (message.isConnected) {
            restoreReactions(message, snapshot);
            syncReactionPicker(message, previousOwnerKey);
            showReactionError((result.data && result.data.message) || 'Reaction not saved');
          }
          return;
        }
        if (!message.isConnected) return;
        var bubbleNow = messageBubbleEl(message);
        var existing = bubbleNow ? bubbleNow.querySelector(':scope > .msg-reactions') : null;
        var html = result.data.reactions_html || '';
        if (html) {
          var template = document.createElement('template');
          template.innerHTML = html;
          var fresh = template.content.querySelector('.msg-reactions');
          if (existing && fresh) existing.replaceWith(fresh);
          else if (existing && !fresh) existing.remove();
          else if (!existing && fresh) insertReactionContainer(message, fresh);
        } else if (existing) {
          existing.remove();
        }
        syncReactionPicker(message, result.data.owner_reaction || null);
        clearReactionError();
      })
      .catch(function () {
        if (message.isConnected) {
          restoreReactions(message, snapshot);
          syncReactionPicker(message, previousOwnerKey);
          showReactionError('Reaction not saved');
        }
      })
      .then(function () {
        pendingReactionMessages.delete(messageId);
        message.classList.remove('is-reacting');
        if (pendingReactionMessages.size === 0) resumePendingLiveRefresh();
      });
  }

  function setupMenus() {
    document.addEventListener('click', function (event) {
      var more = event.target && event.target.closest ? event.target.closest('[data-reaction-more]') : null;
      if (more) {
        event.preventDefault();
        toggleReactionMore(more);
        return;
      }
      document.querySelectorAll('details.menu[open], details.chat-row-menu[open]').forEach(function (menu) {
        if (!menu.contains(event.target)) menu.removeAttribute('open');
      });
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      var openMenus = document.querySelectorAll('details.menu[open], details.chat-row-menu[open]');
      if (!openMenus.length) return;
      openMenus.forEach(function (menu) {
        menu.removeAttribute('open');
      });
      event._relayMenuClosed = true;
    });
    document.addEventListener(
      'toggle',
      function (event) {
        var menu = event.target;
        if (!menu || !menu.matches || !menu.matches('details.menu, details.chat-row-menu')) return;
        if (!menu.open) resumePendingLiveRefresh();
      },
      true,
    );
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

  function closeEndChatDialog(restoreFocus) {
    var modal = document.querySelector('[data-end-chat-modal]');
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

  function closeInviteDialog(restoreFocus) {
    var modal = document.querySelector('[data-invite-modal]');
    if (!modal || modal.hidden) return false;
    var trigger = modal._relayTrigger;
    modal.hidden = true;
    modal._relayTrigger = null;
    document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && typeof trigger.focus === 'function') {
      trigger.focus({ preventScroll: true });
    }
    return true;
  }

  function setupInvite() {
    var modal = document.querySelector('[data-invite-modal]');
    if (!modal) return;
    if (!modal._relayInviteBound) {
      modal._relayInviteBound = true;
      modal.hidden = true;
      var close = modal.querySelector('[data-invite-close]');
      if (close) {
        close.addEventListener('click', function () {
          closeInviteDialog(true);
        });
      }
      var share = modal.querySelector('[data-action="share-invite"]');
      if (share) {
        var label = share.querySelector('span');
        var original = label ? label.textContent : '';
        var timer = null;
        share.addEventListener('click', function () {
          var text = modal.getAttribute('data-invite-message') || '';
          var done = function () {
            if (label) label.textContent = 'Copied';
            share.classList.add('is-copied');
            if (timer) window.clearTimeout(timer);
            timer = window.setTimeout(function () {
              if (label) label.textContent = original;
              share.classList.remove('is-copied');
            }, 1600);
          };
          var copyFallback = function () {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(text).then(done, function () {});
            }
          };
          if (navigator.share) {
            navigator.share({ title: 'Relay', text: text }).catch(function (error) {
              if (error && error.name === 'AbortError') return;
              copyFallback();
            });
          } else {
            copyFallback();
          }
        });
      }
    }
    document.querySelectorAll('[data-action="open-invite"]').forEach(function (button) {
      if (button._relayInviteOpenBound) return;
      button._relayInviteOpenBound = true;
      button.addEventListener('click', function (event) {
        event.preventDefault();
        closeOpenPanel();
        modal._relayTrigger = button;
        modal.hidden = false;
        document.body.classList.add('modal-open');
        var copy = modal.querySelector('[data-copy]');
        if (copy) copy.focus({ preventScroll: true });
      });
    });
  }

  function setupDeleteConfirm() {
    var endModal = document.querySelector('[data-end-chat-modal]');
    if (endModal && !endModal._relayDeleteBound) {
      endModal._relayDeleteBound = true;
      var endCancel = endModal.querySelector('[data-end-chat-cancel]');
      var endConfirm = endModal.querySelector('[data-end-chat-confirm]');
      if (endCancel) {
        endCancel.addEventListener('click', function () {
          closeEndChatDialog(true);
        });
      }
      if (endConfirm) {
        endConfirm.addEventListener('click', function () {
          if (endModal._submitting) return;
          var form = endModal._relayForm;
          if (!form) return;
          endModal._submitting = true;
          endConfirm.disabled = true;
          markButtonBusy(endConfirm);
          form._relayModalBusyButton = endConfirm;
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.submit();
        });
      }
    }
    document.querySelectorAll('[data-end-chat-form]').forEach(function (form) {
      if (form._relayCloseBound) return;
      form._relayCloseBound = true;
      var trigger = form.querySelector('[data-end-chat-trigger]');
      if (!trigger || !endModal) return;
      trigger.addEventListener('click', function (event) {
        event.preventDefault();
        var menu = trigger.closest('details.chat-actions');
        if (menu) menu.removeAttribute('open');
        endModal._relayForm = form;
        endModal._relayTrigger = trigger;
        endModal._submitting = false;
        endModal.hidden = false;
        document.body.classList.add('modal-open');
        var confirm = endModal.querySelector('[data-end-chat-confirm]');
        if (confirm) {
          confirm.disabled = false;
          clearButtonBusy(confirm);
          confirm.focus({ preventScroll: true });
        }
      });
    });

    var modal = document.querySelector('[data-share-delete-modal]');
    if (modal && !modal._relayDeleteBound) {
      modal._relayDeleteBound = true;
      var cancelButton = modal.querySelector('[data-share-delete-cancel]');
      var confirmButton = modal.querySelector('[data-share-delete-confirm]');
      if (cancelButton) {
        cancelButton.addEventListener('click', function () {
          closeShareDeleteDialog(true);
        });
      }
      if (confirmButton) {
        confirmButton.addEventListener('click', function () {
          if (modal._submitting) return;
          var form = modal._relayForm;
          if (!form) return;
          modal._submitting = true;
          confirmButton.disabled = true;
          markButtonBusy(confirmButton);
          form._relayModalBusyButton = confirmButton;
          if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.submit();
        });
      }
    }

    document.querySelectorAll('[data-delete-form]').forEach(function (form) {
      if (form._relayDeleteBound) return;
      form._relayDeleteBound = true;
      var trigger = form.querySelector('[data-delete-trigger]');
      var confirm = form.querySelector('[data-delete-confirm]');
      if (!trigger || !confirm) return;
      var actionMessage = form.closest('.msg');
      var timer = null;
      trigger.addEventListener('click', function (event) {
        event.preventDefault();
        if (form.getAttribute('data-shared') === 'true' && modal) {
          modal._relayForm = form;
          modal._relayTrigger = trigger;
          modal._submitting = false;
          modal.hidden = false;
          document.body.classList.add('modal-open');
          var modalConfirm = modal.querySelector('[data-share-delete-confirm]');
          if (modalConfirm) {
            modalConfirm.disabled = false;
            clearButtonBusy(modalConfirm);
            modalConfirm.focus({ preventScroll: true });
          }
          return;
        }
        trigger.hidden = true;
        confirm.hidden = false;
        confirm.disabled = false;
        clearButtonBusy(confirm);
        confirm.focus();
        if (actionMessage) positionMessageActions(actionMessage);
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          confirm.hidden = true;
          confirm.disabled = false;
          clearButtonBusy(confirm);
          trigger.hidden = false;
          if (actionMessage) positionMessageActions(actionMessage);
        }, 4000);
      });
      confirm.addEventListener('click', function () {
        if (timer) {
          window.clearTimeout(timer);
          timer = null;
        }
      });
    });
  }

  function setupRetention() {
    var modal = document.querySelector('[data-retention-modal]');
    var form = document.querySelector('[data-retention-form]');
    if (modal && form && !modal._relayRetentionBound) {
      modal._relayRetentionBound = true;
      if (!modal.hidden) document.body.classList.add('modal-open');
      var cancel = modal.querySelector('[data-retention-cancel]');
      if (cancel) cancel.addEventListener('click', function () {
        modal.hidden = true;
        document.body.classList.remove('modal-open');
      });
      form.addEventListener('submit', function (event) {
        var select = form.querySelector('[data-retention-select]');
        if (!select) return;
        var option = select.options[select.selectedIndex];
        var overAge = option ? Number(option.getAttribute('data-overage') || 0) : 0;
        if (!select.value || overAge < 1) return;
        event.preventDefault();
        var desc = modal.querySelector('[data-retention-desc]');
        if (desc) desc.textContent = overAge + (overAge === 1 ? ' chat' : ' chats') + ' inactive for over ' + option.textContent + ' will be deleted when you save this setting. Pinned chats, public chats and chats with their own setting are not affected.';
        var days = modal.querySelector('[data-retention-confirm-days]');
        if (days) days.value = select.value;
        modal.hidden = false;
        document.body.classList.add('modal-open');
      });
    }
    var unpinModal = document.querySelector('[data-unpin-retention-modal]');
    if (!unpinModal) return;
    if (!unpinModal._relayRetentionBound) {
      unpinModal._relayRetentionBound = true;
      var unpinCancel = unpinModal.querySelector('[data-unpin-retention-cancel]');
      if (unpinCancel) unpinCancel.addEventListener('click', function () {
        unpinModal.hidden = true;
        unpinModal._relayForm = null;
        document.body.classList.remove('modal-open');
      });
      var unpinConfirm = unpinModal.querySelector('[data-unpin-retention-confirm]');
      if (unpinConfirm) unpinConfirm.addEventListener('click', function () {
        var target = unpinModal._relayForm;
        if (!target) return;
        var flag = document.createElement('input');
        flag.type = 'hidden';
        flag.name = 'confirm_unpin';
        flag.value = '1';
        target.appendChild(flag);
        if (typeof target.requestSubmit === 'function') target.requestSubmit();
        else target.submit();
      });
    }
    document.querySelectorAll('form[data-retention-unpin]').forEach(function (pinForm) {
      if (pinForm._relayRetentionBound) return;
      pinForm._relayRetentionBound = true;
      pinForm.addEventListener('submit', function (event) {
        if (pinForm.querySelector('input[name="confirm_unpin"]')) return;
        event.preventDefault();
        var desc = unpinModal.querySelector('[data-unpin-retention-desc]');
        var confirmBtn = unpinModal.querySelector('[data-unpin-retention-confirm]');
        var quick = pinForm.getAttribute('data-retention-unpin-quick') === '1';
        if (confirmBtn) confirmBtn.textContent = 'Unpin and delete';
        if (desc) desc.textContent = quick
          ? 'This quick chat is past its delete time and is pinned. If you unpin it, the next cleanup will delete it. To keep it, leave it pinned or set its chat deletion to Never in Chat settings.'
          : 'This chat has been inactive longer than its delete period of ' + pinForm.getAttribute('data-retention-unpin') + '. Unpinning it will delete it. To keep it, leave it pinned or change this chat\'s deletion setting in Chat settings.';
        unpinModal._relayForm = pinForm;
        unpinModal.hidden = false;
        document.body.classList.add('modal-open');
      });
    });
  }

  function setupMessageRetention() {
    var modal = document.querySelector('[data-message-retention-modal]');
    var form = document.querySelector('[data-message-retention-form]');
    if (modal && !modal._relayMessageRetentionBound) {
      modal._relayMessageRetentionBound = true;
      if (!modal.hidden) document.body.classList.add('modal-open');
      var cancel = modal.querySelector('[data-message-retention-cancel]');
      if (cancel) cancel.addEventListener('click', function () {
        modal.hidden = true;
        document.body.classList.remove('modal-open');
      });
    }
    if (form && modal && !form._relayMessageRetentionBound) {
      form._relayMessageRetentionBound = true;
      form.addEventListener('submit', function (event) {
        var select = form.querySelector('[data-message-retention-select]');
        if (!select) return;
        var option = select.options[select.selectedIndex];
        var oldCount = option ? Number(option.getAttribute('data-old-count') || 0) : 0;
        if (!select.value || oldCount < 1) return;
        event.preventDefault();
        var desc = modal.querySelector('[data-message-retention-desc]');
        if (desc) desc.textContent = oldCount + (oldCount === 1 ? ' message' : ' messages') + ' older than ' + option.textContent + ' will be deleted from chats using the global setting. Shared chats and chats with their own setting are not affected.';
        var days = modal.querySelector('[data-message-retention-confirm-days]');
        if (days) days.value = select.value;
        modal.hidden = false;
        document.body.classList.add('modal-open');
      });
    }
  }

  var shortenBound = false;

  function updateShortenCount(modal) {
    var select = modal.querySelector('[data-shorten-days]');
    var countNode = modal.querySelector('[data-shorten-count]');
    var submit = modal.querySelector('[data-shorten-submit]');
    if (!select || !countNode) return;
    var days = select.value;
    var option = select.options[select.selectedIndex];
    var label = option ? option.textContent : days;
    if (modal._relayCountError) {
      countNode.textContent = 'Could not count messages right now. Deleting will remove every message older than ' + label + ' in this chat.';
      if (submit) submit.disabled = false;
      return;
    }
    if (!modal._relayCounts) {
      countNode.textContent = 'Counting messages older than ' + label + '…';
      if (submit) submit.disabled = false;
      return;
    }
    var count = Number(modal._relayCounts[days] || 0);
    if (count > 0) {
      countNode.textContent = count + (count === 1 ? ' message' : ' messages') + ' older than ' + label + ' will be deleted from this chat, including their attachments.';
      if (submit) submit.disabled = false;
    } else {
      countNode.textContent = 'No messages older than ' + label + ' in this chat.';
      if (submit) submit.disabled = true;
    }
  }

  function updateShortenAutoHint(modal) {
    var select = modal.querySelector('[data-shorten-auto-select]');
    var hint = modal.querySelector('[data-shorten-auto-hint]');
    if (!select || !hint) return;
    var globalLabel = modal.getAttribute('data-global-label') || 'Off';
    var value = select.value;
    var text;
    if (value === 'inherit') {
      text = 'Using the Settings default (' + globalLabel + ').';
    } else if (value === '0') {
      text = 'Custom for this chat: Off. The Settings default (' + globalLabel + ') does not apply here.';
    } else {
      var option = select.options[select.selectedIndex];
      text = 'Custom for this chat: ' + (option ? option.textContent : value) + '. The Settings default (' + globalLabel + ') does not apply here.';
    }
    hint.textContent = text + (modal._relayPublic
      ? ' Shared chats are never deleted automatically.'
      : ' Saving a period also deletes older messages now.');
  }

  function setShortenStatus(modal, text, isError) {
    var node = modal.querySelector('[data-shorten-save-status]');
    if (!node) return;
    node.textContent = text || '';
    node.hidden = !text;
    node.classList.toggle('is-error', Boolean(isError));
  }

  function clearShortenSavedLabel(modal) {
    if (modal._relaySavedTimer) {
      clearTimeout(modal._relaySavedTimer);
      modal._relaySavedTimer = null;
    }
    var submit = modal.querySelector('[data-shorten-auto-form] button[type="submit"]');
    if (submit && submit._relaySavedLabel) {
      submit.textContent = 'Save';
      submit._relaySavedLabel = false;
    }
  }

  function showShortenSavedLabel(modal) {
    clearShortenSavedLabel(modal);
    var submit = modal.querySelector('[data-shorten-auto-form] button[type="submit"]');
    if (!submit) return;
    submit.textContent = 'Saved';
    submit._relaySavedLabel = true;
    modal._relaySavedTimer = setTimeout(function () {
      modal._relaySavedTimer = null;
      if (submit._relaySavedLabel) {
        submit.textContent = 'Save';
        submit._relaySavedLabel = false;
      }
    }, 2500);
  }

  function shortenOptionLabel(modal, value) {
    var select = modal.querySelector('[data-shorten-auto-select]');
    if (!select) return value;
    var wanted = String(value);
    for (var i = 0; i < select.options.length; i += 1) {
      if (select.options[i].value === wanted) return select.options[i].textContent;
    }
    return value;
  }

  function syncChatSettingsRetention(chatId, data, modal) {
    var form = document.querySelector('form[action="/chats/' + chatId + '/message-retention"]');
    if (!form) return;
    var select = form.querySelector('[data-chat-message-retention-select]');
    var hint = form.querySelector('[data-chat-message-retention-hint]');
    var globalLabel = modal.getAttribute('data-global-label') || 'Off';
    var value = data.message_retention_days === null || data.message_retention_days === undefined ? 'inherit' : String(data.message_retention_days);
    if (select) {
      select.value = value;
      if (select.value !== value) select.value = 'inherit';
    }
    if (!hint) return;
    var base;
    if (value === 'inherit') base = 'Using the Settings default: ' + globalLabel + '.';
    else if (value === '0') base = 'Custom for this chat: Off. The Settings default (' + globalLabel + ') does not apply here.';
    else base = 'Custom for this chat: ' + shortenOptionLabel(modal, value) + '. The Settings default (' + globalLabel + ') does not apply here.';
    hint.textContent = base + ' ';
    var link = document.createElement('a');
    link.href = '/settings';
    link.textContent = 'Change global setting';
    hint.appendChild(link);
    var isPublic = form.getAttribute('data-public-chat') === '1' || Boolean(data.public_excluded);
    hint.appendChild(document.createTextNode(isPublic
      ? '. Shared chats are never deleted automatically.'
      : '. Saving a period also deletes older messages in this chat now and keeps deleting them automatically.'));
  }

  function closeShortenModal(modal, restoreFocus) {
    if (!modal || modal.hidden) return;
    clearShortenSavedLabel(modal);
    var trigger = modal._relayTrigger;
    modal.hidden = true;
    modal._relayChatId = '';
    modal._relayTrigger = null;
    modal._relayNeedsRefresh = false;
    document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && typeof trigger.focus === 'function') {
      trigger.focus({ preventScroll: true });
    }
    resumePendingLiveRefresh();
  }

  function openShortenModal(modal, trigger) {
    var chatId = trigger.getAttribute('data-shorten-chat') || '';
    if (!chatId) return;
    var title = trigger.getAttribute('data-chat-title') || '';
    var menu = trigger.closest('details.chat-row-menu');
    if (menu) menu.removeAttribute('open');
    modal._relayChatId = chatId;
    modal._relayTrigger = trigger;
    modal._relayCounts = null;
    modal._relayCountError = false;
    modal._relayAutoTouched = false;
    modal._relayNeedsRefresh = false;
    modal._relayPublic = false;
    var publicNote = modal.querySelector('[data-shorten-public-note]');
    if (publicNote) publicNote.hidden = true;
    clearShortenSavedLabel(modal);
    setShortenStatus(modal, '', false);
    var titleNode = modal.querySelector('[data-shorten-chat-title]');
    if (titleNode) titleNode.textContent = title;
    var form = modal.querySelector('[data-shorten-form]');
    if (form) form.setAttribute('action', '/chats/' + chatId + '/shorten');
    var autoForm = modal.querySelector('[data-shorten-auto-form]');
    if (autoForm) autoForm.setAttribute('action', '/chats/' + chatId + '/message-retention');
    var daysSelect = modal.querySelector('[data-shorten-days]');
    if (daysSelect) daysSelect.selectedIndex = 0;
    var autoSelect = modal.querySelector('[data-shorten-auto-select]');
    if (autoSelect) autoSelect.value = 'inherit';
    updateShortenAutoHint(modal);
    updateShortenCount(modal);
    modal.hidden = false;
    document.body.classList.add('modal-open');
    var closeBtn = modal.querySelector('[data-shorten-close]');
    if (closeBtn) closeBtn.focus({ preventScroll: true });
    fetch('/chats/' + encodeURIComponent(chatId) + '/shorten', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then(function (response) {
        if (!response.ok) throw new Error('bad status');
        return response.json();
      })
      .then(function (data) {
        if (modal._relayChatId !== chatId) return;
        modal._relayCounts = data.counts || {};
        modal._relayCountError = false;
        modal._relayPublic = Boolean(data.is_public);
        var publicNote = modal.querySelector('[data-shorten-public-note]');
        if (publicNote) publicNote.hidden = !modal._relayPublic;
        if (data.title && titleNode) titleNode.textContent = data.title;
        if (autoSelect && !modal._relayAutoTouched) {
          var value = data.message_retention_days === null || data.message_retention_days === undefined ? 'inherit' : String(data.message_retention_days);
          autoSelect.value = value;
          if (autoSelect.value !== value) autoSelect.value = 'inherit';
        }
        updateShortenAutoHint(modal);
        updateShortenCount(modal);
      })
      .catch(function () {
        if (modal._relayChatId !== chatId) return;
        modal._relayCountError = true;
        updateShortenCount(modal);
      });
  }

  function setupShortenChat() {
    var modal = document.querySelector('[data-shorten-modal]');
    if (modal && !modal._relayShortenBound) {
      modal._relayShortenBound = true;
      var closeBtn = modal.querySelector('[data-shorten-close]');
      if (closeBtn) closeBtn.addEventListener('click', function () { closeShortenModal(modal, true); });
      var daysSelect = modal.querySelector('[data-shorten-days]');
      if (daysSelect) daysSelect.addEventListener('change', function () { updateShortenCount(modal); });
      var autoSelect = modal.querySelector('[data-shorten-auto-select]');
      if (autoSelect) autoSelect.addEventListener('change', function () {
        modal._relayAutoTouched = true;
        clearShortenSavedLabel(modal);
        setShortenStatus(modal, '', false);
        updateShortenAutoHint(modal);
      });
      var autoForm = modal.querySelector('[data-shorten-auto-form]');
      if (autoForm) {
        autoForm.addEventListener('submit', function (event) {
          event.preventDefault();
          event.stopPropagation();
          if (autoForm._relaySaving) return;
          var chatId = modal._relayChatId || '';
          if (!chatId) return;
          var submit = autoForm.querySelector('button[type="submit"]');
          var params = new URLSearchParams(new FormData(autoForm));
          autoForm._relaySaving = true;
          clearShortenSavedLabel(modal);
          if (submit) {
            submit.disabled = true;
            markButtonBusy(submit);
          }
          setShortenStatus(modal, '', false);
          fetch('/chats/' + encodeURIComponent(chatId) + '/message-retention', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/x-www-form-urlencoded',
              'X-Relay-Client': CLIENT_ID,
            },
            body: params.toString(),
          })
            .then(function (response) {
              return response.json().catch(function () { return null; }).then(function (data) {
                if (!response.ok || !data || !data.ok) {
                  throw new Error(data && data.message ? data.message : 'Could not save. Try again.');
                }
                return data;
              });
            })
            .then(function (data) {
              if (modal._relayChatId !== chatId) return;
              modal._relayAutoTouched = false;
              var select = modal.querySelector('[data-shorten-auto-select]');
              if (select) {
                var value = data.message_retention_days === null || data.message_retention_days === undefined ? 'inherit' : String(data.message_retention_days);
                select.value = value;
                if (select.value !== value) select.value = 'inherit';
              }
              if (data.counts) modal._relayCounts = data.counts;
              updateShortenAutoHint(modal);
              updateShortenCount(modal);
              syncChatSettingsRetention(chatId, data, modal);
              var deleted = Math.max(0, Number(data.deleted) || 0);
              setShortenStatus(modal, deleted > 0
                ? 'Deleted ' + deleted + ' old message' + (deleted === 1 ? '' : 's') + ' now.'
                : '', false);
              showShortenSavedLabel(modal);
              invalidateChatPaneCache();
              modal._relayNeedsRefresh = true;
              if (livePath()) liveState.pending = true;
            })
            .catch(function (error) {
              if (modal._relayChatId !== chatId) return;
              setShortenStatus(modal, error && error.message ? error.message : 'Could not save. Try again.', true);
            })
            .then(function () {
              autoForm._relaySaving = false;
              if (submit) {
                submit.disabled = false;
                if (submit._relaySavedLabel) {
                  submit.classList.remove('is-busy');
                  submit.removeAttribute('aria-busy');
                  submit._relayBusyTarget = null;
                  submit._relayBusyOriginal = null;
                } else {
                  clearButtonBusy(submit);
                }
              }
            });
        });
      }
    }
    if (shortenBound) return;
    shortenBound = true;
    document.addEventListener('click', function (event) {
      var trigger = event.target && event.target.closest ? event.target.closest('[data-shorten-chat]') : null;
      if (!trigger) return;
      event.preventDefault();
      var currentModal = document.querySelector('[data-shorten-modal]');
      if (!currentModal) return;
      openShortenModal(currentModal, trigger);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      var currentModal = document.querySelector('[data-shorten-modal]');
      if (currentModal && !currentModal.hidden) {
        event.preventDefault();
        closeShortenModal(currentModal, true);
        return;
      }
      var globalModal = document.querySelector('[data-message-retention-modal]');
      if (globalModal && !globalModal.hidden) {
        event.preventDefault();
        globalModal.hidden = true;
        document.body.classList.remove('modal-open');
      }
    });
  }

  function setupChatOptions() {
    var form = document.querySelector('form[action="/chats"]');
    if (!form) return;
    if (form._relayChatOptionsBound) return;
    form._relayChatOptionsBound = true;
    var boxes = Array.prototype.slice.call(form.querySelectorAll('input[name="participants"]'));
    var select = form.querySelector('#who-starts');
    if (!boxes.length || !select) return;
    var sync = function () {
      var chosen = {};
      boxes.forEach(function (box) {
        if (box.checked) chosen[box.value] = true;
      });
      var chosenCount = Object.keys(chosen).length;
      var turnChoice = form.querySelector('[data-turn-mode-choice]');
      if (turnChoice) turnChoice.hidden = chosenCount < 2;
      var turnInput = form.querySelector('input[name="mode"][value="turn"]');
      var freeInput = form.querySelector('input[name="mode"][value="free"]');
      if (chosenCount < 2 && turnInput && turnInput.checked && freeInput) freeInput.checked = true;
      var firstAvailable = null;
      Array.prototype.slice.call(select.options).forEach(function (option) {
        if (!option.value) return;
        var allowed = Boolean(chosen[option.value]);
        option.hidden = !allowed;
        option.disabled = !allowed;
        if (allowed && firstAvailable === null) firstAvailable = option;
      });
      var current = select.options[select.selectedIndex];
      if ((!current || current.disabled) && firstAvailable) select.value = firstAvailable.value;
      if (!firstAvailable) select.disabled = true;
      else if (boxes.length >= 2) select.disabled = false;
    };
    form.classList.add('setup-collapsible');
    var setupToggle = form.querySelector('[data-chat-setup-toggle]');
    if (setupToggle) {
      setupToggle.addEventListener('click', function () {
        var open = form.classList.toggle('setup-open');
        setupToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
    }
    var setupValue = form.querySelector('[data-chat-setup-value]');
    var summary = form.querySelector('[data-topic-summary]');
    var heading = form.querySelector('[data-new-chat-heading]');
    var whoStartsRow = form.querySelector('.who-starts');
    var modeInputs = Array.prototype.slice.call(form.querySelectorAll('input[name="mode"]'));
    var ownerId = form.getAttribute('data-owner-id') || '';
    var storageKey = 'relay-new-chat-setup' + (ownerId ? ':' + ownerId : '');
    var saveSetup = function () {
      try {
        var checked = boxes.filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
        var mode = modeInputs.filter(function (input) { return input.checked; })[0];
        window.localStorage.setItem(storageKey, JSON.stringify({
          participants: checked,
          mode: mode ? mode.value : 'free',
          whoStarts: select.value || '',
        }));
      } catch (error) {
        /* private mode or blocked storage: keep defaults working */
      }
    };
    var stored = null;
    try {
      var raw = window.localStorage.getItem(storageKey);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') stored = parsed;
      }
    } catch (error) {
      stored = null;
    }
    var syncSummary = function () {
      var mode = modeInputs.filter(function (input) { return input.checked; })[0];
      var free = mode && mode.value === 'free';
      var chosenBoxes = boxes.filter(function (box) { return box.checked; });
      if (whoStartsRow) whoStartsRow.hidden = Boolean(free) || chosenBoxes.length < 2;
      if (heading) {
        if (chosenBoxes.length === 1) {
          var onlyLabel = chosenBoxes[0].closest('label');
          var onlyName = onlyLabel ? onlyLabel.textContent.trim() : 'agent';
          heading.textContent = 'What do you want to talk about with ' + onlyName + '?';
        } else if (chosenBoxes.length > 1) {
          heading.textContent = free ? 'What do you want to discuss with them?' : 'What should everyone take turns discussing?';
        } else {
          heading.textContent = 'Who do you want to talk to?';
        }
      }
      if (!summary) return;
      var names = chosenBoxes.map(function (box) {
        var label = box.closest('label');
        return label ? label.textContent.trim() : '';
      }).filter(Boolean);
      var starter = select.options[select.selectedIndex];
      if (setupValue) {
        var count = boxes.filter(function (box) { return box.checked; }).length;
        setupValue.textContent = count + (count === 1 ? ' agent' : ' agents') + ' · ' + (free ? 'Free' : 'Turn-based');
      }
      summary.textContent = (names.length ? names.join(' and ') : 'Nobody yet') + ' · ' + (free ? 'Free · anyone can post' : 'Turn-based' + (starter && starter.textContent ? ' · ' + starter.textContent + ' starts' : ''));
    };
    var restoredParticipants = false;
    if (stored) {
      if (Array.isArray(stored.participants)) {
        var savedIds = stored.participants.map(function (id) { return String(id); });
        var matching = boxes.filter(function (box) { return savedIds.indexOf(box.value) !== -1; });
        if (savedIds.length === 0 || matching.length > 0) {
          boxes.forEach(function (box) { box.checked = savedIds.indexOf(box.value) !== -1; });
          restoredParticipants = true;
        }
      }
      if (stored.mode === 'free' || stored.mode === 'turn') {
        modeInputs.forEach(function (input) { input.checked = input.value === stored.mode; });
      }
      if (stored.whoStarts !== undefined && stored.whoStarts !== null && stored.whoStarts !== '') {
        var savedStarter = String(stored.whoStarts);
        var hasStarter = Array.prototype.slice.call(select.options).some(function (option) { return option.value === savedStarter; });
        if (hasStarter) select.value = savedStarter;
      }
    }
    sync();
    syncSummary();
    if (restoredParticipants && boxes[0]) {
      boxes[0].dispatchEvent(new Event('change', { bubbles: true }));
    }
    boxes.forEach(function (box) {
      box.addEventListener('change', function () {
        sync();
        syncSummary();
        saveSetup();
      });
    });
    modeInputs.forEach(function (input) {
      input.addEventListener('change', function () {
        sync();
        syncSummary();
        saveSetup();
      });
    });
    select.addEventListener('change', function () {
      syncSummary();
      saveSetup();
    });
    form.addEventListener('submit', saveSetup);
  }

  function setupSharedMenu() {
    document.querySelectorAll('[data-action="open-shared-chats"]').forEach(function (button) {
      if (button._relaySharedMenuBound) return;
      button._relaySharedMenuBound = true;
      button.addEventListener('click', function () {
        if (typeof closeSidebarMenu === 'function') closeSidebarMenu(false);
        activateChatTab('chats');
        setSharedView(true);
      });
    });
    document.querySelectorAll('[data-action="show-all-chats"]').forEach(function (button) {
      if (button._relaySharedBackBound) return;
      button._relaySharedBackBound = true;
      button.addEventListener('click', function () {
        setSharedView(false);
      });
    });
  }

  function quickDraftKey(token) {
    return 'relay-quick-draft:' + String(token || '');
  }

  function clearQuickDraftsExcept(token) {
    try {
      if (!window.sessionStorage) return;
      var keep = token ? quickDraftKey(token) : '';
      var remove = [];
      for (var i = 0; i < window.sessionStorage.length; i += 1) {
        var key = window.sessionStorage.key(i);
        if (key && key.indexOf('relay-quick-draft:') === 0 && key !== keep) remove.push(key);
      }
      remove.forEach(function (key) { window.sessionStorage.removeItem(key); });
    } catch (error) {
      /* session storage unavailable: no draft persistence */
    }
  }

  function setupQuickChatSession() {
    var main = document.querySelector('[data-quick-token]');
    if (!main) {
      clearQuickDraftsExcept('');
      return;
    }
    if (main._relayQuickBound) return;
    main._relayQuickBound = true;
    var token = main.getAttribute('data-quick-token') || '';
    var closeUrl = main.getAttribute('data-quick-close');
    var heartbeatUrl = main.getAttribute('data-quick-heartbeat');
    var csrfInput = main.querySelector('input[name="csrf"]');
    var csrf = csrfInput ? csrfInput.value : '';
    if (!closeUrl || !heartbeatUrl || !csrf) return;
    clearQuickDraftsExcept(token);
    var draftKey = quickDraftKey(token);
    var draftField = main.querySelector('.composer-row textarea.composer-input');
    var closed = false;
    var saveDraft = function () {
      if (!draftField || closed) return;
      try {
        if (!window.sessionStorage) return;
        var value = draftField.value;
        if (value && value.trim() !== '') window.sessionStorage.setItem(draftKey, value);
        else window.sessionStorage.removeItem(draftKey);
      } catch (error) {
        /* private mode or storage full */
      }
    };
    var clearDraft = function () {
      try {
        if (window.sessionStorage) window.sessionStorage.removeItem(draftKey);
      } catch (error) {
        /* storage unavailable */
      }
    };
    if (draftField) {
      try {
        var storedDraft = window.sessionStorage ? window.sessionStorage.getItem(draftKey) : '';
        if (storedDraft && draftField.value === '') {
          draftField.value = storedDraft;
          grow(draftField);
        }
      } catch (error) {
        /* storage unavailable */
      }
      draftField.addEventListener('input', saveDraft);
    }
    main.addEventListener('submit', function (event) {
      var form = event.target && event.target.closest ? event.target : null;
      if (!form) return;
      if (form.closest('[data-quick-session-bar]')) {
        closed = true;
        clearDraft();
        return;
      }
      if (form.classList.contains('composer-row')) clearDraft();
    });
    var heartbeatTimer = null;
    var isCurrentQuickPage = function () {
      return !closed && main.isConnected && document.querySelector('.app > .main[data-quick-token]') === main;
    };
    var stopHeartbeat = function () {
      if (heartbeatTimer) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };
    var beat = function () {
      if (!isCurrentQuickPage()) {
        stopHeartbeat();
        return;
      }
      fetch(heartbeatUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: csrf }).toString(),
      }).then(function (response) {
        if (!isCurrentQuickPage()) {
          stopHeartbeat();
          return;
        }
        if (response.status === 404 || response.status === 403) {
          closed = true;
          stopHeartbeat();
          clearDraft();
          window.location.replace('/chats');
        }
      }).catch(function () {});
    };
    window.addEventListener('pageshow', function (event) {
      if (event.persisted) beat();
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) beat();
    });
    heartbeatTimer = window.setInterval(beat, 20000);
    var closeButton = main.querySelector('[data-quick-close-button], [data-quick-session-bar] button[type="submit"]');
    if (closeButton) {
      closeButton.addEventListener('click', function () {
        closed = true;
        clearDraft();
      });
    }
    beat();
  }

  function setupParticipantRails() {
    document.querySelectorAll('[data-participant-rail]').forEach(function (rail) {
      if (rail._relayRailBound) return;
      rail._relayRailBound = true;
      var list = rail.querySelector('[data-participant-list]');
      var left = rail.querySelector('[data-participant-scroll="-1"]');
      var right = rail.querySelector('[data-participant-scroll="1"]');
      if (!list || !left || !right) return;
      function update() {
        var overflow = list.scrollWidth > list.clientWidth + 1;
        rail.classList.toggle('has-overflow', overflow);
        left.hidden = !overflow;
        right.hidden = !overflow;
        if (!overflow) return;
        left.disabled = list.scrollLeft <= 1;
        right.disabled = list.scrollLeft + list.clientWidth >= list.scrollWidth - 1;
      }
      function scrollByDir(direction) {
        var amount = Math.max(120, Math.round(list.clientWidth * 0.75));
        if (typeof list.scrollBy === 'function') list.scrollBy({ left: direction * amount, behavior: 'smooth' });
        else list.scrollLeft += direction * amount;
      }
      left.addEventListener('click', function () {
        scrollByDir(-1);
      });
      right.addEventListener('click', function () {
        scrollByDir(1);
      });
      list.addEventListener('scroll', update, { passive: true });
      if (window.ResizeObserver) {
        rail._relayRailObserver = new ResizeObserver(update);
        rail._relayRailObserver.observe(list);
        rail._relayRailObserver.observe(rail);
      } else {
        window.addEventListener('resize', update);
      }
      update();
      if (window.requestAnimationFrame) window.requestAnimationFrame(update);
      window.setTimeout(update, 60);
      window.setTimeout(update, 250);
      if (document.fonts && document.fonts.ready && document.fonts.ready.then) document.fonts.ready.then(update);
      if (document.readyState !== 'complete') window.addEventListener('load', update, { once: true });
    });
  }

  function setupParticipantSelectAll() {
    document.querySelectorAll('[data-participant-select-all]').forEach(function (control) {
      if (control._relaySelectAllBound) return;
      control._relaySelectAllBound = true;
      var fieldset = control.closest('fieldset');
      if (!fieldset) return;
      var boxes = Array.prototype.slice.call(fieldset.querySelectorAll('input[name="participants"]'));
      if (!boxes.length) return;
      function syncControl() {
        var checked = boxes.filter(function (box) {
          return box.checked;
        }).length;
        control.checked = boxes.length > 0 && checked === boxes.length;
        control.indeterminate = false;
      }
      control.addEventListener('change', function () {
        boxes.forEach(function (box) {
          box.checked = control.checked;
        });
        syncControl();
        boxes[0].dispatchEvent(new Event('change', { bubbles: true }));
      });
      boxes.forEach(function (box) {
        box.addEventListener('change', syncControl);
      });
      syncControl();
    });
  }

  function revealRenameForm(form, input) {
    if (!form || !input) return;
    try {
      input.focus({ preventScroll: true });
    } catch (error) {
      input.focus();
    }
    input.select();
    var reveal = function () {
      if (!document.body.contains(form) || form.hidden) return;
      if (typeof form.scrollIntoView === 'function') {
        form.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
      }
    };
    reveal();
    window.requestAnimationFrame(reveal);
    window.setTimeout(reveal, 240);
    window.setTimeout(reveal, 520);
  }

  function setupChatRename() {
    function cancelRename(shell, form) {
      form.hidden = true;
      shell.classList.remove('is-renaming');
      var more = shell.querySelector('.chat-row-more');
      if (more && typeof more.focus === 'function') more.focus();
    }

    document.querySelectorAll('[data-rename-trigger]').forEach(function (button) {
      if (button._relayRenameBound) return;
      button._relayRenameBound = true;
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
        revealRenameForm(form, input);
      });
    });

    document.querySelectorAll('.chat-rename-form').forEach(function (form) {
      if (form._relayRenameBound) return;
      form._relayRenameBound = true;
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

  function setupKeyRename() {
    document.querySelectorAll('[data-key-rename-trigger]').forEach(function (button) {
      if (button._relayKeyRenameBound) return;
      button._relayKeyRenameBound = true;
      button.addEventListener('click', function () {
        var row = button.closest('.key-row');
        var form = row ? row.querySelector('.key-rename-form') : null;
        if (!form) return;
        row.classList.add('is-renaming');
        form.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        var input = form.querySelector('input[name="name"]');
        if (input) {
          input.focus();
          input.select();
          revealRenameForm(form, input);
        }
      });
    });
    document.querySelectorAll('.key-rename-form').forEach(function (form) {
      if (form._relayKeyRenameBound) return;
      form._relayKeyRenameBound = true;
      var row = form.closest('.key-row');
      var trigger = row ? row.querySelector('[data-key-rename-trigger]') : null;
      var input = form.querySelector('input[name="name"]');
      var cancel = form.querySelector('[data-key-rename-cancel]');
      var close = function () {
        form.hidden = true;
        if (row) row.classList.remove('is-renaming');
        if (trigger) {
          trigger.setAttribute('aria-expanded', 'false');
          trigger.focus({ preventScroll: true });
        }
        if (input) input.value = input.defaultValue;
      };
      if (cancel) cancel.addEventListener('click', close);
      if (input) {
        input.addEventListener('keydown', function (event) {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        });
      }
    });
  }

  function positionRowMenu(menu) {
    if (!menu || !menu.classList || !menu.classList.contains('chat-row-menu') || !menu.open) return;
    var shell = menu.closest('.chat-row-shell, .chat-group-head');
    var list = menu.closest('.chat-list');
    var popover = menu.querySelector('.chat-row-popover');
    if (!shell || !list || !popover) return;
    var rowRect = shell.getBoundingClientRect();
    var listRect = list.getBoundingClientRect();
    popover.style.removeProperty('max-height');
    popover.style.removeProperty('overflow-y');
    var menuHeight = popover.offsetHeight;
    var spaceBelow = Math.max(0, listRect.bottom - rowRect.bottom + 2);
    var spaceAbove = Math.max(0, rowRect.top - listRect.top + 2);
    var opensUp = spaceBelow < menuHeight && spaceAbove > spaceBelow;
    menu.classList.toggle('opens-up', opensUp);
    var available = Math.floor(opensUp ? spaceAbove : spaceBelow);
    if (menuHeight > available) {
      popover.style.maxHeight = Math.max(0, available) + 'px';
      popover.style.overflowY = 'auto';
    }
  }

  function positionOpenRowMenus() {
    document.querySelectorAll('details.chat-row-menu[open]').forEach(positionRowMenu);
  }

  function setupRowMenuPosition() {
    document.addEventListener(
      'toggle',
      function (event) {
        var target = event.target;
        if (!target || !target.matches) return;
        if (target.matches('details.chat-row-menu')) {
          if (target.open) {
            positionRowMenu(target);
          } else {
            var popover = target.querySelector('.chat-row-popover');
            if (popover) {
              popover.style.removeProperty('max-height');
              popover.style.removeProperty('overflow-y');
            }
          }
          return;
        }
        if (target.matches('.chat-move-menu')) {
          var parent = target.closest('details.chat-row-menu');
          if (parent && parent.open) positionRowMenu(parent);
        }
      },
      true,
    );
    document.addEventListener(
      'scroll',
      function (event) {
        var target = event.target;
        if (target && target.closest && target.closest('.chat-row-popover')) return;
        positionOpenRowMenus();
      },
      true,
    );
    window.addEventListener('resize', positionOpenRowMenus);
  }

  function dismissEditableFocus(scope) {
    var active = document.activeElement;
    if (!active || active === document.body) return;
    if (scope && (!active.closest || !active.closest(scope))) return;
    var tag = (active.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !active.isContentEditable) return;
    try {
      active.blur();
    } catch (error) {
      /* already blurred */
    }
  }

  function setSearchOverlay(open, options) {
    options = options || {};
    var overlay = document.querySelector('[data-sidebar-search]');
    var input = document.getElementById('chat-filter');
    if (!overlay || !input) return;
    var isOpen = Boolean(open);
    if (!isOpen) dismissEditableFocus('[data-sidebar-search]');
    overlay.classList.toggle('open', isOpen);
    overlay.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
    if (isOpen) overlay.removeAttribute('inert');
    else overlay.setAttribute('inert', '');
    document.body.classList.toggle('sidebar-search-open', isOpen);
    document.querySelectorAll('.sidebar-head > :not(.search-bar-overlay)').forEach(function (node) {
      if (isOpen) {
        node.setAttribute('inert', '');
        node.setAttribute('aria-hidden', 'true');
      } else {
        node.removeAttribute('inert');
        node.removeAttribute('aria-hidden');
      }
    });
    document.querySelectorAll('[data-action="open-search"]').forEach(function (button) {
      button.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
    if (isOpen && options.focus !== false) {
      input.focus({ preventScroll: true });
      if (options.select) input.select();
    }
  }

  function clearStalePhoneListDrawerState() {
    if (!isPhoneViewport() || !document.body.classList.contains('view-list')) return;
    if (drawerOpen()) closeDrawer();
    document.body.classList.remove('drawer-open');
    var app = document.querySelector('.app');
    if (app) app.classList.remove('drawer-open');
    var backdrop = document.querySelector('.drawer-backdrop');
    if (backdrop) backdrop.hidden = true;
  }

  function openSearch(options) {
    options = options || {};
    closeSidebarMenu(false);
    if (isPhoneViewport()) {
      // On phones the list is a page (not a drawer). Focus has to happen
      // synchronously inside the tap gesture or iOS will not open the keyboard.
      if (!document.body.classList.contains('view-list')) {
        navigateTo('/start#search');
        return;
      }
      clearStalePhoneListDrawerState();
      setSearchOverlay(true, options);
      return;
    }
    if (sidebarHidden()) toggleSidebar();
    setSearchOverlay(true, options);
  }

  function closeSearchOverlay(options) {
    options = options || {};
    var input = document.getElementById('chat-filter');
    var overlay = document.querySelector('[data-sidebar-search]');
    var wasOpen = Boolean(overlay && overlay.classList.contains('open'));
    if (input && options.clear !== false && input.value !== '') {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    setSearchOverlay(false);
    clearStalePhoneListDrawerState();
    if (wasOpen && options.restoreFocus) {
      var trigger = document.querySelector('[data-action="open-search"]');
      if (trigger) trigger.focus({ preventScroll: true });
    }
    return wasOpen;
  }

  function setSidebarMenuOpen(open, options) {
    options = options || {};
    var menu = document.querySelector('[data-sidebar-menu]');
    if (!menu) return false;
    var wasOpen = menu.classList.contains('open');
    var toggle = document.querySelector('[data-action="open-sidebar-menu"]');
    if (open) {
      closeSearchOverlay({ clear: false, restoreFocus: false });
      closeOpenPanel();
      menu.classList.add('open');
      menu.setAttribute('aria-hidden', 'false');
      menu.removeAttribute('inert');
      document.body.classList.add('sidebar-menu-open');
      if (toggle) toggle.setAttribute('aria-expanded', 'true');
      if (options.focus !== false) {
        var close = menu.querySelector('[data-action="close-sidebar-menu"]');
        if (close) close.focus({ preventScroll: true });
      }
    } else {
      menu.classList.remove('open');
      menu.setAttribute('aria-hidden', 'true');
      menu.setAttribute('inert', '');
      document.body.classList.remove('sidebar-menu-open');
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
      if (options.restoreFocus && toggle) toggle.focus({ preventScroll: true });
      if (wasOpen) resumePendingLiveRefresh();
    }
    return true;
  }

  function closeSidebarMenu(restoreFocus) {
    var menu = document.querySelector('[data-sidebar-menu]');
    if (!menu || !menu.classList.contains('open')) return false;
    setSidebarMenuOpen(false, { restoreFocus: !!restoreFocus });
    return true;
  }

  function sidebarMenuOpen() {
    var menu = document.querySelector('[data-sidebar-menu]');
    return Boolean(document.body.classList.contains('sidebar-menu-open') || (menu && menu.classList.contains('open')));
  }

  function setupSidebarMenu() {
    if (setupSidebarMenu._bound) return;
    setupSidebarMenu._bound = true;
    document.addEventListener('click', function (event) {
      var opener = event.target && event.target.closest ? event.target.closest('[data-action="open-sidebar-menu"]') : null;
      if (opener) {
        event.preventDefault();
        closeOpenPanel();
        setSidebarMenuOpen(true);
        return;
      }
      var closer = event.target && event.target.closest ? event.target.closest('[data-action="close-sidebar-menu"]') : null;
      if (closer) {
        event.preventDefault();
        closeSidebarMenu(true);
        return;
      }
      var menu = document.querySelector('[data-sidebar-menu]');
      if (!menu || !menu.classList.contains('open')) return;
      if (menu.contains(event.target)) return;
      if (isPhoneViewport()) return;
      closeSidebarMenu(false);
    });
  }

  function setupSidebarMenuSwipe() {
    if (setupSidebarMenuSwipe._bound) return;
    setupSidebarMenuSwipe._bound = true;
    var swipe = null;
    var suppressClickUntil = 0;
    document.addEventListener(
      'pointerdown',
      function (event) {
        if (event.pointerType === 'mouse' || !sidebarMenuOpen()) {
          swipe = null;
          return;
        }
        var menu = document.querySelector('[data-sidebar-menu]');
        if (!menu || !menu.classList.contains('open')) {
          swipe = null;
          return;
        }
        if (!event.target || !event.target.closest || !event.target.closest('[data-sidebar-menu]')) {
          swipe = null;
          return;
        }
        swipe = { x: event.clientX, y: event.clientY, id: event.pointerId };
      },
      { passive: true },
    );
    document.addEventListener(
      'pointermove',
      function (event) {
        if (!swipe || event.pointerId !== swipe.id) return;
        var dx = event.clientX - swipe.x;
        var dy = event.clientY - swipe.y;
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) swipe = null;
      },
      { passive: true },
    );
    document.addEventListener(
      'pointerup',
      function (event) {
        if (!swipe || event.pointerId !== swipe.id) return;
        var current = swipe;
        swipe = null;
        var dx = event.clientX - current.x;
        var dy = event.clientY - current.y;
        if (dx < SWIPE_THRESHOLD || dx <= Math.abs(dy) * 1.2) return;
        suppressClickUntil = performance.now() + 500;
        closeSidebarMenu(false);
      },
      { passive: true },
    );
    document.addEventListener(
      'pointercancel',
      function (event) {
        if (swipe && event.pointerId === swipe.id) swipe = null;
      },
      { passive: true },
    );
    document.addEventListener(
      'click',
      function (event) {
        if (performance.now() >= suppressClickUntil) return;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }

  function overlayCloseControl(node) {
    if (!node || !node.querySelector) return false;
    return Boolean(
      node.querySelector(
        '[aria-label^="Close"], [data-attachment-preview-close], [data-shortcuts-close], [data-group-picker-close], [data-shorten-close], [data-invite-close], [data-action="close-share-sheet"], [data-agent-sheet-close]',
      ),
    );
  }

  function topmostSwipeableOverlay() {
    var modals = document.querySelectorAll('.modal-backdrop:not([hidden])');
    for (var i = modals.length - 1; i >= 0; i -= 1) {
      var modal = modals[i];
      if (!modal.getClientRects().length) continue;
      if (overlayCloseControl(modal)) return modal;
    }
    if (shareSheetOpen) {
      var share = document.querySelector('.share-bar.is-open');
      if (share) return share;
    }
    var agentSheet = document.querySelector('[data-agent-sheet]:not([hidden])');
    if (agentSheet && agentSheet.getClientRects().length && overlayCloseControl(agentSheet)) return agentSheet;
    return null;
  }

  function overlayAcceptsSwipeTarget(overlay, target) {
    if (!overlay || !target || !target.closest) return false;
    if (overlay.classList.contains('modal-backdrop')) return overlay.contains(target);
    if (overlay.classList.contains('share-bar')) {
      if (overlay.contains(target)) return true;
      var shareBackdrop = document.querySelector('.share-sheet-backdrop:not([hidden])');
      return Boolean(shareBackdrop && shareBackdrop.contains(target));
    }
    return overlay.contains(target);
  }

  function swipeStartsInBlockedContent(overlay, target) {
    if (!target || !target.closest) return true;
    if (target.closest('input, textarea, select, [contenteditable="true"], [data-attachment-preview-toolbar]')) return true;
    var node = target.nodeType === 1 ? target : target.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      var style = window.getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1 && node.scrollLeft > 0) return true;
      node = node.parentElement;
    }
    return false;
  }

  function setupOverlaySwipe() {
    if (setupOverlaySwipe._bound) return;
    setupOverlaySwipe._bound = true;
    var swipe = null;
    var suppressClickUntil = 0;
    document.addEventListener(
      'pointerdown',
      function (event) {
        if (event.pointerType === 'mouse') {
          swipe = null;
          return;
        }
        if (window.getSelection && String(window.getSelection() || '').trim()) {
          swipe = null;
          return;
        }
        var overlay = topmostSwipeableOverlay();
        if (!overlay || !overlayAcceptsSwipeTarget(overlay, event.target) || swipeStartsInBlockedContent(overlay, event.target)) {
          swipe = null;
          return;
        }
        swipe = { x: event.clientX, y: event.clientY, id: event.pointerId, overlay: overlay };
      },
      { passive: true },
    );
    document.addEventListener(
      'pointermove',
      function (event) {
        if (!swipe || event.pointerId !== swipe.id) return;
        var dx = event.clientX - swipe.x;
        var dy = event.clientY - swipe.y;
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) swipe = null;
      },
      { passive: true },
    );
    document.addEventListener(
      'pointerup',
      function (event) {
        if (!swipe || event.pointerId !== swipe.id) return;
        var current = swipe;
        swipe = null;
        var dx = event.clientX - current.x;
        var dy = event.clientY - current.y;
        if (dx < SWIPE_THRESHOLD || dx <= Math.abs(dy) * 1.2) return;
        var overlay = topmostSwipeableOverlay();
        if (!overlay || overlay !== current.overlay) return;
        suppressClickUntil = performance.now() + 500;
        dismissTopmostOverlayByEscape(null);
      },
      { passive: true },
    );
    document.addEventListener(
      'pointercancel',
      function (event) {
        if (swipe && event.pointerId === swipe.id) swipe = null;
      },
      { passive: true },
    );
    document.addEventListener(
      'click',
      function (event) {
        if (performance.now() >= suppressClickUntil) return;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }

  function setupSearch() {
    var overlay = document.querySelector('[data-sidebar-search]');
    if (!overlay) return;
    overlay.classList.remove('open');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.setAttribute('inert', '');
    document.querySelectorAll('.sidebar-head > :not(.search-bar-overlay)').forEach(function (node) {
      node.removeAttribute('inert');
      node.removeAttribute('aria-hidden');
    });
    document.querySelectorAll('[data-action="open-search"]').forEach(function (button) {
      button.setAttribute('aria-expanded', 'false');
      if (button._relaySearchBound) return;
      button._relaySearchBound = true;
      button.addEventListener('click', function (event) {
        event.preventDefault();
        openSearch();
      });
    });
    overlay.querySelectorAll('[data-action="close-search"]').forEach(function (button) {
      if (button._relaySearchCloseBound) return;
      button._relaySearchCloseBound = true;
      button.addEventListener('click', function (event) {
        event.preventDefault();
        closeSearch();
      });
    });
  }

  function setupSearchLanding() {
    if (window.location.hash !== '#search') return;
    openSearch();
  }

  function typingInField(target) {
    if (!target) return false;
    var tag = (target.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
  }

  function closeOpenPanel() {
    var openMenus = document.querySelectorAll('details.menu[open], details.chat-row-menu[open]');
    if (openMenus.length === 0) return false;
    dismissEditableFocus('.app details[open]');
    openMenus.forEach(function (menu) {
      menu.removeAttribute('open');
    });
    return true;
  }

  function closePaste() {
    var panel = document.querySelector('.paste-form');
    if (!panel || panel.hidden) return false;
    setPasteOpen(false);
    return true;
  }

  function closeSearch() {
    var overlay = document.querySelector('[data-sidebar-search]');
    if (!overlay || !overlay.classList.contains('open')) return false;
    var input = document.getElementById('chat-filter');
    if (input && input.value !== '') {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    setSearchOverlay(false);
    clearStalePhoneListDrawerState();
    var trigger = document.querySelector('[data-action="open-search"]');
    if (trigger) trigger.focus({ preventScroll: true });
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
      var target = drawer.querySelector('.chat-row.is-selected');
      if (target && target.offsetParent === null) target = null;
      if (!target) {
        var rows = drawer.querySelectorAll('.chat-row');
        for (var i = 0; i < rows.length; i += 1) {
          if (rows[i].offsetParent !== null) {
            target = rows[i];
            break;
          }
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

  function mountShareSheet() {
    var app = document.querySelector('.app');
    if (!app) return null;
    var inMain = app.querySelector(':scope > .main .share-bar');
    var all = Array.prototype.slice.call(document.querySelectorAll('.share-bar'));
    var sheet = inMain || app.querySelector(':scope > .share-bar') || all[all.length - 1] || null;
    all.forEach(function (candidate) {
      if (candidate !== sheet) candidate.remove();
    });
    if (sheet && sheet.parentElement !== app) app.appendChild(sheet);
    return sheet;
  }

  function syncShareSheet() {
    var sheet = mountShareSheet();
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
        return;
      }
      var backdrop = event.target.closest && event.target.closest('.share-sheet-backdrop');
      if (backdrop && shareSheetOpen) {
        event.preventDefault();
        closeShareSheet(true);
      }
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || !shareSheetOpen || event.defaultPrevented) return;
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
      if (event.target.closest('[data-action="close-drawer"]')) {
        event.preventDefault();
        closeDrawer();
        return;
      }
      var drawerLink = event.target.closest('#chats-drawer a[href]');
      if (drawerLink && drawerOpen()) closeDrawer();
    });

  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  var TOP_STRIP_MEDIA_QUERY = '(max-width: 720px), (hover: none) and (pointer: coarse)';

  function topStripEnabled() {
    return Boolean(window.matchMedia && window.matchMedia(TOP_STRIP_MEDIA_QUERY).matches);
  }

  function activeTopScroller() {
    var menu = document.querySelector('[data-sidebar-menu].open');
    if (menu && menu.getClientRects().length) {
      var menuBody = menu.querySelector('.sidebar-menu-body');
      if (menuBody && menuBody.getClientRects().length) return menuBody;
    }
    if (document.body.classList.contains('view-list')) {
      var panel = document.querySelector('[data-chat-panel]:not([hidden])');
      var list = panel ? panel.querySelector('.chat-list') : null;
      if (list && list.getClientRects().length) return list;
      return null;
    }
    var main = document.querySelector('.app > .main');
    if (main) {
      var thread = main.querySelector('.thread');
      if (thread && thread.getClientRects().length) return thread;
      var pane = main.querySelector('.pane-scroll');
      if (pane && pane.getClientRects().length) return pane;
    }
    return null;
  }

  function scrollActiveToTop() {
    var scroller = activeTopScroller();
    if (!scroller) return false;
    var reduce = prefersReducedMotion();
    if (scroller.classList.contains('thread')) {
      cancelIncomingRevealForManualScroll();
      var lock = currentReadingLock();
      if (lock) {
        lock.jumpActive = false;
        if (lock.jumpTimer) {
          window.clearTimeout(lock.jumpTimer);
          lock.jumpTimer = 0;
        }
      }
      if (reduce) scroller.scrollTop = 0;
      else if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: 0, behavior: 'smooth' });
      else scroller.scrollTop = 0;
      return true;
    }
    if (reduce) scroller.scrollTop = 0;
    else if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: 0, behavior: 'smooth' });
    else scroller.scrollTop = 0;
    return true;
  }

  function setupTopScrollZone() {
    document.querySelectorAll('[data-top-scroll]').forEach(function (zone) {
      if (zone._relayTopScrollBound) return;
      zone._relayTopScrollBound = true;
      zone.addEventListener('click', function (event) {
        if (!topStripEnabled()) return;
        event.preventDefault();
        event.stopPropagation();
        scrollActiveToTop();
      });
    });
  }

  function currentMainChatId() {
    var main = document.querySelector('.app > .main');
    return main ? main.getAttribute('data-chat-id') || '' : '';
  }

  function activeChatPresenceState() {
    var chatId = currentMainChatId();
    var hasChat = Boolean(chatId);
    var visible = hasChat && document.visibilityState === 'visible';
    var focused = visible && Boolean(activeChatPresence.windowFocused);
    return { chatId: hasChat ? chatId : null, visible: visible, focused: focused };
  }

  function activeChatPresenceKey(state) {
    return (state.chatId || '') + '|' + (state.visible ? '1' : '0') + '|' + (state.focused ? '1' : '0');
  }

  function postActiveChatPresence(state, beacon) {
    var payload = JSON.stringify({
      client: CLIENT_ID,
      chatId: state.chatId ? Number(state.chatId) : null,
      visible: Boolean(state.visible),
      focused: Boolean(state.focused),
    });
    if (beacon && navigator.sendBeacon) {
      try {
        var blob = new Blob([payload], { type: 'application/json' });
        if (navigator.sendBeacon('/api/active-chat', blob)) return;
      } catch (error) {
        /* fall through to fetch */
      }
    }
    fetch('/api/active-chat', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Relay-Client': CLIENT_ID },
      body: payload,
    }).catch(function () {});
  }

  function scheduleActiveChatHeartbeat(state) {
    var shouldRun = Boolean(state.chatId && state.visible && state.focused);
    if (shouldRun && !activeChatPresence.timer) {
      activeChatPresence.timer = window.setInterval(function () {
        if (document.visibilityState !== 'visible') return;
        var current = activeChatPresenceState();
        if (!current.chatId || !current.visible || !current.focused) {
          scheduleActiveChatHeartbeat(current);
          return;
        }
        activeChatPresence.lastKey = activeChatPresenceKey(current);
        activeChatPresence.lastSentAt = Date.now();
        postActiveChatPresence(current, false);
      }, ACTIVE_CHAT_HEARTBEAT_MS);
    } else if (!shouldRun && activeChatPresence.timer) {
      window.clearInterval(activeChatPresence.timer);
      activeChatPresence.timer = 0;
    }
  }

  function syncActiveChatPresence(force, opts) {
    var state = activeChatPresenceState();
    var key = activeChatPresenceKey(state);
    var now = Date.now();
    if (!force && key === activeChatPresence.lastKey && now - activeChatPresence.lastSentAt < ACTIVE_CHAT_HEARTBEAT_MS) {
      scheduleActiveChatHeartbeat(state);
      return;
    }
    if (!activeChatPresence.sentAny && !state.chatId) {
      scheduleActiveChatHeartbeat(state);
      return;
    }
    activeChatPresence.lastKey = key;
    activeChatPresence.lastSentAt = now;
    activeChatPresence.sentAny = true;
    postActiveChatPresence(state, Boolean(opts && opts.beacon));
    scheduleActiveChatHeartbeat(state);
  }

  function clearActiveChatPresenceForPageHide() {
    if (!activeChatPresence.sentAny) return;
    var state = activeChatPresenceState();
    state.visible = false;
    state.focused = false;
    activeChatPresence.lastKey = activeChatPresenceKey(state);
    activeChatPresence.lastSentAt = Date.now();
    postActiveChatPresence(state, true);
  }

  function setupActiveChatPresence() {
    if (activeChatPresence.bound) return;
    activeChatPresence.bound = true;
    activeChatPresence.windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    window.addEventListener('focus', function () {
      activeChatPresence.windowFocused = true;
      syncActiveChatPresence(true);
    });
    window.addEventListener('blur', function () {
      activeChatPresence.windowFocused = false;
      syncActiveChatPresence(true);
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        activeChatPresence.windowFocused = false;
        syncActiveChatPresence(true, { beacon: true });
      } else {
        activeChatPresence.windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
        syncActiveChatPresence(true);
      }
    });
    window.addEventListener('pageshow', function () {
      activeChatPresence.windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      syncActiveChatPresence(true);
    });
    window.addEventListener('pagehide', clearActiveChatPresenceForPageHide);
  }

  function syncReplyBar() {
    var chatId = currentMainChatId();
    if (activeReply && activeReply.chatId !== chatId) activeReply = null;
    var id = activeReply ? activeReply.id : '';
    document.querySelectorAll('[data-reply-input]').forEach(function (input) {
      input.value = id;
    });
    document.querySelectorAll('[data-reply-preview]').forEach(function (bar) {
      if (!activeReply) {
        bar.hidden = true;
        return;
      }
      bar.hidden = false;
      var label = bar.querySelector('[data-reply-label]');
      if (label) label.textContent = 'Replying to ' + activeReply.author;
      var text = bar.querySelector('[data-reply-text]');
      if (text) text.textContent = activeReply.excerpt;
      bar.setAttribute('data-reply-meta', activeReply.meta || '');
      bar.setAttribute('data-reply-author', activeReply.author || '');
      bar.setAttribute('data-reply-id', activeReply.id || '');
      bar.setAttribute('data-reply-created', activeReply.created || '');
    });
  }

  function clearReply() {
    activeReply = null;
    syncReplyBar();
  }

  function revealReplyComposer() {
    var field = document.querySelector('.composer-row .composer-input');
    if (!field) return;
    if (document.activeElement !== field) {
      try {
        field.focus({ preventScroll: true });
      } catch (error) {
        field.focus();
      }
    }
    var composer = field.closest('.composer');
    var bar = composer ? composer.querySelector('[data-reply-preview]:not([hidden])') : null;
    var target = composer || bar || field;
    var reveal = function () {
      if (!document.body.contains(field)) return;
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'end', inline: 'nearest', behavior: 'auto' });
      }
    };
    reveal();
    window.requestAnimationFrame(reveal);
    window.setTimeout(reveal, 240);
    window.setTimeout(reveal, 520);
  }

  var viewportHeightBound = false;
  var viewportHeightFrame = null;
  var viewportMetrics = { height: 0, width: 0, baselineHeight: 0 };

  function threadNearBottom(thread) {
    if (!thread) return false;
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
  }

  function syncThreadScrollState() {
    var thread = document.querySelector('.app > .main .thread');
    if (!thread) return;
    var lockActive = Boolean(readingLockForChat(currentMainChatId()) && !chatIsClosedNow());
    threadScrollState.atBottom = lockActive ? threadAtTrueBottom(thread) : threadNearBottom(thread);
    threadScrollState.initialized = true;
  }

  function chatThreadEl() {
    return document.querySelector('.app > .main.glass-composer-main .thread');
  }

  function isComposerField(target) {
    return Boolean(target && target.closest && target.closest('.composer-row .composer-input, .paste-form .composer-input'));
  }

  function updateChatComposerOpen(forceOpen) {
    var root = document.documentElement;
    var thread = chatThreadEl();
    var mobile = mobileChatUi();
    var open =
      typeof forceOpen === 'boolean'
        ? Boolean(forceOpen && thread && mobile)
        : Boolean(thread && mobile && isComposerField(document.activeElement));
    if (root.classList.contains('chat-composer-open') === open) return;
    var lockActive = Boolean(thread && readingLockForChat(currentMainChatId()) && !chatIsClosedNow());
    var wasAtBottom = Boolean(thread && !lockActive && (threadScrollState.atBottom || threadNearBottom(thread)));
    var snapshot = thread && (lockActive || (!wasAtBottom && !mobile)) ? captureThreadScrollSnapshot(lockActive) : null;
    root.classList.toggle('chat-composer-open', open);
    if (lockActive && snapshot && thread && thread.isConnected) restoreThreadScrollSnapshot(snapshot, true);
    if (thread && thread.isConnected && !mobile) {
      if (wasAtBottom) {
        thread.scrollTop = thread.scrollHeight;
        threadScrollState.atBottom = true;
      } else if (snapshot) {
        restoreThreadScrollSnapshot(snapshot, true);
      }
      markProgrammaticThreadScroll(thread, thread.scrollTop);
      syncJumpLatest();
    }
    syncComposerOverlaySpace(mobile);
  }

  function resetMobileChatHeaderUi() {
    var root = document.documentElement;
    root.classList.remove('chat-composer-open', 'keyboard-open');
    root.style.removeProperty('--relay-visual-height');
    root.style.removeProperty('--relay-visual-top');
    threadScrollState.composerFocusPin = false;
  }

  var composerOverlay = { observer: null, target: null, bound: false, frame: 0 };
  var composerOverlayMetrics = { chatId: '', thread: null, clientHeight: 0, composerHeight: 0, visibleHeight: 0 };

  function composerBottomTrackingActive() {
    var root = document.documentElement;
    return Boolean(
      root.classList.contains('chat-composer-open') ||
        root.classList.contains('keyboard-open') ||
        activeReply,
    );
  }

  function resetComposerOverlay() {
    if (composerOverlay.observer) {
      composerOverlay.observer.disconnect();
      composerOverlay.observer = null;
    }
    composerOverlay.target = null;
    composerOverlay.threadTarget = null;
    composerOverlayMetrics = { chatId: '', thread: null, clientHeight: 0, composerHeight: 0, visibleHeight: 0 };
    var main = document.querySelector('.app > .main.glass-composer-main');
    if (main) {
      main.style.removeProperty('--composer-space');
      main.style.removeProperty('--composer-send-width');
    }
    resetStatusRowVisibility();
  }

  function syncComposerSendWidth() {
    var main = document.querySelector('.app > .main.glass-composer-main');
    if (!main) return;
    var send = main.querySelector('.composer .composer-row .pill-primary');
    if (!send) {
      main.style.removeProperty('--composer-send-width');
      return;
    }
    var width = Math.round(send.getBoundingClientRect().width * 10) / 10;
    if (width > 0) {
      var value = width + 'px';
      if (main.style.getPropertyValue('--composer-send-width') !== value) {
        main.style.setProperty('--composer-send-width', value);
      }
    }
  }

  function syncComposerOverlaySpace(forceBottom) {
    var main = document.querySelector('.app > .main.glass-composer-main');
    var composer = main ? main.querySelector(':scope > .composer, :scope > .new-chat-form > .composer') : null;
    var thread = main ? main.querySelector('.thread') : null;
    syncComposerSendWidth();
    if (!main || !composer) {
      if (composerOverlay.observer) {
        composerOverlay.observer.disconnect();
        composerOverlay.observer = null;
      }
      composerOverlay.target = null;
      composerOverlay.threadTarget = null;
      composerOverlayMetrics = { chatId: '', thread: null, clientHeight: 0, composerHeight: 0, visibleHeight: 0 };
      if (main) main.style.removeProperty('--composer-space');
      scheduleStatusRowVisibility();
      return;
    }
    if (composerOverlay.target !== composer || composerOverlay.threadTarget !== thread) {
      if (composerOverlay.observer) composerOverlay.observer.disconnect();
      if (window.ResizeObserver) {
        composerOverlay.observer = new ResizeObserver(function () {
          scheduleComposerOverlaySpace();
        });
        composerOverlay.observer.observe(composer);
        if (thread) composerOverlay.observer.observe(thread);
      }
      composerOverlay.target = composer;
      composerOverlay.threadTarget = thread;
    }
    var height = Math.ceil(composer.getBoundingClientRect().height);
    var value = height + 'px';
    var lockActive = Boolean(thread && readingLockForChat(currentMainChatId()) && !chatIsClosedNow());
    var wasAtBottom = Boolean(thread && !lockActive && (threadScrollState.atBottom || threadNearBottom(thread)));
    var snapshot = thread && (lockActive || !wasAtBottom) ? captureThreadScrollSnapshot(lockActive) : null;
    var activeReflow = captureActiveThreadReflow(thread);
    if (main.style.getPropertyValue('--composer-space') !== value) {
      main.style.setProperty('--composer-space', value);
    }
    var chatId = currentMainChatId();
    var prev = composerOverlayMetrics;
    var usablePrev = Boolean(prev && prev.chatId === chatId && prev.thread === thread);
    var trackBottom = Boolean(!lockActive && (forceBottom || composerBottomTrackingActive()));
    if (thread && thread.isConnected) {
      if (wasAtBottom) {
        thread.scrollTop = thread.scrollHeight;
        threadScrollState.atBottom = true;
      } else if (trackBottom && usablePrev) {
        var currentPadTop = parseFloat(window.getComputedStyle(thread).paddingTop) || 0;
        var currentVisible = thread.clientHeight - height - currentPadTop;
        var delta = prev.visibleHeight - currentVisible;
        if (delta !== 0) {
          var maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
          thread.scrollTop = Math.max(0, Math.min(maxScroll, thread.scrollTop + delta));
        }
        threadScrollState.atBottom = threadNearBottom(thread);
      } else if (snapshot) {
        restoreThreadScrollSnapshot(snapshot, true);
      }
      markProgrammaticThreadScroll(thread, thread.scrollTop);
      if (!lockActive) syncJumpLatest();
    }
    if (activeReflow) resumeActiveThreadReflow(activeReflow);
    var metricPadTop = thread ? parseFloat(window.getComputedStyle(thread).paddingTop) || 0 : 0;
    composerOverlayMetrics = {
      chatId: chatId,
      thread: thread,
      clientHeight: thread ? thread.clientHeight : 0,
      composerHeight: height,
      visibleHeight: thread ? thread.clientHeight - height - metricPadTop : 0,
    };
    scheduleStatusRowVisibility();
  }

  function scheduleComposerOverlaySpace() {
    if (composerOverlay.frame) return;
    composerOverlay.frame = window.requestAnimationFrame(function () {
      composerOverlay.frame = 0;
      syncComposerOverlaySpace();
    });
  }

  var statusRowHide = { bound: false, frame: 0, thread: null, observer: null };
  var STATUS_ROW_COLLISION_SELECTOR = '.msg-head, .msg-bubble-wrap, .agent-start, .unread-divider';
  var STATUS_ROW_EARLY_MARGIN_DESKTOP = 24;
  var STATUS_ROW_RELEASE_GAP = 6;
  var STATUS_ROW_POINTER_QUERY = null;

  function statusRowMain() {
    return document.querySelector('.app > .main.glass-composer-main');
  }

  function statusRowEarlyMargin() {
    if (!window.matchMedia) return 0;
    if (!STATUS_ROW_POINTER_QUERY) STATUS_ROW_POINTER_QUERY = window.matchMedia('(hover: hover) and (pointer: fine)');
    return STATUS_ROW_POINTER_QUERY.matches ? STATUS_ROW_EARLY_MARGIN_DESKTOP : 0;
  }

  function statusRowOverlapsContent(thread, bandTop, bandBottom, bandLeft, bandRight) {
    var nodes = thread.querySelectorAll(STATUS_ROW_COLLISION_SELECTOR);
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node || node.hidden) continue;
      var rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (
        rect.bottom > bandTop + 0.5 &&
        rect.top < bandBottom - 0.5 &&
        rect.right > bandLeft + 0.5 &&
        rect.left < bandRight - 0.5
      ) {
        return true;
      }
    }
    return false;
  }

  // Reads the stable layout box of .move-line (offsetTop/offsetHeight ignore
  // the hide transform) and checks visible message content against it. Desktop
  // fine-pointer wheel scrolls get an earlier hide margin; while hidden the
  // band keeps growing upward by the release gap so the row cannot flicker.
  function statusRowCollides(main, composer, line, thread, hidden) {
    if (!main || !composer || !line || !thread) return false;
    if (line.querySelector('.chat-actions[open]')) return false;
    var lineHeight = line.offsetHeight;
    var lineWidth = line.offsetWidth;
    if (lineHeight <= 0 || lineWidth <= 0) return false;
    var composerRect = composer.getBoundingClientRect();
    var baseTop = composerRect.top + line.offsetTop;
    var bandTop = baseTop - statusRowEarlyMargin() - (hidden ? STATUS_ROW_RELEASE_GAP : 0);
    var bandBottom = baseTop + lineHeight;
    var bandLeft = composerRect.left + line.offsetLeft;
    var bandRight = bandLeft + lineWidth;
    if (bandBottom <= 0 || bandTop >= (window.innerHeight || document.documentElement.clientHeight || 0)) return false;
    return statusRowOverlapsContent(thread, bandTop, bandBottom, bandLeft, bandRight);
  }

  // A desktop wheel jump can move content straight into the base status band in
  // one frame, faster than the fade can finish. Snap the row out for that frame
  // instead of letting message text overlap it.
  function statusRowJumpedIntoBand(composer, line, thread) {
    if (!composer || !line || !thread) return false;
    var lineHeight = line.offsetHeight;
    var lineWidth = line.offsetWidth;
    if (lineHeight <= 0 || lineWidth <= 0) return false;
    var composerRect = composer.getBoundingClientRect();
    var baseTop = composerRect.top + line.offsetTop;
    var bandLeft = composerRect.left + line.offsetLeft;
    return statusRowOverlapsContent(thread, baseTop, baseTop + lineHeight, bandLeft, bandLeft + lineWidth);
  }

  function syncStatusRowVisibility() {
    var main = statusRowMain();
    if (!main) return;
    var composer = main.querySelector(':scope > .composer');
    var line = composer ? composer.querySelector(':scope > .move-line') : null;
    var thread = main.querySelector('.thread');
    var wasHidden = main.classList.contains('status-row-hidden');
    var hidden = statusRowCollides(main, composer, line, thread, wasHidden);
    var instant = Boolean(hidden && statusRowEarlyMargin() > 0 && statusRowJumpedIntoBand(composer, line, thread));
    if (wasHidden !== hidden) {
      main.classList.toggle('status-row-hidden', hidden);
    }
    if (main.classList.contains('status-row-instant') !== instant) {
      main.classList.toggle('status-row-instant', instant);
    }
  }

  function scheduleStatusRowVisibility() {
    if (statusRowHide.frame) return;
    statusRowHide.frame = window.requestAnimationFrame(function () {
      statusRowHide.frame = 0;
      syncStatusRowVisibility();
    });
  }

  function resetStatusRowVisibility() {
    if (statusRowHide.frame) {
      window.cancelAnimationFrame(statusRowHide.frame);
      statusRowHide.frame = 0;
    }
    if (statusRowHide.observer) {
      statusRowHide.observer.disconnect();
      statusRowHide.observer = null;
    }
    statusRowHide.thread = null;
    var main = statusRowMain();
    if (main) main.classList.remove('status-row-hidden', 'status-row-instant');
  }

  function setupStatusRowVisibility() {
    var main = statusRowMain();
    var thread = main ? main.querySelector('.thread') : null;
    if (!main || !thread) {
      if (statusRowHide.observer) {
        statusRowHide.observer.disconnect();
        statusRowHide.observer = null;
      }
      statusRowHide.thread = null;
      if (main) main.classList.remove('status-row-hidden', 'status-row-instant');
      return;
    }
    if (statusRowHide.thread !== thread || !statusRowHide.observer) {
      if (statusRowHide.observer) statusRowHide.observer.disconnect();
      statusRowHide.thread = thread;
      if (window.MutationObserver) {
        statusRowHide.observer = new MutationObserver(function () {
          scheduleStatusRowVisibility();
        });
        statusRowHide.observer.observe(thread, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['hidden', 'open', 'class', 'style'],
        });
      }
    }
    if (!statusRowHide.bound) {
      statusRowHide.bound = true;
      window.addEventListener('resize', scheduleStatusRowVisibility);
      window.addEventListener('orientationchange', scheduleStatusRowVisibility);
      window.addEventListener('load', scheduleStatusRowVisibility);
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', scheduleStatusRowVisibility);
        window.visualViewport.addEventListener('scroll', scheduleStatusRowVisibility);
      }
      document.addEventListener(
        'scroll',
        function (event) {
          var target = event.target;
          if (target && target.classList && target.classList.contains('thread')) {
            scheduleStatusRowVisibility();
          }
        },
        { capture: true, passive: true },
      );
      document.addEventListener('toggle', scheduleStatusRowVisibility, true);
      document.addEventListener('click', scheduleStatusRowVisibility, { capture: true, passive: true });
    }
    syncStatusRowVisibility();
  }

  function setupComposerOverlay() {
    if (!composerOverlay.bound) {
      composerOverlay.bound = true;
      window.addEventListener('resize', scheduleComposerOverlaySpace);
      window.addEventListener('orientationchange', scheduleComposerOverlaySpace);
    }
    syncComposerOverlaySpace();
    setupStatusRowVisibility();
  }

  function syncVisualViewport() {
    var root = document.documentElement;
    var vv = window.visualViewport;
    if (!root || !document.querySelector('.app')) return;
    var thread = document.querySelector('.app > .main .thread');
    if (thread && !threadScrollState.initialized) syncThreadScrollState();
    var lockActive = Boolean(thread && readingLockForChat(currentMainChatId()) && !chatIsClosedNow());
    var pinThread = Boolean(thread && !lockActive && (threadScrollState.atBottom || threadScrollState.composerFocusPin));
    var bottomTracking = Boolean(thread && !lockActive && !pinThread && composerBottomTrackingActive());
    var anchor = thread && (lockActive || (!pinThread && !bottomTracking)) ? captureThreadScrollSnapshot(lockActive) : null;
    if (!vv) {
      root.classList.remove('keyboard-open');
      root.style.removeProperty('--relay-visual-height');
      root.style.removeProperty('--relay-visual-top');
      if (thread && document.body.contains(thread)) {
        if (pinThread) {
          thread.scrollTop = thread.scrollHeight;
          threadScrollState.atBottom = true;
          threadScrollState.composerFocusPin = false;
        } else if (bottomTracking) {
          syncComposerOverlaySpace(true);
        } else if (anchor) {
          restoreThreadScrollSnapshot(anchor, true);
        }
        markProgrammaticThreadScroll(thread, thread.scrollTop);
        syncJumpLatest();
      }
      return;
    }
    var layoutHeight = window.innerHeight || root.clientHeight || vv.height;
    var layoutWidth = window.innerWidth || root.clientWidth || vv.width;
    var previousHeight = viewportMetrics.height;
    var previousWidth = viewportMetrics.width;
    viewportMetrics.height = layoutHeight;
    viewportMetrics.width = layoutWidth;
    var wasKeyboardOpen = root.classList.contains('keyboard-open');
    var activeComposer = isComposerField(document.activeElement);
    var onListView = document.body.classList.contains('view-list');
    var widthChanged = previousWidth > 0 && Math.abs(layoutWidth - previousWidth) > 1;
    var baseline = viewportMetrics.baselineHeight;
    if (!baseline || (widthChanged && !wasKeyboardOpen)) baseline = vv.height;
    if (!wasKeyboardOpen && !activeComposer && !onListView) baseline = vv.height;
    viewportMetrics.baselineHeight = baseline;
    // On iOS the layout viewport can shrink with the keyboard too, making
    // innerHeight - vv.height near zero. Compare against the pre-keyboard
    // baseline while the composer is focused as well. The phone list search
    // field must not pin/re-height the whole shell during its slide.
    var keyboardOpen = !onListView && (layoutHeight - vv.height > 90 || (activeComposer && baseline - vv.height > 90));
    var layoutGrew = previousHeight > 0 && previousWidth === layoutWidth && layoutHeight - previousHeight > 120;
    if (keyboardOpen) {
      root.style.setProperty('--relay-visual-height', Math.round(vv.height) + 'px');
      root.style.setProperty('--relay-visual-top', Math.round(Math.max(0, vv.offsetTop || 0)) + 'px');
      root.classList.add('keyboard-open');
    } else {
      root.classList.remove('keyboard-open');
      root.style.removeProperty('--relay-visual-height');
      root.style.removeProperty('--relay-visual-top');
    }
    if ((wasKeyboardOpen && !keyboardOpen) || layoutGrew) {
      updateChatComposerOpen(false);
    } else if (keyboardOpen && isComposerField(document.activeElement)) {
      updateChatComposerOpen(true);
    }
    if (thread && document.body.contains(thread)) {
      if (pinThread) {
        thread.scrollTop = thread.scrollHeight;
        threadScrollState.atBottom = true;
        threadScrollState.composerFocusPin = false;
      } else if (bottomTracking) {
        syncComposerOverlaySpace(true);
      } else if (anchor) {
        restoreThreadScrollSnapshot(anchor, true);
      }
      markProgrammaticThreadScroll(thread, thread.scrollTop);
      syncJumpLatest();
    }
  }

  function setupVisualViewport() {
    if (viewportHeightBound) return;
    viewportHeightBound = true;
    var schedule = function () {
      if (viewportHeightFrame) return;
      viewportHeightFrame = window.requestAnimationFrame(function () {
        viewportHeightFrame = null;
        syncVisualViewport();
        scheduleComposerOverlaySpace();
      });
    };
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    var vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', schedule);
      vv.addEventListener('scroll', schedule);
    }
    document.addEventListener('focusin', function (event) {
      var field = event.target && event.target.closest ? event.target.closest('.composer-row .composer-input, .paste-form .composer-input') : null;
      if (field) {
        var root = document.documentElement;
        if (!root.classList.contains('keyboard-open')) {
          var currentVv = window.visualViewport;
          var currentHeight = currentVv ? currentVv.height : window.innerHeight;
          if (currentHeight > 0) viewportMetrics.baselineHeight = Math.max(viewportMetrics.baselineHeight || 0, currentHeight);
        }
        var thread = document.querySelector('.app > .main .thread');
        if (thread) {
          if (!threadScrollState.initialized) syncThreadScrollState();
          threadScrollState.composerFocusPin = threadScrollState.atBottom || threadNearBottom(thread);
        }
        updateChatComposerOpen(true);
      } else {
        updateChatComposerOpen();
      }
    });
    document.addEventListener(
      'pointerdown',
      function (event) {
        if (isComposerField(event.target)) updateChatComposerOpen(true);
      },
      { capture: true, passive: true },
    );
    document.addEventListener('focusout', function (event) {
      var field = event.target && event.target.closest ? event.target.closest('.composer-row .composer-input, .paste-form .composer-input') : null;
      if (!field) return;
      window.setTimeout(function () {
        var active = document.activeElement;
        if (!isComposerField(active)) threadScrollState.composerFocusPin = false;
        updateChatComposerOpen();
      }, 0);
    });
    syncThreadScrollState();
    if (!viewportMetrics.baselineHeight) {
      var initialVv = window.visualViewport;
      var startHeight = initialVv ? initialVv.height : window.innerHeight;
      var earlyBaseline = Number(window.__relayInitialFocusHeight) || Number(window.__relayInitialViewportHeight);
      viewportMetrics.baselineHeight = earlyBaseline > 0 ? earlyBaseline : startHeight;
    }
    syncVisualViewport();
    if (isComposerField(document.activeElement)) updateChatComposerOpen(true);
  }

  function closeOpenMessageActions() {
    if (!openMessageActionsMessage) return false;
    var msg = openMessageActionsMessage;
    openMessageActionsMessage = null;
    if (msg && msg.classList) msg.classList.remove('is-actions-open');
    return true;
  }

  function closeHoverMessageActions() {
    if (hoverMessageActionsTimer) {
      window.clearTimeout(hoverMessageActionsTimer);
      hoverMessageActionsTimer = 0;
    }
    if (!hoverMessageActionsMessage) return false;
    var msg = hoverMessageActionsMessage;
    hoverMessageActionsMessage = null;
    if (msg && msg.classList) msg.classList.remove('is-actions-hover');
    return true;
  }

  function messageActionsTapEnabled() {
    try {
      if (window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches) return true;
    } catch (error) {
      /* matchMedia unavailable */
    }
    return Boolean(navigator.maxTouchPoints > 0 && isPhoneViewport());
  }

  function messageActionsHasSelection() {
    try {
      var selection = window.getSelection ? window.getSelection() : null;
      return Boolean(selection && selection.rangeCount && !selection.isCollapsed && String(selection).length > 0);
    } catch (error) {
      return false;
    }
  }

  function messageActionsTapAllowed(target, msg) {
    if (!target || !target.closest || !msg) return false;
    if (target.closest('.msg-actions, .msg-reply-quote')) return false;
    var inHead = Boolean(target.closest('.msg-head'));
    var bubble = messageBubbleEl(msg);
    var inBubble = Boolean(bubble && bubble.contains(target));
    if (!inHead && !inBubble) return false;
    if (inBubble && target.closest('a, button, summary, details, input, textarea, select, label, img, picture, video, audio, code, pre, table, .msg-toggle, .msg-attachments, .msg-attachment, .msg-reactions, .msg-reaction-people')) {
      return false;
    }
    if (inHead && target.closest('a, button, summary, details, input, textarea, select, label')) return false;
    return true;
  }

  function messageActionsBottomLimit() {
    var limit = window.innerHeight || document.documentElement.clientHeight || 0;
    var composer = document.querySelector('.app > .main > .composer');
    if (composer) {
      var rect = composer.getBoundingClientRect();
      if (rect.height > 0 && rect.top > 0 && rect.top < limit) limit = rect.top;
    }
    return limit - 6;
  }

  function positionMessageActions(msg) {
    var pill = msg ? msg.querySelector('.msg-actions') : null;
    var bubble = messageBubbleEl(msg);
    if (!pill || !bubble) return;
    pill.style.setProperty('--actions-x', '0px');
    pill.style.setProperty('--actions-y', '0px');
    var bubbleRect = bubble.getBoundingClientRect();
    if (!bubbleRect.width && !bubbleRect.height) return;
    var pillWidth = pill.offsetWidth || 140;
    var pillHeight = pill.offsetHeight || 40;
    var out = 14;
    try {
      out = parseFloat(window.getComputedStyle(pill).getPropertyValue('--actions-out')) || 14;
    } catch (error) {
      out = 14;
    }
    // The pill straddles the bottom edge of its bubble: most of it sits inside
    // the message so ownership is obvious. If the composer would cover it,
    // slide it upward inside the bubble instead of hiding it behind the glass.
    var defaultBottom = bubbleRect.bottom + out;
    var limitBottom = messageActionsBottomLimit();
    var neededShift = Math.max(0, defaultBottom - limitBottom);
    var maxShift = Math.max(0, bubbleRect.height + out - pillHeight / 2);
    var shiftY = Math.min(neededShift, maxShift);
    pill.style.setProperty('--actions-y', Math.round(-shiftY) + 'px');
    var baseRight = bubbleRect.right - 7;
    var baseLeft = baseRight - pillWidth;
    var viewportRight = window.innerWidth || document.documentElement.clientWidth || 0;
    var margin = 8;
    var shiftX = 0;
    if (baseLeft < margin) shiftX = margin - baseLeft;
    else if (viewportRight && baseRight > viewportRight - margin) shiftX = viewportRight - margin - baseRight;
    pill.style.setProperty('--actions-x', Math.round(shiftX) + 'px');
  }

  function openHoverMessageActions(msg) {
    if (!msg || msg.classList.contains('is-sending')) return;
    if (hoverMessageActionsTimer) {
      window.clearTimeout(hoverMessageActionsTimer);
      hoverMessageActionsTimer = 0;
    }
    if (hoverMessageActionsMessage && hoverMessageActionsMessage !== msg) {
      hoverMessageActionsMessage.classList.remove('is-actions-hover');
    }
    hoverMessageActionsMessage = msg;
    msg.classList.add('is-actions-hover');
    positionMessageActions(msg);
  }

  function scheduleCloseHoverMessageActions(msg) {
    if (hoverMessageActionsTimer) window.clearTimeout(hoverMessageActionsTimer);
    hoverMessageActionsTimer = window.setTimeout(function () {
      hoverMessageActionsTimer = 0;
      if (hoverMessageActionsMessage === msg) {
        msg.classList.remove('is-actions-hover');
        hoverMessageActionsMessage = null;
      }
    }, HOVER_MESSAGE_ACTIONS_CLOSE_MS);
  }

  function messageHoverSurface(node) {
    return node && node.closest ? node.closest('.msg-head, .msg-bubble-wrap') : null;
  }

  function messageHoverInside(msg, node) {
    if (!msg || !node) return false;
    var surface = messageHoverSurface(node);
    return Boolean(surface && surface.closest('.msg') === msg);
  }

  function setupMessageActions() {
    if (messageActionsBound) return;
    messageActionsBound = true;
    document.addEventListener('pointerover', function (event) {
      if (!event.target || !event.target.closest || event.pointerType === 'touch') return;
      var surface = messageHoverSurface(event.target);
      var msg = surface ? surface.closest('.msg') : null;
      if (msg) openHoverMessageActions(msg);
    });
    document.addEventListener('pointerout', function (event) {
      if (event.pointerType === 'touch') return;
      var target = event.target;
      if (!target || !target.closest) return;
      var msg = target.closest('.msg');
      if (!msg) return;
      if (messageHoverInside(msg, event.relatedTarget)) return;
      if (hoverMessageActionsMessage === msg) scheduleCloseHoverMessageActions(msg);
    });
    document.addEventListener('focusin', function (event) {
      var msg = event.target && event.target.closest ? event.target.closest('.msg') : null;
      if (msg) positionMessageActions(msg);
    });
    document.addEventListener('click', function (event) {
      if (!messageActionsTapEnabled()) return;
      var target = event.target;
      if (!target || !target.closest) return;
      var msg = target.closest('.msg');
      if (!msg) {
        closeOpenMessageActions();
        return;
      }
      if (target.closest('.msg-actions')) return;
      if (openMessageActionsMessage && openMessageActionsMessage !== msg) closeOpenMessageActions();
      if (!messageActionsTapAllowed(target, msg)) {
        if (openMessageActionsMessage) closeOpenMessageActions();
        return;
      }
      if (messageActionsHasSelection()) return;
      if (openMessageActionsMessage === msg) {
        closeOpenMessageActions();
        return;
      }
      closeOpenMessageActions();
      positionMessageActions(msg);
      msg.classList.add('is-actions-open');
      openMessageActionsMessage = msg;
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (!openMessageActionsMessage && !hoverMessageActionsMessage) return;
      closeOpenMessageActions();
      closeHoverMessageActions();
    });
    document.addEventListener(
      'scroll',
      function () {
        closeOpenMessageActions();
        closeHoverMessageActions();
      },
      true,
    );
    window.addEventListener('resize', function () {
      closeOpenMessageActions();
      closeHoverMessageActions();
    });
    window.addEventListener('blur', function () {
      closeHoverMessageActions();
    });
  }

  function quickPullEnabled() {
    if (!isPhoneViewport()) return false;
    try {
      if (window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches) return true;
    } catch (error) {
      /* matchMedia unavailable */
    }
    return navigator.maxTouchPoints > 0;
  }

  function quickPullTargetAllowed(target, main) {
    if (!target || !target.closest || !main) return false;
    if (target.closest('.main.quick-chat-main') !== main) return false;
    if (target.closest('.composer, .thread-head, .quick-pull-new')) return false;
    return true;
  }

  function quickPullBlocked(main, thread) {
    if (!main || !thread || !document.body.contains(main) || !document.body.contains(thread)) return true;
    if (location.pathname === '/quick/new') return true;
    if (document.body.classList.contains('modal-open') || hasOpenModal()) return true;
    if (document.body.classList.contains('drawer-open') || sidebarMenuOpen()) return true;
    if (shareSheetOpen || document.body.classList.contains('share-sheet-open')) return true;
    if (document.body.classList.contains('sidebar-search-open') || document.querySelector('.sidebar-search-open, [data-sidebar-search].open, .search-bar-overlay.open')) return true;
    if (document.body.classList.contains('nav-animating')) return true;
    if (isUpdatePending()) return true;
    if (document.documentElement.classList.contains('keyboard-open')) return true;
    if (messageActionsHasSelection()) return true;
    if (incomingReveal.active || incomingReveal.pending) return true;
    if (chatSyncState.pendingChatId) return true;
    if (main.querySelector('[data-thread-incoming]:not([hidden]), .thread-incoming:not([hidden])')) return true;
    if (main.querySelector('.msg.is-sending, [data-optimistic-message], .send-glide, form[data-submitting="1"]')) return true;
    if (main.querySelector('.move-status [data-presence-state="working"], .move-status [data-presence-state="working-elsewhere"], [data-status-agent][data-presence-state="working"], [data-status-agent][data-presence-state="working-elsewhere"]')) return true;
    var field = main.querySelector('.composer-row .composer-input');
    if (!field) return true;
    if (String(field.value || '').trim() !== '') return true;
    if (activeReply) return true;
    var composer = field.closest('.composer');
    if (composer) {
      var token = composer.querySelector('[data-attach-token]');
      if (token && String(token.value || '').trim() !== '') return true;
      if (composer.querySelector('[data-attach-status]:not([hidden]), .pending-upload:not([hidden]), [data-attach-error]:not([hidden])')) return true;
      if (composer.querySelector('[data-reply-preview]:not([hidden]), .paste-form:not([hidden])')) return true;
    }
    return false;
  }

  function quickPullIndicator(main) {
    if (!main) return null;
    return main.querySelector('[data-quick-pull-new]');
  }

  function hideQuickPullIndicator(main) {
    if (quickPullState.frame) {
      window.cancelAnimationFrame(quickPullState.frame);
      quickPullState.frame = 0;
    }
    var targetMain = main || quickPullState.main || document.querySelector('.app > .main.quick-chat-main');
    var indicator = quickPullIndicator(targetMain);
    if (indicator) {
      indicator.hidden = true;
      indicator.classList.remove('is-visible', 'is-ready');
      indicator.style.removeProperty('--quick-pull-progress');
      var arc = indicator.querySelector('.quick-pull-arc');
      if (arc) arc.style.strokeDashoffset = '100';
    }
    quickPullState.progress = 0;
    quickPullState.pendingProgress = 0;
    quickPullState.ready = false;
  }

  function paintQuickPull(main, progress) {
    var indicator = quickPullIndicator(main);
    if (!indicator) return;
    var clamped = Math.max(0, Math.min(1, progress));
    var ready = clamped >= 1;
    quickPullState.progress = clamped;
    quickPullState.ready = ready;
    indicator.hidden = false;
    indicator.classList.add('is-visible');
    indicator.classList.toggle('is-ready', ready);
    indicator.style.setProperty('--quick-pull-progress', clamped.toFixed(3));
    var arc = indicator.querySelector('.quick-pull-arc');
    if (arc) arc.style.strokeDashoffset = String(100 - clamped * 100);
  }

  function scheduleQuickPullPaint(main, progress) {
    quickPullState.pendingProgress = progress;
    if (quickPullState.frame) return;
    quickPullState.frame = window.requestAnimationFrame(function () {
      quickPullState.frame = 0;
      if (quickPullState.touchId === null || !quickPullState.main) return;
      paintQuickPull(quickPullState.main, quickPullState.pendingProgress);
    });
  }

  function quickPullProgressFor(touch, startX, startY) {
    if (!touch) return null;
    var dx = touch.clientX - startX;
    var dy = touch.clientY - startY;
    if (dy > 0 || Math.abs(dx) > Math.abs(dy) * 1.2) return 0;
    var pull = -dy;
    if (pull <= QUICK_PULL_SLOP_PX) return 0;
    return Math.min(1, (pull - QUICK_PULL_SLOP_PX) / (QUICK_PULL_TRIGGER_PX - QUICK_PULL_SLOP_PX));
  }

  function quickPullTouch(event, id) {
    if (!event.touches) return null;
    for (var i = 0; i < event.touches.length; i += 1) {
      if (event.touches[i].identifier === id) return event.touches[i];
    }
    return null;
  }

  function resetQuickPullTouch() {
    quickPullState.touchId = null;
    quickPullState.thread = null;
    quickPullState.main = null;
    quickPullState.startX = 0;
    quickPullState.startY = 0;
    quickPullState.progress = 0;
    quickPullState.pendingProgress = 0;
    quickPullState.ready = false;
  }

  function cancelQuickPullGesture() {
    var activeMain = quickPullState.main;
    var hadTouch = quickPullState.touchId !== null;
    hideQuickPullIndicator(activeMain);
    if (hadTouch) resetQuickPullTouch();
  }

  function finishQuickPull(event, cancelled) {
    if (quickPullState.touchId === null) return;
    var main = quickPullState.main;
    var thread = quickPullState.thread;
    var startX = quickPullState.startX;
    var startY = quickPullState.startY;
    var changed = event.changedTouches && event.changedTouches[0];
    var computed = changed ? quickPullProgressFor(changed, startX, startY) : null;
    var progress = cancelled ? 0 : computed === null ? quickPullState.progress : computed;
    var canTrigger = !cancelled && progress >= 1 && main && thread && !quickPullBlocked(main, thread);
    if (quickPullState.frame) {
      window.cancelAnimationFrame(quickPullState.frame);
      quickPullState.frame = 0;
    }
    hideQuickPullIndicator(main);
    resetQuickPullTouch();
    if (!canTrigger) return;
    if (quickPullState.navigating) return;
    quickPullState.navigating = true;
    openNewQuickChat();
    window.setTimeout(function () {
      quickPullState.navigating = false;
    }, 1000);
  }

  function setupQuickChatPull() {
    if (quickPullState.bound) return;
    quickPullState.bound = true;
    document.addEventListener(
      'scroll',
      function (event) {
        var target = event.target;
        if (!target || !target.classList || !target.classList.contains('thread')) return;
        if (!target.closest('.quick-chat-main')) return;
        if (quickPullState.thread === target && quickPullState.touchId !== null && !threadAtTrueBottom(target)) cancelQuickPullGesture();
      },
      { capture: true, passive: true },
    );
    document.addEventListener(
      'touchstart',
      function (event) {
        if (event.touches && event.touches.length !== 1) {
          cancelQuickPullGesture();
          return;
        }
        var target = event.target;
        var main = target && target.closest ? target.closest('.main.quick-chat-main') : null;
        if (!main || !quickPullEnabled()) {
          if (quickPullState.touchId !== null) cancelQuickPullGesture();
          return;
        }
        var thread = main.querySelector('.thread-shell > .thread');
        if (!thread || !quickPullTargetAllowed(target, main)) {
          if (quickPullState.touchId !== null) cancelQuickPullGesture();
          return;
        }
        if (quickPullBlocked(main, thread)) return;
        if (thread.scrollHeight <= thread.clientHeight + 2) return;
        if (!threadAtTrueBottom(thread)) return;
        var touch = event.touches[0];
        quickPullState.touchId = touch.identifier;
        quickPullState.thread = thread;
        quickPullState.main = main;
        quickPullState.startX = touch.clientX;
        quickPullState.startY = touch.clientY;
        quickPullState.progress = 0;
        quickPullState.pendingProgress = 0;
        quickPullState.ready = false;
      },
      { passive: true },
    );
    document.addEventListener(
      'touchmove',
      function (event) {
        if (quickPullState.touchId === null) return;
        var touch = quickPullTouch(event, quickPullState.touchId);
        if (!touch) return;
        var main = quickPullState.main;
        var thread = quickPullState.thread;
        if (!main || !thread || quickPullBlocked(main, thread)) {
          cancelQuickPullGesture();
          return;
        }
        var progress = quickPullProgressFor(touch, quickPullState.startX, quickPullState.startY);
        if (!progress) {
          hideQuickPullIndicator(main);
          return;
        }
        scheduleQuickPullPaint(main, progress);
      },
      { passive: true },
    );
    document.addEventListener(
      'touchend',
      function (event) {
        if (quickPullState.touchId === null) return;
        if (!quickPullTouchTouches(event, quickPullState.touchId)) return;
        finishQuickPull(event, false);
      },
      { passive: true },
    );
    document.addEventListener(
      'touchcancel',
      function (event) {
        if (quickPullState.touchId === null) return;
        finishQuickPull(event, true);
      },
      { passive: true },
    );
    document.addEventListener('focusin', function (event) {
      if (quickPullState.touchId !== null && (isComposerField(event.target) || typingInField(event.target))) cancelQuickPullGesture();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) cancelQuickPullGesture();
    });
    window.addEventListener('blur', function () {
      cancelQuickPullGesture();
    });
    window.addEventListener('resize', function () {
      if (quickPullState.touchId !== null) cancelQuickPullGesture();
    });
  }

  function quickPullTouchTouches(event, id) {
    if (!event) return true;
    if (event.touches && event.touches.length) {
      for (var i = 0; i < event.touches.length; i += 1) {
        if (event.touches[i].identifier === id) return false;
      }
    }
    return true;
  }

  function setupReply() {
    if (replyBound) return;
    replyBound = true;
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented || !event.target || !event.target.closest) return;
      var jump = event.target.closest('[data-reply-jump]');
      if (jump) {
        event.preventDefault();
        scrollToTargetMessage('#message-' + jump.getAttribute('data-reply-jump'));
        return;
      }
      var cancel = event.target.closest('[data-action="cancel-reply"]');
      if (cancel) {
        event.preventDefault();
        clearReply();
        var fieldAfterCancel = document.querySelector('.composer-row .composer-input');
        if (fieldAfterCancel) fieldAfterCancel.focus({ preventScroll: true });
        return;
      }
      var trigger = event.target.closest('[data-reply-trigger]');
      if (!trigger) return;
      event.preventDefault();
      var chatId = currentMainChatId();
      if (!chatId) return;
      var pasteForm = document.querySelector('.paste-form');
      if (pasteForm && !pasteForm.hidden) setPasteOpen(false);
      activeReply = {
        chatId: chatId,
        id: trigger.getAttribute('data-reply-to') || '',
        author: trigger.getAttribute('data-reply-author') || '',
        excerpt: trigger.getAttribute('data-reply-excerpt') || '',
        created: trigger.getAttribute('data-reply-created') || '',
        meta: trigger.getAttribute('data-reply-meta') || '',
      };
      syncReplyBar();
      revealReplyComposer();
    });
  }

  function clearMessageHighlight(message, className) {
    if (!message || !className) return;
    if (!message._relayHighlightTimers) message._relayHighlightTimers = {};
    if (message._relayHighlightTimers[className]) {
      window.clearTimeout(message._relayHighlightTimers[className]);
      delete message._relayHighlightTimers[className];
    }
    message.classList.remove(className);
    if (!Object.keys(message._relayHighlightTimers).length) message.style.removeProperty('--highlight-delay');
  }

  function flashMessage(message, className, duration, startedAt) {
    if (!message || !className) return;
    var total = duration || HIGHLIGHT_MS;
    var start = typeof startedAt === 'number' ? startedAt : Date.now();
    var elapsed = Math.max(0, Date.now() - start);
    var remaining = total - elapsed;
    if (remaining <= 0) {
      clearMessageHighlight(message, className);
      return;
    }
    if (!message._relayHighlightTimers) message._relayHighlightTimers = {};
    if (message._relayHighlightTimers[className]) {
      window.clearTimeout(message._relayHighlightTimers[className]);
      delete message._relayHighlightTimers[className];
    }
    message.classList.remove(className);
    message.style.setProperty('--highlight-delay', (-elapsed) + 'ms');
    void message.offsetWidth;
    message.classList.add(className);
    message._relayHighlightTimers[className] = window.setTimeout(function () {
      if (!message._relayHighlightTimers) return;
      delete message._relayHighlightTimers[className];
      message.classList.remove(className);
      if (!Object.keys(message._relayHighlightTimers).length) message.style.removeProperty('--highlight-delay');
    }, remaining);
  }

  function unreadShownSet(chatId) {
    var key = String(chatId);
    if (!unreadShownByChat[key]) unreadShownByChat[key] = new Set();
    return unreadShownByChat[key];
  }

  function unreadMessageNode(thread, id) {
    if (!thread || id === null || id === undefined) return null;
    return thread.querySelector('.msg[data-message-id="' + String(id) + '"]');
  }

  function clearUnreadHighlightSession() {
    unreadActive.forEach(function (entry, id) {
      if (entry.timer) window.clearTimeout(entry.timer);
      var thread = document.querySelector('.app > .main .thread');
      var node = unreadMessageNode(thread, id);
      if (node) clearMessageHighlight(node, 'is-unread-highlight');
    });
    unreadActive.clear();
    unreadActiveChatId = null;
  }

  function applyActiveUnreadHighlights(chatId, thread) {
    if (unreadActiveChatId !== String(chatId) || !thread) return;
    unreadActive.forEach(function (entry, id) {
      var node = unreadMessageNode(thread, id);
      if (node && !node.classList.contains('is-unread-highlight')) {
        flashMessage(node, 'is-unread-highlight', HIGHLIGHT_MS, entry.startedAt);
      }
    });
  }

  function startUnreadHighlightBatch(chatId, ids, startedAt) {
    var chatKey = String(chatId);
    var thread = document.querySelector('.app > .main .thread');
    if (!thread || currentMainChatId() !== chatKey) return false;
    var start = typeof startedAt === 'number' ? startedAt : Date.now();
    var shown = unreadShownSet(chatKey);
    var fresh = [];
    ids.forEach(function (id) {
      var key = String(id);
      if (!key || shown.has(key) || fresh.indexOf(key) !== -1) return;
      var node = unreadMessageNode(thread, key);
      if (!node || node.classList.contains('is-mine') || node.classList.contains('is-deleted')) return;
      fresh.push(key);
    });
    if (!fresh.length) return false;
    if (unreadActiveChatId && unreadActiveChatId !== chatKey) clearUnreadHighlightSession();
    unreadActiveChatId = chatKey;
    var pending = unreadPendingByChat[chatKey];
    var remaining = Math.max(0, HIGHLIGHT_MS - (Date.now() - start));
    fresh.forEach(function (id) {
      shown.add(id);
      if (pending) {
        pending.delete(id);
        if (!pending.size) delete unreadPendingByChat[chatKey];
      }
      var node = unreadMessageNode(thread, id);
      if (!node) return;
      flashMessage(node, 'is-unread-highlight', HIGHLIGHT_MS, start);
      var timer = window.setTimeout(function () {
        var entry = unreadActive.get(id);
        if (!entry || entry.startedAt !== start) return;
        unreadActive.delete(id);
        var currentThread = document.querySelector('.app > .main .thread');
        var current = unreadMessageNode(currentThread, id);
        if (current) clearMessageHighlight(current, 'is-unread-highlight');
      }, remaining);
      unreadActive.set(id, { startedAt: start, timer: timer });
    });
    return true;
  }

  function queueUnreadHighlight(chatId, ids) {
    if (!chatId || !ids || !ids.length) return;
    var chatKey = String(chatId);
    var shown = unreadShownSet(chatKey);
    var pending = unreadPendingByChat[chatKey];
    if (!pending) {
      pending = new Set();
      unreadPendingByChat[chatKey] = pending;
    }
    ids.forEach(function (id) {
      var key = String(id);
      if (key && !shown.has(key)) pending.add(key);
    });
    if (!pending.size) delete unreadPendingByChat[chatKey];
    scheduleUnreadHighlightFlush();
  }

  function isUnreadMessageVisible(node, thread) {
    if (!node || !thread) return false;
    var threadRect = thread.getBoundingClientRect();
    var rect = node.getBoundingClientRect();
    return rect.bottom > threadRect.top + 1 && rect.top < threadRect.bottom - 1;
  }

  function flushPendingUnreadHighlights() {
    unreadFlushFrame = 0;
    if (!unreadPageFocused || document.hidden) return;
    var chatId = currentMainChatId();
    var thread = document.querySelector('.app > .main .thread');
    if (!chatId || !thread) return;
    var pending = unreadPendingByChat[String(chatId)];
    if (!pending || !pending.size) return;
    var visible = [];
    pending.forEach(function (id) {
      var node = unreadMessageNode(thread, id);
      if (!node) return;
      if (node.classList.contains('is-mine') || node.classList.contains('is-deleted')) {
        pending.delete(id);
        return;
      }
      if (isUnreadMessageVisible(node, thread)) visible.push(id);
    });
    if (!pending.size) delete unreadPendingByChat[String(chatId)];
    if (visible.length) startUnreadHighlightBatch(chatId, visible);
  }

  function scheduleUnreadHighlightFlush() {
    if (unreadFlushFrame) return;
    unreadFlushFrame = window.requestAnimationFrame(function () {
      unreadFlushFrame = 0;
      flushPendingUnreadHighlights();
    });
  }

  function collectUnseenUnreadIds(thread, chatId, afterId) {
    var boundary = Number(afterId);
    if (!thread || !Number.isFinite(boundary)) return [];
    var shown = unreadShownSet(chatId);
    var ids = [];
    thread.querySelectorAll('.msg[data-message-id]').forEach(function (node) {
      if (node.classList.contains('is-mine') || node.classList.contains('is-deleted')) return;
      var raw = node.getAttribute('data-message-id') || '';
      var id = Number(raw);
      if (!Number.isInteger(id) || id <= boundary) return;
      if (shown.has(String(raw))) return;
      ids.push(String(raw));
    });
    return ids;
  }

  function clearUnreadDivider() {
    if (unreadDividerNode && unreadDividerNode.parentNode) unreadDividerNode.parentNode.removeChild(unreadDividerNode);
    unreadDividerNode = null;
    unreadDividerChatId = '';
  }

  function skipUnreadOpening(chatId) {
    if (chatId === null || chatId === undefined || chatId === '') return;
    var key = String(chatId);
    delete unreadPendingOpeningByChat[key];
    unreadOpeningSeenByChat[key] = true;
  }

  function pruneUnreadAnchorOnLeave(chatId) {
    if (chatId === null || chatId === undefined || chatId === '') return;
    var key = String(chatId);
    var lock = readingLockForChat(key);
    if (lock && lock.unreadAnchor && !lock.ids.length) delete readingLocks[key];
    if (unreadDividerChatId === key) clearUnreadDivider();
  }

  function ensureUnreadDivider(thread, firstNode, count, chatId) {
    clearUnreadDivider();
    var node = document.createElement('div');
    node.className = 'unread-divider';
    node.setAttribute('data-unread-divider', '');
    node.setAttribute('role', 'separator');
    var labelText = count + ' unread message' + (count === 1 ? '' : 's');
    node.setAttribute('aria-label', labelText);
    var label = document.createElement('span');
    label.className = 'unread-divider-label';
    label.textContent = labelText;
    node.appendChild(label);
    thread.insertBefore(node, firstNode);
    unreadDividerNode = node;
    unreadDividerChatId = String(chatId);
    return node;
  }

  function unreadOpeningNodes(thread, ids) {
    var items = [];
    (ids || []).forEach(function (raw) {
      var id = String(raw);
      var node = unreadMessageNode(thread, id);
      if (!node || node.classList.contains('is-mine') || node.classList.contains('is-deleted')) return;
      items.push({ id: id, node: node });
    });
    items.sort(function (a, b) {
      return Number(a.id) - Number(b.id);
    });
    return items;
  }

  // Decide whether an unread opening anchors at the first unread message. Returns
  // true only when it actually moved the thread; callers otherwise fall back to bottom.
  function positionUnreadOpening(thread, chatId, opts) {
    if (!thread || !chatId) return false;
    var key = String(chatId);
    if (currentMainChatId() !== key) return false;
    if (opts && opts.explicitTarget) return false;
    if (readingLockForChat(key)) return false;
    if (unreadOpeningSeenByChat[key]) {
      delete unreadPendingOpeningByChat[key];
      return false;
    }
    var pending = unreadPendingOpeningByChat[key];
    if (pending && pending.pushTarget) {
      skipUnreadOpening(key);
      return false;
    }
    var ids = pending && pending.ids ? pending.ids.slice() : opts && opts.ids ? opts.ids.slice() : null;
    if (!ids || !ids.length) return false;
    var earlier = Boolean(
      (pending && pending.earlier) ||
        (opts && opts.earlier) ||
        (!pending && thread.hasAttribute('data-unread-earlier')),
    );
    delete unreadPendingOpeningByChat[key];
    unreadOpeningSeenByChat[key] = true;
    if (earlier) return false;
    var items = unreadOpeningNodes(thread, ids);
    if (!items.length) return false;
    var readable = readingReadableBounds(thread);
    var threadHeight = readable.bottom - readable.top;
    if (threadHeight <= 0) return false;
    var first = items[0].node;
    var last = items[items.length - 1].node;
    var blockHeight = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
    if (blockHeight <= threadHeight) return false;
    var divider = ensureUnreadDivider(thread, first, items.length, key);
    var threadRect = thread.getBoundingClientRect();
    var paddingTop = parseFloat(window.getComputedStyle(thread).paddingTop) || 0;
    var target = thread.scrollTop + (divider.getBoundingClientRect().top - threadRect.top) - paddingTop;
    var maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
    setThreadScrollTop(thread, Math.max(0, Math.min(maxScroll, target)));
    var lock = startReadingLock(key, []);
    lock.unreadAnchor = true;
    reconcileReadingLock(thread, lock);
    threadScrollState.atBottom = threadAtTrueBottom(thread);
    threadScrollState.initialized = true;
    syncJumpLatest();
    return true;
  }

  function highlightPushMessageIfNeeded(chatId, messageId) {
    if (!messageId || currentMainChatId() !== String(chatId)) return false;
    var thread = document.querySelector('.app > .main .thread');
    var node = unreadMessageNode(thread, messageId);
    if (!node || node.classList.contains('is-mine') || node.classList.contains('is-deleted')) return false;
    var shown = unreadShownSet(chatId);
    if (shown.has(String(messageId))) return false;
    return startUnreadHighlightBatch(chatId, [String(messageId)]);
  }

  function notificationMessageFromUrl(rawUrl) {
    try {
      var url = new URL(rawUrl || location.href, location.href);
      var match = /^\/chats\/(\d+)$/.exec(url.pathname);
      if (!match) return null;
      var raw = url.searchParams.get('notify');
      var messageId = raw && /^\d+$/.test(raw) ? raw : '';
      return { chatId: match[1], messageId: messageId };
    } catch (error) {
      return null;
    }
  }

  function clearNotificationParamFromUrl() {
    try {
      var url = new URL(location.href);
      if (!url.searchParams.has('notify')) return null;
      var entry = notificationMessageFromUrl(url.href);
      url.searchParams.delete('notify');
      var clean = url.pathname + (url.search || '') + url.hash;
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(window.history.state, '', clean);
      }
      document.querySelectorAll('input[name="return_to"]').forEach(function (input) {
        var value = input.value || '';
        if (value.indexOf('notify=') === -1) return;
        try {
          var target = new URL(value, location.origin);
          target.searchParams.delete('notify');
          input.value = target.pathname + (target.search || '') + target.hash;
        } catch (error) {
          /* leave unusual return paths untouched */
        }
      });
      return entry;
    } catch (error) {
      return null;
    }
  }

  function applyNotificationEntryFallback() {
    var entry = pendingPushOpen;
    if (!entry || !entry.fromUrl) return;
    if (currentMainChatId() !== String(entry.chatId)) {
      pendingPushOpen = null;
      return;
    }
    pendingPushOpen = null;
    if (entry.messageId) highlightPushMessageIfNeeded(entry.chatId, entry.messageId);
  }

  function handlePushOpen(data) {
    if (!data || !data.open) return false;
    var target = notificationMessageFromUrl(data.url || location.href);
    if (!target) return false;
    if (currentMainChatId() !== String(target.chatId)) return false;
    pendingPushOpen = {
      chatId: String(target.chatId),
      messageId: data.messageId !== undefined && data.messageId !== null ? String(data.messageId) : target.messageId,
      fromUrl: false,
      createdAt: Date.now(),
    };
    if (pendingPushOpen.messageId) highlightPushMessageIfNeeded(pendingPushOpen.chatId, pendingPushOpen.messageId);
    return true;
  }

  function processLiveUnreadHighlights(chatId, unreadAfterId, options) {
    options = options || {};
    var thread = document.querySelector('.app > .main .thread');
    if (!thread || currentMainChatId() !== String(chatId)) return;
    if (unreadAfterId === undefined || unreadAfterId === null) return;
    var ids = collectUnseenUnreadIds(thread, chatId, unreadAfterId);
    var pushEntry = pendingPushOpen && String(pendingPushOpen.chatId) === String(chatId) ? pendingPushOpen : null;
    if (pushEntry) {
      if (document.hidden || !unreadPageFocused) {
        if (ids.length) queueUnreadHighlight(chatId, ids);
        return;
      }
      pendingPushOpen = null;
      if (ids.length) startUnreadHighlightBatch(chatId, ids);
      if (pushEntry.messageId) highlightPushMessageIfNeeded(chatId, pushEntry.messageId);
      return;
    }
    if (!ids.length) return;
    if (options.opening) {
      var openingKey = String(chatId);
      if (!unreadOpeningSeenByChat[openingKey] && !readingLockForChat(openingKey)) {
        positionUnreadOpening(thread, chatId, { ids: ids, earlier: false });
      } else {
        delete unreadPendingOpeningByChat[openingKey];
      }
      queueUnreadHighlight(chatId, ids);
      return;
    }
    if (options.away || !unreadPageFocused || document.hidden || unreadAwayChatId === String(chatId)) {
      queueUnreadHighlight(chatId, ids);
      return;
    }
    if (options.wasNearBottom) return;
    queueUnreadHighlight(chatId, ids);
  }

  function syncUnreadHighlights() {
    var main = document.querySelector('.app > .main');
    var chatId = main ? main.getAttribute('data-chat-id') || '' : '';
    var thread = main ? main.querySelector('.thread') : null;
    if (!chatId || !thread) {
      if (unreadActive.size || unreadActiveChatId) clearUnreadHighlightSession();
      clearUnreadDivider();
      return;
    }
    var chatKey = String(chatId);
    if (unreadActiveChatId && unreadActiveChatId !== chatKey) clearUnreadHighlightSession();
    if (unreadDividerChatId && unreadDividerChatId !== chatKey) clearUnreadDivider();
    if (unreadAwayChatId && unreadAwayChatId !== chatKey) unreadAwayChatId = null;
    if (pendingPushOpen && String(pendingPushOpen.chatId) !== chatKey) pendingPushOpen = null;
    var marked = Array.prototype.slice.call(thread.querySelectorAll('.msg[data-unread-message]'));
    var markedIds = [];
    var shown = unreadShownSet(chatId);
    marked.forEach(function (message) {
      message.removeAttribute('data-unread-message');
      var id = message.getAttribute('data-message-id');
      if (id && !shown.has(String(id)) && !message.classList.contains('is-mine') && !message.classList.contains('is-deleted')) {
        markedIds.push(String(id));
      }
    });
    if (markedIds.length) {
      var pushTarget = Boolean(pendingPushOpen && pendingPushOpen.fromUrl && String(pendingPushOpen.chatId) === chatKey);
      unreadPendingOpeningByChat[chatKey] = {
        ids: markedIds,
        earlier: thread.hasAttribute('data-unread-earlier'),
        pushTarget: pushTarget,
      };
      queueUnreadHighlight(chatId, markedIds);
    }
    if (unreadActiveChatId === chatKey) applyActiveUnreadHighlights(chatId, thread);
    scheduleUnreadHighlightFlush();
  }

  function setupUnreadHighlightTracking() {
    if (unreadTrackingBound) return;
    unreadTrackingBound = true;
    document.addEventListener(
      'scroll',
      function (event) {
        var target = event.target;
        if (target && target.classList && target.classList.contains('thread')) {
          if (unreadDividerChatId && currentMainChatId() === unreadDividerChatId && threadAtTrueBottom(target)) clearUnreadDivider();
          scheduleUnreadHighlightFlush();
        }
      },
      true,
    );
    window.addEventListener('resize', scheduleUnreadHighlightFlush);
    window.addEventListener('focus', function () {
      unreadPageFocused = true;
      scheduleUnreadHighlightFlush();
    });
    window.addEventListener('blur', function () {
      unreadPageFocused = false;
      var chatId = currentMainChatId();
      if (chatId) unreadAwayChatId = chatId;
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        var chatId = currentMainChatId();
        if (chatId) unreadAwayChatId = chatId;
      } else {
        unreadPageFocused = true;
        scheduleUnreadHighlightFlush();
      }
    });
  }

  var LAYOUT_SELECTOR =
    '.sidebar .chat-row-shell[data-chat-id], .sidebar .doc-row-shell[data-doc-id], .sidebar .chat-pinned-ghost[data-pinned-ghost], .sidebar .chat-group[data-group-id]';

  var THREAD_REFLOW_MS = 240;
  var THREAD_REFLOW_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
  var THREAD_SCROLL_GUARD_MS = 1200;
  var programmaticThreadScroll = { thread: null, top: null, until: 0 };

  function markProgrammaticThreadScroll(thread, top) {
    if (!thread) return;
    programmaticThreadScroll.thread = thread;
    programmaticThreadScroll.top = top === undefined || top === null ? thread.scrollTop : top;
    programmaticThreadScroll.until = Date.now() + THREAD_SCROLL_GUARD_MS;
  }

  function isProgrammaticThreadScroll(thread) {
    var guard = programmaticThreadScroll;
    if (!thread || !guard.thread || guard.thread !== thread) return false;
    if (Date.now() > guard.until) return false;
    if (guard.top === null || guard.top === undefined) return false;
    return Math.abs(thread.scrollTop - guard.top) < 1;
  }

  function setThreadScrollTop(thread, top) {
    if (!thread) return 0;
    var maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
    thread.scrollTop = Math.max(0, Math.min(maxScroll, top));
    markProgrammaticThreadScroll(thread, thread.scrollTop);
    return thread.scrollTop;
  }

  function captureThreadReflow(thread) {
    if (!thread || !thread.querySelectorAll) return null;
    var entries = {};
    var threadTop = thread.getBoundingClientRect().top;
    var anchorId = null;
    var anchorOffset = 0;
    Array.prototype.forEach.call(thread.querySelectorAll(':scope > .msg[data-message-id]'), function (node) {
      var id = node.getAttribute('data-message-id') || '';
      if (!id) return;
      var rect = node.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      entries[id] = { top: rect.top, bottom: rect.bottom, height: rect.height };
      if (anchorId === null && rect.bottom > threadTop + 1) {
        anchorId = id;
        anchorOffset = rect.top - threadTop;
      }
    });
    return {
      chatId: currentMainChatId(),
      entries: entries,
      top: thread.scrollTop,
      nearBottom: threadNearBottom(thread),
      anchorId: anchorId,
      anchorOffset: anchorOffset,
    };
  }

  function cancelThreadReflowNode(node) {
    var record = node && node._relayReflowAnim;
    if (!record) return;
    node._relayReflowAnim = null;
    node.classList.remove('flip-moving');
    try {
      record.anim.cancel();
    } catch (error) {
      /* already finished */
    }
  }

  function finishThreadReflow(thread) {
    if (!thread || !thread.querySelectorAll) return;
    Array.prototype.forEach.call(thread.querySelectorAll(':scope > .msg[data-message-id]'), cancelThreadReflowNode);
  }

  function startThreadReflowAnimation(node, dy, duration, easing) {
    if (!node || !node.isConnected || !node.animate) return false;
    var animation;
    try {
      animation = node.animate(
        [{ transform: 'translate3d(0, ' + dy + 'px, 0)' }, { transform: 'translate3d(0, 0, 0)' }],
        { duration: duration, easing: easing, fill: 'both' },
      );
    } catch (error) {
      return false;
    }
    var record = { anim: animation, duration: duration, easing: easing };
    node._relayReflowAnim = record;
    node.classList.add('flip-moving');
    var settle = function () {
      if (node._relayReflowAnim !== record) return;
      node._relayReflowAnim = null;
      node.classList.remove('flip-moving');
      try {
        animation.cancel();
      } catch (error) {
        /* already finished */
      }
    };
    animation.onfinish = settle;
    animation.oncancel = function () {
      if (node._relayReflowAnim !== record) return;
      node._relayReflowAnim = null;
      node.classList.remove('flip-moving');
    };
    return true;
  }

  function captureActiveThreadReflow(thread) {
    if (!thread || !thread.querySelectorAll) return null;
    var items = [];
    Array.prototype.forEach.call(thread.querySelectorAll(':scope > .msg[data-message-id]'), function (node) {
      var record = node._relayReflowAnim;
      if (!record) return;
      var rect = node.getBoundingClientRect();
      var elapsed = 0;
      try {
        elapsed = Number(record.anim.currentTime) || 0;
      } catch (error) {
        elapsed = 0;
      }
      items.push({ node: node, record: record, top: rect.top, elapsed: elapsed });
    });
    return items.length ? items : null;
  }

  function resumeActiveThreadReflow(items) {
    if (!items || !items.length) return;
    items.forEach(function (item) {
      var node = item.node;
      if (!node.isConnected || node._relayReflowAnim !== item.record) return;
      var remaining = Math.max(16, Math.round(item.record.duration - item.elapsed));
      cancelThreadReflowNode(node);
      var rect = node.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      var dy = item.top - rect.top;
      if (Math.abs(dy) < 0.5) return;
      startThreadReflowAnimation(node, dy, remaining, item.record.easing);
    });
  }

  function playThreadReflow(snapshot, thread, opts) {
    if (!snapshot || !thread || !thread.isConnected || !thread.animate) return 0;
    if (prefersReducedMotion() || document.hidden) return 0;
    var entries = snapshot.entries || {};
    var ids = Object.keys(entries);
    if (!ids.length) return 0;
    var view = thread.getBoundingClientRect();
    var viewHeight = thread.clientHeight || view.height || window.innerHeight || 1;
    var viewTop = view.top;
    var viewBottom = viewTop + viewHeight;
    var margin = viewHeight * 0.75;
    var farJump = viewHeight * 1.6;
    var duration = opts && opts.duration ? opts.duration : THREAD_REFLOW_MS;
    var easing = opts && opts.easing ? opts.easing : THREAD_REFLOW_EASING;
    var moves = [];
    var abort = false;
    ids.forEach(function (id) {
      var node = revealNodeById(thread, id);
      if (!node || !node.getBoundingClientRect) return;
      var prev = entries[id];
      /* Snapshot tops already include any transform active when it was captured. */
      cancelThreadReflowNode(node);
      var rect = node.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      var dy = prev.top - rect.top;
      if (Math.abs(dy) < 1) return;
      var oldVisible = prev.bottom > viewTop && prev.top < viewBottom;
      var finalVisible = rect.bottom > viewTop && rect.top < viewBottom;
      /* Big jumps replace the viewport at once; a FLIP there would mix sliding
         old cards with cards that teleported in. Keep far jumps instant. */
      if (!oldVisible && finalVisible && Math.abs(dy) > farJump) {
        abort = true;
        return;
      }
      var nearOld = prev.bottom > viewTop - margin && prev.top < viewBottom + margin;
      var nearFinal = rect.bottom > viewTop - margin && rect.top < viewBottom + margin;
      if (!oldVisible && !finalVisible && !(nearOld && nearFinal)) return;
      moves.push({ node: node, dy: dy });
    });
    markProgrammaticThreadScroll(thread, thread.scrollTop);
    if (abort) return 0;
    var started = 0;
    moves.forEach(function (move) {
      if (startThreadReflowAnimation(move.node, move.dy, duration, easing)) started += 1;
    });
    return started;
  }

  function layoutSnapshotKey(node) {
    if (!node || !node.getAttribute || !node.classList) return '';
    if (node.classList.contains('chat-row-shell')) {
      var chatId = node.getAttribute('data-chat-id');
      return chatId ? 'chat:' + chatId : '';
    }
    if (node.classList.contains('doc-row-shell')) {
      var docId = node.getAttribute('data-doc-id');
      return docId ? 'doc:' + docId : '';
    }
    if (node.classList.contains('chat-pinned-ghost')) {
      var ghostId = node.getAttribute('data-pinned-ghost');
      return ghostId ? 'ghost:' + ghostId : '';
    }
    if (node.classList.contains('chat-group')) {
      var groupId = node.getAttribute('data-group-id');
      return groupId ? 'group:' + groupId : '';
    }
    if (node.classList.contains('msg')) {
      var messageId = node.getAttribute('data-message-id');
      return messageId ? 'msg:' + messageId : '';
    }
    return '';
  }

  function captureLayoutSnapshot() {
    var snapshot = {};
    Array.prototype.forEach.call(document.querySelectorAll(LAYOUT_SELECTOR), function (node) {
      if (!node.getClientRects().length) return;
      var key = layoutSnapshotKey(node);
      if (!key) return;
      var rect = node.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      if (rect.bottom < -300 || rect.top > window.innerHeight + 300) return;
      snapshot[key] = { left: rect.left, top: rect.top };
    });
    return snapshot;
  }

  function animateLayoutSnapshot(snapshot) {
    if (!snapshot || prefersReducedMotion()) return;
    var moves = [];
    Array.prototype.forEach.call(document.querySelectorAll(LAYOUT_SELECTOR), function (node) {
      if (!node.getClientRects().length) return;
      var key = layoutSnapshotKey(node);
      var prev = key ? snapshot[key] : null;
      if (!prev) return;
      var rect = node.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      var dx = prev.left - rect.left;
      var dy = prev.top - rect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      if (Math.abs(dy) > window.innerHeight * 1.25 || Math.abs(dx) > window.innerWidth) return;
      moves.push({ node: node, dx: dx, dy: dy });
    });
    moves.forEach(function (move) {
      var ancestor = move.node.parentElement;
      while (ancestor) {
        for (var i = 0; i < moves.length; i += 1) {
          if (moves[i].node === ancestor) {
            move.skip = true;
            break;
          }
        }
        if (move.skip) break;
        ancestor = ancestor.parentElement;
      }
    });
    moves.forEach(function (move) {
      if (move.skip || !move.node.animate) return;
      move.node.classList.add('flip-moving');
      var animation = move.node.animate(
        [{ transform: 'translate(' + move.dx + 'px, ' + move.dy + 'px)' }, { transform: 'none' }],
        { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
      var cleanup = function () { move.node.classList.remove('flip-moving'); };
      animation.onfinish = cleanup;
      animation.oncancel = cleanup;
    });
  }

  function shouldSkipSendEnteringMessage(message) {
    if (!message || !message.getAttribute) return false;
    var token = message.getAttribute('data-client-token') || '';
    if (!token) return false;
    if (sendGlides[token]) return true;
    var startedAt = recentSendTokens[token];
    return Boolean(startedAt && Date.now() - startedAt < 2500);
  }

  function animateEnteringMessage(message) {
    if (!message || prefersReducedMotion()) return;
    if (shouldSkipSendEnteringMessage(message)) return;
    message.classList.add('is-entering');
    if (!message.animate) {
      message.classList.remove('is-entering');
      return;
    }
    var animation = message.animate(
      [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
      { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
    var cleanup = function () { message.classList.remove('is-entering'); };
    animation.onfinish = cleanup;
    animation.oncancel = cleanup;
  }

  function thinkingNow() {
    return window.performance && typeof window.performance.now === 'function' ? window.performance.now() : Date.now();
  }

  function currentThinkingChatId() {
    var main = document.querySelector('.app > .main');
    return main ? main.getAttribute('data-chat-id') || '' : '';
  }

  function thinkingThread() {
    return document.querySelector('.app > .main .thread');
  }

  function thinkingChevronMarkup() {
    return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  }

  function makeThinkingBlock(entry, retained) {
    var started = Date.parse(String((entry && (entry.started_at || entry.startedAt)) || ''));
    var messageId = entry && entry.message_id !== undefined && entry.message_id !== null
      ? String(entry.message_id)
      : entry && entry.messageId !== undefined && entry.messageId !== null
        ? String(entry.messageId)
        : '';
    var chatId = entry && entry.chat_id !== undefined && entry.chat_id !== null
      ? String(entry.chat_id)
      : entry && entry.chatId !== undefined && entry.chatId !== null
        ? String(entry.chatId)
        : '';
    return {
      keyId: String((entry && entry.key_id) || (entry && entry.keyId) || ''),
      agentName: String((entry && entry.agent_name) || (entry && entry.agentName) || ''),
      blockId: String((entry && entry.block_id) || (entry && entry.blockId) || ''),
      text: String((entry && entry.text) || ''),
      chatId: chatId,
      messageId: messageId,
      retained: Boolean(retained),
      startedAt: Number.isFinite(started) ? started : Date.now(),
      expanded: !retained,
      userScrolled: Boolean(retained),
      programmaticUntil: 0,
      node: null,
      toggle: null,
      collapse: null,
      body: null,
      textEl: null,
      renderFrame: 0,
    };
  }

  function normalizeRetainedThinking(entry, fallbackChatId) {
    if (!entry || entry.message_id === undefined || entry.message_id === null) return null;
    var chatId = entry.chat_id !== undefined && entry.chat_id !== null ? String(entry.chat_id) : String(fallbackChatId || '');
    if (!chatId) return null;
    var started = Date.parse(String(entry.started_at || ''));
    return {
      chatId: chatId,
      messageId: String(entry.message_id),
      keyId: String(entry.key_id || ''),
      agentName: String(entry.agent_name || ''),
      blockId: String(entry.block_id || ''),
      text: String(entry.text || ''),
      startedAt: Number.isFinite(started) ? started : Date.now(),
      retainedAt: Date.parse(String(entry.retained_at || '')) || Date.now(),
    };
  }

  function autoScrollThinking(block, immediate) {
    if (!block || !block.body || block.userScrolled) return;
    var max = Math.max(0, block.body.scrollHeight - block.body.clientHeight);
    if (max <= 0 || Math.abs(block.body.scrollTop - max) < 1) return;
    var distance = max - block.body.scrollTop;
    block.programmaticUntil = thinkingNow() + 500;
    if (
      !immediate &&
      distance <= Math.max(160, Math.round(block.body.clientHeight * 0.75)) &&
      !prefersReducedMotion() &&
      typeof block.body.scrollTo === 'function'
    ) {
      try {
        block.body.scrollTo({ top: max, behavior: 'smooth' });
        return;
      } catch (error) {
        /* fall back to instant scroll */
      }
    }
    block.body.scrollTop = max;
  }

  function setThinkingExpanded(block, expanded) {
    if (!block) return;
    block.expanded = Boolean(expanded);
    if (!block.node) return;
    block.toggle.setAttribute('aria-expanded', block.expanded ? 'true' : 'false');
    block.node.setAttribute('data-thinking-expanded', block.expanded ? 'true' : 'false');
    if (block.expanded && !block.userScrolled && !block.retained) {
      window.setTimeout(function () {
        if (block.node && block.node.isConnected) autoScrollThinking(block, false);
      }, prefersReducedMotion() ? 0 : 240);
    }
  }

  function thinkingToggleLabel(block) {
    if (block.retained) return block.agentName ? block.agentName + ' thinking' : 'Thinking';
    return block.agentName ? block.agentName + ' is thinking' : 'Thinking';
  }

  function createThinkingNode(block) {
    var node = document.createElement('aside');
    node.className = 'live-thinking' + (block.retained ? ' is-retained-thinking' : '');
    if (block.retained) {
      node.setAttribute('data-retained-thinking', '');
      node.setAttribute('data-thinking-message-id', block.messageId || '');
    } else {
      node.setAttribute('data-live-thinking', '');
    }
    node.setAttribute('data-thinking-agent-key-id', block.keyId);
    node.setAttribute('data-thinking-block-id', block.blockId);
    node.setAttribute('data-thinking-expanded', block.retained && block.expanded ? 'true' : 'false');
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', block.agentName ? block.agentName + ' thinking' : 'Thinking');
    var toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'thinking-toggle';
    toggle.setAttribute('data-thinking-toggle', '');
    toggle.setAttribute('aria-expanded', block.expanded ? 'true' : 'false');
    toggle.setAttribute('aria-label', thinkingToggleLabel(block));
    var label = document.createElement('span');
    label.className = 'thinking-label';
    label.textContent = 'Thinking';
    var chevron = document.createElement('span');
    chevron.className = 'thinking-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.innerHTML = thinkingChevronMarkup();
    toggle.appendChild(label);
    toggle.appendChild(chevron);
    var collapse = document.createElement('div');
    collapse.className = 'thinking-collapse';
    var inner = document.createElement('div');
    inner.className = 'thinking-collapse-inner';
    var body = document.createElement('div');
    body.className = 'thinking-body';
    body.setAttribute('data-thinking-body', '');
    var text = document.createElement('div');
    text.className = 'thinking-text';
    text.setAttribute('data-thinking-text', '');
    body.appendChild(text);
    inner.appendChild(body);
    collapse.appendChild(inner);
    node.appendChild(toggle);
    node.appendChild(collapse);
    toggle.addEventListener('click', function (event) {
      event.preventDefault();
      setThinkingExpanded(block, !block.expanded);
    });
    var stopAuto = function () {
      block.userScrolled = true;
    };
    body.addEventListener('touchstart', stopAuto, { passive: true });
    body.addEventListener('pointerdown', stopAuto, { passive: true });
    body.addEventListener('wheel', stopAuto, { passive: true });
    body.addEventListener(
      'scroll',
      function () {
        if (thinkingNow() < block.programmaticUntil) return;
        block.userScrolled = true;
      },
      { passive: true },
    );
    block.node = node;
    block.toggle = toggle;
    block.collapse = collapse;
    block.body = body;
    block.textEl = text;
    if (block.retained) {
      node.setAttribute('data-thinking-expanded', block.expanded ? 'true' : 'false');
    } else {
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(function () {
          if (block.node !== node || !node.isConnected) return;
          node.setAttribute('data-thinking-expanded', block.expanded ? 'true' : 'false');
        });
      });
    }
    return node;
  }

  function syncThinkingDom() {
    var thread = thinkingThread();
    if (!thread) return;
    var blocks = Object.keys(thinkingState.blocks)
      .map(function (key) {
        return thinkingState.blocks[key];
      })
      .filter(function (block) {
        return Boolean(block);
      });
    blocks.sort(function (a, b) {
      return a.startedAt - b.startedAt || String(a.keyId).localeCompare(String(b.keyId));
    });
    blocks.forEach(function (block) {
      if (!block.node) createThinkingNode(block);
      block.node.setAttribute('data-thinking-agent-key-id', block.keyId);
      block.node.setAttribute('data-thinking-block-id', block.blockId);
      if (block.agentName) {
        block.node.setAttribute('aria-label', block.agentName + ' thinking');
        block.toggle.setAttribute('aria-label', thinkingToggleLabel(block));
      }
    });
    var expected = blocks.map(function (block) {
      return block.node;
    });
    var anchor = thread.querySelector(':scope > [data-thread-incoming], :scope > [data-attach-status], :scope > [data-attach-error]');
    var same = expected.every(function (node, index) {
      var wantNext = index + 1 < expected.length ? expected[index + 1] : anchor || null;
      return node.parentNode === thread && node.nextElementSibling === wantNext;
    });
    if (!same) {
      expected.forEach(function (node) {
        if (anchor) thread.insertBefore(node, anchor);
        else thread.appendChild(node);
      });
    }
  }

  function removeRetainedThinkingNode(chatId) {
    var id = String(chatId || '');
    var block = retainedThinkingState.blocks[id];
    if (block && block.node) block.node.remove();
    if (id) delete retainedThinkingState.blocks[id];
  }

  function setRetainedThinkingEntry(chatId, rawEntry) {
    var id = String(chatId || '');
    if (!id) return;
    var entry = rawEntry ? normalizeRetainedThinking(rawEntry, id) : null;
    if (entry) retainedThinkingState.entries[id] = entry;
    else delete retainedThinkingState.entries[id];
    if (currentThinkingChatId() === id) syncRetainedThinkingDom();
  }

  function syncRetainedThinkingSnapshot(entries, chatId) {
    if (!Array.isArray(entries)) return;
    var scopedChat = String(chatId || '');
    if (!scopedChat) retainedThinkingState.entries = {};
    var seen = {};
    entries.forEach(function (raw) {
      var entry = normalizeRetainedThinking(raw, scopedChat);
      if (!entry) return;
      if (scopedChat && entry.chatId !== scopedChat) return;
      retainedThinkingState.entries[entry.chatId] = entry;
      seen[entry.chatId] = true;
    });
    if (scopedChat && !seen[scopedChat]) delete retainedThinkingState.entries[scopedChat];
    if (currentThinkingChatId() === scopedChat || !scopedChat) syncRetainedThinkingDom();
  }

  function syncRetainedThinkingForChat(rawEntry, chatId) {
    var id = String(chatId || '');
    if (!id) return;
    if (rawEntry) {
      var entry = normalizeRetainedThinking(rawEntry, id);
      if (entry) retainedThinkingState.entries[id] = entry;
      else delete retainedThinkingState.entries[id];
    } else {
      delete retainedThinkingState.entries[id];
    }
    if (currentThinkingChatId() === id) syncRetainedThinkingDom();
  }

  function syncRetainedThinkingDom() {
    var thread = thinkingThread();
    var chatId = currentThinkingChatId();
    if (!thread) return;
    var entry = chatId ? retainedThinkingState.entries[chatId] : null;
    var message = null;
    if (entry) {
      var safe = String(entry.messageId).replace(/["\\]/g, '');
      message = thread.querySelector(':scope > .msg[data-message-id="' + safe + '"]');
    }
    if (!entry || !message) {
      if (chatId) removeRetainedThinkingNode(chatId);
      Array.prototype.forEach.call(thread.querySelectorAll(':scope > [data-retained-thinking]'), function (node) {
        node.remove();
      });
      return;
    }
    var block = retainedThinkingState.blocks[chatId] || null;
    if (!block || block.messageId !== entry.messageId || block.blockId !== entry.blockId) {
      removeRetainedThinkingNode(chatId);
      block = makeThinkingBlock(entry, true);
      block.chatId = chatId;
      block.messageId = entry.messageId;
      createThinkingNode(block);
      retainedThinkingState.blocks[chatId] = block;
    } else {
      if (entry.agentName) block.agentName = entry.agentName;
      if (block.agentName) {
        block.node.setAttribute('aria-label', block.agentName + ' thinking');
        block.toggle.setAttribute('aria-label', thinkingToggleLabel(block));
      }
      if (block.text !== entry.text) block.text = entry.text;
    }
    if (block.textEl && block.textEl.textContent !== block.text) block.textEl.textContent = block.text;
    block.node.setAttribute('data-thinking-message-id', block.messageId);
    block.node.setAttribute('data-thinking-agent-key-id', block.keyId);
    block.node.setAttribute('data-thinking-block-id', block.blockId);
    if (block.node.parentNode !== thread || block.node.previousElementSibling !== message) {
      thread.insertBefore(block.node, message.nextSibling || null);
    }
    Array.prototype.forEach.call(thread.querySelectorAll(':scope > [data-retained-thinking]'), function (node) {
      if (node !== block.node) node.remove();
    });
  }

  function renderThinkingBlock(block) {
    if (!block || !thinkingState.blocks[block.keyId]) return;
    syncThinkingDom();
    if (!block.node || !block.node.isConnected) return;
    var thread = thinkingThread();
    var wasAtBottom = thread ? threadNearBottom(thread) : false;
    if (block.textEl && block.textEl.textContent !== block.text) block.textEl.textContent = block.text;
    if (block.expanded && !block.userScrolled) autoScrollThinking(block, false);
    if (thread && wasAtBottom && !readingLockForChat(currentMainChatId())) {
      var max = Math.max(0, thread.scrollHeight - thread.clientHeight);
      if (Math.abs(thread.scrollTop - max) > 1) {
        thread.scrollTop = max;
        markProgrammaticThreadScroll(thread, thread.scrollTop);
      }
      threadScrollState.atBottom = true;
    }
    syncJumpLatest();
  }

  function scheduleThinkingRender(block) {
    if (!block || block.renderFrame) return;
    block.renderFrame = window.requestAnimationFrame(function () {
      block.renderFrame = 0;
      renderThinkingBlock(block);
    });
  }

  function removeThinkingBlock(keyId, blockId, animate) {
    keyId = String(keyId || '');
    var block = thinkingState.blocks[keyId];
    if (!block) return thinkingState.folds[keyId] ? thinkingState.folds[keyId].promise : Promise.resolve();
    if (blockId && block.blockId !== String(blockId)) return Promise.resolve();
    delete thinkingState.blocks[keyId];
    if (block.renderFrame) {
      window.cancelAnimationFrame(block.renderFrame);
      block.renderFrame = 0;
    }
    var node = block.node;
    if (!node || !node.isConnected) {
      syncThinkingDom();
      return Promise.resolve();
    }
    if (!animate || prefersReducedMotion()) {
      node.remove();
      syncThinkingDom();
      return Promise.resolve();
    }
    var entry = { finish: null, promise: null };
    entry.promise = new Promise(function (resolve) {
      var done = false;
      var animation = null;
      var finish = function () {
        if (done) return;
        done = true;
        if (animation) {
          try {
            animation.cancel();
          } catch (error) {
            /* already finished */
          }
        }
        node.remove();
        if (thinkingState.folds[keyId] === entry) delete thinkingState.folds[keyId];
        resolve();
        syncThinkingDom();
      };
      entry.finish = finish;
      node.setAttribute('data-thinking-folding', '');
      node.setAttribute('data-thinking-expanded', 'false');
      node.classList.add('is-thinking-folding');
      var height = Math.round(node.getBoundingClientRect().height);
      if (node.animate && height > 0) {
        animation = node.animate(
          [
            { height: height + 'px', opacity: 1, transform: 'translateY(0)' },
            { height: '0px', opacity: 0, transform: 'translateY(-4px)' },
          ],
          { duration: THINKING_FOLD_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
        );
        animation.onfinish = finish;
        animation.oncancel = finish;
        window.setTimeout(finish, THINKING_FOLD_MS + 120);
      } else {
        window.setTimeout(finish, THINKING_FOLD_MS);
      }
    });
    thinkingState.folds[keyId] = entry;
    return entry.promise;
  }

  function waitForThinkingFold(keyId) {
    var entry = thinkingState.folds[String(keyId || '')];
    return entry ? entry.promise : Promise.resolve();
  }

  function clearThinkingState() {
    Object.keys(thinkingState.blocks).forEach(function (keyId) {
      var block = thinkingState.blocks[keyId];
      if (block && block.renderFrame) window.cancelAnimationFrame(block.renderFrame);
      if (block && block.node) block.node.remove();
      delete thinkingState.blocks[keyId];
    });
    Object.keys(thinkingState.folds).forEach(function (keyId) {
      var entry = thinkingState.folds[keyId];
      if (entry && typeof entry.finish === 'function') entry.finish();
      delete thinkingState.folds[keyId];
    });
    Object.keys(retainedThinkingState.blocks).forEach(function (chatId) {
      var retained = retainedThinkingState.blocks[chatId];
      if (retained && retained.node) retained.node.remove();
      delete retainedThinkingState.blocks[chatId];
    });
    document.querySelectorAll('[data-live-thinking], [data-retained-thinking]').forEach(function (node) {
      node.remove();
    });
  }

  function syncThinkingSnapshot(entries, chatId) {
    if (!Array.isArray(entries)) return;
    var activeChat = String(chatId || currentThinkingChatId() || '');
    if (!activeChat) return;
    var byKey = {};
    entries.forEach(function (entry) {
      if (!entry || entry.key_id === null || entry.key_id === undefined) return;
      if (entry.chat_id !== undefined && entry.chat_id !== null && String(entry.chat_id) !== activeChat) return;
      byKey[String(entry.key_id)] = entry;
    });
    Object.keys(thinkingState.blocks).forEach(function (keyId) {
      var block = thinkingState.blocks[keyId];
      var entry = byKey[keyId];
      if (!entry || String(entry.block_id || '') !== block.blockId) removeThinkingBlock(keyId, block.blockId, true);
    });
    Object.keys(byKey).forEach(function (keyId) {
      var entry = byKey[keyId];
      var block = thinkingState.blocks[keyId];
      if (!block || block.blockId !== String(entry.block_id || '')) {
        if (block) removeThinkingBlock(keyId, block.blockId, false);
        block = makeThinkingBlock(entry);
        thinkingState.blocks[keyId] = block;
        syncThinkingDom();
        scheduleThinkingRender(block);
        return;
      }
      var nextText = String(entry.text || '');
      if (entry.agent_name) block.agentName = String(entry.agent_name);
      if (nextText.length >= block.text.length) block.text = nextText;
      scheduleThinkingRender(block);
    });
  }

  function handleThinkingEvent(payload) {
    if (!payload || payload.type !== 'thinking') return;
    if (payload.phase === 'snapshot') {
      syncThinkingSnapshot(payload.entries, '');
      syncRetainedThinkingSnapshot(payload.retained, '');
      return;
    }
    if (payload.phase === 'retained') {
      var retainedEntry = payload.entry || null;
      var retainedChat = retainedEntry && retainedEntry.chat_id !== undefined && retainedEntry.chat_id !== null
        ? retainedEntry.chat_id
        : payload.chat_id;
      setRetainedThinkingEntry(retainedChat, retainedEntry);
      return;
    }
    if (payload.phase === 'retained-clear') {
      setRetainedThinkingEntry(payload.chat_id, null);
      return;
    }
    var chatId = currentThinkingChatId();
    if (!chatId || String(payload.chat_id || '') !== String(chatId)) return;
    var keyId = String(payload.key_id || '');
    if (!keyId) return;
    if (payload.phase === 'clear') {
      removeThinkingBlock(keyId, payload.block_id, true);
      return;
    }
    if (payload.phase !== 'delta') return;
    var blockId = String(payload.block_id || '');
    if (!blockId) return;
    var block = thinkingState.blocks[keyId];
    if (block && block.blockId !== blockId) {
      removeThinkingBlock(keyId, block.blockId, false);
      block = null;
    }
    if (!block) {
      block = makeThinkingBlock({
        key_id: keyId,
        agent_name: payload.agent_name,
        block_id: blockId,
        text: '',
        started_at: new Date().toISOString(),
      });
      thinkingState.blocks[keyId] = block;
      syncThinkingDom();
    }
    if (payload.agent_name) block.agentName = String(payload.agent_name);
    var delta = String(payload.delta || '');
    if (delta && block.text.length < 32768) block.text += delta;
    scheduleThinkingRender(block);
  }

  function settleThinkingBeforeReply(data, chatId) {
    var thread = thinkingThread();
    if (!thread) return Promise.resolve();
    if (!Object.keys(thinkingState.blocks).length && !Object.keys(thinkingState.folds).length) return Promise.resolve();
    var oldIds = {};
    thread.querySelectorAll(':scope > .msg[data-message-id]').forEach(function (node) {
      var id = node.getAttribute('data-message-id');
      if (id) oldIds[id] = true;
    });
    var html = String((data && data.mainHtml) || '');
    var tags = html.match(/<article\b[^>]*>/g) || [];
    var keyIds = {};
    tags.forEach(function (tag) {
      var agent = /data-agent-key-id="([^"]+)"/.exec(tag);
      var id = /data-message-id="([^"]+)"/.exec(tag);
      if (agent && id && !oldIds[id[1]]) keyIds[agent[1]] = true;
    });
    var waits = [];
    Object.keys(keyIds).forEach(function (keyId) {
      var block = thinkingState.blocks[keyId];
      if (block) waits.push(removeThinkingBlock(keyId, block.blockId, true));
      else if (thinkingState.folds[keyId]) waits.push(thinkingState.folds[keyId].promise);
    });
    if (!waits.length) return Promise.resolve();
    return Promise.all(waits).then(function () {
      return undefined;
    });
  }

  function isRevealableAgentMessage(node) {
    return Boolean(
      node &&
        node.classList &&
        node.classList.contains('msg') &&
        !node.classList.contains('is-mine') &&
        !node.classList.contains('is-deleted') &&
        node.hasAttribute &&
        node.hasAttribute('data-message-id'),
    );
  }

  function revealNodeById(thread, id) {
    if (!thread || id === null || id === undefined) return null;
    var safe = String(id).replace(/["\\]/g, '');
    return thread.querySelector(':scope > .msg[data-message-id="' + safe + '"]');
  }

  function incomingRevealMode() {
    if (prefersReducedMotion()) return 'none';
    if (typeof Element === 'undefined' || !Element.prototype || typeof Element.prototype.animate !== 'function') return 'none';
    try {
      if (window.CSS && typeof window.CSS.supports === 'function' && window.CSS.supports('clip-path', 'inset(0 0 0 0)')) return 'clip';
    } catch (error) {
      /* fall through to the fade fallback */
    }
    return 'fade';
  }

  function markRevealNode(node, mode) {
    if (!node) return;
    node.classList.add('is-reveal-pending');
    node.classList.toggle('is-reveal-clip', mode === 'clip');
    node.classList.toggle('is-reveal-fade', mode === 'fade');
    node.inert = true;
    node.setAttribute('inert', '');
  }

  function cleanupRevealNode(node) {
    if (!node || !node.classList) return;
    node.classList.remove('is-reveal-pending', 'is-reveal-clip', 'is-reveal-fade');
    node.removeAttribute('inert');
    try {
      node.inert = false;
    } catch (error) {
      /* older browsers */
    }
  }

  function setRevealThreadScroll(thread, top) {
    return setThreadScrollTop(thread, top);
  }

  function anchorIncomingReveal(thread, node) {
    if (!thread || !node || !thread.isConnected) return;
    var threadTop = thread.getBoundingClientRect().top;
    var nodeTop = node.getBoundingClientRect().top;
    var paddingTop = parseFloat(window.getComputedStyle(thread).paddingTop) || 0;
    var target = thread.scrollTop + (nodeTop - threadTop) - paddingTop;
    var maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
    setRevealThreadScroll(thread, Math.max(0, Math.min(maxScroll, target)));
    threadScrollState.atBottom = threadNearBottom(thread);
    threadScrollState.initialized = true;
    syncJumpLatest();
  }

  function calculateRevealDurations(thread, ids, capMs) {
    var raw = ids.map(function (id) {
      var node = revealNodeById(thread, id);
      var height = node ? node.getBoundingClientRect().height : 180;
      return Math.max(REVEAL_MIN_MS, Math.min(REVEAL_MAX_MS, Math.round(height * 1.1 + 100)));
    });
    var total = raw.reduce(function (sum, value) {
      return sum + value;
    }, 0);
    var cap = Math.max(300, capMs || REVEAL_BATCH_CAP_MS);
    var factor = total > cap ? cap / total : 1;
    var out = {};
    ids.forEach(function (id, index) {
      out[id] = Math.max(160, Math.round(raw[index] * factor));
    });
    return out;
  }

  function finishIncomingRevealInstant() {
    if (incomingReveal.timer) {
      window.clearTimeout(incomingReveal.timer);
      incomingReveal.timer = 0;
    }
    if (incomingReveal.slideTimer) {
      window.clearTimeout(incomingReveal.slideTimer);
      incomingReveal.slideTimer = 0;
    }
    incomingReveal.sliding = false;
    if (incomingReveal.thread && incomingReveal.thread.isConnected) finishThreadReflow(incomingReveal.thread);
    if (incomingReveal.anim) {
      try {
        incomingReveal.anim.cancel();
      } catch (error) {
        /* already finished */
      }
      incomingReveal.anim = null;
    }
    var thread = incomingReveal.thread;
    if (thread && thread.isConnected) {
      Object.keys(incomingReveal.pendingIds || {}).forEach(function (id) {
        cleanupRevealNode(revealNodeById(thread, id));
      });
      if (incomingReveal.currentId !== null && incomingReveal.currentId !== undefined) {
        cleanupRevealNode(revealNodeById(thread, incomingReveal.currentId));
      }
    }
    incomingReveal.active = false;
    incomingReveal.pending = null;
    incomingReveal.thread = null;
    incomingReveal.chatId = '';
    incomingReveal.queue = [];
    incomingReveal.durations = {};
    incomingReveal.pendingIds = {};
    incomingReveal.currentId = null;
    incomingReveal.anim = null;
    incomingReveal.timer = 0;
    if (thread && thread.isConnected) {
      threadScrollState.atBottom = threadNearBottom(thread);
      syncJumpLatest();
    }
  }

  function revealNextIncoming() {
    if (!incomingReveal.active || incomingReveal.currentId !== null || incomingReveal.sliding) return;
    var thread = incomingReveal.thread;
    if (!thread || !thread.isConnected || currentMainChatId() !== String(incomingReveal.chatId)) {
      finishIncomingRevealInstant();
      return;
    }
    var nextId = null;
    while (incomingReveal.queue.length) {
      var candidate = incomingReveal.queue.shift();
      if (!incomingReveal.pendingIds[candidate]) continue;
      var candidateNode = revealNodeById(thread, candidate);
      if (!candidateNode || !isRevealableAgentMessage(candidateNode)) {
        delete incomingReveal.pendingIds[candidate];
        continue;
      }
      nextId = candidate;
      break;
    }
    if (nextId === null) {
      finishIncomingRevealInstant();
      return;
    }
    incomingReveal.currentId = nextId;
    var node = revealNodeById(thread, nextId);
    var mode = incomingRevealMode();
    var duration = incomingReveal.durations[nextId] || 360;
    delete incomingReveal.durations[nextId];
    if (!node || mode === 'none' || typeof node.animate !== 'function') {
      cleanupRevealNode(node);
      delete incomingReveal.pendingIds[nextId];
      incomingReveal.currentId = null;
      revealNextIncoming();
      return;
    }
    var animation = null;
    try {
      animation =
        mode === 'clip'
          ? node.animate(
              [{ clipPath: 'inset(0 0 100% 0)' }, { clipPath: 'inset(0 0 0 0)' }],
              { duration: duration, easing: 'linear', fill: 'both' },
            )
          : node.animate(
              [{ opacity: 0 }, { opacity: 1 }],
              { duration: duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' },
            );
    } catch (error) {
      animation = null;
    }
    if (!animation) {
      cleanupRevealNode(node);
      delete incomingReveal.pendingIds[nextId];
      incomingReveal.currentId = null;
      revealNextIncoming();
      return;
    }
    incomingReveal.anim = animation;
    var advance = function () {
      if (incomingReveal.currentId !== nextId) return;
      if (incomingReveal.timer) {
        window.clearTimeout(incomingReveal.timer);
        incomingReveal.timer = 0;
      }
      var finishedAnimation = incomingReveal.anim;
      incomingReveal.anim = null;
      if (finishedAnimation) {
        try {
          finishedAnimation.cancel();
        } catch (error) {
          /* already finished */
        }
      }
      cleanupRevealNode(node);
      delete incomingReveal.pendingIds[nextId];
      incomingReveal.currentId = null;
      revealNextIncoming();
    };
    animation.onfinish = advance;
    incomingReveal.timer = window.setTimeout(advance, duration + 140);
  }

  function appendIncomingReveal(thread, ids) {
    if (!incomingReveal.active || incomingReveal.thread !== thread) return false;
    var valid = ids
      .map(String)
      .filter(function (id) {
        return !incomingReveal.pendingIds[id] && isRevealableAgentMessage(revealNodeById(thread, id));
      })
      .sort(function (a, b) {
        return Number(a) - Number(b);
      });
    if (!valid.length) return false;
    var mode = incomingRevealMode();
    if (mode === 'none') return false;
    valid.forEach(function (id) {
      markRevealNode(revealNodeById(thread, id), mode);
      incomingReveal.pendingIds[id] = true;
    });
    var remaining = Math.max(320, REVEAL_BATCH_CAP_MS - (Date.now() - incomingReveal.startedAt));
    var durations = calculateRevealDurations(thread, valid, remaining);
    valid.forEach(function (id) {
      incomingReveal.durations[id] = durations[id];
      incomingReveal.queue.push(id);
    });
    if (incomingReveal.currentId === null) revealNextIncoming();
    return true;
  }

  function startIncomingReveal(thread, ids) {
    var startOpts = arguments[2] || null;
    if (!thread || !thread.isConnected) return false;
    var valid = ids
      .map(String)
      .filter(function (id) {
        return isRevealableAgentMessage(revealNodeById(thread, id));
      })
      .sort(function (a, b) {
        return Number(a) - Number(b);
      });
    if (!valid.length) return false;
    if (incomingReveal.active && incomingReveal.thread === thread) return appendIncomingReveal(thread, valid);
    if (incomingReveal.active || incomingReveal.pending) finishIncomingRevealInstant();
    var first = revealNodeById(thread, valid[0]);
    if (!first) return false;
    var mode = incomingRevealMode();
    if (mode === 'none') {
      anchorIncomingReveal(thread, first);
      threadScrollState.atBottom = threadNearBottom(thread);
      syncJumpLatest();
      return true;
    }
    incomingReveal.active = true;
    incomingReveal.thread = thread;
    incomingReveal.chatId = currentMainChatId();
    incomingReveal.startedAt = Date.now();
    incomingReveal.queue = [];
    incomingReveal.durations = {};
    incomingReveal.pendingIds = {};
    incomingReveal.currentId = null;
    incomingReveal.anim = null;
    incomingReveal.timer = 0;
    incomingReveal.sliding = false;
    incomingReveal.slideTimer = 0;
    valid.forEach(function (id) {
      markRevealNode(revealNodeById(thread, id), mode);
      incomingReveal.pendingIds[id] = true;
    });
    anchorIncomingReveal(thread, first);
    var reflowMoved = startOpts && startOpts.reflow ? playThreadReflow(startOpts.reflow, thread, { duration: THREAD_REFLOW_MS, easing: THREAD_REFLOW_EASING }) : 0;
    var revealCap = Math.max(300, REVEAL_BATCH_CAP_MS - (reflowMoved ? THREAD_REFLOW_MS : 0));
    var durations = calculateRevealDurations(thread, valid, revealCap);
    valid.forEach(function (id) {
      incomingReveal.durations[id] = durations[id];
      incomingReveal.queue.push(id);
    });
    if (reflowMoved > 0) {
      incomingReveal.sliding = true;
      incomingReveal.slideTimer = window.setTimeout(function () {
        incomingReveal.slideTimer = 0;
        if (!incomingReveal.active) return;
        incomingReveal.sliding = false;
        revealNextIncoming();
      }, THREAD_REFLOW_MS + 20);
    } else {
      revealNextIncoming();
    }
    return true;
  }

  function commitPendingIncomingReveal() {
    var pending = incomingReveal.pending;
    incomingReveal.pending = null;
    if (!pending) return false;
    var thread = pending.thread && pending.thread.isConnected ? pending.thread : document.querySelector('.app > .main .thread');
    if (!thread || currentMainChatId() !== String(pending.chatId)) return false;
    if (pending.append) return appendIncomingReveal(thread, pending.ids);
    return startIncomingReveal(thread, pending.ids, { reflow: pending.reflow || null });
  }

  function incomingRevealOwnsMessage(node) {
    var id = node && node.getAttribute ? node.getAttribute('data-message-id') : '';
    if (!id) return false;
    if (incomingReveal.pending && incomingReveal.pending.ids && incomingReveal.pending.ids.indexOf(String(id)) !== -1) return true;
    return Boolean(incomingReveal.active && incomingReveal.pendingIds[String(id)]);
  }

  function handleIncomingRevealUpdates(thread, updatedIds) {
    if (!incomingReveal.active || incomingReveal.thread !== thread || !updatedIds || !updatedIds.length) return;
    var advance = false;
    updatedIds.forEach(function (rawId) {
      var id = String(rawId);
      if (!incomingReveal.pendingIds[id] && incomingReveal.currentId !== id) return;
      var node = revealNodeById(thread, id);
      if (incomingReveal.currentId === id) {
        if (incomingReveal.timer) {
          window.clearTimeout(incomingReveal.timer);
          incomingReveal.timer = 0;
        }
        if (incomingReveal.anim) {
          try {
            incomingReveal.anim.cancel();
          } catch (error) {
            /* ignore */
          }
          incomingReveal.anim = null;
        }
        cleanupRevealNode(node);
        delete incomingReveal.pendingIds[id];
        incomingReveal.currentId = null;
        advance = true;
      } else {
        var index = incomingReveal.queue.indexOf(id);
        if (index !== -1) incomingReveal.queue.splice(index, 1);
        cleanupRevealNode(node);
        delete incomingReveal.pendingIds[id];
      }
    });
    if (advance) revealNextIncoming();
  }

  function cancelIncomingRevealForManualScroll() {
    if (!incomingReveal.active) return;
    finishIncomingRevealInstant();
  }

  function setupIncomingReveal() {
    if (incomingReveal.bound) return;
    incomingReveal.bound = true;
    window.addEventListener('blur', function () {
      if (incomingReveal.active) finishIncomingRevealInstant();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden && incomingReveal.active) finishIncomingRevealInstant();
    });
  }

  function groupStorageKey() {
    var sidebar = document.querySelector('.sidebar');
    var owner = sidebar ? sidebar.getAttribute('data-owner-id') || '' : '';
    return 'relay-collapsed-groups' + (owner ? ':' + owner : '');
  }

  function readCollapsedGroups() {
    try {
      var raw = window.localStorage.getItem(groupStorageKey());
      var parsed = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
    } catch (error) {
      return new Set();
    }
  }

  function writeCollapsedGroups(collapsed) {
    try {
      window.localStorage.setItem(groupStorageKey(), JSON.stringify(Array.from(collapsed)));
    } catch (error) {
      /* private mode: keep working for this page only */
    }
  }

  function applyGroupCollapsed(group, collapsed) {
    var toggle = group.querySelector('[data-group-toggle]');
    var chats = group.querySelector('.chat-group-chats');
    var unread = group.querySelector('[data-group-unread]');
    if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (chats) chats.hidden = collapsed;
    if (unread) unread.hidden = !collapsed;
    group.classList.toggle('is-collapsed', collapsed);
  }

  function setGroupCollapsed(id, collapsed, collapsedSet) {
    if (collapsed) collapsedSet.add(id);
    else collapsedSet.delete(id);
    document.querySelectorAll('.chat-group').forEach(function (group) {
      if ((group.getAttribute('data-group-id') || '') === id) applyGroupCollapsed(group, collapsed);
    });
    writeCollapsedGroups(collapsedSet);
  }

  function setupNewGroupMenu() {
    var menu = document.querySelector('[data-new-group-menu]');
    if (!menu || menu._relayNewGroupBound) return;
    menu._relayNewGroupBound = true;
    var toggle = menu.querySelector('summary');
    var panel = menu.querySelector('[data-new-group-panel]');
    var close = menu.querySelector('[data-new-group-close]');
    var form = menu.querySelector('[data-new-group-form]');
    var input = form ? form.querySelector('input[name="name"]') : null;
    var tabInput = form ? form.querySelector('[data-new-group-tab]') : null;
    var closeMenu = function (restoreFocus) {
      menu.removeAttribute('open');
      if (restoreFocus && toggle) toggle.focus({ preventScroll: true });
    };
    var syncGroupTab = function () {
      if (tabInput) tabInput.value = activeChatTab === 'closed' || activeChatTab === 'shared' ? activeChatTab : 'chats';
    };
    menu.addEventListener('toggle', function () {
      if (!menu.open) {
        positionMobileNavNewGroupPanel();
        return;
      }
      syncGroupTab();
      if (input) {
        input.value = '';
        input.removeAttribute('aria-invalid');
      }
      if (input) input.focus({ preventScroll: true });
      if (panel) panel.scrollTop = 0;
      positionMobileNavNewGroupPanel();
      window.setTimeout(function () {
        if (menu.open && input) input.focus({ preventScroll: true });
        if (menu.open) positionMobileNavNewGroupPanel();
      }, 0);
    });
    if (close) close.addEventListener('click', function () { closeMenu(true); });
    if (form) {
      form.addEventListener('submit', function () { syncGroupTab(); });
      if (input) {
        input.addEventListener('input', function () { input.removeAttribute('aria-invalid'); });
      }
    }
  }

  function panelGroups() {
    return Array.prototype.slice.call(document.querySelectorAll('.chat-panel[data-chat-panel="' + activeChatTab + '"] .chat-group'));
  }

  function syncGroupsToggleAll() {
    var button = document.querySelector('[data-groups-toggle-all]');
    if (!button) return;
    var groups = panelGroups();
    var canToggle = activeChatTab === 'chats' || activeChatTab === 'closed' || activeChatTab === 'shared';
    button.hidden = !canToggle || groups.length === 0;
    var allCollapsed = groups.length > 0 && groups.every(function (group) { return group.classList.contains('is-collapsed'); });
    var collapseIcon = button.querySelector('[data-collapse-all-icon]');
    var expandIcon = button.querySelector('[data-expand-all-icon]');
    if (collapseIcon) collapseIcon.hidden = allCollapsed;
    if (expandIcon) expandIcon.hidden = !allCollapsed;
    var label = allCollapsed ? 'Expand all groups' : 'Collapse all groups';
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
    if (typeof syncMobileNavPill === 'function') syncMobileNavPill();
  }

  function toggleAllGroups() {
    var button = document.querySelector('[data-groups-toggle-all]');
    if (!button || button.hidden) return false;
    if (activeChatTab !== 'chats' && activeChatTab !== 'closed' && activeChatTab !== 'shared') return false;
    var groups = panelGroups();
    if (!groups.length) return false;
    var collapse = !groups.every(function (group) { return group.classList.contains('is-collapsed'); });
    var collapsedSet = readCollapsedGroups();
    groups.forEach(function (group) {
      setGroupCollapsed(group.getAttribute('data-group-id') || '', collapse, collapsedSet);
    });
    syncGroupsToggleAll();
    return true;
  }

  function setupChatGroups() {
    var groups = Array.prototype.slice.call(document.querySelectorAll('.chat-group'));
    if (!groups.length) return;
    var collapsed = readCollapsedGroups();
    var known = new Set(groups.map(function (group) { return group.getAttribute('data-group-id') || ''; }));
    var pruned = new Set(Array.from(collapsed).filter(function (id) { return known.has(id) || id.indexOf('system-') === 0; }));
    if (pruned.size !== collapsed.size) {
      collapsed = pruned;
      writeCollapsedGroups(collapsed);
    }
    groups.forEach(function (group) {
      if (group._relayGroupBound) return;
      group._relayGroupBound = true;
      var id = group.getAttribute('data-group-id') || '';
      applyGroupCollapsed(group, collapsed.has(id));
      var toggle = group.querySelector('[data-group-toggle]');
      if (toggle) {
        toggle.addEventListener('click', function () {
          setGroupCollapsed(id, !group.classList.contains('is-collapsed'), readCollapsedGroups());
          syncGroupsToggleAll();
        });
      }
      var renameTrigger = group.querySelector('[data-group-rename-trigger]');
      var renameForm = group.querySelector('.chat-group-rename-form');
      if (renameTrigger && renameForm) {
        var closeRename = function () {
          group.classList.remove('is-renaming');
          renameForm.hidden = true;
        };
        renameTrigger.addEventListener('click', function () {
          var menu = renameTrigger.closest('details.chat-row-menu');
          if (menu) menu.removeAttribute('open');
          group.classList.add('is-renaming');
          renameForm.hidden = false;
          var input = renameForm.querySelector('input[name="name"]');
          revealRenameForm(renameForm, input);
        });
        var cancel = renameForm.querySelector('[data-group-rename-cancel]');
        if (cancel) cancel.addEventListener('click', closeRename);
        var input = renameForm.querySelector('input[name="name"]');
        if (input) {
          input.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') {
              event.preventDefault();
              closeRename();
            }
          });
        }
      }
    });
    var toggleAll = document.querySelector('[data-groups-toggle-all]');
    if (toggleAll && !toggleAll._relayToggleAllBound) {
      toggleAll._relayToggleAllBound = true;
      toggleAll.addEventListener('click', function () {
        toggleAllGroups();
      });
    }
    syncGroupsToggleAll();
  }

  function selectionRows(type) {
    var selector = type === 'docs' ? '.doc-row-shell[data-doc-id]' : '.chat-row-shell[data-chat-id]';
    return Array.prototype.slice.call(document.querySelectorAll('.chat-panel:not([hidden]) ' + selector));
  }

  function selectionRowId(row, type) {
    if (!row) return '';
    return row.getAttribute(type === 'docs' ? 'data-doc-id' : 'data-chat-id') || '';
  }

  function visibleSelectionRows(type) {
    return selectionRows(type).filter(function (row) {
      return !row.closest('[hidden]');
    });
  }

  function resetChatSelectionDelete() {
    chatSelection.armed = false;
    if (chatSelection.timer) {
      window.clearTimeout(chatSelection.timer);
      chatSelection.timer = null;
    }
    var button = document.querySelector('[data-chat-select-delete]');
    if (button) button.textContent = 'Delete';
  }

  function syncChatSelectionUi() {
    var bar = document.querySelector('[data-chat-select-bar]');
    var actions = document.querySelector('[data-chat-select-actions]');
    var countNode = document.querySelector('[data-chat-select-count]');
    var selectAllButton = document.querySelector('[data-chat-select-all]');
    var deleteButton = document.querySelector('[data-chat-select-delete]');
    var warning = document.querySelector('[data-chat-select-warning]');
    var groupMenu = document.querySelector('[data-chat-select-group]');
    var groupOptions = document.querySelectorAll('[data-chat-select-group-id]');
    if (!chatSelection.active) {
      document.body.classList.remove('chat-selection-mode');
      if (bar) bar.hidden = true;
      if (actions) actions.hidden = true;
      if (warning) warning.hidden = true;
      if (groupMenu) {
        groupMenu.hidden = true;
        groupMenu.removeAttribute('open');
      }
      document.querySelectorAll('.chat-row-shell.is-picked, .doc-row-shell.is-picked').forEach(function (row) {
        row.classList.remove('is-picked');
        row.removeAttribute('aria-selected');
      });
      resetChatSelectionDelete();
      return;
    }
    document.body.classList.add('chat-selection-mode');
    if (bar) bar.hidden = false;
    if (actions) actions.hidden = false;
    var count = chatSelection.ids.size;
    if (countNode) countNode.textContent = count + ' selected';
    if (deleteButton) deleteButton.disabled = count === 0;
    if (groupMenu) {
      var hasQuickSelected = false;
      if (chatSelection.type === 'chats') {
        selectionRows('chats').forEach(function (row) {
          if (chatSelection.ids.has(selectionRowId(row, 'chats')) && row.getAttribute('data-quick') === 'true') hasQuickSelected = true;
        });
      }
      var canGroup = chatSelection.type === 'chats' && !hasQuickSelected;
      groupMenu.hidden = !canGroup;
      if (!canGroup) groupMenu.removeAttribute('open');
    }
    groupOptions.forEach(function (option) {
      option.disabled = count === 0;
    });
    var rows = selectionRows(chatSelection.type);
    var visible = visibleSelectionRows(chatSelection.type);
    var allSelected = visible.length > 0 && visible.every(function (row) {
      return chatSelection.ids.has(selectionRowId(row, chatSelection.type));
    });
    if (selectAllButton) selectAllButton.textContent = allSelected ? 'Clear all' : 'Select all';
    var hasShared = false;
    rows.forEach(function (row) {
      var id = selectionRowId(row, chatSelection.type);
      var selected = chatSelection.ids.has(id);
      if (selected && chatSelection.type === 'chats' && row.getAttribute('data-shared') === 'true') hasShared = true;
      row.classList.toggle('is-picked', selected);
      row.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
    if (warning) warning.hidden = !hasShared;
  }

  function enterChatSelection(type, id) {
    chatSelection.active = true;
    chatSelection.type = type === 'docs' ? 'docs' : 'chats';
    chatSelection.ids = new Set();
    if (id !== undefined && id !== null && id !== '') chatSelection.ids.add(String(id));
    resetChatSelectionDelete();
    syncChatSelectionUi();
  }

  function exitChatSelection() {
    if (!chatSelection.active) return;
    chatSelection.active = false;
    chatSelection.type = null;
    chatSelection.ids = new Set();
    resetChatSelectionDelete();
    syncChatSelectionUi();
  }

  function toggleChatSelection(row) {
    if (!chatSelection.active || !row) return;
    var id = selectionRowId(row, chatSelection.type);
    if (!id) return;
    if (chatSelection.ids.has(id)) chatSelection.ids.delete(id);
    else chatSelection.ids.add(id);
    resetChatSelectionDelete();
    syncChatSelectionUi();
  }

  function submitChatSelectionGroup(groupId) {
    if (!chatSelection.active || chatSelection.type !== 'chats' || chatSelection.ids.size === 0) return;
    var ids = Array.from(chatSelection.ids);
    var form = document.querySelector('[data-chat-select-form]');
    if (!form) return;
    resetChatSelectionDelete();
    form.setAttribute('action', '/chats/bulk-group');
    form.querySelectorAll('input[data-bulk-id]').forEach(function (input) {
      input.remove();
    });
    var groupInput = form.querySelector('input[name="group_id"]');
    if (!groupInput) {
      groupInput = document.createElement('input');
      groupInput.type = 'hidden';
      groupInput.name = 'group_id';
      form.appendChild(groupInput);
    }
    groupInput.value = groupId == null ? '' : String(groupId);
    ids.forEach(function (id) {
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'chat_ids';
      input.value = id;
      input.setAttribute('data-bulk-id', '1');
      form.appendChild(input);
    });
    exitChatSelection();
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.submit();
  }

  function setupChatSelection() {
    if (chatSelection.active) exitChatSelection();
    var selectAllButton = document.querySelector('[data-chat-select-all]');
    var cancelButton = document.querySelector('[data-chat-select-cancel]');
    var deleteButton = document.querySelector('[data-chat-select-delete]');
    if (selectAllButton && !selectAllButton._relaySelectBound) {
      selectAllButton._relaySelectBound = true;
      selectAllButton.addEventListener('click', function () {
        if (!chatSelection.active) return;
        var visible = visibleSelectionRows(chatSelection.type);
        var allSelected = visible.length > 0 && visible.every(function (row) {
          return chatSelection.ids.has(selectionRowId(row, chatSelection.type));
        });
        chatSelection.ids = new Set(allSelected ? [] : visible.map(function (row) { return selectionRowId(row, chatSelection.type); }));
        resetChatSelectionDelete();
        syncChatSelectionUi();
      });
    }
    if (cancelButton) {
      cancelButton.addEventListener('click', function () {
        exitChatSelection();
        resumePendingLiveRefresh();
      });
    }
    if (deleteButton) {
      deleteButton.addEventListener('click', function () {
        if (!chatSelection.active || chatSelection.ids.size === 0) return;
        if (!chatSelection.armed) {
          chatSelection.armed = true;
          deleteButton.textContent = 'Confirm';
          if (chatSelection.timer) window.clearTimeout(chatSelection.timer);
          chatSelection.timer = window.setTimeout(function () {
            chatSelection.armed = false;
            deleteButton.textContent = 'Delete';
            chatSelection.timer = null;
          }, 4000);
          return;
        }
        var ids = Array.from(chatSelection.ids);
        var type = chatSelection.type;
        resetChatSelectionDelete();
        var form = document.querySelector('[data-chat-select-form]');
        if (!form) return;
        form.setAttribute('action', type === 'docs' ? '/docs/bulk-delete' : '/chats/bulk-delete');
        form.querySelectorAll('input[data-bulk-id]').forEach(function (input) { input.remove(); });
        ids.forEach(function (id) {
          var input = document.createElement('input');
          input.type = 'hidden';
          input.name = type === 'docs' ? 'doc_ids' : 'chat_ids';
          input.value = id;
          input.setAttribute('data-bulk-id', '1');
          form.appendChild(input);
        });
        exitChatSelection();
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
      });
    }
    if (chatSelectionBound) return;
    chatSelectionBound = true;
    document.addEventListener('click', function (event) {
      if (!chatSelection.active || chatSelection.type !== 'chats') return;
      var option = event.target && event.target.closest ? event.target.closest('[data-chat-select-group-id]') : null;
      if (!option || option.disabled) return;
      event.preventDefault();
      submitChatSelectionGroup(option.getAttribute('data-chat-select-group-id') || '');
    });
    document.addEventListener('click', function (event) {
      var selectItem = event.target && event.target.closest ? event.target.closest('[data-select-item]') : null;
      if (!selectItem) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      var menu = selectItem.closest('details.chat-row-menu');
      if (menu) menu.removeAttribute('open');
      enterChatSelection(selectItem.getAttribute('data-select-type'), selectItem.getAttribute('data-select-id'));
    }, true);
    document.addEventListener('click', function (event) {
      if (!chatSelection.active) return;
      if (event.target && event.target.closest && event.target.closest('[data-select-item], .chat-row-menu')) return;
      var selector = chatSelection.type === 'docs' ? '.doc-row-shell[data-doc-id]' : '.chat-row-shell[data-chat-id]';
      var row = event.target && event.target.closest ? event.target.closest(selector) : null;
      if (!row) return;
      var panel = row.closest('.chat-panel');
      if (!panel || panel.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      toggleChatSelection(row);
    }, true);
  }

  function expandTargetMessage(message) {
    if (!message || !message.classList || !message.classList.contains('is-collapsed')) return false;
    var key = message.getAttribute('data-message-id') || '';
    if (key) {
      expandedMessageIds[key] = true;
      delete collapsedMessageIds[key];
      saveExpandedMessageIds();
      saveCollapsedMessageIds();
    }
    message.classList.remove('is-collapsed');
    message.classList.add('is-expanded');
    var toggle = message.querySelector('[data-msg-toggle]');
    if (toggle) {
      toggle.textContent = 'See less';
      toggle.setAttribute('aria-expanded', 'true');
    }
    message._relayCollapse = null;
    return true;
  }

  function scrollToTargetMessage(url) {
    var targetUrl;
    try {
      targetUrl = new URL(url || window.location.href, location.href);
    } catch (error) {
      return false;
    }
    var match = /^#message-(\d+)$/.exec(targetUrl.hash || '');
    if (!match) return false;
    var thread = document.querySelector('.thread');
    var message = thread ? thread.querySelector('.msg[data-message-id="' + match[1] + '"]') : null;
    if (!thread || !message) return false;
    var searchTarget = targetUrl.searchParams.get('q') ? String(targetUrl.searchParams.get('message') || '') : '';
    var isSearchJump = Boolean(searchTarget && searchTarget === match[1] && thread.querySelector('.msg[data-search-match]'));
    if (isSearchJump) expandTargetMessage(message);
    var threadRect = thread.getBoundingClientRect();
    var messageRect = message.getBoundingClientRect();
    var top = thread.scrollTop + (messageRect.top - threadRect.top) - Math.max(0, (threadRect.height - messageRect.height) / 2);
    thread.scrollTop = Math.max(0, top);
    if (isSearchJump) {
      thread.querySelectorAll('.msg.is-search-target').forEach(function (node) {
        clearMessageHighlight(node, 'is-search-target');
      });
      var matches = thread.querySelectorAll('.msg[data-search-match]');
      if (matches.length) {
        Array.prototype.forEach.call(matches, function (node) {
          flashMessage(node, 'is-search-target', HIGHLIGHT_MS);
        });
      } else {
        flashMessage(message, 'is-doc-target', HIGHLIGHT_MS);
      }
      return true;
    }
    document.querySelectorAll('.thread .msg.is-doc-target').forEach(function (node) {
      if (node !== message) clearMessageHighlight(node, 'is-doc-target');
    });
    flashMessage(message, 'is-doc-target', HIGHLIGHT_MS);
    return true;
  }

  var SWIPE_THRESHOLD = 40;
  var TAB_SWIPE_THRESHOLD = 40;

  function canStartTabSwipe(target) {
    if (!target || !target.closest) return false;
    if (!document.querySelector('.app') || !document.querySelector('.chat-tabs')) return false;
    if (isPhoneViewport() && !document.body.classList.contains('view-list')) return false;
    if (document.body.classList.contains('modal-open') || document.body.classList.contains('share-sheet-open')) return false;
    if (document.body.classList.contains('drawer-open') && !(isPhoneViewport() && document.body.classList.contains('view-list'))) return false;
    if (document.body.classList.contains('sidebar-menu-open')) return false;
    var overlay = document.querySelector('[data-sidebar-search]');
    if (overlay && overlay.classList.contains('open')) return false;
    var filter = document.getElementById('chat-filter');
    if (filter && filter.value.trim() !== '') return false;
    var searchPanel = document.querySelector('[data-chat-panel="search"]');
    if (searchPanel && !searchPanel.hidden) return false;
    if (!target.closest('.sidebar')) return false;
    if (target.closest('.chat-row-popover, .chat-row-menu[open], .chat-row-more, .doc-preview, .doc-download, .chat-rename-form, .search-bar-overlay, .sidebar-resizer')) return false;
    if (target.closest('.chat-tab, .chat-row, .doc-row')) return true;
    if (target.closest('.chat-list, .chat-tabs')) return true;
    return false;
  }

  function setupTabSwipe() {
    var swipe = null;
    var suppressClickUntil = 0;
    document.addEventListener(
      'pointerdown',
      function (event) {
        if (event.pointerType === 'mouse' || !canStartTabSwipe(event.target)) {
          swipe = null;
          return;
        }
        swipe = { x: event.clientX, y: event.clientY, id: event.pointerId };
      },
      { passive: true },
    );
    document.addEventListener(
      'pointerup',
      function (event) {
        if (!swipe || event.pointerId !== swipe.id) return;
        var current = swipe;
        swipe = null;
        var dx = event.clientX - current.x;
        var dy = event.clientY - current.y;
        if (Math.abs(dx) < TAB_SWIPE_THRESHOLD || Math.abs(dx) <= Math.abs(dy) * 1.2) return;
        var direction = dx < 0 ? 1 : -1;
        var index = CHAT_TAB_ORDER.indexOf(activeChatTab);
        if (index === -1) return;
        var next = CHAT_TAB_ORDER[(index + direction + CHAT_TAB_ORDER.length) % CHAT_TAB_ORDER.length];
        suppressClickUntil = performance.now() + 500;
        activateChatTab(next, { direction: direction });
      },
      { passive: true },
    );
    document.addEventListener(
      'pointercancel',
      function (event) {
        if (swipe && event.pointerId === swipe.id) swipe = null;
      },
      { passive: true },
    );
    document.addEventListener(
      'click',
      function (event) {
        if (performance.now() >= suppressClickUntil) return;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }

  function setupPhoneSwipe() {
    var swipe = null;
    var suppressClickUntil = 0;

    function searchOverlayOpen() {
      var overlay = document.querySelector('[data-sidebar-search]');
      return Boolean(overlay && overlay.classList.contains('open'));
    }

    function canSwipe(target) {
      if (!isPhoneViewport()) return false;
      var onList = document.body.classList.contains('view-list');
      if (onList && !searchOverlayOpen()) return false;
      if (document.body.classList.contains('modal-open') || document.body.classList.contains('share-sheet-open')) return false;
      if (document.body.classList.contains('drawer-open')) return false;
      if (!document.querySelector('.app > .sidebar') && !document.querySelector('.sidebar')) return false;
      if (target && target.closest && target.closest('.participant-rail, .menu-panel, .modal-backdrop, .share-sheet-backdrop')) return false;
      return true;
    }

    document.addEventListener(
      'touchstart',
      function (event) {
        if (event.touches.length !== 1 || !canSwipe(event.target)) {
          swipe = null;
          return;
        }
        var t = event.touches[0];
        swipe = { x: t.clientX, y: t.clientY };
      },
      { passive: true },
    );

    document.addEventListener(
      'touchmove',
      function (event) {
        if (!swipe || event.touches.length !== 1) return;
        var t = event.touches[0];
        var dx = t.clientX - swipe.x;
        var dy = t.clientY - swipe.y;
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) swipe = null;
      },
      { passive: true },
    );

    document.addEventListener(
      'touchend',
      function (event) {
        if (!swipe) return;
        var current = swipe;
        swipe = null;
        var t = event.changedTouches && event.changedTouches[0];
        if (!t) return;
        var dx = t.clientX - current.x;
        var dy = t.clientY - current.y;
        if (dx < SWIPE_THRESHOLD || dx <= Math.abs(dy) * 1.2) return;
        suppressClickUntil = Date.now() + 500;
        if (document.body.classList.contains('view-list')) {
          closeSearch();
          return;
        }
        if (!popToPhoneList({ history: 'push' })) navigateTo(phoneListHref());
      },
      { passive: true },
    );

    document.addEventListener(
      'touchcancel',
      function () {
        swipe = null;
      },
      { passive: true },
    );

    document.addEventListener(
      'click',
      function (event) {
        if (Date.now() >= suppressClickUntil) return;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }

  // ---- layered navigation, live refresh ----------------------------------

  function phoneListHref(explicit) {
    if (explicit) return explicit;
    if (location.pathname === '/start') return location.pathname + location.search;
    var viewSidebar = document.querySelector('.app > .sidebar');
    var view = normalizeListView(viewSidebar ? viewSidebar.getAttribute('data-chat-view') : '');
    return view === 'chats' ? '/start' : '/start?view=' + view;
  }

  function popToPhoneList(opts) {
    opts = opts || {};
    if (!isPhoneViewport() || document.body.classList.contains('view-list')) return false;
    var listHref = phoneListHref(opts.listHref);
    closeAttachmentPreview(false, { immediate: true });
    if (isUpdatePending()) {
      window.location.href = listHref;
      return true;
    }
    dismissEditableFocus();
    clearNavigationSkeleton();
    cancelChatSyncIndicator();
    resetSidebarSyncIndicator();
    resetMobileChatHeaderUi();
    resetComposerOverlay();
    var sidebar = document.querySelector('.app > .sidebar') || document.querySelector('.sidebar');
    if (!sidebar) return false;
    finishNavAnimation();
    var reduced = prefersReducedMotion();
    var snapshot = reduced ? null : screenSnapshot('.main', 35);
    if (!reduced && !snapshot) return false;
    sidebar.querySelectorAll('.is-selected').forEach(function (node) {
      node.classList.remove('is-selected');
    });
    sidebar.querySelectorAll('input[name="return_to"]').forEach(function (input) {
      input.value = listHref;
    });
    document.querySelectorAll('.modal-backdrop input[name="return_to"]').forEach(function (input) {
      input.value = listHref;
    });
    if (incomingReveal.active || incomingReveal.pending) finishIncomingRevealInstant();
    clearThinkingState();
    var main = document.querySelector('.app > .main');
    if (main) {
      pruneUnreadAnchorOnLeave(main.getAttribute('data-chat-id') || '');
      main.remove();
    }
    clearUnreadHighlightSession();
    if (typeof closeOpenPanel === 'function') closeOpenPanel();
    document.body.className = 'view-list';
    syncMobileNavPill();
    syncActiveChatPresence(false);
    document.title = 'Relay';
    if (opts.history === 'push') {
      try {
        history.pushState({}, '', listHref);
      } catch (error) {
        /* history may be unavailable in a sandbox */
      }
    }
    if (snapshot) {
      mountScreenSnapshot(snapshot);
      animateScreenTransition(false, snapshot);
    }
    window.setTimeout(function () {
      if (location.pathname !== '/start' || location.pathname + location.search !== listHref || !document.body.classList.contains('view-list')) return;
      syncPresence();
      requestResumeRefresh(0);
    }, reduced ? 0 : 260);
    return true;
  }

  function navigateTo(url, opts) {
    var target = new URL(url, location.href);
    var options = Object.assign({ history: 'push' }, opts || {});
    loadWithStatus(target.href, options).catch(function () {
      window.location.href = target.href;
    });
  }

  function formatAgo(ms) {
    var seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return 'less than a minute ago';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
    var hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
    var days = Math.floor(hours / 24);
    return days + (days === 1 ? ' day ago' : ' days ago');
  }

  function statusChipTime(node) {
    var lastText = node.getAttribute('data-last-seen') || '';
    var last = lastText ? Date.parse(lastText) : NaN;
    return Number.isFinite(last) ? last : -Infinity;
  }

  function presenceChipRank(node) {
    var state = node.getAttribute('data-presence-state') || '';
    if (state === 'working' || state === 'working-elsewhere') return 0;
    if (state === 'reading' || state === 'reading-elsewhere') return 1;
    return 2;
  }

  function compareStatusChipNodes(a, b) {
    var aRank = presenceChipRank(a);
    var bRank = presenceChipRank(b);
    if (aRank !== bRank) return aRank - bRank;
    var aTime = statusChipTime(a);
    var bTime = statusChipTime(b);
    if (aTime !== bTime) {
      if (aTime === -Infinity) return 1;
      if (bTime === -Infinity) return -1;
      return bTime - aTime;
    }
    var aId = Number(a.getAttribute('data-agent-key-id') || 0);
    var bId = Number(b.getAttribute('data-agent-key-id') || 0);
    return aId - bId;
  }

  function sortMoveStatusRow(row) {
    var focused = null;
    var chips = [];
    var emptyChips = [];
    Array.prototype.forEach.call(row.children, function (child) {
      if (!child.hasAttribute || !child.hasAttribute('data-status-agent')) return;
      if (child === document.activeElement) focused = child;
      if (child.hasAttribute('data-status-empty')) emptyChips.push(child);
      else chips.push(child);
    });
    var sorted = chips.slice().sort(compareStatusChipNodes);
    var more = null;
    Array.prototype.forEach.call(row.children, function (child) {
      if (child.hasAttribute && child.hasAttribute('data-status-more')) more = child;
    });
    var expanded = Boolean(more && more.getAttribute('aria-expanded') === 'true');
    sorted.forEach(function (chip, index) {
      var overflow = Boolean(more && index >= 6);
      if (overflow) chip.setAttribute('data-status-overflow', '');
      else chip.removeAttribute('data-status-overflow');
      chip.hidden = overflow && !expanded;
    });
    emptyChips.forEach(function (chip) {
      chip.hidden = true;
      chip.removeAttribute('data-status-overflow');
    });
    var order = sorted.concat(emptyChips);
    var changed = order.some(function (chip, index) {
      return chip !== chips.concat(emptyChips)[index];
    });
    if (!changed) return;
    order.forEach(function (chip) {
      row.insertBefore(chip, more);
    });
    if (focused && focused.isConnected && !focused.hidden && document.activeElement !== focused) {
      try {
        focused.focus({ preventScroll: true });
      } catch (error) {
        /* focus best-effort */
      }
    }
  }

  function sortAgentStrip(strip) {
    var chips = [];
    Array.prototype.forEach.call(strip.children, function (child) {
      if (child.hasAttribute && child.hasAttribute('data-strip-agent')) chips.push(child);
    });
    if (chips.length < 2) return;
    var sorted = chips.slice().sort(compareStatusChipNodes);
    var changed = sorted.some(function (chip, index) {
      return chip !== chips[index];
    });
    if (!changed) return;
    var more = null;
    Array.prototype.forEach.call(strip.children, function (child) {
      if (child.classList && child.classList.contains('agent-strip-more')) more = child;
    });
    sorted.forEach(function (chip) {
      strip.insertBefore(chip, more);
    });
  }

  function syncPresenceOrder() {
    document.querySelectorAll('.move-status').forEach(function (row) {
      sortMoveStatusRow(row);
    });
    document.querySelectorAll('[data-agent-strip]').forEach(function (strip) {
      sortAgentStrip(strip);
    });
  }

  function presenceChatTitle(chatId) {
    var safe = String(chatId).replace(/["\\]/g, '');
    var title = document.querySelector('.sidebar .chat-row-shell[data-chat-id="' + safe + '"] .chat-title');
    return title ? String(title.textContent || '').trim() : '';
  }

  function updateWorkingGlitter(line, on) {
    var text = line.querySelector('[data-status-text]');
    if (text) text.classList.toggle('presence-glitter', Boolean(on));
  }

  function expireDeclaredPresence(now) {
    var changed = false;
    declaredPresence.forEach(function (entry, key) {
      if (!(entry.expiresAt > now)) {
        declaredPresence.delete(key);
        changed = true;
      }
    });
    return changed;
  }

  function schedulePresenceExpirySync() {
    if (presenceExpiryTimer) {
      window.clearTimeout(presenceExpiryTimer);
      presenceExpiryTimer = 0;
    }
    var soonest = Infinity;
    declaredPresence.forEach(function (entry) {
      if (entry.expiresAt < soonest) soonest = entry.expiresAt;
    });
    if (!Number.isFinite(soonest)) return;
    var delay = Math.max(20, Math.min(2147483647, soonest - Date.now() + 25));
    presenceExpiryTimer = window.setTimeout(function () {
      presenceExpiryTimer = 0;
      syncPresence();
    }, delay);
  }

  function statusMentionLabel(line, full) {
    var mentionName = line.getAttribute('data-mention-agent') || '';
    return mentionName ? 'Mention ' + mentionName + ' — ' + full : full;
  }

  function syncPresence() {
    var now = Date.now();
    if (expireDeclaredPresence(now)) schedulePresenceExpirySync();
    var currentChatId = currentMainChatId();
    document.querySelectorAll('[data-status-agent]').forEach(function (line) {
      var name = line.getAttribute('data-name') || '';
      var kind = line.getAttribute('data-status-kind') || 'free';
      var keyId = line.getAttribute('data-agent-key-id') || '';
      var presence = keyId ? declaredPresence.get('id:' + keyId) : null;
      if (presence && !(presence.expiresAt > now)) presence = null;
      var textNode = line.querySelector('[data-status-text]');
      var dot = line.querySelector('[data-status-dot]');
      if (presence) {
        var here = Boolean(currentChatId && String(presence.chatId) === String(currentChatId));
        var working = presence.state === 'working';
        var pText;
        var pFull;
        if (here) {
          var activity = working && presence.activity ? presence.activity : presence.state;
          pText = name + ' is ' + activity;
          pFull = name + ' is ' + activity + '.';
          line.setAttribute('data-presence-state', presence.state);
        } else {
          var chatTitle = presenceChatTitle(presence.chatId);
          pText = name + ' · in chat ' + presence.chatId;
          pFull = name + ' is ' + (working && presence.activity ? presence.activity : presence.state) + ' in chat ' + presence.chatId + (chatTitle ? ': ' + chatTitle : '') + '.';
          line.setAttribute('data-presence-state', working ? 'working-elsewhere' : 'reading-elsewhere');
        }
        if (textNode && textNode.textContent !== pText) textNode.textContent = pText;
        if (dot) dot.className = 'status-dot is-connected';
        updateWorkingGlitter(line, working);
        line.hidden = false;
        line.removeAttribute('data-status-empty');
        var pLabel = statusMentionLabel(line, pFull);
        if (line.getAttribute('title') !== pFull) line.setAttribute('title', pFull);
        if (line.getAttribute('aria-label') !== pLabel) line.setAttribute('aria-label', pLabel);
        return;
      }
      if (kind === 'turn-extra') {
        line.hidden = true;
        line.setAttribute('data-status-empty', '');
        line.removeAttribute('data-presence-state');
        updateWorkingGlitter(line, false);
        if (textNode) textNode.textContent = '';
        return;
      }
      line.removeAttribute('data-presence-state');
      line.removeAttribute('data-status-empty');
      updateWorkingGlitter(line, false);
      var lastText = line.getAttribute('data-last-seen') || '';
      var last = lastText ? Date.parse(lastText) : NaN;
      var age = Number.isFinite(last) ? Math.max(0, now - last) : Infinity;
      var state;
      var short;
      var full;
      if (age >= 86400000) {
        state = 'never';
        short = '24h+';
        full = kind === 'turn' ? name + "'s turn, no check-in for 24 hours." : name + ': no check-in for 24 hours.';
      } else if (age < 60000) {
        state = 'connected';
        short = 'now';
        full = kind === 'turn' ? name + "'s turn, connected." : name + ' is connected.';
      } else {
        state = 'quiet';
        var minutes = Math.floor(age / 60000);
        short = minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h';
        full = kind === 'turn' ? name + "'s turn, last checked " + formatAgo(age) + '.' : name + ' last checked ' + formatAgo(age) + '.';
      }
      var text = kind === 'turn' ? name + "'s turn · " + short : name + ' ' + short;
      if (textNode && textNode.textContent !== text) textNode.textContent = text;
      if (dot) dot.className = 'status-dot is-' + state;
      var statusLabel = statusMentionLabel(line, full);
      if (line.getAttribute('title') !== full) line.setAttribute('title', full);
      if (line.getAttribute('aria-label') !== statusLabel) line.setAttribute('aria-label', statusLabel);
    });
    document.querySelectorAll('[data-strip-agent]').forEach(function (chip) {
      var name = chip.getAttribute('data-name') || '';
      var last = Date.parse(chip.getAttribute('data-last-seen') || '');
      var age = Number.isFinite(last) ? Math.max(0, now - last) : Infinity;
      var state = age < 60000 ? 'connected' : age < 86400000 ? 'quiet' : 'never';
      var ago;
      if (state === 'never') {
        ago = '24h+';
      } else {
        var minutes = Math.floor(age / 60000);
        ago = minutes < 1 ? 'now' : minutes < 60 ? minutes + 'm' : Math.floor(minutes / 60) + 'h';
      }
      var textNode = chip.querySelector('[data-strip-text]');
      if (textNode) textNode.textContent = name + ' ' + ago;
      var dot = chip.querySelector('[data-status-dot]');
      if (dot) dot.className = 'status-dot is-' + state;
    });
    document.querySelectorAll('[data-sheet-agent]').forEach(function (row) {
      var lastText = row.getAttribute('data-last-seen') || '';
      var last = lastText ? Date.parse(lastText) : NaN;
      var age = Number.isFinite(last) ? Math.max(0, now - last) : Infinity;
      var state = age < 60000 ? 'connected' : age < 86400000 ? 'quiet' : 'never';
      var text = state === 'connected' ? 'connected' : state === 'quiet' ? 'last checked ' + formatAgo(age) : 'no check-in for 24 hours';
      var timeNode = row.querySelector('[data-sheet-time]');
      if (timeNode && timeNode.textContent !== text) timeNode.textContent = text;
      var rowDot = row.querySelector('[data-status-dot]');
      if (rowDot) rowDot.className = 'status-dot is-' + state;
    });
    document.querySelectorAll('[data-presence-dot]').forEach(function (dot) {
      var lastText = dot.getAttribute('data-last-seen') || '';
      var last = lastText ? Date.parse(lastText) : NaN;
      var age = Number.isFinite(last) ? Math.max(0, now - last) : Infinity;
      var label = age < 60000 ? 'Connected' : age < 86400000 ? 'Last check ' + formatAgo(age) : 'No check-in for 24 hours';
      var state = age < 60000 ? 'connected' : age < 86400000 ? 'quiet' : 'never';
      dot.className = 'presence-dot is-' + state;
      dot.setAttribute('title', label);
      dot.setAttribute('aria-label', label);
    });
    syncPresenceOrder();
  }

  function presenceKeyOf(node) {
    if (!node || !node.getAttribute) return '';
    var id = node.getAttribute('data-agent-key-id');
    if (id) return 'id:' + id;
    var name = node.getAttribute('data-name') || '';
    var kind = node.getAttribute('data-status-kind') || '';
    return name ? 'name:' + kind + ':' + name : '';
  }

  function updatePresenceTimes(times) {
    if (!times || !times.size) return false;
    var changed = false;
    document.querySelectorAll('[data-last-seen]').forEach(function (node) {
      var key = presenceKeyOf(node);
      if (!key || !times.has(key)) return;
      var next = String(times.get(key) || '');
      if ((node.getAttribute('data-last-seen') || '') !== next) {
        node.setAttribute('data-last-seen', next);
        changed = true;
      }
    });
    if (changed) syncPresence();
    return changed;
  }

  function applyPresenceFromDom(source) {
    if (!source || !source.querySelectorAll) return false;
    var times = new Map();
    source.querySelectorAll('[data-last-seen]').forEach(function (node) {
      var key = presenceKeyOf(node);
      if (!key) return;
      times.set(key, node.getAttribute('data-last-seen') || '');
    });
    return updatePresenceTimes(times);
  }

  function refreshPresence() {
    if (!document.querySelector('.app') || document.hidden) return Promise.resolve(false);
    if (presenceRefreshInFlight) {
      presenceRefreshAgain = true;
      return Promise.resolve(false);
    }
    presenceRefreshInFlight = true;
    return fetch('/api/presence', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.keys)) return false;
        var now = Date.now();
        var times = new Map();
        var presence = new Map();
        data.keys.forEach(function (key) {
          if (!key || key.id === null || key.id === undefined) return;
          var mapKey = 'id:' + key.id;
          times.set(mapKey, key.last_seen_at || '');
          var entry = key.presence;
          if (entry && entry.chat_id !== null && entry.chat_id !== undefined && (entry.state === 'reading' || entry.state === 'working')) {
            var expires = Date.parse(entry.expires_at || '');
            if (Number.isFinite(expires) && expires > now) {
              presence.set(mapKey, { chatId: entry.chat_id, state: entry.state, activity: typeof entry.activity === 'string' ? entry.activity.slice(0, 40) : '', expiresAt: expires });
            }
          }
        });
        declaredPresence = presence;
        schedulePresenceExpirySync();
        var changed = updatePresenceTimes(times);
        syncPresence();
        return changed;
      })
      .catch(function () {
        return false;
      })
      .finally(function () {
        presenceRefreshInFlight = false;
        if (presenceRefreshAgain) {
          presenceRefreshAgain = false;
          if (!document.hidden) refreshPresence();
        }
      });
  }

  function optimisticEsc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      if (ch === '&') return '&amp;';
      if (ch === '<') return '&lt;';
      if (ch === '>') return '&gt;';
      if (ch === '"') return '&quot;';
      return '&#39;';
    });
  }

  function optimisticEmphasis(text) {
    return text
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^\s*](?:[^*\n]*[^\s*])?)\*/g, '<em>$1</em>')
      .replace(/(^|[^A-Za-z0-9_])_([^\s_](?:[^_\n]*[^\s_])?)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>');
  }

  function optimisticIsWordChar(ch) {
    if (!ch) return false;
    try {
      return /[\p{L}\p{N}_]/u.test(ch);
    } catch (error) {
      return /[A-Za-z0-9_]/.test(ch);
    }
  }

  function optimisticMentionNames(form) {
    var names = [];
    var seen = {};
    form.querySelectorAll('[data-mention-name]').forEach(function (option) {
      var name = String(option.getAttribute('data-mention-name') || '').trim();
      if (!name) return;
      var key = name.toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      names.push(name);
    });
    return names.sort(function (a, b) {
      return b.length - a.length || a.localeCompare(b);
    });
  }

  function optimisticStashMentions(text, names, stash) {
    if (!names.length || text.indexOf('@') === -1) return text;
    var prepared = names.map(function (name) {
      var escaped = optimisticEsc(name);
      return { text: escaped, lower: escaped.toLowerCase() };
    });
    var out = '';
    var index = 0;
    while (index < text.length) {
      if (text.charAt(index) !== '@' || optimisticIsWordChar(text.charAt(index - 1))) {
        out += text.charAt(index);
        index += 1;
        continue;
      }
      var match = null;
      for (var i = 0; i < prepared.length; i += 1) {
        var name = prepared[i];
        var end = index + 1 + name.text.length;
        if (text.slice(index + 1, end).toLowerCase() !== name.lower) continue;
        if (optimisticIsWordChar(text.charAt(end))) continue;
        match = { end: end, label: text.slice(index, end) };
        break;
      }
      if (!match) {
        out += text.charAt(index);
        index += 1;
        continue;
      }
      out += stash('<span class="msg-mention">' + match.label + '</span>');
      index = match.end;
    }
    return out;
  }

  function optimisticInline(text, mentionNames) {
    var escaped = optimisticEsc(text);
    var saved = [];
    var stash = function (html) {
      var token = '\u0000' + saved.length + '\u0000';
      saved.push(html);
      return token;
    };
    var out = escaped.replace(/`([^`\n]+)`/g, function (match, code) {
      return stash('<code>' + code + '</code>');
    });
    out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, function (match, label, url) {
      if (!/^https?:\/\//i.test(url)) return match;
      return stash('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + optimisticEmphasis(label) + '</a>');
    });
    out = out.replace(/&lt;\/?[A-Za-z][^\n]*?&gt;/g, function (tag) {
      return stash(tag);
    });
    out = out.replace(/\bhttps?:\/\/[^\s]+/gi, function (match) {
      var url = match;
      var suffix = '';
      while (url) {
        var entity = /(?:&quot;|&#39;)$/.exec(url);
        if (entity) {
          suffix = entity[0] + suffix;
          url = url.slice(0, -entity[0].length);
          continue;
        }
        if (/[.,;:!?]$/.test(url)) {
          suffix = url.slice(-1) + suffix;
          url = url.slice(0, -1);
          continue;
        }
        if (url.endsWith(')') && (url.match(/\)/g) || []).length > (url.match(/\(/g) || []).length) {
          suffix = ')' + suffix;
          url = url.slice(0, -1);
          continue;
        }
        break;
      }
      if (!/^https?:\/\//i.test(url)) return match;
      return stash('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>') + suffix;
    });
    out = optimisticStashMentions(out, mentionNames, stash);
    out = optimisticEmphasis(out);
    for (var i = saved.length - 1; i >= 0; i -= 1) {
      out = out.split('\u0000' + i + '\u0000').join(saved[i]);
    }
    return out;
  }

  function optimisticPlainTableLabel(text) {
    return String(text == null ? '' : text)
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function optimisticSplitTableRow(line) {
    var text = String(line == null ? '' : line).trim();
    if (text.indexOf('|') === -1) return null;
    if (text.charAt(0) === '|') text = text.slice(1);
    var cells = [];
    var cell = '';
    var endedOnPipe = false;
    for (var i = 0; i < text.length; i += 1) {
      var ch = text.charAt(i);
      if (ch === '\\' && text.charAt(i + 1) === '|') {
        cell += '|';
        i += 1;
        endedOnPipe = false;
        continue;
      }
      if (ch === '|') {
        cells.push(cell.trim());
        cell = '';
        endedOnPipe = true;
        continue;
      }
      cell += ch;
      endedOnPipe = false;
    }
    if (!endedOnPipe || cell.trim() !== '') cells.push(cell.trim());
    return cells;
  }

  function optimisticParseTableDelimiter(line) {
    var text = String(line == null ? '' : line).trim();
    if (!text || text.indexOf('|') === -1) return null;
    var cells = optimisticSplitTableRow(text);
    if (!cells || !cells.length) return null;
    var alignments = [];
    for (var i = 0; i < cells.length; i += 1) {
      if (!/^:?-+:?$/.test(cells[i])) return null;
      var left = cells[i].charAt(0) === ':';
      var right = cells[i].charAt(cells[i].length - 1) === ':';
      alignments.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
    }
    return alignments;
  }

  function optimisticTableStartAt(lines, index) {
    if (index + 1 >= lines.length) return null;
    var header = String(lines[index] == null ? '' : lines[index]).replace(/\s+$/, '');
    if (!header.trim() || header.indexOf('|') === -1) return null;
    if (/^\s*[-*]\s+/.test(header) || /^\s*\d+[.)]\s+/.test(header)) return null;
    var alignments = optimisticParseTableDelimiter(lines[index + 1]);
    if (!alignments) return null;
    var headerCells = optimisticSplitTableRow(header);
    if (!headerCells || headerCells.length !== alignments.length) return null;
    return { headerCells: headerCells, alignments: alignments };
  }

  function optimisticTableAlignClass(alignment) {
    return alignment ? ' class="is-align-' + alignment + '"' : '';
  }

  function optimisticRenderTable(headerCells, alignments, bodyLines, mentionNames) {
    var labels = headerCells.map(optimisticPlainTableLabel);
    var head = headerCells
      .map(function (cell, index) {
        return '<th' + optimisticTableAlignClass(alignments[index]) + '>' + optimisticInline(cell, mentionNames) + '</th>';
      })
      .join('');
    var rows = bodyLines
      .map(function (line) {
        var cells = optimisticSplitTableRow(line) || [];
        return (
          '<tr>' +
          headerCells
            .map(function (_, index) {
              return (
                '<td' +
                optimisticTableAlignClass(alignments[index]) +
                ' data-label="' +
                optimisticEsc(labels[index] || '') +
                '">' +
                optimisticInline(cells[index] || '', mentionNames) +
                '</td>'
              );
            })
            .join('') +
          '</tr>'
        );
      })
      .join('');
    var stackClass = headerCells.length > 2 ? ' msg-table-stack' : '';
    return (
      '<div class="msg-table-wrap"><table class="msg-table' +
      stackClass +
      '" data-columns="' +
      headerCells.length +
      '"><thead><tr>' +
      head +
      '</tr></thead><tbody>' +
      rows +
      '</tbody></table></div>'
    );
  }

  function optimisticRenderBodyHtml(text, mentionNames) {
    var lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    var out = [];
    var para = [];
    var list = null;
    var inCodeFence = false;
    var flushPara = function () {
      if (!para.length) return;
      out.push(
        '<p>' +
          para
            .map(function (line) {
              return optimisticInline(line, mentionNames);
            })
            .join('<br>') +
          '</p>',
      );
      para = [];
    };
    var flushList = function () {
      if (!list) return;
      out.push(
        '<' +
          list.tag +
          '>' +
          list.items
            .map(function (item) {
              return '<li>' + optimisticInline(item, mentionNames) + '</li>';
            })
            .join('') +
          '</' +
          list.tag +
          '>',
      );
      list = null;
    };
    for (var index = 0; index < lines.length; index += 1) {
      var raw = lines[index];
      var line = raw.replace(/\s+$/, '');
      if (/^\s*(?:```|~~~)/.test(line)) inCodeFence = !inCodeFence;
      if (line.trim() === '') {
        flushPara();
        flushList();
        continue;
      }
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      var numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        flushPara();
        var tag = bullet ? 'ul' : 'ol';
        if (!list || list.tag !== tag) {
          flushList();
          list = { tag: tag, items: [] };
        }
        list.items.push(bullet ? bullet[1] : numbered[1]);
        continue;
      }
      if (!inCodeFence) {
        var table = optimisticTableStartAt(lines, index);
        if (table) {
          flushPara();
          flushList();
          var bodyLines = [];
          var cursor = index + 2;
          while (cursor < lines.length) {
            var row = lines[cursor].replace(/\s+$/, '');
            if (!row.trim() || row.indexOf('|') === -1) break;
            if (/^\s*(?:```|~~~)/.test(row)) break;
            bodyLines.push(row);
            cursor += 1;
          }
          out.push(optimisticRenderTable(table.headerCells, table.alignments, bodyLines, mentionNames));
          index = cursor - 1;
          continue;
        }
      }
      flushList();
      para.push(line);
    }
    flushPara();
    flushList();
    return out.join('');
  }

  function optimisticActionRow(thread) {
    var lastActions = thread.querySelectorAll('.msg .msg-actions');
    if (!lastActions.length) return null;
    var actions = lastActions[lastActions.length - 1].cloneNode(true);
    actions.setAttribute('aria-hidden', 'true');
    actions.setAttribute('inert', '');
    actions.querySelectorAll('[data-delete-confirm], [data-copy-message], input, textarea, select, .msg-react-panel').forEach(function (node) {
      node.remove();
    });
    actions.querySelectorAll('form').forEach(function (formNode) {
      var span = document.createElement('span');
      span.className = formNode.className;
      while (formNode.firstChild) span.appendChild(formNode.firstChild);
      formNode.parentNode.replaceChild(span, formNode);
    });
    actions.querySelectorAll('button').forEach(function (button) {
      button.disabled = true;
      button.tabIndex = -1;
    });
    actions.querySelectorAll('details').forEach(function (details) {
      details.removeAttribute('open');
    });
    actions.querySelectorAll('summary').forEach(function (summary) {
      summary.tabIndex = -1;
      summary.addEventListener('click', function (event) {
        event.preventDefault();
      });
    });
    [actions].concat(Array.prototype.slice.call(actions.querySelectorAll('*'))).forEach(function (node) {
      Array.prototype.slice.call(node.attributes || []).forEach(function (attr) {
        var name = attr.name.toLowerCase();
        if (name.indexOf('data-') === 0 || name === 'id' || name === 'for' || name === 'href' || name === 'action' || name === 'name' || name === 'value' || name === 'type') {
          node.removeAttribute(attr.name);
        }
      });
    });
    return actions;
  }

  function optimisticDownloadIcon() {
    var holder = document.createElement('span');
    holder.innerHTML =
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7.5 11.5 12 16l4.5-4.5M5 20h14"/></svg>';
    return holder.firstChild;
  }

  function previewKindForAttachmentKind(kind) {
    if (kind === 'image') return 'image';
    if (kind === 'pdf') return 'pdf';
    if (kind === 'md' || kind === 'txt' || kind === 'csv') return 'text';
    return '';
  }

  function optimisticAttachmentChip(form, thread) {
    var tokenInput = form.querySelector('[data-attach-token]');
    var status =
      thread.querySelector(':scope > [data-attach-status]:not([hidden])') ||
      (form && form.querySelector ? form.querySelector('[data-attach-status]:not([hidden])') : null);
    if (!tokenInput || !tokenInput.value || !status) return null;
    var kindBox = status.querySelector('[data-attach-kind]');
    var nameBox = status.querySelector('[data-attach-name]');
    var metaBox = status.querySelector('[data-attach-meta]');
    var kindText = (kindBox && kindBox.textContent.trim()) || 'File';
    var nameText = (nameBox && nameBox.textContent.trim()) || '';
    var metaText = (metaBox && metaBox.textContent.trim()) || '';
    var previewKind = status.getAttribute('data-attach-preview-kind') || '';
    var file = form._relayStagedFile || null;
    var wrap = document.createElement('div');
    wrap.className = 'msg-attachments';
    var hasOptimisticMedia = (previewKind === 'image' || previewKind === 'pdf') && file && window.URL && typeof window.URL.createObjectURL === 'function';
    if (previewKind === 'text' || hasOptimisticMedia) {
      var card = document.createElement('div');
      card.className = 'msg-attachment-card' + (previewKind === 'text' ? ' is-text' : ' has-media');
      if (hasOptimisticMedia && previewKind === 'image') {
        var imageBox = document.createElement('div');
        imageBox.className = 'msg-attachment-preview is-image';
        var image = document.createElement('img');
        image.className = 'msg-attachment-image';
        image.alt = '';
        var objectUrl = window.URL.createObjectURL(file);
        image.onload = function () {
          window.URL.revokeObjectURL(objectUrl);
        };
        window.setTimeout(function () {
          window.URL.revokeObjectURL(objectUrl);
        }, 15000);
        image.src = objectUrl;
        imageBox.appendChild(image);
        card.appendChild(imageBox);
      } else if (hasOptimisticMedia && previewKind === 'pdf') {
        var pdfBox = document.createElement('div');
        pdfBox.className = 'msg-attachment-preview is-pdf';
        var placeholder = document.createElement('span');
        placeholder.className = 'msg-attachment-pdf-placeholder';
        placeholder.setAttribute('aria-hidden', 'true');
        var pdfBadge = document.createElement('span');
        pdfBadge.className = 'msg-attachment-kind';
        pdfBadge.textContent = 'PDF';
        placeholder.appendChild(pdfBadge);
        var pdfCanvas = document.createElement('canvas');
        pdfCanvas.className = 'msg-attachment-pdf-thumb';
        pdfCanvas.setAttribute('data-pdf-thumb', '');
        pdfCanvas.width = 0;
        pdfCanvas.height = 0;
        pdfCanvas.setAttribute('aria-hidden', 'true');
        pdfBox.appendChild(placeholder);
        pdfBox.appendChild(pdfCanvas);
        card.appendChild(pdfBox);
        wrap._relayPdfFile = file;
        wrap._relayPdfAnchor = pdfBox;
      }
      var bar = document.createElement('div');
      bar.className = 'msg-attachment-bar';
      var main = document.createElement('span');
      main.className = 'msg-attachment-main';
      var cardKind = document.createElement('span');
      cardKind.className = 'msg-attachment-kind';
      cardKind.textContent = kindText;
      var cardCopy = document.createElement('span');
      cardCopy.className = 'msg-attachment-copy';
      var cardName = document.createElement('span');
      cardName.className = 'msg-attachment-name';
      cardName.textContent = nameText;
      var cardMeta = document.createElement('span');
      cardMeta.className = 'msg-attachment-meta';
      cardMeta.textContent = metaText;
      cardCopy.appendChild(cardName);
      cardCopy.appendChild(cardMeta);
      main.appendChild(cardKind);
      main.appendChild(cardCopy);
      var cardAction = document.createElement('span');
      cardAction.className = 'msg-attachment-download';
      cardAction.setAttribute('aria-hidden', 'true');
      cardAction.appendChild(optimisticDownloadIcon());
      bar.appendChild(main);
      bar.appendChild(cardAction);
      card.appendChild(bar);
      wrap.appendChild(card);
      return wrap;
    }
    var chip = document.createElement('span');
    chip.className = 'msg-attachment';
    var kind = document.createElement('span');
    kind.className = 'msg-attachment-kind';
    kind.textContent = kindText;
    var copy = document.createElement('span');
    copy.className = 'msg-attachment-copy';
    var name = document.createElement('span');
    name.className = 'msg-attachment-name';
    name.textContent = nameText;
    var meta = document.createElement('span');
    meta.className = 'msg-attachment-meta';
    meta.textContent = metaText;
    copy.appendChild(name);
    copy.appendChild(meta);
    var action = document.createElement('span');
    action.className = 'msg-attachment-action';
    action.setAttribute('aria-hidden', 'true');
    action.appendChild(optimisticDownloadIcon());
    chip.appendChild(kind);
    chip.appendChild(copy);
    chip.appendChild(action);
    wrap.appendChild(chip);
    return wrap;
  }

  function captureSendSource(field) {
    if (!field) return null;
    var rect = field.getBoundingClientRect();
    var cs = window.getComputedStyle(field);
    var bl = parseFloat(cs.borderLeftWidth) || 0;
    var br = parseFloat(cs.borderRightWidth) || 0;
    var bt = parseFloat(cs.borderTopWidth) || 0;
    var bb = parseFloat(cs.borderBottomWidth) || 0;
    var pl = parseFloat(cs.paddingLeft) || 0;
    var pr = parseFloat(cs.paddingRight) || 0;
    var pt = parseFloat(cs.paddingTop) || 0;
    var pb = parseFloat(cs.paddingBottom) || 0;
    var width = Math.max(1, rect.width - bl - br - pl - pr);
    var height = Math.max(1, rect.height - bt - bb - pt - pb);
    var lineHeightPx = parseFloat(cs.lineHeight) || Math.round((parseFloat(cs.fontSize) || 14) * 1.4);
    return {
      rawText: field.value || '',
      rect: { left: rect.left + bl + pl, top: rect.top + bt + pt, width: width, height: height },
      fieldRect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      fieldStyle: {
        backgroundColor: cs.backgroundColor,
        borderColor: cs.borderTopColor || cs.borderColor,
        borderWidth: cs.borderTopWidth || '0px',
        borderRadius: cs.borderTopLeftRadius || cs.borderRadius || '0px',
        boxShadow: cs.boxShadow === 'none' ? 'none' : cs.boxShadow,
      },
      overflowY: field.scrollHeight > field.clientHeight + 1,
      scrollTop: field.scrollTop || 0,
      fontFamily: cs.fontFamily,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      fontStyle: cs.fontStyle,
      lineHeight: cs.lineHeight,
      lineHeightPx: lineHeightPx,
      letterSpacing: cs.letterSpacing,
      color: cs.color,
    };
  }

  function finishSendGlide(token) {
    var glide = sendGlides[token];
    if (!glide) return;
    glide.done = true;
    if (glide.raf) window.cancelAnimationFrame(glide.raf);
    if (glide.timer) window.clearTimeout(glide.timer);
    ['anim', 'cloneFade', 'bodyAnim', 'realBodyAnim', 'snippetAnim', 'cardAnim', 'realCardAnim', 'shellAnim', 'bgAnim', 'bgFade'].forEach(function (key) {
      if (!glide[key]) return;
      try {
        glide[key].cancel();
      } catch (error) {
        /* already finished */
      }
    });
    if (glide.clone && glide.clone.parentNode) glide.clone.remove();
    if (glide.snippetClone && glide.snippetClone.parentNode) glide.snippetClone.remove();
    if (glide.cardClone && glide.cardClone.parentNode) glide.cardClone.remove();
    if (glide.shellClone && glide.shellClone.parentNode) glide.shellClone.remove();
    if (glide.card && glide.card.isConnected) glide.card.classList.remove('is-send-morphing');
    if (glide.waitingReal && glide.waitingReal.isConnected) glide.waitingReal.classList.remove('is-send-morphing');
    delete sendGlides[token];
  }

  function cancelSendGlide(token) {
    finishSendGlide(token);
  }

  function revealSendGlideCard(glide, node, targetOpacity) {
    if (!node || !node.animate) return null;
    var elapsed = Math.max(0, Date.now() - glide.startedAt);
    var progress = Math.min(1, Math.max(0, elapsed / SEND_GLIDE_MS));
    var remaining = Math.max(60, SEND_GLIDE_MS - elapsed);
    var fadeStart = 0.72;
    var local = progress < fadeStart ? (fadeStart - progress) / (1 - progress) : 0;
    local = Math.max(0, Math.min(0.95, local));
    var frames = local > 0
      ? [
          { opacity: 0, offset: 0 },
          { opacity: 0, offset: local },
          { opacity: targetOpacity, offset: 1 },
        ]
      : [
          { opacity: 0, offset: 0 },
          { opacity: targetOpacity, offset: 1 },
        ];
    return node.animate(frames, { duration: remaining, easing: 'linear', fill: 'both' });
  }

  function transferSendGlideToReal(token, real) {
    var glide = sendGlides[token];
    if (!glide || glide.done || !real || glide.fallback || glide.waitingReal) return;
    if (!glide.clone) {
      finishSendGlide(token);
      return;
    }
    if (glide.cardAnim) {
      try {
        glide.cardAnim.cancel();
      } catch (error) {
        /* ignore */
      }
      glide.cardAnim = null;
    }
    glide.waitingReal = real;
    real.classList.add('is-send-morphing');
    real.classList.remove('is-entering');
    if (real.getAnimations) {
      real.getAnimations().forEach(function (animation) {
        if (animation !== glide.realCardAnim) {
          try {
            animation.cancel();
          } catch (error) {
            /* ignore */
          }
        }
      });
    }
    glide.realCardAnim = revealSendGlideCard(glide, real, 1);
    if (glide.realCardAnim) {
      glide.realCardAnim.onfinish = function () {
        finishSendGlide(token);
      };
    }
  }

  function adoptSendGlidesInThread(thread) {
    if (!thread || !thread.querySelectorAll) return;
    Array.prototype.forEach.call(thread.querySelectorAll('.msg[data-client-token]'), function (real) {
      var token = real.getAttribute('data-client-token') || '';
      if (!token || !sendGlides[token]) return;
      transferSendGlideToReal(token, real);
    });
  }

  function runSendGlideFallback(glide, dest, bodyCs) {
    var source = glide.source;
    glide.fallback = true;
    var clone = document.createElement('div');
    clone.className = 'send-glide send-glide-snippet';
    clone.setAttribute('aria-hidden', 'true');
    clone.style.left = source.rect.left + 'px';
    clone.style.top = source.rect.top + 'px';
    clone.style.width = source.rect.width + 'px';
    clone.style.height = source.rect.height + 'px';
    var inner = document.createElement('div');
    inner.textContent = source.rawText;
    inner.style.whiteSpace = 'pre-wrap';
    inner.style.overflowWrap = 'anywhere';
    inner.style.fontFamily = source.fontFamily;
    inner.style.fontSize = source.fontSize;
    inner.style.fontWeight = source.fontWeight;
    inner.style.fontStyle = source.fontStyle;
    inner.style.lineHeight = source.lineHeight;
    inner.style.letterSpacing = source.letterSpacing;
    inner.style.color = source.color;
    inner.style.transform = 'translateY(' + -Math.max(0, source.scrollTop) + 'px)';
    clone.appendChild(inner);
    document.body.appendChild(clone);
    glide.snippetClone = clone;
    glide.card.classList.remove('is-send-morphing');
    if (clone.animate) {
      glide.snippetAnim = clone.animate(
        [
          { transform: 'translateY(0)', opacity: 1 },
          { transform: 'translateY(-14px)', opacity: 0 },
        ],
        { duration: 200, easing: SEND_GLIDE_EASING, fill: 'both' },
      );
    }
    if (glide.card.animate) {
      glide.cardAnim = glide.card.animate(
        [
          { opacity: 0, transform: 'translateY(10px)' },
          { opacity: 0.65, transform: 'none' },
        ],
        { duration: 240, easing: SEND_GLIDE_EASING },
      );
    }
    glide.timer = window.setTimeout(function () {
      finishSendGlide(glide.token);
    }, 300);
  }

  function runSendGlide(glide) {
    if (!glide || glide.done) return;
    if (!glide.card || !glide.card.isConnected || !glide.body || !glide.body.isConnected) {
      finishSendGlide(glide.token);
      return;
    }
    if (typeof syncComposerOverlaySpace === 'function') syncComposerOverlaySpace(true);
    var dest = glide.body.getBoundingClientRect();
    var source = glide.source;
    var bodyCs = window.getComputedStyle(glide.body);
    var bodyLine = parseFloat(bodyCs.lineHeight) || (parseFloat(bodyCs.fontSize) || 14) * 1.5;
    var sourceSingle = !source.overflowY && source.rawText.indexOf('\n') === -1 && source.rect.height <= source.lineHeightPx * 1.6;
    var destSingle = dest.width > 20 && dest.height > 0 && dest.height <= bodyLine * 1.6;
    glide.startedAt = Date.now();
    if (!sourceSingle || !destSingle) {
      runSendGlideFallback(glide, dest, bodyCs);
      return;
    }
    var wrapperRect = glide.card.getBoundingClientRect();
    var glideBubble = glide.card.querySelector('.msg-bubble') || glide.card;
    var cardRect = glideBubble.getBoundingClientRect();
    var cardCs = window.getComputedStyle(glideBubble);
    if (!glide.card.animate || cardRect.width < 2 || cardRect.height < 2) {
      finishSendGlide(glide.token);
      return;
    }
    var cardBorderColor = cardCs.borderTopColor || cardCs.borderColor || source.fieldStyle.borderColor;
    var cardBorderWidth = cardCs.borderTopWidth || '0px';
    var cardRadius = cardCs.borderTopLeftRadius || cardCs.borderRadius || '14px';
    var cardShadow = cardCs.boxShadow === 'none' ? 'none' : cardCs.boxShadow;

    var cardClone = document.createElement('div');
    cardClone.className = 'send-glide send-glide-card';
    cardClone.setAttribute('aria-hidden', 'true');
    cardClone.style.left = source.fieldRect.left + 'px';
    cardClone.style.top = source.fieldRect.top + 'px';
    cardClone.style.width = source.fieldRect.width + 'px';
    cardClone.style.height = source.fieldRect.height + 'px';
    cardClone.style.borderStyle = 'solid';
    cardClone.style.borderWidth = source.fieldStyle.borderWidth;
    cardClone.style.borderColor = source.fieldStyle.borderColor;
    cardClone.style.borderRadius = source.fieldStyle.borderRadius;
    cardClone.style.backgroundColor = source.fieldStyle.backgroundColor;
    cardClone.style.boxShadow = source.fieldStyle.boxShadow;
    document.body.appendChild(cardClone);
    glide.cardClone = cardClone;
    glide.bgAnim = cardClone.animate(
      [
        {
          left: source.fieldRect.left + 'px',
          top: source.fieldRect.top + 'px',
          width: source.fieldRect.width + 'px',
          height: source.fieldRect.height + 'px',
          borderRadius: source.fieldStyle.borderRadius,
          backgroundColor: source.fieldStyle.backgroundColor,
          borderColor: source.fieldStyle.borderColor,
          borderWidth: source.fieldStyle.borderWidth,
          boxShadow: source.fieldStyle.boxShadow,
        },
        {
          left: cardRect.left + 'px',
          top: cardRect.top + 'px',
          width: cardRect.width + 'px',
          height: cardRect.height + 'px',
          borderRadius: cardRadius,
          backgroundColor: cardCs.backgroundColor,
          borderColor: cardBorderColor,
          borderWidth: cardBorderWidth,
          boxShadow: cardShadow,
        },
      ],
      { duration: SEND_GLIDE_MS, easing: SEND_GLIDE_EASING, fill: 'both' },
    );
    glide.bgFade = cardClone.animate(
      [
        { opacity: 1, offset: 0 },
        { opacity: 0.65, offset: 0.72 },
        { opacity: 0, offset: 1 },
      ],
      { duration: SEND_GLIDE_MS, easing: 'linear', fill: 'both' },
    );

    var shell = glide.card.cloneNode(true);
    shell.removeAttribute('data-optimistic-message');
    shell.removeAttribute('data-send-token');
    shell.removeAttribute('aria-live');
    shell.className = 'msg is-mine is-sending send-glide-shell';
    shell.setAttribute('aria-hidden', 'true');
    shell.inert = true;
    shell.style.left = wrapperRect.left + 'px';
    shell.style.top = wrapperRect.top + 'px';
    shell.style.width = wrapperRect.width + 'px';
    shell.style.height = wrapperRect.height + 'px';
    document.body.appendChild(shell);
    glide.shellClone = shell;
    glide.shellAnim = shell.animate(
      [
        { opacity: 0, offset: 0 },
        { opacity: 0, offset: 0.22 },
        { opacity: 0.65, offset: 0.72 },
        { opacity: 0, offset: 1 },
      ],
      { duration: SEND_GLIDE_MS, easing: 'linear', fill: 'both' },
    );

    var clone = document.createElement('div');
    clone.className = 'send-glide send-glide-text';
    clone.setAttribute('aria-hidden', 'true');
    clone.textContent = source.rawText;
    clone.style.left = source.rect.left + 'px';
    clone.style.top = source.rect.top + 'px';
    clone.style.width = source.rect.width + 'px';
    clone.style.height = source.rect.height + 'px';
    clone.style.fontFamily = source.fontFamily;
    clone.style.fontSize = source.fontSize;
    clone.style.fontWeight = source.fontWeight;
    clone.style.fontStyle = source.fontStyle;
    clone.style.lineHeight = source.lineHeight;
    clone.style.letterSpacing = source.letterSpacing;
    clone.style.color = source.color;
    document.body.appendChild(clone);
    glide.clone = clone;
    glide.anim = clone.animate(
      [
        {
          left: source.rect.left + 'px',
          top: source.rect.top + 'px',
          width: source.rect.width + 'px',
          height: source.rect.height + 'px',
          fontSize: source.fontSize,
          lineHeight: source.lineHeight,
          color: source.color,
        },
        {
          left: dest.left + 'px',
          top: dest.top + 'px',
          width: dest.width + 'px',
          height: dest.height + 'px',
          fontSize: bodyCs.fontSize,
          lineHeight: bodyCs.lineHeight,
          color: bodyCs.color,
        },
      ],
      { duration: SEND_GLIDE_MS, easing: SEND_GLIDE_EASING, fill: 'both' },
    );
    glide.cloneFade = clone.animate(
      [
        { opacity: 1, offset: 0 },
        { opacity: 1, offset: 0.72 },
        { opacity: 0, offset: 1 },
      ],
      { duration: SEND_GLIDE_MS, easing: 'linear', fill: 'both' },
    );
    glide.cardAnim = revealSendGlideCard(glide, glide.card, 0.65);
    glide.anim.onfinish = function () {
      if (glide.waitingReal && glide.realCardAnim) return;
      finishSendGlide(glide.token);
    };
    glide.timer = window.setTimeout(function () {
      finishSendGlide(glide.token);
    }, SEND_GLIDE_MS + 80);
  }

  function beginSendGlide(form, card, body, token, source) {
    if (!source || !token || prefersReducedMotion()) return;
    if (source.rect.width < 2 || source.rect.height < 2) return;
    var now = Date.now();
    Object.keys(recentSendTokens).forEach(function (key) {
      if (now - recentSendTokens[key] > 5000) delete recentSendTokens[key];
    });
    if (sendGlides[token]) finishSendGlide(token);
    recentSendTokens[String(token)] = now;
    var glide = {
      token: String(token),
      form: form,
      card: card,
      body: body,
      source: source,
      startedAt: now,
      raf: 0,
      timer: null,
      done: false,
      fallback: false,
      waitingReal: null,
    };
    sendGlides[glide.token] = glide;
    card.classList.add('is-send-morphing');
    glide.raf = window.requestAnimationFrame(function () {
      glide.raf = 0;
      runSendGlide(glide);
    });
  }

  function clearOptimisticPreview(form, restorePending) {
    var thread = document.querySelector('.app > .main .thread');
    if (!thread) return;
    var card = thread.querySelector(':scope > [data-optimistic-message]');
    var sendToken = card ? card.getAttribute('data-send-token') || '' : '';
    var reflowBefore = restorePending && card ? captureThreadReflow(thread) : null;
    if (card) {
      if (sendToken) {
        if (restorePending) {
          cancelSendGlide(sendToken);
        } else if (sendGlides[sendToken]) {
          var real = null;
          Array.prototype.forEach.call(thread.querySelectorAll('.msg[data-client-token]'), function (candidate) {
            if (!real && candidate.getAttribute('data-client-token') === sendToken) real = candidate;
          });
          if (real) transferSendGlideToReal(sendToken, real);
        }
      }
      card.remove();
    }
    thread.classList.remove('quick-first-sending');
    var status =
      thread.querySelector(':scope > [data-attach-status][data-optimistic-hidden]') ||
      (form && form.querySelector ? form.querySelector('[data-attach-status][data-optimistic-hidden]') : null);
    if (status) {
      status.removeAttribute('data-optimistic-hidden');
      if (restorePending) {
        status.hidden = false;
        if (status.parentNode === thread) thread.classList.add('has-pending-attachment');
      }
    }
    if (restorePending) {
      syncJumpLatest();
      if (reflowBefore) playThreadReflow(reflowBefore, thread, { duration: SEND_GLIDE_MS, easing: SEND_GLIDE_EASING });
    } else adoptSendGlidesInThread(thread);
  }

  function hideSendFailure() {
    document.querySelectorAll('[data-send-error]').forEach(function (node) {
      node.hidden = true;
    });
  }

  function showSendFailure(form) {
    if (!form || !form.closest) return;
    var composer = form.closest('.composer');
    if (!composer && form.classList && form.classList.contains('quick-chat-form')) {
      composer = form.querySelector(':scope > .composer');
    }
    if (!composer) return;
    var banner = composer.querySelector('[data-send-error]');
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'banner send-error';
      banner.setAttribute('data-send-error', '');
      banner.setAttribute('role', 'alert');
      var text = document.createElement('span');
      text.textContent = "Not sent. Check connection.";
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pill pill-quiet send-retry';
      button.setAttribute('data-send-retry', '');
      button.textContent = 'Try again';
      banner.appendChild(text);
      banner.appendChild(button);
      composer.insertBefore(banner, composer.firstChild);
      button.addEventListener('click', function () {
        var targetForm = banner._relayForm || composer.querySelector('.composer-row:not([hidden])') || composer.querySelector('.composer-row');
        banner.hidden = true;
        if (!targetForm) return;
        if (typeof targetForm.requestSubmit === 'function') targetForm.requestSubmit();
        else targetForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    }
    banner._relayForm = form;
    banner.hidden = false;
  }

  function setupOptimisticSend() {
    document.querySelectorAll('form.composer-row, form.quick-chat-form').forEach(function (form) {
      if (form._relayOptimisticBound) return;
      form._relayOptimisticBound = true;
      form.addEventListener('submit', function () {
        var field = form.querySelector('textarea.composer-input');
        var thread = document.querySelector('.app > .main .thread');
        if (!field || !thread || !field.value.trim()) return;
        if (form._relaySubmitting || form._attachUploading) return;
        if (thread.querySelector('[data-optimistic-message]')) return;
        var bodyText = field.value.replace(/\r\n?/g, '\n').trim();
        if (!bodyText) return;
        var glideSource = prefersReducedMotion() ? null : captureSendSource(field);
        var threadReflowBefore = captureThreadReflow(thread);
        var card = document.createElement('article');
        var quickFirstForm = form.classList.contains('quick-chat-form');
        if (quickFirstForm) thread.classList.add('quick-first-sending');
        card.className = 'msg is-mine is-sending';
        card.setAttribute('data-optimistic-message', '');
        card.setAttribute('aria-live', 'polite');
        var head = document.createElement('header');
        head.className = 'msg-head';
        var author = document.createElement('span');
        author.className = 'msg-author';
        var ownerInput = form.querySelector('[data-owner-name]');
        var mine = thread.querySelectorAll('.msg.is-mine .msg-author');
        author.textContent = (ownerInput && ownerInput.value) || (mine.length ? mine[mine.length - 1].textContent : 'You');
        var meta = document.createElement('span');
        meta.className = 'msg-meta';
        var time = document.createElement('time');
        var now = new Date();
        time.setAttribute('datetime', now.toISOString());
        time.setAttribute('data-local-time', 'message');
        time.textContent = 'now';
        meta.appendChild(time);
        var state = document.createElement('span');
        state.className = 'msg-sending-state';
        var loader = document.createElement('span');
        loader.className = 'line-loader';
        loader.setAttribute('aria-hidden', 'true');
        var label = document.createElement('span');
        label.textContent = 'Sending\u2026';
        state.appendChild(loader);
        state.appendChild(label);
        meta.appendChild(state);
        head.appendChild(author);
        head.appendChild(meta);
        var actions = optimisticActionRow(thread);
        card.appendChild(head);
        var bubbleWrap = document.createElement('div');
        bubbleWrap.className = 'msg-bubble-wrap';
        var replyBar = document.querySelector('.app > .main [data-reply-preview]:not([hidden])');
        if (replyBar) {
          var replyId = replyBar.getAttribute('data-reply-id') || '';
          var replyAuthor = replyBar.getAttribute('data-reply-author') || '';
          var replyCreated = replyBar.getAttribute('data-reply-created') || '';
          var replyExcerptText = '';
          var barText = replyBar.querySelector('[data-reply-text]');
          if (barText) replyExcerptText = barText.textContent || '';
          var quote = document.createElement('div');
          quote.className = 'msg-reply-quote';
          quote.setAttribute('data-reply-quote', '');
          if (replyId) quote.setAttribute('data-reply-id', replyId);
          var qHead = document.createElement('span');
          qHead.className = 'msg-reply-head';
          var qHeadline = document.createElement('span');
          qHeadline.className = 'msg-reply-headline';
          var qLabel = document.createElement('span');
          qLabel.className = 'msg-reply-label';
          qLabel.textContent = 'Replying to';
          qHeadline.appendChild(qLabel);
          if (replyId) {
            var qName = document.createElement('button');
            qName.type = 'button';
            qName.className = 'msg-reply-name';
            qName.setAttribute('data-quote-number-toggle', '');
            qName.setAttribute('aria-expanded', 'false');
            qName.setAttribute('aria-label', 'Show parent message #' + replyId);
            qName.textContent = replyAuthor || '';
            qHeadline.appendChild(qName);
          } else {
            var qNameText = document.createElement('span');
            qNameText.className = 'msg-reply-name';
            qNameText.textContent = replyAuthor || '';
            qHeadline.appendChild(qNameText);
          }
          qHead.appendChild(qHeadline);
          if (replyCreated) {
            var qTime = document.createElement('time');
            qTime.className = 'msg-reply-time';
            qTime.setAttribute('datetime', replyCreated);
            qTime.setAttribute('data-local-time', 'message');
            var replyDate = new Date(replyCreated);
            qTime.textContent = replyDate && !isNaN(replyDate.getTime()) && window.relayTimeFormat && typeof window.relayTimeFormat.message === 'function'
              ? window.relayTimeFormat.message(replyDate, new Date())
              : 'now';
            qHead.appendChild(qTime);
          }
          if (replyId) {
            var qNumber = document.createElement('span');
            qNumber.className = 'msg-reply-number';
            qNumber.setAttribute('data-quote-number', '');
            qNumber.setAttribute('aria-hidden', 'true');
            qNumber.setAttribute('title', 'Message #' + replyId);
            qNumber.textContent = '#' + replyId;
            qHead.appendChild(qNumber);
          }
          quote.appendChild(qHead);
          var qJump = document.createElement('a');
          qJump.className = 'msg-reply-jump';
          if (replyId) {
            qJump.href = '#message-' + replyId;
            qJump.setAttribute('data-reply-jump', replyId);
            qJump.setAttribute('aria-label', 'Jump to message #' + replyId + ': ' + replyExcerptText);
          }
          var qText = document.createElement('span');
          qText.className = 'msg-reply-text';
          qText.textContent = replyExcerptText;
          qJump.appendChild(qText);
          quote.appendChild(qJump);
          bubbleWrap.appendChild(quote);
        }
        var bubble = document.createElement('div');
        bubble.className = 'msg-bubble';
        bubbleWrap.appendChild(bubble);
        card.appendChild(bubbleWrap);
        var body = document.createElement('div');
        body.className = 'msg-body';
        body.innerHTML = optimisticRenderBodyHtml(bodyText, optimisticMentionNames(form));
        bubble.appendChild(body);
        var attachmentChip = optimisticAttachmentChip(form, thread);
        var status =
          thread.querySelector(':scope > [data-attach-status]:not([hidden])') ||
          (quickFirstForm ? form.querySelector('[data-attach-status]:not([hidden])') : null);
        var loader = thread.querySelector('[data-thread-incoming]');
        if (loader) thread.insertBefore(card, loader);
        else thread.appendChild(card);
        if (attachmentChip) {
          bubble.appendChild(attachmentChip);
          if (attachmentChip._relayPdfFile && attachmentChip._relayPdfAnchor) {
            renderAttachmentPdfThumb(attachmentChip._relayPdfAnchor, attachmentChip._relayPdfFile).catch(function () {});
          }
          if (status) {
            status.hidden = true;
            status.setAttribute('data-optimistic-hidden', '1');
          }
        }
        card.classList.add('is-collapsible', 'is-collapsed');
        var overflows = body.scrollHeight > body.clientHeight + 1;
        card.classList.remove('is-collapsible', 'is-collapsed');
        if (overflows) {
          card.classList.add('is-collapsible', 'is-expanded');
          var toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'msg-toggle';
          toggle.disabled = true;
          toggle.tabIndex = -1;
          toggle.setAttribute('aria-hidden', 'true');
          toggle.textContent = 'See less';
          if (attachmentChip) bubble.insertBefore(toggle, attachmentChip);
          else bubble.appendChild(toggle);
        }
        if (actions) bubble.appendChild(actions);
        if (incomingReveal.active || incomingReveal.pending) finishIncomingRevealInstant();
        var ownChatId = currentMainChatId();
        if (ownChatId && readingLocks[String(ownChatId)]) delete readingLocks[String(ownChatId)];
        if (ownChatId && unreadDividerChatId === String(ownChatId)) clearUnreadDivider();
        if (typeof window.relayLocalizeTimes === 'function') window.relayLocalizeTimes();
        thread.scrollTop = thread.scrollHeight;
        markProgrammaticThreadScroll(thread, thread.scrollTop);
        threadScrollState.atBottom = true;
        syncJumpLatest();
        if (threadReflowBefore) playThreadReflow(threadReflowBefore, thread, { duration: SEND_GLIDE_MS, easing: SEND_GLIDE_EASING });
        var sendToken = ensureFormClientToken(form).value;
        card.setAttribute('data-send-token', sendToken);
        if (glideSource) beginSendGlide(form, card, body, sendToken, glideSource);
      });
    });
  }

  function setupSendKeepsKeyboard() {
    document.querySelectorAll('.composer-row .send-btn, .paste-form button[type="submit"]').forEach(function (button) {
      if (button._relaySendBound) return;
      button._relaySendBound = true;
      button.addEventListener('pointerdown', function (event) {
        var form = button.closest('form');
        var composer = form ? form.querySelector('textarea.composer-input, textarea.topic-input') : null;
        if (composer && document.activeElement === composer) event.preventDefault();
      });
    });
  }

  function closeAgentSheet(strip, sheet) {
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    document.body.classList.remove('agent-sheet-open');
    if (strip) strip.setAttribute('aria-expanded', 'false');
    resumePendingLiveRefresh();
  }

  function setupStatusMentions() {
    if (document._relayStatusMentionsBound) return;
    document._relayStatusMentionsBound = true;
    document.addEventListener('mousedown', function (event) {
      if (event.button && event.button !== 0) return;
      var chip = event.target && event.target.closest ? event.target.closest('.move-status [data-status-agent][data-mention-agent]') : null;
      if (!chip || !statusMentionTarget(chip)) return;
      event.preventDefault();
    });
    document.addEventListener('click', function (event) {
      var chip = event.target && event.target.closest ? event.target.closest('.move-status [data-status-agent][data-mention-agent]') : null;
      if (!chip) return;
      if (quickAddMentionFromStatusChip(chip)) event.preventDefault();
    });
  }

  function setupStatusMore() {
    if (document._relayStatusMoreBound) return;
    document._relayStatusMoreBound = true;
    document.addEventListener('click', function (event) {
      var button = event.target.closest ? event.target.closest('[data-status-more]') : null;
      if (!button) return;
      var row = button.closest('.move-status');
      if (!row) return;
      var expanded = button.getAttribute('aria-expanded') === 'true';
      row.querySelectorAll('.move-status-chip[data-status-overflow]').forEach(function (chip) {
        chip.hidden = expanded;
      });
      if (!button.getAttribute('data-more-label')) button.setAttribute('data-more-label', button.textContent);
      button.setAttribute('aria-expanded', expanded ? 'false' : 'true');
      button.textContent = expanded ? button.getAttribute('data-more-label') : 'Show less';
    });
  }

  function setupAgentStrip() {
    var strip = document.querySelector('[data-agent-strip]');
    var sheet = document.querySelector('[data-agent-sheet]');
    if (!strip || !sheet) return;
    var stripWrap = strip.closest('.agent-strip-wrap') || strip;
    var measureStrip = function () {
      var wrap = strip.closest('.agent-strip-wrap') || strip;
      var styles = window.getComputedStyle(wrap);
      var paddingBottom = parseFloat(styles.paddingBottom) || 0;
      var borderTop = parseFloat(styles.borderTopWidth) || 0;
      // Measure the strip itself, not the phone safe-area padding beneath it:
      // CSS adds var(--safe-bottom) separately (and the fallback excludes border).
      var height = Math.max(0, wrap.getBoundingClientRect().height - paddingBottom - borderTop);
      if (height) document.documentElement.style.setProperty('--agent-strip-measured-height', height + 'px');
    };
    measureStrip();
    if (typeof ResizeObserver === 'function' && agentStripObserved !== stripWrap) {
      if (agentStripObserver) agentStripObserver.disconnect();
      agentStripObserved = stripWrap;
      agentStripObserver = new ResizeObserver(measureStrip);
      agentStripObserver.observe(stripWrap);
    }
    if (!strip._relayStripBound) {
      strip._relayStripBound = true;
      var close = function () { closeAgentSheet(strip, sheet); };
      strip.addEventListener('click', function () {
        var opening = sheet.hidden;
        sheet.hidden = !opening;
        document.body.classList.toggle('agent-sheet-open', opening);
        strip.setAttribute('aria-expanded', opening ? 'true' : 'false');
        if (!opening) resumePendingLiveRefresh();
      });
      var closeBtn = sheet.querySelector('[data-agent-sheet-close]');
      if (closeBtn) closeBtn.addEventListener('click', close);
    }
    if (agentStripBound) return;
    agentStripBound = true;
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      var currentStrip = document.querySelector('[data-agent-strip]');
      var currentSheet = document.querySelector('[data-agent-sheet]');
      if (!currentStrip || !currentSheet || currentSheet.hidden) return;
      event.preventDefault();
      closeAgentSheet(currentStrip, currentSheet);
    });
  }

  function jumpLatestReduceMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function readingLockForChat(chatId) {
    var key = chatId === null || chatId === undefined ? '' : String(chatId);
    return key ? readingLocks[key] || null : null;
  }

  function currentReadingLock() {
    return readingLockForChat(currentMainChatId());
  }

  function threadAtTrueBottom(thread) {
    if (!thread) return false;
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight <= READING_TRUE_BOTTOM_PX;
  }

  function chatIsClosedNow() {
    var main = document.querySelector('.app > .main');
    return Boolean(main && main.querySelector(':scope > .composer.composer-closed'));
  }

  function readingLockNode(thread, id) {
    if (!thread || id === null || id === undefined) return null;
    var safe = String(id).replace(/["\\]/g, '');
    return thread.querySelector(':scope > .msg[data-message-id="' + safe + '"]');
  }

  function readingReadableBounds(thread) {
    var rect = thread.getBoundingClientRect();
    var top = rect.top;
    var bottom = rect.bottom;
    var composer = document.querySelector('.app > .main > .composer');
    if (composer) {
      var composerRect = composer.getBoundingClientRect();
      // Floating composer overlay: content stops where the composer begins.
      // Keep a small guard so a card peeking just above the glass status row is
      // still treated as below the readable area and counted as unread.
      var readableBottom = composerRect.top - 16;
      if (composerRect.height > 0 && readableBottom > top && readableBottom < bottom) bottom = readableBottom;
    }
    return { top: top, bottom: bottom };
  }

  function startReadingLock(chatId, ids) {
    if (chatId === null || chatId === undefined || chatId === '') return null;
    var key = String(chatId);
    var lock = readingLocks[key];
    if (!lock) {
      lock = readingLocks[key] = {
        chatId: key,
        ids: [],
        startedAt: Date.now(),
        top: 0,
        anchorId: null,
        anchorOffset: 0,
        jumpActive: false,
        jumpTimer: 0,
        lastAddedAt: 0,
        unreadAnchor: false,
      };
    }
    var added = 0;
    (ids || []).forEach(function (raw) {
      var id = String(raw);
      if (!id || lock.ids.indexOf(id) !== -1) return;
      lock.ids.push(id);
      added += 1;
    });
    if (added) {
      lock.ids.sort(function (a, b) {
        return Number(a) - Number(b);
      });
      lock.lastAddedAt = Date.now();
    }
    return lock;
  }

  function reconcileReadingLock(thread, lock) {
    var result = { count: 0, targetId: null, bounds: null };
    if (!thread || !lock) return result;
    lock.ids = lock.ids.filter(function (id) {
      var node = readingLockNode(thread, id);
      return Boolean(node && !node.classList.contains('is-deleted') && !node.classList.contains('is-mine'));
    });
    var threadRect = thread.getBoundingClientRect();
    var anchorId = null;
    var anchorOffset = 0;
    var scan = thread.querySelectorAll(':scope > .msg[data-message-id]');
    for (var i = 0; i < scan.length; i += 1) {
      var rect = scan[i].getBoundingClientRect();
      if (rect.bottom > threadRect.top + 1) {
        anchorId = scan[i].getAttribute('data-message-id');
        anchorOffset = rect.top - threadRect.top;
        break;
      }
    }
    if (anchorId !== null) {
      lock.anchorId = anchorId;
      lock.anchorOffset = anchorOffset;
    }
    lock.top = thread.scrollTop;
    var bounds = readingReadableBounds(thread);
    result.bounds = bounds;
    var below = [];
    lock.ids.forEach(function (id) {
      var node = readingLockNode(thread, id);
      if (!node) return;
      if (node.getBoundingClientRect().top >= bounds.bottom - 0.5) below.push(id);
    });
    result.count = below.length;
    result.targetId = below.length ? below[0] : null;
    return result;
  }

  function restoreReadingLockPosition(thread) {
    var chatId = currentMainChatId();
    var lock = readingLockForChat(chatId);
    if (!thread || !lock) return false;
    if (chatIsClosedNow()) {
      delete readingLocks[String(chatId)];
      return false;
    }
    if (lock.anchorId) {
      var anchor = readingLockNode(thread, lock.anchorId);
      if (anchor) {
        var threadRect = thread.getBoundingClientRect();
        var nowOffset = anchor.getBoundingClientRect().top - threadRect.top;
        thread.scrollTop += nowOffset - lock.anchorOffset;
      } else {
        thread.scrollTop = lock.top || 0;
      }
    } else {
      thread.scrollTop = lock.top || 0;
    }
    markProgrammaticThreadScroll(thread, thread.scrollTop);
    threadScrollState.atBottom = threadAtTrueBottom(thread);
    threadScrollState.initialized = true;
    return true;
  }

  function readingLockAnnouncer() {
    var region = document.querySelector('[data-reading-announcer]');
    if (!region) {
      region = document.createElement('span');
      region.className = 'sr-only';
      region.setAttribute('data-reading-announcer', '');
      region.setAttribute('role', 'status');
      region.setAttribute('aria-live', 'polite');
      region.setAttribute('aria-atomic', 'true');
      (document.querySelector('.app') || document.body).appendChild(region);
    }
    return region;
  }

  function announceReadingLock(newCount, belowCount) {
    if (!newCount && !belowCount) return;
    var text = belowCount > 0
      ? belowCount + ' new message' + (belowCount === 1 ? '' : 's') + ' below'
      : newCount + ' new message' + (newCount === 1 ? '' : 's') + ' received';
    var region = readingLockAnnouncer();
    if (readingAnnounceTimer) window.clearTimeout(readingAnnounceTimer);
    region.textContent = '';
    readingAnnounceTimer = window.setTimeout(function () {
      readingAnnounceTimer = 0;
      var current = document.querySelector('[data-reading-announcer]');
      if (current) current.textContent = text;
    }, 30);
  }

  function syncJumpLatest() {
    var thread = document.querySelector('.thread');
    var button = document.querySelector('[data-jump-latest]');
    if (!thread || !button) return;
    var chatId = currentMainChatId();
    var label;
    var countSpan = button.querySelector('[data-jump-latest-count]');
    if (chatIsClosedNow() && readingLocks[String(chatId)]) delete readingLocks[String(chatId)];
    var lock = chatIsClosedNow() ? null : readingLockForChat(chatId);
    if (lock) {
      var info = reconcileReadingLock(thread, lock);
      if (!lock.ids.length && !lock.unreadAnchor) {
        delete readingLocks[String(chatId)];
        lock = null;
      } else if (lock.unreadAnchor && !lock.ids.length) {
        button.classList.remove('is-unread-pill');
        if (countSpan) countSpan.hidden = true;
        if (button.getAttribute('aria-label') !== 'Jump to latest') button.setAttribute('aria-label', 'Jump to latest');
        if (button.getAttribute('title') !== 'Jump to latest') button.setAttribute('title', 'Jump to latest');
        button.hidden = threadAtTrueBottom(thread);
        return;
      } else if (lock.ids.length) {
        var showPill = info.count > 0;
        button.classList.toggle('is-unread-pill', showPill);
        if (countSpan) {
          countSpan.hidden = !showPill;
          countSpan.textContent = showPill ? info.count + ' new' : '';
        }
        button.hidden = !showPill;
        label = showPill
          ? 'Jump to first unread, ' + info.count + ' new message' + (info.count === 1 ? '' : 's')
          : 'Jump to latest';
        if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
        if (button.getAttribute('title') !== label) button.setAttribute('title', label);
        return;
      }
    }
    if (button.classList.contains('is-unread-pill') || (countSpan && !countSpan.hidden)) {
      button.classList.remove('is-unread-pill');
      if (countSpan) countSpan.hidden = true;
      button.setAttribute('aria-label', 'Jump to latest');
      button.setAttribute('title', 'Jump to latest');
    }
    var distance = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
    var show = distance > Math.max(thread.clientHeight, 80);
    button.hidden = !show;
  }

  function jumpToFirstUnread() {
    var thread = document.querySelector('.thread');
    var lock = currentReadingLock();
    if (!thread || !lock) return false;
    if (incomingReveal.active || incomingReveal.pending) finishIncomingRevealInstant();
    var info = reconcileReadingLock(thread, lock);
    var node = info.targetId ? readingLockNode(thread, info.targetId) : null;
    if (!node) {
      syncJumpLatest();
      return false;
    }
    var threadTop = thread.getBoundingClientRect().top;
    var nodeTop = node.getBoundingClientRect().top;
    var paddingTop = parseFloat(window.getComputedStyle(thread).paddingTop) || 0;
    var target = thread.scrollTop + (nodeTop - threadTop) - paddingTop;
    var maxScroll = Math.max(0, thread.scrollHeight - thread.clientHeight);
    target = Math.max(0, Math.min(maxScroll, target));
    if (jumpLatestReduceMotion()) {
      thread.scrollTop = target;
      markProgrammaticThreadScroll(thread, thread.scrollTop);
      lock.jumpActive = false;
      if (lock.jumpTimer) {
        window.clearTimeout(lock.jumpTimer);
        lock.jumpTimer = 0;
      }
      syncJumpLatest();
      return true;
    }
    lock.jumpActive = true;
    if (lock.jumpTimer) window.clearTimeout(lock.jumpTimer);
    lock.jumpTimer = window.setTimeout(function () {
      lock.jumpTimer = 0;
      if (readingLocks[lock.chatId] !== lock) return;
      lock.jumpActive = false;
      syncJumpLatest();
    }, 700);
    thread.scrollTo({ top: target, behavior: 'smooth' });
    return true;
  }

  function noteReadingLockScroll(thread) {
    var chatId = currentMainChatId();
    var lock = readingLockForChat(chatId);
    if (!lock || !thread || chatIsClosedNow()) return;
    if (isProgrammaticThreadScroll(thread)) return;
    reconcileReadingLock(thread, lock);
    if (lock.jumpActive) return;
    if (threadAtTrueBottom(thread)) {
      delete readingLocks[String(chatId)];
      if (unreadDividerChatId && unreadDividerChatId === String(chatId)) clearUnreadDivider();
    }
  }

  function setupJumpLatest() {
    var thread = document.querySelector('.thread');
    var button = document.querySelector('[data-jump-latest]');
    if (!thread || !button) return;
    if (!thread._relayJumpBound) {
      thread._relayJumpBound = true;
      thread.addEventListener(
        'scroll',
        function () {
          noteReadingLockScroll(thread);
          if (unreadDividerChatId && currentMainChatId() === unreadDividerChatId && threadAtTrueBottom(thread)) clearUnreadDivider();
          syncJumpLatest();
        },
        { passive: true },
      );
      button.addEventListener('click', function () {
        var lock = currentReadingLock();
        if (lock && lock.ids.length) {
          jumpToFirstUnread();
          return;
        }
        if (unreadDividerChatId && currentMainChatId() === unreadDividerChatId) clearUnreadDivider();
        if (jumpLatestReduceMotion()) thread.scrollTop = thread.scrollHeight;
        else thread.scrollTo({ top: thread.scrollHeight, behavior: 'smooth' });
        button.hidden = true;
      });
    }
    window.requestAnimationFrame(syncJumpLatest);
  }

  function base64UrlToUint8Array(value) {
    var padding = '='.repeat((4 - (value.length % 4)) % 4);
    var base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = window.atob(base64);
    var output = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
    return output;
  }

  function setupStarterCollapse() {
    var thread = document.querySelector('.app > .main .thread');
    var saved = null;
    if (thread) {
      saved = {
        top: thread.scrollTop,
        nearBottom: thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80,
      };
    }
    document.querySelectorAll('[data-starter]').forEach(function (card) {
      var body = card.querySelector('[data-starter-body]');
      var toggle = card.querySelector('[data-starter-toggle]');
      if (!body || !toggle) return;
      var width = thread ? thread.clientWidth : card.clientWidth;
      var lineHeight = window.getComputedStyle(body).lineHeight;
      var wasCollapsed = card.classList.contains('is-collapsed');
      var cache = card._relayStarterCollapse;
      if (cache && cache.width === width && cache.lineHeight === lineHeight && cache.wasCollapsed === wasCollapsed) {
        var expectedCollapsed = cache.overflows ? wasCollapsed : false;
        var expectedText = cache.overflows && !wasCollapsed ? 'See less' : 'See more';
        var expectedAria = cache.overflows && !wasCollapsed ? 'true' : 'false';
        var classOk = card.classList.contains('is-collapsed') === expectedCollapsed;
        var toggleOk =
          toggle.hidden === !cache.overflows &&
          toggle.textContent === expectedText &&
          toggle.getAttribute('aria-expanded') === expectedAria;
        if (classOk && toggleOk) return;
      }
      card.classList.add('is-collapsed');
      var overflows = body.scrollHeight > body.clientHeight + 1;
      card._relayStarterCollapse = { width: width, lineHeight: lineHeight, wasCollapsed: wasCollapsed, overflows: overflows };
      if (!overflows) {
        card.classList.remove('is-collapsed');
        toggle.hidden = true;
        toggle.textContent = 'See more';
        toggle.setAttribute('aria-expanded', 'false');
        return;
      }
      toggle.hidden = false;
      if (wasCollapsed) {
        toggle.textContent = 'See more';
        toggle.setAttribute('aria-expanded', 'false');
      } else {
        card.classList.remove('is-collapsed');
        toggle.textContent = 'See less';
        toggle.setAttribute('aria-expanded', 'true');
      }
    });
    if (saved && thread && thread.isConnected) {
      if (saved.nearBottom) thread.scrollTop = thread.scrollHeight;
      else thread.scrollTop = saved.top;
    }
  }

  function setupMessageCollapse() {
    var collapseThread = document.querySelector('.app > .main .thread');
    var lockActive = Boolean(collapseThread && readingLockForChat(currentMainChatId()) && !chatIsClosedNow());
    var saved = null;
    if (collapseThread) {
      saved = {
        top: collapseThread.scrollTop,
        nearBottom: collapseThread.scrollHeight - collapseThread.scrollTop - collapseThread.clientHeight < 80,
      };
    }
    document.querySelectorAll('.msg[data-collapsible]').forEach(function (message) {
      var body = message.querySelector('.msg-body');
      var toggle = message.querySelector('[data-msg-toggle]');
      if (!body || !toggle) return;
      var key = message.getAttribute('data-message-id') || '';
      var thread = message.closest('.thread');
      var threadMessages = thread ? thread.querySelectorAll('.msg[data-message-id]') : null;
      var isLatest = Boolean(threadMessages && threadMessages.length && threadMessages[threadMessages.length - 1] === message);
      var wasExpanded = Boolean(key && expandedMessageIds[key]);
      var wasCollapsed = Boolean(key && collapsedMessageIds[key]);
      var wasOpen = lockActive && message.classList.contains('is-expanded');
      var shouldExpand = wasExpanded || (wasOpen && !wasCollapsed) || (isLatest && !wasCollapsed);
      var width = thread ? thread.clientWidth : message.clientWidth;
      var lineHeight = window.getComputedStyle(body).lineHeight;
      var cache = message._relayCollapse;
      if (cache && cache.width === width && cache.lineHeight === lineHeight && cache.isLatest === isLatest && cache.shouldExpand === shouldExpand) {
        var expectedExpanded = cache.overflows && shouldExpand;
        var expectedCollapsed = cache.overflows && !shouldExpand;
        var classOk =
          message.classList.contains('is-expanded') === expectedExpanded &&
          message.classList.contains('is-collapsed') === expectedCollapsed &&
          message.classList.contains('is-collapsible') === cache.overflows;
        var toggleOk = cache.overflows
          ? !toggle.hidden &&
            toggle.textContent === (shouldExpand ? 'See less' : 'See more') &&
            toggle.getAttribute('aria-expanded') === (shouldExpand ? 'true' : 'false')
          : toggle.hidden && toggle.textContent === 'See more' && toggle.getAttribute('aria-expanded') === 'false';
        if (classOk && toggleOk) return;
      }
      message.classList.remove('is-expanded');
      message.classList.add('is-collapsible', 'is-collapsed');
      var overflows = body.scrollHeight > body.clientHeight + 1;
      message._relayCollapse = {
        width: width,
        lineHeight: lineHeight,
        isLatest: isLatest,
        shouldExpand: shouldExpand,
        overflows: overflows,
      };
      if (!overflows) {
        message.classList.remove('is-collapsible', 'is-collapsed');
        toggle.hidden = true;
        toggle.textContent = 'See more';
        toggle.setAttribute('aria-expanded', 'false');
        return;
      }
      toggle.hidden = false;
      if (shouldExpand) {
        message.classList.remove('is-collapsed');
        message.classList.add('is-expanded');
        toggle.textContent = 'See less';
        toggle.setAttribute('aria-expanded', 'true');
      } else {
        toggle.textContent = 'See more';
        toggle.setAttribute('aria-expanded', 'false');
      }
    });
    if (saved && collapseThread && collapseThread.isConnected && !incomingReveal.pending && !incomingReveal.active && !readingLockForChat(currentMainChatId())) {
      if (saved.nearBottom) collapseThread.scrollTop = collapseThread.scrollHeight;
      else collapseThread.scrollTop = saved.top;
    }
    if (messageCollapseBound) return;
    messageCollapseBound = true;
    document.addEventListener('click', function (event) {
      var starterToggle = event.target && event.target.closest ? event.target.closest('[data-starter-toggle]') : null;
      if (starterToggle) {
        var card = starterToggle.closest('[data-starter]');
        if (card) {
          var expand = card.classList.contains('is-collapsed');
          card.classList.toggle('is-collapsed', !expand);
          starterToggle.textContent = expand ? 'See less' : 'See more';
          starterToggle.setAttribute('aria-expanded', expand ? 'true' : 'false');
        }
        return;
      }
      var button = event.target && event.target.closest ? event.target.closest('[data-msg-toggle]') : null;
      if (!button || button.hidden) return;
      var message = button.closest('.msg[data-collapsible]');
      if (!message) return;
      event.preventDefault();
      var key = message.getAttribute('data-message-id') || '';
      var expand = !message.classList.contains('is-expanded');
      if (expand) {
        if (key) {
          expandedMessageIds[key] = true;
          delete collapsedMessageIds[key];
          saveExpandedMessageIds();
          saveCollapsedMessageIds();
        }
        message.classList.remove('is-collapsed');
        message.classList.add('is-expanded');
        button.textContent = 'See less';
        button.setAttribute('aria-expanded', 'true');
      } else {
        if (key) {
          delete expandedMessageIds[key];
          collapsedMessageIds[key] = true;
          saveExpandedMessageIds();
          saveCollapsedMessageIds();
        }
        message.classList.remove('is-expanded');
        message.classList.add('is-collapsed');
        button.textContent = 'See more';
        button.setAttribute('aria-expanded', 'false');
      }
    });
    window.addEventListener('resize', function () {
      if (messageCollapseResizeTimer) window.clearTimeout(messageCollapseResizeTimer);
      messageCollapseResizeTimer = window.setTimeout(function () {
        messageCollapseResizeTimer = null;
        setupMessageCollapse();
        setupStarterCollapse();
      }, 120);
    });
  }

  function setupAdminAccessPreview() {
    document.querySelectorAll('[data-admin-user-form]').forEach(function (form) {
      if (form._relayAdminPreviewBound) return;
      form._relayAdminPreviewBound = true;
      var card = form.closest('li');
      var box = card && card.querySelector('[data-admin-access-summary]');
      if (!box) return;
      var plan = form.querySelector('[name="plan"]');
      var storage = form.querySelector('[name="storage_mb"]');
      var harness = form.querySelector('[name="harness_access"]');
      var managed = form.querySelector('[name="managed_access"]');
      if (!plan || !storage || !harness || !managed) return;
      var title = box.querySelector('[data-admin-summary-title]');
      var unsaved = box.querySelector('[data-admin-unsaved]');
      var labels = {
        storage: box.querySelector('[data-summary-storage]'),
        harness: box.querySelector('[data-summary-harness]'),
        model: box.querySelector('[data-summary-model]'),
        own: box.querySelector('[data-summary-own]'),
        ceiling: box.querySelector('[data-summary-ceiling]'),
      };
      function values() {
        return { plan: plan.value, storage: storage.value.trim(), harness: harness.value, managed: managed.value };
      }
      var initial = values();
      function num(name, fallback) {
        var value = Number(form.getAttribute(name));
        return Number.isFinite(value) && value > 0 ? value : fallback;
      }
      function planLabel(value) {
        return value === 'max' ? 'Relay Max' : value === 'pro' ? 'Relay Pro' : 'Free';
      }
      function planTokens(value) {
        if (value === 'max') return num('data-max-tokens', 20000000);
        if (value === 'pro') return num('data-pro-tokens', 5000000);
        return num('data-trial-tokens', 2000000);
      }
      function tokens(value) {
        return Number(value || 0).toLocaleString('en-US');
      }
      function render() {
        var v = values();
        var modelReady = form.getAttribute('data-model-ready') === '1';
        var trialActive = form.getAttribute('data-trial-active') === '1';
        var trialEnded = form.getAttribute('data-trial-ended') === '1';
        var grandfathered = form.getAttribute('data-own-grandfathered') === '1';
        var storageText = v.storage && Number(v.storage) > 0
          ? Number(v.storage) + ' MB (custom)'
          : (v.plan === 'free' ? '25 MB (plan default)' : '1 GB (plan default)');
        var harnessText;
        if (v.harness === 'block') harnessText = 'Off — set by admin';
        else if (v.harness === 'allow') harnessText = 'On — set by admin';
        else if (v.managed === 'allow') harnessText = 'On — set by admin';
        else if (v.plan === 'pro' || v.plan === 'max') harnessText = 'On — included with ' + planLabel(v.plan);
        else if (trialActive) harnessText = 'On — trial';
        else if (trialEnded) harnessText = 'Off — trial ended';
        else harnessText = 'Off — not in plan';
        var modelText;
        if (!modelReady) modelText = 'Off — Default model is off';
        else if (v.harness === 'block') modelText = 'Off — Harness is off';
        else if (v.managed === 'block') modelText = 'Off — set by admin';
        else if (v.managed === 'allow') modelText = 'On — set by admin (' + tokens(planTokens(v.plan === 'free' ? 'free' : v.plan)) + ' tokens/month)';
        else if (v.plan === 'pro' || v.plan === 'max') modelText = 'On — ' + planLabel(v.plan) + ' (' + tokens(planTokens(v.plan)) + ' tokens/month)';
        else if (trialActive) modelText = 'On — trial (' + tokens(planTokens('free')) + ' tokens)';
        else if (trialEnded) modelText = 'Off — trial ended';
        else modelText = 'Off — not in plan';
        var ownText = v.plan === 'max' ? 'On — Relay Max' : grandfathered ? 'On — grandfathered' : 'Off';
        labels.storage.textContent = 'Storage: ' + storageText;
        labels.harness.textContent = 'Harness: ' + harnessText;
        labels.model.textContent = 'Default model: ' + modelText;
        if (labels.own) labels.own.textContent = 'Own model key: ' + ownText;
        labels.ceiling.textContent = 'Allowance: ' + form.getAttribute('data-ceiling');
        var dirty = v.plan !== initial.plan || v.storage !== initial.storage || v.harness !== initial.harness || v.managed !== initial.managed;
        title.textContent = dirty ? 'Current access (preview)' : 'Current access';
        unsaved.hidden = !dirty;
      }
      [plan, storage, harness, managed].forEach(function (control) {
        control.addEventListener('change', render);
        control.addEventListener('input', render);
      });
      render();
    });
  }

  function setupHarnessProviderMode() {
    document.querySelectorAll('[data-harness-provider-mode]').forEach(function (select) {
      if (select._relayHarnessModeBound) return;
      select._relayHarnessModeBound = true;
      var form = select.closest('form');
      var fields = form && form.querySelector('[data-harness-byok-fields]');
      if (!fields) return;
      var budget = form.querySelector('[data-harness-byok-budget]');
      var budgetInput = budget && budget.querySelector('[name="token_budget"]');
      var managedBudget = form.querySelector('[data-harness-managed-budget]');
      function sync() {
        var managed = select.value === 'managed';
        fields.hidden = managed;
        fields.querySelectorAll('input, textarea, select').forEach(function (input) {
          input.disabled = managed;
        });
        if (budget) budget.hidden = managed;
        if (budgetInput) budgetInput.disabled = managed;
        if (managedBudget) managedBudget.hidden = !managed;
      }
      select.addEventListener('change', sync);
      sync();
    });
  }

  function setupQuickSettings() {
    var card = document.querySelector('[data-quick-settings]');
    if (!card || card._relayQuickSettingsBound) return;
    card._relayQuickSettingsBound = true;
    var select = card.querySelector('[data-quick-agent-select]');
    var preview = card.querySelector('[data-quick-preview]');
    var warning = card.querySelector('[data-quick-agent-warning]');
    if (!select || !preview) return;
    var update = function () {
      var option = select.options[select.selectedIndex];
      var name = select.value && option ? option.textContent.trim() : '';
      preview.textContent = name
        ? 'New quick chats start with ' + name + '.'
        : 'Choose an active agent to start creating quick chats.';
      if (warning && name) warning.hidden = true;
    };
    select.addEventListener('change', update);
  }

  var notificationRepairPromise = null;
  var notificationResumeBound = false;
  var notificationResyncTimer = null;
  var notificationLastDiagnostic = '';
  var PUSH_DEVICE_KEY = 'relay-push-device';
  var PUSH_WORKER_DB = 'relay-push';
  var PUSH_WORKER_STORE = 'config';
  var NOTIFICATIONS_EXPLANATION =
    'Relay skips chats you are viewing.';
  var NOTIFICATIONS_HINT_ALLOW =
    'Notifications are on for your account, but this device needs permission. Turn the switch on and allow notifications here. If you recently added Relay to your Home Screen again, turn them on for this install too.';
  var NOTIFICATIONS_HINT_ON = 'Notifications are on for this device.';
  var NOTIFICATIONS_HINT_ACCOUNT_OFF =
    'Notifications are off for your account. Turn the switch on here to enable them on this device.';
  var NOTIFICATIONS_HINT_DEVICE_OFF =
    'Notifications are off on this device. Account notifications are still on for your other devices.';
  var NOTIFICATIONS_HINT_ON_ERROR =
    'Could not turn on notifications for this device. Check the browser\'s notification permission and your connection, then try again.';
  var NOTIFICATIONS_HINT_CHECK_ERROR =
    'Notifications are on for your account, but this device could not connect. Check the browser\'s notification permission and your connection, then try again.';

  function pushDeviceId() {
    try {
      var stored = window.localStorage.getItem(PUSH_DEVICE_KEY);
      if (stored && /^[A-Za-z0-9_-]{6,80}$/.test(stored)) return stored;
      var created = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      window.localStorage.setItem(PUSH_DEVICE_KEY, created);
      return created;
    } catch (error) {
      return '';
    }
  }

  function openPushWorkerDb() {
    return new Promise(function (resolve) {
      try {
        if (!window.indexedDB) return resolve(null);
        var request = window.indexedDB.open(PUSH_WORKER_DB, 1);
        request.onupgradeneeded = function () {
          if (!request.result.objectStoreNames.contains(PUSH_WORKER_STORE)) {
            request.result.createObjectStore(PUSH_WORKER_STORE);
          }
        };
        request.onsuccess = function () {
          resolve(request.result);
        };
        request.onerror = function () {
          resolve(null);
        };
      } catch (error) {
        resolve(null);
      }
    });
  }

  function savePushWorkerConfig(config, deviceId) {
    return openPushWorkerDb().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(PUSH_WORKER_STORE, 'readwrite');
          tx.objectStore(PUSH_WORKER_STORE).put(
            {
              enabled: true,
              vapidKey: (config && config.vapidKey) || '',
              csrf: (config && config.csrf) || '',
              deviceId: deviceId || '',
            },
            'config',
          );
          tx.oncomplete = function () {
            db.close();
            resolve();
          };
          tx.onerror = function () {
            db.close();
            resolve();
          };
        } catch (error) {
          db.close();
          resolve();
        }
      });
    });
  }

  function clearPushWorkerConfig() {
    return openPushWorkerDb().then(function (db) {
      if (!db) return;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(PUSH_WORKER_STORE, 'readwrite');
          tx.objectStore(PUSH_WORKER_STORE).delete('config');
          tx.oncomplete = function () {
            db.close();
            resolve();
          };
          tx.onerror = function () {
            db.close();
            resolve();
          };
        } catch (error) {
          db.close();
          resolve();
        }
      });
    });
  }

  function notificationEnvironment() {
    var ua = String(navigator.userAgent || '');
    var isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var standalone =
      window.navigator.standalone === true ||
      Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    return { iosNeedsHomeScreen: isIos && !standalone, standalone: standalone };
  }

  function notificationPageConfig() {
    var app = document.querySelector('.app[data-notifications-account-enabled]');
    if (app) {
      return {
        csrf: app.getAttribute('data-csrf') || '',
        vapidKey: app.getAttribute('data-vapid-public-key') || '',
        swUrl: app.getAttribute('data-sw-url') || '/sw.js',
        accountEnabled: app.getAttribute('data-notifications-account-enabled') === '1',
      };
    }
    var card = document.querySelector('[data-notifications]');
    if (!card) return null;
    return {
      csrf: card.getAttribute('data-csrf') || '',
      vapidKey: card.getAttribute('data-vapid-public-key') || '',
      swUrl: card.getAttribute('data-sw-url') || '/sw.js',
      accountEnabled: card.getAttribute('data-account-enabled') === '1',
    };
  }

  function notificationPushSupported(config) {
    return Boolean(
      config &&
        config.vapidKey &&
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window,
    );
  }

  function postNotificationState(config, body) {
    return fetch('/settings/notifications', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(
        Object.assign({ csrf: (config && config.csrf) || '', device_id: pushDeviceId() }, body),
      ),
    }).then(function (response) {
      if (!response.ok) throw new Error('notifications request failed');
      return response.json();
    });
  }

  function reportNotificationState(config, state, hasSubscription) {
    if (!config || state === 'checking') return;
    var env = notificationEnvironment();
    var permission = 'unknown';
    try {
      permission = window.Notification ? Notification.permission : 'unknown';
    } catch (error) {
      permission = 'unknown';
    }
    var key = [state, permission, env.standalone ? '1' : '0', hasSubscription ? '1' : '0', config.accountEnabled ? '1' : '0'].join('|');
    if (key === notificationLastDiagnostic) return;
    notificationLastDiagnostic = key;
    try {
      fetch('/settings/notifications/diagnostics', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          csrf: config.csrf || '',
          device_id: pushDeviceId(),
          state: state,
          permission: permission,
          standalone: Boolean(env.standalone),
          has_subscription: Boolean(hasSubscription),
        }),
      }).catch(function () {
        /* diagnostics are best effort */
      });
    } catch (error) {
      /* diagnostics are best effort */
    }
  }

  function subscriptionPayload(subscription) {
    var json = subscription && subscription.toJSON ? subscription.toJSON() : {};
    var endpoint = json.endpoint || '';
    var p256dh = (json.keys && json.keys.p256dh) || '';
    var auth = (json.keys && json.keys.auth) || '';
    if (!endpoint || !p256dh || !auth) throw new Error('missing subscription keys');
    return { endpoint: endpoint, p256dh: p256dh, auth: auth };
  }

  function syncSubscriptionToServer(config, subscription) {
    var payload = subscriptionPayload(subscription);
    return postNotificationState(config, {
      enabled: true,
      subscription: { endpoint: payload.endpoint, keys: { p256dh: payload.p256dh, auth: payload.auth } },
    });
  }

  async function subscribeThisDevice(config) {
    var registration = await navigator.serviceWorker.register(config.swUrl || '/sw.js', { scope: '/', updateViaCache: 'none' });
    await navigator.serviceWorker.ready;
    var subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(config.vapidKey),
      });
    }
    await syncSubscriptionToServer(config, subscription);
    await savePushWorkerConfig(config, pushDeviceId());
    return subscription;
  }

  function repairNotificationSubscription(config) {
    if (notificationRepairPromise) return notificationRepairPromise;
    if (
      !config ||
      !notificationPushSupported(config) ||
      notificationEnvironment().iosNeedsHomeScreen ||
      !config.accountEnabled ||
      Notification.permission !== 'granted'
    ) {
      notificationRepairPromise = Promise.resolve(null);
      return notificationRepairPromise;
    }
    savePushWorkerConfig(config, pushDeviceId());
    notificationRepairPromise = navigator.serviceWorker
      .getRegistration()
      .then(function (registration) {
        return registration ? registration.pushManager.getSubscription() : null;
      })
      .then(function (subscription) {
        if (subscription) {
          return syncSubscriptionToServer(config, subscription).then(function () {
            return { ok: true, repaired: false, subscription: subscription };
          });
        }
        return subscribeThisDevice(config).then(function (created) {
          return { ok: true, repaired: true, subscription: created };
        });
      })
      .catch(function () {
        return { ok: false, repaired: false };
      });
    return notificationRepairPromise;
  }

  function setupNotificationRepairOnLoad() {
    var config = notificationPageConfig();
    if (config && config.accountEnabled) repairNotificationSubscription(config);
    if (notificationResumeBound) return;
    notificationResumeBound = true;
    function resync() {
      var current = notificationPageConfig();
      if (!current) return;
      notificationRepairPromise = null;
      if (current.accountEnabled) repairNotificationSubscription(current);
      try {
        document.dispatchEvent(new CustomEvent('relay-notifications-resync'));
      } catch (error) {
        /* ignore custom event failures */
      }
    }
    function scheduleResync() {
      if (notificationResyncTimer) return;
      notificationResyncTimer = window.setTimeout(function () {
        notificationResyncTimer = null;
        resync();
      }, 150);
    }
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) scheduleResync();
    });
    window.addEventListener('focus', scheduleResync);
    window.addEventListener('pageshow', scheduleResync);
    window.addEventListener('online', scheduleResync);
  }

  function setupNotifications() {
    var card = document.querySelector('[data-notifications]');
    if (!card) return;
    if (card._relayNotificationsBound) return;
    card._relayNotificationsBound = true;
    var toggle = card.querySelector('[data-notifications-toggle]');
    var hint = card.querySelector('[data-notifications-hint]');
    var accountStatus = card.querySelector('[data-notifications-account-status]');
    var deviceStatus = card.querySelector('[data-notifications-device-status]');
    var retryButton = card.querySelector('[data-notifications-retry]');
    if (!toggle || !hint) return;
    var config = {
      csrf: card.getAttribute('data-csrf') || '',
      vapidKey: card.getAttribute('data-vapid-public-key') || '',
      swUrl: card.getAttribute('data-sw-url') || '/sw.js',
      accountEnabled: card.getAttribute('data-account-enabled') === '1',
    };
    var iosNeedsHomeScreen = notificationEnvironment().iosNeedsHomeScreen;
    var hasPush = notificationPushSupported(config);
    var accountEnabled = config.accountEnabled;
    var bound = false;

    function setHint(line) {
      hint.textContent = line ? line + ' ' + NOTIFICATIONS_EXPLANATION : NOTIFICATIONS_EXPLANATION;
    }

    function showDeniedSteps() {
      hint.textContent =
        'Notifications are blocked for this site. To re-enable, open your browser’s site settings for Relay, allow notifications, then reload this page.';
    }

    function setAccountEnabled(value) {
      accountEnabled = Boolean(value);
      config.accountEnabled = accountEnabled;
      card.setAttribute('data-account-enabled', accountEnabled ? '1' : '0');
      var app = document.querySelector('.app[data-notifications-account-enabled]');
      if (app) app.setAttribute('data-notifications-account-enabled', accountEnabled ? '1' : '0');
      if (accountStatus) accountStatus.textContent = accountEnabled ? 'On' : 'Off';
    }

    function setDeviceState(state, line, options) {
      var opts = options || {};
      card.setAttribute('data-device-state', state);
      if (state === 'checking') card.setAttribute('aria-busy', 'true');
      else card.removeAttribute('aria-busy');
      toggle.checked = state === 'on';
      toggle.disabled = state === 'checking' || state === 'needs-home-screen' || state === 'unsupported';
      if (deviceStatus) {
        deviceStatus.textContent =
          state === 'checking'
            ? 'Checking…'
            : state === 'on'
              ? 'On'
              : state === 'off'
                ? 'Off'
                : state === 'needs-permission'
                  ? 'Needs permission'
                  : state === 'blocked'
                    ? 'Blocked'
                    : state === 'repair-failed'
                      ? 'Needs retry'
                      : state === 'needs-home-screen'
                        ? 'Needs Home Screen'
                        : state === 'unsupported'
                          ? 'Not supported'
                          : state;
      }
      if (retryButton) retryButton.hidden = !opts.retry;
      if (typeof line === 'string' && line) setHint(line);
      reportNotificationState(config, state, state === 'on');
    }

    async function disableThisDevice() {
      var endpoint = '';
      var registration = null;
      try {
        registration = await navigator.serviceWorker.getRegistration();
        if (registration) {
          var subscription = await registration.pushManager.getSubscription();
          if (subscription) endpoint = subscription.endpoint || '';
        }
      } catch (error) {
        /* treat as no local subscription; the server only removes this endpoint */
      }
      var result = await postNotificationState(config, { enabled: false, endpoint: endpoint });
      if (registration) {
        try {
          var active = await registration.pushManager.getSubscription();
          if (active) await active.unsubscribe();
        } catch (error) {
          /* the server row for this endpoint is already removed */
        }
      }
      await clearPushWorkerConfig();
      return result;
    }

    async function resolveDeviceState() {
      if (iosNeedsHomeScreen) {
        setDeviceState('needs-home-screen');
        hint.textContent =
          'On iPhone and iPad, add Relay to your Home Screen and open it from there to get notifications. Needs iOS 16.4 or newer.';
        return;
      }
      if (!hasPush) {
        setDeviceState('unsupported');
        hint.textContent =
          'This browser cannot receive Relay notifications. Use iOS 16.4 or newer from the Home Screen, or a current Android or desktop browser.';
        return;
      }
      if (Notification.permission === 'denied') {
        setDeviceState('blocked');
        showDeniedSteps();
        return;
      }
      if (Notification.permission === 'default') {
        if (accountEnabled) setDeviceState('needs-permission', NOTIFICATIONS_HINT_ALLOW);
        else setDeviceState('off', NOTIFICATIONS_HINT_ACCOUNT_OFF);
        return;
      }
      if (!accountEnabled) {
        setDeviceState('off', NOTIFICATIONS_HINT_ACCOUNT_OFF);
        return;
      }
      setDeviceState('checking');
      var result = await repairNotificationSubscription(config);
      if (!document.body.contains(card)) return;
      if (result && result.ok) {
        setDeviceState('on', NOTIFICATIONS_HINT_ON);
      } else {
        setDeviceState('repair-failed', null, { retry: true });
        hint.textContent = NOTIFICATIONS_HINT_CHECK_ERROR;
      }
    }

    function retryDeviceConnection() {
      notificationRepairPromise = null;
      setDeviceState('checking', 'Checking this device’s notification status…');
      resolveDeviceState();
    }

    if (retryButton) retryButton.addEventListener('click', retryDeviceConnection);

    function onNotificationResync() {
      if (!document.body.contains(card)) {
        document.removeEventListener('relay-notifications-resync', onNotificationResync);
        return;
      }
      if (bound) return;
      resolveDeviceState();
    }
    document.addEventListener('relay-notifications-resync', onNotificationResync);

    toggle.addEventListener('change', async function () {
      if (bound) return;
      if (toggle.checked) {
        bound = true;
        toggle.disabled = true;
        try {
          var permission = Notification.permission;
          if (permission === 'default') permission = await Notification.requestPermission();
          if (permission !== 'granted') {
            if (permission === 'denied') {
              setDeviceState('blocked');
              showDeniedSteps();
            } else if (accountEnabled) setDeviceState('needs-permission', NOTIFICATIONS_HINT_ALLOW);
            else setDeviceState('off', NOTIFICATIONS_HINT_ACCOUNT_OFF);
            return;
          }
          setDeviceState('checking');
          await subscribeThisDevice(config);
          setAccountEnabled(true);
          setDeviceState('on', NOTIFICATIONS_HINT_ON);
        } catch (error) {
          setDeviceState('repair-failed', null, { retry: true });
          hint.textContent = NOTIFICATIONS_HINT_ON_ERROR;
        } finally {
          bound = false;
          toggle.disabled = card.getAttribute('data-device-state') === 'checking' || card.getAttribute('data-device-state') === 'blocked' ? false : toggle.disabled;
        }
      } else {
        bound = true;
        toggle.disabled = true;
        try {
          var result = await disableThisDevice();
          var nextAccount = typeof result.accountEnabled === 'boolean' ? result.accountEnabled : Boolean(result.enabled);
          setAccountEnabled(nextAccount);
          setDeviceState('off');
          hint.textContent = nextAccount ? NOTIFICATIONS_HINT_DEVICE_OFF : NOTIFICATIONS_HINT_ACCOUNT_OFF;
        } catch (error) {
          setDeviceState('on');
          hint.textContent = 'Notifications could not be turned off. Try again.';
        } finally {
          bound = false;
          toggle.disabled = false;
        }
      }
    });

    if (!accountEnabled) setAccountEnabled(false);
    resolveDeviceState();
  }

  function revealCreatedKey() {
    var card = document.querySelector('[data-created-key]');
    if (!card || card._relayRevealed) return;
    card._relayRevealed = true;
    if (typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
    }
  }

  function initAppDom() {
    document.querySelectorAll('.composer-input, .topic-input').forEach(setupComposer);
    setupChatTabs();
    setupSharedMenu();
    setupQuickChatSession();
    setupFilter();
    setupPaste();
    setupAgentPicker();
    setupStarterOptions();
    setupTextSize();
    setupTheme();
    setupCopy();
    setupHarnessProviderMode();
    setupAdminAccessPreview();
    setupQuickSettings();
    setupDeleteConfirm();
    setupInvite();
    setupNewChatGroupChooser();
    setupNewGroupMenu();
    setupChatRename();
    setupKeyRename();
    setupParticipantRails();
    setupParticipantSelectAll();
    setupChatOptions();
    setupSharedMenu();
    setupQuickChatSession();
    setupChatGroups();
    setupChatSelection();
    setupRetention();
    setupMessageRetention();
    setupShortenChat();
    setupMessageCollapse();
    setupStarterCollapse();
    setupSearch();
    setupSearchLanding();
    setupAttachmentInputs();
    observeAttachmentThumbs(document);
    setupJumpLatest();
    setupAgentStrip();
    setupStatusMore();
    setupSendKeepsKeyboard();
    setupOptimisticSend();
    setupNotifications();
    setupMobileNavPill();
    setupTopScrollZone();
    syncSidebarUi();
    syncShareSheet();
    syncPresence();
    syncUnreadHighlights();
    syncReplyBar();
    syncThinkingDom();
    syncRetainedThinkingDom();
    if (typeof window.relayLocalizeTimes === 'function') window.relayLocalizeTimes();
    if (!chatThreadEl()) updateChatComposerOpen(false);
    setupComposerOverlay();
    schedulePendingSendReconcile(0);
    applyNotificationEntryFallback();
    revealCreatedKey();
    syncActiveChatPresence(false);
  }

  function initSidebarDom() {
    setupChatTabs();
    setupSharedMenu();
    setupQuickChatSession();
    setupFilter();
    setupTextSize();
    setupCopy();
    setupDeleteConfirm();
    setupInvite();
    setupNewGroupMenu();
    setupChatRename();
    setupChatGroups();
    setupChatSelection();
    setupRetention();
    setupMessageRetention();
    setupShortenChat();
    setupSearch();
    setupAgentStrip();
    setupStatusMore();
    setupMobileNavPill();
    syncSidebarUi();
    syncPresence();
    syncTabUnreadDots();
    if (typeof window.relayLocalizeTimes === 'function') window.relayLocalizeTimes();
  }

  function initMainDom() {
    document.querySelectorAll('.composer-input, .topic-input').forEach(setupComposer);
    setupPaste();
    setupAgentPicker();
    setupStarterOptions();
    setupTextSize();
    setupCopy();
    setupDeleteConfirm();
    setupKeyRename();
    setupParticipantRails();
    setupParticipantSelectAll();
    setupChatOptions();
    setupSharedMenu();
    setupQuickChatSession();
    setupMessageCollapse();
    setupStarterCollapse();
    setupAttachmentInputs();
    observeAttachmentThumbs(document);
    setupJumpLatest();
    setupSendKeepsKeyboard();
    setupOptimisticSend();
    syncShareSheet();
    syncPresence();
    syncUnreadHighlights();
    syncReplyBar();
    syncThinkingDom();
    syncRetainedThinkingDom();
    syncMobileNavPill();
    if (typeof window.relayLocalizeTimes === 'function') window.relayLocalizeTimes();
    setupTopScrollZone();
    setupComposerOverlay();
    schedulePendingSendReconcile(0);
    revealCreatedKey();
    syncActiveChatPresence(false);
  }

  function loadPaneCache() {
    lastSidebarRawHtml = null;
    document.querySelectorAll('template[data-relay-pane]').forEach(function (tpl) {
      var key = tpl.getAttribute('data-relay-pane');
      if (!key) return;
      paneCache[key] = {
        html: tpl.innerHTML,
        view: tpl.getAttribute('data-view') || '',
      };
    });
    var holder = document.querySelector('.pane-cache');
    if (holder) holder.remove();
    var currentMain = document.querySelector('.app > .main[data-chat-id]');
    var currentMatch = /^\/chats\/(\d+)$/.exec(location.pathname);
    if (currentMain && currentMatch && currentMain.querySelector('.thread-shell') && !paneCache['chat-' + currentMatch[1]]) {
      paneCache['chat-' + currentMatch[1]] = { html: currentMain.outerHTML, view: 'view-thread' };
    }
  }

  function prefetchTabOrder() {
    if (activeChatTab === 'closed' || activeChatTab === 'shared') return [activeChatTab, 'chats'];
    if (activeChatTab === 'docs') return ['docs', 'chats'];
    return ['chats', 'docs'];
  }

  function prefetchAllowed() {
    var connection = navigator.connection;
    if (!connection) return true;
    if (connection.saveData) return false;
    return !/(^|-)2g$/.test(String(connection.effectiveType || ''));
  }

  function invalidateChatPaneCache() {
    panePrefetch.generation += 1;
    panePrefetch.queue = [];
    Object.keys(paneCache).forEach(function (key) {
      if (/^chat-\d+$/.test(key)) delete paneCache[key];
    });
    Object.keys(panePrefetch.failed).forEach(function (id) {
      delete panePrefetch.failed[id];
    });
    Object.keys(panePrefetch.staleInFlight).forEach(function (id) {
      delete panePrefetch.staleInFlight[id];
    });
  }

  function prunePaneCache() {
    var sidebar = document.querySelector('.app > .sidebar');
    if (!sidebar) return;
    var present = {};
    Array.prototype.forEach.call(sidebar.querySelectorAll('.chat-row-shell[data-chat-id]'), function (shell) {
      var id = shell.getAttribute('data-chat-id');
      if (id) present[id] = true;
    });
    Object.keys(paneCache).forEach(function (key) {
      var match = /^chat-(\d+)$/.exec(key);
      if (match && !present[match[1]]) delete paneCache[key];
    });
  }

  function rebuildPanePrefetchQueue() {
    var seen = {};
    var nextQueue = [];
    prefetchTabOrder().forEach(function (tab) {
      var panel = document.querySelector('.app > .sidebar [data-chat-panel="' + tab + '"] .chat-list');
      if (!panel) return;
      Array.prototype.forEach.call(panel.querySelectorAll('.chat-row-shell[data-chat-id]'), function (shell) {
        var id = shell.getAttribute('data-chat-id') || '';
        if (!/^\d+$/.test(id) || seen[id]) return;
        seen[id] = true;
        if (paneCache['chat-' + id] || panePrefetch.inFlight[id] || panePrefetch.failed[id]) return;
        nextQueue.push(id);
      });
    });
    panePrefetch.queue = nextQueue;
  }

  function fetchChatPanePrefetch(id) {
    var generation = panePrefetch.generation;
    panePrefetch.inFlight[id] = true;
    panePrefetch.active += 1;
    fetch('/chats/' + encodeURIComponent(id) + '/pane', {
      credentials: 'same-origin',
      headers: { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID },
    })
      .then(function (response) {
        if (!response.ok) throw new Error('pane prefetch failed');
        return response.text();
      })
      .then(function (html) {
        if (generation !== panePrefetch.generation) return;
        if (paneCache['chat-' + id]) return;
        var trimmed = String(html || '').trim();
        if (
          !/^<main\b/.test(trimmed) ||
          trimmed.indexOf('data-chat-id="' + id + '"') === -1 ||
          trimmed.indexOf('thread-shell') === -1
        ) {
          panePrefetch.failed[id] = true;
          return;
        }
        paneCache['chat-' + id] = { html: trimmed, view: 'view-thread' };
        if (panePrefetch.staleInFlight[id]) {
          paneCache['chat-' + id].stale = true;
          delete panePrefetch.staleInFlight[id];
        }
      })
      .catch(function () {
        if (generation !== panePrefetch.generation) return;
        delete panePrefetch.staleInFlight[id];
        panePrefetch.failed[id] = true;
      })
      .then(function () {
        delete panePrefetch.inFlight[id];
        panePrefetch.active -= 1;
        if (generation !== panePrefetch.generation) {
          rebuildPanePrefetchQueue();
        }
        if (panePrefetch.queue.length) schedulePanePrefetch(120);
      });
  }

  function pumpPanePrefetch() {
    while (panePrefetch.active < PANE_PREFETCH_CONCURRENCY && panePrefetch.queue.length > 0) {
      var id = panePrefetch.queue.shift();
      if (paneCache['chat-' + id] || panePrefetch.inFlight[id] || panePrefetch.failed[id]) continue;
      fetchChatPanePrefetch(id);
    }
  }

  function schedulePanePrefetch(delay) {
    if (!relayAppReady || !document.querySelector('.app') || !prefetchAllowed()) return;
    if (panePrefetch.timer) window.clearTimeout(panePrefetch.timer);
    if (panePrefetch.idle && window.cancelIdleCallback) {
      window.cancelIdleCallback(panePrefetch.idle);
      panePrefetch.idle = null;
    }
    panePrefetch.timer = window.setTimeout(function () {
      panePrefetch.timer = null;
      if (!relayAppReady || !document.querySelector('.app')) return;
      prunePaneCache();
      rebuildPanePrefetchQueue();
      if (!panePrefetch.queue.length || panePrefetch.active > 0) return;
      if (window.requestIdleCallback) {
        panePrefetch.idle = window.requestIdleCallback(
          function () {
            panePrefetch.idle = null;
            pumpPanePrefetch();
          },
          { timeout: 800 },
        );
      } else {
        pumpPanePrefetch();
      }
    }, delay || 0);
  }

  function cancelChatSyncIndicator() {
    chatSyncState.pendingChatId = null;
    chatSyncState.pendingIncoming = false;
    chatSyncState.pendingIncomingImmediate = false;
    chatSyncState.token += 1;
    if (chatSyncState.timer) {
      window.clearTimeout(chatSyncState.timer);
      chatSyncState.timer = null;
    }
    var attempt = chatSyncState.attempt;
    chatSyncState.attempt = null;
    if (attempt) finishAppLoading(attempt.loadingToken);
    if (attempt && attempt.indicator && attempt.indicator.isConnected) {
      if (attempt.incoming) setThreadIncomingState(attempt.indicator, 'hidden');
      else attempt.indicator.hidden = true;
    }
  }

  function threadIncomingEl(chatId) {
    var main = document.querySelector('.app > .main[data-chat-id]');
    if (!main) return null;
    if (chatId && main.getAttribute('data-chat-id') !== String(chatId)) return null;
    return main.querySelector('.thread-shell > .thread > [data-thread-incoming]');
  }

  function setThreadIncomingState(node, state) {
    if (!node) return;
    var spinner = node.querySelector('[data-incoming-spinner]');
    var text = node.querySelector('[data-incoming-text]');
    var retry = node.querySelector('[data-incoming-retry]');
    if (state === 'loading') {
      node.hidden = false;
      node.removeAttribute('data-incoming-error');
      if (spinner) spinner.hidden = false;
      if (text) text.textContent = 'Loading newer messages…';
      if (retry) retry.hidden = true;
    } else if (state === 'error') {
      node.hidden = false;
      node.setAttribute('data-incoming-error', '');
      if (spinner) spinner.hidden = true;
      if (text) text.textContent = "Couldn't load newer messages.";
      if (retry) retry.hidden = false;
    } else {
      node.hidden = true;
      node.removeAttribute('data-incoming-error');
      if (spinner) spinner.hidden = false;
      if (text) text.textContent = 'Loading newer messages…';
      if (retry) retry.hidden = true;
    }
  }

  function revealThreadIncoming(attempt) {
    if (!attempt || chatSyncState.attempt !== attempt || attempt.token !== chatSyncState.token) return;
    if (location.pathname !== '/chats/' + attempt.chatId) return;
    var main = document.querySelector('.app > .main');
    if (!main || main.getAttribute('data-chat-id') !== attempt.chatId) return;
    var row = threadIncomingEl(attempt.chatId);
    if (!row) return;
    var thread = main.querySelector('.thread');
    var wasAtBottom = Boolean(thread && (threadScrollState.atBottom || threadNearBottom(thread)));
    setThreadIncomingState(row, 'loading');
    attempt.indicator = row;
    if (thread && wasAtBottom) {
      thread.scrollTop = thread.scrollHeight;
      threadScrollState.atBottom = true;
      syncJumpLatest();
    }
  }

  function startThreadIncomingIndicator(chatId, immediate) {
    if (chatSyncState.attempt) finishAppLoading(chatSyncState.attempt.loadingToken);
    if (chatSyncState.timer) {
      window.clearTimeout(chatSyncState.timer);
      chatSyncState.timer = null;
    }
    chatSyncState.token += 1;
    var row = threadIncomingEl(chatId);
    if (!row) return startChatSyncIndicator(chatId);
    row.setAttribute('data-incoming-chat', String(chatId));
    var attempt = { chatId: String(chatId), token: chatSyncState.token, indicator: null, incoming: true };
    chatSyncState.attempt = attempt;
    if (immediate) {
      revealThreadIncoming(attempt);
    } else {
      setThreadIncomingState(row, 'hidden');
      chatSyncState.timer = window.setTimeout(function () {
        chatSyncState.timer = null;
        revealThreadIncoming(attempt);
      }, SYNC_INDICATOR_DELAY_MS);
    }
    return attempt;
  }

  function retryThreadIncoming(button) {
    var row = button.closest ? button.closest('[data-thread-incoming]') : null;
    var main = row ? row.closest('.main[data-chat-id]') : null;
    var chatId = main ? main.getAttribute('data-chat-id') : '';
    if (!row || !chatId || location.pathname !== '/chats/' + chatId) return false;
    setThreadIncomingState(row, 'loading');
    chatSyncState.pendingChatId = chatId;
    chatSyncState.pendingIncoming = true;
    chatSyncState.pendingIncomingImmediate = true;
    runLiveRefresh(true);
    return true;
  }

  function appLoadingLineEl() {
    return document.querySelector('[data-app-loading-line]');
  }

  function setAppLoadingVisible(visible) {
    var node = appLoadingLineEl();
    if (!node) return;
    appLoadingState.visible = Boolean(visible);
    node.hidden = !visible;
    if (visible) {
      var text = node.querySelector('[data-app-loading-text]');
      if (text) text.textContent = 'Updating…';
    }
  }

  function hasActiveAppLoading() {
    for (var key in appLoadingState.active) {
      if (Object.prototype.hasOwnProperty.call(appLoadingState.active, key)) return true;
    }
    return false;
  }

  function startAppLoading(opts) {
    opts = opts || {};
    var token = 'loading-' + (++appLoadingState.seq);
    appLoadingState.active[token] = true;
    if (opts.immediate) {
      if (appLoadingState.timer) {
        window.clearTimeout(appLoadingState.timer);
        appLoadingState.timer = null;
      }
      setAppLoadingVisible(true);
    } else if (!appLoadingState.visible && !appLoadingState.timer) {
      appLoadingState.timer = window.setTimeout(function () {
        appLoadingState.timer = null;
        if (hasActiveAppLoading()) setAppLoadingVisible(true);
      }, SYNC_INDICATOR_DELAY_MS);
    }
    return token;
  }

  function finishAppLoading(token) {
    if (!token) return;
    delete appLoadingState.active[token];
    if (hasActiveAppLoading()) return;
    if (appLoadingState.timer) {
      window.clearTimeout(appLoadingState.timer);
      appLoadingState.timer = null;
    }
    if (appLoadingState.visible) setAppLoadingVisible(false);
  }

  function ensureSidebarSyncPopover() {
    var existing = document.querySelector('[data-sidebar-sync-popover]');
    if (existing) return existing;
    var backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop sidebar-sync-backdrop';
    backdrop.setAttribute('data-sidebar-sync-popover', '');
    backdrop.hidden = true;
    backdrop.innerHTML =
      '<div class="modal-card sidebar-sync-popover" role="alertdialog" aria-modal="true" aria-labelledby="sidebar-sync-title" aria-describedby="sidebar-sync-desc">' +
        '<div class="sidebar-sync-popover-head">' +
          '<span class="sidebar-sync-popover-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 4.6 3.2 17.1A1.8 1.8 0 0 0 4.8 19.8h14.4a1.8 1.8 0 0 0 1.6-2.7L13.7 4.6a1.95 1.95 0 0 0-3.4 0Z"/><path d="M12 9v4.3"/><circle cx="12" cy="16.5" r=".9" fill="currentColor" stroke="none"/></svg></span>' +
          '<div>' +
            '<h2 id="sidebar-sync-title">Connection problem</h2>' +
            '<p id="sidebar-sync-desc">Relay can\'t connect right now. Messages may not send until the connection is back.</p>' +
          '</div>' +
        '</div>' +
        '<div class="modal-actions">' +
          '<button type="button" class="pill pill-quiet" data-sidebar-sync-dismiss>Dismiss</button>' +
          '<button type="button" class="pill pill-primary" data-sidebar-sync-retry>Try again</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(backdrop);
    backdrop.addEventListener('click', function (event) {
      if (event.target === backdrop) {
        event.preventDefault();
        dismissSidebarSyncPopover(true);
        return;
      }
      var dismiss = event.target && event.target.closest ? event.target.closest('[data-sidebar-sync-dismiss]') : null;
      if (dismiss) {
        event.preventDefault();
        dismissSidebarSyncPopover(true);
      }
    });
    backdrop.addEventListener('keydown', function (event) {
      if (backdrop.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismissSidebarSyncPopover(true);
        return;
      }
      if (event.key !== 'Tab') return;
      var buttons = Array.prototype.slice.call(backdrop.querySelectorAll('button:not([disabled]):not([hidden])'));
      if (!buttons.length) return;
      var first = buttons[0];
      var last = buttons[buttons.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    return backdrop;
  }

  function sidebarSyncPopoverOpen() {
    var backdrop = document.querySelector('[data-sidebar-sync-popover]');
    return Boolean(backdrop && !backdrop.hidden);
  }

  function openSidebarSyncPopover() {
    if (!document.querySelector('.app > .sidebar')) return false;
    var backdrop = ensureSidebarSyncPopover();
    if (!backdrop || !backdrop.hidden) return false;
    backdrop._relayTrigger = document.activeElement;
    backdrop.hidden = false;
    document.body.classList.add('modal-open');
    var retry = backdrop.querySelector('[data-sidebar-sync-retry]');
    if (retry) {
      try {
        retry.focus({ preventScroll: true });
      } catch (error) {
        retry.focus();
      }
    }
    return true;
  }

  function closeSidebarSyncPopover(restoreFocus) {
    var backdrop = document.querySelector('[data-sidebar-sync-popover]');
    if (!backdrop || backdrop.hidden) return false;
    var trigger = backdrop._relayTrigger;
    backdrop._relayTrigger = null;
    backdrop.hidden = true;
    var otherOpen = Array.prototype.slice.call(document.querySelectorAll('.modal-backdrop')).some(function (node) {
      return node !== backdrop && !node.hidden && node.getClientRects().length > 0;
    });
    if (!otherOpen) document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && document.body.contains(trigger) && typeof trigger.focus === 'function') {
      try {
        trigger.focus({ preventScroll: true });
      } catch (error) {
        /* trigger is gone */
      }
    }
    return true;
  }

  function sidebarSyncPillEl() {
    return document.querySelector('[data-sidebar-sync-pill]');
  }

  function sidebarSyncPillLabel() {
    return navigator.onLine === false ? 'Offline — Try again' : 'Connection problem — Try again';
  }

  function ensureSidebarSyncPill() {
    var existing = sidebarSyncPillEl();
    if (existing) return existing;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'pill pill-primary sidebar-sync-pill';
    button.setAttribute('data-sidebar-sync-pill', '');
    button.setAttribute('data-busy-label', 'Connecting…');
    button.hidden = true;
    button.textContent = sidebarSyncPillLabel();
    button.addEventListener('click', function (event) {
      event.preventDefault();
      retrySidebarSync(button);
    });
    document.body.appendChild(button);
    return button;
  }

  function showSidebarSyncPill(busy) {
    var button = ensureSidebarSyncPill();
    button.hidden = false;
    if (busy) {
      button.disabled = true;
      markButtonBusy(button);
    } else {
      clearButtonBusy(button);
      button.disabled = false;
      button.textContent = sidebarSyncPillLabel();
    }
  }

  function hideSidebarSyncPill() {
    var button = sidebarSyncPillEl();
    if (!button) return;
    clearButtonBusy(button);
    button.disabled = false;
    button.hidden = true;
    button.textContent = sidebarSyncPillLabel();
  }

  function updateSidebarSyncPillLabel() {
    var button = sidebarSyncPillEl();
    if (!button || button.hidden || button._relayBusyTarget) return;
    button.textContent = sidebarSyncPillLabel();
  }

  function noteSidebarSyncFailure() {
    if (!document.querySelector('.app > .sidebar')) return;
    if (!sidebarSyncState.outage) {
      sidebarSyncState.outage = true;
      sidebarSyncState.collapsed = false;
      if (openSidebarSyncPopover()) {
        hideSidebarSyncPill();
        return;
      }
      sidebarSyncState.collapsed = true;
      showSidebarSyncPill(false);
      return;
    }
    if (sidebarSyncPopoverOpen()) return;
    sidebarSyncState.collapsed = true;
    showSidebarSyncPill(false);
  }

  function clearSidebarSyncOutage() {
    sidebarSyncState.outage = false;
    sidebarSyncState.collapsed = false;
    closeSidebarSyncPopover(false);
    hideSidebarSyncPill();
  }

  function dismissSidebarSyncPopover(restoreFocus) {
    var closed = closeSidebarSyncPopover(restoreFocus);
    if (!closed) return false;
    if (sidebarSyncState.outage) {
      sidebarSyncState.collapsed = true;
      showSidebarSyncPill(false);
    }
    resumePendingLiveRefresh();
    return true;
  }

  function startSidebarSyncIndicator(immediate) {
    if (sidebarSyncState.attempt) finishAppLoading(sidebarSyncState.attempt.loadingToken);
    if (sidebarSyncState.failed && !sidebarSyncPopoverOpen()) {
      sidebarSyncState.failed = false;
    }
    if (immediate) sidebarSyncState.failed = false;
    sidebarSyncState.token += 1;
    var attempt = { token: sidebarSyncState.token, loadingToken: '' };
    if (immediate || !sidebarSyncState.failed) {
      attempt.loadingToken = startAppLoading({ immediate: Boolean(immediate) });
    }
    sidebarSyncState.attempt = attempt;
    return attempt;
  }

  function finishSidebarSyncIndicator(attempt, ok) {
    if (!attempt || attempt.token !== sidebarSyncState.token) return;
    if (sidebarSyncState.attempt === attempt) sidebarSyncState.attempt = null;
    finishAppLoading(attempt.loadingToken);
    sidebarSyncState.failed = !ok;
    if (ok) clearSidebarSyncOutage();
    else noteSidebarSyncFailure();
  }

  function cancelSidebarSyncIndicator(attempt) {
    if (attempt && attempt.token !== sidebarSyncState.token) return;
    finishAppLoading(attempt && attempt.loadingToken);
    if (sidebarSyncState.attempt) finishAppLoading(sidebarSyncState.attempt.loadingToken);
    sidebarSyncState.attempt = null;
    sidebarSyncState.token += 1;
    sidebarSyncState.failed = false;
    closeSidebarSyncPopover(false);
    if (sidebarSyncState.outage) {
      sidebarSyncState.collapsed = true;
      showSidebarSyncPill(false);
    }
  }

  function resetSidebarSyncIndicator() {
    if (sidebarSyncState.attempt) finishAppLoading(sidebarSyncState.attempt.loadingToken);
    sidebarSyncState.attempt = null;
    if (sidebarSyncState.abort) {
      try {
        sidebarSyncState.abort.abort();
      } catch (error) {
        /* already aborted */
      }
      sidebarSyncState.abort = null;
    }
    sidebarSyncState.token += 1;
    sidebarSyncState.failed = false;
    sidebarSyncState.immediate = false;
    closeSidebarSyncPopover(false);
    if (sidebarSyncState.outage) {
      sidebarSyncState.collapsed = true;
      showSidebarSyncPill(false);
    }
  }

  function retrySidebarSync(button) {
    if (isUpdatePending()) return false;
    if (activeFormSubmission() || document.querySelector('[data-optimistic-message]')) {
      liveState.pending = true;
      return false;
    }
    if (sidebarSyncState.outage) {
      sidebarSyncState.collapsed = true;
      closeSidebarSyncPopover(false);
      showSidebarSyncPill(true);
    } else {
      closeSidebarSyncPopover(false);
    }
    sidebarSyncState.failed = false;
    sidebarSyncState.immediate = true;
    if (resumeRefreshTimer) {
      window.clearTimeout(resumeRefreshTimer);
      resumeRefreshTimer = null;
    }
    if (liveState.timer) {
      window.clearTimeout(liveState.timer);
      liveState.timer = null;
    }
    if (sidebarSyncState.abort) {
      try {
        sidebarSyncState.abort.abort();
      } catch (error) {
        /* already aborted */
      }
      sidebarSyncState.abort = null;
    }
    if (liveState.loading) {
      requestSeq += 1;
      liveState.loading = false;
    }
    liveState.pending = false;
    runLiveRefresh(true);
    return true;
  }

  function startChatSyncIndicator(chatId) {
    if (chatSyncState.timer) {
      window.clearTimeout(chatSyncState.timer);
      chatSyncState.timer = null;
    }
    if (chatSyncState.attempt) finishAppLoading(chatSyncState.attempt.loadingToken);
    chatSyncState.token += 1;
    var attempt = { chatId: String(chatId), token: chatSyncState.token, loadingToken: startAppLoading(), indicator: null };
    chatSyncState.attempt = attempt;
    return attempt;
  }

  function finishChatSyncIndicator(attempt, ok = true) {
    if (!attempt) return;
    if (chatSyncState.timer && chatSyncState.attempt === attempt) {
      window.clearTimeout(chatSyncState.timer);
      chatSyncState.timer = null;
    }
    finishAppLoading(attempt.loadingToken);
    if (attempt.incoming) {
      var row = attempt.indicator && attempt.indicator.isConnected ? attempt.indicator : threadIncomingEl(attempt.chatId);
      if (row) setThreadIncomingState(row, ok ? 'hidden' : 'error');
    } else if (attempt.indicator && attempt.indicator.isConnected) {
      attempt.indicator.hidden = true;
    }
    attempt.indicator = null;
    if (chatSyncState.attempt === attempt) chatSyncState.attempt = null;
  }

  function finishLoading(seq) {
    if (seq !== undefined && seq !== requestSeq) return;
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

  function captureSidebarScroll(sidebar) {
    if (!sidebar) return null;
    var lists = Array.prototype.slice.call(sidebar.querySelectorAll('.chat-list')).map(function (list) {
      return list.scrollTop;
    });
    return { top: sidebar.scrollTop, lists: lists };
  }

  function restoreSidebarScroll(sidebar, saved) {
    if (!sidebar || !saved) return;
    var lists = sidebar.querySelectorAll('.chat-list');
    for (var i = 0; i < lists.length && i < saved.lists.length; i += 1) {
      lists[i].scrollTop = saved.lists[i];
    }
    sidebar.scrollTop = saved.top;
  }

  function rememberPaneFromDoc(doc, finalUrl) {
    if (!doc || !finalUrl) return;
    var match = /^\/chats\/(\d+)$/.exec(finalUrl.pathname);
    if (!match) return;
    if (finalUrl.search && !/^\?doc=\d+$/.test(finalUrl.search)) return;
    var main = doc.querySelector('.app > .main');
    if (main && main.querySelector('.thread-shell')) {
      paneCache['chat-' + match[1]] = { html: main.outerHTML, view: 'view-thread' };
    }
  }

  function updateSidebarSelection(chatId, path) {
    var sidebar = document.querySelector('.app > .sidebar');
    if (!sidebar) return;
    sidebar.querySelectorAll('.chat-row.is-selected, .chat-row-shell.is-selected').forEach(function (node) {
      node.classList.remove('is-selected');
    });
    if (chatId) {
      var shell = sidebar.querySelector('.chat-row-shell[data-chat-id="' + chatId + '"]');
      if (shell) {
        shell.classList.add('is-selected');
        shell.classList.remove('has-unread');
        var row = shell.querySelector('.chat-row');
        if (row) row.classList.add('is-selected');
        var unread = shell.querySelector('.chat-unread');
        if (unread) unread.remove();
      }
    }
    sidebar.querySelectorAll('input[name="return_to"]').forEach(function (input) {
      input.value = path;
    });
    document.querySelectorAll('.modal-backdrop input[name="return_to"]').forEach(function (input) {
      input.value = path;
    });
    syncTabUnreadDots(sidebar);
  }

  function syncComposerForm(oldForm, newForm) {
    ['csrf', 'client_token'].forEach(function (name) {
      var oldInput = oldForm.querySelector('input[name="' + name + '"]');
      var newInput = newForm.querySelector('input[name="' + name + '"]');
      if (oldInput && newInput) oldInput.value = newInput.value;
    });
    var oldToken = oldForm.querySelector('[data-attach-token]');
    var newToken = newForm.querySelector('[data-attach-token]');
    if (oldToken && newToken && (!oldToken.value || newToken.value)) oldToken.value = newToken.value;
    var action = newForm.getAttribute('action');
    if (action) oldForm.setAttribute('action', action);
    var oldPicker = oldForm.querySelector('[data-mention-picker]');
    var newPicker = newForm.querySelector('[data-mention-picker]');
    if (!oldPicker && newPicker) {
      var importedPicker = document.importNode(newPicker, true);
      oldForm.appendChild(importedPicker);
      bindMentionPickerOptions(importedPicker);
      oldForm._relayMention = null;
    } else if (oldPicker && !newPicker) {
      oldPicker.innerHTML = '';
      oldPicker.hidden = true;
      oldForm._relayMention = null;
      var noPickerField = oldForm.querySelector('.composer-input');
      if (noPickerField) noPickerField.removeAttribute('aria-activedescendant');
    } else if (oldPicker && newPicker && oldPicker.innerHTML !== newPicker.innerHTML) {
      oldPicker.innerHTML = newPicker.innerHTML;
      oldPicker.hidden = true;
      oldForm._relayMention = null;
      var changedField = oldForm.querySelector('.composer-input');
      if (changedField) changedField.removeAttribute('aria-activedescendant');
    }
  }

  function resetComposerAttachmentUi(form) {
    if (!form) return;
    form._relayStagedFile = null;
    var tokenInput = form.querySelector('[data-attach-token]');
    if (tokenInput) tokenInput.value = '';
    var thread = document.querySelector('.thread');
    if (thread) {
      var status = thread.querySelector(':scope > [data-attach-status]');
      if (status) {
        status.hidden = true;
        status.removeAttribute('data-optimistic-hidden');
        status.removeAttribute('data-attach-preview-kind');
      }
      var error = thread.querySelector(':scope > [data-attach-error]');
      if (error) {
        error.hidden = true;
        error.textContent = '';
      }
      thread.classList.remove('has-pending-attachment');
      var progress = thread.querySelector('[data-attach-progress]');
      if (progress) progress.hidden = true;
      var bar = thread.querySelector('[data-attach-progress-bar]');
      if (bar) bar.style.width = '0%';
    }
    form.querySelectorAll('.attach-input').forEach(function (input) {
      input.value = '';
    });
    form.querySelectorAll('.attach-toggle').forEach(function (label) {
      label.classList.remove('has-file');
    });
  }

  function syncPasteForm(oldPaste, newPaste) {
    var oldWho = oldPaste.querySelector('.paste-who');
    var newWho = newPaste.querySelector('.paste-who');
    if (oldWho && newWho) oldWho.replaceWith(document.importNode(newWho, true));
    ['csrf', 'client_token'].forEach(function (name) {
      var oldInput = oldPaste.querySelector('input[name="' + name + '"]');
      var newInput = newPaste.querySelector('input[name="' + name + '"]');
      if (oldInput && newInput) oldInput.value = newInput.value;
    });
    var action = newPaste.getAttribute('action');
    if (action) oldPaste.setAttribute('action', action);
  }

  function patchThreadMain(oldMain, newMain, finalUrl, opts) {
    oldMain.className = newMain.className;
    if (newMain.getAttribute('data-chat-id')) oldMain.setAttribute('data-chat-id', newMain.getAttribute('data-chat-id'));
    var oldHead = oldMain.querySelector(':scope > .pane-head');
    var newHead = newMain.querySelector(':scope > .pane-head');
    if (oldHead && newHead) oldHead.replaceWith(document.importNode(newHead, true));
    var oldShell = oldMain.querySelector(':scope > .thread-shell');
    var newShell = newMain.querySelector(':scope > .thread-shell');
    var newHasComposer = Boolean(newMain.querySelector(':scope > .composer > .composer-row'));
    var oldThreadEl = oldShell ? oldShell.querySelector(':scope > .thread') : null;
    var oldPendingNodes = oldThreadEl
      ? Array.prototype.slice.call(oldThreadEl.querySelectorAll(':scope > [data-attach-status], :scope > [data-attach-error]'))
      : [];
    var oldHadPendingClass = Boolean(oldThreadEl && oldThreadEl.classList.contains('has-pending-attachment'));
    if (oldShell && newShell) oldShell.replaceWith(document.importNode(newShell, true));
    adoptSendGlidesInThread(oldMain.querySelector('.thread'));
    if (newHasComposer && oldPendingNodes.length) {
      var newThreadEl = oldMain.querySelector('.thread');
      if (newThreadEl) {
        var newPendingNodes = newThreadEl.querySelectorAll(':scope > [data-attach-status], :scope > [data-attach-error]');
        for (var p = 0; p < oldPendingNodes.length && p < newPendingNodes.length; p += 1) {
          newPendingNodes[p].replaceWith(oldPendingNodes[p]);
        }
        if (oldHadPendingClass) newThreadEl.classList.add('has-pending-attachment');
      }
    }
    patchThreadFooter(oldMain, oldMain.querySelector(':scope > .composer'), newMain.querySelector(':scope > .composer'), opts);
  }

  function patchThreadFooter(oldMain, oldFooter, newFooter, opts) {
    opts = opts || {};
    if (!oldFooter || !newFooter) {
      if (oldFooter && !newFooter) oldFooter.remove();
      if (newFooter && !oldFooter) oldMain.appendChild(document.importNode(newFooter, true));
      return;
    }
    oldFooter.className = newFooter.className;
    var oldComposer = oldFooter.querySelector(':scope > .composer-row');
    var newComposer = newFooter.querySelector(':scope > .composer-row');
    var oldPaste = oldFooter.querySelector(':scope > .paste-form');
    var newPaste = newFooter.querySelector(':scope > .paste-form');
    var keepComposer = Boolean(oldComposer && newComposer);
    var keepPaste = Boolean(oldPaste && newPaste && (opts.keepPaste || !oldPaste.hidden));
    Array.prototype.slice.call(oldFooter.children).forEach(function (child) {
      if (keepComposer && child === oldComposer) return;
      if (keepPaste && child === oldPaste) return;
      oldFooter.removeChild(child);
    });
    var preservedFirst = keepComposer ? oldComposer : keepPaste ? oldPaste : null;
    Array.prototype.slice.call(newFooter.children).forEach(function (child) {
      if (child === newComposer) {
        if (keepComposer) {
          syncComposerForm(oldComposer, newComposer);
          return;
        }
        var importedComposer = document.importNode(child, true);
        if (keepPaste && oldPaste.parentNode === oldFooter) oldFooter.insertBefore(importedComposer, oldPaste);
        else oldFooter.appendChild(importedComposer);
        return;
      }
      if (child === newPaste) {
        if (keepPaste) {
          syncPasteForm(oldPaste, newPaste);
          oldPaste.hidden = false;
          return;
        }
        oldFooter.appendChild(document.importNode(child, true));
        return;
      }
      var imported = document.importNode(child, true);
      if (preservedFirst && preservedFirst.parentNode === oldFooter) oldFooter.insertBefore(imported, preservedFirst);
      else oldFooter.appendChild(imported);
    });
    if (keepPaste) {
      oldPaste.hidden = false;
      var composerRow = oldFooter.querySelector(':scope > .composer-row');
      if (composerRow) composerRow.hidden = true;
      var toggle = oldMain.querySelector('[data-action="toggle-paste"]');
      if (toggle) toggle.setAttribute('aria-expanded', 'true');
    }
  }

  function finishMainScroll(main, href, opts) {
    var thread = main ? main.querySelector('.thread') : null;
    if (!thread) {
      syncJumpLatest();
      return;
    }
    var chatId = currentMainChatId();
    var hadLock = Boolean(readingLockForChat(chatId));
    var target = scrollToTargetMessage(href);
    var anchored = false;
    if (target || hadLock) skipUnreadOpening(chatId);
    else anchored = positionUnreadOpening(thread, chatId);
    if (!target && !anchored && (!opts || opts.scrollBottom !== false)) {
      thread.scrollTop = thread.scrollHeight;
    }
    if (hadLock) restoreReadingLockPosition(thread);
    syncThreadScrollState();
    syncJumpLatest();
  }

  function appChromeKey(node) {
    if (!node || !node.classList) return '';
    if (node.classList.contains('drawer-backdrop')) return 'drawer-backdrop';
    if (node.classList.contains('sidebar-reveal')) return 'sidebar-reveal';
    if (node.classList.contains('share-sheet-backdrop')) return 'share-sheet-backdrop';
    var modalAttrs = [
      'data-share-delete-modal',
      'data-end-chat-modal',
      'data-shortcuts-modal',
      'data-group-picker-modal',
      'data-invite-modal',
      'data-unpin-retention-modal',
      'data-shorten-modal',
      'data-update-modal',
      'data-attachment-preview-modal',
    ];
    for (var i = 0; i < modalAttrs.length; i += 1) {
      if (node.hasAttribute(modalAttrs[i])) return modalAttrs[i];
    }
    if (node.classList.contains('modal-backdrop')) return 'modal-backdrop';
    return '';
  }

  function syncAppChrome(oldApp, newApp) {
    var freshByKey = new Map();
    Array.prototype.slice.call(newApp.children).forEach(function (node) {
      if (node.classList && (node.classList.contains('sidebar') || node.classList.contains('main'))) return;
      var key = appChromeKey(node);
      if (key && !freshByKey.has(key)) freshByKey.set(key, node);
    });
    Array.prototype.slice.call(oldApp.children).forEach(function (node) {
      if (node.classList && (node.classList.contains('sidebar') || node.classList.contains('main'))) return;
      var key = appChromeKey(node);
      var fresh = key ? freshByKey.get(key) : null;
      if (fresh) {
        freshByKey.delete(key);
        node.replaceWith(document.importNode(fresh, true));
      } else {
        node.remove();
      }
    });
    freshByKey.forEach(function (node) {
      oldApp.appendChild(document.importNode(node, true));
    });
  }

  function isQuickThreadPath(pathname) {
    return /^\/quick\/(?!new(?:\/|$))(?:invite\/)?[^/]+(?:\/continue)?$/.test(String(pathname || ''));
  }

  function isQuickNewDestination(pathname) {
    return /^\/quick\/(?!new(?:\/|$))[^/]+$/.test(String(pathname || ''));
  }

  function swapPage(doc, finalUrl, opts) {
    closeAttachmentPreview(false, { immediate: true });
    if (incomingReveal.active || incomingReveal.pending) finishIncomingRevealInstant();
    if (!(opts && opts.keepEditableFocus)) dismissEditableFocus();
    finishNavAnimation();
    var oldApp = document.querySelector('.app');
    var newApp = doc.querySelector('.app');
    if (!oldApp || !newApp) {
      window.location.href = finalUrl.href;
      return;
    }
    var incomingMeta = doc.querySelector('meta[name="relay-asset-version"]');
    var incomingVersion = decodeAssetVersion(incomingMeta ? incomingMeta.getAttribute('content') : '');
    if (incomingVersion && loadedAssetVersionValue() && incomingVersion !== loadedAssetVersionValue()) {
      handleServerVersion(incomingVersion);
      window.location.href = finalUrl.href;
      return;
    }
    cancelChatSyncIndicator();
    resetSidebarSyncIndicator();
    var wasDrawerOpen = drawerOpen();
    var oldFilter = document.getElementById('chat-filter');
    var filterValue = wasDrawerOpen && oldFilter ? oldFilter.value : '';
    var oldSearch = document.querySelector('[data-sidebar-search]');
    var wasSearchOpen = Boolean(oldSearch && oldSearch.classList.contains('open'));
    var oldList =
      document.querySelector('[data-chat-panel]:not([hidden]) .chat-list') ||
      document.querySelector('.chat-list');
    var drawerScroll = wasDrawerOpen && oldList ? oldList.scrollTop : 0;
    var oldMain = oldApp.querySelector(':scope > .main');
    var newMain = newApp.querySelector(':scope > .main');
    var oldThinkingChat = oldMain ? oldMain.getAttribute('data-chat-id') || '' : '';
    var newThinkingChat = newMain ? newMain.getAttribute('data-chat-id') || '' : '';
    if (oldThinkingChat !== newThinkingChat) clearThinkingState();
    var preserveThread = Boolean(
      oldMain &&
        newMain &&
        oldMain.getAttribute('data-chat-id') &&
        oldMain.getAttribute('data-chat-id') === newMain.getAttribute('data-chat-id') &&
        (/^\/chats\/\d+$/.test(finalUrl.pathname) || isQuickThreadPath(finalUrl.pathname)),
    );
    var oldMainChatId = oldMain ? oldMain.getAttribute('data-chat-id') || '' : '';
    if (oldMainChatId && (!newMain || newMain.getAttribute('data-chat-id') !== oldMainChatId)) {
      pruneUnreadAnchorOnLeave(oldMainChatId);
    }
    var oldMessageIds = null;
    if (preserveThread && oldMain) {
      oldMessageIds = {};
      oldMain.querySelectorAll('.thread .msg[data-message-id]').forEach(function (node) {
        var id = node.getAttribute('data-message-id');
        if (id) oldMessageIds[id] = true;
      });
    }
    var transfer = opts.transferFocus || null;
    var oldThread = document.querySelector('.thread');
    var oldScroll = oldThread
      ? {
          path: location.pathname,
          top: oldThread.scrollTop,
          nearBottom: oldThread.scrollHeight - oldThread.scrollTop - oldThread.clientHeight < 80,
        }
      : null;
    var threadReflowBefore = null;
    var deletedAboveThreadView = false;
    if (preserveThread && oldThread && opts && opts.threadReflow) {
      threadReflowBefore = captureThreadReflow(oldThread);
      if (opts.deletedMessageId) {
        var deletedMessageNode = oldThread.querySelector(
          ':scope > .msg[data-message-id="' + String(opts.deletedMessageId).replace(/["\\]/g, '') + '"]',
        );
        if (deletedMessageNode) {
          var deletedRect = deletedMessageNode.getBoundingClientRect();
          var oldThreadRect = oldThread.getBoundingClientRect();
          deletedAboveThreadView = deletedRect.bottom <= oldThreadRect.top + 1;
        }
      }
    }
    var keepShareSheet = shareSheetKeepOpen;
    shareSheetKeepOpen = false;
    document.body.className = doc.body.className;
    document.title = doc.title;
    shareSheetOpen = keepShareSheet;
    var partial = false;
    var transferredField = null;
    var oldSidebar = oldApp.querySelector(':scope > .sidebar');
    var newSidebar = newApp.querySelector(':scope > .sidebar');
    var sidebarScroll = captureSidebarScroll(oldSidebar);
    if (preserveThread && oldMain && newMain) {
      if (oldSidebar && newSidebar) oldSidebar.replaceWith(document.importNode(newSidebar, true));
      patchThreadMain(oldMain, newMain, finalUrl, opts);
      partial = true;
    } else if (transfer && oldMain && newMain) {
      if (oldSidebar && newSidebar) oldSidebar.replaceWith(document.importNode(newSidebar, true));
      var importedMain = document.importNode(newMain, true);
      oldMain.parentNode.insertBefore(importedMain, oldMain.nextSibling);
      transferredField = importedMain.querySelector(transfer.selector || '.composer-row .composer-input');
      if (transferredField) {
        if (transfer.value) transferredField.value = transfer.value;
        transferredField.focus({ preventScroll: true });
        try {
          if (typeof transferredField.setSelectionRange === 'function') {
            transferredField.setSelectionRange(transferredField.value.length, transferredField.value.length);
          }
        } catch (error) {
          /* not a text control */
        }
      }
      oldMain.remove();
      partial = true;
    } else {
      oldApp.replaceWith(document.importNode(newApp, true));
    }
    lastSidebarRawHtml = null;
    if (partial) {
      syncAppChrome(oldApp, newApp);
      oldApp.classList.remove('drawer-open');
      restoreSidebarScroll(document.querySelector('.app > .sidebar'), sidebarScroll);
    }
    initAppDom();
    if (transferredField) {
      grow(transferredField);
      if (transfer.value) transferredField.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (wasDrawerOpen) {
      var newFilter = document.getElementById('chat-filter');
      if (newFilter && filterValue.trim() !== '') {
        newFilter.value = filterValue;
        newFilter.dispatchEvent(new Event('input', { bubbles: true }));
      }
      openDrawer();
      if (wasSearchOpen) setSearchOverlay(true, { focus: false });
      var newList =
        document.querySelector('[data-chat-panel]:not([hidden]) .chat-list') ||
        document.querySelector('.chat-list');
      if (newList) newList.scrollTop = drawerScroll;
    }
    var newThread = document.querySelector('.thread');
    if (newThread) {
      var enteredMessages = [];
      if (oldMessageIds) {
        newThread.querySelectorAll('.msg[data-message-id]').forEach(function (node) {
          var id = node.getAttribute('data-message-id');
          if (id && !oldMessageIds[id]) enteredMessages.push(node);
        });
      }
      var sameThreadScroll = Boolean(opts.preserveScroll && oldScroll && oldScroll.path === finalUrl.pathname);
      var hasNewMessages = enteredMessages.length > 0;
      var openChatId = currentMainChatId();
      var openTargetFound = false;
      var openHadLock = false;
      var unreadAnchored = false;
      if (!preserveThread) {
        openTargetFound = scrollToTargetMessage(finalUrl.href);
        openHadLock = Boolean(readingLockForChat(openChatId));
        if (openTargetFound || openHadLock) skipUnreadOpening(openChatId);
        else unreadAnchored = positionUnreadOpening(newThread, openChatId);
      }
      if (sameThreadScroll) {
        if (oldScroll.nearBottom) {
          newThread.scrollTop = newThread.scrollHeight;
        } else if (threadReflowBefore && deletedAboveThreadView && threadReflowBefore.anchorId) {
          var deletedScrollAnchor = newThread.querySelector('.msg[data-message-id="' + threadReflowBefore.anchorId.replace(/["\\]/g, '') + '"]');
          var keepTop = newThread.scrollTop;
          if (deletedScrollAnchor) {
            var newThreadRectTop = newThread.getBoundingClientRect().top;
            var keptOffset = deletedScrollAnchor.getBoundingClientRect().top - newThreadRectTop;
            keepTop += keptOffset - threadReflowBefore.anchorOffset;
          }
          newThread.scrollTop = Math.max(0, keepTop);
        } else {
          newThread.scrollTop = oldScroll.top;
        }
        markProgrammaticThreadScroll(newThread, newThread.scrollTop);
      } else if (!openTargetFound && !unreadAnchored && (opts.scrollBottom || !opts.preserveScroll)) {
        newThread.scrollTop = newThread.scrollHeight;
        if (threadReflowBefore) markProgrammaticThreadScroll(newThread, newThread.scrollTop);
      }
      if (!sameThreadScroll && !openTargetFound) scrollToTargetMessage(finalUrl.href);
      if (threadReflowBefore && opts.threadReflow && !finalUrl.hash) {
        playThreadReflow(threadReflowBefore, newThread, { duration: THREAD_REFLOW_MS, easing: THREAD_REFLOW_EASING });
      }
      if (hasNewMessages) enteredMessages.forEach(animateEnteringMessage);
    }
    if (!preserveThread && newThread && openHadLock) restoreReadingLockPosition(newThread);
    syncJumpLatest();
    syncPresence();
    if (opts.layoutBefore) animateLayoutSnapshot(opts.layoutBefore);
    if (transfer) {
      /* focus already moved to the new composer before the old screen was removed */
    } else if (!preserveThread && !wasDrawerOpen && window.location.hash !== '#search') {
      var auto = document.querySelector('.app [autofocus]');
      if (auto) auto.focus({ preventScroll: true });
    }
    updateHistory(finalUrl, opts.history);
    applyUnreadBadgeFromDom();
  }

  function cachedChatUrl(url) {
    var match = /^\/chats\/(\d+)$/.exec(url.pathname);
    if (!match) return null;
    if (url.search && !/^\?doc=\d+$/.test(url.search)) return null;
    if (!paneCache['chat-' + match[1]]) return null;
    return match[1];
  }

  function openCachedChat(url, opts) {
    opts = opts || {};
    closeAttachmentPreview(false, { immediate: true });
    var chatId = cachedChatUrl(url);
    if (!chatId) return false;
    if (isUpdatePending()) {
      window.location.href = url.href;
      return true;
    }
    clearNavigationSkeleton();
    if (!opts.allowSamePath && location.pathname === url.pathname && location.search === url.search) return false;
    var app = document.querySelector('.app');
    if (!app) return false;
    var entry = paneCache['chat-' + chatId];
    var template = document.createElement('template');
    template.innerHTML = entry.html;
    var newMain = template.content.firstElementChild;
    if (!newMain || !newMain.classList || !newMain.classList.contains('main')) return false;
    var pendingIncoming = Boolean(entry.stale);
    cancelChatSyncIndicator();
    resetSidebarSyncIndicator();
    chatSyncState.pendingChatId = chatId;
    chatSyncState.pendingIncoming = pendingIncoming;
    chatSyncState.pendingIncomingImmediate = false;
    finishNavAnimation();
    var fromList = document.body.classList.contains('view-list');
    var animate = opts.animateScreen !== false && isPhoneViewport() && !prefersReducedMotion();
    var push = animate && fromList;
    var snapshot = push ? screenSnapshot('.sidebar', 20) : null;
    dismissEditableFocus();
    if (incomingReveal.active || incomingReveal.pending) finishIncomingRevealInstant();
    var oldMain = app.querySelector(':scope > .main');
    var oldChatId = oldMain ? oldMain.getAttribute('data-chat-id') || '' : '';
    if (oldChatId !== String(chatId)) clearThinkingState();
    if (oldChatId && oldChatId !== String(chatId)) pruneUnreadAnchorOnLeave(oldChatId);
    app.classList.remove('drawer-open');
    shareSheetOpen = false;
    document.body.className = entry.view || 'view-thread';
    if (oldMain) {
      oldMain.replaceWith(newMain);
    } else {
      var anchor = null;
      for (var i = 0; i < app.children.length; i += 1) {
        var child = app.children[i];
        if (child.classList && (child.classList.contains('modal-backdrop') || child.classList.contains('share-sheet-backdrop'))) {
          anchor = child;
          break;
        }
      }
      app.insertBefore(newMain, anchor);
    }
    document.title = 'Relay';
    updateSidebarSelection(chatId, url.pathname + url.search);
    applyUnreadBadgeFromDom();
    initMainDom();
    finishMainScroll(newMain, url.href, { scrollBottom: true });
    updateHistory(url, opts.history || 'push');
    if (snapshot) {
      mountScreenSnapshot(snapshot);
      animateScreenTransition(push, snapshot);
    }
    var targetPath = url.pathname;
    window.setTimeout(function () {
      if (location.pathname !== targetPath) return;
      if (pendingIncoming) runLiveRefresh(true);
      else scheduleLiveRefresh(0);
    }, push && !pendingIncoming ? 300 : 0);
    return true;
  }

  function startRouteLoader() {
    return startAppLoading();
  }

  function finishRouteLoader(state) {
    finishAppLoading(state);
  }

  function fetchChatPaneHtml(chatId, query) {
    return fetch('/chats/' + encodeURIComponent(String(chatId)) + '/pane' + (query || ''), {
      credentials: 'same-origin',
      headers: { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID },
    }).then(function (response) {
      if (!response.ok) throw new Error('chat pane failed');
      return response.text();
    });
  }

  async function openChatByFetch(url, opts) {
    opts = opts || {};
    var match = /^\/chats\/(\d+)$/.exec(url.pathname);
    if (!match || url.search) return false;
    var chatId = match[1];
    dismissEditableFocus();
    var seq = ++chatRouteSeq;
    cancelChatSyncIndicator();
    var loader = startRouteLoader();
    try {
      var html = (await fetchChatPaneHtml(chatId)).trim();
      if (seq !== chatRouteSeq) {
        finishRouteLoader(loader);
        return true;
      }
      if (
        !/^<main\b/.test(html) ||
        html.indexOf('data-chat-id="' + chatId + '"') === -1 ||
        html.indexOf('thread-shell') === -1
      ) {
        throw new Error('invalid pane');
      }
      paneCache['chat-' + chatId] = { html: html, view: 'view-thread' };
      finishRouteLoader(loader);
      return openCachedChat(url, Object.assign({}, opts, { history: opts.history || 'push', allowSamePath: true }));
    } catch (error) {
      finishRouteLoader(loader);
      return false;
    }
  }

  function loadEarlierMessages(link) {
    var thread = link.closest('.thread');
    var main = link.closest('.main');
    var chatId = link.getAttribute('data-chat-id') || (main && main.getAttribute('data-chat-id')) || '';
    var before = link.getAttribute('data-before') || '';
    if (!thread || !chatId || !before || link.getAttribute('aria-busy') === 'true') return;
    link.setAttribute('aria-busy', 'true');
    var originalText = link.textContent;
    link.textContent = 'Loading earlier…';
    fetch('/chats/' + encodeURIComponent(chatId) + '/messages?before=' + encodeURIComponent(before), {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-Relay-Client': CLIENT_ID },
    })
      .then(function (response) {
        if (!response.ok) throw new Error('earlier failed');
        return response.json();
      })
      .then(function (data) {
        if (!data || !data.ok || typeof data.html !== 'string') throw new Error('bad earlier response');
        if (!document.body.contains(thread) || currentMainChatId() !== chatId) return;
        var oldHeight = thread.scrollHeight;
        var oldTop = thread.scrollTop;
        var template = document.createElement('template');
        template.innerHTML = data.html;
        var anchor = thread.querySelector(':scope > .msg, :scope > .agent-start');
        var pending = thread.querySelector(':scope > [data-attach-status], :scope > [data-attach-error]');
        thread.insertBefore(template.content, anchor || pending || null);
        var button = thread.querySelector('[data-load-earlier]');
        if (button) {
          if (data.hasOlder && data.oldestId) {
            button.setAttribute('data-before', String(data.oldestId));
            button.textContent = originalText;
            button.removeAttribute('aria-busy');
          } else {
            button.remove();
          }
        }
        thread.scrollTop = oldTop + (thread.scrollHeight - oldHeight);
        initMainDom();
        syncJumpLatest();
      })
      .catch(function () {
        if (link.isConnected) {
          link.textContent = originalText;
          link.removeAttribute('aria-busy');
        }
      });
  }

  var navSkeletonNode = null;
  var navSkeletonSeq = 0;

  function skeletonKindForUrl(url) {
    var path = url.pathname;
    if (path === '/start' || path === '/chats') return 'list';
    if (path === '/new') return 'new';
    if (/^\/chats\/\d+\/settings$/.test(path)) return 'settings';
    if (/^\/chats\/\d+$/.test(path)) return 'thread';
    return 'settings';
  }

  function clearNavigationSkeleton() {
    navSkeletonSeq += 1;
    document.querySelectorAll('.app-skeleton.nav-skeleton').forEach(function (node) {
      node.remove();
    });
    navSkeletonNode = null;
  }

  function showNavigationSkeleton(url) {
    var kind = skeletonKindForUrl(url);
    var template = document.querySelector('template[data-relay-skeleton="' + kind + '"]');
    if (!template || !template.content) return null;
    var node = template.content.firstElementChild && template.content.firstElementChild.cloneNode(true);
    if (!node) return null;
    node.classList.add('nav-skeleton');
    navSkeletonSeq += 1;
    var handle = { node: node, token: navSkeletonSeq };
    if (navSkeletonNode && navSkeletonNode.isConnected) navSkeletonNode.remove();
    navSkeletonNode = node;
    document.body.appendChild(node);
    return handle;
  }

  function hideNavigationSkeleton(handle) {
    if (!handle || !handle.node || handle.token !== navSkeletonSeq) return;
    var node = handle.node;
    var finish = function () {
      if (node.isConnected) node.remove();
      if (navSkeletonNode === node) navSkeletonNode = null;
    };
    if (!node.isConnected) {
      if (navSkeletonNode === node) navSkeletonNode = null;
      return;
    }
    if (prefersReducedMotion()) {
      finish();
      return;
    }
    node.classList.add('is-leaving');
    window.setTimeout(finish, 150);
  }

  var activeNavSnapshot = null;

  function finishNavAnimation() {
    if (!activeNavSnapshot) return;
    var snapshot = activeNavSnapshot;
    activeNavSnapshot = null;
    if (snapshot.getAnimations) {
      snapshot.getAnimations().forEach(function (animation) {
        animation.cancel();
      });
    }
    snapshot.remove();
    document.body.classList.remove('nav-animating');
    var main = document.querySelector('.app > .main');
    if (main) {
      if (main.getAnimations) {
        main.getAnimations().forEach(function (animation) {
          animation.cancel();
        });
      }
      main.classList.remove('nav-incoming');
      main.style.transform = '';
    }
  }

  function screenSnapshot(selector, zIndex) {
    var source = document.querySelector(selector);
    if (!source) return null;
    var clone = source.cloneNode(true);
    clone.querySelectorAll('[id]').forEach(function (node) {
      node.removeAttribute('id');
    });
    clone.classList.add('nav-snapshot');
    if (selector === '.sidebar' && clone.querySelector('.head-actions[data-mobile-nav-pill="1"]')) clone.classList.add('nav-snapshot-pill');
    clone.removeAttribute('hidden');
    clone.removeAttribute('inert');
    clone.inert = true;
    clone.setAttribute('aria-hidden', 'true');
    clone.style.display = 'flex';
    clone.style.zIndex = String(zIndex);
    var scrolls = { lists: [], sidebar: 0, thread: 0, pane: 0 };
    if (selector === '.sidebar') {
      var sourceLists = source.querySelectorAll('.chat-list');
      for (var i = 0; i < sourceLists.length; i += 1) scrolls.lists.push(sourceLists[i].scrollTop);
      scrolls.sidebar = source.scrollTop;
    } else {
      var sourceThread = source.querySelector('.thread');
      if (sourceThread) scrolls.thread = sourceThread.scrollTop;
      var sourcePane = source.querySelector('.pane-scroll');
      if (sourcePane) scrolls.pane = sourcePane.scrollTop;
    }
    clone._relaySnapshotScrolls = scrolls;
    return clone;
  }

  function mountScreenSnapshot(snapshot) {
    if (!snapshot || snapshot.isConnected) return;
    document.body.append(snapshot);
    var scrolls = snapshot._relaySnapshotScrolls;
    if (!scrolls) return;
    if (snapshot.classList.contains('sidebar')) {
      var cloneLists = snapshot.querySelectorAll('.chat-list');
      for (var i = 0; i < cloneLists.length && i < scrolls.lists.length; i += 1) {
        cloneLists[i].scrollTop = scrolls.lists[i];
      }
      snapshot.scrollTop = scrolls.sidebar;
    } else {
      var cloneThread = snapshot.querySelector('.thread');
      if (cloneThread) cloneThread.scrollTop = scrolls.thread;
      var clonePane = snapshot.querySelector('.pane-scroll');
      if (clonePane) clonePane.scrollTop = scrolls.pane;
    }
  }

  function animateScreenTransition(push, snapshot) {
    var duration = 260;
    var easing = push
      ? 'cubic-bezier(0.22, 1, 0.36, 1)'
      : 'cubic-bezier(0.4, 0, 0.2, 1)';
    document.body.classList.add('nav-animating');
    activeNavSnapshot = snapshot;
    var animation;
    if (push) {
      var main = document.querySelector('.app > .main');
      if (!main || !main.animate) {
        finishNavAnimation();
        return;
      }
      main.classList.add('nav-incoming');
      animation = main.animate(
        [{ transform: 'translateX(100%)' }, { transform: 'none' }],
        { duration: duration, easing: easing },
      );
    } else if (snapshot && snapshot.animate) {
      animation = snapshot.animate(
        [{ transform: 'none' }, { transform: 'translateX(100%)' }],
        { duration: duration, easing: easing },
      );
    } else {
      finishNavAnimation();
      return;
    }
    var finish = function () {
      finishNavAnimation();
    };
    animation.onfinish = finish;
    animation.oncancel = finish;
  }

  async function loadPage(url, opts = {}) {
    dismissEditableFocus();
    var target = new URL(url, location.href);
    var seq = ++requestSeq;
    var response = await fetch(target.href, {
      credentials: 'same-origin',
      redirect: 'follow',
      headers: { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID },
    });
    var html = await response.text();
    if (seq !== requestSeq) return;
    if (opts.history === 'none' && target.pathname !== location.pathname) return;
    if (opts.preserveScroll && hasOpenModal()) return;
    var finalUrl = new URL(response.url || target.href, location.href);
    if (!finalUrl.hash && target.pathname === finalUrl.pathname && target.search === finalUrl.search) {
      finalUrl.hash = target.hash;
    }
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var newStylesheet = doc.querySelector('link[rel="stylesheet"][href*="/styles.css"]');
    var oldStylesheet = document.querySelector('link[rel="stylesheet"][href*="/styles.css"]');
    if (newStylesheet && oldStylesheet && newStylesheet.getAttribute('href') !== oldStylesheet.getAttribute('href')) {
      if (finalUrl.href === location.href) window.location.reload();
      else window.location.href = finalUrl.href;
      return;
    }
    if (!doc.querySelector('.app') || !document.querySelector('.app')) {
      window.location.href = finalUrl.href;
      return;
    }
    var docVersionMeta = doc.querySelector('meta[name="relay-asset-version"]');
    var docVersion = decodeAssetVersion(docVersionMeta ? docVersionMeta.getAttribute('content') : '');
    if (docVersion && loadedAssetVersionValue() && docVersion !== loadedAssetVersionValue()) {
      handleServerVersion(docVersion);
      if (finalUrl.href === location.href) window.location.reload();
      else window.location.href = finalUrl.href;
      return;
    }
    rememberPaneFromDoc(doc, finalUrl);
    var fromList = document.body.classList.contains('view-list');
    var toList = doc.body.classList.contains('view-list');
    var animate = Boolean(opts.animateScreen) && isPhoneViewport() && !prefersReducedMotion();
    var push = animate && fromList && !toList;
    var pop = animate && !fromList && toList;
    var snapshot = null;
    if (push) snapshot = screenSnapshot('.sidebar', 20);
    else if (pop) snapshot = screenSnapshot('.main', 35);
    swapPage(doc, finalUrl, opts || {});
    if (snapshot) {
      mountScreenSnapshot(snapshot);
      animateScreenTransition(push, snapshot);
    }
  }

  async function loadWithStatus(url, opts = {}) {
    finishNavAnimation();
    cancelChatSyncIndicator();
    var loadingToken = startRouteLoader();
    navigationInFlight += 1;
    cancelScheduledLiveRefresh();
    liveState.loading = true;
    var animateScreen = opts.animateScreen !== false;
    var before = requestSeq;
    var skeleton = opts.preserveScroll ? null : showNavigationSkeleton(new URL(url, location.href));
    try {
      await loadPage(url, Object.assign({}, opts, { animateScreen: animateScreen }));
    } finally {
      finishRouteLoader(loadingToken);
      hideNavigationSkeleton(skeleton);
      navigationInFlight = Math.max(0, navigationInFlight - 1);
      finishLoading(before + 1);
      if (!navigationInFlight && liveState.pending && !liveState.loading) scheduleLiveRefresh(60);
    }
  }

  function markButtonBusy(button) {
    if (!button || typeof button.getAttribute !== 'function') return;
    var label = button.getAttribute('data-busy-label');
    if (!label || button._relayBusyTarget) return;
    var targets = button.querySelectorAll('span:not(.copy-icon):not(.check-icon):not(.presence-dot)');
    var target = (targets.length && targets[targets.length - 1]) || button;
    button._relayBusyTarget = target;
    button._relayBusyOriginal = target.textContent;
    target.textContent = label;
    button.classList.add('is-busy');
    button.setAttribute('aria-busy', 'true');
  }

  function clearButtonBusy(button) {
    if (!button || !button._relayBusyTarget) return;
    button._relayBusyTarget.textContent = button._relayBusyOriginal;
    button._relayBusyTarget = null;
    button._relayBusyOriginal = null;
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
  }

  var PENDING_SEND_PREFIX = 'relay-pending-sends:';
  var pendingSendReconcileTimer = null;
  var pendingSendReconcilePromises = {};

  function freshClientToken() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch (error) {
      /* fall through to the timestamp/random token */
    }
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }

  function formClientToken(form) {
    var input = form ? form.querySelector('input[name="client_token"]') : null;
    return input ? input.value : '';
  }

  function ensureFormClientToken(form) {
    var input = form ? form.querySelector('input[name="client_token"]') : null;
    if (!input) {
      input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'client_token';
      form.appendChild(input);
    }
    if (!input.value) input.value = freshClientToken();
    return input;
  }

  function sendKindForForm(form) {
    if (!form || !form.classList) return '';
    if (form.classList.contains('composer-row')) return 'message';
    if (form.classList.contains('paste-form')) return 'paste';
    if (form.classList.contains('new-chat-form')) return 'chat';
    return '';
  }

  function pendingSendStorageKey() {
    var sidebar = document.querySelector('.app > .sidebar') || document.querySelector('.sidebar');
    var ownerId = sidebar ? sidebar.getAttribute('data-owner-id') || '' : '';
    return PENDING_SEND_PREFIX + (ownerId || 'default');
  }

  function readPendingSends() {
    try {
      var raw = window.localStorage.getItem(pendingSendStorageKey());
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(function (item) { return item && item.token; }) : [];
    } catch (error) {
      return [];
    }
  }

  function writePendingSends(list) {
    try {
      if (!list || !list.length) window.localStorage.removeItem(pendingSendStorageKey());
      else window.localStorage.setItem(pendingSendStorageKey(), JSON.stringify(list));
    } catch (error) {
      /* private mode or storage full: the live request still works */
    }
  }

  function savePendingSend(record) {
    if (!record || !record.token) return;
    var list = readPendingSends().filter(function (item) { return item.token !== record.token; });
    list.push(record);
    writePendingSends(list);
  }

  function removePendingSend(token) {
    if (!token) return;
    var list = readPendingSends();
    var next = list.filter(function (item) { return item.token !== token; });
    if (next.length !== list.length) writePendingSends(next);
  }

  function findPendingSend(token) {
    if (!token) return null;
    var list = readPendingSends();
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].token === token) return list[i];
    }
    return null;
  }

  function activeFormSubmission() {
    return Boolean(document.querySelector('.app form[data-submitting="1"], .app [data-optimistic-message]'));
  }

  function replySnapshot() {
    if (!activeReply) return null;
    return { id: activeReply.id, author: activeReply.author, excerpt: activeReply.excerpt, meta: activeReply.meta || '' };
  }

  function restoreReplySnapshot(snapshot, chatId) {
    if (!snapshot || activeReply) return;
    activeReply = {
      chatId: String(chatId || currentMainChatId()),
      id: snapshot.id || '',
      author: snapshot.author || '',
      excerpt: snapshot.excerpt || '',
      meta: snapshot.meta || '',
    };
    syncReplyBar();
  }

  function sentBodyMatches(field, record) {
    if (!field || !record) return false;
    var current = String(field.value || '').replace(/\r\n?/g, '\n').trim();
    var sent = String(record.body || '').replace(/\r\n?/g, '\n').trim();
    return current !== '' && current === sent;
  }

  function clearSentDraftIfUnchanged(form, record) {
    var field = form ? form.querySelector('textarea.composer-input, textarea.topic-input') : null;
    if (!field || !sentBodyMatches(field, record)) return;
    field.value = '';
    grow(field);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function applySentReconciliation(record, data, form) {
    removePendingSend(record.token);
    if (form && form.isConnected) {
      if (form._relayPending && form._relayPending.token === record.token) {
        form._relayPending = null;
        form._relayPendingBody = null;
        form._relayBeaconSent = false;
      }
      clearOptimisticPreview(form, false);
      releaseFormAfterSend(form);
      clearSentDraftIfUnchanged(form, record);
      if (record.reply && activeReply && activeReply.id === record.reply.id && activeReply.author === record.reply.author) {
        activeReply = null;
        syncReplyBar();
      }
      resetComposerAttachmentUi(form);
      var tokenInput = ensureFormClientToken(form);
      tokenInput.value = freshClientToken();
    }
    if (record.kind === 'chat' && data && data.chat_id) {
      var newChatForm = document.querySelector('.new-chat-form');
      if (location.pathname === '/new' || newChatForm) {
        var chatDestination = data.quick_token ? '/quick/' + encodeURIComponent(data.quick_token) : '/chats/' + data.chat_id;
        navigateTo(chatDestination);
        return;
      }
    }
    if (data && data.chat_id && currentMainChatId() === String(data.chat_id)) {
      runLiveRefresh(true);
    }
  }

  function restoreFailedSend(record, form) {
    if (!form || !form.isConnected) {
      savePendingSend(record);
      return;
    }
    if (form._relayPending && form._relayPending.token === record.token) {
      form._relayPending = null;
      form._relayPendingBody = null;
      form._relayBeaconSent = false;
    }
    var field = form.querySelector('textarea.composer-input, textarea.topic-input');
    var fieldWasEmpty = !field || field.value === '';
    restoreFormSubmit(form);
    if (field && field.value === '' && record.body !== undefined && record.body !== null) {
      field.value = record.body;
      grow(field);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    var tokenInput = ensureFormClientToken(form);
    if (record.token) tokenInput.value = record.token;
    if (fieldWasEmpty) restoreReplySnapshot(record.reply, record.chatId);
    showSendFailure(form);
    if (field && field.value.trim() === '') removePendingSend(record.token);
    else {
      record.body = field.value;
      savePendingSend(record);
    }
  }

  function reconcilePendingRecord(record, form) {
    if (!record || !record.token) return Promise.resolve('none');
    if (pendingSendReconcilePromises[record.token]) return pendingSendReconcilePromises[record.token];
    var promise = (async function () {
      try {
        var response = await fetch(
          '/api/send-status?kind=' + encodeURIComponent(record.kind || 'message') + '&client_token=' + encodeURIComponent(record.token),
          { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } },
        );
        if (!response.ok) throw new Error('status_failed');
        var data = await response.json();
        if (!data || !data.ok) throw new Error('status_failed');
        if (data.sent) {
          applySentReconciliation(record, data, form);
          return 'sent';
        }
        restoreFailedSend(record, form);
        return 'failed';
      } catch (error) {
        restoreFailedSend(record, form);
        return 'unknown';
      }
    })();
    pendingSendReconcilePromises[record.token] = promise;
    promise.then(
      function () { delete pendingSendReconcilePromises[record.token]; },
      function () { delete pendingSendReconcilePromises[record.token]; },
    );
    return promise;
  }

  function runPendingSendReconcile() {
    pendingSendReconcileTimer = null;
    var records = readPendingSends();
    if (!records.length) return;
    var pathMatch = /^\/chats\/(\d+)$/.exec(location.pathname);
    var chatId = currentMainChatId() || (pathMatch ? pathMatch[1] : '');
    var nextWait = null;
    records.forEach(function (record) {
      var form = null;
      if (record.kind === 'chat') {
        form = document.querySelector('.new-chat-form');
      } else if (chatId && String(record.chatId) === String(chatId)) {
        form = document.querySelector(record.kind === 'paste' ? '.paste-form' : '.composer-row');
      }
      if (!form) return;
      var age = Date.now() - Number(record.createdAt || 0);
      if (form.getAttribute('data-submitting') === '1' && age < 1500) {
        var wait = 1550 - age;
        nextWait = nextWait === null ? wait : Math.min(nextWait, wait);
        return;
      }
      reconcilePendingRecord(record, form);
    });
    if (nextWait !== null) {
      pendingSendReconcileTimer = window.setTimeout(runPendingSendReconcile, Math.max(0, nextWait));
    }
  }

  function schedulePendingSendReconcile(delay) {
    if (pendingSendReconcileTimer) window.clearTimeout(pendingSendReconcileTimer);
    pendingSendReconcileTimer = window.setTimeout(runPendingSendReconcile, typeof delay === 'number' ? delay : 0);
  }

  function queuePendingBeacon() {
    if (!navigator.sendBeacon) return;
    document.querySelectorAll('.app form[data-submitting="1"]').forEach(function (form) {
      var pending = form._relayPending;
      var bodyInfo = form._relayPendingBody;
      if (!pending || !bodyInfo || form._relayBeaconSent || pending.hasFile) return;
      var payload = bodyInfo.body;
      if (!payload) return;
      if (payload instanceof URLSearchParams) {
        var text = payload.toString();
        if (text.length > 60000) return;
        payload = new Blob([text], { type: 'application/x-www-form-urlencoded' });
      }
      try {
        if (navigator.sendBeacon(bodyInfo.url, payload)) {
          form._relayBeaconSent = true;
          pending.beaconSent = true;
        }
      } catch (error) {
        /* keepalive fetch is still the primary path */
      }
    });
  }

  function updatePendingSendDraft(event) {
    var target = event.target;
    var form = target && target.closest ? target.closest('form') : null;
    if (!form) return;
    var kind = sendKindForForm(form);
    if (!kind) return;
    var token = formClientToken(form);
    if (!token) return;
    var record = findPendingSend(token);
    if (!record || form.getAttribute('data-submitting') === '1') return;
    var field = form.querySelector('textarea.composer-input, textarea.topic-input');
    if (!field || field.value.trim() === '') {
      removePendingSend(token);
      return;
    }
    record.body = field.value;
    if (record.kind === 'message' || record.kind === 'paste') record.reply = replySnapshot();
    savePendingSend(record);
  }

  function setupPendingSendRecovery() {
    if (window._relayPendingSendRecoveryBound) return;
    window._relayPendingSendRecoveryBound = true;
    window.addEventListener('pagehide', queuePendingBeacon);
    window.addEventListener('pageshow', function () { schedulePendingSendReconcile(0); });
    window.addEventListener('focus', function () { schedulePendingSendReconcile(0); });
    window.addEventListener('online', function () { schedulePendingSendReconcile(0); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) queuePendingBeacon();
      else schedulePendingSendReconcile(0);
    });
    document.addEventListener('input', updatePendingSendDraft, true);
    schedulePendingSendReconcile(0);
  }

  function lockFormForSubmit(form, keepFocus) {
    form.setAttribute('data-submitting', '1');
    closeMentionPicker(form);
    form._relayDisabledButtons = [];
    var scope = attachmentScope(form);
    var buttons = Array.prototype.slice.call(form.querySelectorAll('button[type="submit"]'));
    if (scope) buttons = buttons.concat(Array.prototype.slice.call(scope.querySelectorAll('[data-action="clear-attachment"]')));
    Array.prototype.forEach.call(buttons, function (button) {
      if (!button.disabled) {
        button.disabled = true;
        form._relayDisabledButtons.push(button);
      }
    });
    form._relayDisabledInputs = [];
    form.querySelectorAll('input[type="file"]').forEach(function (input) {
      if (!input.disabled) {
        input.disabled = true;
        form._relayDisabledInputs.push(input);
      }
    });
    var field = form.querySelector('textarea.composer-input, textarea.topic-input');
    if (field) {
      form._relayDraftValue = field.value;
      field.value = '';
      field.style.height = 'auto';
      if (keepFocus) grow(field);
      else field.readOnly = true;
    }
  }

  function restoreFormSubmit(form) {
    form._relaySubmitting = false;
    form.removeAttribute('data-submitting');
    clearOptimisticPreview(form, true);
    if (form._relayBusyButton) {
      clearButtonBusy(form._relayBusyButton);
      form._relayBusyButton = null;
    }
    if (form._relayModalBusyButton) {
      clearButtonBusy(form._relayModalBusyButton);
      form._relayModalBusyButton.disabled = false;
      form._relayModalBusyButton = null;
    }
    (form._relayDisabledButtons || []).forEach(function (button) {
      button.disabled = false;
      clearButtonBusy(button);
    });
    delete form._relayDisabledButtons;
    (form._relayDisabledInputs || []).forEach(function (input) {
      input.disabled = false;
    });
    delete form._relayDisabledInputs;
    resetAttachmentProgress(form);
    if (form._relayDraftValue !== undefined) {
      var field = form.querySelector('textarea.composer-input, textarea.topic-input');
      if (field) {
        if (field.value === '') {
          field.value = form._relayDraftValue;
          grow(field);
        }
        field.readOnly = false;
      }
      delete form._relayDraftValue;
    }
  }

  function releaseFormAfterSend(form) {
    if (!form) return;
    form._relaySubmitting = false;
    form.removeAttribute('data-submitting');
    if (form._relayBusyButton) {
      clearButtonBusy(form._relayBusyButton);
      form._relayBusyButton.disabled = false;
      form._relayBusyButton = null;
    }
    if (form._relayModalBusyButton) {
      clearButtonBusy(form._relayModalBusyButton);
      form._relayModalBusyButton.disabled = false;
      form._relayModalBusyButton = null;
    }
    (form._relayDisabledButtons || []).forEach(function (button) {
      button.disabled = false;
      clearButtonBusy(button);
    });
    delete form._relayDisabledButtons;
    (form._relayDisabledInputs || []).forEach(function (input) {
      input.disabled = false;
    });
    delete form._relayDisabledInputs;
    resetAttachmentProgress(form);
    var field = form.querySelector('textarea.composer-input, textarea.topic-input');
    if (field) {
      field.readOnly = false;
      grow(field);
    }
    delete form._relayDraftValue;
  }

  function sendMultipartXhr(form, body, url) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url.href, true);
      xhr.setRequestHeader('Accept', 'text/html');
      xhr.setRequestHeader('X-Relay-Client', CLIENT_ID);
      if (xhr.upload) {
        xhr.upload.addEventListener('progress', function (event) {
          if (event.lengthComputable && event.total > 0) {
            setAttachmentProgress(form, event.loaded / event.total);
          }
        });
      }
      xhr.addEventListener('load', function () {
        var ids = form.querySelectorAll('input[type="file"]');
        var hasFile = false;
        for (var i = 0; i < ids.length; i += 1) {
          if (ids[i].files && ids[i].files.length > 0) hasFile = true;
        }
        if (hasFile) setAttachmentProgress(form, 1);
        resolve({ html: xhr.responseText, status: xhr.status, finalUrl: new URL(xhr.responseURL || url.href, location.href) });
      });
      xhr.addEventListener('error', function () {
        reject(new Error('upload failed'));
      });
      xhr.addEventListener('abort', function () {
        reject(new Error('upload aborted'));
      });
      xhr.send(body);
    });
  }

  async function submitFormAjax(form, url, submitter) {
    var method = String(form.getAttribute('method') || 'GET').toUpperCase();
    var headers = { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID };
    var multipart = String(form.getAttribute('enctype') || '').toLowerCase() === 'multipart/form-data';
    var isComposerForm = form.classList.contains('composer-row');
    var isPasteForm = form.classList.contains('paste-form');
    var isNewChatForm = form.classList.contains('new-chat-form');
    var sendKind = sendKindForForm(form);
    var pendingRecord = null;
    if (sendKind) {
      var fieldSnapshot = form.querySelector('textarea.composer-input, textarea.topic-input');
      var actionMatch = /^\/chats\/(\d+)\//.exec(url.pathname);
      pendingRecord = {
        token: ensureFormClientToken(form).value,
        kind: sendKind,
        chatId: sendKind === 'chat' ? null : actionMatch ? actionMatch[1] : currentMainChatId(),
        body: fieldSnapshot ? fieldSnapshot.value : '',
        reply: sendKind === 'message' || sendKind === 'paste' ? replySnapshot() : null,
        attachmentToken: ((form.querySelector('[data-attach-token]') || {}).value || ''),
        createdAt: Date.now(),
        hasFile: false,
        beaconSent: false,
      };
    }
    var body = null;
    if (method !== 'GET') body = multipart ? new FormData(form) : new URLSearchParams(new FormData(form));
    var hasAttachment = Boolean(form.querySelector('.attach-input:not(:disabled)'));
    var fileSelected = false;
    if (hasAttachment) {
      form.querySelectorAll('.attach-input').forEach(function (input) {
        if (input.files && input.files.length > 0) fileSelected = true;
      });
    }
    if (fileSelected) {
      if (pendingRecord) pendingRecord.hasFile = true;
      setAttachmentProgress(form, 0);
    }
    var unreadActionMatch = /^\/chats\/(\d+)\/unread$/.exec(url.pathname);
    var unreadActionValue = unreadActionMatch && form.querySelector('input[name="unread"]') ? form.querySelector('input[name="unread"]').value : '';
    var keepsKeyboard = isComposerForm || isPasteForm || isNewChatForm;
    var focusedField = keepsKeyboard ? form.querySelector('textarea.composer-input, textarea.topic-input') : null;
    if (pendingRecord) {
      savePendingSend(pendingRecord);
      form._relayPending = pendingRecord;
      form._relayPendingBody = { body: body, url: url.href, method: method };
      form._relayBeaconSent = false;
    }
    if (isComposerForm || isPasteForm) hideSendFailure();
    lockFormForSubmit(form, keepsKeyboard);
    if (isComposerForm || isPasteForm) {
      activeReply = null;
      syncReplyBar();
    }
    var savedDraft = form._relayDraftValue;
    var seq = ++requestSeq;
    try {
      var html;
      var finalUrl;
      var statusCode = 200;
      var canKeepalive = typeof fetch === 'function' && !fileSelected && (body instanceof URLSearchParams ? body.toString().length <= 60000 : true);
      if (multipart) {
        if (canKeepalive) {
          try {
            var keepResponse = await fetch(url.href, {
              method: method,
              body: body,
              headers: headers,
              credentials: 'same-origin',
              redirect: 'follow',
              keepalive: true,
            });
            html = await keepResponse.text();
            statusCode = keepResponse.status;
            finalUrl = new URL(keepResponse.url || url.href, location.href);
          } catch (keepError) {
            var keepFallback = await sendMultipartXhr(form, body, url);
            html = keepFallback.html;
            statusCode = keepFallback.status;
            finalUrl = keepFallback.finalUrl;
          }
        } else {
          var xhrResult = await sendMultipartXhr(form, body, url);
          html = xhrResult.html;
          statusCode = xhrResult.status;
          finalUrl = xhrResult.finalUrl;
        }
      } else if (canKeepalive) {
        try {
          var response = await fetch(url.href, {
            method: method,
            body: body,
            headers: headers,
            credentials: 'same-origin',
            redirect: 'follow',
            keepalive: true,
          });
          html = await response.text();
          statusCode = response.status;
          finalUrl = new URL(response.url || url.href, location.href);
        } catch (keepError) {
          var keepFallback = await sendMultipartXhr(form, body, url);
          html = keepFallback.html;
          statusCode = keepFallback.status;
          finalUrl = keepFallback.finalUrl;
        }
      } else {
        var fallback = await sendMultipartXhr(form, body, url);
        html = fallback.html;
        statusCode = fallback.status;
        finalUrl = fallback.finalUrl;
      }
      if (seq !== requestSeq) {
        if (pendingRecord) {
          await reconcilePendingRecord(pendingRecord, form.isConnected ? form : null);
        } else if (form.isConnected && isComposerForm) {
          restoreFormSubmit(form);
        }
        return;
      }
      var doc = new DOMParser().parseFromString(html, 'text/html');
      if (!doc.querySelector('.app') || !document.querySelector('.app')) {
        if (multipart && method === 'POST' && statusCode >= 400) {
          if (pendingRecord) {
            removePendingSend(pendingRecord.token);
            form._relayPending = null;
            form._relayPendingBody = null;
          }
          restoreFormSubmit(form);
          if (pendingRecord) restoreReplySnapshot(pendingRecord.reply, pendingRecord.chatId);
          var scope = attachmentScope(form);
          var errorBox = scope && scope.querySelector('[data-attach-error]');
          if (errorBox) {
            errorBox.textContent =
              statusCode === 413
                ? form.getAttribute('data-attach-too-large') || ''
                : form.getAttribute('data-attach-invalid') || '';
            errorBox.hidden = false;
          }
          return;
        }
        if (pendingRecord) {
          removePendingSend(pendingRecord.token);
          form._relayPending = null;
        }
        if (isComposerForm) clearOptimisticPreview(form, true);
        window.location.href = finalUrl.href;
        return;
      }
      var ajaxVersionMeta = doc.querySelector('meta[name="relay-asset-version"]');
      var ajaxVersion = decodeAssetVersion(ajaxVersionMeta ? ajaxVersionMeta.getAttribute('content') : '');
      if (ajaxVersion && loadedAssetVersionValue() && ajaxVersion !== loadedAssetVersionValue()) {
        handleServerVersion(ajaxVersion);
        window.location.href = finalUrl.href;
        return;
      }
      rememberPaneFromDoc(doc, finalUrl);
      var scrollBottom = /\/(messages|paste)$/.test(url.pathname) || url.pathname === '/chats';
      var failed = Boolean(finalUrl.search && /[?&]error=/.test(finalUrl.search));
      var isDeleteAction = Boolean(
        (form.matches && form.matches('[data-delete-form], .chat-select-form')) ||
          /\/(?:delete|bulk-delete)$/.test(url.pathname),
      );
      var messageDeleteMatch = /^\/chats\/\d+\/messages\/(\d+)\/delete$/.exec(url.pathname);
      var isMessageDelete = Boolean(messageDeleteMatch);
      var layoutBefore = isDeleteAction ? captureLayoutSnapshot() : null;
      var swapOpts = { history: 'push', preserveScroll: false, scrollBottom: scrollBottom };
      if (keepsKeyboard) swapOpts.keepEditableFocus = true;
      if (isMessageDelete) swapOpts.preserveScroll = true;
      if (isMessageDelete || ((isComposerForm || isPasteForm) && !failed)) {
        swapOpts.threadReflow = true;
        if (messageDeleteMatch) swapOpts.deletedMessageId = messageDeleteMatch[1];
      }
      if (layoutBefore) swapOpts.layoutBefore = layoutBefore;
      if (isPasteForm) swapOpts.keepPaste = !failed;
      if (isNewChatForm && (/^\/chats\/\d+$/.test(finalUrl.pathname) || isQuickNewDestination(finalUrl.pathname))) {
        var nextValue = focusedField && focusedField.isConnected ? focusedField.value : '';
        swapOpts.transferFocus = { selector: '.composer-row .composer-input', value: nextValue };
      }
      swapPage(doc, finalUrl, swapOpts);
      applyUnreadBadgeFromDom();
      if (isNewChatForm && !failed) {
        var createdThread = document.querySelector('.app > .main .thread');
        if (createdThread) adoptSendGlidesInThread(createdThread);
        var createdOwn = createdThread ? createdThread.querySelectorAll(':scope > .msg.is-mine[data-message-id]') : [];
        if (createdOwn.length) {
          var firstOwnMessage = createdOwn[createdOwn.length - 1];
          window.requestAnimationFrame(function () { animateEnteringMessage(firstOwnMessage); });
        }
      }
      if (/^\/settings\/(?:message-)?retention$/.test(url.pathname) || /^\/chats\/\d+\/message-retention$/.test(url.pathname)) {
        invalidateChatPaneCache();
      }
      if (unreadActionMatch && unreadActionValue === '1' && !failed) {
        var unreadChatKey = unreadActionMatch[1];
        delete readingLocks[unreadChatKey];
        delete unreadShownByChat[unreadChatKey];
        delete unreadPendingByChat[unreadChatKey];
        delete unreadOpeningSeenByChat[unreadChatKey];
        delete unreadPendingOpeningByChat[unreadChatKey];
        if (unreadDividerChatId === String(unreadChatKey)) clearUnreadDivider();
      }
      if (isComposerForm) {
        var composerForm = document.querySelector('.composer-row');
        if (composerForm) {
          releaseFormAfterSend(composerForm);
          if (!failed) {
            clearOptimisticPreview(composerForm, false);
            resetComposerAttachmentUi(composerForm);
            if (pendingRecord) {
              clearSentDraftIfUnchanged(composerForm, pendingRecord);
              removePendingSend(pendingRecord.token);
              if (composerForm._relayPending && composerForm._relayPending.token === pendingRecord.token) {
                composerForm._relayPending = null;
                composerForm._relayPendingBody = null;
              }
            }
          } else {
            clearOptimisticPreview(composerForm, true);
          }
        }
      } else if (isPasteForm) {
        var pasteForm = document.querySelector('.paste-form');
        if (pasteForm) {
          releaseFormAfterSend(pasteForm);
          if (!failed) {
            pasteForm.hidden = false;
            var composerRow = document.querySelector('.composer-row');
            if (composerRow) composerRow.hidden = true;
            var pasteToggle = document.querySelector('[data-action="toggle-paste"]');
            if (pasteToggle) pasteToggle.setAttribute('aria-expanded', 'true');
            var pasteField = pasteForm.querySelector('textarea');
            if (pasteField) grow(pasteField);
            if (pendingRecord) {
              clearSentDraftIfUnchanged(pasteForm, pendingRecord);
              removePendingSend(pendingRecord.token);
              if (pasteForm._relayPending && pasteForm._relayPending.token === pendingRecord.token) {
                pasteForm._relayPending = null;
                pasteForm._relayPendingBody = null;
              }
            }
          }
        }
      } else if (isNewChatForm && pendingRecord) {
        if (!failed) {
          removePendingSend(pendingRecord.token);
        }
        if (form._relayPending && form._relayPending.token === pendingRecord.token) form._relayPending = null;
      }
      if (failed) {
        var failedField = document.querySelector('.composer-row .composer-input, .paste-form .composer-input, .topic-input');
        var failedFieldEmpty = !failedField || failedField.value === '';
        if (failed && savedDraft !== undefined && failedField && failedField.value === '') {
          failedField.value = savedDraft;
          failedField.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (pendingRecord) {
          if (failedFieldEmpty) restoreReplySnapshot(pendingRecord.reply, pendingRecord.chatId);
          removePendingSend(pendingRecord.token);
          if (form._relayPending && form._relayPending.token === pendingRecord.token) {
            form._relayPending = null;
            form._relayPendingBody = null;
          }
        }
      }
    } catch (error) {
      if (submitter) submitter.disabled = false;
      if (pendingRecord) {
        await reconcilePendingRecord(pendingRecord, form.isConnected ? form : null);
        return;
      }
      restoreFormSubmit(form);
      if (isComposerForm || isPasteForm) {
        showSendFailure(form);
        return;
      }
      HTMLFormElement.prototype.submit.call(form);
    } finally {
      if (seq === requestSeq) finishLoading(seq);
    }
  }

  function setupNavigation() {
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      var earlier = event.target && event.target.closest ? event.target.closest('[data-load-earlier]') : null;
      if (earlier && earlier.closest('.app')) {
        event.preventDefault();
        loadEarlierMessages(earlier);
        return;
      }
      var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!link || !link.closest('.app')) return;
      if (link.target && link.target !== '_self') return;
      if (link.hasAttribute('download')) return;
      var href = link.getAttribute('href') || '';
      if (!href || href.charAt(0) === '#' || /^(mailto|tel|javascript):/i.test(href)) return;
      var url = new URL(link.href, location.href);
      if (url.origin !== location.origin) return;
      if (url.pathname.indexOf('/api/') === 0 || url.pathname === '/agents.md') return;
      if (url.pathname === '/start' || (url.pathname === '/chats' && !url.search)) {
        var listHref = url.pathname === '/start' ? url.pathname + url.search : '/start';
        if (popToPhoneList({ history: 'push', listHref: listHref })) {
          event.preventDefault();
          return;
        }
      }
      if (openCachedChat(url, { history: 'push', animateScreen: true })) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      if (/^\/chats\/\d+$/.test(url.pathname) && !url.search) {
        openChatByFetch(url, { history: 'push', animateScreen: true })
          .then(function (opened) {
            if (!opened) window.location.href = url.href;
          })
          .catch(function () {
            window.location.href = url.href;
          });
        return;
      }
      loadWithStatus(url.href, { history: 'push' }).catch(function () {
        window.location.href = url.href;
      });
    });

    document.addEventListener('submit', function (event) {
      if (event.defaultPrevented) return;
      var submitterForm = event.submitter && event.submitter.form ? event.submitter.form : null;
      var form = submitterForm || (event.target && event.target.closest ? event.target.closest('form') : null);
      if (!form || !form.closest('.app')) return;
      var action = form.getAttribute('action') || '';
      if (action === '/logout') return;
      if (form.target && form.target !== '_self') return;
      var formAction = event.submitter && event.submitter.getAttribute ? event.submitter.getAttribute('formaction') : '';
      var url = new URL(formAction || form.action, location.href);
      if (url.origin !== location.origin) return;
      event.preventDefault();
      if (form.hasAttribute('data-reaction-form')) {
        submitReactionForm(form, event.submitter || null);
        return;
      }
      if (form._relaySubmitting || form._attachUploading) return;
      form._relaySubmitting = true;
      var submitter = event.submitter || null;
      shareSheetKeepOpen = Boolean(shareSheetOpen && form.closest('.share-bar'));
      var busyButton = submitter || form._relayModalBusyButton || null;
      if (!busyButton) {
        var candidates = form.querySelectorAll('button[type="submit"][data-busy-label]');
        for (var i = 0; i < candidates.length; i += 1) {
          if (!candidates[i].hidden && !candidates[i].disabled) {
            busyButton = candidates[i];
            break;
          }
        }
      }
      if (submitter) submitter.disabled = true;
      if (busyButton) {
        markButtonBusy(busyButton);
        form._relayBusyButton = busyButton;
      }
      submitFormAjax(form, url, submitter);
    });

    window.addEventListener('popstate', function () {
      chatRouteSeq += 1;
      if (location.pathname === '/start' && popToPhoneList({ history: 'none', listHref: location.pathname + location.search })) return;
      var popUrl = new URL(location.href);
      if (openCachedChat(popUrl, { history: 'none', animateScreen: true, allowSamePath: true })) return;
      if (/^\/chats\/\d+$/.test(popUrl.pathname) && !popUrl.search) {
        openChatByFetch(popUrl, { history: 'none', animateScreen: true }).then(function (opened) {
          if (!opened) window.location.reload();
        });
        return;
      }
      loadWithStatus(location.href, { history: 'none' }).catch(function () {
        window.location.reload();
      });
    });
  }

  function livePath() {
    return Boolean(document.querySelector('.app > .sidebar'));
  }

  function hasOpenModal() {
    if (document.body.classList.contains('modal-open')) return true;
    var modals = document.querySelectorAll('.modal-backdrop:not([hidden])');
    for (var m = 0; m < modals.length; m += 1) {
      if (modals[m].getClientRects().length > 0) return true;
    }
    return false;
  }

  function resumePendingLiveRefresh() {
    if (liveState.pending && liveRefreshSafe()) {
      liveState.pending = false;
      scheduleLiveRefresh(30);
    }
  }

  function liveRefreshSafe() {
    if (!livePath()) return false;
    if (navigationInFlight > 0) return false;
    if (pendingReactionMessages.size > 0) return false;
    if (hasOpenModal()) return false;
    if (document.body.classList.contains('nav-animating')) return false;
    if (document.querySelector('[data-optimistic-message], form[data-submitting="1"]')) return false;
    if (chatSelection.active || document.body.classList.contains('chat-selection-mode')) return false;
    if (document.body.classList.contains('drawer-open')) return false;
    if (sidebarMenuOpen()) return false;
    if (shareSheetOpen || document.body.classList.contains('share-sheet-open')) return false;
    if (document.querySelector('.chat-row-shell.is-renaming, .chat-group.is-renaming, .chat-rename-form:not([hidden]), .chat-group-rename-form:not([hidden]), .key-row.is-renaming, .key-rename-form:not([hidden])')) return false;
    if (document.querySelector('[data-delete-confirm]:not([hidden])')) return false;
    if (document.querySelector('[data-agent-sheet]:not([hidden])')) return false;
    if (document.querySelector('.paste-form:not([hidden])')) return false;
    var active = document.activeElement;
    if (active && active.closest && active.closest('.app')) {
      if (typingInField(active) && !active.closest('.composer-row') && !active.closest('.paste-form')) return false;
      if (active.closest('.chat-rename-form')) return false;
    }
    var searchOverlay = document.querySelector('[data-sidebar-search]');
    if (searchOverlay && searchOverlay.classList.contains('open')) return false;
    var filterInput = document.getElementById('chat-filter');
    if (filterInput && filterInput.value.trim() !== '') return false;
    var openDetails = document.querySelectorAll('.app details[open]');
    for (var i = 0; i < openDetails.length; i += 1) {
      if (openDetails[i].getClientRects().length > 0) return false;
    }
    var fileInputs = document.querySelectorAll('.attach-input');
    for (var f = 0; f < fileInputs.length; f += 1) {
      if (fileInputs[f].files && fileInputs[f].files.length > 0) return false;
    }
    var tokenInputs = document.querySelectorAll('[data-attach-token]');
    for (var t = 0; t < tokenInputs.length; t += 1) {
      if (tokenInputs[t].value) return false;
    }
    if (document.querySelector('.app form.is-attaching')) return false;
    if (Date.now() < attachPickerGuardUntil) return false;
    if (document.querySelector('[data-attach-status]:not([hidden])')) return false;
    var topic = document.querySelector('.topic-input');
    if (topic && topic.value.trim() !== '') return false;
    return true;
  }

  function cancelScheduledLiveRefresh() {
    if (liveState.timer) {
      window.clearTimeout(liveState.timer);
      liveState.timer = null;
    }
    if (resumeRefreshTimer) {
      window.clearTimeout(resumeRefreshTimer);
      resumeRefreshTimer = null;
    }
  }

  function scheduleLiveRefresh(delay) {
    if (!document.querySelector('.app') || !livePath()) return;
    cancelQuickPullGesture();
    if (navigationInFlight > 0) {
      liveState.pending = true;
      return;
    }
    if (!liveRefreshSafe()) {
      liveState.pending = true;
      return;
    }
    if (document.hidden || liveState.loading) {
      liveState.pending = true;
      if (document.hidden) liveState.pendingAway = true;
      return;
    }
    if (liveState.timer) window.clearTimeout(liveState.timer);
    liveState.timer = window.setTimeout(function () {
      liveState.timer = null;
      runLiveRefresh();
    }, delay || 0);
  }

  function noteScrollActivity(event) {
    var target = event && event.target;
    if (!target || !target.closest) return;
    var now = Date.now();
    var thread = target.closest('.thread');
    if (thread) {
      if (!thread.isConnected) return;
      if (event.type === 'scroll' && isProgrammaticThreadScroll(thread)) return;
      var lock = readingLockForChat(currentMainChatId());
      if (lock && event.type !== 'scroll') {
        if (lock.jumpActive) {
          lock.jumpActive = false;
          if (lock.jumpTimer) {
            window.clearTimeout(lock.jumpTimer);
            lock.jumpTimer = 0;
          }
        }
        var interactive = target.closest('button, a, summary, input, textarea, select, label, details');
        var gesture = event.type === 'wheel' || event.type === 'touchstart' || event.type === 'touchmove' || (event.type === 'pointerdown' && !interactive);
        if (gesture && threadAtTrueBottom(thread) && !chatIsClosedNow()) {
          delete readingLocks[String(currentMainChatId())];
          if (unreadDividerChatId && unreadDividerChatId === String(currentMainChatId())) clearUnreadDivider();
          syncJumpLatest();
        }
      }
      if (incomingReveal.active) cancelIncomingRevealForManualScroll();
      finishThreadReflow(thread);
      scrollActivity.threadAt = now;
      var currentLock = readingLockForChat(currentMainChatId());
      threadScrollState.atBottom = currentLock && !chatIsClosedNow() ? threadAtTrueBottom(thread) : threadNearBottom(thread);
      threadScrollState.composerFocusPin = false;
      threadScrollState.initialized = true;
    }
    if (target.closest('.sidebar')) scrollActivity.sidebarAt = now;
  }

  function setupScrollActivity() {
    if (scrollActivityBound) return;
    scrollActivityBound = true;
    ['touchstart', 'touchmove', 'wheel', 'pointerdown', 'scroll'].forEach(function (type) {
      document.addEventListener(type, noteScrollActivity, { capture: true, passive: true });
    });
  }

  function isThreadScrollActive() {
    return Date.now() - scrollActivity.threadAt < LIVE_SCROLL_IDLE_MS;
  }

  function isSidebarScrollActive() {
    return Date.now() - scrollActivity.sidebarAt < LIVE_SCROLL_IDLE_MS;
  }

  function waitForScrollIdle(check, maxMs) {
    return new Promise(function (resolve) {
      var started = Date.now();
      var poll = function () {
        if (check() || Date.now() - started >= (maxMs || 5000)) return resolve();
        window.setTimeout(poll, 60);
      };
      poll();
    });
  }

  function parseElementFromHtml(html) {
    var template = document.createElement('template');
    template.innerHTML = String(html || '');
    return template.content.firstElementChild;
  }

  function normalizeMainHtml(html) {
    return String(html || '')
      .trim()
      .replace(/(name="client_token" value=")[^"]*(")/g, '$1__token__$2');
  }

  function canonicalSidebarHtml(sidebar) {
    var clone = sidebar.cloneNode(true);
    clone.querySelectorAll('[data-chat-panel]').forEach(function (panel) {
      panel.classList.remove('tab-swipe-left', 'tab-swipe-right');
    });
    var panels = clone.querySelector('.chat-panels');
    if (panels) panels.classList.remove('tab-swipe-left', 'tab-swipe-right');
    clone.querySelectorAll('.chat-group').forEach(function (group) {
      group.classList.remove('is-collapsed', 'is-renaming');
      var chats = group.querySelector('.chat-group-chats');
      if (chats) chats.removeAttribute('hidden');
      var toggle = group.querySelector('[data-group-toggle]');
      if (toggle) toggle.setAttribute('aria-expanded', 'true');
      var unread = group.querySelector('[data-group-unread]');
      if (unread) unread.setAttribute('hidden', '');
      var form = group.querySelector('.chat-group-rename-form');
      if (form) form.setAttribute('hidden', '');
    });
    clone.querySelectorAll('[data-chat-select-bar], [data-chat-select-actions], [data-chat-select-form]').forEach(function (el) {
      el.setAttribute('hidden', '');
    });
    var menu = clone.querySelector('[data-sidebar-menu]');
    if (menu) {
      menu.classList.remove('open');
      menu.setAttribute('aria-hidden', 'true');
      menu.setAttribute('inert', '');
    }
    var menuToggle = clone.querySelector('[data-action="open-sidebar-menu"]');
    if (menuToggle) menuToggle.setAttribute('aria-expanded', 'false');
    var newGroup = clone.querySelector('[data-new-group-menu]');
    if (newGroup) {
      newGroup.removeAttribute('hidden');
      newGroup.removeAttribute('open');
    }
    var search = clone.querySelector('[data-sidebar-search]');
    if (search) {
      search.classList.remove('open');
      search.setAttribute('aria-hidden', 'true');
      search.setAttribute('inert', '');
    }
    var searchOpenBtn = clone.querySelector('[data-action="open-search"]');
    if (searchOpenBtn) searchOpenBtn.setAttribute('aria-expanded', 'false');
    clone.querySelectorAll('[style]').forEach(function (el) {
      el.removeAttribute('style');
    });
    clone.querySelectorAll('details[open]').forEach(function (el) {
      el.removeAttribute('open');
    });
    clone.querySelectorAll('time[data-local-time]').forEach(function (time) {
      time.textContent = time.getAttribute('datetime') || '';
      time.removeAttribute('title');
    });
    clone.querySelectorAll('[data-text-size-step]').forEach(function (button) {
      button.removeAttribute('disabled');
    });
    clone.querySelectorAll('[data-agent-strip], [data-agent-sheet]').forEach(function (root) {
      root.querySelectorAll('[data-last-seen]').forEach(function (el) {
        el.removeAttribute('data-last-seen');
      });
      root.querySelectorAll('[data-strip-text], [data-sheet-time]').forEach(function (el) {
        el.textContent = '';
      });
      root.querySelectorAll('[data-status-dot]').forEach(function (el) {
        el.className = 'status-dot';
      });
      var strip = root.matches('[data-agent-strip]') ? root : root.querySelector('[data-agent-strip]');
      if (strip) strip.setAttribute('aria-expanded', 'false');
      var sheet = root.matches('[data-agent-sheet]') ? root : root.querySelector('[data-agent-sheet]');
      if (sheet) sheet.setAttribute('hidden', '');
    });
    clone.querySelectorAll('[data-presence-dot]').forEach(function (dot) {
      dot.classList.remove('is-connected', 'is-quiet', 'is-never');
      dot.removeAttribute('title');
      dot.removeAttribute('aria-label');
      dot.removeAttribute('data-last-seen');
    });
    clone.querySelectorAll('input').forEach(function (input) {
      if (input.type !== 'checkbox' && input.type !== 'radio' && input.type !== 'file') {
        input.setAttribute('value', input.value);
      }
    });
    return clone.outerHTML;
  }

  function sidebarUnreadState(sidebar) {
    var map = {};
    if (!sidebar) return map;
    sidebar.querySelectorAll('.chat-row-shell[data-chat-id]').forEach(function (shell) {
      var id = shell.getAttribute('data-chat-id');
      if (!id) return;
      var badge = shell.querySelector('.chat-unread');
      map[id] = badge ? (badge.textContent || '').trim() || 'new' : '';
    });
    return map;
  }

  function sidebarUnreadCount(label) {
    var text = String(label || '').trim();
    if (!text) return 0;
    if (text === '99+') return 99;
    var number = parseInt(text, 10);
    return Number.isFinite(number) ? number : 1;
  }

  function markStalePanesFromSidebar(oldSidebar, newSidebar) {
    var before = sidebarUnreadState(oldSidebar);
    var after = sidebarUnreadState(newSidebar);
    Object.keys(after).forEach(function (id) {
      if (!after[id] || before[id] === after[id]) return;
      if (sidebarUnreadCount(after[id]) > sidebarUnreadCount(before[id])) {
        delete unreadOpeningSeenByChat[String(id)];
        delete unreadPendingOpeningByChat[String(id)];
      }
      var entry = paneCache['chat-' + id];
      if (entry) entry.stale = true;
      if (panePrefetch.inFlight[id]) panePrefetch.staleInFlight[id] = true;
    });
  }

  function swapSidebarIntoApp(oldApp, newSidebar) {
    var oldSidebar = oldApp.querySelector(':scope > .sidebar');
    if (!oldSidebar || !newSidebar) return false;
    markStalePanesFromSidebar(oldSidebar, newSidebar);
    var halo = captureSidebarScroll(oldSidebar);
    oldSidebar.replaceWith(document.importNode(newSidebar, true));
    restoreSidebarScroll(oldApp.querySelector(':scope > .sidebar'), halo);
    return true;
  }

  async function replaceSidebarHtml(html, opts) {
    var oldApp = document.querySelector('.app');
    if (!oldApp) return false;
    var raw = String(html || '').trim();
    if (lastSidebarRawHtml && lastSidebarRawHtml === raw) return false;
    var newSidebar = parseElementFromHtml(html);
    var oldSidebar = oldApp.querySelector(':scope > .sidebar');
    if (!oldSidebar || !newSidebar || !newSidebar.classList || !newSidebar.classList.contains('sidebar')) return false;
    applyPresenceFromDom(newSidebar);
    if (canonicalSidebarHtml(oldSidebar) === canonicalSidebarHtml(newSidebar)) {
      lastSidebarRawHtml = raw;
      return false;
    }
    if (sidebarMenuOpen()) {
      liveState.pending = true;
      return false;
    }
    if (isSidebarScrollActive()) {
      await waitForScrollIdle(function () {
        return !isSidebarScrollActive() || !document.body.contains(oldApp);
      }, 5000);
    }
    if (!document.body.contains(oldApp) || !document.body.contains(oldSidebar)) return false;
    if (sidebarMenuOpen()) {
      liveState.pending = true;
      return false;
    }
    var oldFilter = oldSidebar.querySelector('#chat-filter');
    var filterValue = oldFilter ? oldFilter.value : '';
    var filterWasFocused = Boolean(oldFilter && document.activeElement === oldFilter);
    var oldSearch = oldSidebar.querySelector('[data-sidebar-search]');
    var searchWasOpen = Boolean(oldSearch && oldSearch.classList.contains('open'));
    swapSidebarIntoApp(oldApp, newSidebar);
    lastSidebarRawHtml = raw;
    initSidebarDom();
    applyUnreadBadgeFromDom();
    if (filterValue.trim() !== '') {
      var newFilter = document.getElementById('chat-filter');
      if (newFilter) {
        newFilter.value = filterValue;
        newFilter.dispatchEvent(new Event('input', { bubbles: true }));
        if (filterWasFocused) newFilter.focus({ preventScroll: true });
      }
    }
    if (searchWasOpen) setSearchOverlay(true, { focus: filterWasFocused });
    return true;
  }

  function canonicalMessageHtml(message) {
    var clone = message.cloneNode(true);
    clone.querySelectorAll('[data-msg-toggle], [data-starter-toggle]').forEach(function (node) {
      node.remove();
    });
    var nodes = [clone].concat(Array.prototype.slice.call(clone.querySelectorAll('*')));
    nodes.forEach(function (el) {
      if (!el.classList) return;
      ['is-expanded', 'is-collapsed', 'is-collapsible', 'is-doc-target', 'is-search-target', 'is-unread-highlight', 'is-entering', 'is-send-morphing', 'is-reacting', 'is-thumb-loaded', 'has-broken-thumb'].forEach(function (cls) {
        el.classList.remove(cls);
      });
      if (el.hasAttribute && el.hasAttribute('style')) el.removeAttribute('style');
      if (el.hasAttribute && el.hasAttribute('data-pdf-thumb-bound')) el.removeAttribute('data-pdf-thumb-bound');
      if (el.matches && el.matches('canvas[data-pdf-thumb]')) {
        el.removeAttribute('width');
        el.removeAttribute('height');
      }
      if (el.hasAttribute && el.hasAttribute('data-unread-message')) el.removeAttribute('data-unread-message');
      if (el.matches && el.matches('details')) el.removeAttribute('open');
      if (el.matches && el.matches('time[data-local-time]')) {
        el.textContent = el.getAttribute('datetime') || '';
        el.removeAttribute('title');
      }
    });
    return clone.outerHTML;
  }

  function canonicalFooterHtml(footer) {
    if (!footer) return '';
    var clone = footer.cloneNode(true);
    clone.querySelectorAll('[data-reply-preview]').forEach(function (el) {
      el.remove();
    });
    clone.querySelectorAll('[data-reply-input]').forEach(function (input) {
      input.setAttribute('value', '');
    });
    clone.querySelectorAll('input[name="client_token"]').forEach(function (input) {
      input.setAttribute('value', '__token__');
    });
    clone.querySelectorAll('[style]').forEach(function (el) {
      el.removeAttribute('style');
    });
    clone.querySelectorAll('details[open]').forEach(function (el) {
      el.removeAttribute('open');
    });
    clone.querySelectorAll('time[data-local-time]').forEach(function (time) {
      time.textContent = time.getAttribute('datetime') || '';
      time.removeAttribute('title');
    });
    clone.querySelectorAll('[data-status-agent]').forEach(function (line) {
      line.removeAttribute('data-last-seen');
      line.removeAttribute('title');
      line.removeAttribute('aria-label');
      line.removeAttribute('data-presence-state');
      line.removeAttribute('data-status-empty');
      line.removeAttribute('data-status-overflow');
      line.removeAttribute('hidden');
      line.querySelectorAll('[data-status-text]').forEach(function (el) { el.classList.remove('presence-glitter'); });
      line.querySelectorAll('[data-status-text]').forEach(function (el) {
        el.textContent = '';
      });
      line.querySelectorAll('[data-status-dot]').forEach(function (el) {
        el.className = 'status-dot';
      });
    });
    clone.querySelectorAll('[data-status-more]').forEach(function (more) {
      more.setAttribute('aria-expanded', 'false');
      more.removeAttribute('data-more-label');
      more.textContent = '';
    });
    clone.querySelectorAll('.move-status').forEach(function (row) {
      var children = Array.prototype.slice.call(row.children);
      var chips = children.filter(function (child) {
        return child.hasAttribute('data-status-agent');
      });
      if (chips.length < 2) return;
      var firstIndex = children.indexOf(chips[0]);
      var sorted = chips.slice().sort(function (a, b) {
        var aId = Number(a.getAttribute('data-agent-key-id') || 0);
        var bId = Number(b.getAttribute('data-agent-key-id') || 0);
        if (aId !== bId) return aId - bId;
        return String(a.getAttribute('data-name') || '').localeCompare(String(b.getAttribute('data-name') || ''));
      });
      chips.forEach(function (chip) {
        row.removeChild(chip);
      });
      var remaining = Array.prototype.slice.call(row.children);
      var anchor = remaining[firstIndex] || null;
      sorted.forEach(function (chip) {
        row.insertBefore(chip, anchor);
      });
    });
    clone.querySelectorAll('[data-presence-dot]').forEach(function (dot) {
      dot.classList.remove('is-connected', 'is-quiet', 'is-never');
      dot.removeAttribute('title');
      dot.removeAttribute('aria-label');
      dot.removeAttribute('data-last-seen');
    });
    return clone.outerHTML;
  }

  function planThreadPatch(oldMain, newMain) {
    var oldThread = oldMain.querySelector('.thread-shell > .thread');
    var newThread = newMain.querySelector('.thread-shell > .thread');
    var plan = {
      changed: false,
      replaceMain: false,
      updates: [],
      removals: [],
      additions: [],
      loader: null,
      starter: null,
      empty: null,
      title: null,
      count: null,
      footerChanged: false,
      close: null,
      mainClassChanged: false,
    };
    if (!oldThread || !newThread) {
      plan.replaceMain = true;
      plan.changed = true;
      return plan;
    }
    var oldMap = new Map();
    var newMap = new Map();
    oldThread.querySelectorAll(':scope > .msg[data-message-id]').forEach(function (node) {
      oldMap.set(node.getAttribute('data-message-id'), node);
    });
    newThread.querySelectorAll(':scope > .msg[data-message-id]').forEach(function (node) {
      newMap.set(node.getAttribute('data-message-id'), node);
    });
    var newLoader = newThread.querySelector(':scope > [data-load-earlier]');
    var newBoundary = newLoader ? Number(newLoader.getAttribute('data-before')) : 0;
    var oldLoader = oldThread.querySelector(':scope > [data-load-earlier]');
    var oldHasOlderLoaded = false;
    oldMap.forEach(function (_node, id) {
      if (newBoundary && Number(id) < newBoundary) oldHasOlderLoaded = true;
    });
    newMap.forEach(function (newNode, id) {
      var oldNode = oldMap.get(id);
      if (!oldNode) {
        plan.additions.push(newNode);
        plan.changed = true;
      } else if (canonicalMessageHtml(oldNode) !== canonicalMessageHtml(newNode)) {
        plan.updates.push({ oldNode: oldNode, newNode: newNode });
        plan.changed = true;
      }
    });
    oldMap.forEach(function (oldNode, id) {
      if (newMap.has(id)) return;
      if (newBoundary && Number(id) < newBoundary) return;
      plan.removals.push(oldNode);
      plan.changed = true;
    });
    if (newLoader) {
      if (oldLoader) {
        if (!oldHasOlderLoaded) {
          var newHref = newLoader.getAttribute('href') || '';
          var newBefore = newLoader.getAttribute('data-before') || '';
          if ((oldLoader.getAttribute('href') || '') !== newHref || (oldLoader.getAttribute('data-before') || '') !== newBefore) {
            plan.loader = { mode: 'update', node: newLoader };
            plan.changed = true;
          }
        }
      } else if (!oldHasOlderLoaded) {
        plan.loader = { mode: 'add', node: newLoader };
        plan.changed = true;
      }
    } else if (oldLoader) {
      plan.loader = { mode: 'remove' };
      plan.changed = true;
    }
    var oldStarter = oldThread.querySelector(':scope > .agent-start');
    var newStarter = newThread.querySelector(':scope > .agent-start');
    if (newStarter && !oldStarter) {
      plan.starter = { mode: 'add', node: newStarter };
      plan.changed = true;
    }
    var oldEmpty = oldThread.querySelector(':scope > .thread-empty-note');
    var newEmpty = newThread.querySelector(':scope > .thread-empty-note');
    if (newEmpty && !oldEmpty) {
      plan.empty = { mode: 'add', node: newEmpty };
      plan.changed = true;
    } else if (!newEmpty && oldEmpty) {
      plan.empty = { mode: 'remove' };
      plan.changed = true;
    } else if (newEmpty && oldEmpty && newEmpty.textContent !== oldEmpty.textContent) {
      plan.empty = { mode: 'update', node: newEmpty };
      plan.changed = true;
    }
    var oldTitle = oldMain.querySelector(':scope > .thread-head .pane-title');
    var newTitle = newMain.querySelector(':scope > .thread-head .pane-title');
    if (oldTitle && newTitle && oldTitle.textContent !== newTitle.textContent) {
      plan.title = newTitle.textContent;
      plan.changed = true;
    }
    var oldFooter = oldMain.querySelector(':scope > .composer');
    var newFooter = newMain.querySelector(':scope > .composer');
    if (canonicalFooterHtml(oldFooter) !== canonicalFooterHtml(newFooter)) {
      plan.footerChanged = true;
      plan.changed = true;
    }
    if (oldMain.className !== newMain.className) {
      plan.mainClassChanged = true;
      plan.changed = true;
    }
    return plan;
  }

  function applyThreadPlan(oldMain, newMain, plan, opts) {
    if (plan.replaceMain) {
      oldMain.replaceWith(document.importNode(newMain, true));
      return;
    }
    var oldThread = oldMain.querySelector('.thread-shell > .thread');
    if (!oldThread) return;
    var deferIncomingReveal =
      Boolean(opts && opts.deferIncomingReveal) ||
      Boolean(incomingReveal.pending) ||
      Boolean(incomingReveal.active && incomingReveal.thread === oldThread);
    var deferReadingLock =
      Boolean(opts && opts.deferReadingLock) ||
      Boolean(readingLockForChat(currentMainChatId()) && !chatIsClosedNow());
    var oldScroll = {
      top: oldThread.scrollTop,
      nearBottom: oldThread.scrollHeight - oldThread.scrollTop - oldThread.clientHeight < 80,
    };
    var anchorInfo = null;
    if (!oldScroll.nearBottom) {
      var threadTop = oldThread.getBoundingClientRect().top;
      var scan = oldThread.querySelectorAll(':scope > .msg[data-message-id]');
      for (var si = 0; si < scan.length; si += 1) {
        var rect = scan[si].getBoundingClientRect();
        if (rect.bottom > threadTop + 1) {
          anchorInfo = { id: scan[si].getAttribute('data-message-id'), offset: rect.top - threadTop };
          break;
        }
      }
    }
    var addedNodes = [];
    plan.removals.forEach(function (node) {
      if (node.parentNode === oldThread) oldThread.removeChild(node);
    });
    plan.updates.forEach(function (item) {
      var imported = document.importNode(item.newNode, true);
      ['is-expanded', 'is-collapsed', 'is-doc-target', 'is-search-target', 'is-unread-highlight', 'is-reacting'].forEach(function (cls) {
        if (item.oldNode.classList.contains(cls)) imported.classList.add(cls);
      });
      if (item.oldNode.parentNode) item.oldNode.replaceWith(imported);
    });
    if (plan.loader) {
      var loader = oldThread.querySelector(':scope > [data-load-earlier]');
      if (plan.loader.mode === 'remove') {
        if (loader) loader.remove();
      } else if (plan.loader.mode === 'update' && loader) {
        loader.setAttribute('href', plan.loader.node.getAttribute('href') || '');
        loader.setAttribute('data-before', plan.loader.node.getAttribute('data-before') || '');
        loader.textContent = plan.loader.node.textContent;
      } else if (plan.loader.mode === 'add') {
        oldThread.insertBefore(document.importNode(plan.loader.node, true), oldThread.firstElementChild || null);
      }
    }
    if (plan.starter && plan.starter.mode === 'add') {
      var importedStarter = document.importNode(plan.starter.node, true);
      var firstMsg = oldThread.querySelector(':scope > .msg');
      if (firstMsg && firstMsg.nextSibling) oldThread.insertBefore(importedStarter, firstMsg.nextSibling);
      else if (firstMsg) oldThread.appendChild(importedStarter);
      else oldThread.insertBefore(importedStarter, oldThread.firstElementChild || null);
    }
    if (plan.empty) {
      var oldEmpty = oldThread.querySelector(':scope > .thread-empty-note');
      if (plan.empty.mode === 'remove' && oldEmpty) oldEmpty.remove();
      else if (plan.empty.mode === 'update' && oldEmpty) oldEmpty.textContent = plan.empty.node.textContent;
      else if (plan.empty.mode === 'add') {
        var pendingNode = oldThread.querySelector(':scope > [data-attach-status], :scope > [data-attach-error]');
        oldThread.insertBefore(document.importNode(plan.empty.node, true), pendingNode || null);
      }
    }
    plan.additions
      .slice()
      .sort(function (a, b) {
        return Number(a.getAttribute('data-message-id')) - Number(b.getAttribute('data-message-id'));
      })
      .forEach(function (newNode) {
        var imported = document.importNode(newNode, true);
        var id = Number(newNode.getAttribute('data-message-id'));
        var next = null;
        var currentMsgs = oldThread.querySelectorAll(':scope > .msg[data-message-id]');
        for (var mi = 0; mi < currentMsgs.length; mi += 1) {
          if (Number(currentMsgs[mi].getAttribute('data-message-id')) > id) {
            next = currentMsgs[mi];
            break;
          }
        }
        if (!next) next = oldThread.querySelector(':scope > [data-thread-incoming], :scope > [data-attach-status], :scope > [data-attach-error]');
        oldThread.insertBefore(imported, next || null);
        addedNodes.push(imported);
      });
    var titleEl = oldMain.querySelector(':scope > .thread-head .pane-title');
    if (plan.title !== null && plan.title !== undefined && titleEl) titleEl.textContent = plan.title;
    if (plan.mainClassChanged) oldMain.className = newMain.className;
    if (plan.footerChanged) {
      patchThreadFooter(oldMain, oldMain.querySelector(':scope > .composer'), newMain.querySelector(':scope > .composer'), opts || {});
    }
    if (!deferIncomingReveal && !deferReadingLock) {
      if (plan.additions.length && oldScroll.nearBottom && !isThreadScrollActive()) {
        oldThread.scrollTop = oldThread.scrollHeight;
        threadScrollState.atBottom = true;
      } else if (anchorInfo && !isThreadScrollActive()) {
        var anchor = oldThread.querySelector('.msg[data-message-id="' + anchorInfo.id + '"]');
        if (anchor) {
          var nowTop = oldThread.getBoundingClientRect().top;
          var nowOffset = anchor.getBoundingClientRect().top - nowTop;
          oldThread.scrollTop += nowOffset - anchorInfo.offset;
        }
        threadScrollState.atBottom = threadNearBottom(oldThread);
      } else if (!isThreadScrollActive()) {
        oldThread.scrollTop = oldScroll.top;
        threadScrollState.atBottom = threadNearBottom(oldThread);
      }
    }
    threadScrollState.initialized = true;
    if (addedNodes.length) {
      addedNodes.forEach(function (node) {
        if (deferIncomingReveal && incomingRevealOwnsMessage(node)) return;
        if (deferReadingLock) return;
        animateEnteringMessage(node);
      });
    }
  }

  function captureThreadScrollSnapshot(forceAnchor) {
    var thread = document.querySelector('.app > .main .thread');
    if (!thread) return null;
    var nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;
    var anchorId = null;
    var anchorOffset = 0;
    if (forceAnchor || !nearBottom) {
      var threadTop = thread.getBoundingClientRect().top;
      var scan = thread.querySelectorAll(':scope > .msg[data-message-id]');
      for (var i = 0; i < scan.length; i += 1) {
        var rect = scan[i].getBoundingClientRect();
        if (rect.bottom > threadTop + 1) {
          anchorId = scan[i].getAttribute('data-message-id');
          anchorOffset = rect.top - threadTop;
          break;
        }
      }
    }
    return {
      chatId: currentMainChatId(),
      top: thread.scrollTop,
      nearBottom: nearBottom,
      preserveExact: Boolean(forceAnchor),
      anchorId: anchorId,
      anchorOffset: anchorOffset,
    };
  }

  function restoreThreadScrollSnapshot(snapshot, force) {
    if (!snapshot || (!force && isThreadScrollActive())) return;
    if (currentMainChatId() !== snapshot.chatId) return;
    var thread = document.querySelector('.app > .main .thread');
    if (!thread) return;
    if (snapshot.nearBottom && !snapshot.preserveExact) {
      thread.scrollTop = thread.scrollHeight;
      threadScrollState.atBottom = true;
    } else if (snapshot.anchorId) {
      var anchor = thread.querySelector('.msg[data-message-id="' + snapshot.anchorId + '"]');
      if (anchor) {
        var nowTop = thread.getBoundingClientRect().top;
        var nowOffset = anchor.getBoundingClientRect().top - nowTop;
        thread.scrollTop += nowOffset - snapshot.anchorOffset;
      } else {
        thread.scrollTop = snapshot.top;
      }
      threadScrollState.atBottom = snapshot.preserveExact ? threadAtTrueBottom(thread) : threadNearBottom(thread);
    } else {
      thread.scrollTop = snapshot.top;
      threadScrollState.atBottom = snapshot.preserveExact ? threadAtTrueBottom(thread) : threadNearBottom(thread);
    }
    markProgrammaticThreadScroll(thread, thread.scrollTop);
  }

  async function applyLiveChatFragments(finalUrl, data, chatId, seq) {
    var opts = arguments[4] || null;
    cancelQuickPullGesture();
    var oldApp = document.querySelector('.app');
    if (!oldApp) return false;
    if (seq !== undefined && seq !== requestSeq) return false;
    if (data && data.version && handleServerVersion(data.version)) return false;
    var newMainHtml = String(data.mainHtml || '').trim();
    if (!newMainHtml) return false;
    var cached = paneCache['chat-' + String(chatId)];
    var mainUnchanged = Boolean(cached && cached.html && normalizeMainHtml(cached.html) === normalizeMainHtml(newMainHtml));
    var sideRaw = String(data.sidebarHtml || '').trim();
    var oldSidebar = oldApp.querySelector(':scope > .sidebar');
    var newSidebar = null;
    var sidebarNeeds = false;
    if (sideRaw && lastSidebarRawHtml !== sideRaw) {
      newSidebar = parseElementFromHtml(data.sidebarHtml);
      if (oldSidebar && newSidebar && newSidebar.classList && newSidebar.classList.contains('sidebar')) {
        applyPresenceFromDom(newSidebar);
        sidebarNeeds = canonicalSidebarHtml(oldSidebar) !== canonicalSidebarHtml(newSidebar);
      }
    }
    if (sidebarNeeds && sidebarMenuOpen()) {
      liveState.pending = true;
      return false;
    }
    var oldMain = oldApp.querySelector(':scope > .main');
    if (!oldMain) return false;
    var preserveThread = Boolean(
      oldMain.getAttribute('data-chat-id') &&
        oldMain.getAttribute('data-chat-id') === String(chatId) &&
        (/^\/chats\/\d+$/.test(finalUrl.pathname) || /^\/quick\/(?:invite\/)?[^/]+(?:\/continue)?$/.test(finalUrl.pathname)),
    );
    var newMain = null;
    var plan = null;
    var threadNeeds = false;
    if (preserveThread) {
      if (!mainUnchanged) {
        newMain = parseElementFromHtml(data.mainHtml);
        if (!newMain || !newMain.classList || !newMain.classList.contains('main')) return false;
        applyPresenceFromDom(newMain);
        plan = planThreadPatch(oldMain, newMain);
        threadNeeds = plan.changed;
      } else {
        var presenceMain = parseElementFromHtml(data.mainHtml);
        if (presenceMain && presenceMain.classList && presenceMain.classList.contains('main')) applyPresenceFromDom(presenceMain);
      }
    } else {
      newMain = parseElementFromHtml(data.mainHtml);
      if (!newMain || !newMain.classList || !newMain.classList.contains('main')) return false;
      applyPresenceFromDom(newMain);
      threadNeeds = true;
    }
    if (!sidebarNeeds && !threadNeeds) {
      if (sideRaw) lastSidebarRawHtml = sideRaw;
      applyUnreadBadgeFromDom();
      return true;
    }
    if ((threadNeeds && isThreadScrollActive()) || (sidebarNeeds && isSidebarScrollActive())) {
      await waitForScrollIdle(function () {
        if (!document.body.contains(oldApp) || !document.body.contains(oldMain)) return true;
        if (seq !== undefined && seq !== requestSeq) return true;
        return (!threadNeeds || !isThreadScrollActive()) && (!sidebarNeeds || !isSidebarScrollActive());
      }, 5000);
    }
    if (seq !== undefined && seq !== requestSeq) return false;
    if (!document.body.contains(oldApp) || !document.body.contains(oldMain) || currentMainChatId() !== String(chatId)) return false;
    if (sidebarNeeds && sidebarMenuOpen()) {
      liveState.pending = true;
      return false;
    }
    var oldThreadForReveal = oldMain.querySelector('.thread-shell > .thread');
    var chatIdKey = String(chatId);
    var preNearBottom = oldThreadForReveal ? oldThreadForReveal.scrollHeight - oldThreadForReveal.scrollTop - oldThreadForReveal.clientHeight < 80 : false;
    var lockActiveBefore = Boolean(readingLockForChat(chatIdKey) && !chatIsClosedNow());
    var addedAgentIds = [];
    var updatedIds = [];
    if (preserveThread && plan) {
      updatedIds = plan.updates
        .map(function (item) {
          return item.oldNode.getAttribute('data-message-id');
        })
        .filter(Boolean);
      addedAgentIds = plan.additions
        .filter(isRevealableAgentMessage)
        .map(function (node) {
          return node.getAttribute('data-message-id');
        })
        .filter(Boolean)
        .sort(function (a, b) {
          return Number(a) - Number(b);
        });
    }
    var skipReveal = Boolean(opts && opts.skipReveal);
    var openingCatchUp = Boolean(opts && opts.opening);
    var awayArrival = Boolean(document.hidden || liveState.pendingAway);
    var activeRevealHere = Boolean(
      incomingReveal.active && incomingReveal.thread === oldThreadForReveal && String(incomingReveal.chatId) === chatIdKey,
    );
    var revealIds = [];
    var revealAppend = false;
    var lockSuppressMotion = false;
    var willStartLockNoReveal = false;
    if (preserveThread && plan) {
      if (lockActiveBefore && !activeRevealHere) lockSuppressMotion = true;
      if (addedAgentIds.length) {
        if (activeRevealHere) {
          revealIds = addedAgentIds.slice();
          revealAppend = true;
        } else if (lockActiveBefore) {
          lockSuppressMotion = true;
        } else if (!openingCatchUp && !awayArrival && !skipReveal && unreadPageFocused && preNearBottom && !isThreadScrollActive()) {
          revealIds = addedAgentIds.slice();
        } else if (!openingCatchUp && !awayArrival) {
          willStartLockNoReveal = true;
          lockSuppressMotion = true;
        }
      }
    }
    if (preserveThread && addedAgentIds.length && !awayArrival && !openingCatchUp) {
      if (revealIds.length && !revealAppend) startReadingLock(chatIdKey, revealIds);
      else if (revealAppend) startReadingLock(chatIdKey, addedAgentIds);
      else if (willStartLockNoReveal || lockActiveBefore) startReadingLock(chatIdKey, addedAgentIds);
    }
    var scrollSnapshot = preserveThread ? captureThreadScrollSnapshot(lockSuppressMotion || willStartLockNoReveal) : null;
    var threadReflowBefore = preserveThread && plan && !plan.replaceMain && !lockSuppressMotion ? captureThreadReflow(oldThreadForReveal) : null;
    var revealOwnsScroll = false;
    if (revealIds.length) {
      revealOwnsScroll = true;
      incomingReveal.pending = { chatId: String(chatId), thread: oldThreadForReveal, ids: revealIds, append: revealAppend };
      incomingReveal.pending.reflow = threadReflowBefore;
    }
    if (!preserveThread && incomingReveal.active) finishIncomingRevealInstant();
    if (sidebarNeeds && newSidebar && !awayArrival && !(opts && opts.silent)) {
    }
    if (sidebarNeeds && newSidebar) {
      swapSidebarIntoApp(oldApp, newSidebar);
      lastSidebarRawHtml = sideRaw;
    } else if (sideRaw && lastSidebarRawHtml !== sideRaw) {
      lastSidebarRawHtml = sideRaw;
    }
    applyUnreadBadgeFromDom();
    if (threadNeeds) {
      if (preserveThread && plan) {
        applyThreadPlan(oldMain, newMain, plan, { preserveScroll: true, deferIncomingReveal: revealOwnsScroll, deferReadingLock: lockSuppressMotion });
      } else {
        if (incomingReveal.active) finishIncomingRevealInstant();
        oldMain.replaceWith(document.importNode(newMain, true));
        var replacedThread = document.querySelector('.app > .main .thread');
        if (replacedThread) replacedThread.scrollTop = replacedThread.scrollHeight;
      }
    }
    if (threadNeeds) initAppDom();
    else initSidebarDom();
    if (incomingReveal.pending) commitPendingIncomingReveal();
    if (incomingReveal.active && incomingReveal.thread === oldThreadForReveal && updatedIds.length) {
      handleIncomingRevealUpdates(oldThreadForReveal, updatedIds);
    }
    var liveThreadAfterPatch = document.querySelector('.app > .main .thread');
    if (preserveThread && liveThreadAfterPatch && chatIsClosedNow() && readingLocks[chatIdKey]) {
      delete readingLocks[chatIdKey];
      lockSuppressMotion = false;
      willStartLockNoReveal = false;
    }
    var lockAfter = readingLockForChat(chatIdKey);
    var lockInfoAfter = lockAfter && liveThreadAfterPatch ? reconcileReadingLock(liveThreadAfterPatch, lockAfter) : null;
    if (lockAfter && !lockAfter.ids.length && !lockAfter.unreadAnchor) {
      delete readingLocks[chatIdKey];
      lockAfter = null;
    }
    var revealStillOwns = revealOwnsScroll || Boolean(incomingReveal.active && incomingReveal.thread === oldThreadForReveal);
    if (preserveThread) {
      if (!revealStillOwns && !(lockAfter && lockAfter.jumpActive)) {
        restoreThreadScrollSnapshot(scrollSnapshot);
        if (
          threadReflowBefore &&
          liveThreadAfterPatch &&
          !revealOwnsScroll &&
          !lockSuppressMotion &&
          !(opts && opts.skipReveal)
        ) {
          playThreadReflow(threadReflowBefore, liveThreadAfterPatch, { duration: THREAD_REFLOW_MS, easing: THREAD_REFLOW_EASING });
        }
      }
      if (lockAfter && lockInfoAfter && addedAgentIds.length && !awayArrival) announceReadingLock(addedAgentIds.length, lockInfoAfter.count);
      syncJumpLatest();
      syncPresence();
      if (typeof window.relayLocalizeTimes === 'function') window.relayLocalizeTimes();
    }
    return true;
  }

  function liveThreadChatId() {
    var direct = /^\/chats\/(\d+)$/.exec(location.pathname);
    if (direct) return direct[1];
    if (/^\/quick\/(?:invite\/)?[^/]+(?:\/continue)?$/.test(location.pathname)) {
      var main = document.querySelector('.app > .main[data-quick-token]');
      if (main) return main.getAttribute('data-chat-id') || '';
    }
    return '';
  }

  function isLiveThreadLocation(chatId) {
    return liveThreadChatId() === String(chatId);
  }

  async function runLiveRefresh(force) {
    if (!document.querySelector('.app') || !livePath()) return;
    if (navigationInFlight > 0) {
      liveState.pending = true;
      return;
    }
    cancelQuickPullGesture();
    if (isUpdatePending()) return;
    if (document.querySelector('[data-optimistic-message]')) {
      liveState.pending = true;
      return;
    }
    if (!force && !liveRefreshSafe()) return;
    liveState.loading = true;
    var seq = ++requestSeq;
    var refreshPath = location.pathname + location.search;
    var syncAttempt = null;
    var sideSyncAttempt = null;
    var sideAbort = null;
    var sideTimeout = null;
    var refreshOk = false;
    var refreshFailed = false;
    var liveOpeningChat = false;
    var liveChatId = liveThreadChatId();
    var chatMatch = liveChatId ? [null, liveChatId] : null;
    if (chatSyncState.pendingChatId) {
      var pendingChatId = String(chatSyncState.pendingChatId);
      var pendingIncoming = chatSyncState.pendingIncoming;
      var pendingImmediate = chatSyncState.pendingIncomingImmediate;
      chatSyncState.pendingChatId = null;
      chatSyncState.pendingIncoming = false;
      chatSyncState.pendingIncomingImmediate = false;
      if (chatMatch && chatMatch[1] === pendingChatId) {
        liveOpeningChat = true;
        syncAttempt = pendingIncoming
          ? startThreadIncomingIndicator(pendingChatId, pendingImmediate)
          : startChatSyncIndicator(pendingChatId);
      }
    }
    var sideImmediate = sidebarSyncState.immediate;
    sidebarSyncState.immediate = false;
    sideSyncAttempt = startSidebarSyncIndicator(sideImmediate);
    if (chatMatch && !syncAttempt) syncAttempt = startChatSyncIndicator(chatMatch[1]);
    try {
      if (chatMatch) {
        var chatId = chatMatch[1];
        var target = '/chats/' + chatId + '/live' + location.search + (location.search ? '&' : '?') + 'return_to=' + encodeURIComponent(location.pathname + location.search);
        var response = await fetch(target, {
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'X-Relay-Client': CLIENT_ID },
        });
        if (seq !== requestSeq || !isLiveThreadLocation(chatId)) return;
        if (!response.ok) {
          refreshFailed = true;
          return;
        }
        var data = await response.json();
        if (seq !== requestSeq || !isLiveThreadLocation(chatId)) return;
        if (!data || !data.ok) {
          refreshFailed = true;
          return;
        }
        if (data.version && handleServerVersion(data.version)) return;
        await settleThinkingBeforeReply(data, chatId);
        if (seq !== requestSeq || !isLiveThreadLocation(chatId)) return;
        var oldThreadBeforeLive = document.querySelector('.app > .main .thread');
        var liveLockedBefore = Boolean(readingLockForChat(chatId));
        var liveWasNearBottom = oldThreadBeforeLive ? !liveLockedBefore && threadNearBottom(oldThreadBeforeLive) : true;
        var skipRevealForRefresh = Boolean(liveState.pendingAway || !unreadPageFocused || document.hidden);
        var applied = await applyLiveChatFragments(new URL(location.href), data, chatId, seq, {
          skipReveal: skipRevealForRefresh,
          silent: liveOpeningChat,
          opening: liveOpeningChat,
        });
        if (seq !== requestSeq || !isLiveThreadLocation(chatId)) return;
        syncThinkingSnapshot(Array.isArray(data.thinking) ? data.thinking : [], chatId);
        syncRetainedThinkingForChat(data.retainedThinking || null, chatId);
        if (applied) {
          refreshOk = true;
          liveState.pendingAway = false;
          if (data.mainHtml && !location.search) paneCache['chat-' + chatId] = { html: String(data.mainHtml).trim(), view: 'view-thread' };
          var liveChatKey = String(chatId);
          var liveAway = unreadAwayChatId === liveChatKey || !unreadPageFocused || document.hidden;
          processLiveUnreadHighlights(chatId, data.unreadAfterId, {
            opening: liveOpeningChat,
            away: liveAway,
            wasNearBottom: liveWasNearBottom,
          });
          if (unreadAwayChatId === liveChatKey) unreadAwayChatId = null;
        }
      } else {
        if (typeof AbortController === 'function') {
          sideAbort = new AbortController();
          sidebarSyncState.abort = sideAbort;
          sideTimeout = window.setTimeout(function () {
            try {
              sideAbort.abort();
            } catch (error) {
              /* already aborted */
            }
          }, SIDEBAR_REFRESH_TIMEOUT_MS);
        }
        var returnTo = location.pathname + location.search;
        var sideFetchOpts = {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'text/html', 'X-Relay-Client': CLIENT_ID },
        };
        if (sideAbort) sideFetchOpts.signal = sideAbort.signal;
        var sideResponse = await fetch('/api/owner/sidebar?return_to=' + encodeURIComponent(returnTo), sideFetchOpts);
        if (seq !== requestSeq || location.pathname + location.search !== refreshPath) return;
        if (!sideResponse.ok) {
          refreshFailed = true;
          return;
        }
        if (sideResponse.redirected && /\/login(?:[?#]|$)/.test(sideResponse.url || '')) return;
        var sideVersion = sideResponse.headers.get('x-relay-version') || '';
        if (sideVersion && handleServerVersion(sideVersion)) return;
        var sideHtml = await sideResponse.text();
        if (seq !== requestSeq || location.pathname + location.search !== refreshPath) return;
        var parsedSidebar = parseElementFromHtml(sideHtml);
        if (!parsedSidebar || !parsedSidebar.classList || !parsedSidebar.classList.contains('sidebar')) {
          refreshFailed = true;
          return;
        }
        refreshOk = true;
        await replaceSidebarHtml(sideHtml, { silent: Boolean(liveState.pendingAway || document.hidden) });
        if (seq !== requestSeq || location.pathname + location.search !== refreshPath) return;
        liveState.pendingAway = false;
      }
    } catch (error) {
      if (seq === requestSeq && location.pathname + location.search === refreshPath && !isUpdatePending()) refreshFailed = true;
    } finally {
      if (sideTimeout) window.clearTimeout(sideTimeout);
      if (sideAbort && sidebarSyncState.abort === sideAbort) sidebarSyncState.abort = null;
      var sameRefreshLocation = seq === requestSeq && location.pathname + location.search === refreshPath && !isUpdatePending();
      var finalOk = refreshOk || !refreshFailed;
      if (sideSyncAttempt) {
        if (sameRefreshLocation) finishSidebarSyncIndicator(sideSyncAttempt, finalOk);
        else cancelSidebarSyncIndicator(sideSyncAttempt);
      }
      if (syncAttempt) {
        if (sameRefreshLocation) finishChatSyncIndicator(syncAttempt, finalOk);
        else cancelChatSyncIndicator();
      }
      finishLoading(seq);
    }
  }


  function openLiveSource(reopen) {
    if (!window.EventSource) return;
    if (liveState.sse) {
      if (!reopen && liveState.sse.readyState !== 2) return;
      try {
        liveState.sse.close();
      } catch (error) {
        /* already closed */
      }
      liveState.sse = null;
    }
    var source = new EventSource('/api/events?client=' + encodeURIComponent(CLIENT_ID));
    liveState.sse = source;
    source.addEventListener('open', function () {
      if (liveState.sse !== source) return;
      checkServerVersion();
      refreshPresence();
      if (liveState.connectedOnce && Date.now() - lastResumeRefreshAt > 300) requestResumeRefresh(60);
      liveState.connectedOnce = true;
    });
    source.addEventListener('update', function (event) {
      cancelQuickPullGesture();
      var payload = null;
      try {
        payload = JSON.parse(event.data);
      } catch (error) {
        return;
      }
      if (payload && payload.version && handleServerVersion(payload.version)) return;
      if (payload && payload.type === 'thinking') {
        handleThinkingEvent(payload);
        return;
      }
      if (!payload || (payload.type !== 'chat' && payload.type !== 'keys' && payload.type !== 'retention' && payload.type !== 'presence')) return;
      if (payload.type === 'presence') {
        if (!document.hidden) refreshPresence();
        return;
      }
      if (payload.type === 'retention') invalidateChatPaneCache();
      if (document.hidden) {
        liveState.pending = true;
        liveState.pendingAway = true;
        return;
      }
      if (payload.type !== 'retention') refreshPresence();
      scheduleLiveRefresh(60);
    });
    source.addEventListener('error', function () {
      if (liveState.sse !== source) return;
      if (!document.hidden) scheduleLiveRefresh(1000);
    });
  }

  function requestResumeRefresh(delay) {
    if (!document.querySelector('.app') || document.hidden || !livePath()) return;
    if (navigationInFlight > 0) {
      liveState.pending = true;
      return;
    }
    if (resumeRefreshTimer) window.clearTimeout(resumeRefreshTimer);
    resumeRefreshTimer = window.setTimeout(function () {
      resumeRefreshTimer = null;
      runResumeRefresh();
    }, delay || 0);
  }

  function runResumeRefresh() {
    if (!document.querySelector('.app') || document.hidden || !livePath()) return;
    if (navigationInFlight > 0) {
      liveState.pending = true;
      return;
    }
    if (activeFormSubmission()) {
      liveState.pending = true;
      schedulePendingSendReconcile(0);
      return;
    }
    if (sidebarMenuOpen()) {
      liveState.pending = true;
      return;
    }
    if (liveState.timer) {
      window.clearTimeout(liveState.timer);
      liveState.timer = null;
    }
    if (sidebarSyncState.abort) {
      try {
        sidebarSyncState.abort.abort();
      } catch (error) {
        /* already aborted */
      }
      sidebarSyncState.abort = null;
    }
    if (liveState.loading) {
      requestSeq += 1;
      liveState.loading = false;
    }
    lastResumeRefreshAt = Date.now();
    if (location.pathname === '/start') {
      liveState.pending = false;
      runLiveRefresh(true);
    } else {
      if (!liveRefreshSafe()) {
        liveState.pending = true;
        return;
      }
      liveState.pending = false;
      runLiveRefresh(false);
    }
  }

  function handleLivePushMessage(event) {
    cancelQuickPullGesture();
    var data = event && event.data;
    if (!data || data.type !== 'relay-push') return;
    if (data.open) handlePushOpen(data);
    if (document.hidden) {
      liveState.pending = true;
      return;
    }
    refreshPresence();
    requestResumeRefresh(0);
  }

  function setupLiveUpdates() {
    if (!document.querySelector('.app')) return;
    setupUnreadHighlightTracking();
    openLiveSource(false);
    // A blocked refresh (open menu, draft, hidden tab) retries on its own
    // instead of waiting for a focus or visibility change.
    window.setInterval(function () {
      if (!liveState.pending || document.hidden || liveState.loading) return;
      if (!liveRefreshSafe()) return;
      liveState.pending = false;
      scheduleLiveRefresh(30);
    }, LIVE_RETRY_MS);
    // Slow fallback poll in case the SSE connection stalls without an error.
    window.setInterval(function () {
      if (document.hidden || liveState.loading) return;
      if (!document.querySelector('.app') || !livePath()) return;
      scheduleLiveRefresh(0);
    }, LIVE_POLL_MS);
    // Presence is tiny and independent of the current screen, so keep it fresh
    // on every app page (including Settings/Keys/New chat) while visible.
    window.setInterval(function () {
      if (!document.hidden) refreshPresence();
    }, PRESENCE_POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      var wasHidden = hiddenAt;
      hiddenAt = 0;
      if (wasHidden || !liveState.sse || liveState.sse.readyState === 2) openLiveSource(true);
      refreshPresence();
      requestResumeRefresh(0);
    });
    window.addEventListener('focus', function () {
      if (document.hidden) return;
      if (!liveState.sse || liveState.sse.readyState === 2) openLiveSource(false);
      refreshPresence();
      requestResumeRefresh(0);
    });
    window.addEventListener('pageshow', function (event) {
      if (!event.persisted && Date.now() - pageLoadedAt < 1500) return;
      if (event.persisted || !liveState.sse || liveState.sse.readyState === 2) openLiveSource(true);
      refreshPresence();
      requestResumeRefresh(0);
    });
    window.addEventListener('online', function () {
      updateSidebarSyncPillLabel();
      if (document.hidden) return;
      openLiveSource(true);
      refreshPresence();
      requestResumeRefresh(0);
    });
    window.addEventListener('offline', function () {
      updateSidebarSyncPillLabel();
    });
    if (!livePushBound && navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === 'function') {
      livePushBound = true;
      navigator.serviceWorker.addEventListener('message', handleLivePushMessage);
    }
    document.addEventListener('focusout', function () {
      window.setTimeout(function () {
        if (liveState.pending && liveRefreshSafe()) {
          liveState.pending = false;
          scheduleLiveRefresh(30);
        }
      }, 0);
    });
    if (!document._relayIncomingRetryBound) {
      document._relayIncomingRetryBound = true;
      document.addEventListener('click', function (event) {
        var retry = event.target && event.target.closest ? event.target.closest('[data-incoming-retry]') : null;
        if (retry) {
          event.preventDefault();
          retryThreadIncoming(retry);
          return;
        }
        var sideRetry = event.target && event.target.closest ? event.target.closest('[data-sidebar-sync-retry]') : null;
        if (sideRetry) {
          event.preventDefault();
          retrySidebarSync(sideRetry);
        }
      });
    }
  }

  var SIDEBAR_DEFAULT_WIDTH = 392;
  var SIDEBAR_MAX_WIDTH = 448;

  function isPhoneViewport() {
    return Boolean(window.matchMedia && window.matchMedia('(max-width: 720px)').matches);
  }

  var mobileNavPillGlobalBound = false;
  var mobileNavPillObserver = null;
  var mobileNavPillObserved = null;
  var mobileNavPillLastWidth = null;
  var mobileNavPillFlipTimer = null;
  var mobileNavPillFlipGeneration = 0;

  function resetMobileNavPillWidthTransition(pill) {
    mobileNavPillFlipGeneration += 1;
    if (mobileNavPillFlipTimer) window.clearTimeout(mobileNavPillFlipTimer);
    mobileNavPillFlipTimer = null;
    if (pill) {
      pill.style.removeProperty('width');
      pill.style.removeProperty('overflow');
    }
  }

  // Fluid re-centering: CSS keeps the pill centred (left 50% + translateX(-50%)),
  // so a tab switch that changes pill width would snap its edges to the new
  // width. ResizeObserver catches the width change after layout, pins the pill
  // back to its previous width instantly, then transitions width to the new
  // width, so both edges slide fluidly while the centre stays put.
  function mobileNavPillWidthChanged() {
    var pill = mobileNavPillElement();
    if (!pill || !document.body.classList.contains('mobile-nav-pill-active')) {
      resetMobileNavPillWidthTransition(pill);
      mobileNavPillLastWidth = null;
      return;
    }
    var width = pill.getBoundingClientRect().width;
    if (!width) return;
    var prevWidth = pill.style.width ? width : mobileNavPillLastWidth;
    mobileNavPillLastWidth = width;
    if (prevWidth === null || prevWidth === width) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    pill.style.transition = 'none';
    pill.style.width = prevWidth + 'px';
    pill.style.overflow = 'hidden';
    void pill.offsetWidth;
    pill.style.removeProperty('transition');
    pill.style.width = width + 'px';
    var generation = ++mobileNavPillFlipGeneration;
    if (mobileNavPillFlipTimer) window.clearTimeout(mobileNavPillFlipTimer);
    mobileNavPillFlipTimer = window.setTimeout(function () {
      if (generation !== mobileNavPillFlipGeneration) return;
      mobileNavPillFlipTimer = null;
      pill.style.removeProperty('width');
      pill.style.removeProperty('overflow');
      mobileNavPillLastWidth = pill.getBoundingClientRect().width || width;
    }, 320);
  }

  function observeMobileNavPill(pill) {
    if (!pill || mobileNavPillObserved === pill) return;
    if (mobileNavPillObserver) mobileNavPillObserver.disconnect();
    mobileNavPillObserved = pill;
    mobileNavPillLastWidth = null;
    if (typeof ResizeObserver === 'function') {
      mobileNavPillObserver = new ResizeObserver(mobileNavPillWidthChanged);
      mobileNavPillObserver.observe(pill);
    }
  }

  function mobileNavPillElement() {
    return document.querySelector('.sidebar-head .head-actions[data-mobile-nav-pill="1"]');
  }

  function positionMobileNavNewGroupPanel() {
    var pill = mobileNavPillElement();
    var panel = pill && pill.querySelector('[data-new-group-panel]');
    if (!pill || !panel) return;
    var menu = pill.querySelector('[data-new-group-menu]');
    if (!menu || !menu.open || !document.body.classList.contains('mobile-nav-pill-active')) {
      ['width', 'left', 'top', 'right', 'bottom', 'transform'].forEach(function (prop) {
        panel.style.removeProperty(prop);
      });
      return;
    }
    var vv = window.visualViewport;
    var vw = vv ? vv.width : window.innerWidth;
    var vh = vv ? vv.height : window.innerHeight;
    var vLeft = vv ? vv.offsetLeft : 0;
    var vTop = vv ? vv.offsetTop : 0;
    var margin = 10;
    var pillRect = pill.getBoundingClientRect();
    var panelWidth = Math.min(272, vw - margin * 2);
    panel.style.width = panelWidth + 'px';
    var panelHeight = panel.offsetHeight;
    var desiredLeft = pillRect.left + pillRect.width / 2 - panelWidth / 2;
    var left = Math.max(vLeft + margin, Math.min(vLeft + vw - panelWidth - margin, desiredLeft));
    var aboveTop = pillRect.top - 10 - panelHeight;
    var belowTop = pillRect.bottom + 10;
    var top;
    if (aboveTop >= vTop + margin && aboveTop + panelHeight <= vTop + vh - margin) top = aboveTop;
    else if (belowTop >= vTop + margin && belowTop + panelHeight <= vTop + vh - margin) top = belowTop;
    else top = Math.max(vTop + margin, Math.min(vTop + vh - panelHeight - margin, aboveTop));
    var boxLeft = pillRect.left + (pill.clientLeft || 0);
    var boxTop = pillRect.top + (pill.clientTop || 0);
    panel.style.left = Math.round(left - boxLeft) + 'px';
    panel.style.top = Math.round(top - boxTop) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.transform = 'none';
  }

  function syncMobileNavPill() {
    var pill = mobileNavPillElement();
    var active = Boolean(pill) && isPhoneViewport() && document.body.classList.contains('view-list');
    document.body.classList.toggle('mobile-nav-pill-active', active);
    if (!active) {
      resetMobileNavPillWidthTransition(pill);
      mobileNavPillLastWidth = null;
    } else if (pill && (pill.style.width || mobileNavPillFlipTimer)) {
      // A tab/group change arrived mid-animation: drop the old target and let
      // ResizeObserver apply a fresh FLIP from the currently rendered width.
      resetMobileNavPillWidthTransition(pill);
    }
    if (active) observeMobileNavPill(pill);
    if (active && pill.querySelector('[data-new-group-menu][open]')) positionMobileNavNewGroupPanel();
  }

  function setupMobileNavPill() {
    if (!mobileNavPillGlobalBound) {
      mobileNavPillGlobalBound = true;
      window.addEventListener('resize', function () {
        syncMobileNavPill();
        positionMobileNavNewGroupPanel();
      });
      window.addEventListener('orientationchange', function () {
        window.setTimeout(function () {
          syncMobileNavPill();
          positionMobileNavNewGroupPanel();
        }, 60);
      });
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', positionMobileNavNewGroupPanel);
        window.visualViewport.addEventListener('scroll', positionMobileNavNewGroupPanel);
      }
    }
    syncMobileNavPill();
  }

  function clampSidebarWidth(value) {
    var n = Number(value);
    if (!Number.isFinite(n)) return SIDEBAR_DEFAULT_WIDTH;
    return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_DEFAULT_WIDTH, Math.round(n)));
  }

  function setSidebarWidth(value) {
    var clamped = clampSidebarWidth(value);
    if (clamped <= SIDEBAR_DEFAULT_WIDTH) document.documentElement.style.removeProperty('--sidebar-width');
    else document.documentElement.style.setProperty('--sidebar-width', clamped + 'px');
    return clamped;
  }

  function currentSidebarWidth() {
    var raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'));
    if (Number.isFinite(raw)) return raw;
    var sidebar = document.querySelector('.sidebar');
    return sidebar ? sidebar.getBoundingClientRect().width : SIDEBAR_DEFAULT_WIDTH;
  }

  function persistSidebarWidth(width) {
    try {
      if (width <= SIDEBAR_DEFAULT_WIDTH) window.localStorage.removeItem('relay-sidebar-width');
      else window.localStorage.setItem('relay-sidebar-width', String(Math.round(width)));
    } catch (error) {
      /* private mode: width lasts for this page only */
    }
  }

  function sidebarHidden() {
    return document.documentElement.dataset.sidebarHidden === '1';
  }

  function syncSidebarUi() {
    var hidden = sidebarHidden();
    document.querySelectorAll('[data-action="toggle-sidebar"]').forEach(function (button) {
      button.setAttribute('aria-label', hidden ? 'Show sidebar' : 'Hide sidebar');
      button.setAttribute('title', hidden ? 'Show sidebar' : 'Hide sidebar');
      button.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    });
  }

  function toggleSidebar() {
    if (isPhoneViewport()) return;
    var hidden = !sidebarHidden();
    if (hidden) document.documentElement.dataset.sidebarHidden = '1';
    else delete document.documentElement.dataset.sidebarHidden;
    try {
      if (hidden) window.localStorage.setItem('relay-sidebar-hidden', '1');
      else window.localStorage.removeItem('relay-sidebar-hidden');
    } catch (error) {
      /* private mode */
    }
    syncSidebarUi();
  }

  function resetSidebarWidth() {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    try {
      window.localStorage.removeItem('relay-sidebar-width');
    } catch (error) {
      /* private mode */
    }
  }

  function setupSidebar() {
    try {
      var storedWidth = Number(window.localStorage.getItem('relay-sidebar-width') || 0);
      if (Number.isFinite(storedWidth) && storedWidth > SIDEBAR_DEFAULT_WIDTH) setSidebarWidth(storedWidth);
      if (window.localStorage.getItem('relay-sidebar-hidden') === '1') {
        document.documentElement.dataset.sidebarHidden = '1';
      }
    } catch (error) {
      /* private mode: defaults */
    }

    var drag = null;
    document.addEventListener('pointerdown', function (event) {
      if (event.button !== 0 || isPhoneViewport()) return;
      var handle = event.target && event.target.closest ? event.target.closest('[data-sidebar-resizer]') : null;
      if (!handle) return;
      var sidebar = handle.closest('.sidebar');
      if (!sidebar) return;
      event.preventDefault();
      drag = { startX: event.clientX, startWidth: sidebar.getBoundingClientRect().width };
      document.body.classList.add('resizing-sidebar');
      if (handle.setPointerCapture && event.pointerId != null) {
        try {
          handle.setPointerCapture(event.pointerId);
        } catch (error) {
          /* pointer capture is optional */
        }
      }
    });
    document.addEventListener('pointermove', function (event) {
      if (!drag) return;
      event.preventDefault();
      setSidebarWidth(drag.startWidth + (event.clientX - drag.startX));
    });
    function endDrag() {
      if (!drag) return;
      drag = null;
      document.body.classList.remove('resizing-sidebar');
      persistSidebarWidth(currentSidebarWidth());
    }
    document.addEventListener('pointerup', endDrag);
    document.addEventListener('pointercancel', endDrag);
    document.addEventListener('dblclick', function (event) {
      var handle = event.target && event.target.closest ? event.target.closest('[data-sidebar-resizer]') : null;
      if (!handle || isPhoneViewport()) return;
      event.preventDefault();
      resetSidebarWidth();
    });
    document.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('[data-action="toggle-sidebar"]') : null;
      if (!button) return;
      event.preventDefault();
      toggleSidebar();
    });
    syncSidebarUi();
  }

  function shortcutItems() {
    var source = (window.RelayShortcuts && Array.isArray(window.RelayShortcuts.groups) ? window.RelayShortcuts.groups : []);
    var items = [];
    source.forEach(function (group) {
      (group.items || []).forEach(function (item) {
        if (item && item.match) items.push(item);
      });
    });
    return items;
  }

  function shortcutMatches(item, event) {
    var match = item.match;
    if (!match || match.context === 'composer') return false;
    if (match.desktopOnly && isPhoneViewport()) return false;
    var mod = event.metaKey || event.ctrlKey;
    if (match.mod) {
      if (!mod || event.altKey || event.shiftKey) return false;
    } else {
      if (mod || event.altKey) return false;
      if (event.shiftKey && match.key !== '?') return false;
    }
    if (match.code && event.code) return event.code === match.code;
    if (match.key === 'Escape') return event.key === 'Escape';
    return String(event.key || '').toLowerCase() === String(match.key || '').toLowerCase();
  }

  function inHorizontalScroller(target) {
    var el = target && target.nodeType === 1 ? target : null;
    while (el && el !== document.body && el !== document.documentElement) {
      var style = window.getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1) return true;
      el = el.parentElement;
    }
    var root = document.scrollingElement || document.documentElement;
    return Boolean(root && root.scrollWidth > root.clientWidth + 1);
  }

  function hasNonEmptyTextSelection() {
    var selection = window.getSelection ? window.getSelection() : null;
    return Boolean(selection && !selection.isCollapsed && String(selection).trim());
  }

  function tabShortcutBlocked(target) {
    if (typingInField(target) || typingInField(document.activeElement)) return true;
    if (hasOpenModal() || chatSelection.active) return true;
    if (document.body.classList.contains('share-sheet-open') || document.body.classList.contains('sidebar-menu-open') || document.body.classList.contains('drawer-open')) return true;
    var searchOverlay = document.querySelector('[data-sidebar-search]');
    if (searchOverlay && searchOverlay.classList.contains('open')) return true;
    var searchPanel = document.querySelector('[data-chat-panel="search"]');
    if (searchPanel && !searchPanel.hidden) return true;
    var filter = document.getElementById('chat-filter');
    if (filter && filter.value.trim() !== '') return true;
    if (document.querySelector('details.menu[open], details.chat-row-menu[open], details.new-group-menu[open]')) return true;
    var paste = document.querySelector('.paste-form');
    if (paste && !paste.hidden) return true;
    if (hasNonEmptyTextSelection()) return true;
    return inHorizontalScroller(target);
  }

  function sidebarNavigableRows() {
    var panel = document.querySelector('[data-chat-panel="' + activeChatTab + '"]:not([hidden])');
    if (!panel) return [];
    var selector = activeChatTab === 'docs' ? '.doc-row-shell[data-doc-id] > a.doc-row' : '.chat-row-shell[data-chat-id] > a.chat-row, .chat-unread-row[data-unread-chat]';
    return Array.prototype.filter.call(panel.querySelectorAll(selector), function (row) {
      return row.getClientRects().length > 0;
    });
  }

  function focusAdjacentSidebarRow(direction) {
    var rows = sidebarNavigableRows();
    if (!rows.length) return false;
    var active = document.activeElement;
    var index = rows.indexOf(active);
    if (index === -1) {
      for (var i = 0; i < rows.length; i += 1) {
        var shell = rows[i].closest('.chat-row-shell, .doc-row-shell');
        if (rows[i].classList.contains('is-selected') || (shell && shell.classList.contains('is-selected'))) {
          index = i;
          break;
        }
      }
    }
    var nextIndex = index === -1 ? (direction > 0 ? 0 : rows.length - 1) : (index + direction + rows.length) % rows.length;
    rows[nextIndex].focus({ preventScroll: true });
    rows[nextIndex].scrollIntoView({ block: 'nearest' });
    return true;
  }

  function rowShortcutBlocked(target) {
    if (typingInField(target) || typingInField(document.activeElement)) return true;
    if (hasOpenModal() || chatSelection.active) return true;
    if (document.body.classList.contains('share-sheet-open') || document.body.classList.contains('sidebar-menu-open') || document.body.classList.contains('drawer-open')) return true;
    var searchOverlay = document.querySelector('[data-sidebar-search]');
    if (searchOverlay && searchOverlay.classList.contains('open')) return true;
    var searchPanel = document.querySelector('[data-chat-panel="search"]');
    if (searchPanel && !searchPanel.hidden) return true;
    var filter = document.getElementById('chat-filter');
    if (filter && filter.value.trim() !== '') return true;
    if (document.querySelector('details.menu[open], details.chat-row-menu[open], details.new-group-menu[open]')) return true;
    if (hasNonEmptyTextSelection()) return true;
    return false;
  }

  function closeNewChatGroupChooser(restoreFocus) {
    var modal = document.querySelector('[data-group-picker-modal]');
    if (!modal || modal.hidden) return false;
    var trigger = modal._relayTrigger;
    modal.hidden = true;
    modal._relayTrigger = null;
    document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && typeof trigger.focus === 'function') {
      trigger.focus({ preventScroll: true });
    }
    return true;
  }

  function openNewQuickChat() {
    var quickField = document.querySelector('.quick-chat-form .composer-input');
    if (location.pathname === '/quick/new' && quickField) {
      quickField.focus({ preventScroll: true });
      return;
    }
    navigateTo('/quick/new');
  }

  function openNewChatGroupChooser() {
    var modal = document.querySelector('[data-group-picker-modal]');
    if (!modal) {
      var topic = document.querySelector('.composer-row .composer-input');
      var onNew = (window.location.pathname === '/start' || window.location.pathname === '/new') && topic && topic.offsetParent !== null;
      if (onNew) topic.focus();
      else navigateTo('/new');
      return;
    }
    closeOpenPanel();
    modal._relayTrigger = document.activeElement;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    var options = Array.prototype.slice.call(modal.querySelectorAll('[data-group-picker-option]'));
    var currentGroup = window.location.pathname === '/new' ? new URLSearchParams(window.location.search).get('group') || '' : '';
    var target = currentGroup
      ? options.find(function (option) {
          return option.getAttribute('data-group-id') === currentGroup;
        })
      : null;
    if (!target) target = options[0] || null;
    if (target) target.focus({ preventScroll: true });
  }

  function setupNewChatGroupChooser() {
    var modal = document.querySelector('[data-group-picker-modal]');
    if (!modal || modal._relayNewChatGroupsBound) return;
    modal._relayNewChatGroupsBound = true;
    var closeBtn = modal.querySelector('[data-group-picker-close]');
    if (closeBtn) closeBtn.addEventListener('click', function () { closeNewChatGroupChooser(true); });
    modal.addEventListener('keydown', function (event) {
      if (modal.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeNewChatGroupChooser(true);
        return;
      }
      var options = Array.prototype.slice.call(modal.querySelectorAll('[data-group-picker-option]'));
      if (!options.length) return;
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      var index = options.indexOf(document.activeElement);
      if (event.key === 'Home') index = 0;
      else if (event.key === 'End') index = options.length - 1;
      else if (event.key === 'ArrowDown') index = index < 0 ? 0 : (index + 1) % options.length;
      else index = index < 0 ? options.length - 1 : (index - 1 + options.length) % options.length;
      options[index].focus({ preventScroll: true });
    });
    modal.addEventListener('click', function (event) {
      var option = event.target && event.target.closest ? event.target.closest('[data-group-picker-option]') : null;
      if (!option) return;
      var href = option.getAttribute('href') || '';
      var same = href === window.location.pathname + window.location.search;
      closeNewChatGroupChooser(false);
      if (same) {
        event.preventDefault();
        var field = document.querySelector('#topic, .composer-row .composer-input');
        if (field) field.focus({ preventScroll: true });
      }
    });
  }

  function closeShortcutsDialog(restoreFocus) {
    var modal = document.querySelector('[data-shortcuts-modal]');
    if (!modal || modal.hidden) return false;
    var trigger = modal._relayTrigger;
    modal.hidden = true;
    modal._relayTrigger = null;
    document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && typeof trigger.focus === 'function') {
      trigger.focus({ preventScroll: true });
    }
    return true;
  }

  function openShortcuts() {
    var modal = document.querySelector('[data-shortcuts-modal]');
    if (!modal) return;
    closeOpenPanel();
    modal._relayTrigger = document.activeElement;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    var close = modal.querySelector('[data-shortcuts-close]');
    if (close) close.focus({ preventScroll: true });
  }

  function dismissTopmostOverlayByEscape(event) {
    if (closeAttachmentPreview(true)) return true;
    if (closeNewChatGroupChooser(true)) return true;
    if (closeShortcutsDialog(true)) return true;
    var shortenModal = document.querySelector('[data-shorten-modal]');
    if (shortenModal && !shortenModal.hidden) {
      closeShortenModal(shortenModal, true);
      return true;
    }
    if (shareSheetOpen) {
      closeShareSheet(true);
      return true;
    }
    if (closeInviteDialog(true)) return true;
    if (closeEndChatDialog(true)) return true;
    if (closeShareDeleteDialog(true)) return true;
    if (dismissSidebarSyncPopover(true)) return true;
    var agentStrip = document.querySelector('[data-agent-strip]');
    var agentSheet = document.querySelector('[data-agent-sheet]');
    if (agentStrip && agentSheet && !agentSheet.hidden) {
      closeAgentSheet(agentStrip, agentSheet);
      return true;
    }
    var updateModal = document.querySelector('[data-update-modal]');
    if (updateModal && !updateModal.hidden) {
      dismissUpdatePrompt();
      return true;
    }
    if (closeSidebarMenu(true)) return true;
    if (closeSearch()) return true;
    if (drawerOpen()) {
      closeDrawer();
      return true;
    }
    if (event && event._relayMenuClosed) return true;
    if (chatSelection.active) {
      exitChatSelection();
      resumePendingLiveRefresh();
      return true;
    }
    if (closeOpenPanel()) return true;
    if (closePaste()) return true;
    return false;
  }

  function setupShortcuts() {
    document.addEventListener('click', function (event) {
      var trigger = event.target && event.target.closest ? event.target.closest('[data-action="open-shortcuts"]') : null;
      if (trigger) {
        event.preventDefault();
        openShortcuts();
        return;
      }
      var close = event.target && event.target.closest ? event.target.closest('[data-shortcuts-close]') : null;
      if (close) {
        event.preventDefault();
        closeShortcutsDialog(true);
        return;
      }
    });
    document.addEventListener('keydown', function (event) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.repeat) return;
      var items = shortcutItems();
      var active = document.activeElement;
      var inField = typingInField(event.target) || typingInField(active);
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        if (!shortcutMatches(item, event)) continue;
        if (inField && !item.match.allowInField) {
          // The empty new-chat topic box is focused automatically; let "?" open
          // the shortcut sheet there until the user starts typing a topic.
          var emptyTopic = item.id === 'shortcuts' && active && active.id === 'topic' && active.value === '';
          if (!emptyTopic) continue;
        }
        if (item.id === 'prev-tab' || item.id === 'next-tab') {
          if (!document.querySelector('.chat-tabs') || tabShortcutBlocked(event.target)) continue;
          var direction = item.id === 'next-tab' ? 1 : -1;
          var tabIndex = CHAT_TAB_ORDER.indexOf(activeChatTab);
          if (tabIndex === -1) tabIndex = 0;
          var nextTab = CHAT_TAB_ORDER[(tabIndex + direction + CHAT_TAB_ORDER.length) % CHAT_TAB_ORDER.length];
          event.preventDefault();
          activateChatTab(nextTab, { direction: direction });
          if (active && active.closest && active.closest('.chat-tabs')) {
            var nextTabButton = document.querySelector('[data-chat-tab="' + nextTab + '"]');
            if (nextTabButton) nextTabButton.focus({ preventScroll: true });
          }
          return;
        }
        if (item.id === 'prev-chat' || item.id === 'next-chat') {
          if (rowShortcutBlocked(event.target)) continue;
          var rowDirection = item.id === 'next-chat' ? 1 : -1;
          if (focusAdjacentSidebarRow(rowDirection)) event.preventDefault();
          return;
        }
        if (item.id === 'search') {
          event.preventDefault();
          openSearch({ select: true });
          return;
        }
        if (item.id === 'shortcuts') {
          event.preventDefault();
          openShortcuts();
          return;
        }
        if (item.id === 'toggle-sidebar') {
          event.preventDefault();
          toggleSidebar();
          return;
        }
        if (item.id === 'toggle-groups') {
          if (hasOpenModal() || document.body.classList.contains('sidebar-menu-open')) return;
          if (!toggleAllGroups()) return;
          event.preventDefault();
          return;
        }
        if (item.id === 'new-chat') {
          if (hasOpenModal() || document.body.classList.contains('sidebar-menu-open')) return;
          event.preventDefault();
          openNewChatGroupChooser();
          return;
        }
        if (item.id === 'new-quick-chat') {
          if (hasOpenModal() || document.body.classList.contains('sidebar-menu-open')) return;
          event.preventDefault();
          openNewQuickChat();
          return;
        }
        if (item.id === 'escape') {
          if (dismissTopmostOverlayByEscape(event)) {
            event.preventDefault();
            return;
          }
          if (window.location.pathname === '/settings') {
            event.preventDefault();
            navigateTo('/start');
          }
          return;
        }
      }
    });
  }

  var attachmentPdfJsPromise = null;
  var attachmentPdfThumbObserver = null;
  var attachmentPdfThumbQueue = [];
  var attachmentPdfThumbActive = 0;
  var ATTACHMENT_PDF_THUMB_CONCURRENCY = 1;
  var ATTACHMENT_PREVIEW_CLOSE_MS = 240;
  var attachmentPreviewState = { token: 0, trigger: null, pdf: null, closeTimer: 0 };

  function attachmentAssetVersionQuery() {
    var version = loadedAssetVersionValue();
    return version ? '?v=' + encodeURIComponent(version) : '';
  }

  function ensureAttachmentPdfJs() {
    if (window.pdfjsLib) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.js' + attachmentAssetVersionQuery();
      return Promise.resolve(window.pdfjsLib);
    }
    if (attachmentPdfJsPromise) return attachmentPdfJsPromise;
    attachmentPdfJsPromise = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = '/vendor/pdfjs/pdf.min.js' + attachmentAssetVersionQuery();
      script.async = true;
      script.onload = function () {
        if (window.pdfjsLib) {
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.js' + attachmentAssetVersionQuery();
          resolve(window.pdfjsLib);
        } else {
          attachmentPdfJsPromise = null;
          reject(new Error('pdfjs_unavailable'));
        }
      };
      script.onerror = function () {
        attachmentPdfJsPromise = null;
        script.remove();
        reject(new Error('pdfjs_unavailable'));
      };
      document.head.appendChild(script);
    });
    return attachmentPdfJsPromise;
  }

  function fetchAttachmentBytes(url) {
    return fetch(url, { credentials: 'same-origin' }).then(function (response) {
      if (!response.ok) throw new Error('attachment_unavailable');
      return response.arrayBuffer();
    });
  }

  function renderAttachmentPdfThumb(anchor, sourceFile) {
    var canvas = anchor ? anchor.querySelector('canvas[data-pdf-thumb]') : null;
    if (!canvas) return Promise.resolve();
    var bytesPromise = sourceFile && typeof sourceFile.arrayBuffer === 'function'
      ? sourceFile.arrayBuffer()
      : fetchAttachmentBytes(anchor.getAttribute('href') || '');
    return ensureAttachmentPdfJs().then(function (pdfjs) {
      return bytesPromise.then(function (buffer) {
        return pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
      });
    }).then(function (pdf) {
      var cleanup = function () {
        try { pdf.destroy(); } catch (error) { /* ignore */ }
      };
      return pdf.getPage(1).then(function (page) {
        var base = page.getViewport({ scale: 1 });
        var width = Math.max(120, anchor.clientWidth || 300);
        var height = Math.max(120, anchor.clientHeight || 200);
        var fit = Math.min((width - 24) / base.width, (height - 24) / base.height);
        if (!isFinite(fit) || fit <= 0) fit = Math.min(width / base.width, height / base.height);
        var cssViewport = page.getViewport({ scale: fit });
        var ratio = Math.min(2, window.devicePixelRatio || 1);
        var renderViewport = page.getViewport({ scale: fit * ratio });
        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        canvas.style.width = Math.max(1, Math.floor(cssViewport.width)) + 'px';
        canvas.style.height = Math.max(1, Math.floor(cssViewport.height)) + 'px';
        var ctx = canvas.getContext('2d', { alpha: false });
        return page.render({ canvasContext: ctx, viewport: renderViewport }).promise.then(function () {
          anchor.classList.add('is-thumb-loaded');
        });
      }).then(cleanup, function (error) { cleanup(); throw error; });
    });
  }

  function processAttachmentPdfThumbQueue() {
    while (attachmentPdfThumbActive < ATTACHMENT_PDF_THUMB_CONCURRENCY && attachmentPdfThumbQueue.length) {
      (function (anchor) {
        attachmentPdfThumbActive += 1;
        renderAttachmentPdfThumb(anchor).catch(function () {}).then(function () {
          attachmentPdfThumbActive -= 1;
          processAttachmentPdfThumbQueue();
        });
      })(attachmentPdfThumbQueue.shift());
    }
  }

  function queueAttachmentPdfThumb(anchor) {
    if (!anchor || anchor.getAttribute('data-pdf-thumb-bound') === 'done') return;
    anchor.setAttribute('data-pdf-thumb-bound', 'done');
    attachmentPdfThumbQueue.push(anchor);
    processAttachmentPdfThumbQueue();
  }

  function observeAttachmentThumbs(root) {
    var scope = root || document;
    var anchors = scope.querySelectorAll ? scope.querySelectorAll('[data-attachment-preview][data-preview-kind="pdf"]:not([data-pdf-thumb-bound])') : [];
    if (!anchors.length) return;
    if (!('IntersectionObserver' in window)) {
      Array.prototype.forEach.call(anchors, queueAttachmentPdfThumb);
      return;
    }
    if (!attachmentPdfThumbObserver) {
      attachmentPdfThumbObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          attachmentPdfThumbObserver.unobserve(entry.target);
          queueAttachmentPdfThumb(entry.target);
        });
      }, { rootMargin: '240px 0px' });
    }
    Array.prototype.forEach.call(anchors, function (anchor) {
      anchor.setAttribute('data-pdf-thumb-bound', 'observing');
      attachmentPdfThumbObserver.observe(anchor);
    });
  }

  function attachmentPreviewModal() {
    return document.querySelector('[data-attachment-preview-modal]');
  }

  function attachmentPreviewEls(modal) {
    return {
      title: modal.querySelector('[data-attachment-preview-title]'),
      download: modal.querySelector('[data-attachment-preview-download]'),
      close: modal.querySelector('[data-attachment-preview-close]'),
      toolbar: modal.querySelector('[data-attachment-preview-toolbar]'),
      prev: modal.querySelector('[data-attachment-preview-prev]'),
      next: modal.querySelector('[data-attachment-preview-next]'),
      count: modal.querySelector('[data-attachment-preview-count]'),
      zoomOut: modal.querySelector('[data-attachment-preview-zoom-out]'),
      zoomIn: modal.querySelector('[data-attachment-preview-zoom-in]'),
      zoom: modal.querySelector('[data-attachment-preview-zoom]'),
      body: modal.querySelector('[data-attachment-preview-body]'),
      status: modal.querySelector('[data-attachment-preview-status]'),
      image: modal.querySelector('[data-attachment-preview-image]'),
      canvas: modal.querySelector('[data-attachment-preview-canvas]'),
      text: modal.querySelector('[data-attachment-preview-text]'),
    };
  }

  function resetAttachmentPreviewUi(modal) {
    var els = attachmentPreviewEls(modal);
    els.image.hidden = true;
    els.image.onload = null;
    els.image.onerror = null;
    els.image.removeAttribute('src');
    els.image.alt = '';
    els.canvas.hidden = true;
    els.canvas.width = 0;
    els.canvas.height = 0;
    els.canvas.removeAttribute('style');
    els.text.hidden = true;
    els.text.textContent = '';
    els.status.hidden = false;
    els.status.textContent = 'Loading…';
    els.toolbar.hidden = true;
    els.body.classList.remove('is-pdf', 'is-horizontally-scrollable');
    els.prev.disabled = true;
    els.next.disabled = true;
    els.zoomOut.disabled = true;
    els.zoomIn.disabled = true;
    els.count.textContent = '1 / 1';
    els.zoom.textContent = '100%';
  }

  function syncAttachmentPreviewPdfControls(modal) {
    var els = attachmentPreviewEls(modal);
    var pdf = attachmentPreviewState.pdf;
    var loaded = Boolean(pdf && pdf.doc);
    els.prev.disabled = !loaded || pdf.page <= 1;
    els.next.disabled = !loaded || pdf.page >= pdf.doc.numPages;
    els.count.textContent = loaded ? pdf.page + ' / ' + pdf.doc.numPages : '– / –';
    els.zoom.textContent = Math.round((pdf ? pdf.zoom : 1) * 100) + '%';
    els.zoomOut.disabled = !loaded || pdf.zoom <= 0.5;
    els.zoomIn.disabled = !loaded || pdf.zoom >= 4;
  }

  function destroyAttachmentPreviewPdf() {
    var pdf = attachmentPreviewState.pdf;
    attachmentPreviewState.pdf = null;
    if (!pdf) return;
    if (pdf.renderTask) {
      try { pdf.renderTask.cancel(); } catch (error) { /* ignore */ }
    }
    if (pdf.doc) {
      try { pdf.doc.destroy(); } catch (error) { /* ignore */ }
    }
  }

  function renderAttachmentPreviewPdf(token) {
    var modal = attachmentPreviewModal();
    var pdf = attachmentPreviewState.pdf;
    if (!modal || !pdf || !pdf.doc || token !== attachmentPreviewState.token) return Promise.resolve();
    var els = attachmentPreviewEls(modal);
    if (pdf.renderTask) {
      try { pdf.renderTask.cancel(); } catch (error) { /* ignore */ }
      pdf.renderTask = null;
    }
    return pdf.doc.getPage(pdf.page).then(function (page) {
      if (token !== attachmentPreviewState.token || attachmentPreviewState.pdf !== pdf) return;
      var base = page.getViewport({ scale: 1 });
      var availableWidth = Math.max(160, els.body.clientWidth - 32);
      var availableHeight = Math.max(160, els.body.clientHeight - 32);
      var fit = Math.min(availableWidth / base.width, availableHeight / base.height);
      var viewport = page.getViewport({ scale: fit * pdf.zoom });
      var ratio = Math.min(2, window.devicePixelRatio || 1);
      els.canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      els.canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      els.canvas.style.width = Math.max(1, Math.floor(viewport.width)) + 'px';
      els.canvas.style.height = Math.max(1, Math.floor(viewport.height)) + 'px';
      var ctx = els.canvas.getContext('2d', { alpha: false });
      var task = page.render({
        canvasContext: ctx,
        viewport: viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
      });
      pdf.renderTask = task;
      return task.promise.then(function () {
        if (token !== attachmentPreviewState.token || attachmentPreviewState.pdf !== pdf) return;
        pdf.renderTask = null;
        els.canvas.hidden = false;
        els.status.hidden = true;
        els.body.classList.toggle('is-horizontally-scrollable', els.body.scrollWidth > els.body.clientWidth + 1);
        syncAttachmentPreviewPdfControls(modal);
      });
    }).catch(function (error) {
      if (error && error.name === 'RenderingCancelledException') return;
      if (token !== attachmentPreviewState.token || attachmentPreviewState.pdf !== pdf) return;
      els.canvas.hidden = true;
      els.status.textContent = "Couldn't open this PDF.";
      els.status.hidden = false;
    });
  }

  function loadAttachmentPreviewPdf(token, url) {
    var modal = attachmentPreviewModal();
    var els = modal ? attachmentPreviewEls(modal) : null;
    ensureAttachmentPdfJs().then(function (pdfjs) {
      return fetchAttachmentBytes(url).then(function (buffer) {
        return pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
      });
    }).then(function (doc) {
      var pdf = attachmentPreviewState.pdf;
      if (token !== attachmentPreviewState.token || !pdf || pdf.url !== url) {
        try { doc.destroy(); } catch (error) { /* ignore */ }
        return;
      }
      pdf.doc = doc;
      pdf.page = 1;
      pdf.zoom = 1;
      if (modal && els) syncAttachmentPreviewPdfControls(modal);
      return renderAttachmentPreviewPdf(token);
    }).catch(function () {
      var pdf = attachmentPreviewState.pdf;
      if (token !== attachmentPreviewState.token || !pdf || !els) return;
      els.status.textContent = "Couldn't open this PDF.";
      els.status.hidden = false;
      els.canvas.hidden = true;
    });
  }

  function openAttachmentPreview(trigger) {
    var modal = attachmentPreviewModal();
    if (!modal || !trigger) return false;
    var kind = trigger.getAttribute('data-preview-kind') || '';
    var filename = trigger.getAttribute('data-filename') || 'File';
    var href = trigger.getAttribute('href') || '';
    if (!href || !kind) return false;
    if (attachmentPreviewState.closeTimer) {
      window.clearTimeout(attachmentPreviewState.closeTimer);
      attachmentPreviewState.closeTimer = 0;
    }
    destroyAttachmentPreviewPdf();
    attachmentPreviewState.token += 1;
    var token = attachmentPreviewState.token;
    attachmentPreviewState.trigger = trigger;
    var els = attachmentPreviewEls(modal);
    resetAttachmentPreviewUi(modal);
    els.title.textContent = filename;
    els.download.href = href;
    els.download.setAttribute('download', filename);
    els.download.setAttribute('aria-label', 'Download ' + filename);
    els.download.title = 'Download ' + filename;
    modal.classList.remove('is-preview-opening', 'is-preview-closing');
    modal.hidden = false;
    document.body.classList.add('modal-open');
    if (!prefersReducedMotion()) {
      void modal.offsetWidth;
      modal.classList.add('is-preview-opening');
    }
    els.close.focus({ preventScroll: true });
    if (kind === 'image') {
      els.image.alt = filename;
      els.image.onload = function () {
        if (token !== attachmentPreviewState.token) return;
        els.image.hidden = false;
        els.status.hidden = true;
      };
      els.image.onerror = function () {
        if (token !== attachmentPreviewState.token) return;
        els.image.hidden = true;
        els.status.textContent = "Couldn't load this image.";
        els.status.hidden = false;
      };
      els.image.src = href;
    } else if (kind === 'text') {
      fetch(href, { credentials: 'same-origin' }).then(function (response) {
        if (!response.ok) throw new Error('attachment_unavailable');
        return response.text();
      }).then(function (text) {
        if (token !== attachmentPreviewState.token) return;
        els.text.textContent = text;
        els.text.hidden = false;
        els.status.hidden = true;
      }).catch(function () {
        if (token !== attachmentPreviewState.token) return;
        els.status.textContent = "Couldn't load this file.";
        els.status.hidden = false;
      });
    } else if (kind === 'pdf') {
      els.toolbar.hidden = false;
      els.body.classList.add('is-pdf');
      attachmentPreviewState.pdf = { url: href, doc: null, page: 1, zoom: 1, renderTask: null };
      syncAttachmentPreviewPdfControls(modal);
      loadAttachmentPreviewPdf(token, href);
    }
    return true;
  }

  function focusWithoutRing(element) {
    if (!element || !element.classList || typeof element.focus !== 'function') return;
    element.classList.add('is-focus-return');
    var clear = function () {
      element.classList.remove('is-focus-return');
      element.removeEventListener('blur', clear);
    };
    element.addEventListener('blur', clear);
    try {
      element.focus({ preventScroll: true });
    } catch (error) {
      element.focus();
    }
  }

  function finishAttachmentPreviewClose(modal, restoreFocus) {
    if (attachmentPreviewState.closeTimer) {
      window.clearTimeout(attachmentPreviewState.closeTimer);
      attachmentPreviewState.closeTimer = 0;
    }
    var trigger = attachmentPreviewState.trigger;
    attachmentPreviewState.trigger = null;
    modal.classList.remove('is-preview-opening', 'is-preview-closing');
    modal.hidden = true;
    resetAttachmentPreviewUi(modal);
    var otherOpen = Array.prototype.slice.call(document.querySelectorAll('.modal-backdrop')).some(function (node) {
      return node !== modal && !node.hidden && node.getClientRects().length > 0;
    });
    if (!otherOpen) document.body.classList.remove('modal-open');
    if (restoreFocus && trigger && trigger.isConnected) {
      focusWithoutRing(trigger);
    }
  }

  function closeAttachmentPreview(restoreFocus, opts) {
    var modal = attachmentPreviewModal();
    if (!modal || modal.hidden) return false;
    var closing = modal.classList.contains('is-preview-closing');
    var immediate = Boolean(opts && opts.immediate) || prefersReducedMotion();
    if (closing) {
      if (!immediate) return false;
      attachmentPreviewState.token += 1;
      destroyAttachmentPreviewPdf();
      finishAttachmentPreviewClose(modal, restoreFocus);
      return true;
    }
    attachmentPreviewState.token += 1;
    destroyAttachmentPreviewPdf();
    if (immediate) {
      finishAttachmentPreviewClose(modal, restoreFocus);
      return true;
    }
    if (attachmentPreviewState.closeTimer) {
      window.clearTimeout(attachmentPreviewState.closeTimer);
      attachmentPreviewState.closeTimer = 0;
    }
    modal.classList.remove('is-preview-opening');
    void modal.offsetWidth;
    modal.classList.add('is-preview-closing');
    var closeToken = attachmentPreviewState.token;
    attachmentPreviewState.closeTimer = window.setTimeout(function () {
      attachmentPreviewState.closeTimer = 0;
      if (attachmentPreviewState.token !== closeToken) return;
      finishAttachmentPreviewClose(modal, restoreFocus);
    }, ATTACHMENT_PREVIEW_CLOSE_MS);
    return true;
  }

  function setupAttachmentPreviews() {
    if (document._relayAttachmentPreviewsBound) {
      observeAttachmentThumbs(document);
      return;
    }
    document._relayAttachmentPreviewsBound = true;
    document.addEventListener(
      'error',
      function (event) {
        var image = event.target;
        if (!image || image.tagName !== 'IMG' || !image.matches || !image.matches('img[data-attachment-thumb]')) return;
        var card = image.closest ? image.closest('.msg-attachment-card') : null;
        if (card) card.classList.add('has-broken-thumb');
      },
      true,
    );
    document.addEventListener('click', function (event) {
      var close = event.target && event.target.closest ? event.target.closest('[data-attachment-preview-close]') : null;
      if (close) {
        event.preventDefault();
        closeAttachmentPreview(true);
        return;
      }
      var trigger = event.target && event.target.closest ? event.target.closest('[data-attachment-preview]') : null;
      if (trigger && trigger.closest('.app')) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (document.body.classList.contains('chat-selection-mode')) return;
        event.preventDefault();
        openAttachmentPreview(trigger);
        return;
      }
      var modal = attachmentPreviewModal();
      if (!modal || modal.hidden) return;
      var prev = event.target && event.target.closest ? event.target.closest('[data-attachment-preview-prev]') : null;
      var next = event.target && event.target.closest ? event.target.closest('[data-attachment-preview-next]') : null;
      var zoomOut = event.target && event.target.closest ? event.target.closest('[data-attachment-preview-zoom-out]') : null;
      var zoomIn = event.target && event.target.closest ? event.target.closest('[data-attachment-preview-zoom-in]') : null;
      if (!prev && !next && !zoomOut && !zoomIn) return;
      var pdf = attachmentPreviewState.pdf;
      if (!pdf || !pdf.doc) return;
      event.preventDefault();
      if (prev) pdf.page = Math.max(1, pdf.page - 1);
      else if (next) pdf.page = Math.min(pdf.doc.numPages, pdf.page + 1);
      else if (zoomOut) pdf.zoom = Math.max(0.5, Math.round((pdf.zoom - 0.25) * 100) / 100);
      else if (zoomIn) pdf.zoom = Math.min(4, Math.round((pdf.zoom + 0.25) * 100) / 100);
      syncAttachmentPreviewPdfControls(modal);
      if (prev || next) {
        var els = attachmentPreviewEls(modal);
        els.body.scrollTop = 0;
      }
      renderAttachmentPreviewPdf(attachmentPreviewState.token);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Tab') return;
      var modal = attachmentPreviewModal();
      if (!modal || modal.hidden) return;
      var focusable = Array.prototype.slice.call(modal.querySelectorAll('button:not([disabled]), a[href], [tabindex="0"]')).filter(function (node) {
        return node.getClientRects().length > 0 && node.getAttribute('aria-hidden') !== 'true';
      });
      if (!focusable.length) return;
      var first = focusable[0];
      var last = focusable[focusable.length - 1];
      if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    });
    window.addEventListener('resize', function () {
      var modal = attachmentPreviewModal();
      if (!modal || modal.hidden) return;
      if (!attachmentPreviewState.pdf || !attachmentPreviewState.pdf.doc) return;
      renderAttachmentPreviewPdf(attachmentPreviewState.token);
    });
    observeAttachmentThumbs(document);
  }

  function setupLinkPreviewImages() {
    if (document._relayLinkPreviewImagesBound) return;
    document._relayLinkPreviewImagesBound = true;
    document.addEventListener(
      'error',
      function (event) {
        var image = event.target;
        if (!image || image.tagName !== 'IMG' || !image.matches || !image.matches('img[data-link-preview-image]')) return;
        var media = image.closest ? image.closest('.msg-link-preview-media') : null;
        if (media) media.hidden = true;
      },
      true,
    );
  }

  function resetAppShellScroll() {
    var app = document.querySelector('.app');
    if (!app) return;
    if (app.scrollTop) app.scrollTop = 0;
    var main = app.querySelector(':scope > .main');
    if (main && main.scrollTop) main.scrollTop = 0;
  }

  function setupTimezoneSync() {
    var app = document.querySelector('.app');
    if (!app) return;
    var timezone = '';
    try {
      timezone = (window.Intl && Intl.DateTimeFormat().resolvedOptions().timeZone) || '';
    } catch (error) {
      timezone = '';
    }
    if (!timezone || app.getAttribute('data-owner-timezone') === timezone) return;
    var csrf = app.getAttribute('data-csrf') || '';
    if (!csrf) {
      var card = app.querySelector('[data-notifications][data-csrf]');
      csrf = card ? card.getAttribute('data-csrf') || '' : '';
    }
    if (!csrf) {
      var holder = app.querySelector('input[name="csrf"]');
      csrf = holder ? holder.value || '' : '';
    }
    if (!csrf) return;
    var body = new URLSearchParams();
    body.append('csrf', csrf);
    body.append('timezone', timezone);
    fetch('/settings/timezone', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      credentials: 'same-origin',
    })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (data && data.ok && data.timezone) app.setAttribute('data-owner-timezone', data.timezone);
      })
      .catch(function () {});
  }

  function setupAppGlobals() {
    if (globalsReady || !document.querySelector('.app')) return;
    globalsReady = true;
    resetAppShellScroll();
    window.addEventListener('hashchange', function () {
      if (window.requestAnimationFrame) window.requestAnimationFrame(resetAppShellScroll);
      else window.setTimeout(resetAppShellScroll, 0);
    });
    setupLinkPreviewImages();
    setupAttachmentPreviews();
    setupMenus();
    setupSidebarMenu();
    setupSidebarMenuSwipe();
    setupOverlaySwipe();
    setupRowMenuPosition();
    setupSidebar();
    setupShortcuts();
    setupUpdatePrompt();
    setupShareSheet();
    setupDrawer();
    setupPhoneSwipe();
    setupQuickChatPull();
    setupTabSwipe();
    setupNavigation();
    setupReply();
    setupPendingSendRecovery();
    setupVisualViewport();
    setupScrollActivity();
    setupCopyActions();
    setupStatusMentions();
    setupNotificationRepairOnLoad();
    setupMessageActions();
    setupTimezoneSync();
    setupIncomingReveal();
    setupActiveChatPresence();
    setupAppBadge();
    window.setInterval(syncPresence, 15000);
    document.addEventListener('click', function (event) {
      var overlay = document.querySelector('[data-sidebar-search]');
      if (!overlay || !overlay.classList.contains('open')) return;
      if (overlay.contains(event.target)) return;
      if (event.target && event.target.closest && event.target.closest('[data-action="open-search"]')) return;
      closeSearchOverlay({ clear: true, restoreFocus: false });
    });
  }

  function setupScroll() {
    var thread = document.querySelector('.thread');
    var chatId = currentMainChatId();
    var target = thread ? scrollToTargetMessage(window.location.href) : false;
    var anchored = false;
    if (thread) {
      if (target) skipUnreadOpening(chatId);
      else anchored = positionUnreadOpening(thread, chatId);
      if (!target && !anchored) thread.scrollTop = thread.scrollHeight;
    }
    syncThreadScrollState();
    syncJumpLatest();
  }

  function markRelayReady() {
    window.__relayReady = true;
    relayAppReady = true;
    var revealed = false;
    var reveal = function () {
      if (revealed) return;
      revealed = true;
      document.documentElement.classList.remove('relay-loading');
      schedulePanePrefetch(0);
      registerRelayServiceWorker();
    };
    if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
      Promise.race([
        document.fonts.ready,
        new Promise(function (resolve) {
          window.setTimeout(resolve, 600);
        }),
      ]).then(function () {
        window.requestAnimationFrame(reveal);
      });
    } else {
      window.requestAnimationFrame(reveal);
    }
  }

  function decodeAssetVersion(raw) {
    var value = String(raw || '');
    try {
      return decodeURIComponent(value);
    } catch (error) {
      return value;
    }
  }

  function loadedAssetVersionValue() {
    if (loadedAssetVersion) return loadedAssetVersion;
    var meta = document.querySelector('meta[name="relay-asset-version"]');
    loadedAssetVersion = decodeAssetVersion(meta ? meta.getAttribute('content') : '');
    return loadedAssetVersion;
  }

  function isUpdatePending() {
    var loaded = loadedAssetVersionValue();
    return Boolean(updateState.version && loaded && String(updateState.version) !== String(loaded));
  }

  function handleServerVersion(version) {
    if (!version) return false;
    var loaded = loadedAssetVersionValue();
    if (loaded && String(version) !== String(loaded)) {
      showUpdatePrompt(String(version));
      return true;
    }
    return false;
  }

  function showUpdatePrompt(version) {
    if (!version) return false;
    var loaded = loadedAssetVersionValue();
    if (loaded && String(version) === String(loaded)) return false;
    if (updateState.version && updateState.version !== String(version)) {
      updateState.dismissed = false;
      updateState.dismissedVersion = '';
      writeDismissedUpdateVersion('');
      var existing = document.querySelector('[data-update-modal]');
      if (existing) {
        existing.hidden = true;
        var oldHint = existing.querySelector('[data-update-reload-hint]');
        if (oldHint) oldHint.hidden = true;
      }
    }
    updateState.version = String(version);
    if (updateState.reloading) return true;
    var modal = document.querySelector('[data-update-modal]');
    var ready = document.querySelector('[data-update-ready]');
    if (updateState.dismissedVersion === updateState.version) updateState.dismissed = true;
    if (updateState.dismissed) {
      if (modal) modal.hidden = true;
      if (ready) ready.hidden = false;
      return true;
    }
    if (modal && modal.hidden) {
      modal.hidden = false;
      document.body.classList.add('modal-open');
      var hint = modal.querySelector('[data-update-reload-hint]');
      if (hint) {
        hint.innerHTML = UPDATE_TIMEOUT_HINT_HTML;
        hint.hidden = true;
      }
      if (ready) ready.hidden = true;
      var reloadBtn = modal.querySelector('[data-update-reload]');
      if (reloadBtn && !typingInField(document.activeElement)) {
        try {
          reloadBtn.focus({ preventScroll: true });
        } catch (error) {
          reloadBtn.focus();
        }
      }
    }
    if (!modal && ready) ready.hidden = false;
    return true;
  }

  function restoreUpdateReloadButtons() {
    var modal = document.querySelector('[data-update-modal]');
    var reloadBtn = modal ? modal.querySelector('[data-update-reload]') : null;
    if (reloadBtn) {
      reloadBtn.disabled = false;
      clearButtonBusy(reloadBtn);
    }
    var ready = document.querySelector('[data-update-ready]');
    if (ready) {
      ready.disabled = false;
      clearButtonBusy(ready);
    }
  }

  function cancelUpdateReloadAttempt() {
    updateState.reloading = false;
    if (updateState.reloadWatchdog) {
      window.clearTimeout(updateState.reloadWatchdog);
      updateState.reloadWatchdog = null;
    }
    clearReloadParamFromUrl();
    restoreUpdateReloadButtons();
  }

  function dismissUpdatePrompt() {
    var modal = document.querySelector('[data-update-modal]');
    if (!modal || modal.hidden) return false;
    cancelUpdateReloadAttempt();
    updateState.dismissed = true;
    updateState.dismissedVersion = updateState.version ? String(updateState.version) : '';
    writeDismissedUpdateVersion(updateState.dismissedVersion);
    modal.hidden = true;
    var otherOpen = Array.prototype.slice.call(document.querySelectorAll('.modal-backdrop')).some(function (node) {
      return node !== modal && !node.hidden && node.getClientRects().length > 0;
    });
    if (!otherOpen) document.body.classList.remove('modal-open');
    var hint = modal.querySelector('[data-update-reload-hint]');
    if (hint) hint.hidden = true;
    var ready = document.querySelector('[data-update-ready]');
    if (ready) ready.hidden = false;
    return true;
  }

  function clearReloadParamFromUrl() {
    try {
      var url = new URL(location.href);
      if (!url.searchParams.has('_relay_reload')) return;
      url.searchParams.delete('_relay_reload');
      var clean = url.pathname + (url.search || '') + url.hash;
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(window.history.state, '', clean);
      }
    } catch (error) {
      /* keep the URL if history is unavailable */
    }
  }

  function resetUpdateReloadState() {
    cancelUpdateReloadAttempt();
    var modal = document.querySelector('[data-update-modal]');
    var hint = modal ? modal.querySelector('[data-update-reload-hint]') : null;
    if (updateState.dismissed || (updateState.version && updateState.dismissedVersion === updateState.version)) {
      if (modal) modal.hidden = true;
      if (!updateState.dismissed && updateState.version && updateState.dismissedVersion === updateState.version) updateState.dismissed = true;
      var readyDismissed = document.querySelector('[data-update-ready]');
      if (readyDismissed) readyDismissed.hidden = false;
      if (hint) hint.hidden = true;
      return;
    }
    if (modal) {
      if (modal.hidden) {
        modal.hidden = false;
        document.body.classList.add('modal-open');
      }
      if (hint) {
        hint.innerHTML = UPDATE_TIMEOUT_HINT_HTML;
        hint.hidden = false;
      }
      restoreUpdateReloadButtons();
    }
  }

  function hardReloadApp() {
    if (updateState.reloading) return;
    var modal = document.querySelector('[data-update-modal]');
    var hint = modal ? modal.querySelector('[data-update-reload-hint]') : null;
    var ready = document.querySelector('[data-update-ready]');
    if (navigator.onLine === false) {
      if (modal && !modal.hidden) {
        if (hint) {
          hint.innerHTML = UPDATE_OFFLINE_HINT_HTML;
          hint.hidden = false;
        }
      } else if (ready) {
        if (!ready._relayIdleLabel) ready._relayIdleLabel = ready.textContent;
        ready.textContent = 'Offline — try again when online';
        if (ready._relayOfflineTimer) window.clearTimeout(ready._relayOfflineTimer);
        ready._relayOfflineTimer = window.setTimeout(function () {
          ready._relayOfflineTimer = null;
          if (ready.textContent === 'Offline — try again when online') ready.textContent = ready._relayIdleLabel || 'Update ready — Reload';
        }, 2600);
      }
      return;
    }
    updateState.reloading = true;
    var version = updateState.version;
    if (ready && ready._relayOfflineTimer) {
      window.clearTimeout(ready._relayOfflineTimer);
      ready._relayOfflineTimer = null;
      if (ready.textContent === 'Offline — try again when online') ready.textContent = ready._relayIdleLabel || 'Update ready — Reload';
    }
    var reloadBtn = modal ? modal.querySelector('[data-update-reload]') : null;
    if (hint) hint.hidden = true;
    if (reloadBtn) {
      reloadBtn.disabled = true;
      markButtonBusy(reloadBtn);
    }
    if (ready) {
      ready.disabled = true;
      markButtonBusy(ready);
    }
    if (version && 'serviceWorker' in navigator) {
      try {
        navigator.serviceWorker
          .register('/sw.js?v=' + encodeURIComponent(version), { scope: '/', updateViaCache: 'none' })
          .then(function (reg) {
            if (reg && reg.waiting && reg.waiting.postMessage) {
              try {
                reg.waiting.postMessage({ type: 'SKIP_WAITING' });
              } catch (error) {
                /* ignore */
              }
            }
          })
          .catch(function () {
            /* navigation still works without the background worker update */
          });
      } catch (error) {
        /* navigation still works if service workers are unavailable */
      }
    }
    if (updateState.reloadWatchdog) {
      window.clearTimeout(updateState.reloadWatchdog);
      updateState.reloadWatchdog = null;
    }
    updateState.reloadWatchdog = window.setTimeout(function () {
      updateState.reloadWatchdog = null;
      if (!updateState.reloading) return;
      resetUpdateReloadState();
    }, UPDATE_RELOAD_WATCHDOG_MS);
    var target = location.href;
    try {
      var next = new URL(location.href);
      next.searchParams.set('_relay_reload', String(Date.now()));
      target = next.href;
    } catch (error) {
      /* fall back to the current URL */
    }
    try {
      window.location.replace(target);
    } catch (error) {
      window.location.href = target;
    }
  }

  function checkServerVersion() {
    if (updateState.checking || updateState.reloading) return;
    if (!loadedAssetVersionValue()) return;
    updateState.checking = true;
    fetch('/api/version', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (data) {
        if (data && data.version) handleServerVersion(data.version);
      })
      .catch(function () {
        /* offline or server briefly unavailable */
      })
      .finally(function () {
        updateState.checking = false;
      });
  }

  function setupUpdatePrompt() {
    if (updateState.bound) return;
    updateState.bound = true;
    document.addEventListener('click', function (event) {
      if (!event.target || !event.target.closest) return;
      if (event.target.closest('[data-update-later]')) {
        event.preventDefault();
        dismissUpdatePrompt();
        return;
      }
      if (event.target.closest('[data-update-reload]') || event.target.closest('[data-update-ready]')) {
        event.preventDefault();
        hardReloadApp();
      }
    });
    document.addEventListener(
      'keydown',
      function (event) {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        var modal = document.querySelector('[data-update-modal]');
        if (modal && !modal.hidden) {
          event.preventDefault();
          dismissUpdatePrompt();
        }
      },
      true,
    );
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) checkServerVersion();
    });
    window.addEventListener('focus', checkServerVersion);
    window.addEventListener('pageshow', checkServerVersion);
    window.addEventListener('online', function () {
      var modal = document.querySelector('[data-update-modal]');
      var hint = modal ? modal.querySelector('[data-update-reload-hint]') : null;
      if (hint && hint.innerHTML === UPDATE_OFFLINE_HINT_HTML) hint.hidden = true;
      checkServerVersion();
    });
    window.addEventListener('offline', function () {
      var modal = document.querySelector('[data-update-modal]');
      var hint = modal ? modal.querySelector('[data-update-reload-hint]') : null;
      if (modal && !modal.hidden && hint) {
        hint.innerHTML = UPDATE_OFFLINE_HINT_HTML;
        hint.hidden = false;
      }
    });
    var alreadyLoaded = loadedAssetVersionValue();
    if (updateState.dismissedVersion && alreadyLoaded && updateState.dismissedVersion === alreadyLoaded) {
      updateState.dismissedVersion = '';
      writeDismissedUpdateVersion('');
    }
    updateState.timer = window.setInterval(function () {
      if (!document.hidden && document.querySelector('.app') && !updateState.reloading) checkServerVersion();
    }, 60000);
    checkServerVersion();
  }

  function registerRelayServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    var meta = document.querySelector('meta[name="relay-asset-version"]');
    var version = meta ? meta.getAttribute('content') || '' : '';
    var url = '/sw.js' + (version ? '?v=' + encodeURIComponent(version) : '');
    navigator.serviceWorker.register(url, { scope: '/', updateViaCache: 'none' }).catch(function () {
      /* push notifications can still register the worker later */
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    clearReloadParamFromUrl();
    var notificationEntry = clearNotificationParamFromUrl();
    if (notificationEntry) {
      pendingPushOpen = {
        chatId: String(notificationEntry.chatId),
        messageId: notificationEntry.messageId || '',
        fromUrl: true,
        createdAt: Date.now(),
      };
    }
    loadPaneCache();
    initAppDom();
    setupScroll();
    setupAppGlobals();
    setupLiveUpdates();
    markRelayReady();
  });
})();
