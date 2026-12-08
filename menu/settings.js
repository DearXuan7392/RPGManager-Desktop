// settings.js —— 桌面端设置：数据统一放在应用目录下的 data/settings.json
// nodeFs / nodePath / core / APP_ROOT 由 index.html 内联脚本提供

const APP_DATA_DIR = nodePath.join(APP_ROOT, 'data');
const SETTINGS_FILE = nodePath.join(APP_DATA_DIR, 'settings.json');

const DEFAULT_SETTINGS = {
    cheatMenu: true,
    appearance: {
        background: 'title',   // off / title / blur
        cardCover: 'title',    // off / icon / title / blur
        listSize: 'small',     // small / medium / large
        layout: 'fixed5'       // fixed5 / fill
    },
    webdav: {
        enabled: false,
        url: '',
        username: '',
        password: '',
        autoBackup: true
    }
};

function pick(value, allowed, fallback) {
    return allowed.indexOf(value) >= 0 ? value : fallback;
}

/** 兼容旧配置的 coverMode / listMode */
function normalizeAppearance(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    if (src.background || src.cardCover || src.listSize || src.layout) {
        return {
            background: pick(src.background, ['off', 'title', 'blur'], 'title'),
            cardCover: pick(src.cardCover, ['off', 'icon', 'title', 'blur'], 'title'),
            listSize: pick(src.listSize, ['small', 'medium', 'large'], 'small'),
            layout: pick(src.layout, ['fixed5', 'fill'], 'fixed5')
        };
    }
    const oldCover = pick(src.coverMode, ['off', 'blur', 'title'], 'title');
    return {
        background: oldCover === 'title' ? 'title' : oldCover,
        cardCover: oldCover === 'title' ? 'title' : oldCover,
        listSize: 'small',
        layout: src.listMode === 'single' ? 'fill' : 'fixed5'
    };
}

function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const w = src.webdav && typeof src.webdav === 'object' ? src.webdav : {};
    return {
        cheatMenu: src.cheatMenu !== false,
        appearance: normalizeAppearance(src.appearance || src),
        webdav: {
            enabled: !!w.enabled,
            url: typeof w.url === 'string' ? w.url : '',
            username: typeof w.username === 'string' ? w.username : '',
            password: typeof w.password === 'string' ? w.password : '',
            autoBackup: w.autoBackup !== false
        }
    };
}

function readSettings() {
    try {
        return normalizeSettings(JSON.parse(nodeFs.readFileSync(SETTINGS_FILE, 'utf8')));
    } catch (e) {
        return normalizeSettings(DEFAULT_SETTINGS);
    }
}

let currentSettings = readSettings();

const BODY_CLASSES = [
    'bg-off', 'bg-title', 'bg-blur',
    'card-cover-off', 'card-cover-icon', 'card-cover-title', 'card-cover-blur',
    'list-small', 'list-medium', 'list-large',
    'layout-fixed5', 'layout-fill'
];

function applySettings(settings) {
    try {
        BODY_CLASSES.forEach(function (c) { document.body.classList.remove(c); });
        const a = settings.appearance;
        document.body.classList.add('bg-' + a.background);
        document.body.classList.add('card-cover-' + a.cardCover);
        document.body.classList.add('list-' + a.listSize);
        document.body.classList.add('layout-' + a.layout);
    } catch (e) {
        console.error('[设置] 应用外观设置失败:', e);
    }
}

window.AppSettings = {
    dataDir: APP_DATA_DIR,
    file: SETTINGS_FILE,
    get: function () { return currentSettings; },
    save: function (next) {
        const previousCover = currentSettings.appearance.cardCover;
        currentSettings = normalizeSettings(next);
        try {
            nodeFs.mkdirSync(APP_DATA_DIR, { recursive: true });
            nodeFs.writeFileSync(SETTINGS_FILE, JSON.stringify(currentSettings, null, 2), 'utf8');
        } catch (e) {
            console.error('[设置] 保存失败:', e);
        }
        applySettings(currentSettings);
        // 卡片封面的形态在卡片创建时决定，改了就重建列表
        if (previousCover !== currentSettings.appearance.cardCover && window.loadGameList) {
            window.loadGameList();
        }
        if (window.CloudSync && typeof window.CloudSync.reconfigure === 'function') {
            window.CloudSync.reconfigure();
        }
    },
    openUI: function () { openSettings(); },
    closeUI: function () { closeSettings(); }
};

// ---------------------------------------------------------------------------
// 设置界面
// ---------------------------------------------------------------------------

function settingsEl(id) {
    return document.getElementById(id);
}

function setResult(text, isError) {
    const el = settingsEl('settings-test-result');
    if (!el) return;
    el.innerText = text;
    if (isError !== undefined) el.style.color = isError ? '#ff8a80' : '#8ce99a';
}

function openSettings() {
    const s = currentSettings;
    const fields = {
        'set-cheat-menu': s.cheatMenu,
        'set-background': s.appearance.background,
        'set-card-cover': s.appearance.cardCover,
        'set-list-size': s.appearance.listSize,
        'set-layout': s.appearance.layout,
        'set-webdav-enabled': s.webdav.enabled,
        'set-webdav-url': s.webdav.url,
        'set-webdav-user': s.webdav.username,
        'set-webdav-password': s.webdav.password,
        'set-webdav-autobackup': s.webdav.autoBackup
    };
    Object.keys(fields).forEach(function (id) {
        const el = settingsEl(id);
        if (!el) return;
        if (el.type === 'checkbox') el.checked = !!fields[id];
        else el.value = fields[id];
        syncSelect(el);
    });
    setResult('');
    const modal = settingsEl('settings-modal');
    if (modal) modal.style.display = 'flex';
}

function closeSettings() {
    closeAllSelects();
    const modal = settingsEl('settings-modal');
    if (modal) modal.style.display = 'none';
}

function collectSettings() {
    const val = function (id) {
        const el = settingsEl(id);
        return el ? el.value : '';
    };
    const checked = function (id) {
        const el = settingsEl(id);
        return !!(el && el.checked);
    };
    return {
        cheatMenu: checked('set-cheat-menu'),
        appearance: {
            background: val('set-background'),
            cardCover: val('set-card-cover'),
            listSize: val('set-list-size'),
            layout: val('set-layout')
        },
        webdav: {
            enabled: checked('set-webdav-enabled'),
            url: val('set-webdav-url').trim(),
            username: val('set-webdav-user'),
            password: val('set-webdav-password'),
            autoBackup: checked('set-webdav-autobackup')
        }
    };
}

function bind(id, handler) {
    const el = settingsEl(id);
    if (!el) {
        console.warn('[设置] 找不到按钮:', id);
        return;
    }
    el.addEventListener('click', handler);
}

bind('settings-btn', openSettings);
bind('close-settings', closeSettings);
bind('btn-cancel-settings', closeSettings);

bind('btn-save-settings', function () {
    const next = collectSettings();
    if (next.webdav.enabled && !next.webdav.url) {
        setResult('请填写 WebDAV 地址', true);
        return;
    }
    window.AppSettings.save(next);
    closeSettings();
});

bind('btn-test-webdav', function () {
    const cfg = collectSettings().webdav;
    if (!cfg.url) {
        setResult('请填写 WebDAV 地址', true);
        return;
    }
    setResult('正在连接…', false);
    WebDAV.test(cfg).then(function () {
        setResult('连接成功', false);
    }, function (e) {
        setResult('连接失败：' + e.message, true);
    });
});

applySettings(currentSettings);

// ---------------------------------------------------------------------------
// 自定义下拉框：原生 select 的下拉列表由系统绘制，包一层带动画的控件
// ---------------------------------------------------------------------------

function syncSelect(select) {
    if (!select || !select.__widget) return;
    const opt = select.options[select.selectedIndex];
    select.__label.textContent = opt ? opt.textContent : '';
    select.__widget.querySelectorAll('.ui-select-option').forEach(function (item) {
        item.classList.toggle('selected', item.dataset.value === select.value);
    });
}

function closeAllSelects(except) {
    document.querySelectorAll('.ui-select.open').forEach(function (widget) {
        if (widget === (except && except.__widget)) return;
        widget.classList.remove('open', 'up');
    });
}

function closeSelect(select) {
    if (!select || !select.__widget) return;
    select.__widget.classList.remove('open', 'up');
}

function enhanceSelect(select) {
    if (!select || select.__widget) return;

    const widget = document.createElement('div');
    widget.className = 'ui-select';

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'ui-select-trigger';

    const label = document.createElement('span');
    label.className = 'ui-select-label';

    const arrow = document.createElement('span');
    arrow.className = 'ui-select-arrow';

    trigger.appendChild(label);
    trigger.appendChild(arrow);

    const menu = document.createElement('div');
    menu.className = 'ui-select-menu';

    Array.prototype.forEach.call(select.options, function (opt) {
        const item = document.createElement('div');
        item.className = 'ui-select-option';
        item.dataset.value = opt.value;
        item.textContent = opt.textContent;
        item.addEventListener('click', function (e) {
            e.stopPropagation();
            select.value = opt.value;
            syncSelect(select);
            closeSelect(select);
            select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        menu.appendChild(item);
    });

    widget.appendChild(trigger);
    widget.appendChild(menu);
    select.parentNode.insertBefore(widget, select.nextSibling);
    select.style.display = 'none';

    select.__widget = widget;
    select.__label = label;
    widget.__select = select;

    trigger.addEventListener('click', function (e) {
        e.stopPropagation();
        if (widget.classList.contains('open')) {
            closeSelect(select);
            return;
        }
        closeAllSelects(select);
        widget.classList.add('open');
        const rect = widget.getBoundingClientRect();
        const menuHeight = menu.offsetHeight || 180;
        widget.classList.toggle('up', rect.bottom + menuHeight + 12 > window.innerHeight);
    });

    syncSelect(select);
}

document.querySelectorAll('select.ui-enhance').forEach(enhanceSelect);
document.addEventListener('click', function () { closeAllSelects(); });

// ---------------------------------------------------------------------------
// 输入体验：弹窗里点击输入框自动全选
// ---------------------------------------------------------------------------

document.addEventListener('focusin', function (e) {
    const el = e.target;
    if (!el || el.tagName !== 'INPUT') return;
    if (['text', 'password', 'number'].indexOf(el.type) < 0) return;
    try { el.select(); } catch (err) { }
});
