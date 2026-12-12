// Compact list for issues with several pull requests: one row per pull
// request, expandable to the full card. The view (compact or expanded) is
// remembered in the browser, expanded rows survive panel updates.
// The form that creates a branch is loaded when it is opened. Buttons with
// data-pr-copy copy their text to the clipboard (settings pages).
(function () {
  if (window.RedminePullRequests) return;

  var STORAGE_KEY = 'redmine_pull_requests.view';
  // controls that keep their focus when the panel is replaced after an update
  var FOCUS_CONTROLS = ['pr-action--refresh', 'pr-action--unlink', 'pr-toggle', 'pr-title', 'pr-repo', 'pr-checks'];
  var COPIED_DURATION = 2000;
  var expandedRows = {};
  var lastControl = null;
  var branchRequestId = 0;
  var branchController = null;
  var liveRegion = null;

  function storedView() {
    try { return window.localStorage.getItem(STORAGE_KEY); } catch (e) { return null; }
  }

  function storeView(view) {
    try { window.localStorage.setItem(STORAGE_KEY, view); } catch (e) { /* private mode */ }
  }

  function setRowExpanded(row, expanded) {
    var toggle = row.querySelector('.pr-toggle');
    row.classList.toggle('is-expanded', expanded);
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', toggle.getAttribute(expanded ? 'data-label-hide' : 'data-label-show'));
      toggle.title = toggle.getAttribute('aria-label');
    }
    if (expanded) { expandedRows[row.id] = true; } else { delete expandedRows[row.id]; }
  }

  function apply(panel, view) {
    var list = panel.querySelector('.pr-list');
    var button = panel.querySelector('[data-pr-view-toggle]');
    var compact = view === 'compact';
    if (!list) return;

    list.classList.toggle('pr-list--compact', compact);
    list.querySelectorAll('.pr').forEach(function (row) {
      setRowExpanded(row, compact && !!expandedRows[row.id]);
    });
    if (button) {
      button.hidden = false;
      // the label names the action, so this is no toggle button with aria-pressed
      button.querySelector('span').textContent = button.getAttribute(compact ? 'data-label-expanded' : 'data-label-compact');
      button.classList.toggle('is-expanded', !compact);
    }
  }

  function currentView(panel) {
    var list = panel.querySelector('.pr-list');
    if (!list || list.children.length < 2) return 'expanded';
    return storedView() || 'compact';
  }

  function isVisible(element) {
    return !!element && element.getClientRects().length > 0;
  }

  function rowFocusTarget(row) {
    return row && [row.querySelector('.pr-toggle'), row.querySelector('.pr-title')].filter(isVisible)[0];
  }

  // Remembers which control of the panel was used, the panel is replaced
  // once the request is done
  function rememberControl(control) {
    var row = control.closest('.pr');
    lastControl = {
      rowId: row && row.id,
      nextRowId: row && row.nextElementSibling && row.nextElementSibling.id,
      previousRowId: row && row.previousElementSibling && row.previousElementSibling.id,
      className: FOCUS_CONTROLS.filter(function (name) { return control.classList.contains(name); })[0],
      branchForm: !!control.closest('#pull-request-branch-form')
    };
  }

  function restoreFocus() {
    var panel = document.getElementById('pull-requests');
    var control = lastControl;
    var active = document.activeElement;
    lastControl = null;
    // nothing to do if the focus has moved on to another part of the page
    if (!panel || !control || (active && active !== document.body && !panel.contains(active))) return;

    var candidates = [];
    if (control.rowId) {
      var row = document.getElementById(control.rowId);
      if (row) {
        // e.g. refreshed: the same button of the same row
        if (control.className) candidates.push(row.querySelector('.' + control.className));
        candidates.push(rowFocusTarget(row));
      } else {
        // unlinked: the next or previous pull request
        candidates.push(rowFocusTarget(document.getElementById(control.nextRowId)));
        candidates.push(rowFocusTarget(document.getElementById(control.previousRowId)));
      }
    }
    // e.g. linked or created: the link that opened the form
    if (control.branchForm) candidates.push(panel.querySelector('[data-pr-branch-toggle]'));
    candidates.push(panel.querySelector('[data-pr-link-toggle]'));
    candidates.push(panel.querySelector('[data-pr-branch-toggle]'));
    var target = candidates.filter(isVisible)[0];
    if (!target) {
      target = panel.querySelector('.pr-heading');
      if (target) target.setAttribute('tabindex', '-1');
    }
    if (target) target.focus();
  }

  // Create branch: the form is loaded from the server once (new.js.erb calls
  // showBranchForm), then shown and hidden
  function branchContainer() {
    return document.getElementById('pull-request-branch-form');
  }

  function setBranchFormOpen(open) {
    var container = branchContainer();
    var toggle = document.querySelector('[data-pr-branch-toggle]');
    if (!container) return;
    container.hidden = !open;
    if (toggle) toggle.setAttribute('aria-expanded', String(open));
    updateRepositoriesHint();
  }

  // The hint about the repositories allowed for linking by URL is left out
  // while only the create branch form is open
  function updateRepositoriesHint() {
    var panel = document.getElementById('pull-requests');
    var container = branchContainer();
    if (!panel) return;
    var creating = !!container && !container.hidden;
    var linking = isVisible(document.getElementById('new-pull-request-form'));
    panel.querySelectorAll('.pr-repositories-hint:not(.pr-branches-hint)').forEach(function (hint) {
      hint.hidden = creating && !linking;
    });
  }

  // Shown in place of the form while it is loaded
  function showBranchFormLoading(container) {
    var box = document.createElement('div');
    var spinner = document.createElement('span');
    // ajax-loading: instead of Redmine's indicator at the top of the page
    box.className = 'pr-link-form pr-branch-form pr-branch-form--loading ajax-loading';
    box.setAttribute('role', 'status');
    spinner.className = 'pr-spinner';
    box.appendChild(spinner);
    box.appendChild(document.createTextNode(container.getAttribute('data-label-loading') || ''));
    container.innerHTML = '';
    container.appendChild(box);
    setBranchFormOpen(true);
  }

  function showBranchForm() {
    var container = branchContainer();
    if (!container) return;
    setBranchFormOpen(true);
    var form = document.getElementById('new-pull-request-branch-form');
    if (form) updateBranchProvider(form);
    var first = container.querySelector('select, input[type="text"], a');
    if (first) first.focus();
  }

  // The button and its description (tooltip and hint) say what is created
  // for the provider of the repository
  function updateBranchProvider(form) {
    var select = form.querySelector('#pull_request_branch_repository');
    if (!select || select.selectedIndex < 0) return;
    var provider = select.options[select.selectedIndex].getAttribute('data-provider');
    var submit = form.querySelector('[type="submit"]');
    var hint = form.querySelector('#pull_request_branch_hint');
    var description = hint && hint.getAttribute('data-hint-' + provider);
    select.title = select.options[select.selectedIndex].text;
    if (submit && submit.getAttribute('data-label-' + provider)) submit.value = submit.getAttribute('data-label-' + provider);
    if (description) {
      hint.textContent = description;
      if (submit) submit.title = description;
    }
  }

  // A token without write access (403): the message, with the link to the
  // connection for those who may change it
  function showBranchError(form, data) {
    var box = form.querySelector('#pull-request-branch-errors');
    if (!box || !data.error) return;
    var message = document.createElement('p');
    message.textContent = data.error;
    box.innerHTML = '';
    box.appendChild(message);
    if (data.connection_url) {
      var action = document.createElement('p');
      var link = document.createElement('a');
      action.className = 'pr-errors__action';
      link.href = data.connection_url;
      link.textContent = data.connection_label || data.connection_url;
      action.appendChild(link);
      box.appendChild(action);
    }
    box.hidden = false;
  }

  function clearBranchError(form) {
    var box = form.querySelector('#pull-request-branch-errors');
    if (!box) return;
    box.innerHTML = '';
    box.hidden = true;
  }

  // The default branch of the repository as base, its branches as suggestions
  function loadBaseBranches(form) {
    var select = form.querySelector('#pull_request_branch_repository');
    var base = form.querySelector('#pull_request_branch_base');
    var list = form.querySelector('#pull-request-branch-bases');
    var baseRepository = form.querySelector('#pull_request_branch_base_repository');
    if (!select || !base || !list || select.selectedIndex < 0) return;
    var requested = select.value;
    var requestId = ++branchRequestId;
    if (branchController) branchController.abort();
    branchController = typeof AbortController === 'function' ? new AbortController() : null;
    var field = base.closest('.pr-branch-form__field');
    clearBranchError(form);
    base.value = select.options[select.selectedIndex].getAttribute('data-default-branch') || '';
    if (baseRepository) baseRepository.value = requested;
    list.innerHTML = '';
    var url = form.getAttribute('data-branches-url') + '?repository=' + encodeURIComponent(requested);
    var loading = function (busy) {
      if (field) field.classList.toggle('is-loading', busy);
      if (busy) { base.setAttribute('aria-busy', 'true'); } else { base.removeAttribute('aria-busy'); }
    };
    loading(true);
    var options = { headers: { Accept: 'application/json' }, credentials: 'same-origin' };
    if (branchController) options.signal = branchController.signal;
    fetch(url, options)
      .then(function (response) {
        if (response.ok) return response.json();
        return response.status === 403 ? response.json().then(function (data) { return { denied: data }; }) : {};
      })
      .then(function (data) {
        if (requestId !== branchRequestId || select.value !== requested) return;
        loading(false);
        if (data.denied) showBranchError(form, data.denied);
        list.innerHTML = '';
        (data.branches || []).forEach(function (name) {
          var option = document.createElement('option');
          option.value = name;
          list.appendChild(option);
        });
      })
      .catch(function () {
        // the base branch can still be typed
        if (requestId === branchRequestId && select.value === requested) loading(false);
      });
  }

  function toggleBranchForm(link) {
    var container = branchContainer();
    if (container && container.querySelector('form')) {
      if (container.hidden) { showBranchForm(); } else { setBranchFormOpen(false); }
      return true;
    }
    if (!window.jQuery) return false;
    if (link.getAttribute('aria-busy')) return true;
    link.setAttribute('aria-busy', 'true');
    if (container) showBranchFormLoading(container);
    window.jQuery.ajax({ url: link.href, dataType: 'script' })
      // the page with the form, as without JavaScript
      .fail(function (_xhr, status) { if (status !== 'abort') window.location.href = link.href; })
      .always(function () { link.removeAttribute('aria-busy'); });
    return true;
  }

  function announce(message) {
    if (!message) return;
    if (!liveRegion || !document.body.contains(liveRegion)) {
      liveRegion = document.createElement('span');
      liveRegion.className = 'hidden-for-sighted';
      liveRegion.setAttribute('role', 'status');
      liveRegion.setAttribute('aria-live', 'polite');
      document.body.appendChild(liveRegion);
    }
    liveRegion.textContent = '';
    window.setTimeout(function () { liveRegion.textContent = message; }, 20);
  }

  function fallbackCopy(text) {
    var previous = document.activeElement;
    var textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.insetInlineStart = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(textarea);
    if (previous && typeof previous.focus === 'function') previous.focus();
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).catch(function () { return fallbackCopy(text); });
    }
    return fallbackCopy(text);
  }

  function copy(button) {
    if (!button.hasAttribute('data-label-original')) {
      button.setAttribute('data-label-original', button.getAttribute('aria-label') || '');
    }
    var label = button.getAttribute('data-label-original');
    var copied = button.getAttribute('data-label-copied');
    copyText(button.getAttribute('data-pr-copy')).then(function () {
      if (button._prCopyTimer) window.clearTimeout(button._prCopyTimer);
      button.classList.add('is-copied');
      button.setAttribute('aria-label', copied);
      announce(copied);
      button._prCopyTimer = window.setTimeout(function () {
        button.classList.remove('is-copied');
        button.setAttribute('aria-label', label);
        button._prCopyTimer = null;
      }, COPIED_DURATION);
    }).catch(function () { /* clipboard unavailable */ });
  }

  document.addEventListener('change', function (event) {
    if (event.target.id !== 'pull_request_branch_repository') return;
    var form = event.target.closest('form');
    updateBranchProvider(form);
    loadBaseBranches(form);
  });

  // Capturing, rails-ujs stops the propagation of clicks on remote links
  document.addEventListener('click', function (event) {
    var control = event.target.closest('#pull-requests a, #pull-requests button, #pull-requests input');
    if (control) rememberControl(control);
  }, true);

  document.addEventListener('submit', function (event) {
    if (event.target.closest('#pull-requests')) rememberControl(event.target);
  }, true);

  document.addEventListener('click', function (event) {
    var copyButton = event.target.closest('[data-pr-copy]');
    if (copyButton) {
      event.preventDefault();
      copy(copyButton);
      return;
    }

    var branchToggle = event.target.closest('[data-pr-branch-toggle]');
    if (branchToggle) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      if (toggleBranchForm(branchToggle)) event.preventDefault();
      return;
    }
    if (event.target.closest('[data-pr-branch-cancel]')) {
      event.preventDefault();
      setBranchFormOpen(false);
      var toggle = document.querySelector('[data-pr-branch-toggle]');
      if (toggle) toggle.focus();
      return;
    }

    // The link form is shown and hidden by inline handlers (like Redmine's
    // toggle_link), this keeps aria-expanded and the focus in sync
    var linkToggle = event.target.closest('[data-pr-link-toggle]');
    var cancel = event.target.closest('[data-pr-link-cancel]');
    if (linkToggle || cancel) {
      var header = event.target.closest('.pull-requests').querySelector('[data-pr-link-toggle]');
      var form = document.getElementById('new-pull-request-form');
      header.setAttribute('aria-expanded', String(isVisible(form)));
      updateRepositoriesHint();
      if (cancel) header.focus();
      return;
    }

    var viewToggle = event.target.closest('[data-pr-view-toggle]');
    if (viewToggle) {
      var panel = viewToggle.closest('.pull-requests');
      var view = panel.querySelector('.pr-list--compact') ? 'expanded' : 'compact';
      storeView(view);
      expandedRows = {};
      apply(panel, view);
      return;
    }

    // In the compact list a click on the row (outside links and buttons) toggles it
    var row = event.target.closest('.pr-list--compact .pr');
    if (!row) return;
    if (!event.target.closest('.pr-toggle') &&
        (event.target.closest('a, button, input, .pr-card__body') || String(window.getSelection()))) return;
    setRowExpanded(row, !row.classList.contains('is-expanded'));
  });

  window.RedminePullRequests = {
    init: function (panel) {
      if (panel) apply(panel, currentView(panel));
    },
    restoreFocus: restoreFocus,
    showBranchForm: showBranchForm
  };
})();
