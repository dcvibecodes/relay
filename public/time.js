// Rewrites server-rendered UTC <time> elements to the viewer's device time zone.
// Keeps a safe UTC fallback when JavaScript is off.
(function () {
  'use strict';

  var clockFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  var weekdayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short' });
  var dayMonthFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
  var dayMonthYearFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

  function formatClock(date) {
    return clockFormat.format(date).toLowerCase();
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatMessageTime(date) {
    var numericDate =
      pad2(date.getMonth() + 1) + '/' + pad2(date.getDate()) + '/' + String(date.getFullYear()).slice(-2);
    return formatClock(date) + ' · ' + numericDate + ' · ' + weekdayFormat.format(date);
  }

  function startOfDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }

  function formatList(date) {
    var now = new Date();
    var days = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
    if (days <= 0) return formatClock(date);
    if (days === 1) return 'yesterday';
    if (days < 7) return weekdayFormat.format(date);
    if (date.getFullYear() === now.getFullYear()) return dayMonthFormat.format(date);
    return dayMonthYearFormat.format(date);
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

  function localizeTime(node) {
    var iso = node.getAttribute('datetime');
    if (!iso) return;
    var date = new Date(iso);
    if (Number.isNaN(date.getTime())) return;
    var kind = node.getAttribute('data-local-time') || 'clock';
    node.textContent =
      kind === 'moment'
        ? formatMoment(date)
        : kind === 'list'
          ? formatList(date)
          : kind === 'message'
            ? formatMessageTime(date)
            : formatClock(date);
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

  function localizeAll() {
    document.querySelectorAll('time[data-local-time]').forEach(localizeTime);
    var zone = zoneLabel();
    document.querySelectorAll('[data-local-zone]').forEach(function (node) {
      node.textContent = 'Times are shown in your time zone: ' + zone + '.';
    });
  }

  window.relayLocalizeTimes = localizeAll;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', localizeAll);
  else localizeAll();
})();
