#target indesign

// ExtendScript has no native JSON object (confirmed: typeof JSON === "undefined"
// in InDesign's engine), unlike modern browser/Node JS. Polyfill it.
if (typeof JSON === "undefined") {
    #include "json2.js"
}

function ensureDocument() {
    if (!app.documents.length) {
        throw new Error("No active document open in InDesign.");
    }
    return app.activeDocument;
}

// InDesign's ExtendScript engine can return an Array (not a String) from a
// Text/Story/Character ".contents" read when the run is long enough to hit
// ExtendScript's internal string-length quirk. Only affects reads — writing
// a long string back via ".contents = ..." works fine either way.
function contentsAsString(obj) {
    var c = obj.contents;
    if (c instanceof Array) return c.join("");
    return c;
}

// Works at the STORY level, not the text-frame level. InDesign frames can be
// threaded (one story spanning several frames); indexing by frame like the
// Illustrator version does would either split one logical piece of text
// across multiple "fragments" or duplicate the same story's content once per
// frame it flows through. Story is the correct unit of translation here.
// "id" is always the story's index within doc.stories (not the selection) —
// applyTranslations()/checkOverset() re-index that same full collection, so
// the document must not gain/lose/reorder stories between calls.

// Tells whether/how a story participates in the current selection:
//   null                    -> story not part of the selection at all
//   { start: 0, end: null } -> story is selected as a whole (frame click,
//                              or just a cursor placed with no drag)
//   { start, end }          -> a dragged text range within the story only
//                              (end is exclusive); everything outside this
//                              range must be left untouched.
// "end: null" (rather than the real length) sidesteps having to look up
// story.characters.length from inside this helper.
function getStorySelectionRange(story, selection) {
    var start = null, end = null;
    var matched = false, wholeOnly = false;
    for (var s = 0; s < selection.length; s++) {
        var item = selection[s];
        var itemStory = null;
        try { itemStory = item.parentStory; } catch (e) { continue; }
        if (itemStory !== story) continue;
        matched = true;
        try {
            var chars = item.characters;
            if (chars && chars.length > 0) {
                var s0 = chars.firstItem().index;
                var e0 = chars.lastItem().index + 1; // make exclusive
                if (start === null || s0 < start) start = s0;
                if (end === null || e0 > end) end = e0;
                continue;
            }
        } catch (e) {}
        // Whole-frame selection, or a zero-length insertion point with no
        // drag — no meaningful sub-range for this selection item.
        wholeOnly = true;
    }
    if (!matched) return null;
    if (wholeOnly || start === null) return { start: 0, end: null };
    return { start: start, end: end };
}

// A story can be threaded across containers with different locked/visible
// states. Skip it only if EVERY container is locked, or EVERY container is
// hidden — a story that's partly editable/visible is still worth surfacing.
function storyLockedOrHidden(story) {
    var containers = story.textContainers;
    if (!containers || containers.length === 0) return true;
    var allLocked = true, allHidden = true;
    for (var c = 0; c < containers.length; c++) {
        try { if (!containers[c].locked) allLocked = false; } catch (e) { allLocked = false; }
        try { if (containers[c].visible) allHidden = false; } catch (e) { allHidden = false; }
    }
    return allLocked || allHidden;
}

function extractTextFrames() {
    try {
        var doc = ensureDocument();
        var stories = doc.stories;
        var selection = doc.selection;
        var useSelection = selection && selection.length > 0;
        var out = [];
        for (var i = 0; i < stories.length; i++) {
            var story = stories[i];
            if (storyLockedOrHidden(story)) continue;
            var range = null;
            if (useSelection) {
                range = getStorySelectionRange(story, selection);
                if (range === null) continue;
            }
            var isPartial = !!(range && range.end !== null);
            var target = isPartial ? story.characters.itemByRange(range.start, range.end - 1) : story;
            var contents = "";
            try { contents = contentsAsString(target); } catch (e) {}
            if (!contents) continue;
            var fontFamily = "";
            try {
                if (target.characters.length > 0) {
                    fontFamily = target.characters[0].appliedFont.fontFamily;
                }
            } catch (e) {}
            out.push({
                id: i,
                kind: (story.textContainers.length > 1 ? ("threaded x" + story.textContainers.length) : "frame") + (isPartial ? " (selection)" : ""),
                contents: contents,
                fontFamily: fontFamily,
                rangeStart: isPartial ? range.start : null,
                rangeEnd: isPartial ? range.end : null
            });
        }
        return JSON.stringify({ ok: true, frames: out, usedSelection: useSelection, totalInDoc: stories.length });
    } catch (e) {
        return JSON.stringify({ ok: false, error: e.toString() });
    }
}

// payload: JSON string of [{id, contents, rangeStart, rangeEnd}, ...].
// rangeStart/rangeEnd (from a partial text selection at extraction time) are
// re-resolved against the CURRENT story rather than reusing any object from
// extraction, since a separate LLM round-trip happened in between. Only that
// character range is written when present; otherwise the whole story is
// replaced, same as before. Frame position, size, and threading are untouched.
function applyTranslations(payload) {
    try {
        var doc = ensureDocument();
        var data = JSON.parse(payload);
        var stories = doc.stories;
        var applied = [];
        var errors = [];
        for (var i = 0; i < data.length; i++) {
            var item = data[i];
            var idx = item.id;
            if (idx < 0 || idx >= stories.length) {
                errors.push({ id: idx, error: "index out of range (document structure changed since extraction)" });
                continue;
            }
            try {
                var story = stories[idx];
                if (typeof item.rangeStart === "number" && typeof item.rangeEnd === "number") {
                    var endIdx = Math.min(item.rangeEnd, story.characters.length);
                    story.characters.itemByRange(item.rangeStart, endIdx - 1).contents = item.contents;
                } else {
                    story.contents = item.contents;
                }
                applied.push(idx);
            } catch (e) {
                errors.push({ id: idx, error: e.toString() });
            }
        }
        return JSON.stringify({ ok: true, applied: applied, errors: errors });
    } catch (e) {
        return JSON.stringify({ ok: false, error: e.toString() });
    }
}

// Unlike Illustrator (no direct overset flag, requires a duplicate/convert/diff
// hack), InDesign exposes a real ".overflows" boolean on TextFrame. For a
// threaded story only the LAST container in the chain can show overflow —
// earlier containers just hand off to the next frame — so check that one.
function hasOversetStory(story) {
    var containers = story.textContainers;
    if (!containers || containers.length === 0) return false;
    var last = containers[containers.length - 1];
    try { return !!last.overflows; } catch (e) { return false; }
}

// ---- Markdown-formatted extraction/write-back ----
// Captures a run's full attribute fingerprint (font, size, color, underline,
// tracking) rather than just bold/italic, so styles beyond a simple two-level
// scheme (e.g. a third "Black" weight used for section headings, distinct from
// the "Bold" weight used for inline emphasis) are not silently collapsed.
// Assumption: source text does not contain literal "*" characters or the
// "<<" / ">>" marker delimiters. If that turns out to be false for some
// document, escaping will need to be added.

// Color in InDesign is always a named swatch (solid, spot, gradient, mixed
// ink, "Paper", "Registration" ...), not a raw RGB/CMYK value object like
// Illustrator's RGBColor/CMYKColor instances — so the fingerprint just
// captures the swatch name and looks it up again on apply.
function colorKey(ch) {
    try {
        var c = ch.fillColor;
        return (c && c.name) ? c.name : "Unknown";
    } catch (e) {
        return "Unknown";
    }
}

function getFingerprint(ch) {
    var fp = {};
    try { fp.font = ch.appliedFont.name; } catch (e) { fp.font = ""; }
    try { fp.size = Math.round(ch.pointSize * 100) / 100; } catch (e) { fp.size = 0; }
    try { fp.underline = !!ch.underline; } catch (e) { fp.underline = false; }
    try { fp.tracking = ch.tracking; } catch (e) { fp.tracking = 0; }
    fp.color = colorKey(ch);
    return fp;
}

function fpKey(fp) {
    return fp.font + "|" + fp.size + "|" + fp.underline + "|" + fp.tracking + "|" + fp.color;
}

// Sourced from story.textStyleRanges (InDesign's own pre-grouped collection
// of contiguous same-formatting runs) rather than a manual per-character scan
// like the Illustrator version — Illustrator's DOM has no equivalent, but
// InDesign does, and looping every character of a long story individually is
// a well-known ExtendScript performance trap. textStyleRanges can still split
// on attributes we don't track (e.g. baseline shift), so consecutive ranges
// are re-merged here whenever our 5-attribute fingerprint actually matches.
function getRuns(scope) {
    var ranges = scope.textStyleRanges;
    var n = ranges.length;
    var runs = [];
    var curFp = null, curKey = null, curText = "";
    for (var i = 0; i < n; i++) {
        var r = ranges[i];
        var fp = getFingerprint(r);
        var key = fpKey(fp);
        var text = contentsAsString(r);
        if (key !== curKey) {
            if (curKey !== null) runs.push({ fp: curFp, key: curKey, text: curText });
            curFp = fp; curKey = key; curText = "";
        }
        curText += text;
    }
    if (curKey !== null) runs.push({ fp: curFp, key: curKey, text: curText });
    return runs;
}

// The base/unmarked style is whichever fingerprint covers the most characters
// in the story (not necessarily the single longest run).
function computeBaseKey(runs) {
    var totals = {};
    for (var i = 0; i < runs.length; i++) {
        totals[runs[i].key] = (totals[runs[i].key] || 0) + runs[i].text.length;
    }
    var bestKey = null, bestLen = -1;
    for (var k in totals) {
        if (totals[k] > bestLen) { bestLen = totals[k]; bestKey = k; }
    }
    return bestKey;
}

// Assigns a UNIQUE numbered tag to every non-base RUN OCCURRENCE (not one
// marker per distinct style) — <<m1>>...<</m1>>, <<m2>>...<</m2>>, etc. A
// story with several headings sharing the same bold style still gets a
// separate tag per heading. This matters because a shared delimiter (like
// markdown's **) can't tell which opening tag a given closing tag belongs to:
// if a translator drops or shifts one closing "**" in a story with several
// bold spans, the nearest-match parser pairs it with the WRONG opening tag,
// silently merging everything in between into one corrupted span. Named,
// numbered tags can only match their own pair, so a dropped/malformed tag
// affects only its own span (falls back to unmarked/base text) instead of
// cascading through the rest of the story.
function buildLegendAndMarkdown(runs, baseKey) {
    var legend = {};
    var md = "";
    var counter = 0;
    for (var j = 0; j < runs.length; j++) {
        var r = runs[j];
        if (r.key === baseKey) {
            md += r.text;
        } else {
            counter++;
            var marker = "m" + counter;
            legend[marker] = r.fp;
            md += "<<" + marker + ">>" + r.text + "<</" + marker + ">>";
        }
    }
    return { markdown: md, legend: legend };
}

function extractTextFramesMD() {
    try {
        var doc = ensureDocument();
        var stories = doc.stories;
        var selection = doc.selection;
        var useSelection = selection && selection.length > 0;
        var out = [];
        for (var i = 0; i < stories.length; i++) {
            var story = stories[i];
            if (storyLockedOrHidden(story)) continue;
            var range = null;
            if (useSelection) {
                range = getStorySelectionRange(story, selection);
                if (range === null) continue;
            }
            var isPartial = !!(range && range.end !== null);
            var target = isPartial ? story.characters.itemByRange(range.start, range.end - 1) : story;
            if (target.characters.length === 0) continue;
            var runs = getRuns(target);
            if (runs.length === 0) continue;
            var baseKey = computeBaseKey(runs);
            var baseFp = null;
            for (var r = 0; r < runs.length; r++) {
                if (runs[r].key === baseKey) { baseFp = runs[r].fp; break; }
            }
            var built = buildLegendAndMarkdown(runs, baseKey);
            out.push({
                id: i,
                kind: (story.textContainers.length > 1 ? ("threaded x" + story.textContainers.length) : "frame") + (isPartial ? " (selection)" : ""),
                markdown: built.markdown,
                legend: built.legend,
                baseFingerprint: baseFp,
                rangeStart: isPartial ? range.start : null,
                rangeEnd: isPartial ? range.end : null
            });
        }
        return JSON.stringify({ ok: true, frames: out, usedSelection: useSelection, totalInDoc: stories.length });
    } catch (e) {
        return JSON.stringify({ ok: false, error: e.toString() });
    }
}

// Parses "<<mN>>...<</mN>>" spans out of translated markdown into an ordered
// list of {marker, text} segments (marker is null for unmarked/base text).
// Each tag only matches its own numbered close tag, so a dropped or malformed
// tag can only affect its own span, instead of a generic delimiter (like
// markdown's **) accidentally pairing with an unrelated span further down and
// corrupting everything in between.
function parseMarkdown(md) {
    var segments = [];
    var i = 0;
    var n = md.length;
    var buf = "";
    function flushBase() {
        if (buf.length) { segments.push({ marker: null, text: buf }); buf = ""; }
    }
    while (i < n) {
        var ch = md.charAt(i);
        if (ch === "<" && md.substr(i, 2) === "<<") {
            var openEnd = md.indexOf(">>", i + 2);
            if (openEnd !== -1) {
                var markerId = md.substring(i + 2, openEnd);
                var closeTag = "<</" + markerId + ">>";
                var closeStart = md.indexOf(closeTag, openEnd + 2);
                if (closeStart !== -1) {
                    flushBase();
                    segments.push({ marker: markerId, text: md.substring(openEnd + 2, closeStart) });
                    i = closeStart + closeTag.length;
                    continue;
                }
                // Recognized opening tag but its matching close tag is
                // missing (translator dropped/mangled it) — silently skip
                // just the opening tag's own markup rather than leaking
                // "<<mN>>" into the visible text or guessing where the
                // (unknown) intended span should end. The wrapped words
                // themselves are untouched and continue as ordinary text.
                i = openEnd + 2;
                continue;
            }
            buf += ch; i++;
            continue;
        }
        buf += ch;
        i++;
    }
    flushBase();
    return segments;
}

// InDesign colors are always resolvable by name through the document's
// swatches collection (covers solid, spot, mixed-ink, gradient swatches,
// plus "Paper"/"Registration"). A lookup miss returns an invalid Swatch proxy
// rather than throwing or returning null, so ".isValid" has to be checked.
function makeColorFromKey(key) {
    if (!key || key === "Unknown") return null;
    try {
        var sw = app.activeDocument.swatches.itemByName(key);
        return sw.isValid ? sw : null;
    } catch (e) {
        return null;
    }
}

// "scope" is whatever applyTranslationsMD() resolved as its target — the
// whole story, or just the selected sub-range — and startIdx/endIdx are
// 0-based offsets relative to THAT scope, not the story as a whole.
function applyFingerprintToRange(scope, startIdx, endIdx, fp) {
    // Defensive clamp: mirrors the Illustrator version's guard against a
    // freshly-assigned .contents string having a slightly different internal
    // character count than the JS-side computed length.
    var maxLen = scope.characters.length;
    if (endIdx > maxLen) endIdx = maxLen;
    if (startIdx >= endIdx) return;
    var range = scope.characters.itemByRange(startIdx, endIdx - 1);
    if (fp.font) {
        try { range.appliedFont = app.fonts.itemByName(fp.font); } catch (e) {}
    }
    if (typeof fp.size === "number" && fp.size > 0) {
        try { range.pointSize = fp.size; } catch (e) {}
    }
    try { range.underline = !!fp.underline; } catch (e) {}
    if (typeof fp.tracking === "number") {
        try { range.tracking = fp.tracking; } catch (e) {}
    }
    var color = makeColorFromKey(fp.color);
    if (color) {
        try { range.fillColor = color; } catch (e) {}
    }
}

// payload: JSON string of [{id, markdown, legend, baseFingerprint}, ...] as
// produced by extractTextFramesMD (markdown/legend/baseFingerprint carried
// through translation unchanged except for the text inside markers/base runs).
// Only .contents and character-level styling are written — frame position,
// size, and threading are untouched.
function applyTranslationsMD(payload) {
    try {
        var doc = ensureDocument();
        var data = JSON.parse(payload);
        var stories = doc.stories;
        var applied = [];
        var errors = [];
        for (var i = 0; i < data.length; i++) {
            var item = data[i];
            var idx = item.id;
            if (idx < 0 || idx >= stories.length) {
                errors.push({ id: idx, error: "index out of range (document structure changed since extraction)" });
                continue;
            }
            try {
                var story = stories[idx];
                // Re-resolve the target scope fresh against the current story,
                // same reasoning as applyTranslations(): the LLM round-trip
                // happened in between, so nothing from extraction time can be
                // reused directly. All offsets below (0-based) are relative to
                // this scope, whether it's the whole story or just the range.
                var target = (typeof item.rangeStart === "number" && typeof item.rangeEnd === "number")
                    ? story.characters.itemByRange(item.rangeStart, Math.min(item.rangeEnd, story.characters.length) - 1)
                    : story;
                var segments = parseMarkdown(item.markdown || "");
                var plainText = "";
                var spans = [];
                for (var s = 0; s < segments.length; s++) {
                    var start = plainText.length;
                    plainText += segments[s].text;
                    if (segments[s].marker) {
                        spans.push({ marker: segments[s].marker, start: start, end: plainText.length });
                    }
                }
                target.contents = plainText;
                if (item.baseFingerprint) {
                    applyFingerprintToRange(target, 0, plainText.length, item.baseFingerprint);
                }
                for (var sp = 0; sp < spans.length; sp++) {
                    var fp = item.legend ? item.legend[spans[sp].marker] : null;
                    if (fp) applyFingerprintToRange(target, spans[sp].start, spans[sp].end, fp);
                }
                applied.push(idx);
            } catch (e) {
                errors.push({ id: idx, error: e.toString() });
            }
        }
        return JSON.stringify({ ok: true, applied: applied, errors: errors });
    } catch (e) {
        return JSON.stringify({ ok: false, error: e.toString() });
    }
}

function checkOverset() {
    try {
        var doc = ensureDocument();
        var stories = doc.stories;
        var out = [];
        for (var i = 0; i < stories.length; i++) {
            var story = stories[i];
            if (storyLockedOrHidden(story)) continue;
            out.push({ id: i, overset: hasOversetStory(story) });
        }
        return JSON.stringify({ ok: true, results: out });
    } catch (e) {
        return JSON.stringify({ ok: false, error: e.toString() });
    }
}
