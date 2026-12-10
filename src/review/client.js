// Runs inside the generated review page. No network, no dependencies: it
// reads the embedded review data, keeps comments in localStorage, and turns
// them into a Markdown checklist. Everything the reviewer types is inserted
// with textContent — never as HTML.
//
// `formatComments` is injected above this code at build time (export.js).
(function () {
  'use strict';

  var data = JSON.parse(document.getElementById('review-data').textContent);
  var KEY = 'what-changed-review:' + data.id;
  var state = { name: '', comments: [], dirty: false };
  var storageOk = true;

  function $(selector, root) { return (root || document).querySelector(selector); }
  function $all(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function load() {
    try {
      var raw = window.localStorage.getItem(KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        state.name = typeof saved.name === 'string' ? saved.name : '';
        state.comments = Array.isArray(saved.comments) ? saved.comments.filter(function (c) {
          return c && typeof c.n === 'number' && data.blocks[c.n] && typeof c.text === 'string';
        }) : [];
        state.dirty = Boolean(saved.dirty);
      }
      // Probe writability too: private modes can read but refuse to write.
      window.localStorage.setItem(KEY + ':probe', '1');
      window.localStorage.removeItem(KEY + ':probe');
    } catch (error) {
      storageOk = false;
    }
  }

  function save() {
    if (!storageOk) return;
    try {
      window.localStorage.setItem(KEY, JSON.stringify({ name: state.name, comments: state.comments, dirty: state.dirty }));
    } catch (error) {
      storageOk = false;
      showStorageWarning();
    }
  }

  function showStorageWarning() {
    $('#storage-warning').hidden = false;
  }

  function today() {
    var d = new Date();
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function exportText() {
    return formatComments({
      title: data.title,
      reviewer: state.name,
      date: today(),
      base: data.base,
      head: data.head,
      blocks: data.blocks,
      comments: state.comments,
    });
  }

  // ---- comments -----------------------------------------------------------

  function commentsFor(n) {
    return state.comments.filter(function (c) { return c.n === n; })
      .sort(function (x, y) { return (x.ts || 0) - (y.ts || 0); });
  }

  function renderComments(n) {
    var box = $('.cmts[data-for="' + n + '"]');
    if (!box) return;
    $all('.cmt', box).forEach(function (node) { node.remove(); });
    var form = $('.cform', box);
    commentsFor(n).forEach(function (c) {
      var card = el('div', 'cmt');
      if (c.quote) card.appendChild(el('blockquote', 'cmt-quote', c.quote));
      card.appendChild(el('p', 'cmt-text', c.text));
      var actions = el('div', 'cmt-actions');
      var edit = el('button', 'link-btn', 'Edit');
      edit.type = 'button';
      edit.addEventListener('click', function () { openForm(n, c); });
      var del = el('button', 'link-btn', 'Delete');
      del.type = 'button';
      del.addEventListener('click', function () {
        state.comments = state.comments.filter(function (other) { return other.id !== c.id; });
        state.dirty = true;
        save();
        renderComments(n);
        refreshCount();
        var button = $('.cbtn[data-n="' + n + '"]');
        if (button) button.focus();
      });
      actions.appendChild(edit);
      actions.appendChild(del);
      card.appendChild(actions);
      box.insertBefore(card, form);
    });
    var block = document.getElementById('b' + n);
    if (block) {
      block.classList.toggle('has-comments', commentsFor(n).length > 0);
      // A commented block must stay visible in "only changes" mode.
      var run = block.closest('.run');
      if (run && commentsFor(n).length) run.classList.add('open');
    }
  }

  function selectionInside(n) {
    var selection = window.getSelection && window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return '';
    var body = $('#b' + n + ' .blk-body');
    var range = selection.getRangeAt(0);
    if (!body || !body.contains(range.commonAncestorContainer)) return '';
    return selection.toString().replace(/\s+/g, ' ').trim().slice(0, 500);
  }

  function closeForm(n) {
    var form = $('.cmts[data-for="' + n + '"] .cform');
    if (form) form.remove();
  }

  function openForm(n, existing, quote) {
    closeForm(n);
    var box = $('.cmts[data-for="' + n + '"]');
    var form = el('form', 'cform');
    var quoted = existing ? existing.quote : quote;
    if (quoted) form.appendChild(el('blockquote', 'cmt-quote', quoted));
    var label = el('label', 'vh', 'Your comment');
    var area = el('textarea');
    area.rows = 3;
    area.id = 'cform-' + n;
    label.htmlFor = area.id;
    area.placeholder = 'Write a comment…';
    area.value = existing ? existing.text : '';
    var row = el('div', 'cform-row');
    var saveBtn = el('button', 'btn primary', existing ? 'Save changes' : 'Add comment');
    saveBtn.type = 'submit';
    var cancel = el('button', 'btn', 'Cancel');
    cancel.type = 'button';
    var hint = el('span', 'hint', 'Ctrl/⌘ + Enter to save');
    row.appendChild(saveBtn);
    row.appendChild(cancel);
    row.appendChild(hint);
    form.appendChild(label);
    form.appendChild(area);
    form.appendChild(row);

    function done() {
      closeForm(n);
      var button = $('.cbtn[data-n="' + n + '"]');
      if (button) button.focus();
    }
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var text = area.value.trim();
      if (!text) { area.focus(); return; }
      if (existing) {
        existing.text = text;
      } else {
        state.comments.push({
          id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
          n: n,
          text: text,
          quote: quoted || '',
          ts: Date.now(),
        });
      }
      state.dirty = true;
      save();
      done();
      renderComments(n);
      refreshCount();
    });
    cancel.addEventListener('click', done);
    area.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        form.requestSubmit ? form.requestSubmit() : saveBtn.click();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        done();
      }
    });
    box.appendChild(form);
    area.focus();
  }

  function refreshCount() {
    var count = state.comments.length;
    $('#ccount').textContent = String(count);
    $('#open-export').classList.toggle('has', count > 0);
  }

  // ---- export dialog ------------------------------------------------------

  function openExport() {
    var dialog = $('#export-dialog');
    $('#export-text').value = exportText();
    $('#export-status').textContent = '';
    $('#export-name-missing').hidden = Boolean(state.name.trim());
    if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
    $('#export-text').focus();
  }

  function markExported(message) {
    state.dirty = false;
    save();
    $('#export-status').textContent = message;
  }

  function copyExport() {
    var area = $('#export-text');
    var text = area.value;
    function fallback() {
      area.focus();
      area.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (error) { ok = false; }
      if (ok) markExported('Copied. Paste it into an email or chat message to the writer.');
      else $('#export-status').textContent = 'Could not copy automatically — the text is selected, press Ctrl/⌘ + C.';
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        markExported('Copied. Paste it into an email or chat message to the writer.');
      }, fallback);
    } else {
      fallback();
    }
  }

  function downloadExport() {
    var slug = (state.name.trim() || 'reviewer').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'reviewer';
    var blob = new Blob([$('#export-text').value], { type: 'text/markdown;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = el('a');
    link.href = url;
    link.download = 'review-comments-' + slug + '-' + today() + '.md';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    markExported('Downloaded. Send the file to the writer.');
  }

  // ---- wiring -------------------------------------------------------------

  load();

  var nameInput = $('#reviewer');
  nameInput.value = state.name;
  nameInput.addEventListener('input', function () {
    state.name = nameInput.value;
    save();
  });

  var onlyChanges = $('#only-changes');
  onlyChanges.addEventListener('change', function () {
    document.body.classList.toggle('only-changes', onlyChanges.checked);
  });

  $all('.run-toggle').forEach(function (button) {
    button.addEventListener('click', function () {
      var run = button.closest('.run');
      run.classList.add('open');
      var first = $('.blk', run);
      if (first) { first.setAttribute('tabindex', '-1'); first.focus(); }
    });
  });

  // Capture the selection on pointer-down: by the time `click` fires, some
  // browsers have already collapsed it.
  var pendingQuote = {};
  $all('.cbtn').forEach(function (button) {
    var n = Number(button.getAttribute('data-n'));
    function remember() { pendingQuote[n] = selectionInside(n); }
    button.addEventListener('pointerdown', remember);
    button.addEventListener('keydown', remember);
    button.addEventListener('click', function () {
      openForm(n, null, pendingQuote[n] || selectionInside(n));
      pendingQuote[n] = '';
    });
  });

  // Jumping to a block that sits in a collapsed run must reveal it.
  function revealTarget() {
    var id = decodeURIComponent(location.hash.slice(1));
    var target = id && document.getElementById(id);
    var run = target && target.closest('.run');
    if (run) run.classList.add('open');
  }
  window.addEventListener('hashchange', revealTarget);
  revealTarget();

  $('#open-export').addEventListener('click', openExport);
  $('#export-copy').addEventListener('click', copyExport);
  $('#export-download').addEventListener('click', downloadExport);
  $('#export-close').addEventListener('click', function () {
    var dialog = $('#export-dialog');
    if (dialog.close) dialog.close(); else dialog.removeAttribute('open');
  });

  data.blocks.forEach(function (_block, n) { renderComments(n); });
  refreshCount();
  if (!storageOk) showStorageWarning();

  // With working storage, comments survive a closed tab, so no nagging.
  // Without it, closing the tab loses them: warn while any are unsent.
  window.addEventListener('beforeunload', function (event) {
    if (!storageOk && state.dirty && state.comments.length) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  document.documentElement.classList.add('js');
})();
