/* Registers the service worker (/sw.js) and offers to install OpenSwells
 * once someone has shown they will come back: after they save a favorite or
 * view a second spot. The offer is a small, dismissible bar; dismissing it
 * keeps it away for 90 days. On iOS, which has no install event, it is a
 * short "Add to Home Screen" hint instead.
 *
 * Pages announce activity with window events:
 *   openswells:favorite-saved   a favorite was added
 *   openswells:spot-viewed      a spot forecast was opened ({detail: {id}})
 * Spot pages (/surf-spots/<slug>) count themselves.
 *
 * Options menus also carry an always-there install item ([data-install-app],
 * label in [data-install-label]); clicking it calls openswellsInstall(),
 * which opens the browser's install prompt when it has one and otherwise
 * shows how to install by hand. Once installed (standalone), <html> gets
 * .os-standalone and the item hides.
 */
(function () {
    'use strict';

    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
        window.navigator.standalone === true;
    var ua = navigator.userAgent || '';
    var isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var isMobile = isIOS || /Android|Mobi/i.test(ua);
    if (standalone) document.documentElement.classList.add('os-standalone');

    // Menu install items. Spot and buoy pages also render inside the map's
    // dialog iframe, so the item asks the top window, which owns the prompt.
    function installLabel() {
        return isMobile ? 'Add to Home Screen' : 'Install desktop app';
    }
    window.openswellsInstallLabel = installLabel;
    document.addEventListener('click', function (event) {
        var item = event.target && event.target.closest && event.target.closest('[data-install-app]');
        if (!item) return;
        event.preventDefault();
        var menu = item.closest('[data-menu]');
        if (menu) {
            menu.hidden = true;
            var trigger = menu.closest('[data-menu-root]');
            trigger = trigger && trigger.querySelector('[data-menu-trigger]');
            if (trigger) trigger.setAttribute('aria-expanded', 'false');
        }
        var install = null;
        try { install = window.top.openswellsInstall; } catch (e) { /* cross-origin */ }
        if (typeof install === 'function') install();
    });
    function labelItems() {
        document.querySelectorAll('[data-install-label]').forEach(function (el) {
            el.textContent = installLabel();
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', labelItems);
    else labelItems();

    if (window.self !== window.top) return; // forecast iframes inside the app

    var DISMISSED_KEY = 'openswells:install-dismissed';
    var VIEWS_KEY = 'openswells:spot-views';
    var ELIGIBLE_KEY = 'openswells:install-eligible';
    var SESSION_KEY = 'openswells:install-shown';
    var DISMISS_MS = 90 * 24 * 60 * 60 * 1000;

    function get(key) {
        try { return window.localStorage.getItem(key); } catch (e) { return null; }
    }
    function set(key, value) {
        try { window.localStorage.setItem(key, value); } catch (e) { /* storage blocked */ }
    }

    if ('serviceWorker' in navigator) {
        window.addEventListener('load', function () {
            navigator.serviceWorker.register('/sw.js').catch(function (err) {
                console.warn('Service worker registration failed:', err);
            });
        });
    }

    if (standalone) {
        window.openswellsInstall = function () {};
        return;
    }

    var deferredPrompt = null;
    var shown = false;
    var bar = null;

    function dismissed() {
        var at = Number(get(DISMISSED_KEY) || 0);
        return at > 0 && Date.now() - at < DISMISS_MS;
    }

    // At most once per browsing session, so it never follows someone from
    // page to page.
    function shownThisSession() {
        try { return window.sessionStorage.getItem(SESSION_KEY) === '1'; } catch (e) { return false; }
    }
    function markShown() {
        try { window.sessionStorage.setItem(SESSION_KEY, '1'); } catch (e) { /* ignore */ }
    }

    function spotViews() {
        try {
            var list = JSON.parse(get(VIEWS_KEY) || '[]');
            return Array.isArray(list) ? list : [];
        } catch (e) {
            return [];
        }
    }

    function noteSpotView(id) {
        if (!id) return;
        var list = spotViews().filter(function (x) { return x !== id; });
        list.push(id);
        set(VIEWS_KEY, JSON.stringify(list.slice(-5)));
        maybeShow();
    }

    function eligible() {
        return get(ELIGIBLE_KEY) === '1' || spotViews().length >= 2;
    }

    function hide(remember) {
        if (remember) set(DISMISSED_KEY, String(Date.now()));
        if (bar) bar.remove();
        bar = null;
    }

    function injectStyles() {
        if (document.getElementById('osInstallStyles')) return;
        var style = document.createElement('style');
        style.id = 'osInstallStyles';
        style.textContent = [
            '.os-install{position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:9000;transform:translateX(-50%);',
            'width:max-content;max-width:calc(100vw - 32px);display:flex;align-items:center;gap:10px;padding:8px 8px 8px 12px;',
            'background:var(--raised,#1f2026);color:var(--text-1,#d5d7dc);border-radius:var(--radius-float,6px);',
            'box-shadow:0 0 0 1px var(--edge,rgba(255,255,255,.05)),0 8px 30px rgba(0,0,0,.35);font:12px/1.4 var(--font-sans,system-ui,sans-serif)}',
            '.os-install-text{min-width:0}',
            '.os-install-btn{flex:none;height:28px;padding:0 10px;border:0;border-radius:var(--radius-control,4px);',
            'background:var(--btn-primary,#2557d6);color:#fff;font:inherit;font-weight:500;cursor:pointer}',
            '.os-install-btn:hover{background:var(--btn-primary-hover,#2f63e6)}',
            '.os-install-close{flex:none;width:28px;height:28px;display:grid;place-items:center;border:0;border-radius:var(--radius-control,4px);',
            'background:transparent;color:var(--btn-icon,#8e8e93);cursor:pointer}',
            '.os-install-close:hover{background:var(--hover-tint,rgba(255,255,255,.06));color:var(--btn-text,#e3e3e5)}'
        ].join('');
        document.head.appendChild(style);
    }

    function show(text, actionLabel, onAction, force) {
        if (!document.body) return;
        if (shown && !force) return;
        if (bar) hide(false);
        shown = true;
        markShown();
        injectStyles();
        bar = document.createElement('div');
        bar.className = 'os-install';
        bar.setAttribute('role', 'dialog');
        bar.setAttribute('aria-label', 'Install OpenSwells');

        var label = document.createElement('span');
        label.className = 'os-install-text';
        label.textContent = text;
        bar.appendChild(label);

        if (actionLabel) {
            var action = document.createElement('button');
            action.type = 'button';
            action.className = 'os-install-btn';
            action.textContent = actionLabel;
            action.addEventListener('click', onAction);
            bar.appendChild(action);
        }

        var close = document.createElement('button');
        close.type = 'button';
        close.className = 'os-install-close';
        close.setAttribute('aria-label', 'Dismiss');
        close.title = 'Dismiss';
        close.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m18 6-12 12M6 6l12 12"/></svg>';
        close.addEventListener('click', function () { hide(true); });
        bar.appendChild(close);

        document.body.appendChild(bar);
        if (window.osTrack) window.osTrack('pwa_prompt', { kind: actionLabel ? 'install' : 'hint', forced: Boolean(force) });
    }

    function runPrompt(rememberDecline) {
        var prompt = deferredPrompt;
        deferredPrompt = null;
        hide(false);
        prompt.prompt();
        prompt.userChoice.then(function (choice) {
            if (window.osTrack) window.osTrack('pwa_choice', { outcome: (choice && choice.outcome) || 'unknown' });
            if (rememberDecline && (!choice || choice.outcome !== 'accepted')) set(DISMISSED_KEY, String(Date.now()));
        }).catch(function () {});
    }

    var IOS_HINT = 'Add OpenSwells to your Home Screen: tap Share, then “Add to Home Screen”.';

    function maybeShow() {
        if (shown || shownThisSession() || dismissed() || !eligible()) return;
        if (deferredPrompt) {
            show('Install OpenSwells for one-tap access to your favorites.', 'Install', function () { runPrompt(true); });
        } else if (isIOS) {
            show(IOS_HINT, '', null);
        }
    }

    // Asked for from a menu: skip the eligibility and dismissal checks.
    window.openswellsInstall = function () {
        if (deferredPrompt) runPrompt(false);
        else if (isIOS) show(IOS_HINT, '', null, true);
        else if (isMobile) show('To install OpenSwells, open your browser menu and choose “Add to Home Screen” or “Install app”.', '', null, true);
        else if (/Safari/.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua)) show('To install OpenSwells, choose File → “Add to Dock” in Safari.', '', null, true);
        else show('To install OpenSwells, use the install icon in the address bar or “Install” in your browser menu.', '', null, true);
    };

    window.addEventListener('beforeinstallprompt', function (event) {
        // Hold the browser's own prompt until the visitor has a reason to install.
        event.preventDefault();
        deferredPrompt = event;
        maybeShow();
    });

    window.addEventListener('appinstalled', function () {
        if (window.osTrack) window.osTrack('pwa_install', {});
        deferredPrompt = null;
        hide(true);
    });

    window.addEventListener('openswells:favorite-saved', function () {
        set(ELIGIBLE_KEY, '1');
        maybeShow();
    });

    window.addEventListener('openswells:spot-viewed', function (event) {
        noteSpotView(event && event.detail && event.detail.id);
    });

    var spotPage = /^\/surf-spots\/([^/]+)$/.exec(window.location.pathname);
    function onReady() {
        if (spotPage) {
            var slug = spotPage[1];
            try { slug = decodeURIComponent(slug); } catch (e) { /* keep it encoded */ }
            noteSpotView(slug);
        }
        else maybeShow();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady);
    else onReady();
})();
