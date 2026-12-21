(function () {
  'use strict';

  var SELECTOR = 'select[name="projectId"], select[data-key="projectId"], select[data-inbox-field="projectId"], .assistant-reference select';
  var controllers = new Map();
  var openController = null;
  var uidCounter = 0;
  var started = false;
  var docObserver = null;
  var positionSheet = null;
  var positionRuleIndex = -1;

  function initPositionSheet() {
    if (positionSheet) return;
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
      try {
        var sheet = new CSSStyleSheet();
        document.adoptedStyleSheets = Array.from(document.adoptedStyleSheets || []).concat([sheet]);
        positionSheet = sheet;
      } catch (e) {
        positionSheet = null;
      }
    }
  }

  function applyPopupGeometry(popup, width, left, top, maxHeight) {
    initPositionSheet();
    if (positionSheet) {
      try {
        if (positionRuleIndex >= 0 && positionRuleIndex < positionSheet.cssRules.length) {
          positionSheet.deleteRule(positionRuleIndex);
          positionRuleIndex = -1;
        }
        var rule = '.pk-popup.pk-active-popup{' +
          '--pk-width:' + Math.round(width) + 'px;' +
          '--pk-left:' + Math.round(left) + 'px;' +
          '--pk-top:' + Math.round(top) + 'px;' +
          '--pk-max-h:' + Math.floor(maxHeight) + 'px}';
        positionRuleIndex = positionSheet.insertRule(rule, positionSheet.cssRules.length);
        return;
      } catch (e) {
        positionSheet = null;
        positionRuleIndex = -1;
      }
    }
    // Older engines use a viewport-contained fallback from picker.css.
    popup.classList.add('pk-legacy-geometry');
  }

  function ensureStylesheet() {
    var href = '';
    try {
      var script = document.currentScript;
      if (script && script.src) href = new URL('picker.css', script.src).href;
    } catch (e) { /* ignore */ }
    if (!href) {
      try { href = new URL('/picker.css', window.location.href).href; } catch (e) { href = '/picker.css'; }
    }
    var targetPath = href;
    try { targetPath = new URL(href, window.location.href).pathname; } catch (e) { /* ignore */ }
    var links = document.querySelectorAll('link[rel~="stylesheet"]');
    for (var i = 0; i < links.length; i += 1) {
      try {
        var linkPath = new URL(links[i].href, window.location.href).pathname;
        if (linkPath === targetPath) return;
      } catch (e) { /* ignore */ }
    }
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.setAttribute('data-picker-style', 'true');
    (document.head || document.documentElement).appendChild(link);
  }

  function normalize(value) {
    var text = value === undefined || value === null ? '' : String(value);
    if (text.normalize) {
      try { text = text.normalize('NFKC'); } catch (e) { /* ignore */ }
    }
    return text.toLowerCase().replace(/\s+/g, '');
  }

  function normalizeLabel(value) {
    return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function normalizeTitle(value) {
    return normalizeLabel(value).toLowerCase();
  }

  function fuzzyMatch(label, query) {
    if (!query) return true;
    var hay = normalize(label);
    if (!hay) return false;
    if (hay.indexOf(query) !== -1) return true;
    var pos = 0;
    for (var i = 0; i < hay.length && pos < query.length; i += 1) {
      if (hay.charAt(i) === query.charAt(pos)) pos += 1;
    }
    return pos === query.length;
  }

  function matchesSelect(el) {
    if (!el || el.nodeType !== 1 || !el.matches) return false;
    try { return el.matches(SELECTOR); } catch (e) { return false; }
  }

  function isDisabled(select) {
    if (!select) return true;
    if (select.disabled) return true;
    try { return select.matches(':disabled'); } catch (e) { return false; }
  }

  function labelForSelect(select) {
    var aria = select.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    var label = select.closest ? select.closest('label') : null;
    if (label) {
      var span = label.querySelector('span');
      if (span && !span.classList.contains('pk-picker') && !span.classList.contains('pk-toggle')) {
        var text = (span.textContent || '').trim();
        if (text) return text;
      }
    }
    var key = select.getAttribute('name') || select.getAttribute('data-key') || '';
    if (key === 'projectId') return '关联项目';
    return '选择项目';
  }

  function parseOptions(select) {
    var raw = [];
    var nativeOptions = select.options || [];
    for (var i = 0; i < nativeOptions.length; i += 1) {
      var opt = nativeOptions[i];
      if (opt.hidden) continue;
      var text = opt.label;
      if (text === undefined || text === null) text = opt.textContent;
      text = normalizeLabel(text);
      if (!text) text = opt.value ? String(opt.value) : '';
      var disabled = Boolean(opt.disabled);
      var parent = opt.parentElement;
      if (!disabled && parent && parent.tagName === 'OPTGROUP' && parent.disabled) disabled = true;
      raw.push({ index: i, value: opt.value, text: text, disabled: disabled });
    }
    var counts = Object.create(null);
    for (var j = 0; j < raw.length; j += 1) {
      if (raw[j].value === '') continue;
      var key = normalizeTitle(raw[j].text);
      counts[key] = (counts[key] || 0) + 1;
    }
    var seen = Object.create(null);
    var sig = [];
    for (var k = 0; k < raw.length; k += 1) {
      var item = raw[k];
      if (item.value !== '') {
        var titleKey = normalizeTitle(item.text);
        if (counts[titleKey] > 1) {
          seen[titleKey] = (seen[titleKey] || 0) + 1;
          item.display = (item.text || '未命名项目') + '（' + seen[titleKey] + '）';
        } else {
          item.display = item.text || '未命名项目';
        }
      } else {
        item.display = item.text || '（空）';
      }
      sig.push(item.index + '\u0001' + item.value + '\u0001' + item.text + '\u0001' + (item.disabled ? '1' : '0'));
    }
    return { options: raw, signature: sig.join('\u0002') };
  }

  function isNodeInPopup(node) {
    if (!node) return false;
    var el = node.nodeType === 1 ? node : node.parentElement;
    return Boolean(el && el.closest && el.closest('.pk-popup'));
  }

  function findSelectForNode(node) {
    if (!node) return null;
    var el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return null;
    if (el.tagName === 'SELECT') return el;
    return el.closest ? el.closest('select') : null;
  }

  function Picker(select) {
    this.select = select;
    this.uid = 'pk-' + (++uidCounter);
    this.options = [];
    this.signature = null;
    this.filtered = [];
    this.optionEls = [];
    this.activeEl = null;
    this.activeFilteredIndex = -1;
    this.open = false;
    this.editing = false;
    this.query = '';
    this.composing = false;
    this.blurTimer = 0;
    this.popupPointerDown = false;
    this.lastValue = select.value;
    this.lastIndex = select.selectedIndex;
    this.destroyed = false;

    var labelText = labelForSelect(select);

    var wrapper = document.createElement('span');
    wrapper.className = 'pk-picker';

    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'pk-input';
    input.placeholder = '输入项目名搜索';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-haspopup', 'listbox');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', this.uid + '-list');
    if (labelText) input.setAttribute('aria-label', labelText);

    var toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'pk-toggle';
    toggle.tabIndex = -1;
    toggle.setAttribute('aria-hidden', 'true');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', '展开项目选项');

    var popup = document.createElement('div');
    popup.className = 'pk-popup';
    popup.hidden = true;
    popup.setAttribute('data-picker-popup', this.uid);

    var list = document.createElement('div');
    list.className = 'pk-list';
    list.id = this.uid + '-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', (labelText || '项目') + ' 候选');

    var empty = document.createElement('div');
    empty.className = 'pk-empty';
    empty.hidden = true;
    empty.setAttribute('role', 'status');

    popup.appendChild(list);
    popup.appendChild(empty);

    this.wrapper = wrapper;
    this.input = input;
    this.toggle = toggle;
    this.popup = popup;
    this.list = list;
    this.empty = empty;

    this.onFocus = this.onFocus.bind(this);
    this.onInputClick = this.onInputClick.bind(this);
    this.onInput = this.onInput.bind(this);
    this.onCompositionStart = this.onCompositionStart.bind(this);
    this.onCompositionEnd = this.onCompositionEnd.bind(this);
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onBlur = this.onBlur.bind(this);
    this.onToggleMouseDown = this.onToggleMouseDown.bind(this);
    this.onToggleClick = this.onToggleClick.bind(this);
    this.onPopupMouseDown = this.onPopupMouseDown.bind(this);
    this.onPopupPointerDown = this.onPopupPointerDown.bind(this);
    this.onOptionClick = this.onOptionClick.bind(this);
    this.onPointerMove = this.onPointerMove.bind(this);
    this.onSelectChange = this.onSelectChange.bind(this);

    var parent = select.parentNode;
    if (!parent) return;
    parent.insertBefore(wrapper, select);
    wrapper.appendChild(input);
    wrapper.appendChild(toggle);
    wrapper.appendChild(select);
    select.classList.add('pk-native');
    document.body.appendChild(popup);
    this.refresh();

    input.addEventListener('focus', this.onFocus);
    input.addEventListener('click', this.onInputClick);
    input.addEventListener('input', this.onInput);
    input.addEventListener('compositionstart', this.onCompositionStart);
    input.addEventListener('compositionend', this.onCompositionEnd);
    input.addEventListener('keydown', this.onKeyDown);
    input.addEventListener('blur', this.onBlur);
    toggle.addEventListener('mousedown', this.onToggleMouseDown);
    toggle.addEventListener('click', this.onToggleClick);
    popup.addEventListener('mousedown', this.onPopupMouseDown);
    popup.addEventListener('pointerdown', this.onPopupPointerDown);
    list.addEventListener('click', this.onOptionClick);
    list.addEventListener('pointermove', this.onPointerMove);
    select.addEventListener('change', this.onSelectChange);

    var self = this;
    this.selectObserver = new MutationObserver(function (records) {
      if (self.destroyed) return;
      for (var i = 0; i < records.length; i += 1) {
        var rec = records[i];
        if (rec.type === 'attributes' && rec.target === select && rec.attributeName === 'disabled') continue;
        self.refresh();
        return;
      }
    });
    this.selectObserver.observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'label', 'value', 'selected']
    });
  }

  Picker.prototype.selectedLabel = function () {
    var idx = this.select.selectedIndex;
    for (var i = 0; i < this.options.length; i += 1) {
      if (this.options[i].index === idx) return this.options[i].display;
    }
    return this.select.value || '';
  };

  Picker.prototype.restoreInputText = function () {
    var label = this.selectedLabel();
    if (this.input.value !== label) this.input.value = label;
  };

  Picker.prototype.activeOriginalIndex = function () {
    if (this.activeFilteredIndex >= 0 && this.filtered[this.activeFilteredIndex]) {
      return this.filtered[this.activeFilteredIndex].opt.index;
    }
    return undefined;
  };

  Picker.prototype.clearBlurTimer = function () {
    if (this.blurTimer) {
      window.clearTimeout(this.blurTimer);
      this.blurTimer = 0;
    }
  };

  Picker.prototype.refresh = function (preferredOriginalIndex) {
    if (this.destroyed || !this.select.isConnected) return;
    var parsed = parseOptions(this.select);
    var changed = parsed.signature !== this.signature;
    if (changed || !this.signature) {
      this.options = parsed.options;
      this.signature = parsed.signature;
    }
    var value = this.select.value;
    var idx = this.select.selectedIndex;
    var external = value !== this.lastValue || idx !== this.lastIndex;
    var label = this.selectedLabel();
    if (external) {
      this.lastValue = value;
      this.lastIndex = idx;
      this.editing = false;
      this.query = '';
    }
    if (!this.editing && this.input.value !== label) this.input.value = label;
    if (this.open) {
      if (changed || external) {
        var preferred;
        if (external) preferred = idx;
        else if (arguments.length > 0 && typeof preferredOriginalIndex === 'number') preferred = preferredOriginalIndex;
        else preferred = this.activeOriginalIndex();
        this.render(preferred);
      }
      this.positionPopup();
    }
  };

  Picker.prototype.defaultActiveIndex = function (query) {
    var i;
    if (!query) {
      var selectedIndex = this.select.selectedIndex;
      for (i = 0; i < this.filtered.length; i += 1) {
        if (this.filtered[i].opt.index === selectedIndex && !this.filtered[i].opt.disabled) return i;
      }
      for (i = 0; i < this.filtered.length; i += 1) {
        if (!this.filtered[i].opt.disabled) return i;
      }
      return -1;
    }
    for (i = 0; i < this.filtered.length; i += 1) {
      var item = this.filtered[i];
      if (item.opt.value !== '' && item.matched && !item.opt.disabled) return i;
    }
    return -1;
  };

  Picker.prototype.setActiveIndex = function (index, scroll) {
    if (this.activeEl) this.activeEl.classList.remove('pk-option-active');
    var valid = index >= 0 && index < this.filtered.length && !this.filtered[index].opt.disabled;
    this.activeFilteredIndex = valid ? index : -1;
    if (!valid) {
      this.activeEl = null;
      this.input.removeAttribute('aria-activedescendant');
      return;
    }
    var el = this.optionEls[this.activeFilteredIndex];
    if (!el) {
      this.activeFilteredIndex = -1;
      this.activeEl = null;
      this.input.removeAttribute('aria-activedescendant');
      return;
    }
    this.activeEl = el;
    el.classList.add('pk-option-active');
    this.input.setAttribute('aria-activedescendant', el.id);
    if (scroll) this.scrollOptionIntoView(el);
  };

  Picker.prototype.scrollOptionIntoView = function (el) {
    var list = this.list;
    var top = el.offsetTop;
    var bottom = top + el.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTop = top;
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  };

  Picker.prototype.render = function (preferredOriginalIndex) {
    var q = normalize(this.query);
    var filtered = [];
    var realMatches = 0;
    for (var i = 0; i < this.options.length; i += 1) {
      var opt = this.options[i];
      if (!q) {
        filtered.push({ opt: opt, pinned: opt.value === '', matched: true });
      } else {
        var matched = opt.value !== '' && fuzzyMatch(opt.text, q);
        if (matched) {
          filtered.push({ opt: opt, pinned: false, matched: true });
          realMatches += 1;
        } else if (opt.value === '') {
          filtered.push({ opt: opt, pinned: true, matched: false });
        }
      }
    }

    this.list.replaceChildren();
    this.optionEls = [];
    this.activeEl = null;
    this.activeFilteredIndex = -1;
    this.filtered = filtered;

    var fragment = document.createDocumentFragment();
    for (var j = 0; j < filtered.length; j += 1) {
      var o = filtered[j].opt;
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pk-option';
      button.id = this.uid + '-opt-' + j;
      button.tabIndex = -1;
      button.setAttribute('role', 'option');
      button.dataset.pkIndex = String(j);
      var selected = this.select.selectedIndex === o.index;
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) button.classList.add('pk-option-selected');
      if (o.value === '') button.classList.add('pk-option-empty');
      if (o.disabled) {
        button.disabled = true;
        button.classList.add('pk-option-disabled');
        button.setAttribute('aria-disabled', 'true');
      }
      button.textContent = o.display;
      fragment.appendChild(button);
      this.optionEls.push(button);
    }
    this.list.appendChild(fragment);

    var showEmpty = q ? realMatches === 0 : this.options.length === 0;
    if (showEmpty) {
      this.empty.textContent = q ? '未找到匹配项目' : '暂无可选项目';
      this.empty.hidden = false;
    } else {
      this.empty.textContent = '';
      this.empty.hidden = true;
    }
    this.list.hidden = filtered.length === 0;

    var activeIndex = -1;
    if (typeof preferredOriginalIndex === 'number') {
      for (var k = 0; k < filtered.length; k += 1) {
        if (filtered[k].opt.index === preferredOriginalIndex) {
          activeIndex = k;
          break;
        }
      }
    }
    if (activeIndex < 0 || filtered[activeIndex].opt.disabled) {
      activeIndex = this.defaultActiveIndex(q);
    }
    this.setActiveIndex(activeIndex, true);
  };

  Picker.prototype.positionPopup = function () {
    if (!this.open) return;
    var popup = this.popup;
    var input = this.input;
    var rect = input.getBoundingClientRect();
    var vv = window.visualViewport;
    var vw = (vv && vv.width) || document.documentElement.clientWidth || window.innerWidth || 320;
    var vh = (vv && vv.height) || window.innerHeight || document.documentElement.clientHeight || 480;
    var vx = vv && typeof vv.offsetLeft === 'number' ? vv.offsetLeft : 0;
    var vy = vv && typeof vv.offsetTop === 'number' ? vv.offsetTop : 0;
    var margin = 8;
    var gap = 4;
    var maxWidth = Math.max(120, vw - margin * 2);
    var width = Math.min(Math.max(rect.width, 200), maxWidth);
    var left = Math.max(vx + margin, Math.min(rect.left, vx + vw - margin - width));

    applyPopupGeometry(popup, width, left, 0, 360);
    var naturalHeight = popup.offsetHeight;
    var spaceBelow = Math.max(0, (vy + vh) - margin - (rect.bottom + gap));
    var spaceAbove = Math.max(0, (rect.top - gap) - (vy + margin));
    var placeBelow;
    if (spaceBelow >= naturalHeight) placeBelow = true;
    else if (spaceAbove >= naturalHeight) placeBelow = false;
    else placeBelow = spaceBelow >= spaceAbove;

    var available = placeBelow ? spaceBelow : spaceAbove;
    var maxHeight = Math.max(48, Math.min(360, available));
    applyPopupGeometry(popup, width, left, 0, maxHeight);

    var height = popup.offsetHeight;
    var top;
    if (placeBelow) {
      top = rect.bottom + gap;
      if (top + height > vy + vh - margin) top = Math.max(vy + margin, vy + vh - margin - height);
    } else {
      top = rect.top - gap - height;
      if (top < vy + margin) top = vy + margin;
      if (top + height > vy + vh - margin) top = Math.max(vy + margin, vy + vh - margin - height);
    }
    applyPopupGeometry(popup, width, left, top, maxHeight);
  };

  Picker.prototype.showPopup = function (preferredOriginalIndex) {
    if (this.destroyed || !this.select.isConnected || isDisabled(this.select)) return;
    if (openController && openController !== this) openController.closePopup(true);
    openController = this;
    this.open = true;
    this.popup.hidden = false;
    this.popup.classList.add('pk-active-popup');
    this.input.setAttribute('aria-expanded', 'true');
    this.toggle.setAttribute('aria-expanded', 'true');
    this.render(preferredOriginalIndex);
    this.positionPopup();
  };

  Picker.prototype.closePopup = function (restore) {
    this.clearBlurTimer();
    this.open = false;
    this.popup.hidden = true;
    this.popup.classList.remove('pk-active-popup');
    this.popupPointerDown = false;
    this.input.setAttribute('aria-expanded', 'false');
    this.toggle.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
    if (this.activeEl) {
      this.activeEl.classList.remove('pk-option-active');
      this.activeEl = null;
    }
    this.activeFilteredIndex = -1;
    if (openController === this) openController = null;
    if (restore) {
      this.editing = false;
      this.query = '';
      this.restoreInputText();
      if (document.activeElement === this.input) {
        try { this.input.select(); } catch (e) { /* ignore */ }
      }
    }
  };

  Picker.prototype.mountUserEditing = function () {
    this.refresh();
    this.editing = true;
    this.query = '';
    this.input.value = '';
    this.showPopup(this.select.selectedIndex);
  };

  Picker.prototype.choose = function (filteredIndex) {
    var item = this.filtered[filteredIndex];
    if (!item || item.opt.disabled) return;
    var opt = item.opt;
    var oldIndex = this.select.selectedIndex;
    var oldValue = this.select.value;
    try { this.select.selectedIndex = opt.index; } catch (e) { this.select.value = opt.value; }
    var changed = this.select.selectedIndex !== oldIndex || this.select.value !== oldValue;
    this.lastValue = this.select.value;
    this.lastIndex = this.select.selectedIndex;
    this.editing = false;
    this.query = '';
    this.restoreInputText();
    this.closePopup(false);
    if (document.activeElement === this.input) {
      try { this.input.select(); } catch (e) { /* ignore */ }
    }
    if (changed) {
      try {
        this.select.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) { /* ignore */ }
    }
  };

  Picker.prototype.moveActive = function (delta) {
    var count = this.filtered.length;
    if (!count) return;
    var i = this.activeFilteredIndex;
    if (i < 0) i = delta > 0 ? -1 : count;
    for (var step = 0; step < count; step += 1) {
      i = (i + delta + count) % count;
      if (!this.filtered[i].opt.disabled) {
        this.setActiveIndex(i, true);
        return;
      }
    }
  };

  Picker.prototype.onFocus = function () {
    this.clearBlurTimer();
    if (this.destroyed) return;
    this.mountUserEditing();
  };

  Picker.prototype.onInputClick = function () {
    this.clearBlurTimer();
    if (!this.open && !this.destroyed) this.mountUserEditing();
  };

  Picker.prototype.onInput = function (event) {
    if (this.composing || (event && event.isComposing)) return;
    this.editing = true;
    this.query = this.input.value;
    if (!this.open) {
      this.refresh();
      this.showPopup(undefined);
    } else {
      this.render(undefined);
      this.positionPopup();
    }
  };

  Picker.prototype.onCompositionStart = function () {
    this.composing = true;
  };

  Picker.prototype.onCompositionEnd = function () {
    this.composing = false;
    this.editing = true;
    this.query = this.input.value;
    if (!this.open) {
      this.refresh();
      this.showPopup(undefined);
    } else {
      this.render(undefined);
      this.positionPopup();
    }
  };

  Picker.prototype.onKeyDown = function (event) {
    if (this.composing || event.isComposing || event.keyCode === 229) return;
    var key = event.key;
    if (key === 'Escape' || key === 'Esc') {
      if (this.open) {
        event.preventDefault();
        event.stopPropagation();
        this.closePopup(true);
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      if (!this.open) this.mountUserEditing();
      this.moveActive(key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (!this.open) {
        this.mountUserEditing();
        return;
      }
      if (this.activeFilteredIndex >= 0) this.choose(this.activeFilteredIndex);
      return;
    }
    if (key === 'Tab') {
      if (this.open) this.closePopup(true);
    }
  };

  Picker.prototype.onBlur = function () {
    var self = this;
    this.clearBlurTimer();
    if (this.popupPointerDown) return;
    this.blurTimer = window.setTimeout(function () {
      self.blurTimer = 0;
      if (self.destroyed) return;
      if (document.activeElement === self.input) return;
      if (self.popupPointerDown) return;
      if (self.open) {
        self.closePopup(true);
      } else {
        self.editing = false;
        self.query = '';
        self.restoreInputText();
      }
    }, 180);
  };

  Picker.prototype.onToggleMouseDown = function (event) {
    event.preventDefault();
  };

  Picker.prototype.onToggleClick = function (event) {
    event.preventDefault();
    event.stopPropagation();
    this.clearBlurTimer();
    if (this.open) {
      this.closePopup(true);
      return;
    }
    if (document.activeElement !== this.input) {
      this.input.focus();
    } else {
      this.mountUserEditing();
    }
  };

  Picker.prototype.onPopupMouseDown = function (event) {
    var target = event.target;
    if (target && target.closest && target.closest('.pk-option')) event.preventDefault();
  };

  Picker.prototype.onPopupPointerDown = function () {
    this.popupPointerDown = true;
  };

  Picker.prototype.onOptionClick = function (event) {
    var target = event.target;
    var button = target && target.closest ? target.closest('.pk-option') : null;
    if (!button || !this.list.contains(button)) return;
    var index = parseInt(button.dataset.pkIndex, 10);
    if (isNaN(index)) return;
    this.clearBlurTimer();
    this.choose(index);
  };

  Picker.prototype.onPointerMove = function (event) {
    if (event.pointerType === 'touch') return;
    var target = event.target;
    var button = target && target.closest ? target.closest('.pk-option') : null;
    if (!button || !this.list.contains(button)) return;
    var index = parseInt(button.dataset.pkIndex, 10);
    if (isNaN(index) || index === this.activeFilteredIndex) return;
    if (this.filtered[index] && !this.filtered[index].opt.disabled) this.setActiveIndex(index, false);
  };

  Picker.prototype.onSelectChange = function () {
    if (!this.destroyed) this.refresh();
  };

  Picker.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearBlurTimer();
    if (openController === this) openController = null;
    if (this.selectObserver) {
      this.selectObserver.disconnect();
      this.selectObserver = null;
    }
    this.select.removeEventListener('change', this.onSelectChange);
    if (this.popup) this.popup.classList.remove('pk-active-popup');
    if (this.popup && this.popup.parentNode) this.popup.parentNode.removeChild(this.popup);
    var select = this.select;
    var wrapper = this.wrapper;
    if (wrapper) {
      if (select.parentNode === wrapper && wrapper.parentNode) wrapper.parentNode.insertBefore(select, wrapper);
      if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
    }
    if (select.classList && select.classList.contains('pk-native')) select.classList.remove('pk-native');
    controllers.delete(select);
    this.open = false;
  };

  function enhance(select) {
    if (!select || !select.parentNode || controllers.has(select)) return null;
    if (!matchesSelect(select) || isDisabled(select)) return null;
    if (select.closest && select.closest('.pk-picker')) return null;
    var picker = new Picker(select);
    controllers.set(select, picker);
    return picker;
  }

  function scanAll() {
    var nodes = document.querySelectorAll(SELECTOR);
    for (var i = 0; i < nodes.length; i += 1) {
      var select = nodes[i];
      if (controllers.has(select) || isDisabled(select)) continue;
      if (select.closest && select.closest('.pk-picker')) continue;
      enhance(select);
    }
  }

  function syncAll() {
    controllers.forEach(function (picker, select) {
      if (!select.isConnected || !picker.wrapper.isConnected || select.parentNode !== picker.wrapper || !matchesSelect(select) || isDisabled(select)) {
        picker.destroy();
      }
    });
    scanAll();
    controllers.forEach(function (picker) {
      picker.refresh();
    });
  }

  function onMutations(records) {
    var relevant = false;
    for (var i = 0; i < records.length; i += 1) {
      var rec = records[i];
      if (isNodeInPopup(rec.target)) continue;
      if (rec.type === 'childList') {
        var targetSelect = findSelectForNode(rec.target);
        if (targetSelect && controllers.has(targetSelect)) continue;
        var added = rec.addedNodes || [];
        var removed = rec.removedNodes || [];
        var count = added.length + removed.length;
        if (count > 0) {
          var onlyPopup = true;
          var j;
          for (j = 0; j < added.length; j += 1) {
            if (!isNodeInPopup(added[j])) { onlyPopup = false; break; }
          }
          if (onlyPopup) {
            for (j = 0; j < removed.length; j += 1) {
              if (!isNodeInPopup(removed[j])) { onlyPopup = false; break; }
            }
          }
          if (onlyPopup) continue;
        }
      }
      relevant = true;
      break;
    }
    if (relevant) syncAll();
  }

  function onDocPointerDown(event) {
    if (!openController) return;
    var target = event.target;
    if (openController.wrapper.contains(target) || openController.popup.contains(target)) return;
    openController.closePopup(true);
    openController = null;
  }

  function onDocPointerUp() {
    if (openController) openController.popupPointerDown = false;
  }

  function onAnyScroll(event) {
    if (!openController || !openController.open) return;
    var target = event && event.target;
    if (target && target.nodeType && openController.popup.contains(target)) return;
    openController.positionPopup();
  }

  function repositionOpen() {
    if (openController && openController.open) openController.positionPopup();
  }

  function onReset(event) {
    var target = event && event.target;
    if (!target || target.tagName !== 'FORM') return;
    window.setTimeout(function () {
      controllers.forEach(function (picker) { picker.refresh(); });
    }, 0);
  }

  function start() {
    if (started) return;
    started = true;
    scanAll();
    docObserver = new MutationObserver(onMutations);
    docObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'name', 'data-key']
    });
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('pointerup', onDocPointerUp, true);
    document.addEventListener('pointercancel', onDocPointerUp, true);
    document.addEventListener('scroll', onAnyScroll, true);
    document.addEventListener('reset', onReset, true);
    window.addEventListener('resize', repositionOpen);
    window.addEventListener('orientationchange', repositionOpen);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', repositionOpen);
      window.visualViewport.addEventListener('scroll', repositionOpen);
    }
  }

  ensureStylesheet();

  if (window.ProjectPicker && typeof window.ProjectPicker === 'object' && !window.ProjectPicker.__pickerV2) {
    /* keep an existing host object intact */
  } else if (!window.ProjectPicker || window.ProjectPicker.__pickerV2) {
    window.ProjectPicker = { refresh: syncAll, __pickerV2: true };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
