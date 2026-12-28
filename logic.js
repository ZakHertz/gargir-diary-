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

  function editsOverlap(a, b) {
    var aInsert = a.start === a.end, bInsert = b.start === b.end;
    if (aInsert && bInsert) return false; // both kept, ordered deterministically
    if (aInsert) return b.start < a.start && a.start < b.end;
    if (bInsert) return a.start < b.start && b.start < a.end;
    return Math.max(a.start, b.start) < Math.min(a.end, b.end);
  }

  /** Deterministic winner between two block versions (same on both phones). */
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
    var sides = [local, remote].map(function (side) {
      var edit = diffEdit(baseText, runsToText(side.runs));
      // The inserted runs, with their original authors, from that side.
      edit.runs = sliceRuns(side.runs, edit.start,
                            edit.start + edit.inserted.length);
      edit.author = side.lastEditor || side.author || '';
      edit.updatedAt = side.updatedAt || 0;
      return edit;
    });
    var a = sides[0], b = sides[1];
    if (a.start === b.start && a.end === b.end && a.inserted === b.inserted) {
      // Identical change on both sides: keep the deterministic winner.
      return JSON.parse(JSON.stringify(
        compareBlockVersions(local, remote) >= 0 ? local : remote));
    }
    if (editsOverlap(a, b)) return null;
    // Order edits by position; an insertion at the start of the other's
    // replaced range goes before it; two insertions at one point order
    // by author+text so both phones build the identical paragraph.
    var edits = sides.slice().sort(function (x, y) {
      if (x.start !== y.start) return x.start - y.start;
      var xIns = x.start === x.end, yIns = y.start === y.end;
      if (xIns !== yIns) return xIns ? -1 : 1;
      var kx = x.author + '|' + x.inserted, ky = y.author + '|' + y.inserted;
      return kx < ky ? -1 : kx > ky ? 1 : 0;
    });
    var runs = [], pos = 0;
    edits.forEach(function (edit) {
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
   * simultaneous-typing merge; it is deterministic — both phones compute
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
   *    neighbour, ordered by (createdAt, id) — same order on both phones.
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
    // (the other phone merged first and uploaded it): never duplicate.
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
      // Anything left (e.g. conflict copies from the other phone).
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

  var api = {
    toISODate: toISODate, todayISO: todayISO, parseISODate: parseISODate,
    addDays: addDays, diffDays: diffDays, weekKey: weekKey,
    computeStreak: computeStreak, canFreeze: canFreeze,
    runsToText: runsToText, normalizeRuns: normalizeRuns,
    sliceRuns: sliceRuns, applyTextEdit: applyTextEdit,
    emptyEntry: emptyEntry, blockHasContent: blockHasContent,
    entryHasContent: entryHasContent, indexSummary: indexSummary,
    mergeEntries: mergeEntries,
    diffEdit: diffEdit, adjustOffsetForEdit: adjustOffsetForEdit,
    mergeTextBlocks: mergeTextBlocks, mergeTitle: mergeTitle,
    canonicalEntry: canonicalEntry, entriesEqual: entriesEqual,
    remoteActivity: remoteActivity,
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
