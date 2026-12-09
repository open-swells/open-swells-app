// First-party analytics beacon, loaded on every page by the analytics
// component. It posts small named events to /api/e (see server/analytics.go
// for the allowlist and ops/metrics.sql for how they are read).
//
// Privacy: this script stores and reads nothing on the device (no cookies,
// localStorage, sessionStorage or ids), which is why no consent banner is
// needed. The server groups events into sessions under a random id it
// assigns, with no link back to the visitor (see server/analytics.go).
// Browsers that send Do Not Track or Global Privacy Control send nothing.
//
// API:
//   osTrack(name, props)            send one event
//   osTrackSearch(source, q, n)     debounced search event (q = query,
//                                   n = result count), sent once typing stops
//
// Also tracked automatically: page_view on load, spot_view/buoy_view on
// spot and buoy pages, and clicks on share buttons ([data-share-url]),
// embed copy buttons ([data-embed-copy], [data-wb-copy]), unit toggles
// ([data-units-set]), the spot model select (#spotModelSelect) and any
// element with data-track="<event name>".
(function () {
    'use strict';
    if (window.osTrack) return;

    const ENDPOINT = '/api/e';
    const optedOut = navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true;

    function signedIn() {
        try {
            return Boolean(window.openSwellsAuth && window.openSwellsAuth.auth && window.openSwellsAuth.auth.currentUser);
        } catch (_) {
            return false;
        }
    }

    function send(name, props) {
        if (optedOut || !name) return;
        const body = JSON.stringify({
            name,
            signed_in: signedIn(),
            path: location.pathname,
            props: props || {}
        });
        try {
            // A string body goes out as text/plain, which needs no CORS
            // preflight; the server reads it as JSON regardless.
            if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, body)) return;
        } catch (_) { /* fall through */ }
        try {
            fetch(ENDPOINT, { method: 'POST', body, keepalive: true, credentials: 'omit' }).catch(() => {});
        } catch (_) { /* analytics must never break the page */ }
    }

    // Searches are sent once the user pauses, one event per source, so a
    // query typed letter by letter is a single event with the final text.
    const pendingSearch = {};
    function flushSearch(source) {
        const p = pendingSearch[source];
        if (!p) return;
        clearTimeout(p.timer);
        delete pendingSearch[source];
        if (p.q.length >= 2) send('search', { source, q: p.q, results: p.results });
    }
    function trackSearch(source, q, results) {
        q = String(q || '').trim().toLowerCase().slice(0, 60);
        const prev = pendingSearch[source];
        if (prev) clearTimeout(prev.timer);
        if (!q) { delete pendingSearch[source]; return; }
        pendingSearch[source] = { q, results: Number(results) || 0, timer: setTimeout(() => flushSearch(source), 1500) };
    }
    window.addEventListener('pagehide', () => Object.keys(pendingSearch).forEach(flushSearch));

    window.osTrack = send;
    window.osTrackSearch = trackSearch;

    // Referrer as a coarse source: another site's host, or "embed" when the
    // visitor clicked through from one of our embeddable widgets.
    function referrer() {
        if (!document.referrer) return '';
        try {
            const u = new URL(document.referrer);
            if (u.host === location.host) return u.pathname.startsWith('/embed/') ? 'embed' : '';
            return u.host.toLowerCase();
        } catch (_) {
            return '';
        }
    }

    const ref = referrer();
    const viewProps = ref ? { ref } : {};
    // Launched from the home screen (installed PWA): the closest thing to a
    // "returning user" signal, since sessions are never linked to each other.
    let installed = false;
    try {
        installed = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    } catch (_) { /* old browser */ }
    if (installed) viewProps.installed = true;
    send('page_view', viewProps);

    function decode(s) {
        try { return decodeURIComponent(s); } catch (_) { return s; }
    }
    let m = location.pathname.match(/^\/surf-spots\/([^/]+)\/?$/);
    if (m) send('spot_view', Object.assign({ spot: decode(m[1]), source: 'page' }, viewProps));
    m = location.pathname.match(/^\/forecast\/([^/]+)\/?$/);
    if (m) send('buoy_view', Object.assign({ buoy: decode(m[1]), source: 'page' }, viewProps));

    document.addEventListener('click', event => {
        const el = event.target instanceof Element ? event.target : null;
        if (!el) return;
        let hit;
        if ((hit = el.closest('[data-track]'))) {
            send(hit.getAttribute('data-track'), { label: hit.getAttribute('data-track-label') || '' });
        } else if (el.closest('[data-share-url]')) {
            send('share_click', { via: 'page' });
        } else if ((hit = el.closest('[data-embed-copy], [data-wb-copy]'))) {
            send('embed_copy', { via: hit.hasAttribute('data-wb-copy') ? 'developers' : 'spot' });
        } else if ((hit = el.closest('[data-units-set]')) && hit.getAttribute('aria-checked') !== 'true') {
            send('unit_switch', { to: hit.getAttribute('data-units-set') });
        }
    }, true);

    document.addEventListener('change', event => {
        const el = event.target;
        if (el && el.id === 'spotModelSelect') send('model_switch', { to: el.value, via: 'spot' });
        else if (el && el.id === 'modelSelect') send('model_switch', { to: el.value, via: 'map' });
    }, true);
})();
