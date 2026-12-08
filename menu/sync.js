// sync.js —— WebDAV 存档同步
// 规则：只在主页面下载；游戏内只监听 save 目录并立即上传存档文件。

const SYNC_DATA_DIR = nodePath.join(APP_ROOT, 'data');
const SYNC_STATE_FILE = nodePath.join(SYNC_DATA_DIR, 'sync-state.json');

function loadSyncState() {
    try {
        const raw = JSON.parse(nodeFs.readFileSync(SYNC_STATE_FILE, 'utf8'));
        return raw && typeof raw === 'object' && raw.games ? raw : { games: {} };
    } catch (e) {
        return { games: {} };
    }
}

let syncState = loadSyncState();
let cfg = null;
let enabled = false;
let scanning = false;
let initialScanDone = false;
let aborted = false;
let controller = null;
let blocked = new Set();
let statusText = '未启用';
let lastError = '';
let onChange = null;
let controllerForWatch = null;

const watchers = new Map();     // gameRoot -> { watcher, timer, gameName }
const uploadQueue = new Map();  // key -> { gameName, gameRoot, file }
let uploading = false;

function saveSyncState() {
    try {
        nodeFs.mkdirSync(SYNC_DATA_DIR, { recursive: true });
        nodeFs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(syncState, null, 2), 'utf8');
    } catch (e) {
        console.error('[同步] 写入状态失败:', e);
    }
}

function notify() {
    if (typeof onChange === 'function') onChange();
}

function isSaveFile(name) {
    return !name.includes('.backup_') && /\.(rpgsave|rmmzsave)$/i.test(name);
}

function localSaves(gameRoot) {
    try {
        return core.listSaves(gameRoot).filter(function (f) { return isSaveFile(f.name); });
    } catch (e) {
        return [];
    }
}

function storedFile(gameName, fileName) {
    const game = syncState.games[gameName];
    return game && game.files ? game.files[fileName] : null;
}

function recordFile(gameName, fileName, info) {
    if (!syncState.games[gameName]) syncState.games[gameName] = { files: {} };
    syncState.games[gameName].files[fileName] = info;
    saveSyncState();
}

function setStatus(text, error) {
    statusText = text;
    lastError = error || '';
    updateSyncUI();
}

function updateSyncUI() {
    const btn = document.getElementById('sync-indicator');
    if (!btn) return;
    btn.style.display = enabled ? '' : 'none';
    btn.classList.toggle('spinning', scanning || uploading);

    const glyph = btn.querySelector('.sync-glyph');
    const active = scanning || uploading || blocked.size > 0;
    glyph.textContent = scanning || uploading ? '↻' : (lastError ? '!' : (active ? '⟳' : '✓'));
    btn.classList.toggle('sync-error', !!lastError);
    btn.title = statusText;

    const text = document.getElementById('sync-status-text');
    if (text) text.innerText = lastError ? (statusText + ' · ' + lastError) : statusText;

    const list = document.getElementById('sync-blocked-list');
    if (list) list.innerText = blocked.size ? Array.from(blocked).join('、') : '无';

    const stopBtn = document.getElementById('sync-stop');
    if (stopBtn) stopBtn.disabled = !scanning && uploadQueue.size === 0 && !uploading;
}

function newController() {
    controllerForWatch = new AbortController();
    return controllerForWatch;
}

async function remoteSaveList(gameName, signal) {
    try {
        const entries = await WebDAV.listDir(cfg, gameName, signal);
        return entries.filter(function (e) { return !e.isDir && isSaveFile(e.name); });
    } catch (e) {
        if (/HTTP 404/.test(e.message)) return [];
        throw e;
    }
}

/** 对比一端存档，返回需要下载 / 需要上传的文件 */
function compareSaves(gameName, localFiles, remoteFiles) {
    const localMap = new Map(localFiles.map(function (f) { return [f.name, f]; }));
    const remoteMap = new Map(remoteFiles.map(function (f) { return [f.name, f]; }));
    const downloads = [];
    const uploads = [];

    remoteMap.forEach(function (remote, name) {
        const local = localMap.get(name);
        if (!local) {
            downloads.push({ name: name, remote: remote });
            return;
        }
        const stored = storedFile(gameName, name);
        if (stored && stored.remoteSize === remote.size &&
            stored.remoteMtimeMs === remote.mtimeMs &&
            stored.localSize === local.size && stored.localMtimeMs === local.mtimeMs) {
            return; // 上次已同步且两端都没变
        }
        const remoteTime = remote.mtimeMs || 0;
        const localTime = local.mtimeMs || 0;
        if (remoteTime > localTime + 3000) {
            downloads.push({ name: name, remote: remote });
        } else if (localTime > remoteTime + 3000 || local.size !== remote.size) {
            uploads.push(local);
        } else if (stored) {
            // 时间接近但记录不一致：以本地为准重传一次，保证远端不落后
            uploads.push(local);
        }
    });

    localMap.forEach(function (local, name) {
        if (!remoteMap.has(name) && cfg.autoBackup) uploads.push(local);
    });

    return { downloads: downloads, uploads: uploads };
}

async function downloadOne(gameName, gameRoot, item, signal) {
    const gameDir = nodePath.join(gameRoot, 'save');
    const data = await WebDAV.download(cfg, gameName + '/' + item.name, signal);
    nodeFs.mkdirSync(gameDir, { recursive: true });
    const target = nodePath.join(gameDir, item.name);
    nodeFs.writeFileSync(target, data);

    let mtimeMs = item.remote.mtimeMs;
    if (mtimeMs && isFinite(mtimeMs)) {
        try { nodeFs.utimesSync(target, new Date(mtimeMs), new Date(mtimeMs)); } catch (e) { }
    } else {
        mtimeMs = Date.now();
    }
    const st = nodeFs.statSync(target);
    recordFile(gameName, item.name, {
        localSize: st.size,
        localMtimeMs: st.mtimeMs,
        remoteSize: item.remote.size,
        remoteMtimeMs: mtimeMs
    });
}

async function scan() {
    if (!enabled || !cfg || scanning) return;
    scanning = true;
    aborted = false;
    blocked = new Set();
    controller = newController();
    initialScanDone = false;
    setStatus('正在检查存档…');
    notify();

    const games = core.scanGames(nodePath.join(APP_ROOT, 'games'));
    const pending = [];
    let succeeded = false;

    try {
        const topEntries = await WebDAV.listDir(cfg, '', controller.signal);
        const remoteGames = new Set(topEntries.filter(function (e) { return e.isDir; }).map(function (e) { return e.name; }));

        for (const game of games) {
            if (aborted) break;
            const locals = localSaves(game.root);
            const remotes = remoteGames.has(game.name)
                ? await remoteSaveList(game.name, controller.signal)
                : [];
            const diff = compareSaves(game.name, locals, remotes);

            diff.downloads.forEach(function (item) {
                pending.push({ gameName: game.name, gameRoot: game.root, item: item, remote: item.remote });
                blocked.add(game.name);
            });
            diff.uploads.forEach(function (local) {
                queueUpload(game.name, game.root, local);
            });
        }
        succeeded = !aborted;
    } catch (e) {
        if (!aborted) setStatus('同步检查失败', e.message);
        console.error('[同步] 检查失败:', e);
    }

    if (aborted) {
        scanning = false;
        controller = null;
        initialScanDone = true;
        blocked.clear();
        setStatus('已停止同步');
        notify();
        return;
    }

    if (!succeeded) {
        // 检查失败时不要再挡住游戏，让玩家用本地存档进入，稍后手动重试
        pending.length = 0;
        blocked.clear();
    }

    if (succeeded) {
        setStatus(pending.length ? ('正在下载 ' + pending.length + ' 个存档…') : '存档已是最新');
        initialScanDone = true;
        notify();
    }

    for (let i = 0; i < pending.length && !aborted; i++) {
        const task = pending[i];
        try {
            await downloadOne(task.gameName, task.gameRoot, task.item, controller.signal);
            setStatus('正在下载存档 ' + (i + 1) + '/' + pending.length + '…');
        } catch (e) {
            if (!aborted) setStatus('下载失败：' + task.gameName + '/' + task.item.name, e.message);
            console.error('[同步] 下载失败:', e);
        }
        if (aborted) break;
        blocked.delete(task.gameName);
        // 同一游戏可能有多个存档，全部下载完再放行
        if (pending.some(function (p) { return p.gameName === task.gameName && p !== task && !p.done; })) {
            blocked.add(task.gameName);
        }
        task.done = true;
        notify();
    }

    scanning = false;
    controller = null;
    initialScanDone = true;
    if (!aborted && !lastError) setStatus(pending.length ? '同步完成' : '存档已是最新');
    notify();
}

let toastTimer = null;

function showSyncToast(msg, isError) {
    const el = document.getElementById('sync-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('error', !!isError);
    el.classList.remove('out');
    el.style.display = 'block';
    // 重启进场动画，连续上传时每次都能看到提示
    el.style.animation = 'none';
    void el.offsetWidth;
    el.style.animation = '';

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
        el.classList.add('out');
        setTimeout(function () {
            el.style.display = 'none';
            el.classList.remove('out');
        }, 250);
    }, 2600);
}

function queueUpload(gameName, gameRoot, file) {
    if (!enabled || !cfg || !cfg.autoBackup) return;
    const key = gameName + '|' + file.name;
    uploadQueue.set(key, { gameName: gameName, gameRoot: gameRoot, file: file });
    updateSyncUI();
    processUploads();
}

async function processUploads() {
    if (uploading) return;
    uploading = true;
    try {
        while (uploadQueue.size) {
            if (!enabled || !cfg) break;
            const key = uploadQueue.keys().next().value;
            const task = uploadQueue.get(key);
            uploadQueue.delete(key);
            updateSyncUI();
            showSyncToast('正在上传 ' + task.gameName + '/' + task.file.name);
            try {
                const data = nodeFs.readFileSync(nodePath.join(task.gameRoot, 'save', task.file.name));
                await WebDAV.mkdir(cfg, task.gameName);
                const headers = await WebDAV.upload(cfg, task.gameName + '/' + task.file.name, data);
                const serverTime = headers && headers.date ? Date.parse(headers.date) : task.file.mtimeMs;
                recordFile(task.gameName, task.file.name, {
                    localSize: task.file.size,
                    localMtimeMs: task.file.mtimeMs,
                    remoteSize: task.file.size,
                    remoteMtimeMs: isFinite(serverTime) ? serverTime : task.file.mtimeMs
                });
                setStatus('已上传 ' + task.file.name);
                showSyncToast('已上传 ' + task.gameName + '/' + task.file.name);
            } catch (e) {
                setStatus('上传失败：' + task.file.name, e.message);
                showSyncToast('上传失败：' + task.gameName + '/' + task.file.name, true);
                console.error('[同步] 上传失败:', e);
            }
            updateSyncUI();
        }
    } finally {
        uploading = false;
        updateSyncUI();
        notify();
    }
}

/** 游戏中：只监听存档变化并上传，绝不下载 */
function watchGame(gameName, gameRoot) {
    if (!enabled || !cfg || !cfg.autoBackup) return;
    unwatchGame(gameRoot);
    const saveDir = nodePath.join(gameRoot, 'save');
    try {
        if (!nodeFs.existsSync(saveDir)) nodeFs.mkdirSync(saveDir, { recursive: true });
    } catch (e) {
        return;
    }

    let timer = null;
    const watcher = nodeFs.watch(saveDir, { persistent: true }, function () {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
            localSaves(gameRoot).forEach(function (file) {
                const stored = storedFile(gameName, file.name);
                if (!stored || stored.localSize !== file.size || stored.localMtimeMs !== file.mtimeMs) {
                    queueUpload(gameName, gameRoot, file);
                }
            });
        }, 200);
    });
    watchers.set(gameRoot, { watcher: watcher, timer: timer, gameName: gameName });
}

function unwatchGame(gameRoot) {
    const entry = watchers.get(gameRoot);
    if (!entry) return;
    try { entry.watcher.close(); } catch (e) { }
    if (entry.timer) clearTimeout(entry.timer);
    watchers.delete(gameRoot);
}

function stop() {
    aborted = true;
    if (controllerForWatch) {
        try { controllerForWatch.abort(); } catch (e) { }
    }
    uploadQueue.clear();
    blocked.clear();
    initialScanDone = true;
    scanning = false;
    setStatus('已停止同步');
    notify();
}

function reconfigure() {
    stop();
    const settings = window.AppSettings.get();
    const webdav = settings.webdav;
    enabled = !!(webdav.enabled && webdav.url);
    cfg = enabled ? Object.assign({}, webdav) : null;
    lastError = '';
    if (!enabled) {
        watchers.forEach(function (_, key) { unwatchGame(key); });
        blocked.clear();
        setStatus('未启用');
        notify();
        return;
    }
    scan();
}

document.getElementById('sync-indicator').addEventListener('click', function () {
    const panel = document.getElementById('sync-panel');
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
});
document.getElementById('sync-close').addEventListener('click', function () {
    document.getElementById('sync-panel').style.display = 'none';
});
document.getElementById('sync-stop').addEventListener('click', stop);
document.getElementById('sync-now').addEventListener('click', function () {
    if (!enabled) {
        setStatus('请先在设置里启用 WebDAV');
        return;
    }
    scan();
});

window.CloudSync = {
    start: function (callback) {
        onChange = callback;
        reconfigure();
    },
    reconfigure: reconfigure,
    scan: scan,
    stop: stop,
    isBlocked: function (gameName) {
        if (!enabled) return false;
        if (!initialScanDone) return true;
        return blocked.has(gameName);
    },
    blockedText: function (gameName) {
        if (!enabled) return '';
        if (!initialScanDone) return '正在检查存档同步…';
        return blocked.has(gameName) ? '正在同步该游戏的存档，请稍候' : '';
    },
    watchGame: watchGame,
    unwatchGame: unwatchGame
};
