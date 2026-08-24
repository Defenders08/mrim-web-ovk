/**
 * MRIM Web Client — ES6 Pure JavaScript Frontend
 *
 * Communicates with the local PHP WebSocket server, which bridges
 * commands and binary packets to the Mail.Ru Instant Messenger (mrim.su) server.
 */

/**
 * Safely escape HTML entities to prevent XSS vulnerabilities
 */
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Reconstruct Cyrillic text if UTF-16LE was mistakenly serialized as ASCII/quotes (e.g. "0'0'<>@8 :30'0' ")
 */
function cleanMrimText(str) {
    if (!str || typeof str !== 'string') return '';
    let isBroken = false;
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(str)) {
        isBroken = true;
    } else if (
        /([0-9:;<=>?@A-O]['\s\x00-\x08]){2,}/i.test(str) ||
        /[']([0-9:;<=>?@A-O])[']/.test(str) ||
        /0'0'/.test(str)
    ) {
        isBroken = true;
    }

    if (isBroken) {
        const cleaned = str.replace(/['\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
        let result = '';
        for (let i = 0; i < cleaned.length; i++) {
            const code = cleaned.charCodeAt(i);
            if (code >= 0x30 && code <= 0x4f) {
                // Cyrillic lowercase: 0x30 ('0') -> 0x0430 ('а') ... 0x4F ('O') -> 0x044F ('я')
                result += String.fromCharCode(0x0400 + code);
            } else if (code >= 0x10 && code <= 0x2f && code !== 0x20) {
                // Cyrillic uppercase: 0x10 -> 0x0410 ('А') ... 0x2F -> 0x042F ('Я')
                result += String.fromCharCode(0x0400 + code);
            } else {
                result += cleaned[i];
            }
        }
        str = result;
    }

    return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').trim();
}

// In-Memory state (no database required)
const SOUND_PREF_KEY = 'mrim_sound_enabled_v1';
const state = {
    ws: null,
    wsConnected: false,
    mrimState: 'disconnected', // disconnected, connecting, connected, authenticated
    myEmail: '',
    contacts: {},       // email -> { email, nickname, status, unread }
    activeContact: null,// currently selected contact email
    messages: {},       // email -> [ { from, text, timestamp, isMe } ]
    soundEnabled: localStorage.getItem(SOUND_PREF_KEY) !== 'false', // sound notifications toggle
    manualLogout: false, // track manual logout to prevent auto-login loop
};

/**
 * Saved Login & Password persistence using localStorage
 */
const CREDENTIALS_KEY = 'mrim_saved_creds_v1';

function saveSavedCredentials(email, password, status, remember) {
    if (!remember) {
        localStorage.removeItem(CREDENTIALS_KEY);
        return;
    }
    try {
        localStorage.setItem(CREDENTIALS_KEY, JSON.stringify({ email, password, status }));
    } catch (e) {
        console.warn('Ошибка сохранения учетных данных:', e);
    }
}

function loadSavedCredentials() {
    try {
        const stored = localStorage.getItem(CREDENTIALS_KEY);
        if (!stored) return null;
        return JSON.parse(stored);
    } catch (e) {
        return null;
    }
}

function isRememberMeEnabled() {
    const pref = localStorage.getItem('mrim_remember_me_pref');
    if (pref === 'false') return false;
    if (pref === 'true') return true;
    return loadSavedCredentials() !== null;
}

function restoreSavedCredentials() {
    if (!isRememberMeEnabled()) return;
    const creds = loadSavedCredentials();
    if (creds && creds.email) {
        if (el.loginEmail) el.loginEmail.value = creds.email;
        if (el.loginPass) el.loginPass.value = creds.password || '';
        if (el.loginStatus && creds.status) el.loginStatus.value = creds.status;
    }
}

// DOM Elements
const el = {
    wsStatusText: document.getElementById('ws-status-text'),
    loginForm:    document.getElementById('login-form'),
    loginEmail:   document.getElementById('login-email'),
    loginPass:    document.getElementById('login-pass'),
    loginStatus:  document.getElementById('login-status'),
    btnLogin:     document.getElementById('btn-login'),
    btnLogout:    document.getElementById('btn-logout'),
    btnReconnect: document.getElementById('btn-reconnect'),
    btnSettings:  document.getElementById('btn-settings'),
    btnSettingsChat: document.getElementById('btn-settings-chat'),
    tabBtnDialogsList: document.getElementById('tab-btn-dialogs-list'),
    tabBtnDialogView: document.getElementById('tab-btn-dialog-view'),
    tabBtnChatDialogsList: document.getElementById('tab-btn-chat-dialogs-list'),
    tabBtnChatDialogView: document.getElementById('tab-btn-chat-dialog-view'),
    settingsModal:      document.getElementById('settings-modal'),
    settingsRememberMe: document.getElementById('settings-remember-me'),
    settingsThemeSelect:document.getElementById('settings-theme-select'),
    customThemeUploadBox: document.getElementById('custom-theme-upload-box'),
    settingsCustomThemeFile: document.getElementById('settings-custom-theme-file'),
    customThemeStatus: document.getElementById('custom-theme-status'),
    btnSaveSettings:    document.getElementById('btn-save-settings'),
    btnCloseSettings:   document.getElementById('btn-close-settings'),
    btnCloseSettingsX:  document.getElementById('btn-close-settings-x'),
    authStatusBar:document.getElementById('auth-status-bar'),
    contactsCount:document.getElementById('contacts-count'),
    contactsList: document.getElementById('contacts-list'),
    directTo:     document.getElementById('direct-to'),
    directContactForm: document.getElementById('direct-contact-form'),
    btnSelectContact: document.getElementById('btn-select-contact'),
    btnAddContact:    document.getElementById('btn-add-contact'),
    btnChatDialogs:   document.getElementById('btn-chat-dialogs'),
    btnSettingsChat:  document.getElementById('btn-settings-chat'),
    searchPanelForm:  document.getElementById('search-panel-form'),
    searchPanelInput: document.getElementById('search-panel-input'),
    btnSearchCompose: document.getElementById('btn-search-compose'),
    btnSearchAdd:     document.getElementById('btn-search-add'),
    currentChatTitle: document.getElementById('current-chat-title'),
    chatHeaderActions:document.getElementById('chat-header-actions'),
    btnAuthorizeActive:document.getElementById('btn-authorize-active'),
    btnClearHistory:   document.getElementById('btn-clear-history'),
    btnWakeupActive:   document.getElementById('btn-wakeup-active'),
    btnSoundToggle:    document.getElementById('btn-sound-toggle'),
    typingIndicator:  document.getElementById('typing-indicator'),
    chatHistory:  document.getElementById('chat-history'),
    sendForm:     document.getElementById('send-form'),
    messageInput: document.getElementById('message-input'),
    btnSend:      document.getElementById('btn-send'),
    btnSmiles:    document.getElementById('btn-smiles'),
    logsConsole:  document.getElementById('logs-console'),
    btnClearLogs: document.getElementById('btn-clear-logs'),
    ajloader:     document.getElementById('ajloader'),
};

/**
 * OpenVK-style AJAX Loader management
 */
let ajLoaderTimeout = null;

function showAjLoader(autoHideMs) {
    const loader = el.ajloader || document.getElementById('ajloader');
    if (loader) {
        loader.style.display = 'flex';
    }
    if (ajLoaderTimeout) {
        clearTimeout(ajLoaderTimeout);
        ajLoaderTimeout = null;
    }
    if (typeof autoHideMs === 'number' && autoHideMs > 0) {
        ajLoaderTimeout = setTimeout(() => {
            hideAjLoader();
        }, autoHideMs);
    }
}

function hideAjLoader() {
    if (ajLoaderTimeout) {
        clearTimeout(ajLoaderTimeout);
        ajLoaderTimeout = null;
    }
    const loader = el.ajloader || document.getElementById('ajloader');
    if (loader) {
        loader.style.display = 'none';
    }
}

window.showAjLoader = showAjLoader;
window.hideAjLoader = hideAjLoader;

/**
 * Local chat history persistence using localStorage
 */
function saveHistoryToStorage() {
    if (!state.myEmail) return;
    try {
        const historyKey = 'mrim_history_' + state.myEmail.toLowerCase().trim();
        const contactsKey = 'mrim_contacts_' + state.myEmail.toLowerCase().trim();

        const historyToSave = {};
        Object.keys(state.messages).forEach(contactEmail => {
            const msgs = state.messages[contactEmail] || [];
            if (msgs.length > 0) {
                historyToSave[contactEmail.toLowerCase().trim()] = msgs.slice(-500);
            }
        });
        localStorage.setItem(historyKey, JSON.stringify(historyToSave));

        const contactsToSave = {};
        Object.keys(state.contacts).forEach(contactEmail => {
            const c = state.contacts[contactEmail];
            contactsToSave[contactEmail.toLowerCase().trim()] = {
                email: c.email,
                nickname: c.nickname || c.email,
                status: c.status || 0
            };
        });
        localStorage.setItem(contactsKey, JSON.stringify(contactsToSave));
    } catch (e) {
        console.warn('Ошибка сохранения истории в localStorage:', e);
    }
}

function loadHistoryFromStorage() {
    if (!state.myEmail) return;
    try {
        const historyKey = 'mrim_history_' + state.myEmail.toLowerCase().trim();
        const contactsKey = 'mrim_contacts_' + state.myEmail.toLowerCase().trim();

        // 1. Restore saved contacts list
        const savedContacts = localStorage.getItem(contactsKey);
        if (savedContacts) {
            const parsedContacts = JSON.parse(savedContacts);
            Object.keys(parsedContacts).forEach(cEmail => {
                const norm = cEmail.toLowerCase().trim();
                const rawNick = parsedContacts[cEmail].nickname || norm;
                const cleanNick = cleanMrimText(rawNick) || norm;
                if (!state.contacts[norm]) {
                    state.contacts[norm] = {
                        email: norm,
                        nickname: cleanNick,
                        status: parsedContacts[cEmail].status || 0,
                        unread: 0
                    };
                }
            });
        }

        // 2. Restore saved chat messages
        const savedHistory = localStorage.getItem(historyKey);
        if (savedHistory) {
            const parsedHistory = JSON.parse(savedHistory);
            let totalLoaded = 0;

            Object.keys(parsedHistory).forEach(cEmail => {
                const norm = cEmail.toLowerCase().trim();
                if (!state.messages[norm]) {
                    state.messages[norm] = [];
                }
                const savedMsgs = parsedHistory[cEmail] || [];
                const currentMsgs = state.messages[norm];

                savedMsgs.forEach(m => {
                    const mTs = m.timestamp > 1e11 ? Math.floor(m.timestamp / 1000) : (m.timestamp || 0);
                    const exists = currentMsgs.some(cur => {
                        const curTs = cur.timestamp > 1e11 ? Math.floor(cur.timestamp / 1000) : (cur.timestamp || 0);
                        return cur.text === m.text && cur.isMe === m.isMe && (!mTs || !curTs || Math.abs(curTs - mTs) <= 300);
                    });
                    if (!exists) {
                        currentMsgs.push({
                            ...m,
                            timestamp: mTs || Math.floor(Date.now() / 1000)
                        });
                        totalLoaded++;
                    }
                });

                currentMsgs.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

                if (!state.contacts[norm]) {
                    state.contacts[norm] = {
                        email: norm,
                        nickname: norm,
                        status: 0,
                        unread: 0
                    };
                }
            });

            if (totalLoaded > 0) {
                logToConsole(`📥 Загружена история диалогов из localStorage (${totalLoaded} сообщ.)`, 'info');
            }
        }
    } catch (e) {
        console.warn('Ошибка загрузки истории из localStorage:', e);
    }
}

function clearHistoryForActiveContact() {
    if (!state.activeContact) return;
    const contact = state.activeContact.toLowerCase().trim();
    if (!state.messages[contact] || state.messages[contact].length === 0) {
        logToConsole(`История сообщений с ${contact} уже пуста.`, 'info');
        return;
    }

    if (confirm(`Вы действительно хотите очистить сохранённую историю сообщений с ${contact}?`)) {
        state.messages[contact] = [];
        saveHistoryToStorage();
        renderChatHistory();
        logToConsole(`🗑️ Локальная история сообщений с ${contact} очищена.`, 'warning');
    }
}

/**
 * Initialize WebSocket connection to local PHP server
 */
function connectWebSocket() {
    const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const wsUrl = protocol + location.host + '/ws';

    logToConsole(`Подключение к WebSocket серверу (${wsUrl})...`, 'info');
    if (el.wsStatusText) {
        el.wsStatusText.textContent = '';
        el.wsStatusText.title = 'WebSocket: Подключение...';
        el.wsStatusText.style.backgroundColor = '#ffaa00';
    }

    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
        state.wsConnected = true;
        if (el.wsStatusText) {
            el.wsStatusText.textContent = '';
            el.wsStatusText.title = 'WebSocket: Подключено';
            el.wsStatusText.style.backgroundColor = '#00cc00';
        }
        logToConsole('WebSocket соединение установлено.', 'info');
    };

    ws.onmessage = (event) => {
        try {
            console.log("RECEIVED WS EVENT:", event.data);
            const msg = JSON.parse(event.data);
            handleServerEvent(msg.type, msg.data);
        } catch (e) {
            logToConsole('Ошибка разбора сообщения от сервера: ' + e.message, 'error');
        }
    };

    ws.onclose = () => {
        state.wsConnected = false;
        if (el.wsStatusText) {
            el.wsStatusText.textContent = '';
            el.wsStatusText.title = 'WebSocket: Отключено (реконнект...)';
            el.wsStatusText.style.backgroundColor = '#ff0000';
        }
        logToConsole('WebSocket соединение закрыто. Повторная попытка через 3 сек...', 'warning');
        setTimeout(connectWebSocket, 3000);
    };

    ws.onerror = () => {
        logToConsole('Ошибка WebSocket соединения', 'error');
    };
}

/**
 * Send JSON command to PHP WebSocket server
 */
function sendWsCommand(action, payload = {}) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
        logToConsole('Невозможно отправить команду: WebSocket отключен', 'error');
        return;
    }
    state.ws.send(JSON.stringify({ action, ...payload }));
}

/**
 * Handle incoming events from PHP MRIM client
 */
function handleServerEvent(type, data) {
    switch (type) {
        case 'init_state':
            state.mrimState = data.mrim_state || 'disconnected';
            if (data.mrim_state === 'authenticated' && data.my_email) {
                state.myEmail = data.my_email.toLowerCase().trim();
                if (el.authStatusBar) {
                    el.authStatusBar.textContent = `Mail.Ru Агент (mrim.su)`;
                }
                if (data.contacts && Array.isArray(data.contacts)) {
                    state.contacts = {};
                    data.contacts.forEach(c => {
                        if (c && c.email) {
                            const emailKey = c.email.toLowerCase().trim();
                            state.contacts[emailKey] = { ...c, email: emailKey };
                        }
                    });
                }
                loadHistoryFromStorage();
                renderContacts();
                renderChatHistory();
            } else {
                // Wipe local state completely on new or unauthenticated connection
                state.myEmail = '';
                state.contacts = {};
                state.messages = {};
                state.activeContact = null;
                renderContacts();
                renderChatHistory();

                // Auto-login if saved credentials exist, remember me is enabled, and user hasn't manually logged out
                const savedCreds = loadSavedCredentials();
                if (savedCreds && savedCreds.email && savedCreds.password && !state.manualLogout && isRememberMeEnabled()) {
                    logToConsole(`Автоматический вход под сохраненным аккаунтом (${savedCreds.email})...`, 'info');
                    sendWsCommand('login', {
                        email: savedCreds.email,
                        password: savedCreds.password,
                        status: savedCreds.status || 1
                    });
                }
            }
            updateAuthUI(state.mrimState === 'authenticated' ? '' : 'Не в сети');
            break;

        case 'status_log':
            logToConsole(data.message, 'info');
            break;

        case 'log':
            logToConsole(data.message, data.level || 'info');
            break;

        case 'login_success':
            const newEmail = (data.email || '').toLowerCase().trim();
            if (state.myEmail !== newEmail) {
                state.contacts = {};
                state.messages = {};
                state.activeContact = null;
            }
            state.mrimState = 'authenticated';
            state.myEmail = newEmail;
            loadHistoryFromStorage();
            renderContacts();
            renderChatHistory();
            updateAuthUI();

            // Sync OpenVK status for the authenticated user account
            loadOpenVKStatus();

            // Auto-close settings modal on successful login after a brief moment
            setTimeout(() => {
                closeSettingsModal();
            }, 300);
            logToConsole(`Успешная авторизация на сервере mrim.su как ${state.myEmail}!`, 'info');
            break;

        case 'login_error':
            state.mrimState = 'disconnected';
            state.myEmail = '';
            state.contacts = {};
            state.messages = {};
            state.activeContact = null;
            renderContacts();
            renderChatHistory();
            updateAuthUI(`Ошибка входа: ${data.reason}`);
            logToConsole(`Ошибка авторизации MRIM: ${data.reason}`, 'error');
            break;

        case 'logout':
        case 'disconnected':
            state.mrimState = 'disconnected';
            state.myEmail = '';
            state.contacts = {};
            state.messages = {};
            state.activeContact = null;
            renderContacts();
            renderChatHistory();
            updateAuthUI('Отключено от сервера MRIM.');
            logToConsole(`Отключение MRIM: ${data.reason || 'Завершение сессии'}`, 'warning');
            break;

        case 'contact_list':
            showAjLoader(300);
            if (Array.isArray(data.contacts)) {
                data.contacts.forEach(c => {
                    if (c && c.email) {
                        const emailKey = c.email.toLowerCase().trim();
                        const prev = state.contacts[emailKey] || {};
                        const rawNick = c.nickname || prev.nickname || emailKey;
                        const cleanNick = cleanMrimText(rawNick) || emailKey;
                        state.contacts[emailKey] = {
                            ...prev,
                            ...c,
                            email: emailKey,
                            nickname: cleanNick,
                            unread: prev.unread || 0
                        };
                    }
                });
                renderContacts();
                saveHistoryToStorage();
                logToConsole(`Загружен список контактов (${data.contacts.length} шт.)`, 'info');
                resolveOpenVKContacts(Object.keys(state.contacts));
            }
            break;

        case 'user_status':
            if (data && data.email) {
                const emailKey = data.email.toLowerCase().trim();
                const existing = state.contacts[emailKey] || {
                    email: emailKey,
                    nickname: emailKey,
                    unread: 0
                };
                state.contacts[emailKey] = {
                    ...existing,
                    status: data.status,
                    status_title: data.status_title,
                    status_desc: data.status_desc
                };
                renderContacts();

                if (state.activeContact === emailKey) {
                    const chatPeerStatusLabel = document.getElementById('chat-peer-status-label');
                    if (chatPeerStatusLabel) {
                        const s = data.status;
                        if (s === 1) {
                            chatPeerStatusLabel.textContent = 'online';
                        } else if (s === 2) {
                            chatPeerStatusLabel.textContent = 'away';
                        } else {
                            chatPeerStatusLabel.textContent = 'offline';
                        }
                    }
                }
            }
            break;

        case 'message':
            if (data && data.from && data.text !== undefined) {
                console.log("HANDLE MESSAGE", data.from, data.text);
                logToConsole(`Входящее сообщение от ${data.from}: ${data.text}`, 'info');
                handleIncomingMessage(data.from, data.text, data.timestamp, data.is_auth_request, data.sender_nick);
            }
            break;

        case 'wakeup':
            if (data && data.from) {
                logToConsole(`🔔 БУДИЛЬНИК (WakeUp) от ${data.from}: ${data.text}`, 'warning');
                triggerWakeUpEffect(data.from, data.text, data.timestamp);
            }
            break;

        case 'typing_notification':
            if (data && data.from) {
                const typingFrom = data.from.toLowerCase().trim();
                if (state.activeContact === typingFrom) {
                    showTypingIndicator();
                }
            }
            break;

        case 'message_sent':
            if (data && data.to && data.text) {
                handleOutgoingMessage(data.to, data.text, data.timestamp);
            }
            break;

        case 'message_delivery_status':
            if (data) {
                if (data.success) {
                    logToConsole(`Сообщение успешно доставлено: ${data.text || data.code}`, 'info');
                } else {
                    logToConsole(`Ошибка доставки сообщения: ${data.text || data.code}`, 'error');
                    if (data.need_authorize && state.activeContact) {
                        logToConsole(`Совет: Нажмите кнопку '🔓 Авторизовать контакт' в шапке чата, чтобы отправить запрос авторизации контакту ${state.activeContact}`, 'warning');
                    }
                }
            }
            break;

        case 'authorize_request':
            if (data && data.from) {
                const reqFrom = data.from.toLowerCase().trim();
                const now = Date.now();
                logToConsole(`Запрос авторизации от ${reqFrom}: ${data.text || ''}`, 'warning');
                if (!state.contacts[reqFrom]) {
                    state.contacts[reqFrom] = {
                        email: reqFrom,
                        nickname: data.nick || reqFrom,
                        status: 1,
                        unread: 1,
                        hasAuthReq: true,
                        lastActivity: now
                    };
                } else {
                    state.contacts[reqFrom].hasAuthReq = true;
                    state.contacts[reqFrom].lastActivity = now;
                }
                renderContacts();
            }
            break;

        case 'error':
            logToConsole('Ошибка сервера: ' + (data.message || JSON.stringify(data)), 'error');
            break;

        default:
            console.log('Неизвестное событие от сервера:', type, data);
            break;
    }
}

let typingTimeout = null;

function showTypingIndicator() {
    if (!el.typingIndicator) return;
    el.typingIndicator.classList.remove('hidden');
    if (typingTimeout) clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => {
        if (el.typingIndicator) el.typingIndicator.classList.add('hidden');
    }, 3500);
}

/**
 * Helper to get contact's last activity timestamp
 */
function getLastActivity(email) {
    const c = state.contacts[email];
    if (c && c.lastActivity) {
        return c.lastActivity;
    }
    const msgs = state.messages[email];
    if (msgs && msgs.length > 0) {
        const lastMsg = msgs[msgs.length - 1];
        if (lastMsg && lastMsg.timestamp) {
            return lastMsg.timestamp > 1e11 ? lastMsg.timestamp : lastMsg.timestamp * 1000;
        }
    }
    return 0;
}

/**
 * Handle incoming message from a contact
 */
function handleIncomingMessage(rawFrom, text, timestamp, isAuthReq = false, senderNick = '', isWakeUp = false) {
    if (!rawFrom) return;
    const fromEmail = rawFrom.toLowerCase().trim();
    const now = timestamp ? (timestamp > 1e11 ? timestamp : timestamp * 1000) : Date.now();
    const msgTs = timestamp ? (timestamp > 1e11 ? Math.floor(timestamp / 1000) : timestamp) : Math.floor(Date.now() / 1000);

    if (fromEmail.includes('admin@mrim.su')) {
        console.log("TEST MESSAGE FROM ADMIN RECEIVED");
        logToConsole("TEST MESSAGE FROM ADMIN RECEIVED", 'info');
    }

    if (!state.messages[fromEmail]) {
        state.messages[fromEmail] = [];
    }

    // Deduplicate incoming message if identical message already exists in history
    const isDuplicate = state.messages[fromEmail].some(m => {
        if (m.isMe) return false;
        if (m.text !== text) return false;
        const mTs = m.timestamp > 1e11 ? Math.floor(m.timestamp / 1000) : (m.timestamp || 0);
        return !msgTs || !mTs || Math.abs(mTs - msgTs) <= 300;
    });

    if (isDuplicate) {
        logToConsole(`Пропущено дубликатное сообщение от ${fromEmail}: "${text.substring(0, 30)}..."`, 'debug');
        return;
    }

    state.messages[fromEmail].push({
        from: fromEmail,
        text: text,
        timestamp: msgTs,
        isMe: false,
        isAuthReq: isAuthReq || false,
        senderNick: senderNick || '',
        isWakeUp: isWakeUp || false
    });

    if (!state.contacts[fromEmail]) {
        state.contacts[fromEmail] = {
            email: fromEmail,
            nickname: senderNick || fromEmail,
            status: 1,
            unread: 0,
            hasAuthReq: isAuthReq,
            lastActivity: now
        };
    } else {
        state.contacts[fromEmail].lastActivity = now;
        if (isAuthReq) {
            state.contacts[fromEmail].hasAuthReq = true;
        }
        if (senderNick && state.contacts[fromEmail].nickname === fromEmail) {
            state.contacts[fromEmail].nickname = senderNick;
        }
    }

    if (state.activeContact === fromEmail) {
        renderChatHistory();
    } else {
        state.contacts[fromEmail].unread = (state.contacts[fromEmail].unread || 0) + 1;
    }
    renderContacts();
    saveHistoryToStorage();

    if (!isWakeUp) {
        playIncomingSound();
    }
}

/**
 * Advanced Audio System with AudioContext Singleton, Decoded Buffers, and Web Audio Synthesizer
 */
let audioCtxInstance = null;
const audioBufferCache = {};

function getSharedAudioContext() {
    if (!audioCtxInstance) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
            audioCtxInstance = new AudioCtx();
        }
    }
    if (audioCtxInstance && audioCtxInstance.state === 'suspended') {
        audioCtxInstance.resume().catch(() => {});
    }
    return audioCtxInstance;
}

// Global user-gesture audio unlocker
function unlockAudioEngine() {
    const ctx = getSharedAudioContext();
    if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
    }
}

['click', 'keydown', 'touchstart', 'pointerdown', 'focus'].forEach(evt => {
    window.addEventListener(evt, unlockAudioEngine, { capture: true, passive: true });
});

async function loadAudioBuffer(url) {
    if (audioBufferCache[url]) return audioBufferCache[url];
    try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const arrayBuf = await res.arrayBuffer();
        const ctx = getSharedAudioContext();
        if (!ctx) return null;
        const decoded = await ctx.decodeAudioData(arrayBuf);
        audioBufferCache[url] = decoded;
        return decoded;
    } catch (e) {
        return null;
    }
}

// Preload audio files early
try {
    loadAudioBuffer('/res/vk1.wav');
    loadAudioBuffer('/res/alarm.wav');
    loadAudioBuffer('/res/wakeup.wav');
} catch {}

/**
 * Robust zero-latency sound player
 */
async function playSoundFile(url, fallbackTone) {
    if (!state.soundEnabled) return;
    unlockAudioEngine();

    // 1. Try playing pre-decoded AudioBuffer via Web Audio API (Zero latency, multiple instances, no browser lock)
    try {
        const ctx = getSharedAudioContext();
        if (ctx) {
            if (ctx.state === 'suspended') {
                await ctx.resume().catch(() => {});
            }
            let buf = audioBufferCache[url];
            if (!buf) {
                buf = await loadAudioBuffer(url);
            }
            if (buf) {
                const src = ctx.createBufferSource();
                src.buffer = buf;
                const gain = ctx.createGain();
                gain.gain.value = 0.8;
                src.connect(gain);
                gain.connect(ctx.destination);
                src.start(0);
                return;
            }
        }
    } catch (e) {
        // Fall through to HTML5 audio
    }

    // 2. Secondary fallback: HTML5 Audio element
    try {
        const audio = new Audio(url);
        audio.volume = 0.8;
        const p = audio.play();
        if (p && p.catch) {
            p.catch(() => {
                if (typeof fallbackTone === 'function') fallbackTone();
            });
        }
    } catch (e) {
        if (typeof fallbackTone === 'function') fallbackTone();
    }
}

/**
 * Play sound for incoming message
 */
function playIncomingSound() {
    if (!state.soundEnabled) return;
    playSoundFile('/res/vk1.wav', () => {
        playWebAudioTone([587.33, 880], [0.12, 0.18], 'sine');
    });
}

/**
 * Play sound for outgoing message
 */
function playOutgoingSound() {
    if (!state.soundEnabled) return;
    playSoundFile('/res/vk1.wav', () => {
        playWebAudioTone([660, 990], [0.08, 0.12], 'triangle');
    });
}

/**
 * Play sound for alarm/wakeup
 */
function playAlarmSound() {
    if (!state.soundEnabled) return;
    playSoundFile('/res/alarm.wav', () => {
        playWebAudioAlarm();
    });
}

/**
 * Fallback Web Audio API synthesizer for notification sounds
 */
function playWebAudioTone(frequencies = [587.33, 880], durations = [0.1, 0.15], type = 'sine') {
    try {
        const ctx = getSharedAudioContext();
        if (!ctx) return;
        let now = ctx.currentTime;

        frequencies.forEach((freq, index) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            const dur = durations[index] || 0.1;

            osc.type = type;
            osc.frequency.setValueAtTime(freq, now);
            gain.gain.setValueAtTime(0.15, now);
            gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.start(now);
            osc.stop(now + dur);
            now += dur * 0.8;
        });
    } catch (e) {
        console.warn('AudioContext tone error:', e);
    }
}

/**
 * Helper to retrieve avatar URL for notifications
 */
function getContactAvatarUrlForNotification(email) {
    if (!email) return 'res/icon-192.png';
    const cleanEmail = email.toLowerCase().trim();
    if (typeof getContactOpenVKProfile === 'function') {
        const ovkProfile = getContactOpenVKProfile(cleanEmail);
        if (ovkProfile && ovkProfile.linked) {
            const ovkAvatar = ovkProfile.avatar || ovkProfile.photo_200 || ovkProfile.photo_100 || ovkProfile.photo || ovkProfile.photo_50;
            if (ovkAvatar) return ovkAvatar;
        }
    }
    if (typeof avatarCache !== 'undefined' && avatarCache && avatarCache.get) {
        const cached = avatarCache.get(cleanEmail);
        if (cached) return cached;
    }
    if (typeof getAvatarUrl === 'function') {
        const url = getAvatarUrl(cleanEmail);
        if (url) return url;
    }
    return 'res/icon-192.png';
}

/**
 * Trigger WakeUp visual shake animation, play audio alarm, and show JS popup notification
 */
function triggerWakeUpEffect(from, text, timestamp) {
    if (!from) return;
    const fromEmail = from.toLowerCase().trim();

    // 1. Play audio alarm sound instantly from preloaded audio
    playAlarmSound();

    // 2. Insert alarm message into chat (with shake effect target on the message bubble)
    const alarmText = '🔔 Собеседник отправил будильник!';
    handleIncomingMessage(fromEmail, alarmText, timestamp, false, null, true);

    // 3. Show JS popup notification using NewNotification
    const senderDisplayName = (typeof getContactDisplayName === 'function' ? getContactDisplayName(fromEmail) : '') || fromEmail;
    const avatarUrl = getContactAvatarUrlForNotification(fromEmail);

    if (typeof window.NewNotification === 'function') {
        window.NewNotification(
            senderDisplayName,
            'Вам отправили БУДИЛЬНИК!',
            avatarUrl,
            function () {
                if (typeof selectContact === 'function') {
                    selectContact(fromEmail);
                }
                if (typeof switchMobileTab === 'function') {
                    switchMobileTab('chat');
                }
                if (el.messageInput) {
                    el.messageInput.focus();
                }
            },
            6000
        );
    }
}

/**
 * Fallback Web Audio API synthesizer for alarm tone
 */
function playWebAudioAlarm() {
    try {
        const ctx = getSharedAudioContext();
        if (ctx) {
            const now = ctx.currentTime;

            [0, 0.15, 0.3, 0.45].forEach((offset) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sawtooth';
                osc.frequency.setValueAtTime(880, now + offset);
                osc.frequency.exponentialRampToValueAtTime(1760, now + offset + 0.1);
                gain.gain.setValueAtTime(0.3, now + offset);
                gain.gain.exponentialRampToValueAtTime(0.01, now + offset + 0.1);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now + offset);
                osc.stop(now + offset + 0.1);
            });
        }
    } catch (e) {
        console.warn('AudioContext alarm error:', e);
    }
}

/**
 * Handle outgoing message echo or optimistic update
 */
function handleOutgoingMessage(rawTo, text, timestamp) {
    if (!rawTo) return;
    const toEmail = rawTo.toLowerCase().trim();
    const now = timestamp ? (timestamp > 1e11 ? timestamp : timestamp * 1000) : Date.now();
    const msgTs = timestamp ? (timestamp > 1e11 ? Math.floor(timestamp / 1000) : timestamp) : Math.floor(Date.now() / 1000);

    if (!state.messages[toEmail]) {
        state.messages[toEmail] = [];
    }

    // Deduplicate if identical outgoing message was already added optimistically
    const isDuplicate = state.messages[toEmail].some(m => {
        if (!m.isMe || m.text !== text) return false;
        const mTs = m.timestamp > 1e11 ? Math.floor(m.timestamp / 1000) : m.timestamp;
        return Math.abs(mTs - msgTs) <= 5;
    });

    if (isDuplicate) {
        return;
    }

    state.messages[toEmail].push({
        from: state.myEmail || 'Я',
        text: text,
        timestamp: msgTs,
        isMe: true
    });

    if (!state.contacts[toEmail]) {
        state.contacts[toEmail] = {
            email: toEmail,
            nickname: toEmail,
            status: 1,
            unread: 0,
            lastActivity: now
        };
    } else {
        state.contacts[toEmail].lastActivity = now;
    }

    if (state.activeContact === toEmail) {
        renderChatHistory();
    }
    renderContacts();
    saveHistoryToStorage();
}

/**
 * Update UI controls based on authentication state
 */
function updateAuthUI(statusMessage) {
    const isAuth = (state.mrimState === 'authenticated');
    if (el.btnLogin) el.btnLogin.classList.toggle('hidden', isAuth);
    if (el.btnLogout) el.btnLogout.classList.toggle('hidden', !isAuth);
    if (el.btnReconnect) el.btnReconnect.classList.toggle('hidden', !isAuth);
    if (el.loginEmail) el.loginEmail.disabled = isAuth;
    if (el.loginPass) el.loginPass.disabled = isAuth;
    if (el.loginStatus) el.loginStatus.disabled = isAuth;

    if (el.messageInput) el.messageInput.disabled = !isAuth || !state.activeContact;
    if (el.btnSend) el.btnSend.disabled = !isAuth || !state.activeContact;
    if (el.btnSmiles) el.btnSmiles.disabled = !isAuth || !state.activeContact;
    if (el.btnWakeupActive) el.btnWakeupActive.disabled = !isAuth || !state.activeContact;

    if (!isAuth || !state.activeContact) {
        const smilePopup = document.getElementById('smile-picker-popup');
        if (smilePopup) smilePopup.classList.add('hidden');
    }

    const emailPreview = document.getElementById('user-email-preview');
    const userOpenVKLink = document.getElementById('user-openvk-link');
    const statusIndicator = document.getElementById('user-status-indicator');
    const avatarImg = document.getElementById('user-avatar-img');
    const defaultSvg = document.getElementById('user-avatar-default');

    const myOvkUrl = state.myEmail ? getContactOpenVKUrl(state.myEmail) : null;
    if (userOpenVKLink) {
        if (myOvkUrl) {
            userOpenVKLink.href = myOvkUrl;
            userOpenVKLink.textContent = 'Перейти к профилю';
            userOpenVKLink.classList.remove('hidden');
        } else {
            userOpenVKLink.classList.add('hidden');
        }
    }

    if (emailPreview) {
        if (isAuth && state.myEmail) {
            emailPreview.textContent = state.myEmail;
            emailPreview.className = 'vk-profile-name authenticated';
            if (el.authStatusBar) {
                el.authStatusBar.textContent = 'В сети (Mail.Ru Агент)';
            }
            if (el.wsStatusText) {
                el.wsStatusText.style.backgroundColor = '#4bb34b';
            }
            if (statusIndicator) {
                statusIndicator.className = 'user-status-indicator status-online';
                statusIndicator.title = `Статус: В сети (${state.myEmail})`;
            }
            if (avatarImg) applyAvatarWithFallbacks(avatarImg, state.myEmail, defaultSvg);
        } else if (statusMessage) {
            emailPreview.textContent = statusMessage;
            emailPreview.className = 'vk-profile-name' + (statusMessage.includes('Ошибка') ? ' error' : '');
            if (el.authStatusBar) {
                el.authStatusBar.textContent = statusMessage.includes('Ошибка') ? 'Ошибка подключения' : 'Отключено';
            }
            if (el.wsStatusText) {
                el.wsStatusText.style.backgroundColor = statusMessage.includes('Подключение') ? '#ffaa00' : '#e64646';
            }
            if (statusIndicator) {
                statusIndicator.className = 'user-status-indicator ' + (statusMessage.includes('Подключение') ? 'status-away' : 'status-offline');
                statusIndicator.title = statusMessage;
            }
            const currentEmail = state.myEmail || (el.loginEmail ? el.loginEmail.value.trim() : '');
            if (avatarImg && currentEmail) {
                applyAvatarWithFallbacks(avatarImg, currentEmail, defaultSvg);
            } else if (avatarImg && defaultSvg) {
                avatarImg.classList.add('hidden');
                defaultSvg.classList.remove('hidden');
            }
        } else {
            const loginInputVal = el.loginEmail ? el.loginEmail.value.trim() : '';
            emailPreview.textContent = loginInputVal || 'Не авторизован';
            emailPreview.className = 'vk-profile-name';
            if (el.authStatusBar) {
                el.authStatusBar.textContent = 'Сервер MRIM (mrim.su)';
            }
            if (el.wsStatusText) {
                el.wsStatusText.style.backgroundColor = state.wsConnected ? '#4bb34b' : '#e64646';
            }
            if (avatarImg && loginInputVal) {
                applyAvatarWithFallbacks(avatarImg, loginInputVal, defaultSvg);
            } else if (avatarImg && defaultSvg) {
                avatarImg.classList.add('hidden');
                defaultSvg.classList.remove('hidden');
            }
            if (statusIndicator) {
                statusIndicator.className = 'user-status-indicator status-offline';
                statusIndicator.title = 'Статус: Не в сети';
            }
        }
    }

    const chatMyStatusLabel = document.getElementById('chat-my-status-label');
    if (chatMyStatusLabel) {
        chatMyStatusLabel.textContent = isAuth ? 'online' : 'offline';
    }
    const chatMyAvatar = document.getElementById('chat-my-avatar');
    if (chatMyAvatar && isAuth && state.myEmail) {
        applyAvatarWithFallbacks(chatMyAvatar, state.myEmail);
    }
}

/**
 * Avatar Cache Manager using localStorage and Data URLs for instant loading
 */
const avatarCache = (function() {
    let cache = {};
    const CACHE_KEY = 'mrim_avatars_v1';
    const MAX_ENTRIES = 60;

    try {
        const stored = localStorage.getItem(CACHE_KEY);
        if (stored) cache = JSON.parse(stored);
    } catch (e) {
        cache = {};
    }

    function save() {
        try {
            const keys = Object.keys(cache);
            if (keys.length > MAX_ENTRIES) {
                const toDelete = keys.slice(0, keys.length - MAX_ENTRIES);
                toDelete.forEach(k => delete cache[k]);
            }
            localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
        } catch (e) {
            console.warn('Avatar cache storage limit reached or disabled:', e);
        }
    }

    return {
        get(email) {
            if (!email) return null;
            return cache[email.toLowerCase().trim()] || null;
        },
        set(email, dataUrl) {
            if (!email || !dataUrl) return;
            cache[email.toLowerCase().trim()] = dataUrl;
            save();
        },
        cacheImage(email, imgElement) {
            if (!email || !imgElement) return;
            const normEmail = email.toLowerCase().trim();
            if (cache[normEmail]) return;

            try {
                if (!imgElement.naturalWidth || !imgElement.naturalHeight) return;
                const canvas = document.createElement('canvas');
                canvas.width = Math.min(imgElement.naturalWidth, 128);
                canvas.height = Math.min(imgElement.naturalHeight, 128);
                const ctx = canvas.getContext('2d');
                ctx.drawImage(imgElement, 0, 0, canvas.width, canvas.height);
                const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
                this.set(normEmail, dataUrl);
            } catch (e) {
                // Ignore canvas export errors if any
            }
        }
    };
})();

/**
 * Helper to construct primary avatar URL according to MRIM server rules:
 * http://obraz.mrim.su/{domain}/{username}/_mrimavatar (proxied via /avatar/)
 */
function getAvatarUrl(email) {
    if (!email || typeof email !== 'string') return '';
    const cleanEmail = email.trim().toLowerCase();
    let username = cleanEmail;
    let domain = 'mail.ru';

    if (cleanEmail.includes('@')) {
        const parts = cleanEmail.split('@');
        username = parts[0].trim();
        domain = parts[1].trim();
    }

    if (!username || !domain) return '';
    return `/avatar/${encodeURIComponent(domain)}/${encodeURIComponent(username)}`;
}

/**
 * Safely set avatar image on an HTML <img> element with fallback to default silhouette SVG
 */
function applyAvatarWithFallbacks(imgElement, email, defaultSvgElement = null) {
    if (!imgElement) return;

    const cleanEmail = (email || '').trim().toLowerCase();
    if (!cleanEmail) {
        imgElement.dataset.currentEmail = '';
        imgElement.classList.add('hidden');
        if (defaultSvgElement) defaultSvgElement.classList.remove('hidden');
        return;
    }

    function showImage() {
        imgElement.classList.remove('hidden');
        if (defaultSvgElement) defaultSvgElement.classList.add('hidden');
    }

    const OPENVK_CAMERA_AVATAR = 'https://openvk.org/assets/packages/static/openvk/img/camera_200.png';

    function getFallbackAvatarUri() {
        return OPENVK_CAMERA_AVATAR;
    }

    function getVkDogSvgUri() {
        return OPENVK_CAMERA_AVATAR;
    }

    function getInitialSvgUri(str) {
        return OPENVK_CAMERA_AVATAR;
    }

    // 1. Check OpenVK avatar first
    const ovkProfile = getContactOpenVKProfile(cleanEmail);
    const isLinkedToOvk = !!(ovkProfile && ovkProfile.linked);
    const ovkAvatar = isLinkedToOvk ? (ovkProfile.avatar || ovkProfile.photo_200 || ovkProfile.photo_100 || ovkProfile.photo || ovkProfile.photo_50) : null;

    if (isLinkedToOvk && ovkAvatar) {
        if (imgElement.dataset.currentEmail === cleanEmail && imgElement.src === ovkAvatar) {
            showImage();
            return;
        }
        imgElement.dataset.currentEmail = cleanEmail;
        imgElement.removeAttribute('crossorigin');
        imgElement.onload = function() {
            showImage();
        };
        imgElement.onerror = function() {
            imgElement.onload = null;
            imgElement.onerror = null;
            const fallbackUrl = getAvatarUrl(cleanEmail);
            imgElement.src = fallbackUrl || getInitialSvgUri(cleanEmail);
            showImage();
        };
        imgElement.src = ovkAvatar;
        if (imgElement.complete && imgElement.naturalWidth > 0) {
            showImage();
        }
        return;
    }

    // If contact is linked to OpenVK but has no custom photo, route through proxy or fallback
    if (isLinkedToOvk) {
        imgElement.dataset.currentEmail = cleanEmail;
        imgElement.removeAttribute('crossorigin');
        imgElement.onload = function() {
            showImage();
        };
        imgElement.onerror = function() {
            imgElement.onload = null;
            imgElement.onerror = null;
            imgElement.src = getInitialSvgUri(cleanEmail);
            showImage();
        };
        imgElement.src = getAvatarUrl(cleanEmail) || getInitialSvgUri(cleanEmail);
        return;
    }

    // 2. Check local avatar cache for non-OpenVK accounts
    const cachedDataUrl = avatarCache.get(cleanEmail);
    if (cachedDataUrl) {
        imgElement.dataset.currentEmail = cleanEmail;
        imgElement.src = cachedDataUrl;
        showImage();
        return;
    }

    const avatarUrl = getAvatarUrl(cleanEmail);
    if (!avatarUrl) {
        imgElement.dataset.currentEmail = cleanEmail;
        imgElement.src = getVkDogSvgUri();
        showImage();
        return;
    }

    // If dataset email matches and src is set, ensure image is unhidden
    if (imgElement.dataset.currentEmail === cleanEmail && imgElement.src) {
        if (imgElement.complete) {
            if (imgElement.naturalWidth > 0) {
                showImage();
                avatarCache.cacheImage(cleanEmail, imgElement);
            } else {
                imgElement.src = getInitialSvgUri(cleanEmail);
                showImage();
            }
        } else {
            showImage();
        }
        return;
    }

    imgElement.dataset.currentEmail = cleanEmail;
    imgElement.removeAttribute('crossorigin');

    imgElement.onload = function() {
        showImage();
        avatarCache.cacheImage(cleanEmail, imgElement);
    };

    imgElement.onerror = function() {
        imgElement.onload = null;
        imgElement.onerror = null;
        imgElement.src = getInitialSvgUri(cleanEmail);
        showImage();
    };

    imgElement.src = avatarUrl;

    if (imgElement.complete) {
        if (imgElement.naturalWidth > 0) {
            showImage();
            avatarCache.cacheImage(cleanEmail, imgElement);
        } else {
            imgElement.onload = null;
            imgElement.onerror = null;
            imgElement.src = getInitialSvgUri(cleanEmail);
            showImage();
        }
    }
}

/**
 * Start direct chat and add contact to server list
 */
function handleDirectCompose(rawInput) {
    if (!rawInput) return;
    const email = rawInput.trim().toLowerCase();
    if (!email) return;

    // Check if query matches an existing contact by nickname or email
    const existingKey = Object.keys(state.contacts).find(k => 
        k.toLowerCase() === email || (state.contacts[k]?.nickname || '').toLowerCase() === email
    );

    const targetEmail = existingKey || email;

    if (!state.contacts[targetEmail]) {
        state.contacts[targetEmail] = {
            email: targetEmail,
            nickname: targetEmail,
            status: 1,
            unread: 0
        };
        // Add contact to server and request authorization
        logToConsole(`Добавление нового контакта в список и запрос авторизации: ${targetEmail}...`, 'info');
        sendWsCommand('add_contact', { email: targetEmail, nickname: targetEmail });
        sendWsCommand('authorize_contact', { email: targetEmail });
    }

    selectContact(targetEmail);
    if (el.directTo) {
        el.directTo.value = '';
    }
    if (el.directToChat) {
        el.directToChat.value = '';
    }
    renderContacts();
}

/**
 * Render Contacts list in left panel
 */
function renderContacts() {
    let keys = Object.keys(state.contacts);
    if (el.contactsCount) {
        el.contactsCount.textContent = `(${keys.length})`;
    }

    const filterText = (el.directTo ? el.directTo.value : '').trim().toLowerCase();
    if (filterText) {
        keys = keys.filter(email => {
            const nick = (state.contacts[email]?.nickname || '').toLowerCase();
            const displayName = getContactDisplayName(email).toLowerCase();
            return email.toLowerCase().includes(filterText) || nick.includes(filterText) || displayName.includes(filterText);
        });
    }

    el.contactsList.innerHTML = '';

    // If typing a search query, show quick "Write/Add" action item
    if (filterText) {
        const exactMatch = Object.keys(state.contacts).some(k => 
            k.toLowerCase() === filterText || (state.contacts[k]?.nickname || '').toLowerCase() === filterText || getContactDisplayName(k).toLowerCase() === filterText
        );

        if (!exactMatch) {
            const actionItem = document.createElement('div');
            actionItem.className = 'contact-item contact-search-action';
            actionItem.innerHTML = `
                <div class="contact-left">
                    <div class="contact-avatar-badge">
                        <div class="search-action-icon">👤+</div>
                    </div>
                    <div class="contact-name-group">
                        <span class="contact-name">Написать: <b>${escapeHtml(filterText)}</b></span>
                        <span class="contact-subtext">Добавить в контакты и начать диалог</span>
                    </div>
                </div>
            `;
            actionItem.onclick = () => handleDirectCompose(filterText);
            el.contactsList.appendChild(actionItem);
        }
    }

    if (keys.length === 0 && !filterText) {
        el.contactsList.innerHTML = '<div class="empty-list">Нет контактов (войдите в сеть)</div>';
        return;
    }

    if (keys.length === 0 && filterText) {
        // The actionItem is already appended above, no need for empty message blocking
        return;
    }

    keys.sort((a, b) => {
        const actA = getLastActivity(a);
        const actB = getLastActivity(b);
        if (actA !== actB) {
            return actB - actA;
        }
        const unreadA = state.contacts[a]?.unread || 0;
        const unreadB = state.contacts[b]?.unread || 0;
        if (unreadA !== unreadB) {
            return unreadB - unreadA;
        }
        const nameA = getContactDisplayName(a).toLowerCase();
        const nameB = getContactDisplayName(b).toLowerCase();
        return nameA.localeCompare(nameB);
    }).forEach(email => {
        const c = state.contacts[email];
        const item = document.createElement('div');
        item.className = 'contact-item' + (state.activeContact === email ? ' active' : '');
        item.onclick = () => selectContact(email);

        const left = document.createElement('div');
        left.className = 'contact-left';

        const avatarBadge = document.createElement('div');
        avatarBadge.className = 'contact-avatar-badge';

        const avatarImg = document.createElement('img');
        avatarImg.className = 'chat-avatar';
        avatarImg.alt = '';
        applyAvatarWithFallbacks(avatarImg, email);

        const dot = document.createElement('span');
        dot.className = 'contact-status-dot ' + getStatusClass(c.status);
        dot.title = c.status_title || 'Статус: ' + c.status;

        avatarBadge.appendChild(avatarImg);
        avatarBadge.appendChild(dot);

        const nameGroup = document.createElement('div');
        nameGroup.className = 'contact-name-group';

        const displayName = getContactDisplayName(email);
        const ovkProfile = getContactOpenVKProfile(email);
        const ovkUrl = getContactOpenVKUrl(email);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'contact-name';
        nameSpan.textContent = displayName;
        if (ovkProfile && ovkProfile.linked) {
            nameSpan.title = `${displayName} • OpenVK ID ${ovkProfile.openvk_user_id} (${email})`;
        } else {
            nameSpan.title = email;
        }

        nameGroup.appendChild(nameSpan);

        if (ovkUrl) {
            const ovkLink = document.createElement('a');
            ovkLink.className = 'contact-openvk-link';
            ovkLink.href = ovkUrl;
            ovkLink.target = '_blank';
            ovkLink.rel = 'noopener noreferrer';
            ovkLink.textContent = 'Перейти к профилю';
            ovkLink.title = `Открыть страницу ${displayName} в OpenVK (${ovkUrl})`;
            ovkLink.onclick = (e) => {
                e.stopPropagation();
                try {
                    window.open(ovkUrl, '_blank', 'noopener,noreferrer');
                } catch (_) {}
            };
            nameGroup.appendChild(ovkLink);

            avatarBadge.style.cursor = 'pointer';
            avatarBadge.title = `Открыть страницу ${displayName} в OpenVK (${ovkUrl})`;
            avatarBadge.onclick = (e) => {
                e.stopPropagation();
                try {
                    window.open(ovkUrl, '_blank', 'noopener,noreferrer');
                } catch (_) {}
            };
        }

        const dateSpan = document.createElement('span');
        dateSpan.className = 'contact-last-date';
        const lastAct = getLastActivity(email);
        if (lastAct) {
            dateSpan.textContent = formatMessageDate(lastAct);
        } else {
            dateSpan.textContent = 'Попробуйте написать первым';
        }

        nameGroup.appendChild(dateSpan);

        left.appendChild(avatarBadge);
        left.appendChild(nameGroup);
        item.appendChild(left);

        const right = document.createElement('div');
        right.className = 'contact-right';

        if (c.hasAuthReq) {
            const authBadge = document.createElement('span');
            authBadge.className = 'unread-badge';
            authBadge.style.backgroundColor = '#d29922';
            authBadge.textContent = '🔑';
            authBadge.title = 'Пользователь просит авторизацию';
            right.appendChild(authBadge);
        }

        if (c.unread && c.unread > 0) {
            const badge = document.createElement('span');
            badge.className = 'unread-badge';
            badge.textContent = c.unread;
            right.appendChild(badge);
        }

        item.appendChild(right);

        el.contactsList.appendChild(item);
    });
}

/**
 * Select active contact for chatting
 */
function selectContact(rawEmail) {
    if (!rawEmail) return;
    const email = rawEmail.toLowerCase().trim();
    state.activeContact = email;

    if (!state.contacts[email]) {
        state.contacts[email] = {
            email: email,
            nickname: email,
            status: 1,
            unread: 0
        };
    }
    state.contacts[email].unread = 0;

    if (el.currentChatTitle) {
        const cleanName = getContactDisplayName(email);
        el.currentChatTitle.textContent = `${cleanName} (${email})`;
    }
    updateChatTopHeader(email);
    
    const activeChatAvatar = document.getElementById('active-chat-avatar');
    if (activeChatAvatar) {
        applyAvatarWithFallbacks(activeChatAvatar, email);
    }
    const activeChatStatusDot = document.getElementById('active-chat-status-dot');
    if (activeChatStatusDot && state.contacts[email]) {
        activeChatStatusDot.className = 'contact-status-dot ' + getStatusClass(state.contacts[email].status);
        activeChatStatusDot.classList.remove('hidden');
    }

    // Update bottom send box avatars (My avatar on left, Peer avatar on right)
    const chatMyAvatar = document.getElementById('chat-my-avatar');
    if (chatMyAvatar) {
        applyAvatarWithFallbacks(chatMyAvatar, state.myEmail);
        const myOvkUrl = getContactOpenVKUrl(state.myEmail);
        if (myOvkUrl) {
            chatMyAvatar.style.cursor = 'pointer';
            chatMyAvatar.title = `Мой профиль OpenVK (${myOvkUrl})`;
            chatMyAvatar.onclick = () => {
                try { window.open(myOvkUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
            };
        } else {
            chatMyAvatar.style.cursor = 'default';
            chatMyAvatar.title = 'Я';
            chatMyAvatar.onclick = null;
        }
    }
    const chatMyStatusLabel = document.getElementById('chat-my-status-label');
    if (chatMyStatusLabel) {
        chatMyStatusLabel.textContent = (state.mrimState === 'authenticated') ? 'online' : 'offline';
    }
    const chatPeerAvatar = document.getElementById('chat-peer-avatar');
    if (chatPeerAvatar) {
        applyAvatarWithFallbacks(chatPeerAvatar, email);
        const peerOvkUrl = getContactOpenVKUrl(email);
        if (peerOvkUrl) {
            chatPeerAvatar.style.cursor = 'pointer';
            chatPeerAvatar.title = `Открыть страницу ${getContactDisplayName(email)} в OpenVK (${peerOvkUrl})`;
            chatPeerAvatar.onclick = () => {
                try { window.open(peerOvkUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
            };
        } else {
            chatPeerAvatar.style.cursor = 'default';
            chatPeerAvatar.title = 'Собеседник';
            chatPeerAvatar.onclick = null;
        }
    }
    const chatPeerStatusLabel = document.getElementById('chat-peer-status-label');
    if (chatPeerStatusLabel && state.contacts[email]) {
        const s = state.contacts[email].status;
        if (s === 1) {
            chatPeerStatusLabel.textContent = 'online';
        } else if (s === 2) {
            chatPeerStatusLabel.textContent = 'away';
        } else {
            chatPeerStatusLabel.textContent = 'offline';
        }
    }

    el.messageInput.disabled = (state.mrimState !== 'authenticated');
    el.btnSend.disabled = (state.mrimState !== 'authenticated');
    if (el.btnSmiles) el.btnSmiles.disabled = (state.mrimState !== 'authenticated');
    if (el.btnWakeupActive) el.btnWakeupActive.disabled = (state.mrimState !== 'authenticated');

    if (el.chatHeaderActions) {
        el.chatHeaderActions.classList.toggle('hidden', state.mrimState !== 'authenticated');
    }

    renderContacts();
    renderChatHistory();
    el.messageInput.focus();

    switchMobileTab('chat');
}

/**
 * Format timestamp as classic date with time (DD.MM.YY в HH:MM)
 */
function formatMessageDate(ts) {
    let d;
    if (!ts) {
        d = new Date();
    } else {
        d = new Date(ts > 1e11 ? ts : ts * 1000);
    }
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = String(d.getFullYear()).slice(-2);
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    return `${day}.${month}.${year} в ${hours}:${minutes}`;
}

function updateChatTopHeader(email) {
    const container = document.getElementById('mailru-chat-top-peer');
    if (!container) return;

    if (!email) {
        container.innerHTML = '';
        return;
    }

    const displayName = getContactDisplayName(email);
    const ovkUrl = getContactOpenVKUrl(email);

    if (ovkUrl) {
        container.innerHTML = `<a href="${ovkUrl}" target="_blank" rel="noopener noreferrer" class="chat-top-peer-name" title="Открыть страницу ${displayName} в OpenVK (${ovkUrl})">${displayName}</a>`;
    } else {
        container.innerHTML = `<span class="chat-top-peer-name" title="${email}">${displayName}</span>`;
    }
}

/**
 * Render chat messages matching classic VK dialog layout
 */
function renderChatHistory() {
    updateChatTopHeader(state.activeContact);
    if (!state.activeContact) {
        return;
    }

    const messages = state.messages[state.activeContact] || [];
    el.chatHistory.innerHTML = '';

    if (messages.length === 0) {
        el.chatHistory.innerHTML = '<div class="chat-welcome">История диалога пуста. Напишите сообщение!</div>';
        return;
    }

    messages.forEach(m => {
        const isMe = !!m.isMe;
        const item = document.createElement('div');
        item.className = 'message-item ' + (isMe ? 'msg-outgoing' : 'msg-incoming') + (m.isWakeUp ? ' wakeup-message shake-effect' : '');

        let authorName = '';
        if (isMe) {
            authorName = getContactDisplayName(state.myEmail || '') || state.myNick || 'Я';
        } else {
            authorName = getContactDisplayName(m.from) || m.senderNick || (m.from ? m.from.split('@')[0] : m.from);
        }

        const dateStr = formatMessageDate(m.timestamp);
        const timeTooltip = formatTime(m.timestamp);

        const authorEmail = isMe ? (state.myEmail || '') : (m.from || '');
        const ovkUrl = getContactOpenVKUrl(authorEmail);

        const contentWrap = document.createElement('div');
        contentWrap.className = 'msg-content-wrap';

        const avatar = document.createElement('img');
        avatar.className = 'msg-avatar';
        avatar.alt = authorName;
        applyAvatarWithFallbacks(avatar, isMe ? state.myEmail : m.from);

        const bodyCol = document.createElement('div');
        bodyCol.className = 'msg-body-col';

        let author;
        if (ovkUrl) {
            author = document.createElement('a');
            author.href = ovkUrl;
            author.target = '_blank';
            author.rel = 'noopener noreferrer';
            author.className = isMe ? 'msg-author me ovk-link' : 'msg-author ovk-link';
            author.textContent = authorName;
            author.title = `Открыть страницу ${authorName} в OpenVK (${ovkUrl})`;
            author.onclick = (e) => {
                e.stopPropagation();
                try {
                    window.open(ovkUrl, '_blank', 'noopener,noreferrer');
                } catch (_) {}
            };

            avatar.style.cursor = 'pointer';
            avatar.title = `Открыть страницу ${authorName} в OpenVK (${ovkUrl})`;
            avatar.onclick = (e) => {
                e.stopPropagation();
                try {
                    window.open(ovkUrl, '_blank', 'noopener,noreferrer');
                } catch (_) {}
            };
        } else {
            author = document.createElement('div');
            author.className = isMe ? 'msg-author me' : 'msg-author';
            author.textContent = authorName;
        }

        const text = document.createElement('div');
        text.className = 'msg-text';
        if (window.formatMessageWithSmiles) {
            window.formatMessageWithSmiles(text, m.text);
        } else {
            text.textContent = m.text;
        }

        bodyCol.appendChild(author);
        bodyCol.appendChild(text);

        if (m.isAuthReq || (!isMe && (m.text.includes('добавьте меня') || m.text.includes('Запрос авторизации')))) {
            const authCard = document.createElement('div');
            authCard.className = 'msg-auth-card';

            const inner = document.createElement('div');
            inner.className = 'auth-card-inner';

            const title = document.createElement('div');
            title.className = 'auth-card-title';
            title.innerHTML = `📬 <b>Запрос авторизации</b> от ${escapeHtml(m.from)}`;

            const btnApprove = document.createElement('button');
            btnApprove.type = 'button';
            btnApprove.className = 'btn btn-auth btn-approve-card';
            btnApprove.textContent = '✅ Одобрить авторизацию';
            btnApprove.onclick = () => {
                logToConsole(`Одобрение авторизации для ${m.from}...`, 'info');
                sendWsCommand('authorize_contact', { email: m.from });
                sendWsCommand('add_contact', { email: m.from, nickname: m.from });
                btnApprove.disabled = true;
                btnApprove.textContent = '✅ Авторизован!';
                if (state.contacts[m.from]) {
                    state.contacts[m.from].hasAuthReq = false;
                    renderContacts();
                }
            };

            inner.appendChild(title);
            inner.appendChild(btnApprove);
            authCard.appendChild(inner);
            bodyCol.appendChild(authCard);
        }

        contentWrap.appendChild(avatar);
        contentWrap.appendChild(bodyCol);

        const dateCol = document.createElement('div');
        dateCol.className = 'msg-date-col';
        dateCol.textContent = dateStr;
        dateCol.title = timeTooltip;

        item.appendChild(contentWrap);
        item.appendChild(dateCol);

        el.chatHistory.appendChild(item);
    });

    el.chatHistory.scrollTop = el.chatHistory.scrollHeight;
}

/**
 * Convert Unix timestamp to readable HH:MM:SS
 */
function formatTime(ts) {
    const d = !ts ? new Date() : new Date(ts > 1e11 ? ts : ts * 1000);
    return d.toLocaleTimeString('ru-RU', { hour12: false });
}

/**
 * Convert numeric MRIM status to CSS class
 */
function getStatusClass(status) {
    const st = Number(status) || 0;
    if (st === 1 || (st & 0x00000001)) return 'status-online';
    if (st === 2 || (st & 0x00000002)) return 'status-away';
    return 'status-offline';
}

/**
 * Append line to system log panel
 */
function logToConsole(message, level = 'info') {
    const line = document.createElement('div');
    line.className = `log-line log-${level}`;
    const time = new Date().toLocaleTimeString('ru-RU', { hour12: false });
    line.textContent = `[${time}] ${message}`;
    el.logsConsole.appendChild(line);
    el.logsConsole.scrollTop = el.logsConsole.scrollHeight;
}

// ==========================================
// Event Listeners
// ==========================================

if (el.loginForm) {
    el.loginForm.addEventListener('submit', (e) => {
        e.preventDefault();
        state.manualLogout = false;
        const email = el.loginEmail ? el.loginEmail.value.trim() : '';
        const password = el.loginPass ? el.loginPass.value : '';
        const status = el.loginStatus ? (parseInt(el.loginStatus.value, 10) || 1) : 1;
        const remember = isRememberMeEnabled();

        saveSavedCredentials(email, password, status, remember);

        updateAuthUI('Подключение к mrim.su...');
        sendWsCommand('login', { email, password, status });
    });
}

if (el.btnLogout) {
    el.btnLogout.addEventListener('click', () => {
        state.manualLogout = true;
        sendWsCommand('logout');
    });
}

if (el.btnReconnect) {
    el.btnReconnect.addEventListener('click', () => {
        logToConsole('Запрос на ручное переподключение (Reconnect)...', 'warning');
        sendWsCommand('reconnect');
    });
}

if (el.btnSettings) {
    el.btnSettings.addEventListener('click', () => {
        openSettingsModal();
    });
}

if (el.directTo) {
    el.directTo.addEventListener('input', () => {
        renderContacts();
    });
}

if (el.directContactForm) {
    el.directContactForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (el.directTo && el.directTo.value.trim()) {
            handleDirectCompose(el.directTo.value);
        }
    });
} else if (el.btnSelectContact) {
    el.btnSelectContact.addEventListener('click', (e) => {
        e.preventDefault();
        if (el.directTo && el.directTo.value.trim()) {
            handleDirectCompose(el.directTo.value);
        }
    });
}

if (el.searchPanelForm) {
    el.searchPanelForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (el.searchPanelInput && el.searchPanelInput.value.trim()) {
            handleDirectCompose(el.searchPanelInput.value);
        }
    });
}

if (el.btnSearchCompose) {
    el.btnSearchCompose.addEventListener('click', (e) => {
        e.preventDefault();
        if (el.searchPanelInput && el.searchPanelInput.value.trim()) {
            handleDirectCompose(el.searchPanelInput.value);
        }
    });
}

if (el.btnSearchAdd) {
    el.btnSearchAdd.addEventListener('click', () => {
        const email = el.searchPanelInput ? el.searchPanelInput.value.trim() : '';
        if (email) {
            logToConsole(`Отправка запроса на добавление и авторизацию контакта: ${email}...`, 'info');
            sendWsCommand('add_contact', { email, nickname: email });
            selectContact(email);
            if (el.searchPanelInput) el.searchPanelInput.value = '';
            renderContacts();
        }
    });
}

if (el.btnAddContact) {
    el.btnAddContact.addEventListener('click', () => {
        const email = el.directTo.value.trim();
        if (email) {
            logToConsole(`Отправка запроса на добавление и авторизацию контакта: ${email}...`, 'info');
            sendWsCommand('add_contact', { email, nickname: email });
            selectContact(email);
            el.directTo.value = '';
            renderContacts();
        }
    });
}

if (el.btnAuthorizeActive) {
    el.btnAuthorizeActive.addEventListener('click', () => {
        if (state.activeContact) {
            logToConsole(`Отправка пакета авторизации MRIM_CS_AUTHORIZE для ${state.activeContact}...`, 'info');
            sendWsCommand('authorize_contact', { email: state.activeContact });
        }
    });
}

if (el.btnClearHistory) {
    el.btnClearHistory.addEventListener('click', () => {
        clearHistoryForActiveContact();
    });
}

if (el.btnWakeupActive) {
    el.btnWakeupActive.addEventListener('click', () => {
        if (!state.activeContact) return;
        if (state.mrimState !== 'authenticated') {
            logToConsole('Ошибка: Вы должны войти в систему, чтобы отправлять Будильник.', 'error');
            return;
        }
        playAlarmSound();
        sendWsCommand('send_wakeup', { to: state.activeContact });
        handleOutgoingMessage(state.activeContact, '🔔 Вы отправили БУДИЛЬНИК!', Math.floor(Date.now() / 1000));
        logToConsole(`🔔 Отправлен БУДИЛЬНИК (WakeUp) контакту ${state.activeContact}`, 'info');
    });
}

if (el.btnSoundToggle) {
    el.btnSoundToggle.textContent = state.soundEnabled ? 'Звук: Вкл' : 'Звук: Выкл';
    el.btnSoundToggle.addEventListener('click', () => {
        unlockAudioEngine();
        state.soundEnabled = !state.soundEnabled;
        try {
            localStorage.setItem(SOUND_PREF_KEY, state.soundEnabled ? 'true' : 'false');
        } catch (e) {}
        el.btnSoundToggle.textContent = state.soundEnabled ? 'Звук: Вкл' : 'Звук: Выкл';
        logToConsole(`Звуковые уведомления ${state.soundEnabled ? 'включены' : 'выключены'}`, 'info');
        if (state.soundEnabled) {
            playOutgoingSound();
        }
    });
}

// Setup contenteditable messageInput behavior
function setupMessageInput() {
    if (!el.messageInput) return;

    Object.defineProperty(el.messageInput, 'value', {
        get() {
            let result = '';
            function walk(node) {
                for (let child = node.firstChild; child; child = child.nextSibling) {
                    if (child.nodeType === Node.TEXT_NODE) {
                        result += child.nodeValue;
                    } else if (child.nodeType === Node.ELEMENT_NODE) {
                        if (child.tagName === 'IMG' && child.dataset.smileId) {
                            const id = child.dataset.smileId;
                            const alt = child.dataset.smileAlt || '';
                            result += `<SMILE> id=${id} alt='${alt}'</SMILE>`;
                        } else if (child.tagName === 'BR') {
                            result += '\n';
                        } else if (child.tagName === 'DIV' || child.tagName === 'P') {
                            if (result.length > 0 && !result.endsWith('\n')) {
                                result += '\n';
                            }
                            walk(child);
                        } else {
                            walk(child);
                        }
                    }
                }
            }
            walk(el.messageInput);
            return result;
        },
        set(val) {
            if (!val) {
                el.messageInput.innerHTML = '';
                return;
            }
            const map = window.smileMap || {};
            const path = window.SMILE_PATH || '/res/';
            const smileRegex = /<SMILE>\s*id=(\d+)\s+alt='([^']*)'\s*<\/SMILE>/gi;

            let html = '';
            let lastIndex = 0;
            let match;
            smileRegex.lastIndex = 0;

            while ((match = smileRegex.exec(val)) !== null) {
                if (match.index > lastIndex) {
                    html += escapeHtml(val.substring(lastIndex, match.index));
                }
                const id = match[1];
                const alt = match[2] || '';
                const fileName = map[id] || alt || 'smile.gif';
                const safeAlt = escapeHtml(alt);
                const safeFileName = escapeHtml(fileName);
                const smileSrc = (window.getSmileSrc && window.getSmileSrc(id)) || `${path}${safeFileName}`;
                html += `<img src="${smileSrc}" data-smile-id="${id}" data-smile-alt="${safeAlt}" class="mrim-smile-input" draggable="false" alt="${safeAlt}">`;
                lastIndex = smileRegex.lastIndex;
            }
            if (lastIndex < val.length) {
                html += escapeHtml(val.substring(lastIndex));
            }

            html = html.replace(/\n/g, '<br>');
            el.messageInput.innerHTML = html;
        },
        configurable: true
    });

    Object.defineProperty(el.messageInput, 'disabled', {
        get() {
            return el.messageInput.getAttribute('contenteditable') === 'false';
        },
        set(val) {
            el.messageInput.setAttribute('contenteditable', val ? 'false' : 'true');
            if (val) {
                el.messageInput.classList.add('disabled');
            } else {
                el.messageInput.classList.remove('disabled');
            }
        },
        configurable: true
    });

    el.messageInput.addEventListener('paste', (e) => {
        e.preventDefault();
        const text = (e.clipboardData || window.clipboardData).getData('text/plain');
        document.execCommand('insertText', false, text);
    });

    el.messageInput.addEventListener('input', () => {
        if (el.messageInput.innerHTML === '<br>' || el.messageInput.textContent.trim() === '') {
            if (!el.messageInput.querySelector('img')) {
                el.messageInput.innerHTML = '';
            }
        }
    });

    el.messageInput.addEventListener('focus', () => {
        setTimeout(() => {
            if (el.chatHistory) {
                el.chatHistory.scrollTop = el.chatHistory.scrollHeight;
            }
        }, 300);
    });
}

setupMessageInput();

el.sendForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.messageInput.value;
    if (!text || !state.activeContact) return;

    // Play sound immediately when sending
    playOutgoingSound();

    // Optimistically render message in UI immediately
    handleOutgoingMessage(state.activeContact, text, Math.floor(Date.now() / 1000));

    sendWsCommand('send_message', {
        to: state.activeContact,
        text: text
    });

    el.messageInput.value = '';
    el.messageInput.style.height = '32px';
});

el.messageInput.addEventListener('input', () => {
    el.messageInput.style.height = 'auto';
    const newH = Math.min(Math.max(32, el.messageInput.scrollHeight), 96);
    el.messageInput.style.height = newH + 'px';
});

el.messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        el.sendForm.dispatchEvent(new Event('submit'));
    }
});

el.btnClearLogs.addEventListener('click', () => {
    el.logsConsole.innerHTML = '';
});

/**
 * Theme Manager logic (loads custom theme CSS from /styles/ directory or user uploaded CSS)
 */
const THEME_KEY = 'mrim_theme_preference_v1';
const CUSTOM_THEME_CSS_KEY = 'mrim_custom_theme_css_v1';

function getCurrentTheme() {
    return localStorage.getItem(THEME_KEY) || 'default';
}

function applyTheme(themeName) {
    const validThemes = [
        'default',
        'custom'
    ];
    if (!validThemes.includes(themeName)) {
        themeName = 'default';
    }

    const themeLink = document.getElementById('theme-stylesheet');
    let customStyleTag = document.getElementById('custom-theme-style');

    if (themeName === 'custom') {
        const customCss = localStorage.getItem(CUSTOM_THEME_CSS_KEY) || '';
        if (!customStyleTag) {
            customStyleTag = document.createElement('style');
            customStyleTag.id = 'custom-theme-style';
            document.head.appendChild(customStyleTag);
        }
        customStyleTag.textContent = customCss;
        if (themeLink) {
            themeLink.href = 'styles/default.css'; // Keep default as base structural style
        }
    } else {
        if (customStyleTag) {
            customStyleTag.textContent = '';
        }
        if (themeLink) {
            themeLink.href = `styles/${themeName}.css`;
        }
    }

    localStorage.setItem(THEME_KEY, themeName);
    updateCustomThemeUI(themeName);
}

function updateCustomThemeUI(currentTheme) {
    if (!el.customThemeUploadBox) return;
    if (currentTheme === 'custom') {
        el.customThemeUploadBox.classList.remove('hidden');
        if (el.customThemeStatus) {
            const hasCustomCss = !!localStorage.getItem(CUSTOM_THEME_CSS_KEY);
            el.customThemeStatus.textContent = hasCustomCss ? 'Пользовательская тема загружена и активна' : 'Выберите .css файл с вашего компьютера';
        }
    } else {
        el.customThemeUploadBox.classList.add('hidden');
    }
}

function restoreSavedTheme() {
    const theme = getCurrentTheme();
    applyTheme(theme);
    if (el.settingsThemeSelect) {
        el.settingsThemeSelect.value = theme;
    }
}

function openSettingsModal() {
    if (!el.settingsModal) return;
    if (el.settingsRememberMe) {
        el.settingsRememberMe.checked = isRememberMeEnabled();
    }
    const theme = getCurrentTheme();
    if (el.settingsThemeSelect) {
        el.settingsThemeSelect.value = theme;
    }
    updateCustomThemeUI(theme);
    updatePWAStatus();
    loadOpenVKStatus();
    el.settingsModal.classList.remove('hidden');
}

function closeSettingsModal() {
    if (!el.settingsModal) return;
    el.settingsModal.classList.add('hidden');
}

function updatePWAStatus() {
    const pwaStatusText = document.getElementById('pwa-status-text');
    if (!pwaStatusText) return;
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (isStandalone) {
        pwaStatusText.innerHTML = 'Приложение запущенно как PWA (автономный режим)';
    } else {
        pwaStatusText.innerHTML = 'В зависимости от устройства вы можете установить клиент на экран iPhone или ПК.';
    }
}

function saveSettings() {
    if (el.settingsRememberMe) {
        const remember = el.settingsRememberMe.checked;
        localStorage.setItem('mrim_remember_me_pref', remember ? 'true' : 'false');

        if (!remember) {
            localStorage.removeItem(CREDENTIALS_KEY);
        } else {
            const email = el.loginEmail ? el.loginEmail.value.trim() : '';
            const password = el.loginPass ? el.loginPass.value : '';
            const status = el.loginStatus ? (parseInt(el.loginStatus.value, 10) || 1) : 1;
            if (email && password) {
                saveSavedCredentials(email, password, status, true);
            }
        }
    }

    if (el.settingsThemeSelect) {
        const selectedTheme = el.settingsThemeSelect.value;
        applyTheme(selectedTheme);
        logToConsole(`Тема оформления изменена и сохранена: ${selectedTheme}`, 'info');
    }

    logToConsole('Настройки успешно сохранены.', 'info');
    closeSettingsModal();
}

function initSettingsModal() {
    // Setup modal tabs
    const modalTabs = document.querySelectorAll('.vk-modal-tab-btn');
    const tabPanes = {
        account: document.getElementById('settings-pane-account'),
        openvk:  document.getElementById('settings-pane-openvk'),
        theme:   document.getElementById('settings-pane-theme'),
        about:   document.getElementById('settings-pane-about'),
    };

    modalTabs.forEach(btn => {
        btn.addEventListener('click', () => {
            const targetTab = btn.getAttribute('data-tab');
            modalTabs.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            if (targetTab === 'openvk') {
                loadOpenVKStatus();
            }

            Object.keys(tabPanes).forEach(tabKey => {
                if (tabPanes[tabKey]) {
                    if (tabKey === targetTab) {
                        tabPanes[tabKey].classList.remove('hidden');
                        tabPanes[tabKey].classList.add('active');
                    } else {
                        tabPanes[tabKey].classList.add('hidden');
                        tabPanes[tabKey].classList.remove('active');
                    }
                }
            });
        });
    });

    if (el.settingsThemeSelect) {
        el.settingsThemeSelect.addEventListener('change', (e) => {
            const newTheme = e.target.value;
            applyTheme(newTheme);
            logToConsole(`Предпросмотр темы: ${newTheme}`, 'info');
        });
    }

    if (el.settingsCustomThemeFile) {
        el.settingsCustomThemeFile.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (!file) return;

            const reader = new FileReader();
            reader.onload = (event) => {
                const cssContent = event.target.result;
                localStorage.setItem(CUSTOM_THEME_CSS_KEY, cssContent);
                if (el.customThemeStatus) {
                    el.customThemeStatus.textContent = `Файл "${file.name}" успешно загружен!`;
                }
                applyTheme('custom');
                if (el.settingsThemeSelect) {
                    el.settingsThemeSelect.value = 'custom';
                }
                logToConsole(`Загружена пользовательская тема из файла: ${file.name}`, 'info');
            };
            reader.readAsText(file);
        });
    }

    if (el.btnSettings) {
        el.btnSettings.addEventListener('click', () => {
            openSettingsModal();
        });
    }

    if (el.btnSettingsChat) {
        el.btnSettingsChat.addEventListener('click', () => {
            openSettingsModal();
        });
    }

    if (el.btnSaveSettings) {
        el.btnSaveSettings.addEventListener('click', () => {
            saveSettings();
        });
    }

    if (el.btnCloseSettings) {
        el.btnCloseSettings.addEventListener('click', () => {
            closeSettingsModal();
        });
    }

    if (el.btnCloseSettingsX) {
        el.btnCloseSettingsX.addEventListener('click', () => {
            closeSettingsModal();
        });
    }

    if (el.settingsModal) {
        el.settingsModal.addEventListener('click', (e) => {
            if (e.target === el.settingsModal) {
                closeSettingsModal();
            }
        });
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && el.settingsModal && !el.settingsModal.classList.contains('hidden')) {
            closeSettingsModal();
        }
    });
}

// ==========================================
// OpenVK Bridge Module (Frontend Client)
// ==========================================
function getOrCreateClientId() {
    let clientId = localStorage.getItem('mrim_client_id');
    if (!clientId) {
        // Fallback to cookie if exists
        const cookieMatch = document.cookie.match(/(?:^|;\s*)mrim_client_id=([^;]+)/);
        if (cookieMatch && cookieMatch[1]) {
            clientId = decodeURIComponent(cookieMatch[1]);
        }
    }
    if (!clientId) {
        if (typeof crypto !== 'undefined' && crypto.randomUUID) {
            clientId = crypto.randomUUID();
        } else {
            clientId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
                var r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
                return v.toString(16);
            });
        }
    }
    try {
        localStorage.setItem('mrim_client_id', clientId);
        document.cookie = `mrim_client_id=${encodeURIComponent(clientId)}; path=/; max-age=315360000; SameSite=Lax`;
    } catch (_) {}
    return clientId;
}

let openvkState = {
    linked: false,
    openvk_user_id: null,
    username: null,
    first_name: null,
    last_name: null,
    full_name: null,
    avatar: null,
};

let openvkContactsCache = {};

function restoreCachedOpenVKContacts() {
    try {
        const saved = localStorage.getItem('mrim_openvk_contacts_cache');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed && typeof parsed === 'object') {
                openvkContactsCache = parsed;
            }
        }
    } catch (_) {}
}

/**
 * Get display name for a contact or current user.
 * If OpenVK link exists, use OpenVK full name (or username).
 * Otherwise fallback to MRIM contact nickname or email.
 */
function getContactDisplayName(rawEmail) {
    if (!rawEmail) return '';
    const email = rawEmail.toLowerCase().trim();

    // 1. Current user himself
    if (state.myEmail && email === state.myEmail.toLowerCase().trim()) {
        if (openvkState && openvkState.linked) {
            if (openvkState.full_name) return openvkState.full_name;
            if (openvkState.username) return openvkState.username;
        }
    }

    // 2. Contact from OpenVK contacts cache
    const ovk = openvkContactsCache[email];
    if (ovk && ovk.linked) {
        if (ovk.full_name) return ovk.full_name;
        if (ovk.username) return ovk.username;
    }

    // 3. Fallback to MRIM contact nickname
    const c = state.contacts[email];
    const mrimNick = c ? cleanMrimText(c.nickname) : '';
    if (mrimNick && mrimNick !== email) {
        return mrimNick;
    }

    return mrimNick || email;
}

/**
 * Get OpenVK profile info for contact if linked
 */
function getContactOpenVKProfile(rawEmail) {
    if (!rawEmail) return null;
    const email = rawEmail.toLowerCase().trim();
    if (state.myEmail && email === state.myEmail.toLowerCase().trim() && openvkState && openvkState.linked) {
        return openvkState;
    }
    return openvkContactsCache[email] || null;
}

/**
 * Get OpenVK profile page URL for contact or current user if linked.
 * Returns URL like https://openvk.su/ash or https://openvk.su/id20
 */
function getContactOpenVKUrl(rawEmail) {
    if (!rawEmail) return null;
    const email = rawEmail.toLowerCase().trim();
    const profile = getContactOpenVKProfile(email);
    if (!profile || !profile.linked) return null;

    const userId = profile.openvk_user_id || profile.id;
    let screenName = (profile.screen_name || profile.username || '').replace(/^@/, '').trim();
    const baseUrl = 'https://openvk.su';

    if (screenName) {
        return `${baseUrl}/${encodeURIComponent(screenName)}`;
    }
    if (userId) {
        return `${baseUrl}/id${userId}`;
    }
    return null;
}

/**
 * Fetch OpenVK profile information for contacts from the server
 */
async function resolveOpenVKContacts(emailsToFetch = []) {
    showAjLoader();
    try {
        let url = '/api/openvk/contacts';
        let res;
        if (Array.isArray(emailsToFetch) && emailsToFetch.length > 0) {
            res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ emails: emailsToFetch })
            });
        } else {
            res = await fetch(url);
        }

        if (res && res.ok) {
            const data = await res.json();
            if (data.success && data.contacts) {
                let changed = false;
                Object.keys(data.contacts).forEach(email => {
                    const cleanEmail = email.toLowerCase().trim();
                    const info = data.contacts[email];
                    if (info && info.linked) {
                        openvkContactsCache[cleanEmail] = info;
                        changed = true;
                    }
                });

                if (changed) {
                    try {
                        localStorage.setItem('mrim_openvk_contacts_cache', JSON.stringify(openvkContactsCache));
                    } catch (_) {}
                    renderContacts();
                    renderChatHistory();
                    if (state.activeContact) {
                        const cleanName = getContactDisplayName(state.activeContact);
                        if (el.currentChatTitle) {
                            el.currentChatTitle.textContent = `${cleanName} (${state.activeContact})`;
                        }
                        const activeChatAvatar = document.getElementById('active-chat-avatar');
                        if (activeChatAvatar) {
                            applyAvatarWithFallbacks(activeChatAvatar, state.activeContact);
                        }
                        const chatPeerAvatar = document.getElementById('chat-peer-avatar');
                        if (chatPeerAvatar) {
                            applyAvatarWithFallbacks(chatPeerAvatar, state.activeContact);
                        }
                    }
                    const chatMyAvatar = document.getElementById('chat-my-avatar');
                    if (chatMyAvatar && state.myEmail) {
                        applyAvatarWithFallbacks(chatMyAvatar, state.myEmail);
                    }
                }
            }
        }
    } catch (err) {
        console.warn('[OpenVK] Error resolving contacts OpenVK profiles:', err);
    } finally {
        hideAjLoader();
    }
}

function restoreCachedOpenVKProfile() {
    try {
        const saved = localStorage.getItem('mrim_openvk_profile');
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed && parsed.linked && parsed.openvk_user_id) {
                openvkState = {
                    linked: true,
                    openvk_user_id: parsed.openvk_user_id,
                    username: parsed.username || `id${parsed.openvk_user_id}`,
                    first_name: parsed.first_name || null,
                    last_name: parsed.last_name || null,
                    full_name: parsed.full_name || null,
                    avatar: parsed.avatar || null,
                };
                renderOpenVKUI();
            }
        }
    } catch (_) {}
}

async function loadOpenVKStatus() {
    const clientId = getOrCreateClientId();
    let email = (state.myEmail || '').trim().toLowerCase();
    if (!email) {
        try {
            const savedCredsRaw = localStorage.getItem('mrim_credentials');
            if (savedCredsRaw) {
                const parsed = JSON.parse(savedCredsRaw);
                if (parsed && parsed.email) {
                    email = parsed.email.trim().toLowerCase();
                }
            }
        } catch (_) {}
    }

    try {
        let url = `/api/openvk/status?client_id=${encodeURIComponent(clientId)}`;
        if (email) {
            url += `&email=${encodeURIComponent(email)}`;
        }
        const res = await fetch(url);
        if (res.ok) {
            const data = await res.json();
            if (data.success) {
                if (data.linked && data.openvk_user_id) {
                    const fullName = data.full_name || (data.first_name ? `${data.first_name} ${data.last_name || ''}`.trim() : null);
                    openvkState = {
                        linked: true,
                        openvk_user_id: data.openvk_user_id,
                        username: data.username || (data.openvk_user_id ? `id${data.openvk_user_id}` : null),
                        first_name: data.first_name || null,
                        last_name: data.last_name || null,
                        full_name: fullName,
                        avatar: data.avatar || data.photo_200 || data.photo_100 || null,
                    };
                    try {
                        localStorage.setItem('mrim_openvk_profile', JSON.stringify(openvkState));
                    } catch (_) {}
                } else {
                    openvkState = {
                        linked: false,
                        openvk_user_id: null,
                        username: null,
                        first_name: null,
                        last_name: null,
                        full_name: null,
                        avatar: null,
                    };
                    try {
                        localStorage.removeItem('mrim_openvk_profile');
                    } catch (_) {}
                }
                renderOpenVKUI();
                updateAuthUI();
                renderContacts();
                renderChatHistory();
            }
        }
    } catch (err) {
        console.warn('[OpenVKBridge] Error fetching status:', err);
    }
}

function renderOpenVKUI() {
    const unlinkedBox = document.getElementById('openvk-unlinked-box');
    const linkedBox = document.getElementById('openvk-linked-box');
    const fullnameEl = document.getElementById('openvk-display-fullname');
    const usernameEl = document.getElementById('openvk-display-username');
    const userIdEl = document.getElementById('openvk-display-userid');
    const avatarEl = document.getElementById('openvk-display-avatar');
    const fallbackEl = document.getElementById('openvk-avatar-fallback');
    const profileLinkEl = document.getElementById('openvk-profile-link');
    const instanceTagEl = document.getElementById('openvk-instance-tag');

    if (!unlinkedBox || !linkedBox) return;

    const baseInstanceUrl = localStorage.getItem('openvk_instance_url') || 'https://openvk.su';
    try {
        const host = new URL(baseInstanceUrl).hostname;
        if (instanceTagEl) instanceTagEl.textContent = host;
    } catch (_) {
        if (instanceTagEl) instanceTagEl.textContent = 'openvk.su';
    }

    if (openvkState.linked && openvkState.openvk_user_id) {
        unlinkedBox.classList.add('hidden');
        linkedBox.classList.remove('hidden');

        // Full Name
        if (fullnameEl) {
            const displayName = openvkState.full_name || (openvkState.first_name ? `${openvkState.first_name} ${openvkState.last_name || ''}`.trim() : `Пользователь #${openvkState.openvk_user_id}`);
            fullnameEl.textContent = displayName;
        }

        // Username
        if (usernameEl) {
            if (openvkState.username) {
                usernameEl.textContent = `@${openvkState.username.replace(/^@/, '')}`;
                usernameEl.style.display = 'inline';
            } else {
                usernameEl.textContent = `@id${openvkState.openvk_user_id}`;
                usernameEl.style.display = 'inline';
            }
        }

        // User ID
        if (userIdEl) {
            userIdEl.textContent = `ID: ${openvkState.openvk_user_id}`;
        }

        // Profile External Link
        if (profileLinkEl) {
            const userHandle = openvkState.username || `id${openvkState.openvk_user_id}`;
            profileLinkEl.href = `${baseInstanceUrl.replace(/\/$/, '')}/${userHandle.replace(/^@/, '')}`;
        }

        // Avatar Image
        if (avatarEl && fallbackEl) {
            if (openvkState.avatar) {
                avatarEl.src = openvkState.avatar;
                avatarEl.style.display = 'block';
                fallbackEl.classList.add('hidden');
                avatarEl.onerror = function() {
                    avatarEl.style.display = 'none';
                    fallbackEl.classList.remove('hidden');
                };
            } else {
                avatarEl.style.display = 'none';
                fallbackEl.classList.remove('hidden');
            }
        }
    } else {
        linkedBox.classList.add('hidden');
        unlinkedBox.classList.remove('hidden');
    }
    updateAuthUI();
}

function initOpenVKBridge() {
    const btnLink = document.getElementById('btn-openvk-link');
    const btnUnlink = document.getElementById('btn-openvk-unlink');
    const toggleConfig = document.getElementById('openvk-toggle-config');
    const configBox = document.getElementById('openvk-config-box');
    const toggleArrow = document.getElementById('openvk-toggle-arrow');
    const urlInput = document.getElementById('openvk-cfg-url');

    // Modal elements
    const loginModal = document.getElementById('openvk-login-modal');
    const btnCloseModal = document.getElementById('btn-close-openvk-modal');
    const btnCloseModalX = document.getElementById('btn-close-openvk-modal-x');
    const btnSubmitLogin = document.getElementById('btn-submit-openvk-login');
    const modalError = document.getElementById('openvk-modal-error');
    const inputUsername = document.getElementById('openvk-login-username');
    const inputPassword = document.getElementById('openvk-login-password');
    const inputToken = document.getElementById('openvk-login-token');
    const inputModalUrl = document.getElementById('openvk-login-url');

    // Tabs
    const tabPass = document.getElementById('openvk-auth-tab-pass');
    const tabToken = document.getElementById('openvk-auth-tab-token');
    const fieldsPass = document.getElementById('openvk-auth-fields-pass');
    const fieldsToken = document.getElementById('openvk-auth-fields-token');

    let currentAuthMode = 'password';

    function setAuthMode(mode) {
        currentAuthMode = mode;
        if (mode === 'password') {
            if (tabPass) tabPass.classList.add('active');
            if (tabToken) tabToken.classList.remove('active');
            if (fieldsPass) fieldsPass.classList.remove('hidden');
            if (fieldsToken) fieldsToken.classList.add('hidden');
        } else {
            if (tabPass) tabPass.classList.remove('active');
            if (tabToken) tabToken.classList.add('active');
            if (fieldsPass) fieldsPass.classList.add('hidden');
            if (fieldsToken) fieldsToken.classList.remove('hidden');
        }
    }

    if (tabPass) tabPass.addEventListener('click', () => setAuthMode('password'));
    if (tabToken) tabToken.addEventListener('click', () => setAuthMode('token'));

    function openModal() {
        if (!loginModal) return;
        if (modalError) {
            modalError.textContent = '';
            modalError.classList.add('hidden');
        }
        if (inputPassword) inputPassword.value = '';
        if (inputToken) inputToken.value = '';
        
        const savedUrl = (urlInput && urlInput.value.trim()) || localStorage.getItem('openvk_instance_url') || 'https://openvk.su';
        if (inputModalUrl) inputModalUrl.value = savedUrl;

        setAuthMode('password');
        loginModal.classList.remove('hidden');
        if (inputUsername) inputUsername.focus();
    }

    function closeModal() {
        if (loginModal) loginModal.classList.add('hidden');
        if (inputPassword) inputPassword.value = '';
    }

    if (btnLink) {
        btnLink.addEventListener('click', openModal);
    }
    if (btnCloseModal) btnCloseModal.addEventListener('click', closeModal);
    if (btnCloseModalX) btnCloseModalX.addEventListener('click', closeModal);

    if (loginModal) {
        loginModal.addEventListener('click', (e) => {
            if (e.target === loginModal) closeModal();
        });
    }

    // Restore custom config if saved
    const savedUrl = localStorage.getItem('openvk_instance_url');
    if (savedUrl && urlInput) {
        urlInput.value = savedUrl;
    }

    if (toggleConfig && configBox) {
        toggleConfig.addEventListener('click', (e) => {
            e.preventDefault();
            const isHidden = configBox.classList.toggle('hidden');
            if (toggleArrow) {
                toggleArrow.textContent = isHidden ? '▾' : '▴';
            }
        });
    }

    if (urlInput) {
        urlInput.addEventListener('change', () => {
            localStorage.setItem('openvk_instance_url', urlInput.value.trim());
        });
    }

    if (btnSubmitLogin) {
        btnSubmitLogin.addEventListener('click', async () => {
            const clientId = getOrCreateClientId();
            let openvkUrl = (inputModalUrl && inputModalUrl.value.trim()) || 'https://openvk.su';
            if (openvkUrl && !/^https?:\/\//i.test(openvkUrl)) {
                openvkUrl = 'https://' + openvkUrl;
            }
            localStorage.setItem('openvk_instance_url', openvkUrl);

            if (modalError) modalError.classList.add('hidden');

            btnSubmitLogin.disabled = true;
            btnSubmitLogin.textContent = 'Авторизация...';

            try {
                if (currentAuthMode === 'password') {
                    const username = inputUsername ? inputUsername.value.trim() : '';
                    const password = inputPassword ? inputPassword.value : '';

                    if (!username || !password) {
                        if (modalError) {
                            modalError.textContent = 'Пожалуйста, введите E-mail (или логин) и пароль.';
                            modalError.classList.remove('hidden');
                        }
                        btnSubmitLogin.disabled = false;
                        btnSubmitLogin.textContent = 'Войти в OpenVK';
                        return;
                    }

                    const mrimEmail = (state.myEmail || '').trim().toLowerCase();
                    const res = await fetch('/api/openvk/acquire', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            client_id: clientId,
                            mrim_email: mrimEmail,
                            username: username,
                            password: password,
                            openvk_url: openvkUrl
                        })
                    });

                    let data = {};
                    try {
                        data = await res.json();
                    } catch (_) {
                        data = { success: false, error: 'Неверный ответ сервера' };
                    }

                    if (res.ok && data.success) {
                        const fullName = data.full_name || (data.first_name ? `${data.first_name} ${data.last_name || ''}`.trim() : null);
                        openvkState = {
                            linked: true,
                            openvk_user_id: data.openvk_user_id,
                            username: data.username || (data.openvk_user_id ? `id${data.openvk_user_id}` : null),
                            first_name: data.first_name || null,
                            last_name: data.last_name || null,
                            full_name: fullName,
                            avatar: data.avatar || data.photo_200 || data.photo_100 || null,
                        };
                        try {
                            localStorage.setItem('mrim_openvk_profile', JSON.stringify(openvkState));
                        } catch (_) {}
                        renderOpenVKUI();
                        renderContacts();
                        renderChatHistory();
                        closeModal();
                        logToConsole(`OpenVK успешно привязан: ID ${data.openvk_user_id} (${data.username || ''})`, 'info');
                        resolveOpenVKContacts(Object.keys(state.contacts));
                    } else {
                        if (modalError) {
                            modalError.textContent = data.error || 'Не удалось авторизоваться в OpenVK';
                            modalError.classList.remove('hidden');
                        }
                    }
                } else {
                    const token = inputToken ? inputToken.value.trim() : '';
                    if (!token) {
                        if (modalError) {
                            modalError.textContent = 'Пожалуйста, введите Access Token OpenVK.';
                            modalError.classList.remove('hidden');
                        }
                        btnSubmitLogin.disabled = false;
                        btnSubmitLogin.textContent = 'Войти в OpenVK';
                        return;
                    }

                    const mrimEmail = (state.myEmail || '').trim().toLowerCase();
                    const res = await fetch('/api/openvk/link', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            client_id: clientId,
                            mrim_email: mrimEmail,
                            token: token,
                            openvk_url: openvkUrl
                        })
                    });

                    let data = {};
                    try {
                        data = await res.json();
                    } catch (_) {
                        data = { success: false, error: 'Неверный ответ сервера' };
                    }

                    if (res.ok && data.success) {
                        const fullName = data.full_name || (data.first_name ? `${data.first_name} ${data.last_name || ''}`.trim() : null);
                        openvkState = {
                            linked: true,
                            openvk_user_id: data.openvk_user_id,
                            username: data.username || (data.openvk_user_id ? `id${data.openvk_user_id}` : null),
                            first_name: data.first_name || null,
                            last_name: data.last_name || null,
                            full_name: fullName,
                            avatar: data.avatar || data.photo_200 || data.photo_100 || null,
                        };
                        try {
                            localStorage.setItem('mrim_openvk_profile', JSON.stringify(openvkState));
                        } catch (_) {}
                        renderOpenVKUI();
                        renderContacts();
                        renderChatHistory();
                        closeModal();
                        logToConsole(`OpenVK успешно привязан: ID ${data.openvk_user_id} (${data.username || ''})`, 'info');
                        resolveOpenVKContacts(Object.keys(state.contacts));
                    } else {
                        if (modalError) {
                            modalError.textContent = data.error || 'Не удалось проверить токен OpenVK';
                            modalError.classList.remove('hidden');
                        }
                    }
                }
            } catch (err) {
                if (modalError) {
                    modalError.textContent = `Ошибка сети: ${err.message}`;
                    modalError.classList.remove('hidden');
                }
            } finally {
                btnSubmitLogin.disabled = false;
                btnSubmitLogin.textContent = 'Войти в OpenVK';
            }
        });
    }

    if (btnUnlink) {
        btnUnlink.addEventListener('click', async () => {
            const clientId = getOrCreateClientId();
            const mrimEmail = (state.myEmail || '').trim().toLowerCase();
            btnUnlink.disabled = true;
            try {
                const res = await fetch('/api/openvk/unlink', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ client_id: clientId, mrim_email: mrimEmail })
                });
                const data = await res.json();
                if (res.ok && data.success) {
                    openvkState = {
                        linked: false,
                        openvk_user_id: null,
                        username: null,
                        first_name: null,
                        last_name: null,
                        full_name: null,
                        avatar: null,
                    };
                    try {
                        localStorage.removeItem('mrim_openvk_profile');
                    } catch (_) {}
                    renderOpenVKUI();
                    renderContacts();
                    renderChatHistory();
                    logToConsole('Связь с OpenVK успешно удалена', 'info');
                }
            } catch (err) {
                console.warn('[OpenVKBridge] Error unlinking:', err);
            } finally {
                btnUnlink.disabled = false;
            }
        });
    }

    restoreCachedOpenVKProfile();
    restoreCachedOpenVKContacts();
    loadOpenVKStatus();
    resolveOpenVKContacts();
}

// Start WebSocket connection when DOM is ready
window.addEventListener('DOMContentLoaded', () => {
    restoreSavedTheme();
    restoreSavedCredentials();
    connectWebSocket();
    initLoginPanelToggle();
    initLogsPanelToggle();
    initMobileNavigation();
    initSmilePicker();
    initSettingsModal();
    initOpenVKBridge();
    initPWAManager();
});

// ==========================================
// PWA (Progressive Web App) Manager
// ==========================================
let deferredPwaPrompt = null;

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
    const nativeBox = document.getElementById('pwa-native-install-box');
    if (nativeBox) {
        nativeBox.classList.remove('hidden');
    }
});

function initPWAManager() {
    // Register Service Worker
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').then((reg) => {
            console.log('[PWA] Service Worker успешно зарегистрирован:', reg.scope);
        }).catch((err) => {
            console.warn('[PWA] Ошибка регистрации Service Worker:', err);
        });
    }

    const btnTriggerInstall = document.getElementById('btn-pwa-trigger-install');

    if (btnTriggerInstall) {
        btnTriggerInstall.addEventListener('click', async () => {
            if (deferredPwaPrompt) {
                deferredPwaPrompt.prompt();
                const { outcome } = await deferredPwaPrompt.userChoice;
                console.log(`[PWA] Результат установки: ${outcome}`);
                deferredPwaPrompt = null;
                const nativeBox = document.getElementById('pwa-native-install-box');
                if (nativeBox) nativeBox.classList.add('hidden');
                closeSettingsModal();
            }
        });
    }
}

// ==========================================
// Smile Picker Controls (Dark Compact Popup)
// ==========================================
function initSmilePicker() {
    const btnSmiles = document.getElementById('btn-smiles');
    const popup = document.getElementById('smile-picker-popup');
    const smileGrid = document.getElementById('smile-picker-grid');
    const emojiGrid = document.getElementById('emoji-picker-grid');
    const kaomojiGrid = document.getElementById('kaomoji-picker-grid');
    const btnClose = document.getElementById('btn-close-smiles');
    const tabSmiles = document.getElementById('tab-btn-smiles');
    const tabEmojis = document.getElementById('tab-btn-emojis');
    const tabKaomoji = document.getElementById('tab-btn-kaomoji');
    const input = el.messageInput;

    if (!btnSmiles || !popup || !smileGrid) return;

    let activeTab = 'smiles';

    // Rich emoji set matching Mail.Ru Agent & Reference categories
    const emojiList = [
        // Vehicles & Travel (from reference screenshot)
        "🚗", "🚚", "🚛", "🚜", "🚝", "🚋", "🚡", "🚠", 
        "🚣", "🚤", "🚧", "🚨", "🚪", "🚬", "🚴", "🏃", 
        "🚹", "🚺", "🚻", "🚽", "🚿", "🛀", "🇩🇪", "������🇸", 
        "🇫🇷", "🇬🇧", "🇮🇹", "🇯🇵", "🇰🇷", "🇷🇺", "🇺🇸", "🇺🇦",
        // Smileys & People
        "😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣",
        "😊", "😇", "🙂", "🙃", "😉", "😌", "😍", "🥰",
        "😘", "😗", "😙", "😚", "😋", "😛", "😝", "😜",
        "🤪", "🤨", "🧐", "🤓", "😎", "🥳", "😏", "😒",
        "😞", "😔", "😟", "😕", "🙁", "☹️", "😣", "😖",
        "😫", "😩", "🥺", "😢", "😭", "😤", "😠", "😡",
        "🤯", "😳", "🥵", "🥶", "😱", "😨", "😰", "😥",
        "🤔", "🤭", "🤫", "🤥", "😶", "😐", "😑", "😬",
        // Gestures & Hearts
        "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "💔",
        "❣️", "💕", "💞", "💓", "💗", "💖", "💘", "💝",
        "👍", "👎", "👊", "✊", "🤛", "🤜", "🤞", "✌️",
        "🤟", "🤘", "👌", "🤏", "👈", "👉", "👆", "👇",
        "👋", "🤙", "💪", "🙏", "👣", "👀", "💋", "🔥"
    ];

    const kaomojiList = [
        "(⁠◕⁠ᴗ⁠◕⁠✿⁠)", "(⁠*⁠^⁠-⁠^⁠*⁠)", "⊂(￣▽￣)⊃", "(⁠≧⁠◡⁠≦⁠)", "＼(￣▽￣)／", "ヽ(♡‿♡)ノ",
        "(⁠｡⁠♥⁠‿⁠♥⁠｡⁠)", "(⁠◠⁠‿⁠◕⁠)", "ԅ(¯ㅂ¯ԅ)", "(⁠/⁠¯⁠◡⁠o⁠)⁠/⁠*⁠:⁠･ﾟ", "(⁠~⁠￣⁠³⁠￣⁠)⁠~", "(b_d)",
        "(⁠Φ⁠ω⁠Φ⁠)", "(⁠=⁠^⁠･⁠ω⁠･⁠^⁠=⁠)", "(⁠^⁠=⁠◕⁠ᴥ⁠◕⁠=⁠^⁠)", "ʕ⁠·⁠ᴥ⁠·⁠ʔ", "(⁠`⁠･⁠ω⁠･⁠´⁠)", "(⁠;⁠Φ⁠ω⁠Φ⁠)",
        "¯\\_(ツ)_/¯", "(⁠ಠ⁠_⁠ಠ⁠)", "(¬_¬)", "(⁠•⁠a⁠•⁠)", "ヽ(°□°)ﾉ", "└(°o°)┘",
        "(⁠⊙⁠_⁠⊙⁠)", "(⁠~⁠_⁠~⁠;⁠)", "(⁠╯⁠°⁠□⁠°⁠)⁠╯⁠︵⁠ ⁠┻⁠━⁠┻", "┬─┬ノ( º _ ºノ)", "(⁠ง⁠•⁠_⁠•⁠)⁠ง", "(⁠ノ⁠_⁠<⁠)",
        "(⁠;⁠_⁠;⁠)", "(⁠╥⁠﹏⁠╥⁠)", "(⁠ﾉ⁠◕⁠ヮ⁠◕⁠)⁠ﾉ⁠*⁠:⁠･ﾟ⁠✧", "(⁠-⁠_⁠-⁠)", "(⁠★⁠ω⁠★⁠)", "└(™_™)┐"
    ];

    function switchTab(tab) {
        activeTab = tab;
        [tabSmiles, tabEmojis, tabKaomoji].forEach(t => t && t.classList.remove('active'));
        [smileGrid, emojiGrid, kaomojiGrid].forEach(g => g && g.classList.add('hidden'));

        if (tab === 'emojis') {
            if (tabEmojis) tabEmojis.classList.add('active');
            if (emojiGrid) {
                emojiGrid.classList.remove('hidden');
                if (emojiGrid.children.length === 0) renderEmojiGrid();
            }
        } else if (tab === 'kaomoji') {
            if (tabKaomoji) tabKaomoji.classList.add('active');
            if (kaomojiGrid) {
                kaomojiGrid.classList.remove('hidden');
                if (kaomojiGrid.children.length === 0) renderKaomojiGrid();
            }
        } else {
            if (tabSmiles) tabSmiles.classList.add('active');
            if (smileGrid) {
                smileGrid.classList.remove('hidden');
                if (smileGrid.children.length === 0) renderSmileGrid();
            }
        }

        requestAnimationFrame(positionSmilePicker);
    }

    if (tabSmiles) {
        tabSmiles.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            switchTab('smiles');
        });
    }

    if (tabEmojis) {
        tabEmojis.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            switchTab('emojis');
        });
    }

    if (tabKaomoji) {
        tabKaomoji.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            switchTab('kaomoji');
        });
    }

    function renderSmileGrid() {
        if (!smileGrid) return;
        smileGrid.innerHTML = '';
        const map = window.smileMap || {};
        const path = window.SMILE_PATH || '/res/';

        Object.keys(map).forEach(id => {
            const fileName = map[id];
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'smile-picker-item';
            item.title = fileName;
            item.setAttribute('data-id', id);

            const img = document.createElement('img');
            img.src = (window.getSmileSrc && window.getSmileSrc(id)) || `${path}${fileName}`;
            img.alt = fileName;
            img.loading = 'lazy';

            item.appendChild(img);

            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                insertSmile(id);
                closeSmilePicker();
            });

            smileGrid.appendChild(item);
        });
    }

    function renderEmojiGrid() {
        if (!emojiGrid) return;
        emojiGrid.innerHTML = '';
        emojiList.forEach(em => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'emoji-picker-item';
            item.title = em;
            item.textContent = em;

            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                insertKaomoji(em);
                closeSmilePicker();
            });

            emojiGrid.appendChild(item);
        });
    }

    function renderKaomojiGrid() {
        if (!kaomojiGrid) return;
        kaomojiGrid.innerHTML = '';
        kaomojiList.forEach(km => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'kaomoji-picker-item';
            item.title = km;
            item.textContent = km;

            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                insertKaomoji(km);
                closeSmilePicker();
            });

            kaomojiGrid.appendChild(item);
        });
    }

    function insertKaomoji(km) {
        if (!input || input.disabled || input.getAttribute('contenteditable') === 'false') return;
        input.focus();

        const sel = window.getSelection();
        let range;

        if (sel && sel.rangeCount > 0 && input.contains(sel.anchorNode)) {
            range = sel.getRangeAt(0);
        } else {
            range = document.createRange();
            range.selectNodeContents(input);
            range.collapse(false);
        }

        const textNode = document.createTextNode(km + ' ');
        range.deleteContents();
        range.insertNode(textNode);

        // Position selection right after the inserted text
        range.setStartAfter(textNode);
        range.setEndAfter(textNode);
        sel.removeAllRanges();
        sel.addRange(range);

        input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function insertSmile(id) {
        if (!input || input.disabled || input.getAttribute('contenteditable') === 'false') return;
        input.focus();

        const map = window.smileMap || {};
        const path = window.SMILE_PATH || '/res/';
        const fileName = map[id] || '';

        const sel = window.getSelection();
        let range;

        if (sel && sel.rangeCount > 0 && input.contains(sel.anchorNode)) {
            range = sel.getRangeAt(0);
        } else {
            range = document.createRange();
            range.selectNodeContents(input);
            range.collapse(false);
        }

        const img = document.createElement('img');
        img.src = (window.getSmileSrc && window.getSmileSrc(id)) || `${path}${fileName}`;
        img.className = 'mrim-smile-input';
        img.alt = fileName;
        img.dataset.smileId = id;
        img.dataset.smileAlt = fileName;
        img.draggable = false;

        range.deleteContents();
        range.insertNode(img);

        // Position selection right after the inserted img element
        range.setStartAfter(img);
        range.setEndAfter(img);
        sel.removeAllRanges();
        sel.addRange(range);

        input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function positionSmilePicker() {
        if (!popup || popup.classList.contains('hidden') || !btnSmiles) return;
        const sendBox = el.sendForm || document.getElementById('send-form');
        if (!sendBox) return;

        const sendBoxRect = sendBox.getBoundingClientRect();
        const btnRect = btnSmiles.getBoundingClientRect();

        if (sendBoxRect.width === 0 || btnRect.width === 0) return;

        // Center of the smile button relative to send form right edge
        const btnCenterFromRight = sendBoxRect.right - (btnRect.left + btnRect.width / 2);
        
        // Popup width
        const popupWidth = popup.offsetWidth || 260;
        
        // Preferred arrow position (offset from right edge of popup)
        const preferredArrowRight = 24;

        // Ideal popup right position so arrow tip (at preferredArrowRight) matches btnCenterFromRight
        let popupRight = Math.round(btnCenterFromRight - preferredArrowRight);

        // Ensure popup doesn't overflow the left edge of the send box
        const maxPopupRight = Math.max(8, Math.round(sendBoxRect.width - popupWidth - 8));
        
        // Clamp popupRight to valid bounds [8, maxPopupRight]
        popupRight = Math.max(8, Math.min(popupRight, maxPopupRight));

        // Compute the exact arrow offset from right of popup so that:
        // popupRight + arrowRight === btnCenterFromRight
        let arrowRight = Math.round(btnCenterFromRight - popupRight);

        // Keep arrow safely inside popup bounds (respecting 7px border-radius)
        arrowRight = Math.max(14, Math.min(arrowRight, popupWidth - 14));

        popup.style.setProperty('--popup-right', `${popupRight}px`);
        popup.style.setProperty('--arrow-right', `${arrowRight}px`);
        popup.style.right = `${popupRight}px`;
        popup.style.left = 'auto';

        const arrowEl = popup.querySelector('.smile-picker-arrow');
        if (arrowEl) {
            arrowEl.style.right = `${arrowRight}px`;
        }
    }

    function openSmilePicker() {
        if (input && input.disabled) return;
        if (activeTab === 'smiles' && smileGrid.children.length === 0) {
            renderSmileGrid();
        } else if (activeTab === 'kaomoji' && kaomojiGrid.children.length === 0) {
            renderKaomojiGrid();
        }
        popup.classList.remove('hidden');
        positionSmilePicker();
        requestAnimationFrame(positionSmilePicker);
    }

    function closeSmilePicker() {
        popup.classList.add('hidden');
    }

    function toggleSmilePicker(e) {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        if (popup.classList.contains('hidden')) {
            openSmilePicker();
        } else {
            closeSmilePicker();
        }
    }

    btnSmiles.addEventListener('click', toggleSmilePicker);

    // Reposition picker on window resize, scroll, or container size changes
    window.addEventListener('resize', positionSmilePicker);
    window.addEventListener('orientationchange', positionSmilePicker);

    if (window.ResizeObserver) {
        const ro = new ResizeObserver(() => {
            if (!popup.classList.contains('hidden')) {
                positionSmilePicker();
            }
        });
        if (el.sendForm) ro.observe(el.sendForm);
        if (btnSmiles) ro.observe(btnSmiles);
    }

    if (btnClose) {
        btnClose.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeSmilePicker();
        });
    }

    // Close on click outside
    document.addEventListener('click', (e) => {
        if (!popup.classList.contains('hidden')) {
            if (!popup.contains(e.target) && !btnSmiles.contains(e.target)) {
                closeSmilePicker();
            }
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !popup.classList.contains('hidden')) {
            closeSmilePicker();
        }
    });

    // Attach link triggers smile popup or file stub
    const btnAttachLink = document.getElementById('btn-attach-link');
    if (btnAttachLink) {
        btnAttachLink.addEventListener('click', (e) => {
            e.preventDefault();
            toggleSmilePicker(e);
        });
    }
}

// ==========================================
// Collapsible Logs Panel Controls
// ==========================================
function initLogsPanelToggle() {
    const logsPanel = document.getElementById('logs-panel');
    const logsHeader = document.getElementById('logs-header');
    const toggleBtn = document.getElementById('btn-toggle-logs');

    if (!logsPanel || !toggleBtn) return;

    function toggleLogs(e) {
        if (e && e.target && e.target.id === 'btn-clear-logs') return; // Don't toggle if clearing logs
        const isCollapsed = logsPanel.classList.contains('collapsed');
        if (isCollapsed) {
            logsPanel.classList.remove('collapsed');
            toggleBtn.setAttribute('aria-expanded', 'true');
            toggleBtn.title = 'Свернуть лог';
        } else {
            logsPanel.classList.add('collapsed');
            toggleBtn.setAttribute('aria-expanded', 'false');
            toggleBtn.title = 'Развернуть лог';
        }
    }

    if (logsHeader) {
        logsHeader.addEventListener('click', (e) => {
            if (e.target.closest('#btn-clear-logs')) return;
            toggleLogs(e);
        });
    }
}

// ==========================================
// Compact / Expandable Login Panel Controls
// ==========================================
function initLoginPanelToggle() {
    const loginPanel = document.getElementById('login-panel');
    const toggleBtn = document.getElementById('btn-toggle-login');
    const emailInput = document.getElementById('login-email');
    const btnLogin = document.getElementById('btn-login');

    if (!loginPanel || !toggleBtn) return;

    function handleEmailInput() {
        if (state.mrimState !== 'authenticated') {
            updateAuthUI();
        }
    }

    // Toggle expand/collapse state
    toggleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        const isExpanded = loginPanel.classList.contains('expanded');
        if (isExpanded) {
            loginPanel.classList.remove('expanded');
            loginPanel.classList.add('collapsed');
            toggleBtn.setAttribute('aria-expanded', 'false');
            toggleBtn.title = 'Развернуть панель';
        } else {
            loginPanel.classList.remove('collapsed');
            loginPanel.classList.add('expanded');
            toggleBtn.setAttribute('aria-expanded', 'true');
            toggleBtn.title = 'Свернуть панель';
        }
    });

    // Auto-expand if clicking 'Войти в Агент' while panel is collapsed and form fields are missing
    if (btnLogin) {
        btnLogin.addEventListener('click', () => {
            if (loginPanel.classList.contains('collapsed') && (!emailInput.value.trim() || !document.getElementById('login-pass').value)) {
                loginPanel.classList.remove('collapsed');
                loginPanel.classList.add('expanded');
                toggleBtn.setAttribute('aria-expanded', 'true');
                if (!emailInput.value.trim()) {
                    emailInput.focus();
                } else {
                    document.getElementById('login-pass').focus();
                }
            }
        });
    }

    if (emailInput) {
        emailInput.addEventListener('input', handleEmailInput);
    }

    updateAuthUI();
}

// ==========================================
// Responsive & Full-Screen Navigation Controls
// ==========================================
function initMobileNavigation() {
    const btnContacts = document.getElementById('tab-btn-contacts');
    const btnChat = document.getElementById('tab-btn-chat');
    const btnBack = document.getElementById('btn-back-contacts');
    const btnOpenSearch = document.getElementById('btn-open-search');
    const btnBackFromSearch = document.getElementById('btn-back-from-search');

    if (btnContacts) {
        btnContacts.addEventListener('click', () => switchMobileTab('contacts'));
    }
    if (btnChat) {
        btnChat.addEventListener('click', () => switchMobileTab('chat'));
    }
    if (btnBack) {
        btnBack.addEventListener('click', () => switchMobileTab('contacts'));
    }
    if (btnOpenSearch) {
        btnOpenSearch.addEventListener('click', () => {
            switchMobileTab('search');
            if (el.directTo) {
                setTimeout(() => el.directTo.focus(), 50);
            }
        });
    }
    if (btnBackFromSearch) {
        btnBackFromSearch.addEventListener('click', () => switchMobileTab('contacts'));
    }

    // Header tabs: "Диалоги" & "Просмотр диалогов"
    if (el.tabBtnDialogsList) {
        el.tabBtnDialogsList.addEventListener('click', () => switchMobileTab('contacts'));
    }
    if (el.tabBtnChatDialogsList) {
        el.tabBtnChatDialogsList.addEventListener('click', () => switchMobileTab('contacts'));
    }
    if (el.tabBtnDialogView) {
        el.tabBtnDialogView.addEventListener('click', () => {
            if (state.activeContact) {
                switchMobileTab('chat');
            }
        });
    }
    if (el.tabBtnChatDialogView) {
        el.tabBtnChatDialogView.addEventListener('click', () => {
            if (state.activeContact) {
                switchMobileTab('chat');
            }
        });
    }
    if (el.btnChatDialogs) {
        el.btnChatDialogs.addEventListener('click', () => {
            switchMobileTab('contacts');
        });
    }
    if (el.btnSettingsChat) {
        el.btnSettingsChat.addEventListener('click', () => {
            openSettingsModal();
        });
    }
}

function switchMobileTab(tab) {
    const workspace = document.getElementById('workspace');
    const btnContacts = document.getElementById('tab-btn-contacts');
    const btnChat = document.getElementById('tab-btn-chat');

    if (!workspace) return;

    workspace.classList.remove('view-search');
    workspace.classList.remove('mobile-view-chat');
    workspace.classList.remove('mobile-view-contacts');

    if (tab === 'chat') {
        workspace.classList.add('mobile-view-chat');
        if (btnContacts) btnContacts.classList.remove('active');
        if (btnChat) btnChat.classList.add('active');

        // Update tab states in headers
        if (el.tabBtnDialogsList) el.tabBtnDialogsList.classList.remove('active');
        if (el.tabBtnDialogView) {
            el.tabBtnDialogView.classList.remove('hidden');
            el.tabBtnDialogView.classList.add('active');
        }
        if (el.tabBtnChatDialogsList) el.tabBtnChatDialogsList.classList.remove('active');
        if (el.tabBtnChatDialogView) el.tabBtnChatDialogView.classList.add('active');

        if (el.chatHistory) {
            setTimeout(() => {
                el.chatHistory.scrollTop = el.chatHistory.scrollHeight;
            }, 50);
        }
    } else if (tab === 'search') {
        workspace.classList.add('view-search');
        if (btnContacts) btnContacts.classList.remove('active');
        if (btnChat) btnChat.classList.remove('active');
    } else {
        workspace.classList.add('mobile-view-contacts');
        if (btnContacts) btnContacts.classList.add('active');
        if (btnChat) btnChat.classList.remove('active');

        // Show loading indicator briefly when opening dialogs list
        showAjLoader(250);

        // When in dialogs list, hide the "Просмотр диалогов" tab completely
        if (el.tabBtnDialogsList) el.tabBtnDialogsList.classList.add('active');
        if (el.tabBtnDialogView) {
            el.tabBtnDialogView.classList.add('hidden');
            el.tabBtnDialogView.classList.remove('active');
        }
        if (el.tabBtnChatDialogsList) el.tabBtnChatDialogsList.classList.add('active');
        if (el.tabBtnChatDialogView) el.tabBtnChatDialogView.classList.remove('active');
    }
}
