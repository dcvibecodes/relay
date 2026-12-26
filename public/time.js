// Rewrites server-rendered UTC <time> elements to the viewer's device time zone.
// Keeps a safe UTC fallback when JavaScript is off. Message headers and chat-list
// times show compact relative age (now, 5m, 3h) for the first 24 hours, then
// exact local date/time.
(function () {
  'use strict';

  var clockFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  var weekdayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short' });
  var dayMonthFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
  var dayMonthYearFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  var MINUTE_MS = 60000;
  var HOUR_MS = 3600000;
  var RELATIVE_WINDOW_MS = 24 * HOUR_MS;
  var refreshTimer = 0;

  function formatClock(date) {
    return clockFormat.format(date).toLowerCase();
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function numericDate(date) {
    return pad2(date.getMonth() + 1) + '/' + pad2(date.getDate()) + '/' + String(date.getFullYear()).slice(-2);
  }

  function formatMessageTime(date) {
    return formatClock(date) + ' · ' + numericDate(date) + ' · ' + weekdayFormat.format(date);
  }

  function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }

  // Exact chat-list fallback used by the server and by the client after 24 hours.
  function formatList(date, now) {
    var current = now || new Date();
    var days = Math.round((startOfDay(current) - startOfDay(date)) / 86400000);
    if (days <= 0) return formatClock(date);
    if (days === 1) return 'yesterday';
    if (days < 7) return weekdayFormat.format(date);
    if (date.getFullYear() === current.getFullYear()) return dayMonthFormat.format(date);
    return dayMonthYearFormat.format(date);
  }

  function formatListExact(date) {
    return formatClock(date) + ' · ' + numericDate(date);
  }

  function relativeAge(date, now) {
    var diff = now.getTime() - date.getTime();
    if (diff < 0) diff = 0;
    if (diff >= RELATIVE_WINDOW_MS) return null;
    if (diff < MINUTE_MS) return 'now';
    if (diff < HOUR_MS) {
      return Math.floor(diff / MINUTE_MS) + 'm';
    }
    return Math.floor(diff / HOUR_MS) + 'h';
  }

  function formatMessageDisplay(date, now) {
    var relative = relativeAge(date, now);
    return relative === null ? formatMessageTime(date) : relative;
  }

  function formatListDisplay(date, now) {
    var relative = relativeAge(date, now);
    if (relative !== null) return relative;
    return formatListExact(date);
  }

  function formatMoment(date) {
    return dayMonthYearFormat.format(date) + ', ' + formatClock(date);
  }

  function zoneLabel() {
    try {
      var offset = -new Date().getTimezoneOffset();
      var sign = offset >= 0 ? '+' : '-';
      var hh = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
      var mm = String(Math.abs(offset) % 60).padStart(2, '0');
      var offsetText = 'UTC' + sign + hh + ':' + mm;
      var parts = new Intl.DateTimeFormat(undefined, { timeZoneName: 'long' }).formatToParts(new Date());
      var namePart = parts.find(function (part) {
        return part.type === 'timeZoneName';
      });
      var name = namePart ? namePart.value : '';
      if (name) return name + ' (' + offsetText + ')';
      var zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      return zone ? zone + ' (' + offsetText + ')' : offsetText;
    } catch (error) {
      return 'your device time zone';
    }
  }

  function setExactTitle(node, date) {
    try {
      node.setAttribute(
        'title',
        date.toLocaleString('en-GB', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          timeZoneName: 'short',
        }),
      );
    } catch (error) {
      /* older browsers: the visible local time is enough */
    }
  }

  function localizeTime(node, now) {
    var iso = node.getAttribute('datetime');
    if (!iso) return;
    var date = new Date(iso);
    if (Number.isNaN(date.getTime())) return;
    var current = now || new Date();
    var kind = node.getAttribute('data-local-time') || 'clock';
    node.textContent =
      kind === 'moment'
        ? formatMoment(date)
        : kind === 'list'
          ? formatListDisplay(date, current)
          : kind === 'message'
            ? formatMessageDisplay(date, current)
            : formatClock(date);
    setExactTitle(node, date);
  }

  function scheduleRefresh() {
    if (refreshTimer && typeof window.clearTimeout === 'function') window.clearTimeout(refreshTimer);
    if (document.hidden || typeof window.setTimeout !== 'function') {
      refreshTimer = 0;
      return;
    }
    refreshTimer = window.setTimeout(function () {
      refreshTimer = 0;
      if (document.hidden) return;
      localizeAll();
    }, MINUTE_MS);
  }

  function localizeAll() {
    var now = new Date();
    document.querySelectorAll('time[data-local-time]').forEach(function (node) {
      localizeTime(node, now);
    });
    var zone = zoneLabel();
    document.querySelectorAll('[data-local-zone]').forEach(function (node) {
      node.textContent = 'Times are shown in your time zone: ' + zone + '.';
    });
    scheduleRefresh();
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (refreshTimer && typeof window.clearTimeout === 'function') window.clearTimeout(refreshTimer);
        refreshTimer = 0;
        return;
      }
      localizeAll();
    });
  }

  window.relayLocalizeTimes = localizeAll;
  window.relayTimeFormat = {
    message: formatMessageDisplay,
    list: formatListDisplay,
    exactMessage: formatMessageTime,
    exactList: formatList,
    relativeAge: relativeAge,
  };
  var NUMBER_REVEAL_MS = 3000;
  var numberHideTimers = new WeakMap();

  function setMessageNumberOpen(button, container, containerClass, buttonAttr, numberAttr, open) {
    container.classList.toggle(containerClass, open);
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
    var number = container.querySelector('[' + numberAttr + ']');
    if (number) number.setAttribute('aria-hidden', open ? 'false' : 'true');
  }

  function clearMessageNumberTimer(container) {
    var timer = numberHideTimers.get(container);
    if (timer) {
      window.clearTimeout(timer);
      numberHideTimers.delete(container);
    }
  }

  function toggleMessageNumber(button, container, containerClass, buttonAttr, numberAttr) {
    if (!button || !container) return;
    var open = !container.classList.contains(containerClass);
    clearMessageNumberTimer(container);
    setMessageNumberOpen(button, container, containerClass, buttonAttr, numberAttr, open);
    if (!open) return;
    var timer = window.setTimeout(function () {
      numberHideTimers.delete(container);
      if (!container.classList.contains(containerClass)) return;
      setMessageNumberOpen(button, container, containerClass, buttonAttr, numberAttr, false);
    }, NUMBER_REVEAL_MS);
    numberHideTimers.set(container, timer);
  }

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var authorButton = target.closest('[data-msg-number-toggle]');
    if (authorButton) {
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleMessageNumber(authorButton, authorButton.closest('.msg'), 'is-number-open', 'data-msg-number-toggle', 'data-msg-number');
      return;
    }
    var quoteButton = target.closest('[data-quote-number-toggle]');
    if (quoteButton) {
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleMessageNumber(quoteButton, quoteButton.closest('.msg-reply-quote'), 'is-quote-number-open', 'data-quote-number-toggle', 'data-quote-number');
    }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', localizeAll);
  else localizeAll();
})();
