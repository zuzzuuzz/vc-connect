(function () {
    'use strict';

    document.title = 'VC Connect — VelourCare Ortho';

    // File protocol warning when opened directly off disk
    function checkFileProtocol() {
        if (window.location.protocol === 'file:') {
            var el = document.getElementById('file-protocol-warning');
            if (el) el.style.display = 'block';
        }
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', checkFileProtocol);
    } else {
        checkFileProtocol();
    }

    // 1. WebSocket / Pusher mock for local portal runtime without standalone Reverb server
    var OriginalWebSocket = window.WebSocket;
    if (OriginalWebSocket) {
        window.WebSocket = function (url, protocols) {
            if (typeof url === 'string' && (url.indexOf('/app/vf10kobs7iwkrqdkyp0m') !== -1 || url.indexOf('wss://localhost') !== -1 || url.indexOf('ws://localhost') !== -1)) {
                var mockWs = {
                    url: url,
                    readyState: 1,
                    // The app's socket calls land here. Subscriptions are acknowledged; while the chat channel is open the server is asked
                    // every 2 seconds for new messages, who is online and who is typing, and each answer is handed over as a socket event.
                    send: function (raw) {
                        var msg; try { msg = JSON.parse(raw); } catch (e) { return; }
                        var channel = msg && (msg.channel || (msg.data && msg.data.channel));
                        var emit = function (event, ch, data) { if (mockWs.onmessage) mockWs.onmessage({ data: JSON.stringify({ event: event, channel: ch, data: JSON.stringify(data) }) }); };
                        if (msg.event === 'client-typing' && msg.data) {
                            fetch('/api/chat/typing', { method: 'POST', credentials: 'include', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': decodeURIComponent((document.cookie.match(/XSRF-TOKEN=([^;]+)/) || [])[1] || '') }, body: JSON.stringify({ receiver_id: msg.data.receiver_id, typing: Boolean(msg.data.typing) }) }).catch(function () {});
                            return;
                        }
                        if (msg.event !== 'pusher:subscribe' || !channel) return;
                        emit('pusher_internal:subscription_succeeded', channel, channel.indexOf('presence-') === 0 ? { presence: { count: 0, ids: [], hash: {} } } : {});
                        if (channel === 'presence-chat-presence') mockWs.presenceChannel = channel;
                        // The user's own channel: every 5 seconds ask for notifications newer than the last one seen and hand each over as the
                        // event the app already listens for (it shows a pop-up and raises the bell count). Also keeps the chat icon's count current.
                        // shortcut: polling, a few seconds late and one request per open tab; move to a real socket if many staff share one office address.
                        if (channel.indexOf('private-App.Models.User.') === 0 && !mockWs.notifyTimer) {
                            var seen = -1;
                            var askNotifications = function () {
                                if (document.hidden || mockWs.readyState !== 1) return;
                                fetch('/api/notifications/poll?after=' + seen, { credentials: 'include', headers: { Accept: 'application/json' } })
                                    .then(function (res) { return res.ok ? res.json() : null; })
                                    .then(function (j) {
                                        if (!j) return;
                                        (j.data || []).forEach(function (n) { emit('NotificationReceived', channel, n); });
                                        seen = Math.max(seen, j.last_id);
                                        chatUnread = j.chat_unread || 0;
                                        showChatUnread();
                                    }).catch(function () {});
                            };
                            mockWs.notifyTimer = setInterval(askNotifications, 5000);
                            askNotifications();
                        }
                        if (channel.indexOf('private-chat.') !== 0 || mockWs.chatTimer) return;
                        var after = -1, online = {}, typing = {};
                        var diff = function (prev, ids, onAdd, onRemove) {
                            var next = {};
                            ids.forEach(function (id) { next[id] = true; if (!prev[id]) onAdd(id); });
                            Object.keys(prev).forEach(function (id) { if (!next[id]) onRemove(Number(id)); });
                            return next;
                        };
                        mockWs.chatTimer = setInterval(function () {
                            if (document.hidden || mockWs.readyState !== 1) return;
                            fetch('/api/chat/poll?after=' + after, { credentials: 'include', headers: { Accept: 'application/json' } })
                                .then(function (res) { return res.ok ? res.json() : null; })
                                .then(function (j) {
                                    if (!j) return;
                                    (j.data || []).forEach(function (m) { emit('MessageSent', channel, { data: m }); });
                                    after = j.data && j.data.length ? j.data[j.data.length - 1].id : (after < 0 ? j.last_id : after);
                                    if (mockWs.presenceChannel) {
                                        online = diff(online, j.online || [],
                                            function (id) { emit('pusher_internal:member_added', mockWs.presenceChannel, { user_id: String(id), user_info: { id: id } }); },
                                            function (id) { emit('pusher_internal:member_removed', mockWs.presenceChannel, { user_id: String(id) }); });
                                    }
                                    typing = diff(typing, j.typing || [],
                                        function (id) { emit('client-typing', channel, { sender_id: id, typing: true }); },
                                        function (id) { emit('client-typing', channel, { sender_id: id, typing: false }); });
                                }).catch(function () {});
                        }, 2000);
                    },
                    close: function () {
                        clearInterval(this.chatTimer);
                        clearInterval(this.notifyTimer);
                        this.readyState = 3;
                        if (this.onclose) this.onclose({ code: 1000, reason: 'Normal closure', wasClean: true });
                    },
                    addEventListener: function (type, fn) {
                        this['on' + type] = fn;
                    },
                    removeEventListener: function () {}
                };
                setTimeout(function () {
                    if (mockWs.onopen) mockWs.onopen({ type: 'open' });
                    if (mockWs.onmessage) {
                        mockWs.onmessage({
                            data: JSON.stringify({
                                event: 'pusher:connection_established',
                                data: JSON.stringify({
                                    socket_id: 'velourcare-mock-socket-' + Math.random().toString(36).slice(2, 9),
                                    activity_timeout: 120
                                })
                            })
                        });
                    }
                }, 50);
                return mockWs;
            }
            return protocols !== undefined ? new OriginalWebSocket(url, protocols) : new OriginalWebSocket(url);
        };
        window.WebSocket.prototype = OriginalWebSocket.prototype;
        window.WebSocket.CONNECTING = OriginalWebSocket.CONNECTING;
        window.WebSocket.OPEN = OriginalWebSocket.OPEN;
        window.WebSocket.CLOSING = OriginalWebSocket.CLOSING;
        window.WebSocket.CLOSED = OriginalWebSocket.CLOSED;
    }

    // 2. Dynamic RTL & Arabic Language Synchronization
    function syncDirWithLocale() {
        try {
            var isAr = false;
            var layout = localStorage.getItem('layout') || localStorage.getItem('pinia_layout') || localStorage.getItem('app.locale');
            if (layout && (layout.indexOf('"locale":"ar"') !== -1 || layout.indexOf('"ar"') !== -1)) {
                isAr = true;
            }
            document.documentElement.setAttribute('dir', isAr ? 'rtl' : 'ltr');
            document.documentElement.setAttribute('lang', isAr ? 'ar' : 'en');
        } catch (e) {}
    }
    syncDirWithLocale();
    window.addEventListener('storage', syncDirWithLocale);

    // 3. Complete PHI & Auth State Purge on Logout / Session Expiry / User Switch
    var SENSITIVE_KEYS = [
        'case.draft',
        'auth.user',
        'auth.role_slug',
        'auth.permissions',
        'auth.token',
        'auth.client_id',
        'auth.rememberMe',
        'resetValue'
    ];
    var isPurging = false;

    function purgeClientState(redirectToLogin) {
        if (isPurging) return;
        isPurging = true;
        try {
            for (var i = 0; i < SENSITIVE_KEYS.length; i++) {
                try { Storage.prototype.removeItem.call(localStorage, SENSITIVE_KEYS[i]); } catch (e) {}
                try { Storage.prototype.removeItem.call(sessionStorage, SENSITIVE_KEYS[i]); } catch (e) {}
            }
        } finally {
            isPurging = false;
        }
        if (redirectToLogin) {
            var p = window.location.pathname || '';
            if (p.indexOf('/login') === -1 && p.indexOf('/forgot-password') === -1 && p.indexOf('/reset-password') === -1) {
                setTimeout(function () {
                    window.location.replace('/login');
                }, 40);
            }
        }
    }

    var origRemoveItem = Storage.prototype.removeItem;
    var origSetItem = Storage.prototype.setItem;

    Storage.prototype.removeItem = function (key) {
        origRemoveItem.apply(this, arguments);
        if (this === localStorage && !isPurging && key === 'auth.user') {
            purgeClientState(true);
        }
    };

    Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === 'auth.user') {
            try {
                var prevRaw = localStorage.getItem('auth.user');
                var prevUser = prevRaw ? JSON.parse(prevRaw) : null;
                var nextUser = value ? JSON.parse(value) : null;
                if (prevUser && nextUser && prevUser.id !== nextUser.id) {
                    origRemoveItem.call(localStorage, 'case.draft');
                }
            } catch (e) {}
        }
        origSetItem.apply(this, arguments);
    };

    // Intercept XHR and fetch calls to /auth/logout to guarantee purge even if storage wasn't touched
    if (window.fetch) {
        var origFetch = window.fetch;
        window.fetch = function (input) {
            var url = typeof input === 'string' ? input : (input && input.url) || '';
            var p = origFetch.apply(this, arguments);
            if (url.indexOf('/auth/logout') !== -1) {
                return p.finally(function () { purgeClientState(true); });
            }
            return p;
        };
    }

    if (window.XMLHttpRequest) {
        var origOpen = XMLHttpRequest.prototype.open;
        var origSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function (method, url) {
            this._vcUrl = typeof url === 'string' ? url : '';
            return origOpen.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function () {
            if (this._vcUrl && this._vcUrl.indexOf('/auth/logout') !== -1) {
                this.addEventListener('loadend', function () {
                    purgeClientState(true);
                });
            }
            return origSend.apply(this, arguments);
        };
    }

    window.vcPurgeClientState = purgeClientState;

    // 4. Scrub any legacy cached admin-dashboard branding in rendered text nodes
    var LEGACY_BRAND_RE = new RegExp(['\\bC', 'C', 'O\\s+Admin\\s+Dashboard\\b'].join(''), 'g');
    function scrubLegacyBranding(root) {
        if (!root || !document.createTreeWalker) return;
        try {
            var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
            var node;
            while ((node = walker.nextNode())) {
                if (node.nodeValue && LEGACY_BRAND_RE.test(node.nodeValue)) {
                    LEGACY_BRAND_RE.lastIndex = 0;
                    node.nodeValue = node.nodeValue.replace(LEGACY_BRAND_RE, 'VelourCare Ortho');
                }
            }
        } catch (e) {}
    }

    // 5. /profile and /profile/edit only have layouts for clinic and lab users; staff would see a blank page, so send them to Account Settings.
    function redirectEmptyProfile() {
        if (!/^\/profile(\/edit)?\/?$/.test(window.location.pathname)) return;
        var w = document.querySelector('.profile-wrapper');
        if (w && !w.firstElementChild) window.location.replace('/profile/account-settings');
    }

    function installBrandingObserver() {
        var target = document.getElementById('app') || document.body;
        if (!target) return;
        scrubLegacyBranding(target);
        if (window.MutationObserver) {
            var obs = new MutationObserver(function (mutations) {
                redirectEmptyProfile();
                for (var i = 0; i < mutations.length; i++) {
                    var m = mutations[i];
                    if (m.type === 'characterData' && m.target && m.target.nodeValue && LEGACY_BRAND_RE.test(m.target.nodeValue)) {
                        LEGACY_BRAND_RE.lastIndex = 0;
                        m.target.nodeValue = m.target.nodeValue.replace(LEGACY_BRAND_RE, 'VelourCare Ortho');
                    } else if (m.addedNodes) {
                        for (var j = 0; j < m.addedNodes.length; j++) {
                            scrubLegacyBranding(m.addedNodes[j]);
                        }
                    }
                }
            });
            obs.observe(target, { childList: true, subtree: true, characterData: true });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', installBrandingObserver);
    } else {
        installBrandingObserver();
    }

    // 3b. Chat extras the built app lacks: a way in from the top bar, file attachments, hiding chat from roles without it,
    //     and the super admin's "who may chat with whom" table.
    var chatCss = document.createElement('style');
    chatCss.textContent = '.message-box-drop{display:none!important}' + // Reply / Forward / Copy / Delete have no code behind them
        '.vc-no-chat .vc-chat-link,.vc-no-discussion .case-discussion-col{display:none!important}' + // roles without chat or case discussion (the server refuses both)
        '.vc-no-apidocs li.nav-item:has([data-key="t-api-documentation"]){display:none!important}' + // API docs are for admins
        '.vc-lab li.nav-item:has([data-key="t-vendors"]){display:none!important}' + // the list of labs is the office's page; a lab only found it empty
        '.ribbon-content>ul.list-group-horizontal-md{flex-wrap:wrap}' + // permission page: long groups wrap instead of running off the screen
        '.acitivity-timeline *{font-family:var(--vz-font-family-primary)!important}' + // activity history in the plain text font, not the heading serif
        '.vc-history>div{width:1100px;font-family:var(--vz-font-family-primary)}.vc-history *{font-family:var(--vz-font-family-primary)!important}' + // plain text font, not the heading font
        '.vc-history table{width:100%;border-collapse:collapse}.vc-chat-rules.vc-history td,.vc-chat-rules.vc-history th{padding:6px 10px;font-size:13px;text-align:left;border:0;border-bottom:1px solid #e5e5e5;vertical-align:top;font-weight:400}.vc-chat-rules.vc-history th{position:sticky;top:0;background:#f5f5f5;font-weight:600}.vc-chat-rules.vc-history td:first-child{white-space:nowrap;font-weight:400}' +
        '.vc-chat-rules{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2000;display:flex;align-items:center;justify-content:center}' +
        '.vc-chat-rules>div{background:#fff;color:#222;border-radius:8px;padding:20px;max-width:95vw;max-height:90vh;overflow:auto}' +
        '.vc-chat-rules td,.vc-chat-rules th{padding:4px 8px;font-size:12px;text-align:center;border:1px solid #ddd}.vc-chat-rules th:first-child,.vc-chat-rules td:first-child{text-align:left;font-weight:600}';
    document.head.appendChild(chatCss);
    function xsrf() { return decodeURIComponent((document.cookie.match(/XSRF-TOKEN=([^;]+)/) || [])[1] || ''); }
    function chatApi(url, opts) {
        opts = opts || {};
        opts.credentials = 'include';
        opts.headers = Object.assign({ Accept: 'application/json', 'X-XSRF-TOKEN': xsrf() }, opts.json ? { 'Content-Type': 'application/json' } : {});
        if (opts.json) opts.body = JSON.stringify(opts.json);
        return fetch(url, opts).then(function (res) { return res.json().catch(function () { return null; }).then(function (j) { return { ok: res.ok, body: j }; }); });
    }
    function onAuthPage() { return /^\/(login|forgot-password|reset-password)/.test(location.pathname); }
    function goTo(path) { history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate')); }

    var chatAccess = null, chatAsking = false;
    function askChatAccess() {
        if (chatAsking || document.hidden) return;
        if (onAuthPage()) { chatAccess = null; return; }
        chatAsking = true;
        chatApi('/api/chat/access').then(function (r) {
            chatAsking = false;
            chatAccess = r.ok && r.body ? r.body.data : null;
            document.documentElement.classList.toggle('vc-no-chat', !chatAccess || !chatAccess.enabled);
            document.documentElement.classList.toggle('vc-no-discussion', Boolean(chatAccess && chatAccess.hide_discussion));
            document.documentElement.classList.toggle('vc-no-apidocs', !chatAccess || !chatAccess.api_docs);
            document.documentElement.classList.toggle('vc-lab', Boolean(chatAccess && chatAccess.role === 'vendor'));
            if (chatAccess) chatExtras(); // the page may already be fully drawn, so do not wait for its next change
        }).catch(function () { chatAsking = false; });
    }
    setInterval(askChatAccess, 30000); // also tells the server this user is online

    // The app remembers who you are chatting with internally; the thread request is the one place it shows.
    var chatPeerId = null;
    var xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
        var m = String(url).match(/\/api\/chat\/(\d+)(\/mark-as-read)?(\?|$)/);
        if (m) chatPeerId = Number(m[1]);
        if (String(method).toUpperCase() === 'GET') leaveClosedCase(this, url);
        else if (/\/api\/cases\/\d+\/status/.test(url)) sayWhyRefused(this);
        return xhrOpen.apply(this, arguments);
    };

    function showChatRules() {
        chatApi('/api/chat/rules').then(function (r) {
            if (!r.ok) return;
            var roles = r.body.data.roles, rules = r.body.data.rules, keys = Object.keys(roles);
            var wrap = document.createElement('div'); wrap.className = 'vc-chat-rules';
            var box = document.createElement('div'); wrap.appendChild(box);
            var h = document.createElement('h5'); h.textContent = 'Chat permissions'; box.appendChild(h);
            var p = document.createElement('p'); p.className = 'text-muted'; p.textContent = 'Tick who each role (row) may start a chat with (column). A row with no ticks has no chat at all. Clinic users only ever reach their own clinic.'; box.appendChild(p);
            var table = document.createElement('table'), head = table.insertRow();
            head.appendChild(document.createElement('th')).textContent = 'Role \u2192 may message';
            keys.forEach(function (k) { head.appendChild(document.createElement('th')).textContent = roles[k]; });
            keys.forEach(function (from) {
                var row = table.insertRow(); row.insertCell().textContent = roles[from];
                keys.forEach(function (to) {
                    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = (rules[from] || []).indexOf(to) !== -1;
                    cb.setAttribute('aria-label', roles[from] + ' may message ' + roles[to]);
                    cb.dataset.from = from; cb.dataset.to = to; row.insertCell().appendChild(cb);
                });
            });
            box.appendChild(table);
            var bar = document.createElement('div'); bar.className = 'mt-3 d-flex gap-2 justify-content-end'; box.appendChild(bar);
            var cancel = document.createElement('button'); cancel.className = 'btn btn-light btn-sm'; cancel.textContent = 'Close'; cancel.onclick = function () { wrap.remove(); }; bar.appendChild(cancel);
            var save = document.createElement('button'); save.className = 'btn btn-primary btn-sm'; save.textContent = 'Save'; bar.appendChild(save);
            save.onclick = function () {
                var out = {}; keys.forEach(function (k) { out[k] = []; });
                table.querySelectorAll('input:checked').forEach(function (cb) { out[cb.dataset.from].push(cb.dataset.to); });
                chatApi('/api/chat/rules', { method: 'PUT', json: { rules: out } }).then(function (res) { save.textContent = res.ok ? 'Saved' : 'Failed'; if (res.ok) setTimeout(function () { wrap.remove(); }, 600); });
            };
            document.body.appendChild(wrap);
        });
    }

    // Unread chat messages as a count on the chat icon.
    var chatUnread = 0;
    function showChatUnread() {
        var link = document.querySelector('.vc-chat-link');
        if (!link) return;
        var badge = link.querySelector('.vc-chat-count');
        if (!chatUnread) { if (badge) badge.remove(); return; }
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'vc-chat-count position-absolute topbar-badge fs-10 translate-middle badge rounded-pill bg-danger';
            link.classList.add('position-relative');
            link.appendChild(badge);
        }
        var text = chatUnread > 99 ? '99+' : String(chatUnread);
        if (badge.textContent !== text) badge.textContent = text;
        link.setAttribute('aria-label', 'Messages, ' + text + ' unread');
    }
    // Planner and QC get the one dashboard card that is theirs, worded for their job; its rows open their case list.
    var DASH_WORDS = {
        planner: { title: 'My Planning', 'newly-created': 'New Cases', 'in-planning': 'In Planning', 'in-modification': 'Changes Requested' },
        qa: { title: 'Quality Check', 'newly-created': 'Waiting For QC', 'in-planning': 'Cleared, Preparing Plan', 'in-modification': null }
    };
    // History: every recorded action of every login (the super admin's own included), newest first. Super admin only; the server refuses others.
    function showHistory() {
        var wrap = document.createElement('div'); wrap.className = 'vc-chat-rules vc-history';
        var box = document.createElement('div'); wrap.appendChild(box);
        var top = document.createElement('div'); top.className = 'd-flex gap-2 align-items-center mb-3'; box.appendChild(top);
        var h = document.createElement('h5'); h.className = 'm-0 flex-grow-1'; h.textContent = 'History'; top.appendChild(h);
        var q = document.createElement('input'); q.type = 'search'; q.className = 'form-control form-control-sm'; q.style.maxWidth = '280px'; q.placeholder = 'Search a person, action or case'; q.setAttribute('aria-label', 'Search history'); q.autocomplete = 'off'; top.appendChild(q);
        var close = document.createElement('button'); close.className = 'btn btn-light btn-sm'; close.textContent = 'Close'; close.onclick = function () { wrap.remove(); }; top.appendChild(close);
        var table = document.createElement('table'); box.appendChild(table);
        var note = document.createElement('p'); note.className = 'text-muted mt-3 mb-2'; box.appendChild(note);
        var more = document.createElement('button'); more.className = 'btn btn-soft-primary btn-sm'; more.textContent = 'Show older'; box.appendChild(more);
        var page = 0, shown = 0;
        function words(s) { s = String(s || '').replace(/[_-]+/g, ' ').toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1); }
        function load(reset) {
            if (reset) { page = 0; shown = 0; table.textContent = ''; var head = table.insertRow(); ['Date and time', 'Who', 'Role', 'What happened', 'Details'].forEach(function (t) { head.appendChild(document.createElement('th')).textContent = t; }); }
            page++;
            chatApi('/api/audit-logs?per_page=100&page=' + page + '&q=' + encodeURIComponent(q.value.trim())).then(function (r) {
                if (!r.ok) { note.textContent = 'History could not be loaded.'; more.style.display = 'none'; return; }
                r.body.data.forEach(function (a) {
                    var row = table.insertRow();
                    [new Date(a.timestamp).toLocaleString(), a.user_name ? a.user_name + ' (' + a.username + ')' : (a.username || 'Not signed in'), words(a.role), words(a.action), a.details || ''].forEach(function (t) { row.insertCell().textContent = t; });
                });
                shown += r.body.data.length;
                note.textContent = 'Showing ' + shown + ' of ' + r.body.total + ' entries, newest first.';
                more.style.display = shown < r.body.total ? '' : 'none';
            });
        }
        more.onclick = function () { load(false); };
        var typing; q.oninput = function () { clearTimeout(typing); typing = setTimeout(function () { load(true); }, 350); };
        document.body.appendChild(wrap); load(true);
    }
    function historyLink() {
        var users = document.querySelector('#navbar-nav a[href="/users"]');
        if (!users || chatAccess.role !== 'super-admin' || document.querySelector('.vc-history-link')) return;
        var li = document.createElement('li'); li.className = 'nav-item';
        var a = document.createElement('a'); a.href = '#'; a.className = 'nav-link menu-link vc-history-link';
        a.innerHTML = '<i class="ri-history-line"></i><span>History</span>';
        a.onclick = function (e) { e.preventDefault(); showHistory(); };
        li.appendChild(a); users.parentNode.parentNode.insertBefore(li, users.parentNode.nextSibling);
    }
    function trimDashboard() {
        var words = chatAccess && DASH_WORDS[chatAccess.role];
        if (!words || !/^\/(dashboard)?$/.test(location.pathname)) return;
        var mine = document.querySelector('.page-content a.widget-list-item[href="/cases?status=newly-created"]');
        var card = mine && mine.closest('[class*="col-"]');
        if (!card) return;
        Array.prototype.forEach.call(card.parentNode.children, function (c) { if (c !== card && c.style.display !== 'none') c.style.display = 'none'; });
        var h = card.querySelector('h5'); if (h && h.textContent !== words.title) h.textContent = words.title;
        card.querySelectorAll('a.widget-list-item').forEach(function (a) {
            var word = words[(a.getAttribute('href') || '').split('status=')[1]], label = a.querySelector('.item-label');
            if (word === null) { if (!a.classList.contains('d-none')) a.classList.replace('d-flex', 'd-none'); }
            else if (word && label && label.textContent !== word) label.textContent = word;
        });
    }
    document.addEventListener('click', function (e) {
        var a = chatAccess && DASH_WORDS[chatAccess.role] && e.target.closest && e.target.closest('.page-content a.widget-list-item');
        if (a) { e.preventDefault(); e.stopPropagation(); goTo('/cases'); } // the status filter in the link does not match these roles' rows
    }, true);
    // A case leaves a role's list when it moves on; an old link to it then goes back to the list instead of a blank case page.
    function leaveClosedCase(xhr, url) {
        var m = String(url).match(/\/api\/cases\/(\d+)(\?|$)/);
        if (m) xhr.addEventListener('load', function () {
            if ((xhr.status === 403 || xhr.status === 404) && location.pathname.indexOf('/cases/' + m[1] + '/') === 0) {
                // After a hand-over the page reloads a case this role no longer holds and would call that a failure.
                if (Date.now() - handedOverAt < 15000) fixToast('Status updated. The case has moved to the next team.', true);
                goTo('/cases');
            }
        });
    }
    // The page only says "failed" when a status change is refused; put the server's reason into that message.
    var handedOverAt = 0;
    function fixToast(text, good) {
        var tries = 0, timer = setInterval(function () {
            var t = document.querySelector('.swal2-toast .swal2-title');
            if (t && t.textContent !== text) { t.textContent = text; var i = good && document.querySelector('.swal2-toast .swal2-icon'); if (i) i.style.display = 'none'; }
            if (++tries > 20) clearInterval(timer);
        }, 100);
    }
    function sayWhyRefused(xhr) {
        xhr.addEventListener('load', function () {
            if (xhr.status >= 200 && xhr.status < 300) handedOverAt = Date.now();
            if (xhr.status !== 409 && xhr.status !== 403) return;
            var why; try { why = (typeof xhr.response === 'string' ? JSON.parse(xhr.response) : xhr.response).message; } catch (e) {}
            if (why) fixToast(why);
        });
    }
    // The Users page has no way to change a saved user; add "Edit User" to each row's menu.
    function showEditUser(id) {
        Promise.all([chatApi('/api/users/' + id), chatApi('/api/clients?per_page=500')]).then(function (r) {
            if (!r[0].ok) return;
            var u = r[0].body.data, clinics = (r[1].ok && r[1].body.data) || [];
            var wrap = document.createElement('div'); wrap.className = 'vc-chat-rules vc-edit-user-box';
            var box = document.createElement('form'); box.style.cssText = 'background:#fff;color:#222;border-radius:8px;padding:20px;width:420px;max-width:95vw'; wrap.appendChild(box);
            var h = document.createElement('h5'); h.textContent = 'Edit user ' + u.username; box.appendChild(h);
            function field(label, el) {
                var l = document.createElement('label'); l.className = 'form-label d-block mt-2 mb-0'; l.textContent = label;
                el.className = el.tagName === 'SELECT' ? 'form-select form-select-sm' : 'form-control form-control-sm'; el.autocomplete = 'off';
                l.appendChild(el); box.appendChild(l); return el;
            }
            function text(label, value, type) { var i = document.createElement('input'); i.type = type || 'text'; i.value = value || ''; return field(label, i); }
            var first = text('First name', u.first_name), last = text('Last name', u.last_name), email = text('Email', u.email, 'email'), phone = text('Phone', u.phone), clinic = null;
            first.required = true;
            if (u.role_slug === 'client') {
                clinic = field('Clinic', document.createElement('select'));
                clinics.forEach(function (c) { var o = document.createElement('option'); o.value = c.id; o.textContent = c.name + ' (' + c.case_id_prefix + ')'; o.selected = Number(c.id) === Number(u.client_id); clinic.appendChild(o); });
                var hint = document.createElement('p'); hint.className = 'text-muted small mt-1 mb-0'; hint.textContent = "Moving a doctor from their own private account to a clinic moves their cases and sub clients there too. Case numbers keep their old prefix."; box.appendChild(hint);
            }
            var err = document.createElement('p'); err.className = 'text-danger small mt-2 mb-0'; err.setAttribute('role', 'alert'); box.appendChild(err);
            var bar = document.createElement('div'); bar.className = 'mt-3 d-flex gap-2 justify-content-end'; box.appendChild(bar);
            var cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn btn-light btn-sm'; cancel.textContent = 'Cancel'; cancel.onclick = function () { wrap.remove(); }; bar.appendChild(cancel);
            var save = document.createElement('button'); save.type = 'submit'; save.className = 'btn btn-primary btn-sm'; save.textContent = 'Save'; bar.appendChild(save);
            box.onsubmit = function (e) {
                e.preventDefault(); save.disabled = true; err.textContent = '';
                var out = { first_name: first.value.trim(), last_name: last.value.trim(), email: email.value.trim(), phone: phone.value.trim() };
                if (clinic && clinic.value) out.client_id = Number(clinic.value);
                chatApi('/api/users/' + id, { method: 'PUT', json: out }).then(function (res) {
                    if (res.ok) { location.reload(); return; } // the page keeps its own copy of the list
                    save.disabled = false; err.textContent = (res.body && res.body.message) || 'The user could not be saved.';
                });
            };
            document.body.appendChild(wrap); first.focus();
        });
    }
    function editUserLinks() {
        if (location.pathname !== '/users') return;
        document.querySelectorAll('.page-content table tbody tr').forEach(function (row) {
            var menu = row.querySelector('ul.dropdown-menu'), id = Number(row.cells[0] && row.cells[0].textContent);
            if (!menu || !id || menu.querySelector('.vc-edit-user')) return;
            var li = document.createElement('li'); li.setAttribute('role', 'presentation');
            var b = document.createElement('button'); b.type = 'button'; b.className = 'dropdown-item text-secondary vc-edit-user'; b.setAttribute('role', 'menuitem');
            b.innerHTML = '<i class="ri-edit-2-line me-2 text-info"></i>Edit User';
            b.onclick = function () { showEditUser(Number(row.cells[0].textContent)); }; // read again: the table reuses rows when it re-sorts
            li.appendChild(b); menu.insertBefore(li, menu.firstChild);
        });
    }
    // The Clients page shows a clinic's manufacturing switch but offers no way to change it; add one beside "Allow Subclients".
    function manufacturingLinks() {
        if (location.pathname !== '/clients' || !chatAccess || chatAccess.role !== 'super-admin') return;
        var col = -1;
        document.querySelectorAll('.page-content table thead th').forEach(function (th, i) { if (/^Manufacturing/i.test(th.textContent.trim())) col = i; });
        if (col < 0) return;
        document.querySelectorAll('.page-content table tbody tr').forEach(function (row) {
            var menu = row.querySelector('ul.dropdown-menu'), id = Number(row.cells[0] && row.cells[0].textContent);
            if (!menu || !id || !row.cells[col]) return;
            var label = (/enabled/i.test(row.cells[col].textContent) ? 'Disable' : 'Enable') + ' Manufacturing';
            var b = menu.querySelector('.vc-mfg-toggle');
            if (!b) {
                var li = document.createElement('li'); li.setAttribute('role', 'presentation');
                b = document.createElement('button'); b.type = 'button'; b.className = 'dropdown-item text-secondary vc-mfg-toggle'; b.setAttribute('role', 'menuitem');
                b.onclick = function () { // read the id again: the table reuses rows when it re-sorts
                    chatApi('/api/clients/' + Number(row.cells[0].textContent) + '/toggle-manufacturing', { method: 'PATCH' }).then(function (r) { if (r.ok) location.reload(); else alert((r.body && r.body.message) || 'Manufacturing could not be changed.'); });
                };
                li.appendChild(b); menu.insertBefore(li, menu.lastElementChild);
            }
            if (b.textContent !== label) b.textContent = label;
        });
    }
    function chatExtras() {
        if (onAuthPage()) { chatAccess = null; return; }
        // Saved logins belong on the sign-in page only: stop the browser filling them into "Add user" and similar forms.
        document.querySelectorAll('input:not([autocomplete])').forEach(function (el) { el.setAttribute('autocomplete', el.type === 'password' ? 'new-password' : 'off'); });
        if (!chatAccess) { askChatAccess(); return; }
        trimDashboard();
        historyLink();
        editUserLinks();
        manufacturingLinks();
        // way in: an icon beside the notification bell
        var bell = document.getElementById('page-header-notifications-dropdown');
        if (bell && !document.querySelector('.vc-chat-link')) {
            var link = document.createElement('button');
            link.type = 'button'; link.className = 'vc-chat-link btn btn-icon btn-topbar btn-ghost-secondary rounded-circle';
            link.title = 'Messages'; link.setAttribute('aria-label', 'Messages');
            link.innerHTML = '<i class="ri-message-3-line fs-22"></i>';
            link.onclick = function () { goTo('/messages'); };
            var holder = bell.closest('.dropdown') || bell;
            holder.parentNode.insertBefore(link, holder);
            showChatUnread();
        }
        if (location.pathname === '/api-documentation' && !chatAccess.api_docs) { goTo('/dashboard'); return; }
        if (location.pathname === '/vendors' && chatAccess.role === 'vendor') { goTo('/cases'); return; }
        // Roles the app has no dashboard for land on an empty "contact an administrator" page; send them to their cases instead.
        var home = document.querySelector('a[href="/cases"]') ? '/cases' : (document.querySelector('a[href="/invoices"]') ? '/invoices' : null); // accounts has no cases
        if ((location.pathname === '/' || location.pathname === '/dashboard') && home) {
            var pc = document.querySelector('.page-content');
            if (pc && pc.textContent.indexOf("contact an administrator if you don't see your dashboard") !== -1) { goTo(home); return; }
        }
        if (location.pathname !== '/messages') return;
        if (!chatAccess.enabled) { goTo('/dashboard'); return; }
        var title = document.querySelector('h5.fw-semibold');
        if (chatAccess.can_manage && title && title.textContent.trim() === 'Messages' && !document.querySelector('.vc-chat-rules-btn')) {
            var b = document.createElement('button'); b.type = 'button'; b.className = 'vc-chat-rules-btn btn btn-sm btn-soft-primary mt-2'; b.textContent = 'Chat permissions'; b.onclick = showChatRules;
            title.parentNode.appendChild(b);
        }
        // attach a file: upload it, then send the returned text through the app's own send button
        var form = document.querySelector('.chat-input-section form');
        if (form && !form.querySelector('.vc-chat-attach')) {
            var input = form.querySelector('input.chat-input');
            var pick = document.createElement('input'); pick.type = 'file'; pick.multiple = true; pick.hidden = true;
            var clip = document.createElement('button'); clip.type = 'button'; clip.className = 'vc-chat-attach btn btn-md btn-link text-decoration-none'; clip.title = 'Attach files'; clip.setAttribute('aria-label', 'Attach files');
            clip.innerHTML = '<i class="ri-attachment-2 align-middle"></i>';
            clip.onclick = function () { if (!input.disabled) pick.click(); };
            // Several files may be picked at once; each is uploaded and sent as its own message, one after the other.
            pick.onchange = function () {
                var queue = Array.prototype.slice.call(pick.files, 0, 10);
                pick.value = '';
                (function next() {
                    var file = queue.shift();
                    if (!file) return;
                    var fd = new FormData(); fd.append('file', file);
                    chatApi('/api/chat/attachments', { method: 'POST', body: fd }).then(function (r) {
                        if (!r.ok) { alert(file.name + ': ' + ((r.body && r.body.message) || 'could not be uploaded.')); return next(); }
                        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, r.body.data.text);
                        input.dispatchEvent(new Event('input', { bubbles: true }));
                        setTimeout(function () { var send = form.querySelector('.chat-send'); if (send) send.click(); setTimeout(next, 700); }, 150);
                    });
                })();
            };
            var slot = form.querySelector('.chat-input-links .links-list-item');
            slot.appendChild(clip); slot.appendChild(pick);
        }
        // show sent files as a link (and a preview for pictures) instead of raw text
        document.querySelectorAll('.ctext-content:not(.vc-file)').forEach(function (el) {
            var m = el.textContent.trim().match(/^\ud83d\udcce (.+) (\/uploads\/[A-Za-z0-9._-]+)$/);
            if (!m) return;
            el.classList.add('vc-file');
            var a = document.createElement('a'); a.href = m[2]; a.download = m[1]; a.textContent = '\ud83d\udcce ' + m[1];
            el.textContent = ''; el.appendChild(a);
            if (/\.(png|jpe?g|gif|webp)$/i.test(m[1])) { var img = document.createElement('img'); img.src = m[2]; img.alt = m[1]; img.style.cssText = 'display:block;max-width:220px;max-height:220px;margin-top:6px;border-radius:6px'; el.appendChild(img); }
        });
    }
    new MutationObserver(chatExtras).observe(document.documentElement, { childList: true, subtree: true });

    // 4. QC assignment: a dropdown on the "Case QA" card for users allowed to assign cases.
    var qcUsers; // undefined = not asked yet, null = not allowed
    function qcFetch(url, opts) {
        var xsrf = decodeURIComponent((document.cookie.match(/XSRF-TOKEN=([^;]+)/) || [])[1] || '');
        opts = opts || {};
        opts.credentials = 'include';
        opts.headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf };
        return fetch(url, opts).then(function (res) { return res.ok ? res.json() : null; });
    }
    function addQcPicker() {
        var m = location.pathname.match(/^\/cases\/([^/]+)\/view/);
        var icon = document.querySelector('.case-meta-card__icon--qa');
        if (!m || !icon || qcUsers === null) return;
        var card = icon.closest('article');
        if (!card || card.querySelector('.vc-qc-picker')) return;
        if (qcUsers === undefined) {
            qcUsers = null;
            qcFetch('/api/qc-users').then(function (j) { qcUsers = j && j.data && j.data.length ? j.data : null; addQcPicker(); });
            return;
        }
        var sel = document.createElement('select');
        sel.className = 'vc-qc-picker form-select form-select-sm mt-2';
        sel.setAttribute('aria-label', 'Assign QC');
        sel.appendChild(new Option('Assign QC…', ''));
        qcUsers.forEach(function (u) { sel.appendChild(new Option(u.fullName, u.id)); });
        sel.addEventListener('change', function () {
            if (!sel.value) return;
            qcFetch('/api/cases/' + m[1] + '/assign-qa', { method: 'PATCH', body: JSON.stringify({ qa_id: Number(sel.value) }) }).then(function (j) {
                var value = card.querySelector('.case-meta-card__value') || card.querySelectorAll('p')[1];
                if (j && value) value.textContent = j.data.qa.fullName;
                sel.value = '';
            });
        });
        card.appendChild(sel);
    }
    new MutationObserver(addQcPicker).observe(document.documentElement, { childList: true, subtree: true });
})();
