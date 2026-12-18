/* Shared typo-tolerant search matcher, the same algorithm the Workspace app uses.
   Loaded as a plain script in the browser (window.RelayFuzzy) and requireable by
   the tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RelayFuzzy = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

  function normalize(value) {
    return String(value == null ? '' : value)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function words(value) {
    return value ? value.split(WORD_SPLIT).filter(Boolean) : [];
  }

  function tokens(value) {
    return words(normalize(value));
  }

  // Letters and digits only, so "Form16", "Form 16" and "Form-16" compare equal.
  function compact(value) {
    return normalize(value).replace(/[^\p{L}\p{N}]+/gu, '');
  }

  // 1–2 characters are too ambiguous to fuzzy-match: they must appear as text.
  function maxEditsFor(length) {
    if (length <= 2) return 0;
    if (length <= 7) return 1;
    return 2;
  }

  // Damerau-Levenshtein (optimal string alignment) with an early cutoff.
  // A transposition counts as one edit, so "meetign" is distance 1 from
  // "meeting" instead of 2.
  function distance(a, b, max) {
    if (a === b) return 0;
    const la = a.length;
    const lb = b.length;
    if (!la) return lb;
    if (!lb) return la;
    if (Math.abs(la - lb) > max) return max + 1;

    let prev2 = null;
    let prev = new Array(lb + 1);
    let curr = new Array(lb + 1);
    for (let j = 0; j <= lb; j += 1) prev[j] = j;

    for (let i = 1; i <= la; i += 1) {
      curr[0] = i;
      let rowMin = i;
      for (let j = 1; j <= lb; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        let value = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
          value = Math.min(value, prev2[j - 2] + 1);
        }
        curr[j] = value;
        if (value < rowMin) rowMin = value;
      }
      if (rowMin > max) return max + 1;
      prev2 = prev;
      prev = curr;
      curr = new Array(lb + 1);
    }
    return prev[lb];
  }

  // One textual field, prepared lazily: long notes only pay for word splitting
  // when a query word is not found as literal text.
  function prepare(value) {
    const text = normalize(value);
    let wordList = null;
    return {
      text,
      words() {
        if (!wordList) wordList = words(text);
        return wordList;
      },
    };
  }

  // 16 = exact word, 14 = word prefix, 10 = substring, 8/6 = fuzzy by edits.
  // Titles and filenames allow all of these. Body text is stricter, because a
  // short query word like "16" or "form" would otherwise match inside "16 Nov"
  // or "information" and bury the real hits: body text matches whole words, and
  // prefix, substring and fuzzy matching need a longer query word.
  const BODY_FUZZY_MIN_LENGTH = 6;
  const BODY_SUBSTRING_MIN_LENGTH = 5;

  function scoreToken(field, token, isBody) {
    if (!field.text) return 0;
    if (field.text.indexOf(token) !== -1) {
      const wordList = field.words();
      if (wordList.indexOf(token) !== -1) return 16;
      if (!isBody || token.length >= BODY_SUBSTRING_MIN_LENGTH) {
        for (const word of wordList) {
          if (word.length > token.length && word.startsWith(token)) return 14;
        }
      }
      if (!isBody || (token.length >= BODY_SUBSTRING_MIN_LENGTH && !/^\d+$/.test(token))) return 10;
    }
    if (isBody && token.length < BODY_FUZZY_MIN_LENGTH) return 0;
    // Codes and numbers ("fy2014", "2019") are not typos of each other: one
    // changed digit is a different year, so they must match as text.
    if (/\d/.test(token)) return 0;
    const max = maxEditsFor(token.length);
    if (!max) return 0;
    let best = 0;
    for (const word of field.words()) {
      if (Math.abs(word.length - token.length) > max) continue;
      const edits = distance(token, word, max);
      if (edits === 0) return 16;
      if (edits <= max) best = Math.max(best, 10 - edits * 2);
    }
    return best;
  }

  // A title or filename hit always outranks a body-only hit for the same word.
  const TITLE_WEIGHT = 30;
  // Score of an exact, whole-word title match plus the exact-phrase bonus, per
  // title word the query spans. A spacing-insensitive match gets the score its
  // spaced spelling would get, so "Form16", "Form-16" and "Form 16" tie.
  const EXACT_TITLE_WORD_SCORE = 16 + TITLE_WEIGHT;
  const EXACT_PHRASE_BONUS = 24;

  function compactTitleScore(titleWords, compactQuery) {
    let best = 0;
    for (let start = 0; start < titleWords.length; start += 1) {
      let joined = '';
      for (let end = start; end < titleWords.length; end += 1) {
        joined += compact(titleWords[end]);
        if (joined.startsWith(compactQuery)) {
          const span = end - start + 1;
          if (!best || span < best) best = span;
          break;
        }
      }
    }
    if (!best) return 0;
    // "Form16" reads as two words, "Form 16", whichever way the title spells it.
    const runs = (compactQuery.match(/\p{L}+|\p{N}+/gu) || []).length;
    return Math.max(best, runs) * EXACT_TITLE_WORD_SCORE + EXACT_PHRASE_BONUS;
  }

  function matchPrepared(reminder, phrase, queryTokens) {
    const title = prepare(reminder.title);
    const notes = prepare(reminder.notes);
    let score = 0;
    let tokenPath = true;

    for (const token of queryTokens) {
      const inTitle = scoreToken(title, token, false);
      const inNotes = inTitle ? 0 : scoreToken(notes, token, true);
      if (!inTitle && !inNotes) { tokenPath = false; break; }
      score += inTitle ? inTitle + TITLE_WEIGHT : inNotes;
    }

    if (tokenPath) {
      // Keep the old exact-phrase behaviour at the top of the list.
      if (phrase && title.text.indexOf(phrase) !== -1) score += 24;
      else if (phrase && notes.text.indexOf(phrase) !== -1) score += 12;
    } else {
      score = 0;
    }

    // Spacing and punctuation are optional in titles: "Form16" finds "Form 16".
    const compactQuery = compact(phrase);
    if (compactQuery.length >= 3 && title.text && compact(title.text).indexOf(compactQuery) !== -1) {
      score = Math.max(score, compactTitleScore(title.words(), compactQuery));
    }
    return score > 0 ? score : null;
  }

  function matchOne(reminder, query) {
    if (!reminder) return null;
    const phrase = normalize(query).trim();
    const queryTokens = tokens(phrase);
    if (!queryTokens.length) {
      // Punctuation-only queries keep the previous literal-substring behaviour.
      if (!phrase) return null;
      return prepare(reminder.title).text.indexOf(phrase) !== -1
        || prepare(reminder.notes).text.indexOf(phrase) !== -1
        ? 10
        : null;
    }
    return matchPrepared(reminder, phrase, queryTokens);
  }

  // Rank arbitrary rows by mapping a title field and an optional body field
  // onto the reminder shape. Notes use title/body, documents use name only.
  // Returns [{ item, score }] so callers keep their own row objects.
  function rankItems(items, query, keys = {}) {
    const titleKey = keys.title || 'title';
    const notesKey = keys.notes || null;
    const wrapped = (items || []).map((item) => ({
      item,
      title: item ? item[titleKey] : '',
      notes: notesKey && item ? item[notesKey] : '',
    }));
    const tieBreak = typeof keys.tieBreak === 'function'
      ? (a, b) => keys.tieBreak(a.item, b.item)
      : null;
    return rank(wrapped, query, { tieBreak }).map(({ reminder, score }) => ({ item: reminder.item, score }));
  }

  // Equal-score documents: newest dated name first. Names that start with a
  // date ("2026-03-31 Form 16 FY2025-26 ...") sort by it; others keep order.
  function docDateKey(name) {
    const match = /^\s*(\d{4}-\d{2}(?:-\d{2})?)/.exec(String(name == null ? '' : name));
    return match ? match[1] : '';
  }

  function docTieBreak(a, b) {
    const left = docDateKey(a && a.name);
    const right = docDateKey(b && b.name);
    if (left === right) return 0;
    if (!left) return 1;
    if (!right) return -1;
    return left < right ? 1 : -1;
  }

  // Best matches first; equal scores keep the caller's existing order (the
  // SQL query already returns lists by sort_order and completed by newest).
  function rank(reminders, query, options = {}) {
    const phrase = normalize(query).trim();
    const queryTokens = tokens(phrase);
    const scored = [];
    for (const reminder of reminders || []) {
      let score;
      if (!queryTokens.length) {
        if (!phrase) continue;
        score = prepare(reminder.title).text.indexOf(phrase) !== -1
          || prepare(reminder.notes).text.indexOf(phrase) !== -1
          ? 10
          : null;
      } else {
        score = matchPrepared(reminder, phrase, queryTokens);
      }
      if (score != null) scored.push({ reminder, score });
    }
    const tieBreak = options && typeof options.tieBreak === 'function' ? options.tieBreak : null;
    scored.sort((a, b) => (b.score - a.score) || (tieBreak ? tieBreak(a.reminder, b.reminder) : 0));
    return scored;
  }

  return { normalize, compact, tokens, distance, matchOne, rank, rankItems, docDateKey, docTieBreak };
});
