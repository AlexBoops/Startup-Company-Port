/* Runs Startup Company (an Electron game) in a normal browser.
 *
 * dest/game.min.js is the original, unmodified. This file supplies what it expects from
 * the desktop: require() for a few Node modules, the window object, and the messages that
 * the hidden "disk" page (disk.min.js) used to send. Files live in memory, so the game's
 * synchronous reads work, and every change is written to IndexedDB. */
(function () {
    'use strict';

    const SAVE_DIR = '/saves/';
    const webview = document.getElementsByTagName('webview')[0];

    // ---------- Files: memory + IndexedDB ----------
    const files = new Map();
    let db = null, pending = Promise.resolve(), askedPersist = false;

    function openDb() {
        return new Promise((resolve, reject) => {
            const r = indexedDB.open('startup-company', 1);
            r.onupgradeneeded = () => r.result.createObjectStore('files');
            r.onerror = () => reject(r.error);
            r.onsuccess = () => {
                db = r.result;
                db.onversionchange = () => db.close();
                const c = db.transaction('files').objectStore('files').openCursor();
                c.onerror = () => reject(c.error);
                c.onsuccess = () => {
                    if (!c.result) return resolve();
                    files.set(c.result.key, c.result.value);
                    c.result.continue();
                };
            };
        });
    }

    function store(change) {
        if (!db) return;
        // The transaction starts right away, so it normally completes even if the page closes.
        const done = new Promise((resolve, reject) => {
            const t = db.transaction('files', 'readwrite');
            change(t.objectStore('files'));
            t.oncomplete = resolve;
            t.onerror = t.onabort = () => reject(t.error || new Error('Browser storage failed'));
        }).catch(e => {
            console.error('Save to browser storage failed', e);
            toGame('saveerror', { error: String(e) });
        });
        pending = Promise.all([pending, done]);
    }

    const enoent = p => Object.assign(new Error(`ENOENT: no such file, '${p}'`), { code: 'ENOENT' });
    const fs = {
        existsSync: p => files.has(p),
        readFileSync(p) { if (!files.has(p)) throw enoent(p); return files.get(p); },
        writeFileSync(p, data) {
            files.set(p, String(data));
            store(s => s.put(String(data), p));
            if (!askedPersist && p.includes('/sg_') && navigator.storage && navigator.storage.persist) {
                askedPersist = true;
                navigator.storage.persist().catch(() => {});
            }
        },
        unlinkSync(p) { if (!files.delete(p)) throw enoent(p); store(s => s.delete(p)); },
        readdirSync: dir => [...files.keys()].filter(k => k.startsWith(dir)).map(k => k.slice(dir.length)).sort()
    };

    // ---------- Continuous autosave: a refresh resumes the running game ----------
    // The snapshot is separate from the player's own saves and never overwrites them. It goes to
    // IndexedDB every few seconds, and also to localStorage when the page is left, because that
    // write is synchronous and cannot be cut off. The newer copy wins at the next start.
    const RESUME = 'resume.json', RESUME_KEY = '/resume', LS_KEY = 'startup-company-resume';
    let lastState = null, lastAt = 0, lastSlotTime = 0, resumeOk = true;

    function pack() { return lastAt + '\n' + lastState; }
    function putResume(value) {
        if (!db) { resumeOk = false; return; }
        try {
            const t = db.transaction('files', 'readwrite');
            t.objectStore('files').put(value, RESUME_KEY);
            t.oncomplete = () => { resumeOk = true; };
            t.onerror = t.onabort = () => { resumeOk = false; console.error('Autosave failed', t.error); };
        } catch (e) { resumeOk = false; console.error('Autosave failed', e); }
    }

    // Takes the state unless the game is halfway through something; then the previous one stands.
    function capture() {
        const root = GetRootScope(), s = root && root.settings, loader = document.getElementById('loading-screen');
        if (!s || !s.started || !s.fileName) return false;
        if (s.gameover) {
            if (lastState !== null) dropResume();
            return false;
        }
        const loading = loader.style.display !== 'none' && !loader.classList.contains('fadeOut');
        if (loading || Game.floorSwitchActive || dragAndDrop.isDragging()) return false;
        const state = JSON.stringify(s);
        if (state === lastState) return false;
        lastState = state;
        lastAt = Date.now();
        return true;
    }
    function dropResume() {
        lastState = null;
        localStorage.removeItem(LS_KEY);
        store(o => o.delete(RESUME_KEY));
    }

    function autosave() {
        const start = performance.now();
        try {
            if (capture()) {
                putResume(pack());
                // Once a minute also refresh this company's entry under "Show auto saves".
                if (Date.now() - lastSlotTime > 60000) {
                    lastSlotTime = Date.now();
                    const s = GetRootScope().settings, name = s.fileName.replace(/(_autosave)?\.json$/, '_autosave.json');
                    fs.writeFileSync(SAVE_DIR + name, JSON.stringify(Object.assign({}, s, { fileName: name, lastSaved: new Date() })));
                }
            }
        } catch (e) { resumeOk = false; console.error('Autosave failed', e); }
        // Large companies take longer to write, so give them more room.
        setTimeout(autosave, Math.max(3000, (performance.now() - start) * 100));
    }

    function saveBeforeLeaving() {
        if (!window.GetRootScope || !GetRootScope()) return;
        try {
            capture();
            if (lastState !== null) {
                const value = pack();
                putResume(value);
                try { localStorage.setItem(LS_KEY, value); } catch (e) { localStorage.removeItem(LS_KEY); } // too big: IndexedDB has it
            }
            if (Game.options) webview.send('save-file', JSON.stringify({ fileName: 'options.json', content: Game.options }));
        } catch (e) { console.error('Autosave failed', e); }
    }
    addEventListener('pagehide', saveBeforeLeaving);
    document.addEventListener('visibilitychange', () => { if (document.hidden) saveBeforeLeaving(); });

    // Called at start: offers the newest usable snapshot to the game as the save to continue.
    function findResume() {
        const copies = [files.get(RESUME_KEY)];
        try { copies.push(localStorage.getItem(LS_KEY)); } catch (e) { /* blocked */ }
        const found = copies.filter(Boolean).map(c => {
            const cut = c.indexOf('\n');
            return { at: +c.slice(0, cut), state: c.slice(cut + 1) };
        }).sort((a, b) => b.at - a.at);
        for (const c of found) {
            try {
                const s = JSON.parse(c.state);
                if (!s.fileName || !s.date || s.gameover) continue;
                files.set(SAVE_DIR + RESUME, c.state);
                return true;
            } catch (e) { console.warn('Unusable autosave copy skipped'); }
        }
        return false;
    }

    // ---------- Window, fullscreen, exit ----------
    let wantFullscreen = false;
    function applyFullscreen() {
        const on = !!document.fullscreenElement;
        if (wantFullscreen === on) return;
        const p = wantFullscreen ? document.documentElement.requestFullscreen({ navigationUI: 'hide' }) : document.exitFullscreen();
        // Esc opens the game's menu, so keep it (hold Esc to leave fullscreen). Chrome/Edge only.
        p.then(() => wantFullscreen && navigator.keyboard && navigator.keyboard.lock && navigator.keyboard.lock(['Escape']))
            .catch(() => {}); // not allowed before the first click: retried in onGesture
    }
    document.addEventListener('fullscreenchange', () => {
        if (!document.fullscreenElement && wantFullscreen) {
            wantFullscreen = false;
            if (Game.options) { Game.options.fullScreen = false; Helpers.SafeApply(); }
        }
    });

    const app = {
        developerMode: false, isJonas: false, failedMods: [],
        openLink: url => window.open(url, '_blank', 'noopener'),
        openItem: showSaveFiles,
        relaunch() {}, getAllFiles: cb => cb([]), saveFile() {}
    };
    const win = {
        app,
        getCurrentWindow: () => win,
        setFullScreen(on) { wantFullscreen = !!on; applyFullscreen(); },
        setBounds() {}, getBounds: () => null,
        toggleDevTools() {}, openDevTools() {}, isDevToolsOpened: () => true
    };

    let leaving = false;
    window.close = async function () {
        saveBeforeLeaving();
        leaving = true;
        const restart = Game.restartOnClose;
        await pending;
        if (restart) return location.reload();
        const d = document.createElement('div');
        d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#22292f;color:#fff;display:flex;' +
            'flex-direction:column;align-items:center;justify-content:center;gap:20px;font-size:20px';
        d.innerHTML = '<div>The game is closed. You can close this tab.</div><button class="big">Play again</button>';
        d.querySelector('button').onclick = () => location.reload();
        MusicManager.mainMenu && MusicManager.mainMenu.pause();
        MusicManager.currentTrack && MusicManager.currentTrack.pause();
        if (Game.Lifecycle) Game.Lifecycle.PauseTime(true, true);
        document.body.appendChild(d);
    };

    // ---------- Sound: browsers block it until the first click or key ----------
    const blocked = new Set(), media = HTMLMediaElement.prototype, play = media.play, pause = media.pause;
    media.play = function () {
        return play.call(this).catch(e => {
            if (e.name === 'NotAllowedError' && (this.loop || this.src.includes('/music/'))) blocked.add(this);
            else if (e.name !== 'AbortError' && e.name !== 'NotAllowedError') console.warn('Sound failed', this.src, e.message);
        });
    };
    media.pause = function () { blocked.delete(this); return pause.call(this); };
    function onGesture() {
        for (const a of blocked) { blocked.delete(a); a.play(); }
        if (wantFullscreen) applyFullscreen();
    }
    addEventListener('pointerup', onGesture, true);
    addEventListener('keyup', onGesture, true);

    // Ctrl+1..5 (change floor) switches browser tabs, so Alt+1..5 does the same job.
    addEventListener('keydown', e => {
        const m = e.altKey && !e.ctrlKey && /^Digit([1-5])$/.exec(e.code);
        if (!m) return;
        e.preventDefault(); e.stopImmediatePropagation();
        const r = GetRootScope();
        if (r && r.settings && r.activeBuilding) Helpers.ChangeFloor(+m[1]);
    }, true);

    // ---------- Node modules ----------
    const nope = name => () => { throw new Error(name + ' is not available in the browser'); };
    const modules = {
        electron: { remote: { app, BrowserWindow: { getAllWindows: () => [win] } } },
        fs,
        'write-file-atomic': { sync: fs.writeFileSync },
        filenamify: s => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '!').replace(/^\.+/, '').slice(0, 100),
        rimraf: (p, cb) => cb && cb(),
        'tar-fs': { pack: nope('tar-fs'), extract: nope('tar-fs') },
        './greenworks/greenworks.js': { initAPI: () => false, UGCMatchingType: {}, UGCQueryType: {} }
    };
    window.require = name => {
        if (Object.prototype.hasOwnProperty.call(modules, name)) return modules[name];
        throw new Error('No browser version of module: ' + name);
    };
    window.process = { env: {}, activateUvLoop() {} };
    // Crash reporting (Bugsnag) never starts.
    Object.defineProperty(window, 'bugsnag', { get: () => null, set() {} });

    // ---------- The former hidden disk page ----------
    function toGame(channel, data) {
        const e = new Event('ipc-message');
        e.channel = channel;
        e.args = [JSON.stringify(data)];
        webview.dispatchEvent(e);
    }
    webview.send = (channel, arg) => {
        if (channel !== 'save-file') return; // Discord status and Steam achievements: nothing to do
        const f = JSON.parse(arg);
        if (f.content.lastSaveGame === RESUME) {
            const s = GetRootScope().settings;
            f.content.lastSaveGame = s ? s.fileName : null;
        }
        fs.writeFileSync(SAVE_DIR + f.fileName, JSON.stringify(f.content));
    };

    function loadOptions() {
        try {
            const o = JSON.parse(files.get(SAVE_DIR + 'options.json'));
            if (o) return Object.assign(o, { enabledMods: [] });
        } catch (e) { /* first run */ }
        const lang = navigator.language.toLowerCase().substring(0, 2);
        return { // same defaults as the desktop version
            fullScreen: false, masterVolume: 70, musicVolume: 15, sfxVolume: 100,
            zoomLevel: { title: '50%', value: 1 }, installedMods: [],
            language: ['fr', 'de', 'es'].includes(lang) ? lang : 'en',
            hasCompletedWelcome: false, completedAchievements: [], timeFormat: '24h', temperatureFormat: 'c',
            saveGames: [], enabledMods: [], helpTopicsSeen: [], clientId: 'web'
        };
    }

    // ---------- Save export / import ----------
    function showSaveFiles() {
        const d = document.createElement('dialog');
        d.style.cssText = 'width:560px;max-height:80vh;overflow:auto;padding:24px;border:0;border-radius:6px;color:#333;background:#fff;font-size:15px';
        // Keep typing and clicks in here away from the game's own shortcuts.
        for (const t of ['keydown', 'keyup', 'mousedown', 'click']) d.addEventListener(t, e => e.stopPropagation());
        d.addEventListener('close', () => d.remove());
        const add = (parent, tag, text, css) => {
            const el = document.createElement(tag);
            if (text) el.textContent = text;
            if (css) el.style.cssText = css;
            return parent.appendChild(el);
        };
        const status = document.createElement('p');

        function draw() {
            d.textContent = '';
            add(d, 'h2', 'Save files', 'margin:0 0 10px');
            add(d, 'p', 'Your games are kept in this browser only. Clearing site data deletes them, so export a copy of the ones you care about.');
            const saves = fs.readdirSync(SAVE_DIR).filter(f => f.startsWith('sg_'));
            if (!saves.length) add(d, 'p', 'No saved games yet.');
            for (const f of saves) {
                const row = add(d, 'div', '', 'display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-top:1px solid #ddd');
                add(row, 'span', f, 'overflow-wrap:anywhere;margin-right:12px');
                add(row, 'button', 'Export').onclick = () => {
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(new Blob([files.get(SAVE_DIR + f)], { type: 'application/json' }));
                    a.download = f;
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
                };
            }
            d.appendChild(status);
            const bar = add(d, 'div', '', 'display:flex;gap:10px;margin-top:16px');
            const input = add(bar, 'input', '', 'display:none');
            input.type = 'file'; input.multiple = true; input.accept = '.json';
            input.onchange = () => importFiles([...input.files]);
            add(bar, 'button', 'Import save files').onclick = () => input.click();
            add(bar, 'button', 'Close').onclick = () => d.close();
        }

        async function importFiles(list) {
            const notes = [];
            for (const file of list) {
                try {
                    // Desktop saves work too; some end with a "//T:date" stamp.
                    const text = (await file.text()).replace(/\/\/T:[^"]*$/, '');
                    const save = JSON.parse(text);
                    if (!save || !save.companyName || !save.date) throw new Error('not a save');
                    let name = modules.filenamify(file.name.toLowerCase()).replace(/ \(\d+\)(?=\.json$)/, '');
                    if (!name.startsWith('sg_')) name = 'sg_' + name;
                    if (!name.endsWith('.json')) name += '.json';
                    if (files.has(SAVE_DIR + name) && !confirm(`Replace the existing save "${name}"?`)) continue;
                    save.fileName = name;
                    fs.writeFileSync(SAVE_DIR + name, JSON.stringify(save));
                    notes.push(`Imported ${name}.`);
                } catch (e) { notes.push(`${file.name} is not a Startup Company save.`); }
            }
            status.textContent = notes.join(' ');
            draw();
            const r = GetRootScope(); // redraw the menu so its list is up to date
            if (r.view === 'menu') { r.view = null; r.$apply(); r.view = 'menu'; r.$apply(); }
        }

        draw();
        document.body.appendChild(d);
        d.showModal();
    }

    // ---------- Boot ----------
    async function boot() {
        try { await openDb(); } catch (e) {
            console.error('IndexedDB unavailable', e);
            alert('This browser does not allow storage here, so games cannot be saved. Private windows often cause this.');
        }
        await new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = 'dest/game.min.js';
            s.onload = resolve;
            s.onerror = () => reject(new Error('Could not load the game'));
            document.body.appendChild(s);
        });
        angular.bootstrap(document.body, ['game']);

        // The game blocks closing with its own dialog. Here progress is already kept, so only
        // ask when autosaving is not working.
        window.onbeforeunload = () => {
            const s = GetRootScope().settings;
            saveBeforeLeaving();
            if (!leaving && !resumeOk && s && s.started) return '';
        };

        toGame('mods', []);
        toGame('debug', { steamCloudEnabled: false, steamEnabled: false, steamSubscribed: false, steamId: 0,
            saveGameFolderPath: SAVE_DIR, modsFolder: '/mods', scndError: true });
        const options = loadOptions();
        if (findResume()) options.lastSaveGame = RESUME;
        toGame('options', options);
        setTimeout(autosave, 3000);
    }
    boot().catch(e => { console.error(e); alert('The game could not start: ' + e.message); });
})();
