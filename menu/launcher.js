const GAMES_DIR = nodePath.join(process.cwd(), 'games');
const gameListContainer = document.getElementById('game-list');

/**
 * 启动游戏：不做整页跳转，把游戏挂到菜单页内的 iframe 中，
 * 这样菜单页（以及注入器）能一直活着。
 */
function launchGame(gamePath, gameName) {
    const name = gameName || nodePath.basename(gamePath);
    if (window.CloudSync && window.CloudSync.isBlocked(name)) {
        alert(window.CloudSync.blockedText(name) || '该游戏的存档正在同步，请稍候');
        return;
    }

    const saveDirPath = nodePath.resolve(gamePath, 'save');
    if (!nodeFs.existsSync(saveDirPath)) {
        nodeFs.mkdirSync(saveDirPath);
    }

    // 让游戏内的 require / 相对路径以游戏目录为准，与直接启动该游戏保持一致
    process.chdir(gamePath);
    process.mainModule.filename = nodePath.resolve(gamePath, 'index.html');
    process.execPath = nodePath.resolve(gamePath, 'nw.exe');

    if (window.CloudSync) window.CloudSync.watchGame(name, gamePath);
    patchProcessExit(window);
    mountGameFrame(gamePath);
}

function scanGames() {
    if (!nodeFs.existsSync(GAMES_DIR)) {
        nodeFs.mkdirSync(GAMES_DIR);
    }

    const games = require('../core').scanGames(GAMES_DIR);
    gameListContainer.innerHTML = '';

    games.forEach(game => {
        createGameCard(game.name, game.root);
    });

    if (games.length === 0) {
        gameListContainer.innerHTML = '<p id="no-games">未在 games 文件夹下找到有效的 RPG Maker 游戏 (目录需包含 index.html)</p>';
    }
}

window.loadGameList = function () {
    scanGames();
};

window.addEventListener('keydown', function (e) {
    if (e.key === 'F5') {
        e.preventDefault(); // 阻止 NW.js 默认刷新整个页面的动作
        console.log("[刷新器] 侦测到 F5，正在刷新游戏列表...");
        scanGames();
    }
});

scanGames();

// 设置加载后启动云同步检查；状态变化时刷新卡片上的同步标记
if (window.CloudSync) {
    window.CloudSync.start(function () { scanGames(); });
}
