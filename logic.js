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
      reactions: {},     // author -> {emoji, at} (emoji null = removed)
      readBy: {},        // author -> timestamp last read this day
      version: 1,
      updatedAt: 0,
    };
  }

  function blockHasContent(b) {
    if (!b) return false;
    if (b.type === 'photo' || b.type === 'audio') return !!b.fileId;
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
    var photoCount = 0, audioCount = 0, cover = null;
    (entry.blocks || []).forEach(function (b) {
      if (!blockHasContent(b)) return;
      if (b.author) authors.add(b.author);
      (b.runs || []).forEach(function (r) { if (r.author) authors.add(r.author); });
      if (b.type === 'photo') { photoCount++; if (!cover) cover = b.fileId; }
      if (b.type === 'audio') audioCount++;
    });
    if (entry.title && entry.title.author &&
        !isAutoTitle(entry.title.text, entry.date)) {
      authors.add(entry.title.author);
    }
    var reactions = {};
    Object.keys(sanitizeReactions(entry.reactions)).forEach(function (a) {
      var e = reactionEmoji(entry, a);
      if (e) reactions[a] = e;
    });
    return {
      title: displayTitle(entry.title && entry.title.text, entry.date),
      authors: Array.from(authors).sort(),
      photoCount: photoCount,
      audioCount: audioCount,
      cover: cover, // first photo fileId, for calendar thumbnails
      reactions: reactions,
      readBy: Object.keys(sanitizeReadBy(entry.readBy)).sort(),
      updatedAt: entry.updatedAt || 0,
    };
  }

  function blockContentKey(b) {
    // What counts as "the content" when deciding if a block changed.
    return JSON.stringify({
      type: b.type, runs: b.runs || null,
      fileId: b.fileId || null, name: b.name || null,
      duration: b.duration || null, mimeType: b.mimeType || null,
    });
  }

  /**
   * The single edit that turns oldText into newText, as a replaced range
   * plus inserted text (common-prefix / common-suffix diff, same model
   * as applyTextEdit). Simultaneous typing in one paragraph produces two
   * of these against the shared base; if their ranges do not overlap,
   * both can be applied — that is the co-editing merge.
   */
  function diffEdit(oldText, newText) {
    oldText = oldText || ''; newText = newText || '';
    var maxPrefix = Math.min(oldText.length, newText.length);
    var prefix = 0;
    while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix++;
    var maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
    var suffix = 0;
    while (suffix < maxSuffix &&
           oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) {
      suffix++;
    }
    return {
      start: prefix,
      end: oldText.length - suffix,
      inserted: newText.slice(prefix, newText.length - suffix),
    };
  }

  /**
   * Where a caret offset lands after oldText became newText (remote edit
   * arriving while typing): unchanged before the edit, shifted by the
   * size delta after it, clamped to the end of the inserted text when
   * the caret sat inside the replaced range.
   */
  function adjustOffsetForEdit(oldText, newText, offset) {
    var e = diffEdit(oldText, newText);
    if (offset <= e.start) return offset;
    var delta = e.inserted.length - (e.end - e.start);
    if (offset >= e.end) return offset + delta;
    return e.start + e.inserted.length;
  }

  /**
   * Multi-hunk diff base->side (LCS over characters). Fast-lane typing
   * means one side often already contains the other's edit plus its own
   * at the other end of the paragraph ("אתמול … בבוקר"); a single-hunk
   * diff would re-apply the shared insertion and duplicate words.
   * Hunks: {start, end (base range), sideStart, inserted}.
   * Falls back to one hunk for very long paragraphs (LCS cost cap).
   */
  function diffHunks(baseText, sideText) {
    var n = baseText.length, m = sideText.length;
    if (!n || !m || n * m > 4000000) {
      var e = diffEdit(baseText, sideText);
      return [{ start: e.start, end: e.end, sideStart: e.start,
                inserted: e.inserted }];
    }
    var dp = new Uint32Array((n + 1) * (m + 1));
    for (var i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        dp[i * (m + 1) + j] = baseText[i] === sideText[j]
          ? dp[(i + 1) * (m + 1) + j + 1] + 1
          : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
      }
    }
    var hunks = [], cur = null;
    i = 0; j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && baseText[i] === sideText[j]) {
        if (cur) { hunks.push(cur); cur = null; }
        i++; j++;
      } else if (j < m && (i === n ||
          dp[i * (m + 1) + j + 1] >= dp[(i + 1) * (m + 1) + j])) {
        if (!cur) cur = { start: i, end: i, sideStart: j, inserted: '' };
        cur.inserted += sideText[j]; j++;
      } else {
        if (!cur) cur = { start: i, end: i, sideStart: j, inserted: '' };
        cur.end = ++i;
      }
    }
    if (cur) hunks.push(cur);
    return hunks.filter(function (h) {
      return h.start !== h.end || h.inserted;
    });
  }

  function editsOverlap(a, b) {
    var aInsert = a.start === a.end, bInsert = b.start === b.end;
    if (aInsert && bInsert) return false; // both kept, ordered deterministically
    if (aInsert) return b.start < a.start && a.start < b.end;
    if (bInsert) return a.start < b.start && b.start < a.end;
    return Math.max(a.start, b.start) < Math.min(a.end, b.end);
  }

  /** Deterministic winner between two block versions (same on both devices). */
  function compareBlockVersions(a, b) {
    if ((a.updatedAt || 0) !== (b.updatedAt || 0)) {
      return (a.updatedAt || 0) - (b.updatedAt || 0);
    }
    var ka = (a.lastEditor || '') + '|' + blockContentKey(a);
    var kb = (b.lastEditor || '') + '|' + blockContentKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  }

  /**
   * Three-way merge of one text paragraph both sides edited since base.
   * Non-overlapping edits (Zak appends at the end while Yifat inserts at
   * the start — the normal simultaneous-typing case) merge into one
   * paragraph with both authors' runs intact. Returns null when the
   * edits truly overlap (both rewrote the same words); the caller then
   * keeps both versions as a conflict copy so nothing is lost.
   */
  function mergeTextBlocks(local, remote, base) {
    if (!base || base.type !== 'text' ||
        local.type !== 'text' || remote.type !== 'text') return null;
    var baseText = runsToText(base.runs);
    var localText = runsToText(local.runs);
    var remoteText = runsToText(remote.runs);
    if (localText === remoteText) {
      return JSON.parse(JSON.stringify(
        compareBlockVersions(local, remote) >= 0 ? local : remote));
    }
    // Multi-hunk edits per side; identical hunks (one side already
    // contains the other's typing, the fast-lane norm) apply once.
    var all = [];
    [local, remote].forEach(function (side) {
      diffHunks(baseText, runsToText(side.runs)).forEach(function (h) {
        h.runs = sliceRuns(side.runs, h.sideStart,
                           h.sideStart + h.inserted.length);
        h.author = side.lastEditor || side.author || '';
        h.updatedAt = side.updatedAt || 0;
        var dup = all.some(function (x) {
          return x.start === h.start && x.end === h.end &&
                 x.inserted === h.inserted;
        });
        if (!dup) all.push(h);
      });
    });
    for (var i = 0; i < all.length; i++) {
      for (var j = i + 1; j < all.length; j++) {
        if (editsOverlap(all[i], all[j])) return null;
      }
    }
    // Order by position; insertion at the start of a replaced range
    // goes before it; two insertions at one point order by author+text
    // so both devices build the identical paragraph.
    all.sort(function (x, y) {
      if (x.start !== y.start) return x.start - y.start;
      var xIns = x.start === x.end, yIns = y.start === y.end;
      if (xIns !== yIns) return xIns ? -1 : 1;
      var kx = x.author + '|' + x.inserted, ky = y.author + '|' + y.inserted;
      return kx < ky ? -1 : kx > ky ? 1 : 0;
    });
    var runs = [], pos = 0;
    all.forEach(function (edit) {
      runs = runs.concat(sliceRuns(base.runs, pos, edit.start));
      runs = runs.concat(edit.runs);
      pos = Math.max(pos, edit.end);
    });
    runs = runs.concat(sliceRuns(base.runs, pos, baseText.length));
    var newer = compareBlockVersions(local, remote) >= 0 ? local : remote;
    return {
      id: base.id, type: 'text',
      author: base.author || newer.author,
      lastEditor: newer.lastEditor || newer.author,
      createdAt: Math.min(local.createdAt || 0, remote.createdAt || 0) ||
                 base.createdAt || 0,
      updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0),
      runs: normalizeRuns(runs),
    };
  }

  /**
   * Title merge. One side changed since base -> that side. Both changed
   * to different manual titles -> both are kept ("A · B", deterministic
   * order) rather than one silently overwriting the other. Clearing to
   * the auto weekday never beats a manual title written meanwhile.
   */
  function mergeTitle(local, remote, base) {
    var lt = local || { text: '', author: null, updatedAt: 0 };
    var rt = remote || { text: '', author: null, updatedAt: 0 };
    if (!base) { // no shared snapshot: cannot tell who changed, LWW
      return (lt.updatedAt || 0) >= (rt.updatedAt || 0) ? lt : rt;
    }
    var bt = base;
    if (lt.text === rt.text) {
      return (lt.updatedAt || 0) >= (rt.updatedAt || 0) ? lt : rt;
    }
    var lChanged = lt.text !== bt.text, rChanged = rt.text !== bt.text;
    if (lChanged && !rChanged) return lt;
    if (rChanged && !lChanged) return rt;
    if (!lChanged && !rChanged) return lt;
    if (!lt.text) return rt;
    if (!rt.text) return lt;
    if (lt.text.indexOf(rt.text) !== -1) return lt;
    if (rt.text.indexOf(lt.text) !== -1) return rt;
    var pair = [lt, rt].sort(function (x, y) {
      var kx = (x.author || '') + '|' + x.text;
      var ky = (y.author || '') + '|' + y.text;
      return kx < ky ? -1 : kx > ky ? 1 : 0;
    });
    var newer = (lt.updatedAt || 0) >= (rt.updatedAt || 0) ? lt : rt;
    return {
      text: pair[0].text + ' · ' + pair[1].text,
      author: newer.author,
      updatedAt: Math.max(lt.updatedAt || 0, rt.updatedAt || 0),
    };
  }

  /**
   * Canonical form for change/convergence checks: transient upload
   * placeholders and empty writing-area paragraphs carry no content and
   * differ per device, so they are ignored; tombstones are sorted.
   */
  function canonicalEntry(entry) {
    if (!entry) return null;
    var copy = JSON.parse(JSON.stringify(entry));
    copy.blocks = (copy.blocks || []).filter(function (b) {
      return !b.uploading && !isEmptyTextBlock(b);
    });
    copy.blocks.forEach(function (b) {
      delete b.localPreview; delete b.progress; delete b._file;
    });
    copy.deletedBlocks = (copy.deletedBlocks || []).slice().sort(
      function (x, y) { return x.id < y.id ? -1 : x.id > y.id ? 1 : 0; });
    return copy;
  }

  function entriesEqual(a, b) {
    return JSON.stringify(canonicalEntry(a)) ===
           JSON.stringify(canonicalEntry(b));
  }

  /**
   * Who (other than `selfAuthor`) changed the remote entry since base,
   * and when — drives the gentle "יפעת כותבת עכשיו…" presence line.
   * Returns {author, updatedAt} or null.
   */
  function remoteActivity(base, remote, selfAuthor) {
    if (!remote) return null;
    var best = null;
    function consider(author, updatedAt) {
      if (!author || author === selfAuthor) return;
      if (!best || (updatedAt || 0) > best.updatedAt) {
        best = { author: author, updatedAt: updatedAt || 0 };
      }
    }
    var baseById = {};
    ((base && base.blocks) || []).forEach(function (b) { baseById[b.id] = b; });
    (remote.blocks || []).forEach(function (b) {
      var b0 = baseById[b.id];
      if (!b0 || blockContentKey(b) !== blockContentKey(b0)) {
        consider(b.lastEditor || b.author, b.updatedAt);
      }
    });
    var bt = (base && base.title) || { text: '' };
    if (remote.title && remote.title.text !== bt.text) {
      consider(remote.title.author, remote.title.updatedAt);
    }
    return best;
  }

  /**
   * Merge two versions of one day's entry (local vs Drive), three-way
   * against `base` (the last snapshot both sides shared). This is the
   * simultaneous-typing merge; it is deterministic — both devices compute
   * the identical result from the same inputs, so repeated poll/sync
   * rounds converge instead of flip-flopping:
   *  - Different blocks edited: both kept.
   *  - Same paragraph, non-overlapping edits: merged run-by-run with
   *    author colours intact (mergeTextBlocks).
   *  - Same paragraph, overlapping edits: deterministic winner in place,
   *    the other version preserved right after it as a conflict copy —
   *    text is never silently lost, and the copy's id is deterministic
   *    so re-merging never duplicates it.
   *  - Delete vs edit: an edit made since base beats a tombstone (the
   *    paragraph survives); deleting an untouched paragraph propagates.
   *  - Blocks added on both sides slot after their nearest base
   *    neighbour, ordered by (createdAt, id) — same order on both devices.
   *  - Empty writing-area paragraphs are pruned (except the local
   *    trailing one) so the two devices' empty blocks never accumulate.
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
          winner = compareBlockVersions(l, r) >= 0 ? l : r;
        } else {
          var b0 = baseById[id];
          var lChanged = !b0 || blockContentKey(l) !== blockContentKey(b0);
          var rChanged = !b0 || blockContentKey(r) !== blockContentKey(b0);
          if (b0 && lChanged && !rChanged) winner = l;
          else if (b0 && rChanged && !lChanged) winner = r;
          else if (b0 && lChanged && rChanged) {
            // Both edited the same block: try a run-level merge first
            // (the simultaneous-typing case); only a true overlap falls
            // back to keeping both versions.
            winner = mergeTextBlocks(l, r, b0);
            if (!winner) {
              var newer = compareBlockVersions(l, r) >= 0 ? l : r;
              var older = (newer === l) ? r : l;
              winner = newer;
              var copy = JSON.parse(JSON.stringify(older));
              copy.id = id + '__conflict_' + (older.updatedAt || 0);
              copy.conflictOf = id;
              copy.createdAt = older.createdAt || newer.createdAt || 0;
              conflictCopies[id] = copy;
            }
          } else {
            winner = compareBlockVersions(l, r) >= 0 ? l : r;
          }
        }
      } else {
        winner = l || r;
      }
      // Tombstone: deletes an untouched block, but an edit made since
      // base beats a simultaneous delete — the text survives. (Without
      // a base, fall back to timestamps.)
      if (tomb[id]) {
        var bBase = baseById[id];
        var editedSinceBase = bBase &&
          blockContentKey(winner) !== blockContentKey(bBase);
        if (!editedSinceBase && tomb[id] >= (winner.updatedAt || 0)) {
          delete conflictCopies[id];
          return;
        }
        if (editedSinceBase) delete tomb[id]; // resurrection is settled
      }
      mergedById[id] = winner;
    });

    // A conflict copy generated here may already exist as a real block
    // (the other device merged first and uploaded it): never duplicate.
    Object.keys(conflictCopies).forEach(function (id) {
      if (mergedById[conflictCopies[id].id]) delete conflictCopies[id];
    });

    // Prune empty writing-area paragraphs, keeping only the local
    // trailing one (where the caret may be). They carry no content, and
    // unioning both devices' empties would accumulate forever.
    var localBlocks = local.blocks || [];
    var localTrailing = localBlocks[localBlocks.length - 1];
    Object.keys(mergedById).forEach(function (id) {
      var b = mergedById[id];
      if (isEmptyTextBlock(b) && !(localTrailing && id === localTrailing.id)) {
        delete mergedById[id];
        delete conflictCopies[id];
      }
    });

    // Deterministic order. With a base: base order for shared blocks,
    // additions grouped after their nearest preceding base block and
    // sorted by (createdAt, id). Without a base: local order, with
    // remote-only blocks after their nearest preceding neighbour.
    var order = [];
    function place(id) { if (order.indexOf(id) === -1) order.push(id); }
    if (base && (base.blocks || []).length) {
      (base.blocks || []).forEach(function (b) {
        if (mergedById[b.id]) place(b.id);
      });
      var additions = [];
      [local, remote].forEach(function (side) {
        var anchor = null;
        (side.blocks || []).forEach(function (b) {
          if (baseById[b.id]) { anchor = b.id; return; }
          if (mergedById[b.id] && order.indexOf(b.id) === -1 &&
              !additions.some(function (x) { return x.id === b.id; })) {
            additions.push({ id: b.id, anchor: anchor,
                             createdAt: mergedById[b.id].createdAt || 0 });
          }
        });
      });
      additions.sort(function (x, y) {
        if (x.createdAt !== y.createdAt) return x.createdAt - y.createdAt;
        return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
      });
      additions.forEach(function (add) {
        if (order.indexOf(add.id) !== -1) return;
        var insertAt = add.anchor ? order.indexOf(add.anchor) + 1 : 0;
        if (insertAt <= 0 && add.anchor) insertAt = order.length;
        // Stay behind earlier additions anchored to the same base block.
        while (insertAt < order.length &&
               additions.some(function (x) {
                 return x.id === order[insertAt] && x.anchor === add.anchor;
               })) insertAt++;
        order.splice(insertAt, 0, add.id);
      });
      // Anything left (e.g. conflict copies from the other device).
      [local, remote].forEach(function (side) {
        (side.blocks || []).forEach(function (b, i) {
          if (!mergedById[b.id] || order.indexOf(b.id) !== -1) return;
          var insertAt = order.length;
          for (var j = i - 1; j >= 0; j--) {
            var pos = order.indexOf(side.blocks[j].id);
            if (pos !== -1) { insertAt = pos + 1; break; }
          }
          order.splice(insertAt, 0, b.id);
        });
      });
    } else {
      (local.blocks || []).forEach(function (b) {
        if (mergedById[b.id]) place(b.id);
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
    }

    var blocks = [];
    var seen = {};
    order.forEach(function (id) {
      if (seen[id] || !mergedById[id]) return;
      seen[id] = true;
      blocks.push(mergedById[id]);
      var copy = conflictCopies[id];
      if (copy && !seen[copy.id]) { seen[copy.id] = true; blocks.push(copy); }
    });

    return {
      date: date,
      title: mergeTitle(local.title, remote.title, base && base.title),
      reactions: mergeReactions(local.reactions, remote.reactions),
      readBy: mergeReadBy(local.readBy, remote.readBy),
      blocks: blocks,
      deletedBlocks: Object.keys(tomb).sort().map(function (id) {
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

  /* ---------------- fast co-editing cadence ----------------
   * Zak wants the other device to see typing almost immediately, on any
   * device (phone or computer). Two lanes:
   *  1. Drive fast lane: adaptive polling/upload (this section).
   *  2. WebRTC data channel phone<->phone / phone<->computer /
   *     computer<->computer (signaling section below), Drive remains
   *     the source of truth either way. */

  var POLL_ACTIVE_MS = 400;    // either side typed in the last 30s
  var POLL_IDLE_MS = 2000;     // day open, nobody typing
  var POLL_FALLBACK_MS = 3000; // quota/error backoff floor
  var UPLOAD_DEBOUNCE_MS = 150;
  var UPLOAD_CAP_MS = 800;    // continuous typing: upload at least this often
  var ACTIVE_WINDOW_MS = 30000;

  /**
   * How long until the next Drive revision check for the open day.
   * opts: {now, lastLocalEditAt, lastRemoteEditAt, presenceUntil,
   *        failures, quotaBackoffUntil, p2pLive}
   * Quota trouble or repeated failures always win over speed: the
   * aggressive cadence stops and we fall back to >=3s with backoff.
   * With a live P2P channel Drive is only the persistence check, so
   * polling relaxes to idle cadence even while typing.
   */
  function pollIntervalMs(opts) {
    opts = opts || {};
    var now = opts.now || 0;
    if (opts.quotaBackoffUntil && opts.quotaBackoffUntil > now) {
      return Math.max(POLL_FALLBACK_MS, opts.quotaBackoffUntil - now);
    }
    if (opts.failures) {
      return Math.min(POLL_FALLBACK_MS * Math.pow(2, opts.failures - 1), 60000);
    }
    if (opts.p2pLive) return POLL_IDLE_MS;
    var active = (opts.presenceUntil && opts.presenceUntil > now) ||
      (opts.lastLocalEditAt && now - opts.lastLocalEditAt < ACTIVE_WINDOW_MS) ||
      (opts.lastRemoteEditAt && now - opts.lastRemoteEditAt < ACTIVE_WINDOW_MS);
    return active ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  /**
   * Delay before uploading local typing to Drive: 150ms after a pause,
   * but never more than 800ms from the first unsynced keystroke.
   * During quota backoff, uploads also slow down (text is safe locally
   * and on the P2P lane meanwhile).
   */
  function uploadDelayMs(opts) {
    opts = opts || {};
    var now = opts.now || 0;
    if (opts.quotaBackoffUntil && opts.quotaBackoffUntil > now) {
      return Math.min(Math.max(POLL_FALLBACK_MS, opts.quotaBackoffUntil - now), 30000);
    }
    if (!opts.dirtySince) return UPLOAD_DEBOUNCE_MS;
    var cap = opts.dirtySince + UPLOAD_CAP_MS - now;
    return Math.max(0, Math.min(UPLOAD_DEBOUNCE_MS, cap));
  }


  /** Drive discovery query: list a folder's children by parent id.
   * Deliberately NO name search — Drive's name index lags seconds
   * behind creation, which stalled signaling/entry discovery; a
   * parent listing is consistent immediately. Match names locally. */
  function driveChildrenQuery(parentId) {
    return "'" + parentId + "' in parents and trashed = false";
  }

  /** Sync ordering: the entry always goes first; the index (streak/
   * feed summary) is deferred so it never delays typing reaching the
   * other device. */
  function syncPlan(opts) {
    opts = opts || {};
    var plan = [];
    if (opts.dirty) plan.push('entry');
    if (opts.dirty || opts.indexDirty) plan.push('index-deferred');
    return plan;
  }

  function formatDurationMs(ms) {
    if (ms === null || ms === undefined || !isFinite(ms)) return '—';
    if (ms < 1000) return Math.round(ms) + 'ms';
    return (ms / 1000).toFixed(1) + 's';
  }
  function formatSyncOk(ms) {
    return 'נשמר ב־Drive ✓' +
      (ms === null || ms === undefined ? '' : ' ' + formatDurationMs(ms));
  }
  /** One-line diagnostics Zak can read back: mode + timings. */
  function formatDiagnostics(d) {
    d = d || {};
    var mode = d.mode === 'p2p' ? 'ישיר ⚡'
      : d.mode === 'connecting' ? 'מתחבר ישירות…'
      : d.mode === 'searching' ? 'מחפש את המכשיר השני…'
      : 'Drive';
    return 'סנכרון: ' + mode +
      ' · בדיקה כל ' + formatDurationMs(d.pollMs) +
      ' · העלאה ' + formatDurationMs(d.uploadMs) +
      ' · הורדה ' + formatDurationMs(d.downloadMs);
  }

  /** Sanitize a remote-caret/typing presence payload (P2P or signal). */
  function sanitizePresence(p) {
    if (!p || typeof p !== 'object') return null;
    var caret = null;
    if (p.caret && typeof p.caret === 'object') {
      if (p.caret.title) {
        caret = { title: true,
          offset: Math.max(0, Math.min(10000, Number(p.caret.offset) || 0)) };
      } else if (typeof p.caret.blockId === 'string' &&
                 p.caret.blockId.length <= 128) {
        caret = { blockId: p.caret.blockId,
          offset: Math.max(0, Math.min(100000, Number(p.caret.offset) || 0)) };
      }
    }
    return { caret: caret, typing: !!p.typing, ts: Number(p.ts) || 0 };
  }

  /** Drive quota / rate-limit error? (429, or 403 with a quota reason.) */
  function isQuotaError(err) {
    if (!err) return false;
    if (err.status === 429) return true;
    var s = String((err && err.message) || err) + ' ' + String(err.body || '');
    return /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|RESOURCE_EXHAUSTED/i.test(s) ||
      (err.status === 403 && /quota|rate limit/i.test(s));
  }

  /* ---------------- WebRTC fast lane (signaling via Drive) ----------------
   * When both devices (any combination of phone/computer, including two
   * devices of the same author) have the same day open, they open an
   * RTCDataChannel directly between them: typing appears sub-second.
   * There is no realtime server and no third-party backend: the SDP
   * offer/answer and ICE candidates are exchanged through small JSON
   * files in the private Drive journal folder (presence/ subfolder),
   * and Drive sync keeps running exactly as before — the channel is
   * only a fast lane, never the storage. If NAT/firewall blocks the
   * direct route (no TURN server, by design), everything silently
   * falls back to the Drive fast lane above.
   * The state machine here is transport-agnostic: app.js injects the
   * real RTCPeerConnection + Drive file store; tests inject fakes. */

  var SIGNAL_TTL_MS = 45000;       // presence/offer/answer freshness
  var SIGNAL_STALE_DELETE_MS = 600000; // opportunistic cleanup after 10min
  var P2P_MAX_MESSAGE_BYTES = 262144;

  function peerKey(author, deviceId) { return author + ':' + deviceId; }

  function signalFileName(author, deviceId) {
    return 'signal-' + String(author).replace(/[^a-z0-9_-]/gi, '') + '-' +
      String(deviceId).replace(/[^a-z0-9_-]/gi, '') + '.json';
  }

  /**
   * Deterministic initiator so both sides agree who offers without
   * negotiation: author order first (zak offers to yifat), then device
   * id — which also covers two devices of the same author.
   */
  function isInitiator(self, peer) {
    var rank = { zak: 0, yifat: 1 };
    var ra = rank[self.author] !== undefined ? rank[self.author] : 2;
    var rb = rank[peer.author] !== undefined ? rank[peer.author] : 2;
    if (ra !== rb) return ra < rb;
    return String(self.deviceId) < String(peer.deviceId);
  }

  function isFreshSignal(sig, now, ttl) {
    return !!(sig && sig.ts && now - sig.ts < (ttl || SIGNAL_TTL_MS) &&
      sig.ts - now < 120000); // tolerate modest clock skew
  }

  /**
   * Validate + sanitize an incoming data-channel message. Only entry
   * snapshots for the currently open day are accepted; anything else
   * (wrong day, malformed, oversized, transient upload placeholders)
   * is rejected. Returns {type:'entry', date, entry} or
   * {type:'hello', date, author} or null.
   */
  function validateP2PMessage(raw, openDate) {
    var msg = raw;
    if (typeof raw === 'string') {
      if (raw.length > P2P_MAX_MESSAGE_BYTES) return null;
      try { msg = JSON.parse(raw); } catch (e) { return null; }
    }
    if (!msg || typeof msg !== 'object') return null;
    if (msg.date !== openDate) return null;
    if (msg.type === 'hello') {
      return { type: 'hello', date: msg.date,
               author: typeof msg.author === 'string' ? msg.author : null };
    }
    if (msg.type === 'caret') {
      return { type: 'caret', date: msg.date,
               author: typeof msg.author === 'string' ? msg.author : null,
               presence: sanitizePresence(msg.presence) };
    }
    if (msg.type !== 'entry') return null;
    var e = msg.entry;
    if (!e || typeof e !== 'object' || e.date !== openDate) return null;
    if (!Array.isArray(e.blocks) || e.blocks.length > 5000) return null;
    if (!e.title || typeof e.title !== 'object') return null;
    var blocks = [];
    for (var i = 0; i < e.blocks.length; i++) {
      var b = e.blocks[i];
      if (!b || typeof b !== 'object' || typeof b.id !== 'string' ||
          (b.type !== 'text' && b.type !== 'photo' &&
           b.type !== 'audio')) return null;
      if (b.uploading) continue; // placeholders never travel
      var copy = JSON.parse(JSON.stringify(b));
      delete copy.localPreview; delete copy.progress; delete copy._file;
      delete copy.uploading;
      blocks.push(copy);
    }
    return {
      type: 'entry', date: openDate,
      entry: {
        date: openDate,
        title: {
          text: typeof e.title.text === 'string' ? e.title.text : '',
          author: typeof e.title.author === 'string' ? e.title.author : null,
          updatedAt: Number(e.title.updatedAt) || 0,
        },
        blocks: blocks,
        reactions: sanitizeReactions(e.reactions),
        readBy: sanitizeReadBy(e.readBy),
        deletedBlocks: Array.isArray(e.deletedBlocks)
          ? e.deletedBlocks.filter(function (t) {
              return t && typeof t.id === 'string';
            }).map(function (t) {
              return { id: t.id, deletedAt: Number(t.deletedAt) || 0 };
            })
          : [],
        version: Number(e.version) || 1,
        updatedAt: Number(e.updatedAt) || 0,
      },
    };
  }

  /**
   * Signaling session for one open day.
   * opts: {
   *   author, deviceId, date,
   *   store: {listSignals()->Promise<[{name,data}]>,
   *           writeSignal(name,obj)->Promise, deleteSignal(name)->Promise},
   *   createPeerConnection()->RTCPeerConnection-like,
   *   onEntry(entry, fromAuthor), onState(state, peerAuthor),
   *   getEntry()->entry|null (sent when the channel opens),
   *   now()->ms, random()->string, manualPoll (tests: no timers)
   * }
   * States: 'waiting' (no peer), 'connecting', 'live', 'fallback'
   * (peer present but direct route failed; Drive lane carries on),
   * 'stopped'.
   */
  function createSignalingSession(opts) {
    var self = { author: opts.author, deviceId: opts.deviceId };
    var selfKey = peerKey(self.author, self.deviceId);
    var fileName = signalFileName(self.author, self.deviceId);
    var nowFn = opts.now || function () { return Date.now(); };
    var random = opts.random || function () {
      return Math.random().toString(36).slice(2, 10);
    };
    var session = {
      state: 'stopped', peer: null, pc: null, channel: null,
      sessionId: null, candidates: [], addedCandidates: {},
      remoteDescriptionSet: false, started: false,
      pollTimer: null, heartbeatTimer: null, reconnectTimer: null,
      iceWriteTimer: null, connectingSince: 0, retryAt: 0,
      failures: 0, lastSignalWritten: '',
    };

    function setState(state) {
      if (session.state === state) return;
      session.state = state;
      if (state === 'connecting') session.connectingSince = nowFn();
      if (opts.onState) {
        opts.onState(state, session.peer ? session.peer.author : null);
      }
    }

    function signalObject(phase, extra) {
      var obj = {
        v: 1, author: self.author, deviceId: self.deviceId,
        date: opts.date, ts: nowFn(), phase: phase,
        sessionId: session.sessionId,
        to: session.peer ? peerKey(session.peer.author, session.peer.deviceId) : null,
        sdp: null, candidates: session.candidates.slice(),
        presence: opts.getPresence ? sanitizePresence(opts.getPresence()) : null,
      };
      if (extra) Object.keys(extra).forEach(function (k) { obj[k] = extra[k]; });
      return obj;
    }

    var writeInFlight = null, writeQueued = null;
    function writeSignal(phase, extra) {
      var obj = signalObject(phase, extra);
      var serialized = JSON.stringify(obj);
      // Heartbeats must refresh ts even when nothing else changed.
      if (serialized === session.lastSignalWritten && phase !== 'present') {
        return Promise.resolve();
      }
      if (writeInFlight) { writeQueued = [phase, extra]; return writeInFlight; }
      session.lastSignalWritten = serialized;
      writeInFlight = Promise.resolve()
        .then(function () { return opts.store.writeSignal(fileName, obj); })
        .catch(function () { /* signaling is best-effort; Drive lane remains */ })
        .then(function () {
          writeInFlight = null;
          if (writeQueued && session.started) {
            var q = writeQueued; writeQueued = null;
            return writeSignal(q[0], q[1]);
          }
        });
      return writeInFlight;
    }

    function closePeer() {
      if (session.channel) {
        try { session.channel.close(); } catch (e) {}
        session.channel = null;
      }
      if (session.pc) {
        try { session.pc.close(); } catch (e) {}
        session.pc = null;
      }
      session.remoteDescriptionSet = false;
      session.addedCandidates = {};
      session.candidates = [];
    }

    function failToFallback() {
      var hadPeer = !!session.peer;
      closePeer();
      session.sessionId = null;
      setState(hadPeer ? 'fallback' : 'waiting');
      // Retry the direct route later (network may change); the Drive
      // fast lane carries typing meanwhile.
      session.failures++;
      // Retry the direct route every 10s while a peer is present
      // (network/NAT may clear); Drive lane carries typing meanwhile.
      session.retryAt = nowFn() + 10000;
      if (session.started && !opts.manualPoll) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = setTimeout(function () {
          session.retryAt = 0;
          if (session.state === 'fallback') setState('waiting');
          writeSignal('present');
          schedulePoll(300);
        }, 10000);
      }
    }

    function wireChannel(channel) {
      session.channel = channel;
      channel.onopen = function () {
        session.failures = 0;
        setState('live');
        writeSignal('connected');
        send({ type: 'hello', date: opts.date, author: self.author });
        var entry = opts.getEntry && opts.getEntry();
        if (entry) sendEntry(entry);
      };
      channel.onmessage = function (ev) {
        var msg = validateP2PMessage(ev && ev.data, opts.date);
        if (!msg) return;
        if (msg.type === 'entry' && opts.onEntry) {
          opts.onEntry(msg.entry,
            session.peer ? session.peer.author : msg.author);
        }
        if (msg.type === 'caret' && opts.onPresence) {
          opts.onPresence(msg.presence,
            session.peer ? session.peer.author : msg.author);
        }
      };
      channel.onclose = function () {
        if (session.started && session.state === 'live') failToFallback();
      };
      channel.onerror = function () {
        if (session.started && session.state !== 'live') failToFallback();
      };
    }

    function wirePc(pc) {
      pc.onicecandidate = function (ev) {
        var flushNow = !ev || !ev.candidate; // gathering complete
        if (ev && ev.candidate) {
          var c = ev.candidate.toJSON ? ev.candidate.toJSON() : {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
          };
          session.candidates.push(c);
        }
        // Trickle, debounced 300ms: candidates usually arrive in a
        // burst; one signal write per burst (immediate flush when
        // gathering completes) beats a Drive write per candidate.
        var publish = function () {
          session.iceWriteTimer = null;
          if (!session.started || session.pc !== pc) return;
          var phase = session.state === 'live' ? 'connected'
            : (isInitiator(self, session.peer || self) ? 'offer' : 'answer');
          var sdp = pc.localDescription
            ? { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
            : null;
          writeSignal(phase, { sdp: sdp });
        };
        if (flushNow) {
          clearTimeout(session.iceWriteTimer);
          publish();
        } else if (!session.iceWriteTimer) {
          session.iceWriteTimer = setTimeout(publish, 300);
        }
      };
      pc.oniceconnectionstatechange = function () {
        var s = pc.iceConnectionState;
        if ((s === 'failed' || s === 'disconnected' || s === 'closed') &&
            session.started && session.pc === pc) {
          failToFallback();
        }
      };
      pc.onconnectionstatechange = function () {
        var s = pc.connectionState;
        if ((s === 'failed' || s === 'disconnected' || s === 'closed') &&
            session.started && session.pc === pc) {
          failToFallback();
        }
      };
    }

    function addRemoteCandidates(candidates) {
      if (!session.pc || !session.remoteDescriptionSet) return;
      (candidates || []).forEach(function (c) {
        var key = JSON.stringify(c);
        if (session.addedCandidates[key]) return;
        session.addedCandidates[key] = true;
        try {
          var p = session.pc.addIceCandidate(c);
          if (p && p.catch) p.catch(function () {});
        } catch (e) {}
      });
    }

    function startOffer(peer) {
      session.peer = peer;
      session.sessionId = random() + random();
      session.candidates = [];
      setState('connecting');
      var pc = opts.createPeerConnection();
      session.pc = pc;
      wirePc(pc);
      wireChannel(pc.createDataChannel('journal', { ordered: true }));
      return Promise.resolve(pc.createOffer())
        .then(function (offer) { return pc.setLocalDescription(offer); })
        .then(function () {
          return writeSignal('offer', {
            sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
          });
        })
        .catch(function () { failToFallback(); });
    }

    function startAnswer(peer, offerSignal) {
      session.peer = peer;
      session.sessionId = offerSignal.sessionId;
      session.candidates = [];
      setState('connecting');
      var pc = opts.createPeerConnection();
      session.pc = pc;
      wirePc(pc);
      pc.ondatachannel = function (ev) { wireChannel(ev.channel); };
      return Promise.resolve()
        .then(function () { return pc.setRemoteDescription(offerSignal.sdp); })
        .then(function () {
          session.remoteDescriptionSet = true;
          addRemoteCandidates(offerSignal.candidates);
          return pc.createAnswer();
        })
        .then(function (answer) { return pc.setLocalDescription(answer); })
        .then(function () {
          return writeSignal('answer', {
            sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
          });
        })
        .catch(function () { failToFallback(); });
    }

    function pickPeer(signals) {
      var now = nowFn();
      var candidates = signals.filter(function (s) {
        var d = s && s.data;
        return d && d.date === opts.date && isFreshSignal(d, now) &&
          peerKey(d.author, d.deviceId) !== selfKey &&
          typeof d.author === 'string' && typeof d.deviceId === 'string';
      }).map(function (s) { return s.data; });
      if (!candidates.length) return null;
      // Prefer the other author; then deterministic smallest key, so
      // every device picks the same partner.
      candidates.sort(function (a, b) {
        var ao = a.author !== self.author ? 0 : 1;
        var bo = b.author !== self.author ? 0 : 1;
        if (ao !== bo) return ao - bo;
        var ka = peerKey(a.author, a.deviceId), kb = peerKey(b.author, b.deviceId);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      return candidates[0];
    }

    function pollOnce() {
      if (!session.started) return Promise.resolve(session.state);
      return Promise.resolve()
        .then(function () { return opts.store.listSignals(); })
        .then(function (signals) {
          if (!session.started) return session.state;
          // Opportunistic cleanup of long-stale signaling files.
          (signals || []).forEach(function (s) {
            if (s && s.data && s.name !== fileName &&
                s.data.ts && nowFn() - s.data.ts > SIGNAL_STALE_DELETE_MS &&
                opts.store.deleteSignal) {
              Promise.resolve(opts.store.deleteSignal(s.name))
                .catch(function () {});
            }
          });
          var peer = pickPeer(signals || []);
          // Remote caret/typing rides the signal file on the Drive
          // lane (and the data channel when live).
          if (opts.onPresence) {
            opts.onPresence(peer ? sanitizePresence(peer.presence) : null,
              peer ? peer.author : null);
          }
          // Handshake watchdog: connecting >10s without going live
          // (lost answer, dead NAT route) -> fallback + 10s retry,
          // instead of sitting in 'connecting' forever.
          if (session.state === 'connecting' && session.connectingSince &&
              nowFn() - session.connectingSince > 10000) {
            failToFallback();
            return session.state;
          }
          if (session.state === 'fallback' && session.retryAt &&
              nowFn() < session.retryAt) {
            return session.state;
          }
          if (!peer) {
            if (session.state !== 'live') {
              if (session.pc) closePeer();
              session.peer = null;
              session.sessionId = null;
              setState('waiting');
            }
            return session.state;
          }
          var peerChanged = !session.peer ||
            peerKey(peer.author, peer.deviceId) !==
              peerKey(session.peer.author, session.peer.deviceId);
          if (session.state === 'live' && !peerChanged) return session.state;
          if (peerChanged && session.pc) closePeer();
          session.peer = { author: peer.author, deviceId: peer.deviceId };

          if (isInitiator(self, session.peer)) {
            if (!session.pc) return startOffer(session.peer).then(function () {
              return session.state;
            });
            // Offerer: look for the answer to our session.
            if (peer.phase === 'answer' && peer.sessionId === session.sessionId &&
                peer.to === selfKey && peer.sdp &&
                !session.remoteDescriptionSet) {
              return Promise.resolve(session.pc.setRemoteDescription(peer.sdp))
                .then(function () {
                  session.remoteDescriptionSet = true;
                  addRemoteCandidates(peer.candidates);
                  return session.state;
                })
                .catch(function () { failToFallback(); return session.state; });
            }
            if (session.remoteDescriptionSet) addRemoteCandidates(peer.candidates);
            return session.state;
          }
          // Answerer: wait for an offer addressed to us.
          if (peer.phase === 'offer' && peer.to === selfKey && peer.sdp &&
              peer.sessionId !== session.sessionId) {
            if (session.pc) closePeer();
            return startAnswer(session.peer, peer).then(function () {
              return session.state;
            });
          }
          if (session.pc && peer.sessionId === session.sessionId) {
            addRemoteCandidates(peer.candidates);
          } else if (!session.pc) {
            setState('connecting'); // peer present, offer on its way
          }
          return session.state;
        })
        .catch(function () {
          // Signaling read failed (offline/quota): stay quiet, Drive
          // lane is unaffected; next poll retries.
          return session.state;
        });
    }

    function schedulePoll(delay) {
      if (opts.manualPoll || !session.started) return;
      clearTimeout(session.pollTimer);
      session.pollTimer = setTimeout(function () {
        pollOnce().then(function () {
          if (!session.started) return;
          // Fast while handshaking/discovering; slow heartbeat check
          // once live (peer departure is also caught by channel close).
          schedulePoll(session.state === 'live' ? 10000 : 500);
        });
      }, delay);
    }

    function send(obj) {
      if (!session.channel || session.channel.readyState !== 'open') return false;
      try {
        session.channel.send(JSON.stringify(obj));
        return true;
      } catch (e) { return false; }
    }

    function sendEntry(entry) {
      if (!entry || entry.date !== opts.date) return false;
      return send({ type: 'entry', date: opts.date, entry: entry });
    }

    return {
      get state() { return session.state; },
      get peerAuthor() { return session.peer ? session.peer.author : null; },
      start: function () {
        if (session.started) return Promise.resolve(session.state);
        session.started = true;
        setState('waiting');
        var p = writeSignal('present').then(function () { return pollOnce(); });
        schedulePoll(500);
        if (!opts.manualPoll) {
          session.heartbeatTimer = setInterval(function () {
            if (!session.started) return;
            // Keep presence fresh so a device opening the day later
            // discovers us; phase/sdp are preserved while connecting.
            var phase = session.state === 'live' ? 'connected'
              : session.pc
                ? (isInitiator(self, session.peer || self) ? 'offer' : 'answer')
                : 'present';
            var sdp = session.pc && session.pc.localDescription
              ? { type: session.pc.localDescription.type,
                  sdp: session.pc.localDescription.sdp }
              : null;
            session.lastSignalWritten = '';
            writeSignal(phase, { sdp: sdp });
          }, 15000);
        }
        return p;
      },
      stop: function () {
        session.started = false;
        clearTimeout(session.pollTimer);
        clearTimeout(session.reconnectTimer);
        clearInterval(session.heartbeatTimer);
        clearTimeout(session.iceWriteTimer);
        closePeer();
        session.peer = null;
        session.sessionId = null;
        setState('stopped');
        // Clean up our signaling file (best-effort; stale files also
        // expire by timestamp and are ignored).
        if (opts.store.deleteSignal) {
          Promise.resolve(opts.store.deleteSignal(fileName)).catch(function () {});
        }
      },
      pollOnce: pollOnce,
      sendEntry: sendEntry,
      /** Broadcast caret/typing over the direct channel (instant). */
      sendPresence: function (presence) {
        return send({ type: 'caret', date: opts.date,
          author: self.author, presence: sanitizePresence(presence) });
      },
      /** Republish our signal file now (caret/typing on Drive lane). */
      refreshSignal: function () {
        if (!session.started) return Promise.resolve();
        var phase = session.state === 'live' ? 'connected'
          : session.pc
            ? (isInitiator(self, session.peer || self) ? 'offer' : 'answer')
            : 'present';
        var sdp = session.pc && session.pc.localDescription
          ? { type: session.pc.localDescription.type,
              sdp: session.pc.localDescription.sdp }
          : null;
        session.lastSignalWritten = '';
        return writeSignal(phase, { sdp: sdp });
      },
      isLive: function () {
        return session.state === 'live' && !!session.channel &&
          session.channel.readyState === 'open';
      },
    };
  }


  /* ---------------- reactions + read-by ----------------
   * One reaction per author per day (❤️/😂/🥹), stored with a timestamp
   * so changing/removing it merges last-write-wins per author — Zak's
   * reaction can never overwrite Yifat's. readBy is a per-author
   * timestamp merged by max. Neither bumps the content timestamp, so
   * "נקרא על ידי יפעת ✓" can never ping-pong between devices. */

  var REACTION_EMOJIS = ['❤️', '😂', '🥹'];

  function sanitizeReactions(r) {
    var out = {};
    if (!r || typeof r !== 'object') return out;
    Object.keys(r).slice(0, 8).forEach(function (author) {
      if (!/^[a-z0-9_-]{1,32}$/i.test(author)) return;
      var v = r[author];
      if (typeof v === 'string') v = { emoji: v, at: 0 }; // legacy shape
      if (!v || typeof v !== 'object') return;
      var emoji = REACTION_EMOJIS.indexOf(v.emoji) !== -1 ? v.emoji : null;
      out[author] = { emoji: emoji, at: Number(v.at) || 0 };
    });
    return out;
  }

  function sanitizeReadBy(r) {
    var out = {};
    if (!r || typeof r !== 'object') return out;
    Object.keys(r).slice(0, 8).forEach(function (author) {
      if (!/^[a-z0-9_-]{1,32}$/i.test(author)) return;
      var at = Number(r[author]) || 0;
      if (at > 0) out[author] = at;
    });
    return out;
  }

  /** Current reaction emoji for an author, or null. */
  function reactionEmoji(entry, author) {
    var r = sanitizeReactions(entry && entry.reactions)[author];
    return r ? r.emoji : null;
  }

  function mergeReactions(a, b) {
    var out = sanitizeReactions(a);
    var other = sanitizeReactions(b);
    Object.keys(other).forEach(function (author) {
      var cur = out[author], cand = other[author];
      if (!cur || cand.at > cur.at ||
          (cand.at === cur.at && String(cand.emoji) > String(cur.emoji))) {
        out[author] = cand;
      }
    });
    return out;
  }

  function mergeReadBy(a, b) {
    var out = sanitizeReadBy(a);
    var other = sanitizeReadBy(b);
    Object.keys(other).forEach(function (author) {
      out[author] = Math.max(out[author] || 0, other[author]);
    });
    return out;
  }

  /** Newest content timestamp (title/blocks) — reactions/readBy excluded. */
  function contentUpdatedAt(entry) {
    if (!entry) return 0;
    var best = (entry.title && entry.title.updatedAt) || 0;
    (entry.blocks || []).forEach(function (b) {
      if (blockHasContent(b)) best = Math.max(best, b.updatedAt || 0);
    });
    return best;
  }

  /** Should opening this day stamp readBy[author]=now? */
  function needsReadMark(entry, author) {
    if (!entry || !author || !entryHasContent(entry)) return false;
    var readAt = sanitizeReadBy(entry.readBy)[author] || 0;
    return readAt < contentUpdatedAt(entry);
  }

  /* ---------------- memories, search, milestones ---------------- */

  /**
   * "היום לפני…" candidates that actually exist in the index, relative
   * to `iso`: same date last year, and 100/365/1000 days ago.
   * entries: index.entries map (date -> summary). Returns
   * [{date, label, daysAgo}] in display priority order, de-duplicated.
   */
  function onThisDay(entries, iso) {
    entries = entries || {};
    var out = [], seen = {};
    function consider(date, label) {
      if (!date || date >= iso || seen[date] || !entries[date]) return;
      seen[date] = true;
      out.push({ date: date, label: label, daysAgo: diffDays(date, iso) });
    }
    var p = iso.split('-').map(Number);
    var lastYear = new Date(p[0] - 1, p[1] - 1, p[2], 12);
    // Feb 29 -> Feb 28 last year (Date would roll to Mar 1; clamp back).
    if (lastYear.getMonth() !== p[1] - 1) lastYear.setDate(0);
    consider(toISODate(lastYear), 'היום לפני שנה');
    consider(addDays(iso, -1000), 'לפני 1,000 ימים');
    consider(addDays(iso, -365), 'לפני 365 ימים');
    consider(addDays(iso, -100), 'לפני 100 ימים');
    return out;
  }

  function normalizeSearchText(s) {
    return String(s || '').toLowerCase()
      .replace(/[֑-ׇ]/g, '') // niqqud
      .replace(/\s+/g, ' ').trim();
  }

  /**
   * Feed search over index summaries (+ optional loaded entry texts).
   * Every query term must match title, date, author (id or Hebrew name)
   * or text. Returns matching dates, newest first.
   */
  function searchEntries(entries, query, texts, authorNames) {
    entries = entries || {}; texts = texts || {}; authorNames = authorNames || {};
    var terms = normalizeSearchText(query).split(' ').filter(Boolean);
    var dates = Object.keys(entries).sort().reverse();
    if (!terms.length) return dates;
    return dates.filter(function (date) {
      var s = entries[date] || {};
      var hay = normalizeSearchText([
        s.title || '', date,
        (s.authors || []).join(' '),
        (s.authors || []).map(function (a) { return authorNames[a] || ''; }).join(' '),
        texts[date] || '',
      ].join(' '));
      return terms.every(function (t) { return hay.indexOf(t) !== -1; });
    });
  }

  var STREAK_MILESTONES = [7, 30, 100, 365, 1000];
  /** Milestone hit exactly at this streak length, or null. */
  function streakMilestone(current) {
    return STREAK_MILESTONES.indexOf(current) !== -1 ? current : null;
  }

  /** Seconds -> 'm:ss' for voice-note durations. */
  function formatAudioDuration(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    return Math.floor(sec / 60) + ':' + pad(sec % 60);
  }

  /* ---------------- remote caret geometry ----------------
   * The caret overlay lives inside the entry container; its flag must
   * never clip at the screen edge (the 2026-12-28 screenshot bug: pink
   * flag cut off at the left edge). Pure math here, DOM in app.js. */

  /**
   * Where the name flag goes relative to the caret bar.
   * caretLeft/containerWidth/flagWidth in px (container coordinates).
   * Default: flag extends left from the bar (RTL typing direction);
   * near the left edge it flips to extend right; always clamped inside.
   * Returns {flip, flagLeft} — flagLeft relative to the caret bar.
   */
  function caretFlagPlacement(caretLeft, containerWidth, flagWidth) {
    flagWidth = Math.max(24, flagWidth || 44);
    var flip = caretLeft - flagWidth < 2;
    var flagLeft = flip ? 0 : -flagWidth;
    // Clamp so the flag stays inside the container either way.
    if (caretLeft + flagLeft < 0) flagLeft = -caretLeft;
    if (caretLeft + flagLeft + flagWidth > containerWidth) {
      flagLeft = containerWidth - flagWidth - caretLeft;
    }
    return { flip: flip, flagLeft: Math.round(flagLeft) };
  }

  /**
   * Pick the caret rect from Range.getClientRects() output. A collapsed
   * range at a line-wrap boundary can report two rects (end of line N,
   * start of line N+1); typing continues on the later line, so take the
   * last non-empty rect. Falls back when the range reports nothing
   * (empty paragraph).
   */
  function pickCaretRect(rects, fallback) {
    var list = Array.prototype.slice.call(rects || [])
      .filter(function (r) { return r && r.height > 0; });
    if (!list.length) return fallback || null;
    return list[list.length - 1];
  }

  /* ---------------- Google Photos Picker ----------------
   * Picker API (photospicker.googleapis.com): create a session, send
   * the user to pickerUri to choose photos in Google Photos itself,
   * poll until mediaItemsSet, list the chosen items, download each
   * baseUrl + '=d'. The app only ever sees photos the user explicitly
   * picked — that is the whole point of the Picker scope. Pure parsing
   * here; fetch/session flow in app.js. */

  /** Google duration string ('5s', '1.5s') -> milliseconds, or null. */
  function parseDurationMs(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    var m = /^([0-9]*\.?[0-9]+)s$/.exec(String(v || '').trim());
    return m ? Math.round(parseFloat(m[1]) * 1000) : null;
  }

  /** Validate a Picker session resource; null when unusable. */
  function parsePickerSession(s) {
    if (!s || typeof s !== 'object' || typeof s.id !== 'string') return null;
    var pc = s.pollingConfig || {};
    return {
      id: s.id,
      pickerUri: typeof s.pickerUri === 'string' ? s.pickerUri : null,
      mediaItemsSet: !!s.mediaItemsSet,
      pollIntervalMs: Math.max(1000, parseDurationMs(pc.pollInterval) || 3000),
      timeoutMs: parseDurationMs(pc.timeoutIn) || 10 * 60 * 1000,
    };
  }

  /** One mediaItems page -> [{id,type,baseUrl,mimeType,filename}], next token. */
  function parsePickerMediaItems(page) {
    var items = [];
    ((page && page.mediaItems) || []).forEach(function (it) {
      if (!it || typeof it.id !== 'string') return;
      var f = it.mediaFile || {};
      if (typeof f.baseUrl !== 'string' || !f.baseUrl) return;
      items.push({
        id: it.id,
        type: it.type === 'VIDEO' ? 'VIDEO' : 'PHOTO',
        baseUrl: f.baseUrl,
        mimeType: typeof f.mimeType === 'string' ? f.mimeType : 'image/jpeg',
        filename: typeof f.filename === 'string' && f.filename
          ? f.filename : 'google-photo-' + it.id.slice(0, 8) + '.jpg',
      });
    });
    return {
      items: items,
      nextPageToken: page && typeof page.nextPageToken === 'string'
        ? page.nextPageToken : null,
    };
  }

  /** Download URL for a picked item ('=d' photo original, '=dv' video). */
  function pickerDownloadUrl(item) {
    if (!item || !item.baseUrl) return null;
    return item.baseUrl + (item.type === 'VIDEO' ? '=dv' : '=d');
  }

  /** Is this the "Photos Picker API not enabled in the project" error? */
  function isPhotosApiNotEnabled(status, body) {
    var s = String(body || '');
    return /SERVICE_DISABLED|has not been used in project|is disabled/i.test(s) ||
      (status === 403 && /photospicker|Photos Picker API/i.test(s) &&
       /not enabled|disabled/i.test(s));
  }


  /* ---------------- Hebrew calendar + monthly anniversary ----------------
   * Zak & Yifat celebrate every 9th of the Hebrew month. Anchor given by
   * Zak: 9 Tevet 5787 (19 Dec 2026) = 41 months together. Each Hebrew
   * month counts once, including both Adar I and Adar II in leap years
   * (so a leap year adds 13 to the count over the year). Adjust here. */
  var ANNIVERSARY = {
    hebrewDay: 9,
    anchor: { year: 5787, month: 'טבת', count: 41 },
  };

  var HEBREW_MONTHS = ['תשרי', 'חשוון', 'כסלו', 'טבת', 'שבט', 'אדר',
    'ניסן', 'אייר', 'סיוון', 'תמוז', 'אב', 'אלול'];
  var HEBREW_MONTHS_LEAP = ['תשרי', 'חשוון', 'כסלו', 'טבת', 'שבט',
    'אדר א׳', 'אדר ב׳', 'ניסן', 'אייר', 'סיוון', 'תמוז', 'אב', 'אלול'];

  /** Hebrew leap year (13 months): 7 of every 19 years. */
  function isHebrewLeapYear(year) { return ((7 * year + 1) % 19) < 7; }

  function hebrewMonthsInYear(year) {
    return isHebrewLeapYear(year) ? HEBREW_MONTHS_LEAP : HEBREW_MONTHS;
  }

  var hebrewFmt = null;
  /** ISO date -> {day, month, year} in the Hebrew calendar. */
  function hebrewDate(iso) {
    if (!hebrewFmt) {
      hebrewFmt = new Intl.DateTimeFormat('he-IL-u-ca-hebrew',
        { day: 'numeric', month: 'long', year: 'numeric' });
    }
    var parts = hebrewFmt.formatToParts(parseISODate(iso));
    var out = {};
    parts.forEach(function (p) {
      if (p.type === 'day') out.day = Number(p.value);
      else if (p.type === 'month') out.month = p.value;
      else if (p.type === 'year') out.year = Number(p.value);
    });
    return out;
  }

  /** Absolute Hebrew month number (months since year 1 Tishrei = 0-ish);
   *  differences are exact, counting both Adars in leap years. */
  function hebrewMonthSerial(year, month) {
    var serial = 0;
    var y;
    if (year >= 5787) {
      for (y = 5787; y < year; y++) serial += hebrewMonthsInYear(y).length;
    } else {
      for (y = year; y < 5787; y++) serial -= hebrewMonthsInYear(y).length;
    }
    var idx = hebrewMonthsInYear(year).indexOf(month);
    // Anchor-relative base: serial 0 = Tishrei 5787.
    return serial + (idx < 0 ? 0 : idx);
  }

  function anchorSerial() {
    return hebrewMonthSerial(ANNIVERSARY.anchor.year, ANNIVERSARY.anchor.month);
  }

  /** Gematria for 1..30 (ט״ו/ט״ז, not יה/יו), with ׳/״ punctuation. */
  function hebrewDayNumeral(n) {
    var ones = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
    var s;
    if (n === 15) s = 'טו';
    else if (n === 16) s = 'טז';
    else if (n < 10) s = ones[n];
    else if (n < 20) s = 'י' + ones[n - 10];
    else if (n === 20) s = 'כ';
    else if (n < 30) s = 'כ' + ones[n - 20];
    else s = 'ל';
    if (s.length === 1) return s + '׳';
    return s.slice(0, -1) + '״' + s.slice(-1);
  }

  /** Gematria year without thousands, e.g. 5787 -> תשפ״ז. */
  function hebrewYearNumeral(year) {
    var n = year % 1000;
    var hundreds = ['', 'ק', 'ר', 'ש', 'ת', 'תק', 'תר', 'תש', 'תת', 'תתק'];
    var tens = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
    var ones = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
    var rest = n % 100;
    var s = hundreds[Math.floor(n / 100)];
    if (rest === 15) s += 'טו';
    else if (rest === 16) s += 'טז';
    else s += tens[Math.floor(rest / 10)] + ones[rest % 10];
    if (s.length === 1) return s + '׳';
    return s.slice(0, -1) + '״' + s.slice(-1);
  }

  /** 'י״ח בטבת תשפ״ז' for an ISO date. */
  function formatHebrewDate(iso) {
    var h = hebrewDate(iso);
    return hebrewDayNumeral(h.day) + ' ב' + h.month + ' ' +
      hebrewYearNumeral(h.year);
  }

  /** Months-together count celebrated on the 9th of the given Hebrew
   *  month (serial), from the anchor. */
  function anniversaryCountForSerial(serial) {
    return ANNIVERSARY.anchor.count + (serial - anchorSerial());
  }

  /** If iso is the 9th of a Hebrew month: {count, hebrew} else null. */
  function anniversaryInfo(iso) {
    var h = hebrewDate(iso);
    if (h.day !== ANNIVERSARY.hebrewDay) return null;
    return {
      count: anniversaryCountForSerial(hebrewMonthSerial(h.year, h.month)),
      hebrew: h,
    };
  }

  /** Completed months together as of iso (the most recent 9th reached). */
  function monthsTogether(iso) {
    var h = hebrewDate(iso);
    var serial = hebrewMonthSerial(h.year, h.month);
    if (h.day < ANNIVERSARY.hebrewDay) serial -= 1;
    return anniversaryCountForSerial(serial);
  }

  /** Next anniversary on/after iso: {date, count, daysRemaining, hebrew}. */
  function nextAnniversary(iso) {
    for (var i = 0; i < 40; i++) {
      var date = addDays(iso, i);
      var info = anniversaryInfo(date);
      if (info) {
        return { date: date, count: info.count, daysRemaining: i,
                 hebrew: info.hebrew };
      }
    }
    return null;
  }

  /** Hebrew month(s) spanned by a Gregorian month, e.g. 'טבת–שבט תשפ״ז'. */
  function hebrewMonthsLabel(year, month) {
    var seen = [];
    var days = new Date(year, month, 0).getDate();
    for (var d = 1; d <= days; d++) {
      var h = hebrewDate(year + '-' + pad(month) + '-' + pad(d));
      var label = h.month + ' ' + hebrewYearNumeral(h.year);
      if (!seen.length || seen[seen.length - 1].label !== label) {
        seen.push({ month: h.month, year: h.year, label: label });
      }
    }
    if (seen.length === 1) return seen[0].label;
    var first = seen[0], last = seen[seen.length - 1];
    if (first.year === last.year) {
      return first.month + '–' + last.month + ' ' +
        hebrewYearNumeral(last.year);
    }
    return first.label + ' – ' + last.label;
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
    diffEdit: diffEdit, diffHunks: diffHunks, adjustOffsetForEdit: adjustOffsetForEdit,
    mergeTextBlocks: mergeTextBlocks, mergeTitle: mergeTitle,
    canonicalEntry: canonicalEntry, entriesEqual: entriesEqual,
    remoteActivity: remoteActivity,
    emptyIndex: emptyIndex, applyEntryToIndex: applyEntryToIndex,
    mergeIndex: mergeIndex,
    weekdayTitle: weekdayTitle, displayTitle: displayTitle,
    isAutoTitle: isAutoTitle, storedTitleText: storedTitleText,
    isEmptyTextBlock: isEmptyTextBlock,
    groupBlocks: groupBlocks, photoGridColumns: photoGridColumns,
    pollIntervalMs: pollIntervalMs, uploadDelayMs: uploadDelayMs,
    driveChildrenQuery: driveChildrenQuery, syncPlan: syncPlan,
    formatDurationMs: formatDurationMs, formatSyncOk: formatSyncOk,
    formatDiagnostics: formatDiagnostics,
    sanitizePresence: sanitizePresence,
    isQuotaError: isQuotaError,
    POLL_ACTIVE_MS: POLL_ACTIVE_MS, POLL_IDLE_MS: POLL_IDLE_MS,
    peerKey: peerKey, signalFileName: signalFileName,
    isInitiator: isInitiator, isFreshSignal: isFreshSignal,
    validateP2PMessage: validateP2PMessage,
    createSignalingSession: createSignalingSession,
    REACTION_EMOJIS: REACTION_EMOJIS,
    sanitizeReactions: sanitizeReactions, sanitizeReadBy: sanitizeReadBy,
    reactionEmoji: reactionEmoji,
    mergeReactions: mergeReactions, mergeReadBy: mergeReadBy,
    contentUpdatedAt: contentUpdatedAt, needsReadMark: needsReadMark,
    onThisDay: onThisDay, searchEntries: searchEntries,
    normalizeSearchText: normalizeSearchText,
    STREAK_MILESTONES: STREAK_MILESTONES, streakMilestone: streakMilestone,
    formatAudioDuration: formatAudioDuration,
    caretFlagPlacement: caretFlagPlacement, pickCaretRect: pickCaretRect,
    parseDurationMs: parseDurationMs, parsePickerSession: parsePickerSession,
    parsePickerMediaItems: parsePickerMediaItems,
    pickerDownloadUrl: pickerDownloadUrl,
    isPhotosApiNotEnabled: isPhotosApiNotEnabled,
    ANNIVERSARY: ANNIVERSARY,
    isHebrewLeapYear: isHebrewLeapYear,
    hebrewMonthsInYear: hebrewMonthsInYear,
    hebrewDate: hebrewDate, hebrewMonthSerial: hebrewMonthSerial,
    hebrewDayNumeral: hebrewDayNumeral,
    hebrewYearNumeral: hebrewYearNumeral,
    formatHebrewDate: formatHebrewDate,
    anniversaryInfo: anniversaryInfo, monthsTogether: monthsTogether,
    nextAnniversary: nextAnniversary,
    hebrewMonthsLabel: hebrewMonthsLabel,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.JournalLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
