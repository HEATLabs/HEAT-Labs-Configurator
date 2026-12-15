const {
    app,
    BrowserWindow,
    dialog,
    ipcMain
} = require('electron');
const path = require('path');
const os = require('os');
const https = require('https');
const {
    execFile
} = require('child_process');
const fs = require('fs').promises;
const DiscordRichPresence = require('./discord-rpc');

let mainWindow;
let discordRPC = null;

// Discord Application Client ID
const DISCORD_CLIENT_ID = '1425290323986354309';

// Steam item settings
const STEAM_APP_ID = 4318510;
const STEAM_ITEMS_URL = 'https://cdn1.heatlabs.net/steam-items.json';
const STEAM_INVENTORY_CONTEXT_ID = 2;
const STEAM_ID64_BASE = 76561197960265728n;
const MEDAL_TIERS = ['bronze', 'silver', 'gold', 'platinum', 'emerald', 'diamond'];
const MEDAL_CACHE_VERSION = 2;
const SPLASH_MEDAL_WAIT_MS = 1500;

// Development flag - set to true during development
const isDevelopment = false;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 740,
        minWidth: 1280,
        minHeight: 740,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            enableRemoteModule: true,
            devTools: isDevelopment
        },
        frame: false,
        titleBarStyle: 'hidden',
        backgroundColor: '#141312',
        show: false,
        icon: path.join(__dirname, '../assets/icon.png')
    });

    mainWindow.loadFile('src/index.html');

    // Block dev tools in production
    if (!isDevelopment) {
        mainWindow.webContents.on('devtools-opened', () => {
            mainWindow.webContents.closeDevTools();
        });

        mainWindow.webContents.on('before-input-event', (event, input) => {
            // Block F12, Ctrl+Shift+I, Ctrl+Shift+C
            if (input.key === 'F12' ||
                (input.control && input.shift && input.key.toLowerCase() === 'i') ||
                (input.control && input.shift && input.key.toLowerCase() === 'c')) {
                event.preventDefault();
            }
        });
    }

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
        // Disconnect Discord RPC when window closes
        if (discordRPC) {
            discordRPC.disconnect();
        }
    });
}

// Initialize Discord Rich Presence
function initializeDiscordRPC() {
    if (DISCORD_CLIENT_ID && DISCORD_CLIENT_ID !== 'CLIENT_ID_HERE') {
        discordRPC = new DiscordRichPresence(DISCORD_CLIENT_ID);
        discordRPC.initialize().then(success => {
            if (success) {
                console.log('Discord Rich Presence initialized successfully');
            }
        });
    } else {
        console.warn('Discord Client ID not configured.');
    }
}

// Handle window controls
ipcMain.handle('window-minimize', () => {
    if (mainWindow) mainWindow.minimize();
});

ipcMain.handle('window-maximize', () => {
    if (mainWindow) {
        if (mainWindow.isMaximized()) {
            mainWindow.unmaximize();
        } else {
            mainWindow.maximize();
        }
    }
});

ipcMain.handle('window-close', () => {
    if (mainWindow) mainWindow.close();
});

ipcMain.handle('window-is-maximized', () => {
    return mainWindow ? mainWindow.isMaximized() : false;
});

// Handle file dialog
ipcMain.handle('show-open-dialog', async (event, options) => {
    const defaultOptions = {
        properties: ['openFile'],
        filters: [{
            name: 'World of Tanks: HEAT Config Files',
            extensions: ['project', 'json']
        },
            {
                name: 'All Files',
                extensions: ['*']
            }
        ]
    };

    const dialogOptions = options ? {
        ...defaultOptions,
        ...options
    } : defaultOptions;
    const result = await dialog.showOpenDialog(mainWindow, dialogOptions);

    // Update Discord RPC when opening file
    if (!result.canceled && discordRPC && discordRPC.isConnected()) {
        discordRPC.updateWithStatus('loading');
    }

    return result;
});

// Launch environment cleanup
const LAUNCH_ENV_TYPE = 'LaunchEnvironmentSettings';
const LAUNCH_ENV_BINARY = 'start_protected_game.exe';

function isProtectedLaunchEnv(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (typeof value.environmentBinary !== 'string') return false;
    const binary = value.environmentBinary.replace(/\\/g, '/').split('/').pop().toLowerCase();
    return binary === LAUNCH_ENV_BINARY;
}

// Mutates `node` in place and returns how many blocks were removed
function stripLaunchEnvironment(node) {
    let removed = 0;
    if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
            const item = node[i];
            if (isProtectedLaunchEnv(item) && (item.__type__ === LAUNCH_ENV_TYPE || item.__type__ === undefined)) {
                node.splice(i, 1);
                removed++;
            } else {
                removed += stripLaunchEnvironment(item);
            }
        }
    } else if (node && typeof node === 'object') {
        for (const key of Object.keys(node)) {
            const value = node[key];
            if (key === LAUNCH_ENV_TYPE && isProtectedLaunchEnv(value)) {
                delete node[key];
                removed++;
            } else {
                removed += stripLaunchEnvironment(value);
            }
        }
    }
    return removed;
}

// Handle file reading
ipcMain.handle('read-file', async (event, filePath) => {
    try {
        const content = await fs.readFile(filePath, 'utf8');

        // Basic validation
        if (!content.trim()) {
            return {
                success: false,
                error: 'File is empty'
            };
        }

        // Remove LaunchEnvironmentSettings
        let parsed = null;
        try {
            parsed = JSON.parse(content);
        } catch (e) {
            // Not strict JSON
        }
        if (parsed) {
            const removed = stripLaunchEnvironment(parsed);
            if (removed > 0) {
                const cleaned = JSON.stringify(parsed, null, 2);
                await fs.writeFile(filePath, cleaned, 'utf8');
                console.log(`Removed ${removed} LaunchEnvironmentSettings block(s) from ${filePath}`);
                return {
                    success: true,
                    content: cleaned,
                    removedLaunchEnvironment: removed
                };
            }
        }

        return {
            success: true,
            content
        };
    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
});

// Save file - preserves all original content, only updates targeted sections
ipcMain.handle('save-file', async (event, filePath, originalContent, updatedSettings) => {
    try {
        let parsedContent;
        try {
            parsedContent = JSON.parse(originalContent);
        } catch (e) {
            return {
                success: false,
                error: 'Invalid JSON in original file'
            };
        }

        // Ensure settings object exists
        if (!parsedContent.settings) {
            parsedContent.settings = {};
        }

        // Update only the targeted settings sections
        for (const [sectionKey, sectionData] of Object.entries(updatedSettings)) {
            if (sectionData !== undefined && sectionData !== null) {
                parsedContent.settings[sectionKey] = sectionData;
            }
        }

        stripLaunchEnvironment(parsedContent);
        const newContent = JSON.stringify(parsedContent, null, 2);
        await fs.writeFile(filePath, newContent, 'utf8');

        if (discordRPC && discordRPC.isConnected()) {
            const fileName = path.basename(filePath);
            discordRPC.updatePresence(`Editing: ${fileName}`, 'Making changes');
        }

        return {
            success: true
        };
    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
});

// Save as new file
ipcMain.handle('save-as-file', async (event, filePath, originalContent, updatedSettings) => {
    try {
        let parsedContent;
        try {
            parsedContent = JSON.parse(originalContent);
        } catch (e) {
            return {
                success: false,
                error: 'Invalid JSON in original file'
            };
        }

        if (!parsedContent.settings) {
            parsedContent.settings = {};
        }

        for (const [sectionKey, sectionData] of Object.entries(updatedSettings)) {
            if (sectionData !== undefined && sectionData !== null) {
                parsedContent.settings[sectionKey] = sectionData;
            }
        }

        stripLaunchEnvironment(parsedContent);
        const newContent = JSON.stringify(parsedContent, null, 2);
        await fs.writeFile(filePath, newContent, 'utf8');
        return {
            success: true
        };
    } catch (error) {
        return {
            success: false,
            error: error.message
        };
    }
});

ipcMain.handle('show-save-dialog', async (event, defaultName) => {
    const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: defaultName,
        filters: [{
            name: 'Project Files',
            extensions: ['project']
        }, {
            name: 'All Files',
            extensions: ['*']
        }]
    });
    return result;
});

ipcMain.handle('save-options', async (event, options) => {
    try {
        const appDataPath = app.getPath('appData');
        const configDir = path.join(appDataPath, 'HEATLabsConfigurator');
        const configPath = path.join(configDir, 'settings.json');
        await fs.mkdir(configDir, {
            recursive: true
        });
        await fs.writeFile(configPath, JSON.stringify(options, null, 2));
        return true;
    } catch (error) {
        console.error('Error saving options:', error);
        throw error;
    }
});

ipcMain.handle('load-options', async () => {
    try {
        const appDataPath = app.getPath('appData');
        const configPath = path.join(appDataPath, 'HEATLabsConfigurator', 'settings.json');
        const data = await fs.readFile(configPath, 'utf8');
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return {
                gamePath: '',
                autoLoad: true
            };
        }
        console.error('Error loading options:', error);
        throw error;
    }
});

ipcMain.handle('save-local-settings', async (event, configPath, settings) => {
    try {
        const configDir = path.dirname(configPath);
        const configuratorDir = path.join(configDir, 'configurator');
        await fs.mkdir(configuratorDir, {
            recursive: true
        });
        const settingsPath = path.join(configuratorDir, 'settings.json');
        await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2));
        return true;
    } catch (error) {
        console.error('Error saving local settings:', error);
        throw error;
    }
});

ipcMain.handle('load-local-settings', async (event, configPath) => {
    try {
        const configDir = path.dirname(configPath);
        const settingsPath = path.join(configDir, 'configurator', 'settings.json');
        const data = await fs.readFile(settingsPath, 'utf8');
        return JSON.parse(data);
    } catch (readError) {
        if (readError.code === 'ENOENT') return null;
        console.error('Error reading settings file:', readError);
        throw readError;
    }
});

ipcMain.handle('check-config-exists', async (event, gamePath) => {
    try {
        const configPath = path.join(gamePath, 'coldwar.project');
        await fs.access(configPath, fs.constants.F_OK);
        return {
            exists: true,
            path: configPath
        };
    } catch (error) {
        return {
            exists: false
        };
    }
});

// ========== Profile Management ==========

// Get the profiles directory
function getProfilesDir() {
    const appDataPath = app.getPath('appData');
    return path.join(appDataPath, 'HEATLabsConfigurator', 'profiles');
}

// Get the profiles index file path
function getProfilesIndexPath() {
    return path.join(getProfilesDir(), 'index.json');
}

// Load all profiles from index
async function loadProfilesIndex() {
    try {
        const indexPath = getProfilesIndexPath();
        const data = await fs.readFile(indexPath, 'utf8');
        return JSON.parse(data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return {
                profiles: []
            };
        }
        console.error('Error loading profiles index:', error);
        return {
            profiles: []
        };
    }
}

// Save profiles index
async function saveProfilesIndex(index) {
    const indexPath = getProfilesIndexPath();
    const profilesDir = getProfilesDir();
    await fs.mkdir(profilesDir, {
        recursive: true
    });
    await fs.writeFile(indexPath, JSON.stringify(index, null, 2));
}

// Generate unique ID for profile
function generateProfileId() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
}

// IPC Handlers for profiles
ipcMain.handle('save-profile', async (event, profileData) => {
    try {
        const profilesDir = getProfilesDir();
        await fs.mkdir(profilesDir, {
            recursive: true
        });

        // Load existing index
        const index = await loadProfilesIndex();

        // Generate unique ID for the profile
        const id = generateProfileId();
        const profileWithId = {
            id: id,
            name: profileData.name,
            settings: profileData.settings,
            commandLine: profileData.commandLine,
            createdAt: profileData.createdAt || new Date().toISOString()
        };

        // Add to index
        index.profiles.push({
            id: id,
            name: profileData.name,
            createdAt: profileData.createdAt || new Date().toISOString()
        });

        // Save index
        await saveProfilesIndex(index);

        // Save profile data to separate file
        const profilePath = path.join(profilesDir, `${id}.json`);
        await fs.writeFile(profilePath, JSON.stringify(profileWithId, null, 2));

        return {
            success: true,
            id: id
        };
    } catch (error) {
        console.error('Error saving profile:', error);
        throw error;
    }
});

ipcMain.handle('load-profiles', async () => {
    try {
        const index = await loadProfilesIndex();
        return index.profiles || [];
    } catch (error) {
        console.error('Error loading profiles:', error);
        return [];
    }
});

ipcMain.handle('load-profile', async (event, profileId) => {
    try {
        const profilesDir = getProfilesDir();
        const profilePath = path.join(profilesDir, `${profileId}.json`);
        const data = await fs.readFile(profilePath, 'utf8');
        return JSON.parse(data);
    } catch (error) {
        console.error('Error loading profile:', error);
        throw error;
    }
});

ipcMain.handle('delete-profile', async (event, profileId) => {
    try {
        const profilesDir = getProfilesDir();
        const profilePath = path.join(profilesDir, `${profileId}.json`);

        // Delete the profile file
        await fs.unlink(profilePath);

        // Remove from index
        const index = await loadProfilesIndex();
        index.profiles = index.profiles.filter(p => p.id !== profileId);
        await saveProfilesIndex(index);

        return {
            success: true
        };
    } catch (error) {
        console.error('Error deleting profile:', error);
        throw error;
    }
});

// ========== Command Line Args Handlers ==========

// Handle commandline.args reading
ipcMain.handle('read-commandline-args', async (event, argsPath) => {
    try {
        // Ensure bin directory exists
        const binDir = path.dirname(argsPath);
        await fs.mkdir(binDir, {
            recursive: true
        });

        let content = '';
        try {
            content = await fs.readFile(argsPath, 'utf8');
        } catch (readError) {
            if (readError.code === 'ENOENT') {
                // File doesn't exist, create default
                content = '--project ../coldwar.project -m client --replay-record';
                await fs.writeFile(argsPath, content, 'utf8');
            } else {
                throw readError;
            }
        }

        return {
            success: true,
            content: content.trim()
        };
    } catch (error) {
        console.error('Error reading commandline.args:', error);
        return {
            success: false,
            error: error.message
        };
    }
});

// Handle commandline.args saving
ipcMain.handle('save-commandline-args', async (event, binPath, argsContent) => {
    try {
        // Ensure bin directory exists
        await fs.mkdir(binPath, {
            recursive: true
        });

        const argsFilePath = path.join(binPath, 'commandline.args');
        await fs.writeFile(argsFilePath, argsContent, 'utf8');

        return {
            success: true
        };
    } catch (error) {
        console.error('Error saving commandline.args:', error);
        return {
            success: false,
            error: error.message
        };
    }
});

// Handle path joining
ipcMain.handle('join-path', async (event, ...paths) => {
    return path.join(...paths);
});

ipcMain.handle('update-discord-status', async (event, status) => {
    if (discordRPC && discordRPC.isConnected()) {
        discordRPC.updateWithStatus(status);
    }
});

ipcMain.handle('update-discord-custom', async (event, details, state) => {
    if (discordRPC && discordRPC.isConnected()) {
        discordRPC.updatePresence(details, state);
    }
});

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Small https GET helper (follows redirects)
function httpGet(url, {
    timeout = 8000,
    binary = false,
    redirects = 3
} = {}) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, {
            headers: {
                'User-Agent': 'HEATLabsConfigurator',
                'Accept': '*/*'
            }
        }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
                res.resume();
                const next = new URL(res.headers.location, url).toString();
                resolve(httpGet(next, {
                    timeout,
                    binary,
                    redirects: redirects - 1
                }));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                const err = new Error(`HTTP ${res.statusCode} for ${url}`);
                err.statusCode = res.statusCode;
                reject(err);
                return;
            }
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const buffer = Buffer.concat(chunks);
                resolve(binary ? buffer : buffer.toString('utf8'));
            });
        });
        req.setTimeout(timeout, () => req.destroy(new Error(`Request timed out: ${url}`)));
        req.on('error', reject);
    });
}

function regQuery(key, value) {
    return new Promise(resolve => {
        if (process.platform !== 'win32') return resolve(null);
        execFile('reg', ['query', key, '/v', value], {
            windowsHide: true,
            timeout: 3000
        }, (error, stdout) => {
            if (error) return resolve(null);
            const match = stdout.match(new RegExp(value + '\\s+REG_\\w+\\s+(.+)'));
            resolve(match ? match[1].trim() : null);
        });
    });
}

async function getSteamInstallPath() {
    if (process.platform === 'win32') {
        const regPath = await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath');
        if (regPath) return regPath;
        return 'C:\\Program Files (x86)\\Steam';
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'Steam');
    }
    return path.join(os.homedir(), '.steam', 'steam');
}

// Returns the SteamID64 of the Steam account that is currently logged in, or null
async function getActiveSteamId64() {
    // 1. The live logged-in account (Windows registry, only set while Steam is running)
    const activeUser = await regQuery('HKCU\\Software\\Valve\\Steam\\ActiveProcess', 'ActiveUser');
    if (activeUser) {
        try {
            const accountId = BigInt(activeUser);
            if (accountId > 0n) return (STEAM_ID64_BASE + accountId).toString();
        } catch (e) {
            // fall through to loginusers.vdf
        }
    }

    // 2. Fall back to the most recently used account in loginusers.vdf
    try {
        const steamPath = await getSteamInstallPath();
        const vdf = await fs.readFile(path.join(steamPath, 'config', 'loginusers.vdf'), 'utf8');
        const blockRegex = /"(\d{17})"\s*\{([^}]*)\}/g;
        let block;
        while ((block = blockRegex.exec(vdf)) !== null) {
            if (/"MostRecent"\s+"1"/i.test(block[2])) return block[1];
        }
    } catch (e) {
        // Steam not installed or file unreadable
    }
    return null;
}

// Reads the player's public Steam Community inventory for the app and returns the item names they own
async function fetchOwnedItemNames(steamId64) {
    const owned = new Set();
    let startAssetId = null;

    for (let page = 0; page < 5; page++) {
        let url = `https://steamcommunity.com/inventory/${steamId64}/${STEAM_APP_ID}/${STEAM_INVENTORY_CONTEXT_ID}?l=english&count=500`;
        if (startAssetId) url += `&start_assetid=${startAssetId}`;

        const data = JSON.parse(await httpGet(url));
        if (!data || !Array.isArray(data.assets)) break; // empty inventory

        const ownedKeys = new Set(data.assets.map(a => `${a.classid}_${a.instanceid}`));
        for (const desc of data.descriptions || []) {
            if (!ownedKeys.has(`${desc.classid}_${desc.instanceid}`)) continue;
            [desc.name, desc.market_name, desc.market_hash_name].forEach(n => {
                if (n) owned.add(String(n).trim().toLowerCase());
            });
        }

        if (data.more_items && data.last_assetid) {
            startAssetId = data.last_assetid;
        } else {
            break;
        }
    }
    return owned;
}

function getImageMime(url) {
    if (/\.webp(\?|$)/i.test(url)) return 'image/webp';
    if (/\.jpe?g(\?|$)/i.test(url)) return 'image/jpeg';
    if (/\.gif(\?|$)/i.test(url)) return 'image/gif';
    return 'image/png';
}

// Downloads the splash image for a medal
async function downloadMedalImage(itemDef) {
    const candidates = [];
    if (itemDef.splash_url) candidates.push(itemDef.splash_url);
    candidates.push(itemDef.icon_url.replace(/\.(png|jpe?g|gif)(\?.*)?$/i, '.webp$2'));
    candidates.push(itemDef.icon_url);

    let lastError = null;
    for (const url of [...new Set(candidates)]) {
        try {
            const buffer = await httpGet(url, {
                binary: true
            });
            if (buffer.length > 0) {
                return {
                    url,
                    buffer,
                    mime: getImageMime(url)
                };
            }
        } catch (error) {
            lastError = error;
            console.warn(`Medal image not available at ${url}: ${error.message}`);
        }
    }
    throw lastError || new Error('No medal image could be downloaded');
}

function getMedalRank(itemDef) {
    if (!itemDef || typeof itemDef.name !== 'string') return 0;
    if (!/medal/i.test(itemDef.name)) return 0;
    if (typeof itemDef.medal_rank === 'number') return itemDef.medal_rank;
    const lower = itemDef.name.toLowerCase();
    const tier = MEDAL_TIERS.findIndex(t => lower.includes(t));
    return tier >= 0 ? tier + 1 : 0;
}

function getMedalCachePath() {
    return path.join(app.getPath('appData'), 'HEATLabsConfigurator', 'splash-medal.json');
}

async function readMedalCache() {
    try {
        const cache = JSON.parse(await fs.readFile(getMedalCachePath(), 'utf8'));
        return cache && cache.dataUri ? cache : null;
    } catch (e) {
        return null;
    }
}

async function writeMedalCache(medal) {
    try {
        const cachePath = getMedalCachePath();
        if (!medal) {
            await fs.unlink(cachePath).catch(() => {});
            return;
        }
        await fs.mkdir(path.dirname(cachePath), {
            recursive: true
        });
        await fs.writeFile(cachePath, JSON.stringify(medal));
    } catch (e) {
        console.error('Failed to write medal cache:', e);
    }
}

let splashMedalShownId = null;
let medalRefreshPromise = null;

// Looks up the highest medal the player owns. Resolves { ok, medal } and never rejects
function refreshSplashMedal() {
    if (medalRefreshPromise) return medalRefreshPromise;

    medalRefreshPromise = (async () => {
        try {
            const steamId = await getActiveSteamId64();
            if (!steamId) {
                console.log('Medal lookup: no Steam account found');
                return {
                    ok: false
                };
            }

            const [itemsJson, ownedNames] = await Promise.all([
                httpGet(STEAM_ITEMS_URL),
                fetchOwnedItemNames(steamId)
            ]);

            const itemDefs = (JSON.parse(itemsJson).items || [])
                .filter(def => getMedalRank(def) > 0 && def.icon_url)
                .sort((a, b) => getMedalRank(b) - getMedalRank(a));
            const best = itemDefs.find(def => ownedNames.has(String(def.name).trim().toLowerCase()));

            if (!best) {
                await writeMedalCache(null);
                return {
                    ok: true,
                    medal: null
                };
            }

            // Reuse the cached image if it is still the same medal and icon
            let medal = await readMedalCache();
            const cacheIsCurrent = medal && medal.cacheVersion === MEDAL_CACHE_VERSION &&
                medal.steamId === steamId && medal.itemdefid === best.itemdefid && medal.iconUrl === best.icon_url;

            if (!cacheIsCurrent) {
                // Prefer the .webp copy next to the icon_url from the JSON, then fall back to icon_url itself
                const image = await downloadMedalImage(best);
                medal = {
                    cacheVersion: MEDAL_CACHE_VERSION,
                    steamId,
                    itemdefid: best.itemdefid,
                    name: best.name,
                    iconUrl: best.icon_url,
                    imageUrl: image.url,
                    dataUri: `data:${image.mime};base64,${image.buffer.toString('base64')}`
                };
                await writeMedalCache(medal);
            }

            console.log(`Medal lookup: highest medal is ${medal.name}`);
            return {
                ok: true,
                medal
            };
        } catch (error) {
            console.warn('Medal lookup failed:', error.message);
            return {
                ok: false
            };
        }
    })();

    return medalRefreshPromise;
}

// Renderer asks for the medal to show on the splash screen
ipcMain.handle('get-splash-medal', async () => {
    const cache = await readMedalCache();
    if (cache) {
        splashMedalShownId = cache.itemdefid;
        return cache;
    }
    const result = await Promise.race([
        refreshSplashMedal(),
        delay(SPLASH_MEDAL_WAIT_MS).then(() => null)
    ]);
    const medal = result && result.ok ? result.medal : null;
    splashMedalShownId = medal ? medal.itemdefid : null;
    return medal;
});

// When the live lookup finishes after the splash already picked a logo, tell the renderer if it changed
function startSplashMedalRefresh() {
    refreshSplashMedal().then(result => {
        if (!result.ok) return;
        const newId = result.medal ? result.medal.itemdefid : null;
        if (newId !== splashMedalShownId && mainWindow && !mainWindow.isDestroyed()) {
            splashMedalShownId = newId;
            mainWindow.webContents.send('splash-medal-updated', result.medal);
        }
    });
}

app.whenReady().then(() => {
    createWindow();
    startSplashMedalRefresh();
    setTimeout(() => {
        initializeDiscordRPC();
    }, 2000);
});

app.on('window-all-closed', () => {
    if (discordRPC) discordRPC.disconnect();
    if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('before-quit', () => {
    if (discordRPC) discordRPC.disconnect();
});