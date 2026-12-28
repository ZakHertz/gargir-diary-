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
   * Display grouping (Zak, 2026-12-28): ALL photos/videos of the day
   * render together in ONE Waffle-style grid right after the title,
   * then every text/audio paragraph in its original order — media is
   * never scattered between paragraphs, even when the stored blocks
   * interleave them. Purely a rendering grouping: entry.json block
   * order and authorship are untouched, so editing, author chips and
   * merge keep working exactly as before. Empty paragraphs are
   * absorbed, except a single trailing one (the writing area).
   * Conflict copies stay in the text flow so nothing is hidden.
   * Returns [{type:'photos', blocks:[...]} | {type:'block', block}].
   */
  function groupBlocks(blocks) {
    var list = blocks || [];
    var media = [];
    var rest = [];
    list.forEach(function (b, i) {
      if (isEmptyTextBlock(b) && i !== list.length - 1) return; // absorbed
      if ((b.type === 'photo' || b.type === 'video') && !b.conflictOf) {
        media.push(b);
      } else {
        rest.push({ type: 'block', block: b });
      }
    });
    var groups = [];
    if (media.length) groups.push({ type: 'photos', blocks: media });
    return groups.concat(rest);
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
    if (b.type === 'photo' || b.type === 'audio' || b.type === 'video')
      return !!b.fileId;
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
    var photoCount = 0, audioCount = 0, videoCount = 0, cover = null;
    var coverVideoPoster = null;
    (entry.blocks || []).forEach(function (b) {
      if (!blockHasContent(b)) return;
      if (b.author) authors.add(b.author);
      (b.runs || []).forEach(function (r) { if (r.author) authors.add(r.author); });
      if (b.type === 'photo') { photoCount++; if (!cover) cover = b.fileId; }
      if (b.type === 'audio') audioCount++;
      if (b.type === 'video') {
        videoCount++;
        // Calendar/feed cover fallback: a video's poster stands in
        // when the day has no photo at all.
        if (!coverVideoPoster && b.posterFileId) {
          coverVideoPoster = b.posterFileId;
        }
      }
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
      videoCount: videoCount,
      // First photo fileId, else first video poster — calendar thumbs.
      cover: cover || coverVideoPoster,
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
      posterFileId: b.posterFileId || null,
      posterName: b.posterName || null,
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
      delete b.localPosterPreview;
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
  function remoteActivity(base, remote, selfAuthor, includeSelf) {
    if (!remote) return null;
    var best = null;
    function consider(author, updatedAt) {
      // includeSelf: a change by my own author that arrived from
      // Drive/P2P came from my OTHER device — its typing/caret must
      // show exactly like the other author's (symmetric presence).
      if (!author || (author === selfAuthor && !includeSelf)) return;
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
  /** One-line diagnostics Zak can read back: mode + timings + Photos. */
  function formatDiagnostics(d) {
    d = d || {};
    var mode = d.mode === 'p2p' ? 'ישיר ⚡'
      : d.mode === 'connecting' ? 'מתחבר ישירות…'
      : d.mode === 'searching' ? 'מחפש את המכשיר השני…'
      : 'Drive';
    var out = 'סנכרון: ' + mode +
      ' · בדיקה כל ' + formatDurationMs(d.pollMs) +
      ' · העלאה ' + formatDurationMs(d.uploadMs) +
      ' · הורדה ' + formatDurationMs(d.downloadMs);
    if (d.pickerOpenMs !== null && d.pickerOpenMs !== undefined) {
      out += ' · פתיחת Photos ' + formatDurationMs(d.pickerOpenMs);
    }
    var pe = d.pickerError;
    if (pe && (pe.code || pe.kind || pe.message)) {
      out += ' · Google Photos: ' +
        [pe.code, pe.kind, pe.message].filter(Boolean).join(' ');
    }
    return out;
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

  /**
   * Caret flag / typing pill labels, symmetric in both directions:
   * Zak typing -> Yifat sees orange flag "זאק" + "זאק מקליד…";
   * Yifat typing -> Zak sees pink "יפעת" + "יפעת מקלידה…".
   * Same author on a second device is labelled "זאק · מכשיר נוסף"
   * so it never looks like your own caret.
   */
  function caretFlagLabel(author, selfAuthor, names) {
    var name = (names && names[author]) || author;
    return author === selfAuthor ? name + ' · מכשיר נוסף' : name;
  }
  function typingLabel(author, selfAuthor, names) {
    var verbs = { zak: 'מקליד', yifat: 'מקלידה' };
    var name = (names && names[author]) || author;
    var verb = verbs[author] || 'מקליד/ה';
    return author === selfAuthor
      ? name + ' ' + verb + ' במכשיר נוסף…'
      : name + ' ' + verb + '…';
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
           b.type !== 'audio' && b.type !== 'video')) return null;
      if (b.uploading) continue; // placeholders never travel
      var copy = JSON.parse(JSON.stringify(b));
      delete copy.localPreview; delete copy.progress; delete copy._file;
      delete copy.localPosterPreview;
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

  /* ---------------- smart local search ("AI-style", on-device) ----------------
   * Zak asked for "חיפוש עם AI": words / dates / topics. There is no
   * backend, no API key and no cloud model by design — journal text
   * must never leave the couple's Drive/devices. So this is the best
   * honest on-device equivalent: a full-text index (search-index.json
   * in the journal folder + a local copy), Hebrew-aware tokenization
   * and stemming, fuzzy matching, a family-journal topic/synonym
   * dictionary, natural-language date/topic parsing and TF-IDF-ish
   * ranking with highlighted snippets. The UI calls it "חיפוש חכם"
   * and says plainly that it runs on the device. */

  var SEARCH_STOPWORDS = {};
  ('של את על עם לא זה זאת היה הייתה היו אני אנחנו הוא היא כי גם או אם ' +
   'מה כל יש אין אל מן בין אבל אז רק עוד כבר אחרי לפני אצל לה לו בה בו ' +
   'הם הן אתם אנחנו שלי שלנו שלו שלה שלהם להיות ישנו')
    .split(' ').forEach(function (w) {
      SEARCH_STOPWORDS[normalizeSearchText(w)] = true;
    });

  /* Topic expansion: query word -> related words a family journal
   * actually uses. Keys and values are matched after stemming too. */
  var SEARCH_TOPICS = [
    { label: 'הילדים', terms: ['ילדים', 'ילד', 'גרגיר', 'אמרי', 'תינוק',
      'בן', 'ילדה', 'קטנים', 'משחק', 'גן', 'בית ספר'] },
    { label: 'גרגיר', terms: ['גרגיר'] },
    { label: 'אמרי', terms: ['אמרי', 'אמרי יהודה', 'תינוק'] },
    { label: 'טיול', terms: ['טיול', 'טיילנו', 'יצאנו', 'נסענו', 'טבע',
      'יער', 'הר', 'שביל', 'פארק', 'גן', 'נחל', 'מעיין', 'קמפינג',
      'חופשה', 'צימר', 'מלון'] },
    { label: 'ים', terms: ['ים', 'חוף', 'שחינו', 'שחייה', 'גלים', 'חול',
      'מציל', 'שמשייה'] },
    { label: 'שבת', terms: ['שבת', 'שישי', 'קידוש', 'חלה', 'נרות',
      'ארוחת שבת', 'מנוחה'] },
    { label: 'חגים', terms: ['חג', 'פסח', 'סוכות', 'חנוכה', 'פורים',
      'שבועות', 'ראש השנה', 'יום כיפור', 'סדר', 'מצה', 'סוכה',
      'חנוכייה', 'תחפושת'] },
    { label: 'בית', terms: ['בית', 'סלון', 'מטבח', 'מרפסת', 'גינה',
      'סידרנו', 'ניקינו', 'שיפוץ', 'רהיטים'] },
    { label: 'עבודה', terms: ['עבודה', 'משרד', 'פגישה', 'פרויקט',
      'בוס', 'קולגות', 'מחשב', 'קוד'] },
    { label: 'חתונה', terms: ['חתונה', 'חופה', 'טבעת', 'שמלה', 'אולם',
      'ריקודים', 'הצעה'] },
    { label: 'לידה', terms: ['לידה', 'ילדתי', 'ילדה', 'בית חולים',
      'צירים', 'מיילדת', 'תינוק', 'נולד'] },
    { label: 'חולי', terms: ['חולה', 'חולי', 'חום', 'רופא', 'כאב',
      'כואב', 'תרופה', 'שפעת', 'הצטננות', 'בית חולים'] },
    { label: 'אוכל', terms: ['אוכל', 'בישלנו', 'בישול', 'ארוחה',
      'פיצה', 'פסטה', 'סלט', 'עוגה', 'קפה', 'מסעדה', 'טעים'] },
    { label: 'משפחה', terms: ['משפחה', 'אמא', 'אבא', 'סבא', 'סבתא',
      'אח', 'אחות', 'הורים', 'דוד', 'דודה'] },
    { label: 'אהבה', terms: ['אהבה', 'אוהב', 'אוהבת', 'חיבוק', 'נשיקה',
      'רומנטי', 'דייט', 'יחד'] },
    { label: 'שינה', terms: ['שינה', 'ישנו', 'נרדם', 'נרדמה', 'לילה',
      'התעורר', 'עייפים', 'חלום'] },
    { label: 'גשם', terms: ['גשם', 'חורף', 'קר', 'מעיל', 'מטרייה',
      'שלוליות', 'סערה'] },
    { label: 'קיץ', terms: ['קיץ', 'חם', 'שמש', 'ים', 'בריכה', 'גלידה',
      'מזגן'] },
  ];

  /** Normalize for search: niqqud off, final letters folded, lower. */
  function normalizeSearchText(s) {
    return String(s || '').toLowerCase()
      .replace(/[֑-ׇ]/g, '') // niqqud + cantillation
      .replace(/ך/g, 'כ').replace(/ם/g, 'מ').replace(/ן/g, 'נ')
      .replace(/ף/g, 'פ').replace(/ץ/g, 'צ')
      .replace(/[׳״'’]/g, '')
      .replace(/\s+/g, ' ').trim();
  }

  /** Split into search tokens (Hebrew/Latin/digits), keeping order. */
  function searchTokens(s) {
    return normalizeSearchText(s)
      .split(/[^א-תa-z0-9]+/).filter(Boolean);
  }

  /**
   * Light Hebrew stemming: strip common prefixes (ה/ו/ב/ל/מ/ש/כ and
   * two-letter combos וה/וב/ול/מה/שה/כש/לב) and suffixes
   * (ים/ות/ה/י/ך/נו/כם/הם/תי/נו) when a real stem remains.
   * Deliberately conservative: short words are left alone.
   */
  function stemToken(token) {
    var t = normalizeSearchText(token);
    if (t.length <= 2) return t;
    // Up to two prefix letters (בבוקר -> בוקר -> וקר, matching בוקר;
    // לים/הים -> ים). Known roots that merely start with a prefix
    // letter are left alone.
    var roots = ['בית', 'בוקר', 'לילה', 'מימ', 'שבת', 'הורימ', 'ילד'];
    for (var p = 0; p < 2; p++) {
      if (roots.indexOf(t) !== -1 || t.length < 3) break;
      var two = t.slice(0, 2);
      if (['וה', 'וב', 'ול', 'ומ', 'מה', 'שה', 'כש', 'לב', 'בה', 'לה']
          .indexOf(two) !== -1 && t.length >= 5) {
        t = t.slice(2);
      } else if ('הובלמשכ'.indexOf(t[0]) !== -1 && t.length - 1 >= 2) {
        t = t.slice(1);
      } else break;
    }
    var suffixes = ['יות', 'ימ', 'ות', 'נו', 'כמ', 'המ', 'תי', 'ה', 'י'];
    for (var i = 0; i < suffixes.length; i++) {
      var suf = suffixes[i];
      if (t.length - suf.length >= 3 && t.slice(-suf.length) === suf) {
        t = t.slice(0, -suf.length);
        break;
      }
    }
    return t;
  }

  /** Levenshtein distance, capped (returns cap+1 when exceeded). */
  function editDistance(a, b, cap) {
    cap = cap == null ? 2 : cap;
    if (Math.abs(a.length - b.length) > cap) return cap + 1;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur[0] = i;
      var rowMin = cur[0];
      for (j = 1; j <= b.length; j++) {
        cur[j] = Math.min(
          prev[j] + 1, cur[j - 1] + 1,
          prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (cur[j] < rowMin) rowMin = cur[j];
      }
      if (rowMin > cap) return cap + 1;
      var tmp = prev; prev = cur; cur = tmp;
    }
    return prev[b.length];
  }

  /** How well one query token matches one document token: 0..1. */
  function tokenMatchScore(queryToken, docToken) {
    var q = normalizeSearchText(queryToken);
    var d = normalizeSearchText(docToken);
    if (!q || !d) return 0;
    if (q === d) return 1;
    var qs = stemToken(q), ds = stemToken(d);
    if (qs === ds && qs.length >= 2) return 0.92;
    if (q.length >= 3 && d.indexOf(q) === 0) return 0.82;
    if (qs.length >= 3 && ds.indexOf(qs) === 0) return 0.78;
    if (q.length >= 4) {
      var dist = editDistance(qs, ds, 2);
      if (dist === 1) return 0.72;
      if (dist === 2 && q.length >= 7) return 0.58;
    }
    return 0;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ---- search index document (search-index.json in Drive) ---- */

  /** Word count of plain text (whitespace-separated tokens). */
  function countWords(text) {
    var t = String(text || '').trim();
    return t ? t.split(/\s+/).length : 0;
  }

  /**
   * Exact per-author contribution of one entry:
   * {authorId: {words, photos, videos, audio}}. Words come from text
   * runs (plus a custom title), media from block authorship. Stored
   * in the search doc so the streak dashboard can show Zak/Yifat
   * stats without fetching every entry.
   */
  function authorStatsFromEntry(entry) {
    var out = {};
    function slot(a) {
      if (!a) return null;
      if (!out[a]) out[a] = { words: 0, photos: 0, videos: 0, audio: 0 };
      return out[a];
    }
    if (entry && entry.title && entry.title.author &&
        !isAutoTitle(entry.title.text, entry.date)) {
      slot(entry.title.author).words += countWords(entry.title.text);
    }
    ((entry && entry.blocks) || []).forEach(function (b) {
      if (!blockHasContent(b)) return;
      if (b.type === 'text') {
        (b.runs || []).forEach(function (r) {
          var s = slot(r.author);
          if (s) s.words += countWords(r.text);
        });
      } else {
        var s = slot(b.author);
        if (!s) return;
        if (b.type === 'photo') s.photos++;
        else if (b.type === 'video') s.videos++;
        else if (b.type === 'audio') s.audio++;
      }
    });
    return out;
  }

  function sanitizeAuthorStats(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var out = {}, any = false;
    Object.keys(raw).forEach(function (a) {
      var v = raw[a];
      if (!v || typeof v !== 'object') return;
      out[a] = {
        words: Math.max(0, Number(v.words) || 0),
        photos: Math.max(0, Number(v.photos) || 0),
        videos: Math.max(0, Number(v.videos) || 0),
        audio: Math.max(0, Number(v.audio) || 0),
      };
      any = true;
    });
    return any ? out : null;
  }

  function emptySearchIndex() {
    return { version: 1, updatedAt: 0, entries: {} };
  }

  /** One search document from an entry (or a tombstone when empty). */
  function searchDocFromEntry(entry, nowMs) {
    if (!entry || !entry.date) return null;
    var summary = indexSummary(entry);
    if (!summary) {
      return { date: entry.date, deleted: true,
        updatedAt: entry.updatedAt || 0, indexedAt: nowMs || 0 };
    }
    var text = (entry.blocks || [])
      .filter(function (b) { return b.type === 'text'; })
      .map(function (b) { return runsToText(b.runs); })
      .join('\n').trim();
    return {
      date: entry.date,
      title: summary.title,
      text: text,
      authors: summary.authors,
      photoCount: summary.photoCount,
      audioCount: summary.audioCount,
      videoCount: summary.videoCount || 0,
      hasPhotos: summary.photoCount > 0,
      hasVoice: summary.audioCount > 0,
      hasVideo: (summary.videoCount || 0) > 0,
      reactions: summary.reactions,
      cover: summary.cover,
      authorStats: authorStatsFromEntry(entry),
      updatedAt: summary.updatedAt,
      indexedAt: nowMs || 0,
    };
  }

  function sanitizeSearchIndex(raw) {
    var out = emptySearchIndex();
    if (!raw || typeof raw !== 'object') return out;
    out.updatedAt = Number(raw.updatedAt) || 0;
    var entries = raw.entries && typeof raw.entries === 'object'
      ? raw.entries : {};
    Object.keys(entries).forEach(function (date) {
      var d = entries[date];
      if (!d || typeof d !== 'object') return;
      if (d.deleted) {
        out.entries[date] = { date: date, deleted: true,
          updatedAt: Number(d.updatedAt) || 0,
          indexedAt: Number(d.indexedAt) || 0 };
        return;
      }
      out.entries[date] = {
        date: date,
        title: typeof d.title === 'string' ? d.title : '',
        text: typeof d.text === 'string' ? d.text.slice(0, 200000) : '',
        authors: Array.isArray(d.authors)
          ? d.authors.filter(function (a) { return typeof a === 'string'; })
          : [],
        photoCount: Number(d.photoCount) || 0,
        audioCount: Number(d.audioCount) || 0,
        videoCount: Number(d.videoCount) || 0,
        hasPhotos: !!d.hasPhotos || Number(d.photoCount) > 0,
        hasVoice: !!d.hasVoice || Number(d.audioCount) > 0,
        hasVideo: !!d.hasVideo || Number(d.videoCount) > 0,
        reactions: (d.reactions && typeof d.reactions === 'object')
          ? d.reactions : {},
        cover: typeof d.cover === 'string' ? d.cover : null,
        authorStats: sanitizeAuthorStats(d.authorStats),
        updatedAt: Number(d.updatedAt) || 0,
        indexedAt: Number(d.indexedAt) || 0,
      };
    });
    return out;
  }

  function applyEntryToSearchIndex(index, entry, nowMs) {
    var next = sanitizeSearchIndex(index);
    var doc = searchDocFromEntry(entry, nowMs);
    if (doc) next.entries[doc.date] = doc;
    next.updatedAt = Math.max(next.updatedAt, nowMs || 0);
    return next;
  }

  /** Merge two search indexes; per date the newer doc wins. */
  function mergeSearchIndex(a, b) {
    var out = emptySearchIndex();
    [sanitizeSearchIndex(a), sanitizeSearchIndex(b)].forEach(function (idx) {
      out.updatedAt = Math.max(out.updatedAt, idx.updatedAt);
      Object.keys(idx.entries).forEach(function (date) {
        var cur = out.entries[date], cand = idx.entries[date];
        var curKey = cur ? Math.max(cur.updatedAt || 0, cur.indexedAt || 0) : -1;
        var candKey = Math.max(cand.updatedAt || 0, cand.indexedAt || 0);
        if (!cur || candKey >= curKey) out.entries[date] = cand;
      });
    });
    return out;
  }

  /**
   * Which days still need (re)indexing, newest first, capped.
   * summaries: index.entries; searchIndex: current search docs.
   */
  function planSearchBackfill(summaries, searchIndex, limit) {
    summaries = summaries || {};
    // No sanitize copy here: this runs per keystroke over ~1,100 docs.
    // The index is ours (sanitized on load/merge); guard field access.
    var docs = (searchIndex && searchIndex.entries) || {};
    return Object.keys(summaries).sort().reverse().filter(function (date) {
      var doc = docs[date];
      if (!doc || doc.deleted) return true;
      return (doc.updatedAt || 0) < (summaries[date].updatedAt || 0);
    }).slice(0, limit == null ? 10 : limit);
  }

  /* ---- natural-language query parsing ---- */

  var SEARCH_SEASONS = {
    'אביב': [3, 5], 'קיץ': [6, 8], 'סתיו': [9, 11], 'חורף': [12, 2],
  };

  function seasonRange(name, year) {
    var r = SEARCH_SEASONS[name];
    if (!r) return null;
    if (name === 'חורף') {
      // Winter of `year` = Dec(year-1)..Feb(year), the one ending then.
      return { from: (year - 1) + '-12-01',
        to: toISODate(new Date(year, 2, 0, 12)) };
    }
    return { from: year + '-' + pad(r[0]) + '-01',
      to: toISODate(new Date(year, r[1], 0, 12)) };
  }

  function monthRange(year, month1) {
    return { from: year + '-' + pad(month1) + '-01',
      to: toISODate(new Date(year, month1, 0, 12)) };
  }

  /**
   * Parse a free-text query into terms + filters + date range + topics.
   * Understands e.g. "ים בקיץ שעבר", "בפברואר 2024", "לפני שנה",
   * "ט׳ בחודש", "ימי הולדת", "כשאמרי נולד", "השבוע הראשון של אמרי",
   * "גרגיר בן שנה", "עם תמונות", author names, quoted phrases, OR (או).
   */
  function parseSmartQuery(query, today, authorNames) {
    today = today || todayISO();
    authorNames = authorNames || { zak: 'זאק', yifat: 'יפעת' };
    var raw = String(query || '');
    var parsed = {
      raw: raw, phrases: [], groups: [[]], filters: {},
      dateRange: null, topics: [], reasons: [],
    };
    var s = ' ' + normalizeSearchText(raw) + ' ';

    // Quoted phrases first (straight or Hebrew quotes).
    s = s.replace(/["״]([^"״]+)["״]/g, function (_, p) {
      var phrase = normalizeSearchText(p);
      if (phrase) parsed.phrases.push(phrase);
      return ' ';
    });

    function setRange(range, label) {
      if (!range) return;
      if (!parsed.dateRange) {
        parsed.dateRange = { from: range.from, to: range.to, label: label };
      } else {
        // Intersect multiple date hints.
        parsed.dateRange.from = parsed.dateRange.from > range.from
          ? parsed.dateRange.from : range.from;
        parsed.dateRange.to = parsed.dateRange.to < range.to
          ? parsed.dateRange.to : range.to;
        parsed.dateRange.label += ' · ' + label;
      }
      parsed.reasons.push(label);
    }
    function eat(re, fn) {
      var m = s.match(re);
      if (!m) return false;
      fn(m);
      s = s.replace(re, ' ');
      return true;
    }
    var todayD = parseISODate(today);
    var thisYear = todayD.getFullYear();

    // Kid life events.
    KIDS.forEach(function (kid) {
      var names = [kid.name, kid.fullName].filter(Boolean)
        .map(normalizeSearchText);
      names.forEach(function (nm) {
        eat(new RegExp(' כש?' + nm + ' נולד '), function () {
          setRange({ from: addDays(kid.birth, -3), to: addDays(kid.birth, 7) },
            'כש' + kid.name + ' נולד');
        });
        eat(new RegExp(' השבוע הראשונ של ' + nm + ' '), function () {
          var anchor = kid.weekAnchor || kid.birth;
          setRange({ from: kid.birth, to: addDays(anchor, 6) },
            'השבוע הראשון של ' + kid.name);
        });
        eat(new RegExp(' החודש הראשונ של ' + nm + ' '), function () {
          setRange({ from: kid.birth,
            to: addDays(addMonthsClamped(kid.birth, 1), -1) },
            'החודש הראשון של ' + kid.name);
        });
        // "גרגיר בן שנה" / "אמרי בן 7 שבועות" / "גרגיר בן שנתיים"
        eat(new RegExp(' ' + nm +
            ' בנ (\\d+)? ?(שנה|שנתיימ|שנימ|חודש|חודשיימ|חודשימ|שבוע|שבועיימ|שבועות) '),
          function (m) {
            var n = m[1] ? Number(m[1])
              : (m[2] === 'שנתיימ' || m[2] === 'חודשיימ' ||
                 m[2] === 'שבועיימ') ? 2 : 1;
            var from, to;
            if (/שנה|שנתיימ|שנימ/.test(m[2])) {
              from = addMonthsClamped(kid.birth, n * 12);
              to = addDays(addMonthsClamped(kid.birth, (n + 1) * 12), -1);
            } else if (/חודש/.test(m[2])) {
              from = addMonthsClamped(kid.birth, n);
              to = addDays(addMonthsClamped(kid.birth, n + 1), -1);
            } else {
              var anchor2 = kid.weekAnchor || kid.birth;
              from = addDays(anchor2, n * 7);
              to = addDays(anchor2, n * 7 + 6);
            }
            setRange({ from: from, to: to },
              kid.name + ' בן ' + (m[1] ? m[1] + ' ' : '') +
              m[2].replace('שנתיימ', 'שנתיים').replace('חודשיימ', 'חודשיים')
                .replace('שבועיימ', 'שבועיים'));
          });
      });
    });

    // Anniversary / birthdays.
    eat(/ (חגיגות ט|חגיגות|חגיגה|יומ חודשי|ט בחודש) /, function () {
      parsed.filters.anniversary = true;
      parsed.reasons.push('חגיגות ט׳ בחודש ❤️');
    });
    eat(/ (ימי הולדת|יום הולדת) /, function () {
      parsed.filters.birthday = true;
      parsed.reasons.push('ימי הולדת 🎂');
    });

    // Media filters.
    eat(/ (עמ תמונות|תמונות בלבד) /, function () {
      parsed.filters.hasPhotos = true;
      parsed.reasons.push('עם תמונות 🖼');
    });
    eat(/ (עמ הקלטות|הקלטות|הקלטה|קוליות) /, function () {
      parsed.filters.hasVoice = true;
      parsed.reasons.push('עם הקלטות 🎙');
    });
    eat(/ (עמ סרטונימ|סרטונימ|סרטונ|וידאו|עמ וידאו) /, function () {
      parsed.filters.hasVideo = true;
      parsed.reasons.push('עם סרטונים 🎬');
    });
    eat(/ (עמ לייקימ|לייקימ|תגובות|עמ לב) /, function () {
      parsed.filters.hasReactions = true;
      parsed.reasons.push('עם לייקים ❤️');
    });

    eat(/ שבתות /, function () {
      parsed.filters.weekday = 6;
      parsed.topics.push('שבת');
      parsed.reasons.push('שבתות 🕯');
    });

    // Seasons, optionally "שעבר/האחרון" or a year.
    Object.keys(SEARCH_SEASONS).forEach(function (name) {
      eat(new RegExp(' ב?' + normalizeSearchText(name) + ' (שעבר|האחרונ|הקודמ) '), function () {
        var range = seasonRange(name, thisYear);
        if (range.from > today) range = seasonRange(name, thisYear - 1);
        if (range.to >= today && range.from <= today) {
          range = seasonRange(name, thisYear - 1);
        }
        setRange(range, name + ' שעבר');
      });
      eat(new RegExp(' ב?' + normalizeSearchText(name) + ' (\\d{4}) '), function (m) {
        setRange(seasonRange(name, Number(m[1])), name + ' ' + m[1]);
      });
      eat(new RegExp(' ב?' + normalizeSearchText(name) + ' '), function () {
        var range = seasonRange(name, thisYear);
        if (range.from > today) range = seasonRange(name, thisYear - 1);
        setRange(range, 'ב' + name);
        parsed.topics.push(name);
      });
    });

    // Gregorian month + optional year: "בפברואר 2024", "פברואר".
    Object.keys(GREG_MONTH_ALIASES).forEach(function (name) {
      eat(new RegExp(' ב?' + normalizeSearchText(name) + ' (\\d{4}) '), function (m) {
        setRange(monthRange(Number(m[1]), GREG_MONTH_ALIASES[name] + 1),
          name + ' ' + m[1]);
      });
    });
    Object.keys(GREG_MONTH_ALIASES).forEach(function (name) {
      eat(new RegExp(' ב' + normalizeSearchText(name) + ' '), function () {
        var month1 = GREG_MONTH_ALIASES[name] + 1;
        var year = month1 > todayD.getMonth() + 1 ? thisYear - 1 : thisYear;
        setRange(monthRange(year, month1), 'ב' + name + ' ' + year);
      });
    });

    // Hebrew month (most recent): "בשבט", "בטבת תשפ״ז".
    Object.keys(HEBREW_MONTH_ALIASES).forEach(function (alias) {
      eat(new RegExp(' ב' + normalizeSearchText(alias) + ' '), function () {
        var monthName = HEBREW_MONTH_ALIASES[alias];
        var first = hebrewToISO(1, monthName, null, today);
        if (first) {
          // Most recent month start on/before today; if the 1st found
          // is far back because today is before it this month, the
          // range still covers that month.
          setRange({ from: first, to: addDays(first, 29) },
            'ב' + monthName);
        }
      });
    });

    // Relative periods.
    eat(/ שנה שעברה /, function () {
      setRange({ from: (thisYear - 1) + '-01-01',
        to: (thisYear - 1) + '-12-31' }, 'שנה שעברה');
    });
    eat(/ השנה /, function () {
      setRange({ from: thisYear + '-01-01', to: today }, 'השנה');
    });
    eat(/ חודש שעבר /, function () {
      var d = addMonthsClamped(today, -1);
      var p = d.split('-').map(Number);
      setRange(monthRange(p[0], p[1]), 'חודש שעבר');
    });
    eat(/ החודש /, function () {
      setRange({ from: today.slice(0, 7) + '-01', to: today }, 'החודש');
    });
    eat(/ שבוע שעבר /, function () {
      setRange({ from: addDays(today, -13), to: addDays(today, -7) },
        'שבוע שעבר');
    });
    eat(/ השבוע /, function () {
      setRange({ from: addDays(today, -6), to: today }, 'השבוע');
    });
    eat(/ אתמול /, function () {
      var d = addDays(today, -1);
      setRange({ from: d, to: d }, 'אתמול');
    });
    eat(/ היום /, function () {
      setRange({ from: today, to: today }, 'היום');
    });
    // "לפני שנה / לפני 100 ימים / לפני 3 חודשים" — window around then.
    eat(/ לפני (?:(\d+) )?(יומ|יומיימ|ימימ|שבוע|שבועיימ|שבועות|חודש|חודשיימ|חודשימ|שנה|שנתיימ|שנימ) /,
      function (m) {
        var n = m[1] ? Number(m[1])
          : (m[2] === 'יומיימ' || m[2] === 'שבועיימ' ||
             m[2] === 'חודשיימ' || m[2] === 'שנתיימ') ? 2 : 1;
        var center, halfWindow, label = 'לפני ' +
          (m[1] ? m[1] + ' ' : '') + m[2]
            .replace('שנתיימ', 'שנתיים').replace('חודשיימ', 'חודשיים')
            .replace('שבועיימ', 'שבועיים').replace('יומיימ', 'יומיים')
            .replace('ימימ', 'ימים').replace('חודשימ', 'חודשים')
            .replace('שנימ', 'שנים').replace('יומ', 'יום');
        if (/^יומ|יומיימ|ימימ$/.test(m[2])) {
          center = addDays(today, -n); halfWindow = Math.max(2, n / 4);
        } else if (/^שבוע/.test(m[2])) {
          center = addDays(today, -n * 7); halfWindow = 7;
        } else if (/^חודש/.test(m[2])) {
          center = addMonthsClamped(today, -n); halfWindow = 15;
        } else {
          center = addMonthsClamped(today, -n * 12); halfWindow = 30;
        }
        setRange({ from: addDays(center, -Math.round(halfWindow)),
          to: addDays(center, Math.round(halfWindow)) }, label);
      });
    // Bare year: "ב2024" / "2024".
    eat(/ ב?(20\d{2}) /, function (m) {
      setRange({ from: m[1] + '-01-01', to: m[1] + '-12-31' }, m[1]);
    });
    // Exact numeric date inside a longer query: "ים 3/2/24".
    eat(/ (\d{1,2}[\/.\-]\d{1,2}(?:[\/.\-]\d{2,4})?) /, function (m) {
      var hit = parseJumpDate(m[1], today);
      if (hit) setRange({ from: hit.date, to: hit.date }, hit.date);
    });

    // Author filter by name.
    Object.keys(authorNames).forEach(function (id) {
      var nm = normalizeSearchText(authorNames[id]);
      eat(new RegExp(' ' + nm + ' '), function () {
        parsed.filters.author = id;
        parsed.reasons.push('נכתב על ידי ' + authorNames[id]);
      });
    });

    // Remaining words: OR groups split by "או", stopwords dropped.
    var words = s.split(/\s+/).filter(Boolean);
    words.forEach(function (w) {
      if (w === 'או') { parsed.groups.push([]); return; }
      if (SEARCH_STOPWORDS[w]) return;
      parsed.groups[parsed.groups.length - 1].push(w);
    });
    parsed.groups = parsed.groups.filter(function (g) { return g.length; });
    if (!parsed.groups.length && !parsed.phrases.length) parsed.groups = [[]];

    // Topic detection for reasons/expansion.
    var allTerms = parsed.groups.reduce(function (a, g) {
      return a.concat(g);
    }, []);
    SEARCH_TOPICS.forEach(function (topic) {
      var hit = allTerms.some(function (t) {
        return topic.terms.some(function (term) {
          return tokenMatchScore(t, term) >= 0.9 ||
            stemToken(t) === stemToken(term);
        });
      });
      if (hit && parsed.topics.indexOf(topic.label) === -1) {
        parsed.topics.push(topic.label);
      }
    });
    return parsed;
  }

  var expandCache = {};
  /** Expansion terms for one query token (itself + topic synonyms). */
  function expandSearchToken(token) {
    if (expandCache[token]) return expandCache[token];
    var out = [{ term: token, weight: 1 }];
    var seen = {};
    seen[normalizeSearchText(token)] = true;
    SEARCH_TOPICS.forEach(function (topic) {
      var inTopic = topic.terms.some(function (term) {
        return tokenMatchScore(token, term) >= 0.9 ||
          stemToken(token) === stemToken(term);
      });
      if (!inTopic) return;
      topic.terms.forEach(function (term) {
        searchTokens(term).forEach(function (t) {
          if (!seen[t]) {
            seen[t] = true;
            out.push({ term: t, weight: 0.55, topic: topic.label });
          }
        });
      });
    });
    expandCache[token] = out;
    return out;
  }

  /**
   * Highlighted snippet as safe segments [{text, mark}] — the caller
   * builds text nodes + <mark> elements, never innerHTML from entry
   * text, so a journal entry containing "<script>" stays inert.
   */
  function makeSearchSnippet(text, query, maxLen) {
    maxLen = maxLen || 180;
    var source = String(text || '').replace(/\s+/g, ' ').trim();
    if (!source) return [];
    var termStems = {};
    (Array.isArray(query) ? query : searchTokens(query)).forEach(
      function (t) {
        expandSearchToken(t).forEach(function (e) {
          termStems[stemToken(e.term)] = true;
        });
      });
    var termStemList = Object.keys(termStems);
    function snippetHit(token) {
      var st = stemToken(token);
      if (termStems[st]) return 1;
      for (var i = 0; i < termStemList.length; i++) {
        var q = termStemList[i];
        if (q.length >= 3 && st.indexOf(q) === 0) return 0.8;
        if (q.length >= 4 && q[0] === st[0] &&
            editDistance(q, st, 1) === 1) return 0.72;
      }
      return 0;
    }
    // Token positions in the original (normalized for matching).
    var tokenRe = /[א-תa-zA-Z0-9]+/g, m, best = null;
    var positions = [];
    while ((m = tokenRe.exec(source))) {
      positions.push({ start: m.index, end: m.index + m[0].length,
        token: m[0] });
    }
    positions.forEach(function (p) {
      var score = snippetHit(p.token);
      if (score >= 0.7 && (!best || score > best.score)) {
        best = { pos: p, score: score };
      }
    });
    var from = 0, to = Math.min(source.length, maxLen);
    if (best) {
      from = Math.max(0, best.pos.start - Math.floor(maxLen / 3));
      to = Math.min(source.length, from + maxLen);
      if (to - from < maxLen) from = Math.max(0, to - maxLen);
    }
    var slice = source.slice(from, to);
    var segments = [];
    var cursor = 0;
    positions.forEach(function (p) {
      if (p.end <= from || p.start >= to) return;
      var hit = snippetHit(p.token) >= 0.7;
      if (!hit) return;
      var start = Math.max(p.start, from) - from;
      var end = Math.min(p.end, to) - from;
      if (start > cursor) {
        segments.push({ text: slice.slice(cursor, start), mark: false });
      }
      segments.push({ text: slice.slice(start, end), mark: true });
      cursor = end;
    });
    if (cursor < slice.length) {
      segments.push({ text: slice.slice(cursor), mark: false });
    }
    if (from > 0 && segments.length) {
      segments[0] = { text: '…' + segments[0].text, mark: segments[0].mark };
    }
    if (to < source.length && segments.length) {
      var last = segments[segments.length - 1];
      segments[segments.length - 1] =
        { text: last.text + '…', mark: last.mark };
    }
    return segments;
  }

  /**
   * Ranked smart search over search docs + index summaries.
   * opts: {today, authorNames, sort:'relevance'|'date', limit,
   *        texts:{date:text} local overrides}
   * Returns [{date, score, title, doc, snippet, reasons, reason}].
   */
  function smartSearch(searchIndex, summaries, query, opts) {
    opts = opts || {};
    var today = opts.today || todayISO();
    summaries = summaries || {};
    var docs = sanitizeSearchIndex(searchIndex).entries;
    var parsed = parseSmartQuery(query, today, opts.authorNames);
    var dates = {};
    Object.keys(summaries).forEach(function (d) { dates[d] = true; });
    Object.keys(docs).forEach(function (d) {
      if (!docs[d].deleted) dates[d] = true;
    });
    var allDates = Object.keys(dates).sort().reverse();
    var hasQuery = String(query || '').trim().length > 0;
    if (!hasQuery) {
      return allDates.map(function (date) {
        return { date: date, score: 0, reasons: [], reason: '',
          doc: docs[date] || null, snippet: [] };
      });
    }

    // Build searchable docs (summary-only days still match title/date).
    var docList = allDates.map(function (date) {
      var doc = docs[date] && !docs[date].deleted ? docs[date] : null;
      var sum = summaries[date] || {};
      var text = (opts.texts && opts.texts[date]) ||
        (doc ? doc.text : '');
      return {
        date: date,
        title: (doc && doc.title) || sum.title || displayTitle('', date),
        text: text,
        authors: (doc && doc.authors) || sum.authors || [],
        photoCount: (doc && doc.photoCount) || sum.photoCount || 0,
        audioCount: (doc && doc.audioCount) || sum.audioCount || 0,
        videoCount: (doc && doc.videoCount) || sum.videoCount || 0,
        hasPhotos: doc ? doc.hasPhotos : (sum.photoCount || 0) > 0,
        hasVoice: doc ? doc.hasVoice : (sum.audioCount || 0) > 0,
        hasVideo: doc ? !!doc.hasVideo : (sum.videoCount || 0) > 0,
        reactions: (doc && doc.reactions) || sum.reactions || {},
        cover: (doc && doc.cover) || sum.cover || null,
        updatedAt: (doc && doc.updatedAt) || sum.updatedAt || 0,
        indexed: !!doc,
      };
    });

    // Per-doc stem counts + document frequency for IDF. Built once
    // per search so as-you-type over ~1,100 entries stays instant:
    // matching then works on unique stems, never re-tokenizing.
    var df = {};
    docList.forEach(function (doc) {
      // Stem maps cached on the source doc object (identity + version),
      // so repeat searches while typing skip re-tokenizing the journal.
      var srcDoc = docs[doc.date];
      var cacheKey = (doc.updatedAt || 0) + '|' + doc.title.length +
        '|' + doc.text.length;
      var cached = srcDoc && srcDoc._stemCache &&
        srcDoc._stemCache.key === cacheKey ? srcDoc._stemCache : null;
      if (cached) {
        doc.titleStems = cached.titleStems;
        doc.textStems = cached.textStems;
        doc.allStems = cached.allStems;
      } else {
        doc.titleStems = {};
        doc.textStems = {};
        searchTokens(doc.title).forEach(function (t) {
          var st = stemToken(t);
          doc.titleStems[st] = (doc.titleStems[st] || 0) + 1;
        });
        searchTokens(doc.text).forEach(function (t) {
          var st = stemToken(t);
          doc.textStems[st] = (doc.textStems[st] || 0) + 1;
        });
        var seen = {};
        Object.keys(doc.titleStems).concat(Object.keys(doc.textStems))
          .forEach(function (st) { seen[st] = true; });
        doc.allStems = Object.keys(seen);
        if (srcDoc && !srcDoc.deleted) {
          try {
            Object.defineProperty(srcDoc, '_stemCache', {
              value: { key: cacheKey, titleStems: doc.titleStems,
                textStems: doc.textStems, allStems: doc.allStems },
              enumerable: false, configurable: true, writable: true,
            });
          } catch (e) { /* frozen doc: search still works uncached */ }
        }
      }
      doc.allStems.forEach(function (st) { df[st] = (df[st] || 0) + 1; });
    });
    var N = Math.max(1, docList.length);
    function idf(term) {
      var d = df[stemToken(term)] || 0;
      return Math.log(1 + N / (1 + d)) + 0.3;
    }

    var expansions = {}; // query token -> [{term, stem, weight}]
    parsed.groups.forEach(function (g) {
      g.forEach(function (t) {
        expansions[t] = expandSearchToken(t).map(function (e) {
          return { term: e.term, stem: stemToken(e.term), weight: e.weight };
        });
      });
    });
    // Fast stem-vs-stem match (both already normalized+stemmed).
    function stemMatch(qStem, dStem) {
      if (qStem === dStem) return 0.95;
      if (qStem.length >= 3 && dStem.indexOf(qStem) === 0) return 0.8;
      if (qStem.length >= 4 && qStem[0] === dStem[0] &&
          Math.abs(qStem.length - dStem.length) <= 2) {
        var dist = editDistance(qStem, dStem, 2);
        if (dist === 1) return 0.72;
        if (dist === 2 && qStem.length >= 7) return 0.58;
      }
      return 0;
    }

    function docPassesFilters(doc) {
      var f = parsed.filters;
      if (parsed.dateRange &&
          (doc.date < parsed.dateRange.from ||
           doc.date > parsed.dateRange.to)) return false;
      if (f.author && doc.authors.indexOf(f.author) === -1) return false;
      if (f.hasPhotos && !doc.hasPhotos) return false;
      if (f.hasVoice && !doc.hasVoice) return false;
      if (f.hasVideo && !doc.hasVideo) return false;
      if (f.hasReactions &&
          !Object.keys(doc.reactions || {}).length) return false;
      if (f.anniversary && !anniversaryInfo(doc.date)) return false;
      if (f.weekday != null &&
          parseISODate(doc.date).getDay() !== f.weekday) return false;
      if (f.birthday) {
        var isB = KIDS.some(function (kid) {
          var a = kidAge(kid, doc.date);
          return a && (a.isBirthday || a.isBirthDay);
        });
        if (!isB) return false;
      }
      return true;
    }

    var results = [];
    docList.forEach(function (doc) {
      if (!docPassesFilters(doc)) return;
      var score = 0;
      var matchedTerms = 0;
      var totalTerms = 0;
      var groupSatisfied = !parsed.groups.length ||
        (parsed.groups.length === 1 && !parsed.groups[0].length);

      parsed.groups.forEach(function (group) {
        var groupOk = group.length > 0;
        group.forEach(function (qToken) {
          totalTerms++;
          var best = 0, tf = 0;
          expansions[qToken].forEach(function (exp) {
            // Exact stem: O(1) map hit, the common case.
            var exactTitle = doc.titleStems[exp.stem] || 0;
            var exactText = doc.textStems[exp.stem] || 0;
            if (exactTitle || exactText) {
              best = Math.max(best, 1 * exp.weight); // synonym hit still counts
              tf += (exactTitle * 3 + exactText) * exp.weight;
              return;
            }
            // Prefix/fuzzy over unique stems only.
            doc.allStems.forEach(function (dStem) {
              var s = stemMatch(exp.stem, dStem);
              if (s >= 0.7) {
                best = Math.max(best, s * exp.weight);
                tf += ((doc.titleStems[dStem] || 0) * 3 +
                  (doc.textStems[dStem] || 0)) * exp.weight;
              } else if (s > 0) {
                best = Math.max(best, s * exp.weight);
              }
            });
          });
          // Date literal match.
          if (doc.date.indexOf(qToken) !== -1) best = Math.max(best, 0.9);
          if (best >= 0.55) {
            matchedTerms++;
            score += best * idf(qToken) * (1 + Math.log(1 + tf));
          } else {
            groupOk = false;
          }
        });
        if (groupOk) groupSatisfied = true;
      });

      // Phrases must appear (normalized) in title+text.
      var phraseOk = !parsed.phrases.length || parsed.phrases.every(
        function (p) {
          return normalizeSearchText(doc.title + ' ' + doc.text)
            .indexOf(p) !== -1;
        });
      if (!phraseOk) return;
      if (parsed.phrases.length) score += 5 * parsed.phrases.length;

      var hasTerms = totalTerms > 0;
      if (hasTerms && !groupSatisfied) {
        // Partial match fallback only when at least half the terms hit;
        // otherwise AND semantics would flood results with noise.
        if (matchedTerms < Math.ceil(totalTerms / 2)) return;
        score *= 0.45;
      }
      if (!hasTerms && !parsed.phrases.length) score += 1; // filter-only
      // Gentle recency tiebreak.
      score += Math.max(0, 1 - diffDays(doc.date, today) / 3650) * 0.15;

      var reasons = parsed.reasons.slice();
      parsed.topics.forEach(function (t) {
        var r = 'נושא: ' + t;
        if (reasons.indexOf(r) === -1) reasons.push(r);
      });
      if (parsed.phrases.length) reasons.push('ביטוי מדויק');
      results.push({
        date: doc.date, score: score, title: doc.title, doc: doc,
        reasons: reasons, reason: reasons.join(' · '),
        snippet: [], matchedTerms: matchedTerms, totalTerms: totalTerms,
      });
    });

    if (opts.sort === 'date') {
      results.sort(function (a, b) {
        return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
      });
    } else {
      results.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        return a.date < b.date ? 1 : -1;
      });
    }
    if (opts.limit) results = results.slice(0, opts.limit);
    var snippetTerms = [];
    parsed.groups.forEach(function (g) {
      g.forEach(function (t) { snippetTerms.push(t); });
    });
    parsed.phrases.forEach(function (p) {
      searchTokens(p).forEach(function (t) { snippetTerms.push(t); });
    });
    results.forEach(function (r) {
      r.snippet = makeSearchSnippet(r.doc.text || r.doc.title, snippetTerms);
      delete r.doc.titleStems; delete r.doc.textStems; delete r.doc.allStems;
    });
    return results;
  }

  /**
   * Back-compat wrapper: dates matching the query, newest first for
   * empty query; ranked order otherwise.
   */
  function searchEntries(entries, query, texts, authorNames) {
    var fakeIndex = emptySearchIndex();
    Object.keys(texts || {}).forEach(function (date) {
      fakeIndex.entries[date] = {
        date: date, title: (entries[date] || {}).title || '',
        text: texts[date] || '',
        authors: (entries[date] || {}).authors || [],
        updatedAt: (entries[date] || {}).updatedAt || 0,
      };
    });
    return smartSearch(fakeIndex, entries, query,
      { texts: texts, authorNames: authorNames })
      .map(function (r) { return r.date; });
  }

  var STREAK_MILESTONES = [7, 30, 100, 365, 1000, 1500, 2000, 3000];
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
  function pickCaretRect(rects, fallback, opts) {
    var list = Array.prototype.slice.call(rects || [])
      .filter(function (r) { return r && r.height > 0; });
    if (!list.length) return fallback || null;
    // Soft-wrap boundary: a collapsed range can report end-of-line-N
    // and start-of-line-N+1 rects. Mid-text the caret sits before the
    // next character (start of line N+1, last rect); at the very end
    // of the text it sits after the last character (end of line N,
    // first rect) — picking last there put the caret a line too low.
    if (opts && opts.atEnd) return list[0];
    return list[list.length - 1];
  }

  /** Map a plain-text offset onto text-node lengths (author runs split
   *  a paragraph into several nodes). Clamps beyond-end to the end. */
  function locateTextOffset(lengths, offset) {
    offset = Math.max(0, Number(offset) || 0);
    var remaining = offset;
    for (var i = 0; i < lengths.length; i++) {
      if (remaining <= lengths[i]) return { index: i, offset: remaining };
      remaining -= lengths[i];
    }
    if (!lengths.length) return null;
    return { index: lengths.length - 1,
      offset: lengths[lengths.length - 1] };
  }

  /** Title-input caret x (viewport): RTL right-aligned text, measured
   *  width of text before caret, clamped inside the input, scroll-aware. */
  function titleCaretLeft(o) {
    var left = o.inputRight - (o.padRight || 0) - (o.textWidth || 0) +
      (o.scrollLeft || 0);
    return Math.max(o.inputLeft + 2,
      Math.min(left, o.inputRight - (o.padLeft || 0) - 2));
  }

  /** Overlay position inside host from a viewport caret rect. */
  function caretOverlayPosition(rect, hostRect, flagWidth) {
    var left = rect.left - hostRect.left;
    var top = rect.top - hostRect.top;
    var place = caretFlagPlacement(left, hostRect.width, flagWidth);
    return {
      left: left, top: top, height: Math.max(rect.height || 0, 18),
      flagLeft: place.flagLeft, flip: place.flip, below: top < 26,
    };
  }

  /* ---------------- Google Photos Picker ----------------
   * Picker API (photospicker.googleapis.com): create a session, send
   * the user to pickerUri to choose photos in Google Photos itself,
   * poll until mediaItemsSet, list the chosen items, download each
   * baseUrl + '=d'. The app only ever sees photos the user explicitly
   * picked — that is the whole point of the Picker scope.
   *
   * iOS Safari popup rules drive the orchestration below:
   *   - With a cached Photos token, open a blank tab synchronously in
   *     the click, then navigate it to pickerUri/autoclose.
   *   - Without one, do NOT open that blank tab first: Google Identity
   *     Services needs the click's popup slot for consent, and iOS may
   *     block the second popup. Get the token, create the session, try
   *     a new tab, and if that is blocked navigate the same tab. The
   *     pending session is persisted before either navigation, so the
   *     flow resumes on return/reload (iOS may discard the journal tab
   *     while the picker is open).
   * Dependencies (window/fetch/storage/token) are injected by app.js;
   * tests mock every failure mode in Node. */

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
      expireAt: s.expireTime && isFinite(Date.parse(s.expireTime))
        ? Date.parse(s.expireTime) : null,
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

  /**
   * Ordered download candidates. '=d' is the original (EXIF except
   * location) and is always tried first. Some browser/CORS paths fail
   * on '=d' while Google's sized JPEG endpoint succeeds, so fall back
   * to a large 2048px JPEG rather than losing the pick entirely.
   */
  function pickerDownloadUrls(item) {
    if (!item || !item.baseUrl) return [];
    if (item.type === 'VIDEO') return [item.baseUrl + '=dv'];
    return [item.baseUrl + '=d', item.baseUrl + '=w2048-h2048'];
  }

  function pickerUrlHost(url) {
    var m = /^https:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(String(url || ''));
    return m ? m[1].toLowerCase() : null;
  }

  /** Only ever navigate to Google's own picker host. */
  function isValidPickerUri(url) {
    return pickerUrlHost(url) === 'photos.google.com';
  }

  /**
   * Only ever send the OAuth bearer token to Google media hosts.
   * A tampered baseUrl must not become a token-exfiltration channel.
   */
  function isValidPickerBaseUrl(url) {
    var host = pickerUrlHost(url);
    return !!host && (host === 'googleusercontent.com' ||
      /\.googleusercontent\.com$/.test(host));
  }

  /** Is this the "Photos Picker API not enabled in the project" error? */
  function isPhotosApiNotEnabled(status, body) {
    var s = String(body || '');
    return /SERVICE_DISABLED|has not been used in project|is disabled/i.test(s) ||
      (status === 403 && /photospicker|Photos Picker API/i.test(s) &&
       /not enabled|disabled/i.test(s));
  }

  /** Parse Google's JSON error envelope, when present. */
  function parseGoogleApiError(body) {
    if (!body) return {};
    var obj = body;
    if (typeof body === 'string') {
      try { obj = JSON.parse(body); } catch (e) { return {}; }
    }
    var err = (obj && obj.error) || {};
    if (typeof err === 'string') return { code: err };
    var details = Array.isArray(err.details) ? err.details : [];
    var reason = null;
    details.forEach(function (d) {
      if (!reason && d && typeof d.reason === 'string') reason = d.reason;
    });
    return {
      code: reason || (typeof err.status === 'string' ? err.status : null),
      status: typeof err.code === 'number' ? err.code : null,
      message: typeof err.message === 'string' ? err.message : null,
    };
  }

  var PICKER_ERROR_HE = {
    popup_blocked: 'הדפדפן חסם את חלון Google Photos',
    consent_denied: 'ההרשאה ל־Google Photos לא אושרה',
    scope_not_configured: 'הרשאת Google Photos לא מוגדרת במסך ההסכמה',
    scope_not_granted: 'ההרשאה ל־Google Photos לא ניתנה',
    api_not_enabled: 'צריך להפעיל את Google Photos Picker API בפרויקט Gargir diary',
    session_create_failed: 'יצירת חלון הבחירה ב־Google Photos נכשלה',
    session_expired: 'חלון הבחירה ב־Google Photos פג — נסו שוב',
    polling_timeout: 'פג זמן הבחירה ב־Google Photos — נסו שוב',
    download_cors: 'הורדת התמונה מ־Google Photos נחסמה בדפדפן',
    download_failed: 'הורדת תמונה מ־Google Photos נכשלה',
    token_failed: 'קבלת הרשאת Google Photos נכשלה',
    token_timeout: 'החיבור ל־Google Photos נתקע — נסו שוב',
    session_create_timeout: 'פתיחת Google Photos נתקעה — נסו שוב',
    unauthorized: 'הרשאת Google Photos פגה — נסו שוב',
    needs_user_gesture: 'לחצו שוב על Google Photos כדי להמשיך את הבחירה',
    network: 'אין חיבור ל־Google Photos — נסו שוב כשיש קליטה',
    invalid_picker_uri: 'Google החזיר קישור בחירה לא תקין',
    invalid_base_url: 'Google החזיר קישור תמונה לא תקין',
    unknown: 'הבחירה מ־Google Photos נכשלה — נסו שוב',
  };

  /**
   * Classify any Picker-flow failure into a stable kind + exact code.
   * The toast shows short Hebrew + this code; diagnostics persist it.
   * Nothing here includes tokens or response bodies beyond Google's
   * own error code/message.
   */
  function classifyPickerError(err, stage) {
    err = err || {};
    var st = stage || err.stage || null;
    var parsed = parseGoogleApiError(err.body);
    var rawCode = err.code || err.type || err.error || parsed.code || null;
    var status = err.status || parsed.status || null;
    var text = [rawCode, err.message, err.error_description, parsed.message,
      typeof err.body === 'string' ? err.body : '']
      .filter(Boolean).join(' ');
    var kind = err.kind || null;

    if (!kind) {
      if (rawCode === 'popup_failed_to_open' || rawCode === 'popup_blocked') {
        kind = st === 'token' ? 'token_failed' : 'popup_blocked';
      } else if (rawCode === 'popup_closed') {
        kind = 'consent_denied';
      } else if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.*scope|scope.*insufficient/i.test(text)) {
        kind = 'scope_not_granted';
      } else if (/invalid_scope|unauthorized_client|scope.*not.*(configured|allowed)|not.*configured.*scope/i.test(text)) {
        kind = 'scope_not_configured';
      } else if (isPhotosApiNotEnabled(status, text)) {
        kind = 'api_not_enabled';
      } else if (/access_denied|consent_required|interaction_required|login_required/i.test(text)) {
        kind = 'consent_denied';
      } else if (rawCode === 'token_timeout') {
        kind = 'token_timeout';
      } else if (rawCode === 'session_create_timeout') {
        kind = 'session_create_timeout';
      } else if (rawCode === 'needs_user_gesture') {
        kind = 'needs_user_gesture';
      } else if (rawCode === 'picker_timeout' || st === 'polling-timeout') {
        kind = 'polling_timeout';
      } else if (status === 404 && (st === 'polling' || st === 'resume')) {
        kind = 'session_expired';
      } else if (status === 401 || rawCode === 'UNAUTHENTICATED') {
        kind = 'unauthorized';
      } else if (st === 'download') {
        kind = (!status && /failed to fetch|network|cors|load failed/i.test(text))
          ? 'download_cors' : 'download_failed';
      } else if (st === 'create-session') {
        kind = 'session_create_failed';
      } else if (st === 'token') {
        kind = 'token_failed';
      } else if (!status && /failed to fetch|network|load failed/i.test(text)) {
        kind = 'network';
      } else {
        kind = 'unknown';
      }
    }

    var code = rawCode || (status ? String(status) : null);
    if (kind === 'api_not_enabled' && /SERVICE_DISABLED/i.test(text)) {
      code = 'SERVICE_DISABLED';
    }
    if (status && code && String(code) !== String(status) &&
        kind !== 'consent_denied' && kind !== 'scope_not_configured') {
      code = status + ' ' + code;
    }
    var message = PICKER_ERROR_HE[kind] || PICKER_ERROR_HE.unknown;
    return {
      kind: kind,
      code: code,
      status: status,
      stage: st,
      message: message,
      detail: parsed.message || err.error_description || err.message || null,
      toast: message + (code ? ' (' + code + ')' : ''),
    };
  }

  /** Validate/normalize a persisted pending Picker session. */
  function normalizePickerPending(p) {
    if (!p || typeof p !== 'object') return null;
    if (typeof p.sessionId !== 'string' || !p.sessionId) return null;
    if (typeof p.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) {
      return null;
    }
    return {
      sessionId: p.sessionId,
      pickerUri: typeof p.pickerUri === 'string' ? p.pickerUri : null,
      date: p.date,
      createdAt: Number(p.createdAt) || 0,
      deadlineAt: Number(p.deadlineAt) || 0,
      pollIntervalMs: Math.max(1000, Number(p.pollIntervalMs) || 3000),
      stage: p.stage === 'ready' ? 'ready' : 'picking',
    };
  }

  function pickerFlowError(kind, code, stage, message) {
    var err = new Error(message || kind);
    err.kind = kind;
    err.code = code || kind;
    err.stage = stage || null;
    return err;
  }

  /**
   * Orchestrate the whole Picker flow with injected dependencies.
   * deps: now, sleep, storage{get,set,clear}, hasToken,
   * getToken({force,interactive}), invalidateToken, api(path,opts,token),
   * fetchBytes(url,token)->{ok,status,blob,contentType}, makeFile,
   * addFiles(files,date), openBlankTab, openTab(url),
   * navigateTab(tab,url)->bool, navigateSameTab(url), toast,
   * onError(info,err), logError(info,err)
   */
  var PICKER_TOKEN_TIMEOUT_MS = 8000;
  var PICKER_SESSION_TIMEOUT_MS = 8000;
  var PICKER_PREWARM_REFRESH_MS = 2 * 60 * 1000;

  function createGooglePhotosPicker(deps) {
    var active = null;
    var activeSessionId = null;
    var prewarmed = null; // {session, createdAt, expireAt}
    var prewarmPromise = null;
    var prewarmCooldownUntil = 0;

    function nowMs() { return deps.now ? deps.now() : Date.now(); }
    function sleep(ms) {
      return deps.sleep ? deps.sleep(ms)
        : new Promise(function (r) { setTimeout(r, ms); });
    }
    function setTimer(fn, ms) {
      return deps.setTimeout ? deps.setTimeout(fn, ms) : setTimeout(fn, ms);
    }
    function clearTimer(id) {
      if (deps.clearTimeout) deps.clearTimeout(id); else clearTimeout(id);
    }
    /** Race a promise against a hard timeout with a specific error. */
    function withTimeout(promise, ms, err) {
      return new Promise(function (resolve, reject) {
        var settled = false;
        var id = setTimer(function () {
          if (settled) return;
          settled = true;
          reject(err);
        }, ms);
        Promise.resolve(promise).then(function (v) {
          if (settled) return;
          settled = true;
          clearTimer(id);
          resolve(v);
        }, function (e) {
          if (settled) return;
          settled = true;
          clearTimer(id);
          reject(e);
        });
      });
    }
    function reportOpenMs(startedAt, cached) {
      if (!deps.onPickerOpen) return;
      try {
        deps.onPickerOpen(Math.max(0, nowMs() - startedAt), !!cached);
      } catch (e) { /* diagnostics only */ }
    }
    function pending() { return normalizePickerPending(deps.storage.get()); }
    function savePending(p) { deps.storage.set(p); }
    function clearPending() { deps.storage.clear(); }

    function fail(err, stage) {
      var info = classifyPickerError(err, stage);
      info.at = nowMs();
      if (deps.logError) deps.logError(info, err);
      if (deps.onError) deps.onError(info, err);
      if (deps.toast) deps.toast(info.toast);
      return info;
    }

    function tokenFor(tokenRef, interactive, force, forceConsent, silent) {
      if (tokenRef.token && !force) return Promise.resolve(tokenRef.token);
      var req = Promise.resolve(deps.getToken({
        force: !!force, interactive: !!interactive,
        forceConsent: !!forceConsent, silent: !!silent,
      }));
      // Hard timeout when no user decision is expected (cached grant /
      // silent renewal). A first consent tap may legitimately take
      // longer than 8s while Zak reads Google's screen — exempt it.
      var expectNoDecision = silent || !interactive ||
        (deps.hasGranted && deps.hasGranted());
      if (expectNoDecision) {
        req = withTimeout(req, PICKER_TOKEN_TIMEOUT_MS,
          pickerFlowError('token_timeout', 'token_timeout', 'token',
            'Photos token request timed out'));
      }
      return req.then(function (token) {
        if (!token) {
          throw pickerFlowError('token_failed', 'no_access_token', 'token',
            'Google did not return a Photos access token');
        }
        tokenRef.token = token;
        return token;
      });
    }

    function isAuthRetryable(err) {
      if (!err) return false;
      if (err.status === 401) return true;
      var text = String(err.code || '') + ' ' + String(err.body || '') +
        ' ' + String(err.message || '');
      return err.status === 403 &&
        /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.*scope/i.test(text);
    }

    /** Picker API call with exactly one fresh-token retry on 401 /
     * insufficient-scope 403 (forceConsent for the latter). */
    function apiWithRetry(path, opts, tokenRef, interactive, stage, silent) {
      return tokenFor(tokenRef, interactive, false, false, silent)
        .then(function (token) {
          return deps.api(path, opts || {}, token);
        }).catch(function (err) {
        if (!isAuthRetryable(err)) throw err;
        if (deps.invalidateToken) deps.invalidateToken();
        tokenRef.token = null;
        return tokenFor(tokenRef, interactive, true,
          err.status === 403, silent).then(function (token) {
          return deps.api(path, opts || {}, token);
        });
      }).catch(function (err) {
        if (err && !err.stage) err.stage = stage;
        throw err;
      });
    }

    function deleteSessionQuietly(sessionId, tokenRef, interactive) {
      return apiWithRetry('sessions/' + encodeURIComponent(sessionId),
        { method: 'DELETE' }, tokenRef, interactive, 'delete-session')
        .catch(function () { /* cleanup only; never mask the result */ });
    }

    function downloadOne(item, tokenRef, interactive) {
      if (!isValidPickerBaseUrl(item.baseUrl)) {
        return Promise.reject(pickerFlowError(
          'invalid_base_url', 'invalid_base_url', 'download',
          'Refusing to send the Photos token to a non-Google media host'));
      }
      var urls = pickerDownloadUrls(item);
      var refreshed = false;
      var lastErr = null;

      function attempt(index) {
        if (index >= urls.length) throw lastErr ||
          pickerFlowError('download_failed', 'download_failed', 'download');
        return tokenFor(tokenRef, interactive, false).then(function (token) {
          return deps.fetchBytes(urls[index], token);
        }).then(function (res) {
          if (res && res.ok && res.blob && res.blob.size > 0) {
            return deps.makeFile(res.blob, item, urls[index], res.contentType);
          }
          var err = new Error('photo download failed: ' +
            (res && res.status ? res.status : 'empty response'));
          err.status = res && res.status ? res.status : null;
          err.stage = 'download';
          throw err;
        }).catch(function (err) {
          if (err && !err.stage) err.stage = 'download';
          lastErr = err;
          if (isAuthRetryable(err) && !refreshed) {
            refreshed = true;
            if (deps.invalidateToken) deps.invalidateToken();
            tokenRef.token = null;
            return tokenFor(tokenRef, interactive, true,
              err.status === 403).then(function () {
              return attempt(index); // same URL once with the fresh token
            });
          }
          return attempt(index + 1); // '=d' -> sized JPEG fallback
        });
      }
      return attempt(0);
    }

    function importSession(p, tokenRef, interactive, initialSession) {
      var session = initialSession || null;
      var deadline = p.deadlineAt || (nowMs() + 10 * 60 * 1000);

      function poll() {
        if (session && session.mediaItemsSet) return Promise.resolve(session);
        return apiWithRetry('sessions/' + encodeURIComponent(p.sessionId),
          {}, tokenRef, interactive, 'polling').then(function (raw) {
          session = parsePickerSession(raw) || session;
          if (session && session.mediaItemsSet) {
            p.stage = 'ready';
            savePending(p);
            return session;
          }
          if (nowMs() >= deadline) {
            throw pickerFlowError('polling_timeout', 'picker_timeout',
              'polling-timeout', 'Picker session timed out');
          }
          var wait = Math.min(
            (session && session.pollIntervalMs) || p.pollIntervalMs || 3000,
            Math.max(0, deadline - nowMs()));
          return sleep(wait).then(poll);
        });
      }

      return poll().then(function () {
        var items = [];
        function page(pageToken) {
          var q = 'mediaItems?sessionId=' + encodeURIComponent(p.sessionId) +
            '&pageSize=100' + (pageToken
              ? '&pageToken=' + encodeURIComponent(pageToken) : '');
          return apiWithRetry(q, {}, tokenRef, interactive, 'list-items')
            .then(function (raw) {
              var parsed = parsePickerMediaItems(raw);
              items.push.apply(items, parsed.items);
              return parsed.nextPageToken ? page(parsed.nextPageToken) : items;
            });
        }
        return page(null);
      }).then(function (items) {
        var photos = items.filter(function (i) { return i.type === 'PHOTO'; });
        var videos = items.length - photos.length;
        if (!items.length) {
          clearPending();
          return deleteSessionQuietly(p.sessionId, tokenRef, interactive)
            .then(function () {
              if (deps.toast) deps.toast('לא נבחרו תמונות');
              return { imported: 0, videos: 0, failures: 0 };
            });
        }
        if (deps.toast) {
          deps.toast('מוריד ' + items.length + ' פריטים מ־Google Photos…');
        }
        var files = [];
        var failures = [];
        var chain = Promise.resolve();
        items.forEach(function (item) {
          chain = chain.then(function () {
            return downloadOne(item, tokenRef, interactive)
              .then(function (file) { files.push(file); })
              .catch(function (err) { failures.push(err); });
          });
        });
        return chain.then(function () {
          if (!files.length) {
            // Keep the pending session: tapping again re-lists it and
            // gets fresh baseUrls instead of forcing a re-pick.
            p.stage = 'ready';
            savePending(p);
            throw failures[0] || pickerFlowError(
              'download_failed', 'download_failed', 'download');
          }
          return Promise.resolve(deps.addFiles(files, p.date))
            .then(function () {
              clearPending();
              return deleteSessionQuietly(p.sessionId, tokenRef, interactive);
            })
            .then(function () {
              if (failures.length) {
                var info = classifyPickerError(failures[0], 'download');
                info.at = nowMs();
                if (deps.logError) deps.logError(info, failures[0]);
                if (deps.onError) deps.onError(info, failures[0]);
                if (deps.toast) {
                  deps.toast('נוספו ' + files.length + ' פריטים, אבל ' +
                    failures.length + ' נכשלו (' + (info.code || info.kind) + ')');
                }
              }
              return {
                imported: files.length, videos: videos,
                failures: failures.length,
              };
            });
        });
      });
    }

    /** Create + validate a Picker session, hard 8s timeout. A session
     * that lands after the timeout is deleted quietly (no orphans). */
    function createSession(tokenRef, interactive, silent) {
      var timedOut = false;
      var req = apiWithRetry('sessions', {
        method: 'POST',
        body: JSON.stringify({ pickingConfig: { maxItemCount: '50' } }),
      }, tokenRef, interactive, 'create-session', silent);
      req.then(function (raw) {
        if (!timedOut) return;
        var late = parsePickerSession(raw);
        if (late) deleteSessionQuietly(late.id, tokenRef, false);
      }, function () { /* the timeout error is the one reported */ });
      return withTimeout(req, PICKER_SESSION_TIMEOUT_MS,
        pickerFlowError('session_create_timeout', 'session_create_timeout',
          'create-session', 'Picker session creation timed out'))
        .catch(function (err) {
          if (err && err.code === 'session_create_timeout') timedOut = true;
          throw err;
        })
        .then(function (raw) {
          var session = parsePickerSession(raw);
          if (!session || !session.pickerUri) {
            throw pickerFlowError('session_create_failed',
              'no_picker_session', 'create-session',
              'Google did not return a picker session');
          }
          if (!isValidPickerUri(session.pickerUri)) {
            throw pickerFlowError('invalid_picker_uri', 'invalid_picker_uri',
              'create-session', 'Unexpected pickerUri host');
          }
          return session;
        });
    }

    function prewarmUsable(minLeftMs) {
      return !!(prewarmed && prewarmed.expireAt - nowMs() > minLeftMs);
    }
    function takePrewarmed() {
      var session = prewarmed.session;
      prewarmed = null;
      return session;
    }

    /**
     * Pre-warm: silently (prompt:'' only, and only if the scope was
     * already granted — never an unprompted popup) obtain a token and
     * pre-create a Picker session, so the tap navigates instantly.
     * Failures are silent (cooldown, no toast); the tap flow retries.
     */
    function prewarm() {
      if (active || pending()) return Promise.resolve({ prewarmed: false });
      if (prewarmPromise) return prewarmPromise;
      if (prewarmUsable(PICKER_PREWARM_REFRESH_MS)) {
        return Promise.resolve({ prewarmed: true, cached: true });
      }
      var granted = (deps.hasToken && deps.hasToken()) ||
        (deps.hasGranted && deps.hasGranted());
      if (!granted) return Promise.resolve({ prewarmed: false });
      if (nowMs() < prewarmCooldownUntil) {
        return Promise.resolve({ prewarmed: false, cooldown: true });
      }
      var tokenRef = { token: null };
      var stale = prewarmed;
      prewarmed = null;
      prewarmPromise = createSession(tokenRef, false, true)
        .then(function (session) {
          var createdAt = nowMs();
          prewarmed = {
            session: session,
            createdAt: createdAt,
            expireAt: session.expireAt ||
              (createdAt + Math.max(session.timeoutMs, 30 * 60 * 1000)),
          };
          if (stale && stale.session.id !== session.id) {
            deleteSessionQuietly(stale.session.id, tokenRef, false);
          }
          return { prewarmed: true, cached: false };
        })
        .catch(function (err) {
          prewarmCooldownUntil = nowMs() + 60000;
          if (deps.logError) {
            deps.logError(classifyPickerError(err), err);
          }
          return { prewarmed: false, error: classifyPickerError(err) };
        })
        .then(function (result) {
          prewarmPromise = null;
          return result;
        });
      return prewarmPromise;
    }

    function navigateToPicker(p, tab) {
      var autocloseUrl = p.pickerUri.replace(/\/+$/, '') + '/autoclose';
      if (tab) {
        var ok = false;
        try { ok = deps.navigateTab(tab, autocloseUrl); } catch (e) { ok = false; }
        if (ok) return 'tab';
      }
      var opened = null;
      try { opened = deps.openTab(autocloseUrl); } catch (e) { opened = null; }
      if (opened) return 'tab';
      // Popup blocked (classic iOS after async work): same-tab is the
      // reliable route. No /autoclose here — that could close the only
      // tab; pending state resumes the flow when Zak returns.
      if (deps.toast) {
        deps.toast('פותח את Google Photos באותו טאב — אחרי הבחירה חזרו ליומן');
      }
      deps.navigateSameTab(p.pickerUri);
      return 'same-tab';
    }

    function runStart(date, tab, startedAt, cachedSession) {
      var tokenRef = { token: null };
      var navigated = false;
      var usedCached = !!cachedSession;
      function launch(session) {
        var p = {
          sessionId: session.id,
          pickerUri: session.pickerUri,
          date: date,
          createdAt: nowMs(),
          deadlineAt: nowMs() + session.timeoutMs,
          pollIntervalMs: session.pollIntervalMs,
          stage: 'picking',
        };
        activeSessionId = p.sessionId;
        savePending(p); // before navigation: reload/discard can resume
        var where = navigateToPicker(p, tab);
        navigated = true;
        reportOpenMs(startedAt || nowMs(), usedCached);
        if (where === 'same-tab') return { redirected: true, pending: p };
        if (deps.toast) {
          deps.toast('בחרו תמונות ב־Google Photos, ואז חזרו לכאן');
        }
        return importSession(p, tokenRef, true, session);
      }
      var flow;
      if (cachedSession) {
        // Instant path: launch() runs synchronously in the click.
        try { flow = Promise.resolve(launch(cachedSession)); }
        catch (err) { flow = Promise.reject(err); }
      } else {
        if (deps.toast) deps.toast('מתחבר ל־Google Photos…');
        var waitPrewarm = prewarmPromise
          ? withTimeout(prewarmPromise, PICKER_SESSION_TIMEOUT_MS,
              pickerFlowError('session_create_timeout',
                'session_create_timeout', 'create-session',
                'Pre-warmed Picker session timed out'))
              .catch(function () { return null; })
          : Promise.resolve(null);
        flow = waitPrewarm.then(function () {
          if (prewarmUsable(60000)) {
            usedCached = true;
            return launch(takePrewarmed());
          }
          return tokenFor(tokenRef, true, false).then(function () {
            return createSession(tokenRef, true, false);
          }).then(launch);
        });
      }
      return flow.catch(function (err) {
        if (tab && !navigated) {
          try { tab.close(); } catch (e) { /* already gone */ }
        }
        var info = classifyPickerError(err);
        if (info.kind !== 'download_failed' &&
            info.kind !== 'download_cors' &&
            info.kind !== 'invalid_base_url') {
          clearPending();
        }
        fail(err);
        return { error: info };
      }).then(function (result) {
        // Refresh the pre-warmed session after use so the next tap is
        // instant too (app opts in; tests drive prewarm() explicitly).
        if (usedCached && deps.autoPrewarm) {
          setTimer(function () { prewarm(); }, 0);
        }
        return result;
      });
    }

    function runResume(p, opts, tab) {
      var interactive = !!(opts && opts.interactive);
      var tokenRef = { token: null };
      activeSessionId = p.sessionId;
      return tokenFor(tokenRef, interactive, false).then(function () {
        return apiWithRetry('sessions/' + encodeURIComponent(p.sessionId),
          {}, tokenRef, interactive, 'resume');
      }).then(function (raw) {
        var session = parsePickerSession(raw);
        if (!session) {
          throw pickerFlowError('session_expired', 'invalid_session',
            'resume', 'Picker session could not be read');
        }
        if (session.pickerUri) p.pickerUri = session.pickerUri;
        p.pollIntervalMs = session.pollIntervalMs;
        if (!session.mediaItemsSet && interactive && opts.reopen &&
            p.pickerUri && isValidPickerUri(p.pickerUri)) {
          var where = navigateToPicker(p, tab);
          if (where === 'same-tab') return { redirected: true, pending: p };
          if (deps.toast) {
            deps.toast('בחרו תמונות ב־Google Photos, ואז חזרו לכאן');
          }
        } else if (tab) {
          try { tab.close(); } catch (e) { /* already gone */ }
        }
        return importSession(p, tokenRef, interactive, session);
      }).catch(function (err) {
        if (tab) {
          try { tab.close(); } catch (e) { /* already gone */ }
        }
        var info = classifyPickerError(err);
        if (info.kind === 'session_expired' ||
            info.kind === 'polling_timeout') {
          clearPending();
        }
        fail(err);
        return { error: info };
      });
    }

    function track(promise) {
      active = promise;
      function done() { if (active === promise) active = null; }
      promise.then(done, done);
      return promise;
    }

    return {
      pending: pending,
      isActive: function () { return !!active; },
      prewarm: prewarm,
      hasPrewarmed: function () { return prewarmUsable(60000); },
      clearPrewarm: function () { prewarmed = null; },

      /** Click entry point. Synchronous popup handling is deliberate. */
      start: function (date) {
        if (active) return active;
        var existing = pending();
        if (existing) {
          return this.resume({ interactive: true, reopen: true });
        }
        var startedAt = nowMs();
        var cached = prewarmUsable(60000) ? takePrewarmed() : null;
        // Cached session/token (or pre-warm in flight): reserve the
        // picker tab inside the click. No grant yet: leave the popup
        // slot for GIS consent (see header).
        var tab = null;
        if (cached || prewarmPromise ||
            (deps.hasToken && deps.hasToken())) {
          try { tab = deps.openBlankTab(); } catch (e) { tab = null; }
        }
        return track(runStart(date, tab, startedAt, cached));
      },

      /** Boot/pageshow/click resume of a persisted session. */
      resume: function (opts) {
        opts = opts || {};
        if (active) return active;
        var p = pending();
        if (!p) return Promise.resolve({ resumed: false });
        if (!opts.interactive && !(deps.hasToken && deps.hasToken())) {
          var err = pickerFlowError('needs_user_gesture',
            'needs_user_gesture', 'token',
            'Photos token needs a user tap to renew');
          var info = fail(err);
          return Promise.resolve({ resumed: false, error: info });
        }
        var tab = null;
        if (opts.interactive && opts.reopen && p.stage === 'picking' &&
            deps.hasToken && deps.hasToken()) {
          try { tab = deps.openBlankTab(); } catch (e) { tab = null; }
        }
        return track(runResume(p, opts, tab));
      },
    };
  }



  /* ---------------- kids' ages ----------------
   * Gargir counted in years, Amri Yehuda in weeks (Zak, 2026-12-28).
   * Ages are computed for the ENTRY's date, so old entries show the
   * age then. Before birth a kid is simply not shown. */
  var KIDS = [
    { name: 'גרגיר', birth: '2025-04-07', unit: 'years' },
    // Amri born after sunset Sat 7 Nov 2026 (Sunday by Hebrew
    // reckoning). Birthday is Gregorian 7/11 like everything else —
    // only the couple's monthly anniversary is Hebrew. Week counting
    // is anchored to Sunday 8 Nov, so Mon 28 Dec = 7 weeks and a day.
    { name: 'אמרי', fullName: 'אמרי יהודה', birth: '2026-11-07',
      weekAnchor: '2026-11-08', unit: 'weeks' },
  ];

  function hebrewCount(n, one, two, many) {
    if (n === 1) return one;
    if (n === 2) return two;
    return n + ' ' + many;
  }

  /** Age of one kid on an ISO date, or null before birth. */
  function kidAge(kid, iso) {
    var days = diffDays(kid.birth, iso);
    if (days < 0) return null;
    var b = parseISODate(kid.birth), d = parseISODate(iso);
    var totalMonths = (d.getFullYear() - b.getFullYear()) * 12 +
      (d.getMonth() - b.getMonth()) - (d.getDate() < b.getDate() ? 1 : 0);
    var years = Math.floor(totalMonths / 12);
    var months = totalMonths % 12;
    var weekDays = diffDays(kid.weekAnchor || kid.birth, iso);
    var weeks = Math.max(0, Math.floor(weekDays / 7));
    var isBirthday = days > 0 && d.getMonth() === b.getMonth() &&
      d.getDate() === b.getDate();
    var label;
    if (days === 0) {
      label = kid.name + ' נולד היום 🎉';
    } else if (kid.unit === 'weeks') {
      // Weeks AND remaining days (Zak: "אמרי בן 7 שבועות ויום!!" —
      // week anchor Sunday 8 Nov 2026; before first exact week
      // count plain days since birth (8/11 = בן יום).
      var remDays = weekDays % 7;
      if (weekDays < 7) {
        label = kid.name + ' בן ' +
          hebrewCount(days, 'יום', 'יומיים', 'ימים');
      } else {
        label = kid.name + ' בן ' +
          hebrewCount(weeks, 'שבוע', 'שבועיים', 'שבועות');
        if (remDays === 1) label += ' ויום';
        else if (remDays === 2) label += ' ויומיים';
        else if (remDays > 2) label += ' ו־' + remDays + ' ימים';
      }
    } else if (years === 0) {
      label = kid.name + ' בן ' +
        hebrewCount(totalMonths, 'חודש', 'חודשיים', 'חודשים');
    } else {
      label = kid.name + ' בן ' +
        hebrewCount(years, 'שנה', 'שנתיים', 'שנים');
      if (months === 1) label += ' וחודש';
      else if (months === 2) label += ' וחודשיים';
      else if (months > 2) label += ' ו־' + months + ' חודשים';
    }
    return {
      kid: kid, days: days, weeks: weeks, years: years, months: months,
      totalMonths: totalMonths, label: label,
      isBirthDay: days === 0, isBirthday: isBirthday,
      isExactWeek: weekDays > 0 && weekDays % 7 === 0,
    };
  }

  /** All kids born by `iso`, with ages. */
  function kidsAges(iso) {
    return KIDS.map(function (k) { return kidAge(k, iso); })
      .filter(Boolean);
  }
  function kidsAgeLine(iso) {
    return kidsAges(iso).map(function (a) { return a.label; }).join(' · ');
  }
  /** Birthdays / birth day / exact-week milestones on `iso`. */
  function kidMilestones(iso) {
    return kidsAges(iso).filter(function (a) {
      return a.isBirthDay || a.isBirthday ||
        (a.kid.unit === 'weeks' && a.isExactWeek);
    });
  }
  /** Next birthday of a kid on/after `iso`. */
  function nextBirthday(kid, iso) {
    var b = parseISODate(kid.birth), d = parseISODate(iso);
    var year = d.getFullYear();
    var candidate = toISODate(new Date(year, b.getMonth(), b.getDate(), 12));
    if (diffDays(iso, candidate) < 0) {
      year++;
      candidate = toISODate(new Date(year, b.getMonth(), b.getDate(), 12));
    }
    return {
      kid: kid, date: candidate, turning: year - b.getFullYear(),
      daysRemaining: diffDays(iso, candidate),
    };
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


  /* ---------------- fast date jump ----------------
   * Zak: "לקפוץ ל־3/2/24 לראות מה היה שם. שזה יהיה מהיר מאוד."
   * Pure helpers for the bottom-sheet date jump: smart parsing
   * (Israeli numeric, Hebrew month names, Hebrew-calendar dates,
   * relative phrases), timeline scrubber math, nearest-entry lookup,
   * quick chips and an LRU for visited entries. */

  var GREG_MONTHS_HE = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני',
    'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
  // Common spellings/variants -> month index (0-based).
  var GREG_MONTH_ALIASES = {
    'ינואר': 0, 'פברואר': 1, 'מרץ': 2, 'מרס': 2, 'אפריל': 3, 'מאי': 4,
    'יוני': 5, 'יולי': 6, 'אוגוסט': 7, 'ספטמבר': 8, 'אוקטובר': 9,
    'נובמבר': 10, 'דצמבר': 11,
  };
  var HEBREW_MONTH_ALIASES = {
    'תשרי': 'תשרי', 'חשוון': 'חשוון', 'חשון': 'חשוון', 'מרחשוון': 'חשוון',
    'כסלו': 'כסלו', 'כסליו': 'כסלו', 'טבת': 'טבת', 'שבט': 'שבט',
    'אדר': 'אדר', 'אדר א': 'אדר א׳', 'אדר ב': 'אדר ב׳',
    'אדר ראשון': 'אדר א׳', 'אדר שני': 'אדר ב׳',
    'ניסן': 'ניסן', 'אייר': 'אייר', 'סיוון': 'סיוון', 'סיון': 'סיוון',
    'תמוז': 'תמוז', 'אב': 'אב', 'אלול': 'אלול',
  };

  function validISO(y, m, d) {
    if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    var date = new Date(y, m - 1, d, 12);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 ||
        date.getDate() !== d) return null;
    return toISODate(date);
  }

  /** Add months keeping the day, clamped to the target month's length. */
  function addMonthsClamped(iso, n) {
    var d = parseISODate(iso);
    var day = d.getDate();
    var target = new Date(d.getFullYear(), d.getMonth() + n, 1, 12);
    var last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(day, last));
    return toISODate(target);
  }

  /** Hebrew numeral (gematria) -> number, e.g. ט׳->9, כ״ד->24, תשפ״ז->787.
   *  Returns null for non-numeral text. Final letters count as regular. */
  function parseHebrewNumeral(text) {
    if (!text) return null;
    var clean = String(text).replace(/[׳״'"`]/g, '').trim();
    if (!clean || /[^א-ת]/.test(clean)) return null;
    var values = { 'א': 1, 'ב': 2, 'ג': 3, 'ד': 4, 'ה': 5, 'ו': 6, 'ז': 7,
      'ח': 8, 'ט': 9, 'י': 10, 'כ': 20, 'ך': 20, 'ל': 30, 'מ': 40, 'ם': 40,
      'נ': 50, 'ן': 50, 'ס': 60, 'ע': 70, 'פ': 80, 'ף': 80, 'צ': 90,
      'ץ': 90, 'ק': 100, 'ר': 200, 'ש': 300, 'ת': 400 };
    var total = 0;
    for (var i = 0; i < clean.length; i++) {
      var v = values[clean[i]];
      if (v == null) return null;
      total += v;
    }
    return total || null;
  }

  function hebrewMonthMatches(actual, wanted) {
    if (actual === wanted) return true;
    // Unspecified "אדר" in a leap year: either Adar counts (the most
    // recent one wins in a backwards search, i.e. Adar II first).
    if (wanted === 'אדר' && (actual === 'אדר א׳' || actual === 'אדר ב׳')) {
      return true;
    }
    return false;
  }

  /**
   * Hebrew-calendar date -> ISO, by reverse search through Intl.
   * With a year: scan the Gregorian year the Hebrew year mostly falls in.
   * Without: most recent occurrence on/before today (jumping into the
   * past is the point — "ט׳ בשבט" means the last 9 Shevat).
   */
  function hebrewToISO(day, monthName, hebrewYear, today) {
    var i, iso, h;
    if (hebrewYear) {
      var start = (hebrewYear - 3761) + '-09-01';
      for (i = 0; i < 420; i++) {
        iso = addDays(start, i);
        h = hebrewDate(iso);
        if (h.year === hebrewYear && h.day === day &&
            hebrewMonthMatches(h.month, monthName)) return iso;
      }
      return null;
    }
    for (i = 0; i < 420; i++) {
      iso = addDays(today, -i);
      h = hebrewDate(iso);
      if (h.day === day && hebrewMonthMatches(h.month, monthName)) return iso;
    }
    return null;
  }

  /**
   * Parse free text into a journal date. Returns {date, kind} or null.
   * Accepts: 3/2/24, 3.2.2024, 3-2-24, 2024-02-03, 3/2 (this year),
   * "3 בפברואר 2024", "ט׳ בשבט", "ט' שבט תשפ״ז", "9 שבט 5787",
   * "היום/אתמול/מחר", "לפני שנה/חודש/שבוע", "לפני 100 ימים",
   * "לפני 3 שבועות", "בעוד שבוע"…
   */
  function parseJumpDate(input, today) {
    today = today || todayISO();
    if (!input) return null;
    var s = String(input).trim().replace(/\s+/g, ' ');
    if (!s) return null;
    var m, iso;

    // Relative words.
    if (s === 'היום') return { date: today, kind: 'relative' };
    if (s === 'אתמול') return { date: addDays(today, -1), kind: 'relative' };
    if (s === 'מחר') return { date: addDays(today, 1), kind: 'relative' };
    m = s.match(/^(לפני|בעוד)\s+(?:(\d+)\s+)?(יום|יומיים|ימים|שבוע|שבועיים|שבועות|חודש|חודשיים|חודשים|שנה|שנתיים|שנים)$/);
    if (m) {
      var sign = m[1] === 'לפני' ? -1 : 1;
      var n = m[2] ? Number(m[2])
        : (m[3] === 'יומיים' || m[3] === 'שבועיים' ||
           m[3] === 'חודשיים' || m[3] === 'שנתיים') ? 2 : 1;
      if (/^יום|יומיים|ימים$/.test(m[3])) {
        return { date: addDays(today, sign * n), kind: 'relative' };
      }
      if (/^שבוע/.test(m[3])) {
        return { date: addDays(today, sign * n * 7), kind: 'relative' };
      }
      if (/^חודש/.test(m[3])) {
        return { date: addMonthsClamped(today, sign * n), kind: 'relative' };
      }
      return { date: addMonthsClamped(today, sign * n * 12), kind: 'relative' };
    }

    // ISO yyyy-mm-dd.
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) {
      iso = validISO(+m[1], +m[2], +m[3]);
      return iso ? { date: iso, kind: 'numeric' } : null;
    }
    // Israeli d/m/y, d.m.y, d-m-y (2-digit year -> 20xx), or d/m.
    m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2,4}))?$/);
    if (m) {
      var year = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3])
        : parseISODate(today).getFullYear();
      iso = validISO(year, +m[2], +m[1]);
      return iso ? { date: iso, kind: 'numeric' } : null;
    }
    // "3 בפברואר 2024" / "3 פברואר" / "3 בפברואר 24".
    m = s.match(/^(\d{1,2})\s+ב?([א-ת]+)(?:\s+(\d{2,4}))?$/);
    if (m && GREG_MONTH_ALIASES[m[2]] != null) {
      var gy = m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3])
        : parseISODate(today).getFullYear();
      iso = validISO(gy, GREG_MONTH_ALIASES[m[2]] + 1, +m[1]);
      return iso ? { date: iso, kind: 'named' } : null;
    }
    // Hebrew-calendar: "ט׳ בשבט", "ט' שבט תשפ״ז", "9 שבט 5787",
    // "כ״ד באדר א׳ תשפ״ד". Day may be digits or gematria.
    m = s.match(/^(\d{1,2}|[א-ת][א-ת׳״'"]*)\s+ב?(.+?)(?:\s+(\d{4}|[א-ת][א-ת׳״'"]*))?$/);
    if (m) {
      var monthName = HEBREW_MONTH_ALIASES[m[2].replace(/[׳״'"]/g, '')] ||
        HEBREW_MONTH_ALIASES[m[2]];
      if (monthName) {
        var day = /^\d+$/.test(m[1]) ? +m[1] : parseHebrewNumeral(m[1]);
        var hyear = null;
        if (m[3]) {
          hyear = /^\d+$/.test(m[3]) ? +m[3]
            : 5000 + (parseHebrewNumeral(m[3]) || 0);
          if (hyear < 5000 || hyear > 6000) hyear = null;
        }
        if (day >= 1 && day <= 30) {
          iso = hebrewToISO(day, monthName, hyear, today);
          if (iso) return { date: iso, kind: 'hebrew' };
        }
      }
    }
    return null;
  }

  /** Nearest entry dates around iso from a sorted (or any) date list. */
  function nearestEntryDates(dates, iso) {
    var sorted = (dates || []).slice().sort();
    var before = null, after = null, exact = false;
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i] === iso) exact = true;
      else if (sorted[i] < iso) before = sorted[i];
      else if (!after) after = sorted[i];
    }
    return { before: before, after: after, exact: exact,
             first: sorted[0] || null, last: sorted[sorted.length - 1] || null };
  }

  function prevAnniversary(iso) {
    for (var i = 1; i <= 40; i++) {
      var date = addDays(iso, -i);
      var info = anniversaryInfo(date);
      if (info) {
        return { date: date, count: info.count, daysAgo: i, hebrew: info.hebrew };
      }
    }
    return null;
  }

  /**
   * Timeline scrubber model over [start, end]: position <-> date,
   * year/month ticks, anniversary hearts, per-month entry density.
   * entries: index entries object (date -> summary) or array of dates.
   */
  function timelineModel(entries, today) {
    var dates = Array.isArray(entries) ? entries.slice()
      : Object.keys(entries || {});
    dates.sort();
    var journalStart = '2023-12-02'; // first Waffle entry
    var start = dates.length && dates[0] < journalStart
      ? dates[0] : journalStart;
    var end = today || todayISO();
    if (dates.length && dates[dates.length - 1] > end) {
      end = dates[dates.length - 1];
    }
    if (end < start) end = start;
    var totalDays = diffDays(start, end);
    var density = {}; // 'YYYY-MM' -> count
    dates.forEach(function (d) {
      var key = d.slice(0, 7);
      density[key] = (density[key] || 0) + 1;
    });
    var maxDensity = 1;
    Object.keys(density).forEach(function (k) {
      if (density[k] > maxDensity) maxDensity = density[k];
    });
    var hearts = [];
    var cursor = nextAnniversary(start);
    var guard = 0;
    while (cursor && cursor.date <= end && guard++ < 600) {
      hearts.push({ date: cursor.date, count: cursor.count });
      cursor = nextAnniversary(addDays(cursor.date, 1));
    }
    return {
      start: start, end: end, totalDays: totalDays,
      density: density, maxDensity: maxDensity, hearts: hearts,
      entryCount: dates.length,
      firstEntry: dates[0] || null,
    };
  }

  function timelineFraction(model, iso) {
    if (!model.totalDays) return 0;
    var f = diffDays(model.start, iso) / model.totalDays;
    return Math.max(0, Math.min(1, f));
  }

  function timelineDateAt(model, fraction) {
    var f = Math.max(0, Math.min(1, fraction || 0));
    return addDays(model.start, Math.round(f * model.totalDays));
  }

  /** Year ticks for the scrubber: [{date, year, fraction}]. */
  function timelineYearTicks(model) {
    var ticks = [];
    var y0 = parseISODate(model.start).getFullYear();
    var y1 = parseISODate(model.end).getFullYear();
    for (var y = y0; y <= y1; y++) {
      var iso = y + '-01-01';
      if (iso < model.start) iso = model.start;
      ticks.push({ date: iso, year: y, fraction: timelineFraction(model, iso) });
    }
    return ticks;
  }

  /** Tiny LRU (visited-entry memory cache). get() refreshes recency. */
  function createLruCache(limit) {
    var map = new Map();
    return {
      get: function (key) {
        if (!map.has(key)) return undefined;
        var v = map.get(key);
        map.delete(key);
        map.set(key, v);
        return v;
      },
      set: function (key, value) {
        if (map.has(key)) map.delete(key);
        map.set(key, value);
        while (map.size > limit) {
          map.delete(map.keys().next().value);
        }
      },
      has: function (key) { return map.has(key); },
      delete: function (key) { map.delete(key); },
      keys: function () { return Array.from(map.keys()); },
      size: function () { return map.size; },
    };
  }

  /**
   * Which locally-cached entry dates to prune from localStorage:
   * oldest-visited first, never keepDates (open day, dirty days).
   * meta: {date: lastVisitedTs}. Returns dates to delete.
   */
  function planEntryCachePrune(meta, keepDates, limit) {
    var keep = new Set(keepDates || []);
    var dates = Object.keys(meta || {});
    if (dates.length <= limit) return [];
    var sorted = dates.slice().sort(function (a, b) {
      return (meta[a] || 0) - (meta[b] || 0);
    });
    var out = [];
    var remaining = dates.length;
    for (var i = 0; i < sorted.length && remaining > limit; i++) {
      if (keep.has(sorted[i])) continue;
      out.push(sorted[i]);
      remaining--;
    }
    return out;
  }

  /** Day-swipe decision (RTL): swipe left = next day (like turning a
   *  Hebrew page, same as Ctrl+Shift+←), swipe right = previous.
   *  Returns +1 / -1 / 0. */
  function swipeDayDelta(dx, dy, durationMs) {
    if (Math.abs(dx) < 64) return 0;
    if (Math.abs(dy) > 56 || Math.abs(dy) > Math.abs(dx) * 0.7) return 0;
    if (durationMs != null && durationMs > 700) return 0;
    return dx < 0 ? 1 : -1;
  }


  /* ---------------- lightbox gestures ---------------- */

  /** Axis lock for a lightbox drag: once the finger has moved past
   *  the slop, commit to the dominant axis so a mostly-vertical
   *  drag dismisses and a mostly-horizontal one navigates, without
   *  diagonal wobble flipping mid-gesture. Returns 'x' | 'y' | null. */
  function lightboxAxisLock(dx, dy, slop) {
    var s = slop == null ? 10 : slop;
    var ax = Math.abs(dx), ay = Math.abs(dy);
    if (Math.max(ax, ay) < s) return null;
    return ay >= ax ? 'y' : 'x';
  }

  /** Follow-finger visuals for a vertical dismiss drag: the photo
   *  tracks the finger 1:1, shrinks a touch, and the backdrop fades
   *  in proportion to how far it has travelled. */
  function lightboxDragVisual(dy, viewportH) {
    var h = Math.max(1, viewportH || 800);
    var frac = Math.min(1, Math.abs(dy) / (h * 0.6));
    return {
      translateY: dy,
      scale: 1 - Math.min(0.12, (Math.abs(dy) / h) * 0.18),
      backdropAlpha: 0.97 * (1 - 0.78 * frac),
      chromeAlpha: 1 - frac,
    };
  }

  /** On release: close if dragged past the distance threshold, or
   *  flicked fast enough in the drag direction. A strong flick back
   *  toward centre cancels even a long drag. velocityY is px/ms. */
  function lightboxDismissDecision(dy, velocityY, viewportH) {
    var h = Math.max(1, viewportH || 800);
    var threshold = Math.min(140, h * 0.22);
    var dir = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    if (!dir) return { close: false, direction: 0, threshold: threshold };
    var v = velocityY || 0;
    if (v * dir < -0.45) {
      return { close: false, direction: dir, threshold: threshold };
    }
    var close = Math.abs(dy) >= threshold ||
      (Math.abs(dy) >= 24 && v * dir >= 0.55);
    return { close: close, direction: dir, threshold: threshold };
  }

  /** Horizontal release: navigate on distance or a quick flick. */
  function lightboxNavDecision(dx, velocityX) {
    var dir = dx < 0 ? 1 : dx > 0 ? -1 : 0; // swipe left = next (RTL page turn)
    if (!dir) return 0;
    var v = velocityX || 0;
    if (Math.abs(dx) >= 64) return dir;
    if (Math.abs(dx) >= 24 && v * (dx > 0 ? 1 : -1) >= 0.5) return dir;
    return 0;
  }

  function clampLightboxScale(scale) {
    return Math.min(4, Math.max(1, scale || 1));
  }

  /** Pinch: scale follows the finger-distance ratio, clamped 1–4. */
  function pinchScale(startScale, startDistance, distance) {
    if (!startDistance || startDistance <= 0) return clampLightboxScale(startScale);
    return clampLightboxScale((startScale || 1) * (distance / startDistance));
  }

  /** Double-tap toggles between fit and a comfortable zoom. */
  function doubleTapZoomScale(scale) {
    return (scale || 1) > 1.05 ? 1 : 2.5;
  }

  /** Keep a zoomed photo's pan within its overflow so it can never
   *  be dragged off-screen and lost. imgW/imgH are the fitted
   *  (scale=1) display size. */
  function clampLightboxPan(pan, scale, imgW, imgH, viewW, viewH) {
    var s = clampLightboxScale(scale);
    var maxX = Math.max(0, ((imgW || 0) * s - (viewW || 0)) / 2);
    var maxY = Math.max(0, ((imgH || 0) * s - (viewH || 0)) / 2);
    return {
      x: Math.min(maxX, Math.max(-maxX, (pan && pan.x) || 0)) + 0,
      y: Math.min(maxY, Math.max(-maxY, (pan && pan.y) || 0)) + 0,
    };
  }

  /* ---------------- calendar month swipe ---------------- */

  /** Axis lock for calendar drags: horizontal flips months, vertical
   *  keeps scrolling the page. Same slop rule as the lightbox, but a
   *  tie goes horizontal here (the calendar is a horizontal pager). */
  function calendarAxisLock(dx, dy, slop) {
    var s = slop == null ? 10 : slop;
    var ax = Math.abs(dx), ay = Math.abs(dy);
    if (Math.max(ax, ay) < s) return null;
    return ax >= ay ? 'x' : 'y';
  }

  /** Months to flip on calendar swipe release (RTL: swipe left =
   *  next months, swipe right = previous). A slow deliberate drag
   *  past ~22% of the width flips exactly one month; a fast fling
   *  carries momentum — velocity maps to several months (capped at
   *  12, one year per fling), like iOS date scrubbing. A strong
   *  flick back toward centre cancels. velocityX is px/ms. */
  function calendarSwipeMonths(dx, velocityX, width) {
    var w = Math.max(1, width || 390);
    var dir = dx < 0 ? 1 : dx > 0 ? -1 : 0;
    if (!dir) return 0;
    var v = velocityX || 0;
    var speed = v * (dx > 0 ? 1 : -1); // + = moving with the drag
    if (speed < -0.45) return 0; // flicked back: cancel
    var dist = Math.abs(dx);
    var committed = dist >= Math.min(90, w * 0.22) ||
      (dist >= 24 && speed >= 0.35);
    if (!committed) return 0;
    if (speed < 0.5) return dir; // slow swipe: one month
    var extra = Math.floor((speed - 0.5) / 0.4) + 1;
    // A long fast drag across most of the screen adds a bit more.
    if (dist > w * 0.7) extra += 1;
    return dir * Math.min(12, 1 + extra);
  }

  /** Wheel/trackpad accumulation -> whole months. Fast scrolling
   *  (large accumulated delta in one burst) flips several months.
   *  Returns {months, remainder} so the caller keeps the leftover. */
  function calendarWheelMonths(accumulated) {
    var step = 120; // px of wheel travel per month
    var months = Math.trunc((accumulated || 0) / step);
    months = Math.max(-12, Math.min(12, months));
    return { months: months, remainder: (accumulated || 0) - months * step };
  }

  /** 'YYYY-MM' shifted by delta months. */
  function shiftMonthStr(monthStr, delta) {
    var parts = String(monthStr).split('-').map(Number);
    var d = new Date(parts[0], parts[1] - 1 + (delta || 0), 1);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1);
  }

  /** Anniversary label with the real count: '41 חודשים יחד ❤️'. */
  function anniversaryLabel(count) {
    return count + ' חודשים יחד ❤️';
  }

  /** The anniversary celebrated inside a Gregorian month, if any:
   *  {date, count, label}. (A short February can occasionally contain
   *  no Hebrew 9th at all — then null, and callers fall back to the
   *  next anniversary.) */
  function anniversaryInMonth(year, month) {
    var days = new Date(year, month, 0).getDate();
    for (var d = 1; d <= days; d++) {
      var iso = year + '-' + pad(month) + '-' + pad(d);
      var info = anniversaryInfo(iso);
      if (info) {
        return { date: iso, count: info.count,
                 label: anniversaryLabel(info.count) };
      }
    }
    return null;
  }

  /* ---------------- streak dashboard statistics ----------------
   * Zak: "תשפר את הדף של רצף. שיהיה בו יותר תוכן... סטטיסטיקות...
   * שיהיה מספק לראות את זה". Everything here is computed on-device
   * from index.json summaries + search-index.json docs — no extra
   * Drive fetches. Words come from search docs (coverage reported so
   * the UI can be honest while the index is still backfilling);
   * per-author words/media are exact when the doc carries
   * authorStats, otherwise split evenly between the day's authors
   * and flagged as estimated. */

  /** Next streak milestone after `current`:
   *  {target, remaining, previous, progress 0..1} or null past the top. */
  function nextStreakMilestone(current) {
    current = Math.max(0, current || 0);
    var previous = 0;
    for (var i = 0; i < STREAK_MILESTONES.length; i++) {
      var m = STREAK_MILESTONES[i];
      if (current < m) {
        return {
          target: m, remaining: m - current, previous: previous,
          progress: previous === m ? 1
            : (current - previous) / (m - previous),
        };
      }
      previous = m;
    }
    return null;
  }

  /** Activity score of one day, for heatmap intensity. */
  function dayActivityScore(summary, doc) {
    if (!summary && !doc) return 0;
    var words = doc && !doc.deleted ? countWords(doc.text) : 0;
    var photos = summary ? (summary.photoCount || 0)
      : (doc ? (doc.photoCount || 0) : 0);
    var videos = summary ? (summary.videoCount || 0)
      : (doc ? (doc.videoCount || 0) : 0);
    var audio = summary ? (summary.audioCount || 0)
      : (doc ? (doc.audioCount || 0) : 0);
    return words + photos * 40 + videos * 90 + audio * 60;
  }

  /** Heatmap intensity 0 (no entry) .. 4 (a rich day). */
  function heatLevel(summary, doc) {
    if (!summary) return 0;
    var score = dayActivityScore(summary, doc);
    if (score < 60) return 1;
    if (score < 160) return 2;
    if (score < 320) return 3;
    return 4;
  }

  /**
   * GitHub-style contribution model for one Gregorian year: columns
   * are weeks (Sunday..Saturday rows), chronological left-to-right.
   * Returns {year, weeks: [[cell x7], ...], monthLabels:
   * [{week, month}], daysWritten, maxScore}. A cell is
   * {date, inYear, future, level, score, photos, words, frozen,
   * anniversary} — anniversary carries the months-together count
   * when the day is a Hebrew 9th.
   */
  function heatmapModel(index, searchIndex, year, today) {
    var entries = (index && index.entries) || {};
    var freezes = new Set((index && index.meta &&
      index.meta.freezes) || []);
    var docs = (searchIndex && searchIndex.entries) || {};
    today = today || todayISO();
    var jan1 = year + '-01-01';
    var start = addDays(jan1, -parseISODate(jan1).getDay()); // Sunday
    var dec31 = year + '-12-31';
    var end = addDays(dec31, 6 - parseISODate(dec31).getDay());
    var weeks = [], monthLabels = [], daysWritten = 0, maxScore = 0;
    var seenMonth = -1;
    for (var w = start; w <= end; w = addDays(w, 7)) {
      var col = [];
      for (var r = 0; r < 7; r++) {
        var iso = addDays(w, r);
        var inYear = iso.slice(0, 4) === String(year);
        var summary = entries[iso] || null;
        var doc = docs[iso] && !docs[iso].deleted ? docs[iso] : null;
        var score = dayActivityScore(summary, doc);
        if (inYear && summary) {
          daysWritten++;
          if (score > maxScore) maxScore = score;
        }
        var ann = inYear ? anniversaryInfo(iso) : null;
        col.push({
          date: iso, inYear: inYear, future: iso > today,
          level: inYear ? heatLevel(summary, doc) : 0,
          score: score,
          photos: summary ? (summary.photoCount || 0) : 0,
          words: doc ? countWords(doc.text) : 0,
          frozen: freezes.has(iso),
          anniversary: ann ? ann.count : null,
        });
        if (inYear) {
          var month = Number(iso.slice(5, 7)) - 1;
          if (month !== seenMonth) {
            seenMonth = month;
            // Label the first column that contains the month's start
            // area (GitHub puts the label above that column).
            if (Number(iso.slice(8, 10)) <= 7) {
              monthLabels.push({ week: weeks.length, month: month });
            }
          }
        }
      }
      weeks.push(col);
    }
    return { year: year, weeks: weeks, monthLabels: monthLabels,
      daysWritten: daysWritten, maxScore: maxScore };
  }

  /**
   * The whole dashboard in one pure computation.
   * index: index.json ({entries, meta:{freezes, longestStreakSeed}});
   * searchIndex: search-index.json; today: ISO date.
   */
  function journalStats(index, searchIndex, today) {
    today = today || todayISO();
    var entries = (index && index.entries) || {};
    var meta = (index && index.meta) || {};
    var freezes = (meta.freezes || []).filter(function (d) {
      return d <= today;
    });
    var docs = (searchIndex && searchIndex.entries) || {};
    var dates = Object.keys(entries).filter(function (d) {
      return d <= today;
    }).sort();
    var streak = computeStreak(dates, freezes, today,
      meta.longestStreakSeed || 0);

    var first = dates.length ? dates[0] : null;
    var last = dates.length ? dates[dates.length - 1] : null;
    var spanDays = first ? diffDays(first, today) + 1 : 0;
    var covered = new Set(dates.concat(freezes));

    // Longest/current run ranges (entry+freeze covered days).
    var longestRun = { length: 0, start: null, end: null };
    var runStart = null, runLen = 0, prev = null;
    Array.from(covered).sort().forEach(function (d) {
      if (prev && diffDays(prev, d) === 1) runLen++;
      else { runStart = d; runLen = 1; }
      if (runLen > longestRun.length) {
        longestRun = { length: runLen, start: runStart, end: d };
      }
      prev = d;
    });
    var currentStart = streak.current > 0
      ? addDays(covered.has(today) ? today : addDays(today, -1),
          -(streak.current - 1))
      : null;

    var totals = { photos: 0, videos: 0, audio: 0, reactions: 0 };
    var reactionsByEmoji = {};
    var bothRead = 0, bothWrote = 0;
    var byYearMap = {}, byMonthMap = {};
    var weekday = [];
    for (var wi = 0; wi < 7; wi++) {
      weekday.push({ day: wi, days: 0, photos: 0, words: 0, score: 0 });
    }
    var authors = {};
    function authorSlot(a) {
      if (!authors[a]) {
        authors[a] = { author: a, days: 0, words: 0, photos: 0,
          videos: 0, audio: 0, exactDays: 0, estimatedDays: 0 };
      }
      return authors[a];
    }
    var wordsTotal = 0, indexedDays = 0;
    var longestEntry = null;   // {date, words}
    var mostPhotos = null;     // {date, photos}
    var richestDay = null;     // {date, score}

    dates.forEach(function (date) {
      var s = entries[date] || {};
      var doc = docs[date] && !docs[date].deleted ? docs[date] : null;
      var words = doc ? countWords(doc.text) : 0;
      if (doc) { indexedDays++; wordsTotal += words; }
      var photos = s.photoCount || 0, videos = s.videoCount || 0;
      var audio = s.audioCount || 0;
      totals.photos += photos;
      totals.videos += videos;
      totals.audio += audio;
      Object.keys(s.reactions || {}).forEach(function (a) {
        var e = s.reactions[a];
        if (!e) return;
        totals.reactions++;
        reactionsByEmoji[e] = (reactionsByEmoji[e] || 0) + 1;
      });
      if ((s.readBy || []).length >= 2) bothRead++;
      var dayAuthors = (s.authors || []).filter(Boolean);
      if (dayAuthors.length >= 2) bothWrote++;
      if (!mostPhotos || photos > mostPhotos.photos) {
        mostPhotos = { date: date, photos: photos };
      }
      if (doc && (!longestEntry || words > longestEntry.words)) {
        longestEntry = { date: date, words: words };
      }
      var score = dayActivityScore(s, doc);
      if (!richestDay || score > richestDay.score) {
        richestDay = { date: date, score: score };
      }

      var year = date.slice(0, 4), month = date.slice(0, 7);
      var y = byYearMap[year] || (byYearMap[year] =
        { year: Number(year), days: 0, photos: 0, words: 0 });
      y.days++; y.photos += photos; y.words += words;
      var m = byMonthMap[month] || (byMonthMap[month] =
        { month: month, days: 0, photos: 0, words: 0, score: 0 });
      m.days++; m.photos += photos; m.words += words; m.score += score;

      var wd = weekday[parseISODate(date).getDay()];
      wd.days++; wd.photos += photos; wd.words += words; wd.score += score;

      // Per-author: exact from authorStats when present, else an
      // even split between the day's authors (flagged estimated).
      var exact = doc ? sanitizeAuthorStats(doc.authorStats) : null;
      dayAuthors.forEach(function (a) { authorSlot(a).days++; });
      if (exact) {
        Object.keys(exact).forEach(function (a) {
          var slot = authorSlot(a), v = exact[a];
          slot.words += v.words; slot.photos += v.photos;
          slot.videos += v.videos; slot.audio += v.audio;
          slot.exactDays++;
        });
      } else if (dayAuthors.length) {
        var share = 1 / dayAuthors.length;
        dayAuthors.forEach(function (a) {
          var slot = authorSlot(a);
          slot.words += words * share;
          slot.photos += photos * share;
          slot.videos += videos * share;
          slot.audio += audio * share;
          slot.estimatedDays++;
        });
      }
    });
    Object.keys(authors).forEach(function (a) {
      var s = authors[a];
      s.words = Math.round(s.words);
      s.photos = Math.round(s.photos);
      s.videos = Math.round(s.videos);
      s.audio = Math.round(s.audio);
    });

    var byYear = Object.keys(byYearMap).sort().map(function (k) {
      return byYearMap[k];
    });
    var months = Object.keys(byMonthMap).sort().map(function (k) {
      return byMonthMap[k];
    });
    var bestMonth = months.slice().sort(function (a, b) {
      return b.days - a.days || b.score - a.score;
    })[0] || null;
    weekday.forEach(function (wd) {
      wd.avgWords = wd.days ? wd.words / wd.days : 0;
      wd.avgPhotos = wd.days ? wd.photos / wd.days : 0;
      wd.avgScore = wd.days ? wd.score / wd.days : 0;
    });
    var bestWeekday = weekday.slice().sort(function (a, b) {
      return b.avgScore - a.avgScore;
    })[0];

    // Anniversaries (Hebrew 9ths) since the journal began: how many
    // passed, and on how many an entry was written.
    var annPassed = 0, annWritten = 0, annLatest = null;
    if (first) {
      var cursor = nextAnniversary(first);
      var guard = 0;
      while (cursor && cursor.date <= today && guard++ < 600) {
        annPassed++;
        if (entries[cursor.date]) annWritten++;
        annLatest = { date: cursor.date, count: cursor.count };
        cursor = nextAnniversary(addDays(cursor.date, 1));
      }
    }

    // Ordinal day records: the 1st/100th/500th/1000th written day…
    var ordinalRecords = [1, 100, 500, 1000, 1500]
      .filter(function (n) { return dates.length >= n; })
      .map(function (n) { return { n: n, date: dates[n - 1] }; });

    return {
      today: today,
      first: first, last: last,
      totalDays: dates.length,
      spanDays: spanDays,
      percentWritten: spanDays
        ? Math.round((dates.length / spanDays) * 1000) / 10 : 0,
      missedDays: Math.max(0, spanDays - covered.size),
      freezesUsed: freezes.length,
      streak: streak,
      currentStreakStart: currentStart,
      longestRun: longestRun,
      nextMilestone: nextStreakMilestone(streak.current),
      totals: totals,
      reactionsByEmoji: reactionsByEmoji,
      bothRead: bothRead, bothWrote: bothWrote,
      words: {
        total: wordsTotal,
        indexedDays: indexedDays,
        coverage: dates.length
          ? Math.round((indexedDays / dates.length) * 100) : 100,
        avgPerDay: indexedDays
          ? Math.round((wordsTotal / indexedDays) * 10) / 10 : 0,
        // Reading-time flavour: ~180 Hebrew words/minute aloud.
        readingMinutes: Math.round(wordsTotal / 180),
      },
      authors: authors,
      byYear: byYear,
      months: months,
      bestMonth: bestMonth,
      weekday: weekday,
      bestWeekday: bestWeekday,
      records: {
        mostPhotos: mostPhotos,
        longestEntry: longestEntry,
        richestDay: richestDay,
        ordinal: ordinalRecords,
      },
      anniversaries: {
        passed: annPassed, written: annWritten, latest: annLatest,
        monthsTogether: monthsTogether(today),
        next: nextAnniversary(today),
      },
      memories: onThisDay(entries, today),
      years: byYear.map(function (y) { return y.year; }),
    };
  }


  /* ---------------- thumbnail cache policy ----------------
   * Zak: "למה כל פעם התמונות הקטנות נטענות מחדש?" Thumbnails were
   * full-size originals re-downloaded every session (in-memory cache
   * only). Now: downscaled thumbs persist in IndexedDB on-device,
   * keyed by Drive fileId + size bucket, LRU-evicted under a byte
   * cap. Pure policy here; IndexedDB plumbing in app.js. */

  var THUMB_SIZES = [320, 720]; // calendar/feed covers, entry grid

  /** Smallest bucket that covers the requested display size. */
  function thumbSizeBucket(px) {
    var want = Math.max(1, Number(px) || THUMB_SIZES[0]);
    for (var i = 0; i < THUMB_SIZES.length; i++) {
      if (want <= THUMB_SIZES[i]) return THUMB_SIZES[i];
    }
    return THUMB_SIZES[THUMB_SIZES.length - 1];
  }

  function thumbCacheKey(fileId, px) {
    return String(fileId || '') + '@' + thumbSizeBucket(px);
  }

  /**
   * Which cached thumbs to evict so total <= capBytes and count <=
   * capCount, least-recently-used first. records: [{key, size,
   * lastAccess}]. The just-written key (keepKey) is never evicted.
   */
  function planThumbEviction(records, capBytes, capCount, keepKey) {
    var sorted = (records || []).slice().sort(function (a, b) {
      return (a.lastAccess || 0) - (b.lastAccess || 0);
    });
    var total = sorted.reduce(function (n, r) {
      return n + (Number(r.size) || 0);
    }, 0);
    var count = sorted.length, evict = [];
    for (var i = 0; i < sorted.length; i++) {
      if (total <= capBytes && count <= capCount) break;
      var r = sorted[i];
      if (r.key === keepKey) continue;
      evict.push(r.key);
      total -= Number(r.size) || 0;
      count--;
    }
    return evict;
  }

  /* ---------------- calendar pager physics ----------------
   * Smoothness pass (Zak: "הדפדוף בלוח השנה לא חלק מספיק"): the
   * fling is one continuous rAF animation over a virtual strip of
   * months with easeOutQuint deceleration — no per-month DOM rebuild,
   * no setTimeout stepping. Pure math here, DOM in app.js. */

  function easeOutQuint(t) {
    t = Math.max(0, Math.min(1, t));
    return 1 - Math.pow(1 - t, 5);
  }

  /** Fling duration: one month is snappy, a year-flip glides. */
  function calendarFlingDuration(months) {
    var n = Math.abs(months || 0);
    if (n <= 1) return 300;
    return Math.min(950, 300 + n * 85);
  }

  /**
   * Track offset (px, relative to centered current month) at time t
   * of a fling: from startPx to -dir*months*width, decelerating.
   * dir +1 = next months (track moves left, offset negative).
   */
  function calendarFlingOffset(startPx, dir, months, width, t) {
    var target = -dir * Math.abs(months) * width;
    return startPx + (target - startPx) * easeOutQuint(t);
  }

  /** Which month index (relative) is centered at a track offset. */
  function calendarCenteredDelta(offsetPx, width) {
    if (!width) return 0;
    return Math.round(-offsetPx / width) + 0; // +0 normalizes -0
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
    caretFlagLabel: caretFlagLabel, typingLabel: typingLabel,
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
    searchTokens: searchTokens, stemToken: stemToken,
    editDistance: editDistance, tokenMatchScore: tokenMatchScore,
    escapeHtml: escapeHtml, SEARCH_TOPICS: SEARCH_TOPICS,
    emptySearchIndex: emptySearchIndex,
    searchDocFromEntry: searchDocFromEntry,
    sanitizeSearchIndex: sanitizeSearchIndex,
    applyEntryToSearchIndex: applyEntryToSearchIndex,
    mergeSearchIndex: mergeSearchIndex,
    planSearchBackfill: planSearchBackfill,
    parseSmartQuery: parseSmartQuery,
    expandSearchToken: expandSearchToken,
    makeSearchSnippet: makeSearchSnippet,
    smartSearch: smartSearch,
    STREAK_MILESTONES: STREAK_MILESTONES, streakMilestone: streakMilestone,
    formatAudioDuration: formatAudioDuration,
    caretFlagPlacement: caretFlagPlacement, pickCaretRect: pickCaretRect,
    locateTextOffset: locateTextOffset, titleCaretLeft: titleCaretLeft,
    caretOverlayPosition: caretOverlayPosition,
    parseDurationMs: parseDurationMs, parsePickerSession: parsePickerSession,
    parsePickerMediaItems: parsePickerMediaItems,
    pickerDownloadUrl: pickerDownloadUrl,
    pickerDownloadUrls: pickerDownloadUrls,
    isValidPickerUri: isValidPickerUri,
    isValidPickerBaseUrl: isValidPickerBaseUrl,
    isPhotosApiNotEnabled: isPhotosApiNotEnabled,
    parseGoogleApiError: parseGoogleApiError,
    classifyPickerError: classifyPickerError,
    normalizePickerPending: normalizePickerPending,
    createGooglePhotosPicker: createGooglePhotosPicker,
    KIDS: KIDS, kidAge: kidAge, kidsAges: kidsAges,
    kidsAgeLine: kidsAgeLine, kidMilestones: kidMilestones,
    nextBirthday: nextBirthday,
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
    parseJumpDate: parseJumpDate, parseHebrewNumeral: parseHebrewNumeral,
    hebrewToISO: hebrewToISO, addMonthsClamped: addMonthsClamped,
    nearestEntryDates: nearestEntryDates,
    prevAnniversary: prevAnniversary,
    timelineModel: timelineModel, timelineFraction: timelineFraction,
    timelineDateAt: timelineDateAt, timelineYearTicks: timelineYearTicks,
    createLruCache: createLruCache,
    planEntryCachePrune: planEntryCachePrune,
    swipeDayDelta: swipeDayDelta,
    lightboxAxisLock: lightboxAxisLock,
    lightboxDragVisual: lightboxDragVisual,
    lightboxDismissDecision: lightboxDismissDecision,
    lightboxNavDecision: lightboxNavDecision,
    clampLightboxScale: clampLightboxScale,
    pinchScale: pinchScale,
    doubleTapZoomScale: doubleTapZoomScale,
    clampLightboxPan: clampLightboxPan,
    calendarAxisLock: calendarAxisLock,
    calendarSwipeMonths: calendarSwipeMonths,
    calendarWheelMonths: calendarWheelMonths,
    shiftMonthStr: shiftMonthStr,
    anniversaryLabel: anniversaryLabel,
    anniversaryInMonth: anniversaryInMonth,
    countWords: countWords,
    authorStatsFromEntry: authorStatsFromEntry,
    nextStreakMilestone: nextStreakMilestone,
    dayActivityScore: dayActivityScore, heatLevel: heatLevel,
    heatmapModel: heatmapModel, journalStats: journalStats,
    THUMB_SIZES: THUMB_SIZES, thumbSizeBucket: thumbSizeBucket,
    thumbCacheKey: thumbCacheKey, planThumbEviction: planThumbEviction,
    easeOutQuint: easeOutQuint,
    calendarFlingDuration: calendarFlingDuration,
    calendarFlingOffset: calendarFlingOffset,
    calendarCenteredDelta: calendarCenteredDelta,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.JournalLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
