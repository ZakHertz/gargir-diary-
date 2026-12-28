/*
 * logic.js — pure functions for the Zak & Yifat journal.
 * No DOM, no network, no storage: everything here is unit-tested in Node
 * (tests/logic.test.js) and loaded as a plain script in the browser.
 */
(function (global) {
  'use strict';

  /* ---------------- dates (local calendar days, YYYY-MM-DD) ---------------- */

  function pad(n) { return String(n).padStart(2, '0'); }

  /** Date -> 'YYYY-MM-DD' in local time (journal days are local days). */
  function toISODate(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function todayISO(now) { return toISODate(now || new Date()); }

  /** 'YYYY-MM-DD' -> Date at local noon (noon avoids DST edge cases). */
  function parseISODate(iso) {
    var p = iso.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2], 12, 0, 0, 0);
  }

  function addDays(iso, n) {
    var d = parseISODate(iso);
    d.setDate(d.getDate() + n);
    return toISODate(d);
  }

  /** Whole days from a to b (b - a). */
  function diffDays(a, b) {
    return Math.round((parseISODate(b) - parseISODate(a)) / 86400000);
  }

  /** ISO week key 'YYYY-Www' (weeks start Monday) — used for freeze quota. */
  function weekKey(iso) {
    var d = parseISODate(iso);
    // Shift to Thursday of the same week: its year is the ISO week-year.
    var day = (d.getDay() + 6) % 7; // Mon=0 .. Sun=6
    d.setDate(d.getDate() - day + 3);
    var year = d.getFullYear();
    var firstThu = new Date(year, 0, 4, 12);
    var fday = (firstThu.getDay() + 6) % 7;
    firstThu.setDate(firstThu.getDate() - fday + 3);
    var week = 1 + Math.round((d - firstThu) / (7 * 86400000));
    return year + '-W' + pad(week);
  }

  /* ---------------- titles ---------------- */

  var WEEKDAYS_HE = ['יום ראשון', 'יום שני', 'יום שלישי', 'יום רביעי',
                     'יום חמישי', 'יום שישי', 'שבת'];

  /** Hebrew weekday name for a journal date, e.g. 'יום שני'. */
  function weekdayTitle(iso) { return WEEKDAYS_HE[parseISODate(iso).getDay()]; }

  /**
   * Title to show for an entry: the manual title if one was written,
   * otherwise the Hebrew weekday, derived from the date at display time.
   * The editor shows this as the field's real value (Zak asked for the
   * weekday to be written by itself, not typed by him), but it is stored
   * as empty text with author null — "auto" — so two devices can never
   * fight over it and clearing a manual title brings the weekday back.
   */
  function displayTitle(titleText, iso) {
    var t = (titleText || '').trim();
    return t || weekdayTitle(iso);
  }

  /**
   * Is this stored title the automatic weekday (i.e. not really written
   * by anyone)? True when empty, or when it literally equals the weekday
   * name — e.g. a title Zak typed by hand before auto-titles existed.
   * An auto-title alone never makes a day count for the streak.
   */
  function isAutoTitle(titleText, iso) {
    var t = (titleText || '').trim();
    return !t || t === weekdayTitle(iso);
  }

  /**
   * What to store for a title field value: '' (auto) when the field is
   * empty or still shows the untouched weekday, otherwise the typed text.
   */
  function storedTitleText(fieldValue, iso) {
    return isAutoTitle(fieldValue, iso) ? '' : fieldValue;
  }

  /* ---------------- photo grouping ---------------- */

  function isEmptyTextBlock(b) {
    return !!b && b.type === 'text' && !b.conflictOf &&
      runsToText(b.runs).trim().length === 0;
  }

  /**
   * Group consecutive photo blocks so they render as one Waffle-style
   * grid. Real text (and conflict copies) break a run; EMPTY text blocks
   * do not — an empty paragraph sitting between photos (very common:
   * Enter, then add photos one by one) is absorbed into the grid instead
   * of shattering it into single photos. Empty paragraphs elsewhere are
   * likewise not rendered, except a single trailing one, which is the
   * always-ready writing area under the entry. Data model unchanged:
   * this is purely a rendering grouping.
   * Returns [{type:'photos', blocks:[...]} | {type:'block', block}].
   */
  function groupBlocks(blocks) {
    var list = blocks || [];
    var groups = [];
    list.forEach(function (b, i) {
      if (isEmptyTextBlock(b) && i !== list.length - 1) return; // absorbed
      var last = groups[groups.length - 1];
      if (b.type === 'photo' && !b.conflictOf) {
        if (last && last.type === 'photos') last.blocks.push(b);
        else groups.push({ type: 'photos', blocks: [b] });
      } else {
        groups.push({ type: 'block', block: b });
      }
    });
    return groups;
  }

  /** Grid columns for a run of n photos (Waffle-like layout). */
  function photoGridColumns(n) {
    if (n <= 1) return 1;
    if (n === 2 || n === 4) return 2;
    return 3; // 3, 5, 6, 7+ : three columns, rows continue
  }

  /* ---------------- streak ---------------- */

  /**
   * Compute streaks from covered days.
   * @param {string[]} entryDates  days with a (non-empty) entry
   * @param {string[]} freezeDates days protected by a streak freeze
   * @param {string}   today       'YYYY-MM-DD'
   * @param {number}   seedLongest historical longest from Waffle (1059)
   * Rules: a freeze covers its day. Today not yet written does NOT break
   * the streak (it only breaks once the day ends unwritten).
   */
  function computeStreak(entryDates, freezeDates, today, seedLongest) {
    var covered = new Set([].concat(entryDates || [], freezeDates || []));

    // Current streak: walk backwards from today, or from yesterday if
    // today is still unwritten.
    var cursor = covered.has(today) ? today : addDays(today, -1);
    var current = 0;
    while (covered.has(cursor)) {
      current++;
      cursor = addDays(cursor, -1);
    }

    // Longest run anywhere in the covered set.
    var sorted = Array.from(covered).sort();
    var longest = 0, run = 0, prev = null;
    for (var i = 0; i < sorted.length; i++) {
      run = (prev && diffDays(prev, sorted[i]) === 1) ? run + 1 : 1;
      if (run > longest) longest = run;
      prev = sorted[i];
    }
    longest = Math.max(longest, seedLongest || 0, current);

    return {
      current: current,
      longest: longest,
      todayCovered: covered.has(today),
      yesterdayCovered: covered.has(addDays(today, -1)),
    };
  }

  /** One freeze per ISO week (same rule as Waffle). */
  function canFreeze(freezeDates, today) {
    var wk = weekKey(today);
    return !(freezeDates || []).some(function (d) { return weekKey(d) === wk; });
  }

  /* ---------------- text runs & authorship ---------------- */

  function runsToText(runs) {
    return (runs || []).map(function (r) { return r.text; }).join('');
  }

  /** Merge adjacent runs by the same author; drop empty runs. */
  function normalizeRuns(runs) {
    var out = [];
    (runs || []).forEach(function (r) {
      if (!r || !r.text) return;
      var last = out[out.length - 1];
      if (last && last.author === r.author) last.text += r.text;
      else out.push({ text: r.text, author: r.author });
    });
    return out;
  }

  /** Slice runs to the character range [start, end) of the plain text. */
  function sliceRuns(runs, start, end) {
    var out = [], pos = 0;
    (runs || []).forEach(function (r) {
      var rStart = pos, rEnd = pos + r.text.length;
      pos = rEnd;
      var s = Math.max(start, rStart), e = Math.min(end, rEnd);
      if (e > s) out.push({ text: r.text.slice(s - rStart, e - rStart), author: r.author });
    });
    return out;
  }

  /**
   * Attribute an edit: given the previous runs and the new plain text,
   * produce new runs where unchanged prefix/suffix keep their original
   * authors and the changed middle is attributed to `editor`.
   * (Common-prefix / common-suffix diff — simple, predictable, and right
   * for typing, pasting and word replacement.)
   */
  function applyTextEdit(oldRuns, newText, editor) {
    var oldText = runsToText(oldRuns);
    if (oldText === newText) return normalizeRuns(oldRuns);

    var maxPrefix = Math.min(oldText.length, newText.length);
    var prefix = 0;
    while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix++;

    var maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
    var suffix = 0;
    while (suffix < maxSuffix &&
           oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) {
      suffix++;
    }

    var inserted = newText.slice(prefix, newText.length - suffix);
    var runs = sliceRuns(oldRuns, 0, prefix);
    if (inserted) runs.push({ text: inserted, author: editor });
    runs = runs.concat(sliceRuns(oldRuns, oldText.length - suffix, oldText.length));
    return normalizeRuns(runs);
  }

  /* ---------------- entries ---------------- */

  function emptyEntry(date) {
    return {
      date: date,
      title: { text: '', author: null, updatedAt: 0 },
      blocks: [],
      deletedBlocks: [], // tombstones: [{id, deletedAt}] so deletes sync
      version: 1,
      updatedAt: 0,
    };
  }

  function blockHasContent(b) {
    if (!b) return false;
    if (b.type === 'photo') return !!b.fileId;
    return runsToText(b.runs).trim().length > 0;
  }

  function entryHasContent(entry) {
    if (!entry) return false;
    if (entry.title && !isAutoTitle(entry.title.text, entry.date)) return true;
    return (entry.blocks || []).some(blockHasContent);
  }

  /** Summary row stored in index.json, or null if the day is empty. */
  function indexSummary(entry) {
    if (!entryHasContent(entry)) return null;
    var authors = new Set();
    var photoCount = 0;
    (entry.blocks || []).forEach(function (b) {
      if (!blockHasContent(b)) return;
      if (b.author) authors.add(b.author);
      (b.runs || []).forEach(function (r) { if (r.author) authors.add(r.author); });
      if (b.type === 'photo') photoCount++;
    });
    if (entry.title && entry.title.author &&
        !isAutoTitle(entry.title.text, entry.date)) {
      authors.add(entry.title.author);
    }
    return {
      title: displayTitle(entry.title && entry.title.text, entry.date),
      authors: Array.from(authors).sort(),
      photoCount: photoCount,
      updatedAt: entry.updatedAt || 0,
    };
  }

  function blockContentKey(b) {
    // What counts as "the content" when deciding if a block changed.
    return JSON.stringify({
      type: b.type, runs: b.runs || null,
      fileId: b.fileId || null, name: b.name || null,
    });
  }

  /**
   * Merge two versions of one day's entry (local unsynced vs Drive).
   * Block-level last-writer-wins by updatedAt. If `base` (the last synced
   * snapshot) is given and BOTH sides changed the same block since base,
   * the newer version wins the block and the older is preserved right
   * after it as a conflict copy — text is never silently lost.
   * Deletes propagate via tombstones unless the block was edited after
   * the delete.
   */
  function mergeEntries(local, remote, base) {
    if (!local) return remote;
    if (!remote) return local;
    var date = local.date || remote.date;

    var baseById = {};
    ((base && base.blocks) || []).forEach(function (b) { baseById[b.id] = b; });

    // Union of tombstones, newest per id.
    var tomb = {};
    [local, remote].forEach(function (e) {
      (e.deletedBlocks || []).forEach(function (t) {
        if (!tomb[t.id] || t.deletedAt > tomb[t.id]) tomb[t.id] = t.deletedAt;
      });
    });

    var localById = {}, remoteById = {};
    (local.blocks || []).forEach(function (b) { localById[b.id] = b; });
    (remote.blocks || []).forEach(function (b) { remoteById[b.id] = b; });

    var mergedById = {};
    var conflictCopies = {}; // originalId -> copy block to insert after it

    var ids = new Set([].concat(Object.keys(localById), Object.keys(remoteById)));
    ids.forEach(function (id) {
      var l = localById[id], r = remoteById[id];
      var winner;
      if (l && r) {
        if (blockContentKey(l) === blockContentKey(r)) {
          winner = (l.updatedAt >= r.updatedAt) ? l : r;
        } else {
          var b0 = baseById[id];
          var lChanged = !b0 || blockContentKey(l) !== blockContentKey(b0);
          var rChanged = !b0 || blockContentKey(r) !== blockContentKey(b0);
          if (b0 && lChanged && !rChanged) winner = l;
          else if (b0 && rChanged && !lChanged) winner = r;
          else if (b0 && lChanged && rChanged) {
            // True conflict: keep both.
            var newer = (l.updatedAt >= r.updatedAt) ? l : r;
            var older = (newer === l) ? r : l;
            winner = newer;
            var copy = JSON.parse(JSON.stringify(older));
            copy.id = id + '__conflict_' + (older.updatedAt || 0);
            copy.conflictOf = id;
            copy.createdAt = older.createdAt || newer.createdAt || 0;
            conflictCopies[id] = copy;
          } else {
            winner = (l.updatedAt >= r.updatedAt) ? l : r;
          }
        }
      } else {
        winner = l || r;
      }
      // Tombstone wins unless the block was edited after the delete.
      if (tomb[id] && tomb[id] >= (winner.updatedAt || 0)) {
        delete conflictCopies[id];
        return;
      }
      mergedById[id] = winner;
    });

    // Order: local order first; remote-only blocks slot in after their
    // nearest preceding neighbour from the remote order.
    var order = [];
    (local.blocks || []).forEach(function (b) {
      if (mergedById[b.id] && order.indexOf(b.id) === -1) order.push(b.id);
    });
    (remote.blocks || []).forEach(function (b, i) {
      if (!mergedById[b.id] || order.indexOf(b.id) !== -1) return;
      var insertAt = order.length;
      for (var j = i - 1; j >= 0; j--) {
        var pos = order.indexOf(remote.blocks[j].id);
        if (pos !== -1) { insertAt = pos + 1; break; }
      }
      order.splice(insertAt, 0, b.id);
    });

    var blocks = [];
    order.forEach(function (id) {
      blocks.push(mergedById[id]);
      if (conflictCopies[id]) blocks.push(conflictCopies[id]);
    });

    // Title: last writer wins.
    var lt = local.title || { text: '', updatedAt: 0 };
    var rt = remote.title || { text: '', updatedAt: 0 };
    var title = ((lt.updatedAt || 0) >= (rt.updatedAt || 0)) ? lt : rt;

    return {
      date: date,
      title: title,
      blocks: blocks,
      deletedBlocks: Object.keys(tomb).map(function (id) {
        return { id: id, deletedAt: tomb[id] };
      }),
      version: Math.max(local.version || 1, remote.version || 1),
      updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
    };
  }

  /* ---------------- index ---------------- */

  function emptyIndex() {
    return {
      version: 1,
      meta: { longestStreakSeed: 1059, freezes: [] },
      entries: {}, // date -> {title, authors, photoCount, updatedAt}
    };
  }

  /** Return a new index with `entry`'s summary applied (or removed). */
  function applyEntryToIndex(index, entry) {
    var next = JSON.parse(JSON.stringify(index || emptyIndex()));
    if (!next.meta) next.meta = { longestStreakSeed: 1059, freezes: [] };
    if (!next.entries) next.entries = {};
    var summary = indexSummary(entry);
    if (summary) next.entries[entry.date] = summary;
    else delete next.entries[entry.date];
    return next;
  }

  /** Merge two indexes (e.g. local freezes + remote entries). */
  function mergeIndex(a, b) {
    a = a || emptyIndex(); b = b || emptyIndex();
    var out = emptyIndex();
    out.meta.longestStreakSeed = Math.max(
      (a.meta && a.meta.longestStreakSeed) || 0,
      (b.meta && b.meta.longestStreakSeed) || 0, 1059);
    out.meta.freezes = Array.from(new Set([].concat(
      (a.meta && a.meta.freezes) || [], (b.meta && b.meta.freezes) || []))).sort();
    [a, b].forEach(function (idx) {
      Object.keys(idx.entries || {}).forEach(function (date) {
        var cur = out.entries[date], cand = idx.entries[date];
        if (!cur || (cand.updatedAt || 0) >= (cur.updatedAt || 0)) {
          out.entries[date] = cand;
        }
      });
    });
    return out;
  }

  var api = {
    toISODate: toISODate, todayISO: todayISO, parseISODate: parseISODate,
    addDays: addDays, diffDays: diffDays, weekKey: weekKey,
    computeStreak: computeStreak, canFreeze: canFreeze,
    runsToText: runsToText, normalizeRuns: normalizeRuns,
    sliceRuns: sliceRuns, applyTextEdit: applyTextEdit,
    emptyEntry: emptyEntry, blockHasContent: blockHasContent,
    entryHasContent: entryHasContent, indexSummary: indexSummary,
    mergeEntries: mergeEntries,
    emptyIndex: emptyIndex, applyEntryToIndex: applyEntryToIndex,
    mergeIndex: mergeIndex,
    weekdayTitle: weekdayTitle, displayTitle: displayTitle,
    isAutoTitle: isAutoTitle, storedTitleText: storedTitleText,
    isEmptyTextBlock: isEmptyTextBlock,
    groupBlocks: groupBlocks, photoGridColumns: photoGridColumns,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.JournalLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
