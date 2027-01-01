// ==UserScript==
// @name        Twitter Media Downloader
// @description Save Video/Photo by One-Click.
// @version     2.32
// @author      AMANE, ne0lith
// @namespace   none
// @match       https://x.com/*
// @match       https://mobile.x.com/*
// @run-at      document-start
// @grant       GM_registerMenuCommand
// @grant       GM_setValue
// @grant       GM_getValue
// @grant       GM_addValueChangeListener
// @grant       GM_removeValueChangeListener
// @grant       GM_download
// @grant       GM_xmlhttpRequest
// @connect     cdn.syndication.twimg.com
// @connect     video.twimg.com
// @connect     pbs.twimg.com
// @connect     twimg.com
// @connect     pscp.tv
// @compatible  Chrome
// @compatible  Firefox
// @compatible  Helium
// @license     MIT
// @downloadURL https://github.com/ne0lith/random-userscripts/raw/main/twitter-media-downloader.user.js
// @updateURL https://github.com/ne0lith/random-userscripts/raw/main/twitter-media-downloader.user.js
// ==/UserScript==

const filename = 'twitter_{user-name}(@{user-id})_{date-time}_{status-id}_{file-type}';

const TMD = (function () {
  let lang, host, history, historySet, show_sensitive, is_tweetdeck;
  let detectPending = [];
  let detectScheduled = false;
  const INVALID_CHARS = {
    '\\': '\uFF3C', '\/': '\uFF0F', '\|': '\uFF5C', '<': '\uFF1C', '>': '\uFF1E',
    ':': '\uFF1A', '*': '\uFF0A', '?': '\uFF1F', '"': '\uFF02',
    '\u200b': '', '\u200c': '', '\u200d': '', '\u2060': '', '\ufeff': '', '\uD83D\uDD1E': ''
  };

  function statusIdFromHref(href) {
    if (!href) return null;
    let part = href.split('/status/').pop();
    return part ? part.split(/[/?#]/).shift() : null;
  }

  // Quote containers: legacy UI uses data-testid, 2026 redesign uses an embedded frame (+ nested <article>).
  const QUOTE_SEL = '[data-testid="quoteTweet"], [data-slot="embedded-tweet-frame"]';
  function inQuote(el, article) {
    if (el.closest('article') !== article) return true;
    let q = el.closest(QUOTE_SEL);
    return !!(q && article.contains(q));
  }

  // 2026 redesign: action bar is the role=group holding [data-engagement-action] buttons
  // (media players are role=group too, so ":last-of-type" no longer works).
  function findActionBar(article) {
    let groups = article.querySelectorAll('[role="group"]');
    for (let i = 0; i < groups.length; i++) {
      if (groups[i].querySelector('[data-engagement-action]') && !inQuote(groups[i], article)) return groups[i];
    }
    return article.querySelector('div[role="group"]:last-of-type, ul.tweet-actions, ul.tweet-detail-actions');
  }

  // Prefer the tweet's own permalink, never a nested quote / analytics link.
  function statusIdFromArticle(article) {
    if (!article) return null;
    // 2026 redesign: <div role="article" data-href="/user/status/id"><article role="none">
    let wrap = article.parentElement;
    if (wrap && wrap.getAttribute('role') === 'article') {
      let id = statusIdFromHref(wrap.getAttribute('data-href'));
      if (id && /^\d+$/.test(id)) return id;
    }
    let time = Array.from(article.querySelectorAll('time')).find(t => !inQuote(t, article));
    if (time) {
      let timeLink = time.closest('a[href*="/status/"]');
      let id = statusIdFromHref(timeLink && timeLink.href);
      if (id) return id;
    }
    let anchors = article.querySelectorAll('a[href*="/status/"]');
    for (let i = 0; i < anchors.length; i++) {
      let a = anchors[i];
      if (inQuote(a, article)) continue;
      let href = a.getAttribute('href') || '';
      if (/\/status\/\d+\/(analytics|likes|retweets|quotes|photo|video)/.test(href)) {
        let id = statusIdFromHref(href);
        if (id) return id;
        continue;
      }
      if (!/\/status\/\d+\/?$/.test(href.split('?')[0])) continue;
      let id = statusIdFromHref(a.href);
      if (id) return id;
    }
    return null;
  }

  function sanitize(text) {
    return String(text || '').replace(/([\\/|<>*?:"]|[\u200b-\u200d\u2060\ufeff]|\uD83D\uDD1E)/g, v => INVALID_CHARS[v] || '');
  }

  // ---- Hide X UI ----
  // X serves two layouts (the 2026 redesign and the older data-testid one) and moves accounts between them,
  // so every entry carries selectors for both.
  // Each entry: GM key in 'hide_ui' object, settings label, settings group, CSS selectors to hide.
  const NAV = 'nav[aria-label="Primary"] ';
  const SIDE = '[data-testid="sidebarColumn"] '; // older layout's right column
  // Older layout: one slot of a post's action bar. X also wraps its whole photo/video viewer in a role=group,
  // so skip anything that holds a post or another bar, or the hide rules would blank the viewer.
  const BAR_ITEM = '[role="group"] > div:not(.tmd-down):not([role="dialog"]):not(:has(article, [role="group"]))';
  const HIDE_UI = [
    {key: 'post_grok', group: 'post', label: 'Grok "Explain this post" button',
      sel: ['[role="group"] button:has(svg[data-icon="icon-logo-grok"])', 'button[aria-label="Explain this post"]',
        BAR_ITEM + ':has(button[aria-label="Grok actions"])', 'article button[aria-label="Grok actions"]']},
    {key: 'post_share', group: 'post', label: 'Share button',
      sel: ['[role="group"] [data-engagement-action="share"]', BAR_ITEM + ':has(button[aria-label="Share post"])']},
    {key: 'nav_calls', group: 'left', label: 'Calls',
      sel: [NAV + 'a[href="/i/calls"]', NAV + 'a[aria-label="Calls"]']},
    {key: 'nav_grok', group: 'left', label: 'Grok',
      sel: [NAV + 'a[href="/i/grok"]', NAV + 'a[aria-label="Grok"]']},
    {key: 'nav_money', group: 'left', label: 'Money',
      sel: [NAV + 'a[href="/i/money"]', NAV + 'a[aria-label="Money"]']},
    {key: 'nav_creator', group: 'left', label: 'Creator Studio',
      sel: [NAV + 'a[aria-label="Creator Studio"]']},
    {key: 'nav_articles', group: 'left', label: 'Articles',
      sel: [NAV + 'a[href^="/compose/articles"]', NAV + 'a[aria-label="Articles"]']},
    {key: 'nav_premium', group: 'left', label: 'Premium',
      sel: [NAV + 'a[aria-label="Premium"]', NAV + '[data-testid="premium-signup-tab"]', NAV + 'a[href^="/i/premium"]']},
    {key: 'nav_more_settings', group: 'left', label: 'Replace \u201cMore\u201d with a Settings link',
      sel: [NAV + 'button[aria-label="More menu items"]', NAV + 'button[data-slot="xds-menu-trigger"]:has([data-label="More"])']},
    {key: 'float_grok', group: 'float', label: 'Floating Grok button',
      sel: ['[data-slot="xds-dock-window"]:has([data-slot="xds-dock-launcher"] svg[data-icon="icon-logo-grok"])',
        '[data-slot="xds-dock-launcher"][aria-label="Expand Grok"]', '[data-testid="GrokDrawer"]']},
    {key: 'float_chat', group: 'float', label: 'Floating Chat button',
      sel: ['[data-slot="xds-dock-window"]:has([data-slot="xds-dock-launcher"] svg[data-icon="icon-chat"])', '[data-testid="chat-drawer-root"]']},
    {key: 'side_all', group: 'right', label: 'Entire right sidebar (including search)',
      sel: ['aside:has(nav[aria-label="Footer"])', '[data-testid="sidebarColumn"]']},
    {key: 'side_live', group: 'right', label: 'Live on X',
      sel: ['aside section:has([data-fleetline-rows])']},
    {key: 'side_wtf', group: 'right', label: 'Who to follow / You might like',
      sel: ['aside section:has([data-who-to-follow])', SIDE + 'div:has(> div > aside[aria-label="Who to follow"])']},
    {key: 'side_happening', group: 'right', label: 'What\u2019s happening',
      sel: ['aside section:has(a[href="/explore"])', SIDE + 'div:has(> section)']},
    {key: 'side_other', group: 'right', label: 'Other cards (Trending now, promos, \u2026)',
      sel: ['aside section:not(:has([data-fleetline-rows])):not(:has([data-who-to-follow])):not(:has(a[href="/explore"]))',
        SIDE + 'div:has(> div > aside:not([aria-label="Who to follow"]))']},
    {key: 'side_footer', group: 'right', label: 'Footer links (Terms, Privacy, \u2026)',
      sel: ['aside nav[aria-label="Footer"]', SIDE + 'nav[aria-label="Footer"]']}
  ];

  function getHideUI() {
    let v = GM_getValue('hide_ui', {});
    return v && typeof v === 'object' ? v : {};
  }

  function applyHideUI() {
    let cfg = getHideUI();
    let rules = HIDE_UI.filter(h => cfg[h.key]).map(h => h.sel.join(',\n') + ' {display: none !important;}');
    let el = document.getElementById('tmd-hide-ui');
    if (!el) {
      el = document.createElement('style');
      el.id = 'tmd-hide-ui';
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = rules.join('\n');
    ensureSettingsLink();
  }

  // Compact post bar: actions grouped left, download button fills the remaining width.
  const BAR_CSS = `
[role="group"]:has(> [data-engagement-action]) {justify-content: flex-start !important; align-items: center !important;}
[role="group"]:has(> [data-engagement-action]) > :not(:last-child) {flex: 0 1 74px !important; min-width: max-content !important;}
[role="group"]:has(> [data-engagement-action]):has(button.tmd-down) {height: 34px !important; min-height: 34px !important;}
[role="group"] > :last-child:has(> button.tmd-down) {flex: 1 1 auto !important; display: flex !important; align-items: center; justify-content: flex-start !important; min-width: 0;}
[role="group"] button.tmd-down {flex: 1 1 auto; min-width: 108px; display: inline-flex !important; align-items: center; justify-content: center; height: 32px !important; margin: 0 8px 0 12px; border-radius: 999px; background: rgba(29,155,240,0.16); color: #1d9bf0; font: 600 13px/1 system-ui, -apple-system, sans-serif; white-space: nowrap; transition: background-color .15s, color .15s;}
[role="group"] button.tmd-down > span {width: auto !important; min-width: 0 !important; padding: 0 !important; color: inherit !important; background: none !important;}
[role="group"] button.tmd-down > span::before, [role="group"] button.tmd-down > span::after {content: none !important;}
[role="group"] button.tmd-down svg {color: inherit !important;}
[role="group"] button.tmd-down g.completed path, [role="group"] button.tmd-down g.loading > * {stroke: currentColor;}
[role="group"] button.tmd-down::after {content: "Download"; margin-left: 7px;}
[role="group"] button.tmd-down.loading::after {content: "Saving\\2026";}
[role="group"] button.tmd-down.loading[data-progress]::after {content: "Saving " attr(data-progress); position: static; font: inherit;}
[role="group"] button.tmd-down.completed {background: transparent; box-shadow: inset 0 0 0 1px rgba(113,118,123,0.45); color: #71767b;}
[role="group"] button.tmd-down.completed::after {content: "Saved";}
[role="group"] button.tmd-down.failed {background: rgba(244,33,46,0.16); color: #f4212e;}
[role="group"] button.tmd-down.failed::after {content: "Retry";}
[role="group"] button.tmd-down:not(.loading):not(.tmd-fresh):hover {background: #1d9bf0; box-shadow: none; color: #fff;}
[role="group"] button.tmd-down.completed:not(.tmd-fresh):hover::after {content: "Again";}
[role="dialog"] [role="group"] button.tmd-down {min-width: 44px; margin: 0;}
[role="dialog"] [role="group"] button.tmd-down::after {content: none !important;}
@media (max-width: 520px) {
[role="group"] button.tmd-down {min-width: 44px; margin: 0 0 0 4px;}
[role="group"] button.tmd-down::after {content: none !important;}
}
[role="group"] button.tmd-down:focus-visible {outline: 2px solid #1d9bf0; outline-offset: 2px;}
` + `
OLD {justify-content: flex-start !important; align-items: center !important; max-width: none !important; min-height: 32px;}
OLD > div:not(.tmd-down) {flex: 0 0 auto !important; min-width: 40px;}
OLD > div:not(.tmd-down):has(button[data-testid="reply"], button[data-testid$="retweet"], button[data-testid$="like"]) {min-width: 74px;}
OLD > .tmd-down {flex: 1 1 auto !important; min-width: 108px; box-sizing: border-box; display: flex !important; flex-direction: row !important; align-items: center; justify-content: center !important; height: 32px; margin: 0 0 0 8px; border-radius: 999px; cursor: pointer; background: rgba(29,155,240,0.16); color: #1d9bf0; font: 600 13px/1 system-ui, -apple-system, sans-serif; white-space: nowrap; transition: background-color .15s, color .15s;}
OLD > .tmd-down > div {flex: none !important; margin: 0 !important; width: auto !important;}
OLD > .tmd-down button {pointer-events: none; color: inherit !important;}
OLD > .tmd-down button div {color: inherit !important; background: none !important;}
OLD > .tmd-down svg {color: inherit !important;}
OLD > .tmd-down g.completed path, OLD > .tmd-down g.loading > * {stroke: currentColor;}
OLD > .tmd-down::after {content: "Download"; margin-left: 7px;}
OLD > .tmd-down.loading::after {content: "Saving\\2026";}
OLD > .tmd-down.loading[data-progress]::after {content: "Saving " attr(data-progress); position: static; font: inherit; color: inherit;}
OLD > .tmd-down.completed {background: transparent; box-shadow: inset 0 0 0 1px rgba(113,118,123,0.45); color: #71767b;}
OLD > .tmd-down.completed::after {content: "Saved";}
OLD > .tmd-down.failed {background: rgba(244,33,46,0.16); color: #f4212e;}
OLD > .tmd-down.failed::after {content: "Retry";}
OLD > .tmd-down:not(.loading):not(.tmd-fresh):hover {background: #1d9bf0; box-shadow: none; color: #fff;}
OLD > .tmd-down.completed:not(.tmd-fresh):hover::after {content: "Again";}
[role="dialog"] OLD > div:not(.tmd-down):has(button) {min-width: 40px; flex: 0 1 60px !important;}
[role="dialog"] OLD > .tmd-down {min-width: 44px;}
[role="dialog"] OLD > .tmd-down::after {content: none !important;}
@media (max-width: 520px) {
OLD > .tmd-down {min-width: 44px;}
OLD > .tmd-down::after {content: none !important;}
}
`.replace(/OLD/g, 'article [role="group"]:has(> div button[data-testid="reply"])');

  function applyBarUI() {
    let el = document.getElementById('tmd-bar-ui');
    if (!el) {
      el = document.createElement('style');
      el.id = 'tmd-bar-ui';
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = GM_getValue('compact_bar', true) ? BAR_CSS : '';
  }

  // Gear icon (Material Icons "settings", Apache-2.0).
  const GEAR_PATH = 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z';

  // Our cloned link has no React wiring, and history tricks from the userscript sandbox don't reach
  // X's router. So open X's own (hidden) More menu invisibly and click its real Settings entry.
  async function openSettingsViaMenu() {
    let nav = document.querySelector('nav[aria-label="Primary"]');
    let more = nav && (nav.querySelector('button[aria-label="More menu items"]') ||
      Array.from(nav.querySelectorAll('button[data-slot="xds-menu-trigger"]')).find(b => b.querySelector('[data-label="More"]')));
    if (!more) { location.assign('/settings'); return; }
    let root = document.documentElement;
    root.classList.add('tmd-ghost-menu');
    try {
      more.click();
      let item = null;
      let t0 = Date.now();
      while (Date.now() - t0 < 2000) {
        item = document.querySelector('[role="menu"] a[href="/settings"]');
        if (item) break;
        await new Promise(r => setTimeout(r, 30));
      }
      if (item) item.click();
      else location.assign('/settings');
    } finally {
      setTimeout(() => root.classList.remove('tmd-ghost-menu'), 400);
    }
  }

  // Adds a "Settings" item to the left nav (cloned from a real nav link so it matches X's styling).
  function ensureSettingsLink() {
    let nav = document.querySelector('nav[aria-label="Primary"]');
    if (!nav) return;
    let link = nav.querySelector('a.tmd-nav-settings');
    if (!getHideUI().nav_more_settings) {
      if (link) link.remove();
      return;
    }
    if (link) return;
    let tpl = Array.from(nav.querySelectorAll('a[aria-label]')).find(a =>
      a.querySelector('[data-label]') && !a.hasAttribute('aria-current') && a.getAttribute('data-status') !== 'active') ||
      // Older layout: no markers, so take a plain item that has no badge and isn't the current page.
      Array.from(nav.querySelectorAll('a[href="/i/history"], a[data-testid="AppTabBar_Profile_Link"]'))
        .find(a => a.getAttribute('href') !== location.pathname);
    if (!tpl) return;
    link = tpl.cloneNode(true);
    ['id', 'data-status', 'aria-current', 'data-testid'].forEach(a => link.removeAttribute(a));
    link.classList.add('tmd-nav-settings');
    link.setAttribute('href', '/settings');
    link.setAttribute('aria-label', 'Settings and privacy');
    link.querySelectorAll('svg').forEach(svg => {
      svg.removeAttribute('data-icon');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.innerHTML = '<path d="' + GEAR_PATH + '"/>';
    });
    let label = link.querySelector('[data-label]') || link.querySelector('div[dir] > span');
    if (label) {
      if (label.hasAttribute('data-label')) label.setAttribute('data-label', 'Settings');
      label.textContent = 'Settings';
    }
    link.addEventListener('click', e => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return; // new tab etc.
      e.preventDefault();
      e.stopPropagation();
      openSettingsViaMenu();
    });
    let more = nav.querySelector('button[aria-label="More menu items"]') ||
      Array.from(nav.querySelectorAll('button[data-slot="xds-menu-trigger"]')).find(b => b.querySelector('[data-label="More"]'));
    if (more && more.parentNode) more.parentNode.insertBefore(link, more);
    else nav.appendChild(link);
  }

  function syncHistorySet() {
    historySet = new Set(Array.isArray(history) ? history : []);
  }

  function historyHas(status_id) {
    return historySet && historySet.has(status_id);
  }

  function historyAdd(status_id) {
    if (!historyHas(status_id)) {
      history.push(status_id);
      historySet.add(status_id);
    }
  }

  function historyRemove(status_id) {
    if (!historyHas(status_id)) return false;
    history = history.filter(id => id !== status_id);
    historySet.delete(status_id);
    return true;
  }

  async function historyPersist() {
    await GM_setValue('download_history', Array.isArray(history) ? history : []);
    syncHistorySet();
  }

  function overlayButtonHtml(svg) {
    return '<div><div><svg viewBox="0 0 24 24" style="width: 18px; height: 18px;">' + svg + '</svg></div></div>';
  }

  // Background tabs throttle page setTimeout heavily. Worker timers keep bulk waits/pumps moving.
  let sleepWorker = null;
  let sleepSeq = 0;
  const sleepWaiters = new Map();

  function ensureSleepWorker() {
    if (sleepWorker === false) return null;
    if (sleepWorker) return sleepWorker;
    try {
      let url = URL.createObjectURL(new Blob([
        'onmessage=function(e){var id=e.data[0],ms=e.data[1];setTimeout(function(){postMessage(id)},ms);}'
      ], {type: 'text/javascript'}));
      sleepWorker = new Worker(url);
      sleepWorker.onmessage = (e) => {
        let resolve = sleepWaiters.get(e.data);
        if (!resolve) return;
        sleepWaiters.delete(e.data);
        resolve();
      };
      sleepWorker.onerror = () => {
        sleepWaiters.forEach(r => r());
        sleepWaiters.clear();
        sleepWorker = false;
      };
    } catch (e) {
      sleepWorker = false;
    }
    return sleepWorker || null;
  }

  function sleep(ms) {
    ms = Math.max(0, Number(ms) || 0);
    return new Promise(resolve => {
      let w = ensureSleepWorker();
      if (!w) {
        setTimeout(resolve, ms);
        return;
      }
      let id = ++sleepSeq;
      sleepWaiters.set(id, resolve);
      w.postMessage([id, ms]);
    });
  }

  function randInt(min, max) {
    min = Math.ceil(min);
    max = Math.floor(max);
    if (max <= min) return min;
    return min + Math.floor(Math.random() * (max - min + 1));
  }

  // Spread fixed delays so retries/cooldowns don't land on the same tick.
  function jitter(ms, spread) {
    ms = Math.max(0, Number(ms) || 0);
    spread = spread == null ? 0.35 : spread;
    let lo = Math.max(0, 1 - spread);
    let hi = 1 + spread;
    return Math.round(ms * (lo + Math.random() * (hi - lo)));
  }

  function humanPause(minMs, maxMs) {
    return sleep(randInt(minMs, maxMs));
  }

  // Light pacing for bulk GraphQL/media traffic - breaks metronomic request cadence.
  let bulkPaceCount = 0;
  async function bulkHumanPace(opts) {
    opts = opts || {};
    if (opts.reset) bulkPaceCount = 0;
    bulkPaceCount += 1;
    await humanPause(opts.min != null ? opts.min : 45, opts.max != null ? opts.max : 190);
    // Occasional longer pause so runs don't look like a fixed-interval scraper.
    if (bulkPaceCount % randInt(7, 14) === 0) await humanPause(320, 1100);
  }

  // Cancellable delay that still fires on schedule in background tabs.
  function bgTimeout(fn, ms) {
    let alive = true;
    sleep(ms).then(() => {
      if (alive) fn();
    });
    return () => { alive = false; };
  }

  // Chrome deprioritizes hidden tabs; nearly-silent audio keeps the event loop alive for GM callbacks.
  let bgKeepAliveRefs = 0;
  let bgAudio = null;
  let bgAudioCtx = null;
  let bgOsc = null;
  let bgKeepAliveVisHandler = null;

  function startBgAudioFallback() {
    try {
      let AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!bgAudioCtx) {
        bgAudioCtx = new AC();
        bgOsc = bgAudioCtx.createOscillator();
        let gain = bgAudioCtx.createGain();
        gain.gain.value = 0.00001;
        bgOsc.frequency.value = 20;
        bgOsc.connect(gain);
        gain.connect(bgAudioCtx.destination);
        bgOsc.start();
      }
      if (bgAudioCtx.state === 'suspended') bgAudioCtx.resume().catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function startBgKeepAliveMedia() {
    try {
      if (!bgAudio) {
        // Minimal silent WAV; looped so the tab is treated as media-active.
        bgAudio = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA');
        bgAudio.loop = true;
        bgAudio.volume = 0.01;
      }
      let play = bgAudio.play();
      if (play && play.catch) play.catch(() => startBgAudioFallback());
    } catch (e) {
      startBgAudioFallback();
    }
  }

  function stopBgKeepAliveMedia() {
    try {
      if (bgAudio) {
        bgAudio.pause();
        bgAudio.currentTime = 0;
      }
    } catch (e) { /* ignore */ }
    try {
      if (bgOsc) {
        bgOsc.stop();
        bgOsc.disconnect();
      }
      if (bgAudioCtx) bgAudioCtx.close();
    } catch (e) { /* ignore */ }
    bgOsc = null;
    bgAudioCtx = null;
  }

  function acquireBgKeepAlive() {
    bgKeepAliveRefs += 1;
    if (bgKeepAliveRefs !== 1) return;
    startBgKeepAliveMedia();
    if (!bgKeepAliveVisHandler) {
      bgKeepAliveVisHandler = () => {
        if (bgKeepAliveRefs <= 0) return;
        if (document.visibilityState === 'visible') return;
        // Re-assert media activity after hide; some browsers suspend AudioContext.
        startBgKeepAliveMedia();
        startBgAudioFallback();
      };
      document.addEventListener('visibilitychange', bgKeepAliveVisHandler);
    }
  }

  function releaseBgKeepAlive() {
    bgKeepAliveRefs = Math.max(0, bgKeepAliveRefs - 1);
    if (bgKeepAliveRefs > 0) return;
    stopBgKeepAliveMedia();
    if (bgKeepAliveVisHandler) {
      document.removeEventListener('visibilitychange', bgKeepAliveVisHandler);
      bgKeepAliveVisHandler = null;
    }
  }

  const LIMIT_DEFAULTS = {
    download_max_threads: 2,
    download_max_retries: 2,
    download_throttle_after: 3,
    download_recover_after: 5,
    download_timeout_sec: 120,
    bulk_hard_cap: 5000,
    bulk_zip_max_files: 80,
    bulk_zip_max_mb: 400,
    bulk_scrape_limit: 50,
    zip_fetch_concurrency: 4
  };

  // STORE-only ZIP: one preallocated buffer, no deflate, no per-file realloc copies.
  const CRC_TABLE = (() => {
    let table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32Bytes(u8) {
    let c = 0xFFFFFFFF;
    let table = CRC_TABLE;
    for (let i = 0; i < u8.length; i++) c = table[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  async function buildStoreZip(entries, onProgress) {
    let encoder = new TextEncoder();
    let n = entries.length;
    let meta = new Array(n);
    let total = 22;

    for (let i = 0; i < n; i++) {
      let data = entries[i].data instanceof Uint8Array
        ? entries[i].data
        : new Uint8Array(entries[i].data);
      let nameBytes = encoder.encode(entries[i].name);
      let crc = typeof entries[i].crc === 'number' ? entries[i].crc : crc32Bytes(data);
      meta[i] = {nameBytes: nameBytes, data: data, crc: crc, size: data.length};
      total += 30 + nameBytes.length + data.length + 46 + nameBytes.length;
    }

    let out = new Uint8Array(total);
    let dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let now = new Date();
    let dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
    let dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
    let offset = 0;
    let localOffsets = new Uint32Array(n);

    for (let i = 0; i < n; i++) {
      let m = meta[i];
      localOffsets[i] = offset;
      dv.setUint32(offset, 0x04034b50, true); offset += 4;
      dv.setUint16(offset, 20, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2; // STORE
      dv.setUint16(offset, dosTime, true); offset += 2;
      dv.setUint16(offset, dosDate, true); offset += 2;
      dv.setUint32(offset, m.crc, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint16(offset, m.nameBytes.length, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      out.set(m.nameBytes, offset); offset += m.nameBytes.length;
      out.set(m.data, offset); offset += m.size;
      if (onProgress && ((i & 31) === 0 || i === n - 1)) {
        onProgress(Math.floor(((i + 1) / n) * 90));
        await sleep(0);
      }
    }

    let centralStart = offset;
    for (let i = 0; i < n; i++) {
      let m = meta[i];
      dv.setUint32(offset, 0x02014b50, true); offset += 4;
      dv.setUint16(offset, 20, true); offset += 2;
      dv.setUint16(offset, 20, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, dosTime, true); offset += 2;
      dv.setUint16(offset, dosDate, true); offset += 2;
      dv.setUint32(offset, m.crc, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint32(offset, m.size, true); offset += 4;
      dv.setUint16(offset, m.nameBytes.length, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint16(offset, 0, true); offset += 2;
      dv.setUint32(offset, 0, true); offset += 4;
      dv.setUint32(offset, localOffsets[i], true); offset += 4;
      out.set(m.nameBytes, offset); offset += m.nameBytes.length;
    }

    let centralSize = offset - centralStart;
    dv.setUint32(offset, 0x06054b50, true); offset += 4;
    dv.setUint16(offset, 0, true); offset += 2;
    dv.setUint16(offset, 0, true); offset += 2;
    dv.setUint16(offset, n, true); offset += 2;
    dv.setUint16(offset, n, true); offset += 2;
    dv.setUint32(offset, centralSize, true); offset += 4;
    dv.setUint32(offset, centralStart, true); offset += 4;
    dv.setUint16(offset, 0, true);
    if (onProgress) onProgress(100);
    return out;
  }

  // ---- Broadcast replays: MPEG-TS chunks -> one ordinary MP4 (repackaged only, no re-encoding) ----
  // push(chunk) returns that chunk's media bytes; finish() returns the MP4 header to put in front of them.
  function createTsRemuxer(width, height) {
    const HZ = 90000;
    const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    let pmtPid = -1, vPid = -1, aPid = -1;
    let pes = {}; // pid -> array of payload pieces
    let out = [], outSize = 0, total = 0;
    let sps = null, pps = null, aac = null, aacRest = null;
    let video = {samples: [], chunks: [], last: null}, audio = {samples: [], chunks: [], last: null};

    const concat = parts => {
      let n = 0;
      parts.forEach(p => { n += p.length; });
      let r = new Uint8Array(n), o = 0;
      parts.forEach(p => { r.set(p, o); o += p.length; });
      return r;
    };
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    // 33-bit clock: undo wrap-around.
    const unwrap = (t, track) => {
      if (track.last !== null) {
        while (t - track.last > 4294967296) t -= 8589934592;
        while (t - track.last < -4294967296) t += 8589934592;
      }
      track.last = t;
      return t;
    };
    const emit = (track, parts, sample) => {
      let size = 0;
      parts.forEach(p => { size += p.length; });
      sample.size = size;
      track.samples.push(sample);
      let lastChunk = track.chunks[track.chunks.length - 1];
      let pos = total + outSize;
      if (lastChunk && lastChunk.end === pos) { lastChunk.count += 1; lastChunk.end += size; }
      else track.chunks.push({offset: pos, count: 1, end: pos + size});
      parts.forEach(p => out.push(p));
      outSize += size;
    };

    const onVideo = (data, pts, dts) => {
      let nals = [], start = -1, i = 0, n = data.length;
      while (i + 2 < n) {
        if (data[i + 2] > 1) { i += 3; continue; }
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
          if (start >= 0) nals.push([start, i]);
          i += 3;
          start = i;
        } else i += 1;
      }
      if (start >= 0) nals.push([start, n]);
      let parts = [], key = false;
      nals.forEach(([a, b]) => {
        while (b > a && data[b - 1] === 0) b -= 1;
        if (b <= a) return;
        let nal = data.subarray(a, b), type = nal[0] & 31;
        if (type === 9) return;
        if (type === 7) { if (!sps) sps = nal.slice(); if (same(sps, nal)) return; }
        if (type === 8) { if (!pps) pps = nal.slice(); if (same(pps, nal)) return; }
        if (type === 5) key = true;
        let len = nal.length;
        parts.push(new Uint8Array([len >>> 24, (len >>> 16) & 255, (len >>> 8) & 255, len & 255]), nal);
      });
      // Nothing is decodable before the first keyframe.
      if (!parts.length || !sps || !pps || (!key && !video.samples.length)) return;
      let shift = pts - dts;
      dts = unwrap(dts, video);
      emit(video, parts, {dts: dts, cts: shift < 0 ? shift + 8589934592 : shift, key: key});
    };
    const onAudio = (data, pts) => {
      if (aacRest) data = concat([aacRest, data]);
      aacRest = null;
      pts = unwrap(pts, audio);
      let i = 0, k = 0;
      while (i + 7 <= data.length) {
        if (data[i] !== 0xff || (data[i + 1] & 0xf6) !== 0xf0) { i += 1; continue; }
        let len = ((data[i + 3] & 3) << 11) | (data[i + 4] << 3) | (data[i + 5] >> 5);
        let head = (data[i + 1] & 1) ? 7 : 9;
        if (len <= head) { i += 1; continue; }
        if (i + len > data.length) break;
        if (!aac) {
          let idx = (data[i + 2] >> 2) & 15;
          aac = {type: (data[i + 2] >> 6) + 1, idx: idx, rate: AAC_RATES[idx] || 44100, ch: ((data[i + 2] & 1) << 2) | (data[i + 3] >> 6)};
        }
        emit(audio, [data.subarray(i + head, i + len)], {dts: pts + k * 1024 * HZ / aac.rate});
        k += 1;
        i += len;
      }
      if (i < data.length) aacRest = data.slice(i);
    };
    const flush = pid => {
      let parts = pes[pid];
      delete pes[pid];
      if (!parts) return;
      let d = concat(parts);
      if (d.length < 9 || d[0] || d[1] || d[2] !== 1 || !(d[7] & 0x80)) return;
      const ts = o => (d[o] & 14) * 536870912 + (d[o + 1] << 22) + ((d[o + 2] & 254) << 14) + (d[o + 3] << 7) + (d[o + 4] >> 1);
      let pts = ts(9), dts = (d[7] & 0x40) ? ts(14) : pts;
      let body = d.subarray(9 + d[8]);
      if (pid === vPid) onVideo(body, pts, dts);
      else onAudio(body, pts);
    };

    const push = buf => {
      let b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      if (b[0] !== 0x47) throw new Error('UNSUPPORTED_STREAM');
      for (let p = 0; p + 188 <= b.length; p += 188) {
        if (b[p] !== 0x47) throw new Error('UNSUPPORTED_STREAM');
        let first = !!(b[p + 1] & 0x40);
        let pid = ((b[p + 1] & 31) << 8) | b[p + 2];
        let af = (b[p + 3] >> 4) & 3;
        if (!(af & 1)) continue;
        let o = p + 4 + (af & 2 ? 1 + b[p + 4] : 0), end = p + 188;
        if (o >= end) continue;
        if (pid === 0 || pid === pmtPid) {
          if (!first) continue;
          o += 1 + b[o];
          let stop = Math.min(end, o + 3 + (((b[o + 1] & 15) << 8) | b[o + 2]) - 4);
          if (pid === 0) {
            for (let q = o + 8; q + 4 <= stop; q += 4) {
              if (b[q] || b[q + 1]) { pmtPid = ((b[q + 2] & 31) << 8) | b[q + 3]; break; }
            }
          } else {
            let q = o + 12 + (((b[o + 10] & 15) << 8) | b[o + 11]);
            for (; q + 5 <= stop; q += 5 + (((b[q + 3] & 15) << 8) | b[q + 4])) {
              let id = ((b[q + 1] & 31) << 8) | b[q + 2];
              if (b[q] === 0x1b && vPid < 0) vPid = id;
              if (b[q] === 0x0f && aPid < 0) aPid = id;
            }
          }
          continue;
        }
        if (pid !== vPid && pid !== aPid) continue;
        if (first) { flush(pid); pes[pid] = []; }
        if (pes[pid]) pes[pid].push(b.subarray(o, end));
      }
      return take();
    };
    const take = () => {
      let r = concat(out);
      total += outSize;
      out = [];
      outSize = 0;
      return r;
    };

    const u32 = v => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    const u16 = v => [(v >> 8) & 255, v & 255];
    const u64 = v => u32(Math.floor(v / 4294967296)).concat(u32(v % 4294967296));
    const box = (type, ...parts) => {
      let body = concat(parts.map(p => p instanceof Uint8Array ? p : new Uint8Array(p)));
      return concat([new Uint8Array(u32(body.length + 8).concat(type.split('').map(c => c.charCodeAt(0)))), body]);
    };
    const table = (rows, width32) => {
      let r = new Uint8Array(rows.length * width32 * 4), dv = new DataView(r.buffer), o = 0;
      rows.forEach(row => (width32 === 1 ? [row] : row).forEach(v => { dv.setUint32(o, v); o += 4; }));
      return r;
    };
    const runs = values => {
      let r = [];
      values.forEach(v => {
        let l = r[r.length - 1];
        if (l && l[1] === v) l[0] += 1;
        else r.push([1, v]);
      });
      return r;
    };
    // Sample durations. A backwards or >10 s jump is a stream restart, not real time: close it up.
    const durations = (track, scale, nominal) => {
      let s = track.samples, d = [], usual = nominal;
      if (nominal && scale !== HZ) {
        // Audio: fixed frame length, stretched only over real gaps.
        let cursor = s[0].dts;
        for (let i = 0; i < s.length; i++) {
          let dur = nominal;
          cursor += nominal * HZ / scale;
          if (i + 1 < s.length) {
            let gap = s[i + 1].dts - cursor;
            if (gap > 10 * HZ || gap < -HZ) cursor = s[i + 1].dts;
            else if (gap > 0.05 * HZ) { dur += Math.round(gap * scale / HZ); cursor += gap; }
          }
          d.push(dur);
        }
        return d;
      }
      for (let i = 0; i < s.length; i++) {
        let dur = i + 1 < s.length ? s[i + 1].dts - s[i].dts : usual;
        if (dur <= 0 || dur > 10 * HZ) dur = usual;
        else usual = dur;
        d.push(dur || 3000);
      }
      return d;
    };
    const trak = (id, track, base, scale, nominal, begin, mediaStart, isVideo, entry) => {
      let durs = durations(track, scale, nominal);
      let len = durs.reduce((a, v) => a + v, 0);
      let secs = Math.round(len * HZ / scale);
      let delay = Math.max(0, Math.round(begin));
      let edits = (delay ? [u32(delay), u32(0xffffffff), u32(0x10000)] : []).concat([u32(secs), u32(mediaStart), u32(0x10000)]);
      let matrix = [].concat(u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000));
      let stsc = [];
      track.chunks.forEach((c, i) => {
        if (!stsc.length || stsc[stsc.length - 1][1] !== c.count) stsc.push([i + 1, c.count, 1]);
      });
      let offsets = [];
      track.chunks.forEach(c => { let v = base + c.offset; offsets.push([Math.floor(v / 4294967296), v % 4294967296]); });
      let stts = runs(durs);
      let stbl = [
        box('stsd', u32(0), u32(1), entry),
        box('stts', u32(0), u32(stts.length), table(stts, 2)),
        box('stsc', u32(0), u32(stsc.length), table(stsc, 3)),
        box('stsz', u32(0), u32(0), u32(track.samples.length), table(track.samples.map(s => s.size), 1)),
        box('co64', u32(0), u32(offsets.length), table(offsets, 2))
      ];
      if (isVideo) {
        let ctts = runs(track.samples.map(s => s.cts));
        let keys = [];
        track.samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
        stbl.push(box('ctts', u32(0), u32(ctts.length), table(ctts, 2)), box('stss', u32(0), u32(keys.length), table(keys, 1)));
      }
      let name = isVideo ? 'vide' : 'soun';
      return {
        length: delay + secs,
        data: box('trak',
          box('tkhd', u32(3), u32(0), u32(0), u32(id), u32(0), u32(delay + secs), u32(0), u32(0), u16(0), u16(0), u16(isVideo ? 0 : 0x100), u16(0), matrix, u32(isVideo ? width * 65536 : 0), u32(isVideo ? height * 65536 : 0)),
          box('edts', box('elst', u32(0), u32(delay ? 2 : 1), [].concat(...edits))),
          box('mdia',
            box('mdhd', u32(0), u32(0), u32(0), u32(scale), u32(len), u16(0x55c4), u16(0)),
            box('hdlr', u32(0), u32(0), name.split('').map(c => c.charCodeAt(0)), u32(0), u32(0), u32(0), [0]),
            box('minf',
              isVideo ? box('vmhd', u32(1), u32(0), u32(0)) : box('smhd', u32(0), u32(0)),
              box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1)))),
              box('stbl', ...stbl))))
      };
    };
    const finish = () => {
      Object.keys(pes).forEach(pid => flush(Number(pid)));
      let tail = take();
      if (!video.samples.length) throw new Error('UNSUPPORTED_STREAM');
      let vStart = video.samples[0].dts + video.samples[0].cts;
      let t0 = audio.samples.length ? Math.min(vStart, audio.samples[0].dts) : vStart;
      let avc1 = box('avc1', u32(0), u16(0), u16(1), u32(0), u32(0), u32(0), u32(0), u16(width), u16(height), u32(0x480000), u32(0x480000), u32(0), u16(1), new Uint8Array(32), u16(24), u16(0xffff),
        box('avcC', [1, sps[1], sps[2], sps[3], 0xff, 0xe1], u16(sps.length), sps, [1], u16(pps.length), pps));
      let mp4a = null;
      if (audio.samples.length) {
        let asc = [(aac.type << 3) | (aac.idx >> 1), ((aac.idx & 1) << 7) | (aac.ch << 3)];
        let esds = [3, 25, 0, 1, 0, 4, 17, 0x40, 0x15, 0, 0, 0].concat(u32(0), u32(0), [5, 2], asc, [6, 1, 2]);
        mp4a = box('mp4a', u32(0), u16(0), u16(1), u32(0), u32(0), u16(aac.ch || 2), u16(16), u32(0), u32(aac.rate * 65536), box('esds', u32(0), esds));
      }
      const ftyp = box('ftyp', 'isom'.split('').map(c => c.charCodeAt(0)), u32(512), 'isomiso2avc1mp41'.split('').map(c => c.charCodeAt(0)));
      const moov = base => {
        let tracks = [trak(1, video, base, HZ, 0, vStart - t0, video.samples[0].cts, true, avc1)];
        if (mp4a) tracks.push(trak(2, audio, base, aac.rate, 1024, audio.samples[0].dts - t0, 0, false, mp4a));
        let matrix = [].concat(u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000));
        return box('moov',
          box('mvhd', u32(0), u32(0), u32(0), u32(HZ), u32(Math.max(...tracks.map(t => t.length))), u32(0x10000), u16(0x100), u16(0), u32(0), u32(0), matrix, new Uint8Array(24), u32(3)),
          ...tracks.map(t => t.data));
      };
      let base = ftyp.length + moov(0).length + 16;
      let mdat = new Uint8Array(u32(1).concat('mdat'.split('').map(c => c.charCodeAt(0)), u64(total + 16)));
      return {head: concat([ftyp, moov(base), mdat]), tail: tail};
    };
    return {push: push, finish: finish};
  }

  function isRetryableError(err, attempt) {
    let m = String(err && err.message || err || '');
    if (/TIMEOUT|NETWORK|HTTP_429|HTTP_408|HTTP_5\d\d/i.test(m)) return true;
    // GraphQL rate-limits often look like unavailable - retry once only.
    if (m === 'TWEET_UNAVAILABLE') return (attempt || 0) < 1;
    return false;
  }

  // Soft/rate-limit failures to re-queue forever in persist mode (not deleted/missing).
  function broadcastIdFromUrls(tweet) {
    let urls = tweet && tweet.entities && tweet.entities.urls;
    let hit = (Array.isArray(urls) ? urls : []).map(u => String(u && u.expanded_url || '').match(/\/i\/broadcasts\/(\w+)/)).find(Boolean);
    return hit ? hit[1] : '';
  }

  function isPersistRequeueError(err) {
    let m = String(err && err.message || err || '');
    return /TIMEOUT|NETWORK|HTTP_429|HTTP_408|HTTP_5\d\d/i.test(m);
  }

  async function getPositiveInt(key, fallback) {
    let v = parseInt(await GM_getValue(key, fallback), 10);
    return !isNaN(v) && v > 0 ? v : fallback;
  }

  async function getTimeoutMs() {
    return (await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec)) * 1000;
  }

  // Coordinate download/fetch concurrency across open X tabs running this script.
  const TabSync = (function () {
    const CHANNEL = 'tmd-tab-sync-v1';
    const GM_KEY = 'tmd_tab_sync_pulse';
    const STALE_MS = 25000;
    let tabId = 't' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
    let enabled = true;
    let channel = null;
    let peers = new Map();
    let local = { downloads: 0, fetches: 0, bulk: false, path: '', user: '', ts: 0 };
    let limits = {
      downloads: LIMIT_DEFAULTS.download_max_threads,
      fetches: LIMIT_DEFAULTS.zip_fetch_concurrency
    };
    let waiters = [];
    let started = false;

    function wake() {
      let list = waiters.splice(0);
      for (let i = 0; i < list.length; i++) list[i]();
    }

    function prune() {
      let now = Date.now();
      peers.forEach((p, id) => {
        if (!p || now - (p.ts || 0) > STALE_MS) peers.delete(id);
      });
    }

    function remoteSum(field) {
      prune();
      let n = 0;
      peers.forEach(p => { n += p[field] || 0; });
      return n;
    }

    function globalSum(field) {
      return (local[field] || 0) + remoteSum(field);
    }

    function publish() {
      local.ts = Date.now();
      local.path = location.pathname || '';
      let msg = {
        type: 'state',
        id: tabId,
        downloads: local.downloads,
        fetches: local.fetches,
        bulk: local.bulk,
        path: local.path,
        user: local.user,
        ts: local.ts
      };
      try { if (channel) channel.postMessage(msg); } catch (e) { /* ignore */ }
      try { GM_setValue(GM_KEY, JSON.stringify(msg)); } catch (e) { /* ignore */ }
    }

    function onRemote(msg) {
      if (!msg || !msg.id || msg.id === tabId) return;
      if (msg.type === 'bye') {
        peers.delete(msg.id);
        wake();
        return;
      }
      if (msg.type === 'state') {
        peers.set(msg.id, msg);
        wake();
      }
    }

    async function refresh() {
      enabled = await GM_getValue('cross_tab_sync', true);
      limits.downloads = await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads);
      limits.fetches = await getPositiveInt('zip_fetch_concurrency', LIMIT_DEFAULTS.zip_fetch_concurrency);
      return enabled;
    }

    async function acquire(kind) {
      await refresh();
      let field = kind === 'download' ? 'downloads' : 'fetches';
      let max = kind === 'download' ? limits.downloads : limits.fetches;
      if (!enabled) {
        local[field] += 1;
        return;
      }
      for (;;) {
        prune();
        if (globalSum(field) < max) {
          local[field] += 1;
          publish();
          await sleep(randInt(20, 70));
          if (globalSum(field) <= max) return;
          local[field] = Math.max(0, local[field] - 1);
          publish();
        }
        await Promise.race([
          new Promise(r => { waiters.push(r); }),
          sleep(randInt(140, 320))
        ]);
      }
    }

    function release(kind) {
      let field = kind === 'download' ? 'downloads' : 'fetches';
      local[field] = Math.max(0, local[field] - 1);
      publish();
      wake();
    }

    function setBulk(isBulk, user) {
      local.bulk = !!isBulk;
      local.user = isBulk ? (user || mediaPageUser()) : '';
      publish();
    }

    function summary() {
      prune();
      let peerBulk = 0;
      peers.forEach(p => { if (p.bulk) peerBulk += 1; });
      return {
        enabled: enabled,
        peers: peers.size,
        peerBulk: peerBulk,
        remoteDownloads: remoteSum('downloads'),
        remoteFetches: remoteSum('fetches'),
        localDownloads: local.downloads,
        localFetches: local.fetches
      };
    }

    async function sharedZipConcurrency(configured) {
      await refresh();
      if (!enabled) return configured;
      let peerBulk = 0;
      peers.forEach(p => { if (p.bulk) peerBulk += 1; });
      if (peerBulk <= 0) return configured;
      return Math.max(1, Math.ceil(configured / (peerBulk + 1)));
    }

    function init() {
      if (started) return;
      started = true;
      try {
        channel = new BroadcastChannel(CHANNEL);
        channel.onmessage = e => onRemote(e && e.data);
      } catch (e) {
        channel = null;
      }
      if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(GM_KEY, (name, oldVal, newVal, remote) => {
          if (!remote || newVal == null) return;
          try {
            onRemote(typeof newVal === 'string' ? JSON.parse(newVal) : newVal);
          } catch (e) { /* ignore */ }
        });
      }
      refresh();
      publish();
      (async function heartbeat() {
        while (started) {
          await sleep(2000);
          publish();
          wake();
        }
      })();
      window.addEventListener('pagehide', () => {
        try {
          let bye = { type: 'bye', id: tabId, ts: Date.now() };
          if (channel) channel.postMessage(bye);
          GM_setValue(GM_KEY, JSON.stringify(bye));
        } catch (e) { /* ignore */ }
      });
    }

    return {
      init: init,
      acquire: acquire,
      release: release,
      setBulk: setBulk,
      summary: summary,
      refresh: refresh,
      sharedZipConcurrency: sharedZipConcurrency,
      isEnabled: () => enabled
    };
  })();

  function syndicationToken(id) {
    return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  }

  // 2026 redesign: media grid cells are <div role="listitem">, primaryColumn testid is gone.
  const GRID_ITEM_SEL = 'li[role="listitem"], div[role="listitem"]';
  const GRID_LINK_SEL = 'li[role="listitem"] a[href*="/status/"], div[role="listitem"] a[href*="/status/"]';
  function primaryColumn() {
    return document.querySelector('[data-testid="primaryColumn"]') ||
      document.querySelector('main[role="main"]') ||
      document.querySelector('main');
  }

  function isMediaPage() {
    return /^\/[^/]+\/media\/?$/.test(location.pathname);
  }

  function mediaPageUser() {
    let m = location.pathname.match(/^\/([^/]+)\/media\/?$/);
    return m ? m[1] : 'user';
  }

  // Grid = old media mosaic (listitems). Feed = new timeline-style /media.
  function detectMediaLayout() {
    if (document.querySelector(GRID_LINK_SEL)) return 'grid';
    if (document.querySelector('article a[href*="/status/"]')) return 'feed';
    // Empty or still loading: prefer feed on modern /media (grid may return later).
    return 'feed';
  }

  function getMediaFilter() {
    try {
      let f = new URL(location.href).searchParams.get('filter');
      if (f === 'photo' || f === 'video' || f === 'live') return f;
    } catch (e) { /* ignore */ }
    // Bare /media: 2026 redesign opens Photos, older layout opened Videos. Ask the page.
    let tab = document.querySelector('[role="tab"][aria-selected="true"][aria-haspopup="menu"]');
    let label = ((tab && tab.textContent) || '').trim().toLowerCase();
    if (/^photo/.test(label)) return 'photo';
    if (/^video/.test(label)) return 'video';
    if (/^live/.test(label)) return 'live';
    if (/^photos by /i.test(document.title)) return 'photo';
    if (/^videos by /i.test(document.title)) return 'video';
    if (/^(\(\d+\) )?livestreams by /i.test(document.title)) return 'live';
    return 'video';
  }

  function mediaFilterUrl(user, filter) {
    let base = '/' + user + '/media';
    if (filter === 'photo') return base + '?filter=photo';
    if (filter === 'video') return base + '?filter=video';
    return base;
  }

  function mediaFilterMatches(filter) {
    let current = getMediaFilter();
    if (filter === 'photo') return current === 'photo';
    // video or default bare URL
    return current === 'video';
  }

  return {
    // Runs at document-start: hide CSS goes in before X paints anything (no flash on refresh).
    earlyHide: function () {
      applyHideUI();
      applyBarUI();
      // Settings link must wait for X's nav; watch from the start instead of after init's async setup.
      let pending = false;
      new MutationObserver(() => {
        if (pending) return;
        pending = true;
        requestAnimationFrame(() => { pending = false; ensureSettingsLink(); });
      }).observe(document.documentElement, {childList: true, subtree: true});
      try {
        GM_addValueChangeListener('hide_ui', () => applyHideUI());
        GM_addValueChangeListener('compact_bar', () => applyBarUI());
      } catch (e) { /* ignore */ }
    },
    init: async function () {
      await this.downloader.refreshLimits();
      lang = this.language.en;
      TabSync.init();
      GM_registerMenuCommand(lang.settings, this.settings);
      host = location.hostname;
      is_tweetdeck = host.indexOf('tweetdeck') >= 0;
      let obsolete = this.storage_obsolete();
      if (obsolete.length) {
        await this.storage(obsolete);
        this.storage_obsolete(true);
      }
      history = await this.storage();
      syncHistorySet();
      show_sensitive = GM_getValue('show_sensitive', false);
      document.head.insertAdjacentHTML('beforeend', '<style>' + this.css + (show_sensitive ? this.css_ss : '') + '</style>');
      applyHideUI();
      let self = this;
      let observer = new MutationObserver(ms => {
        ms.forEach(m => m.addedNodes.forEach(node => {
          if (!node || node.nodeType !== 1) return;
          detectPending.push(node);
        }));
        if (!detectScheduled) {
          detectScheduled = true;
          requestAnimationFrame(() => {
            detectScheduled = false;
            let nodes = detectPending;
            detectPending = [];
            nodes.forEach(node => self.detect(node));
            self.bulk.ensureBar();
            ensureSettingsLink();
          });
        }
      });
      observer.observe(document.body, {childList: true, subtree: true});
      // Posts already in the served HTML fire no mutation, and hydration can silently drop buttons.
      [0, 1000, 3000].forEach(ms => setTimeout(() => self.detect(document.body), ms));
      this.bulk.ensureBar();
      GM_registerMenuCommand(lang.bulk.menu, () => this.bulk.toggleFromMenu());
    },
    detect: function(node) {
      if (!node || node.nodeType !== 1) return;
      let articles = new Set();
      if (node.tagName === 'ARTICLE') articles.add(node);
      else {
        let up = node.closest('article');
        if (up) articles.add(up);
      }
      node.querySelectorAll('article').forEach(a => articles.add(a));
      articles.forEach(a => this.addButtonTo(a));
      let quotes = new Set(node.querySelectorAll(QUOTE_SEL));
      let quoteUp = node.closest(QUOTE_SEL);
      if (quoteUp) quotes.add(quoteUp);
      quotes.forEach(q => this.addButtonToQuote(q));
      let listitems = [];
      if (node.matches(GRID_ITEM_SEL)) {
        listitems.push(node);
      } else {
        let closest = node.closest(GRID_ITEM_SEL);
        if (closest) listitems.push(closest);
      }
      node.querySelectorAll(GRID_ITEM_SEL).forEach(li => {
        if (listitems.indexOf(li) < 0) listitems.push(li);
      });
      if (listitems.length) this.addButtonToMedia(listitems);
    },
    // Quoted post with media: its own button, keyed to the ORIGINAL post's id, so the file name,
    // history and "Saved" state all belong to the original author rather than whoever quoted it.
    addButtonToQuote: function (frame) {
      let link = frame.querySelector('a[href*="/status/"]');
      let href = frame.getAttribute('data-href') || (link && link.getAttribute('href')) || '';
      let m = href.match(/([A-Za-z0-9_]+)\/status\/(\d+)/);
      let old = frame.querySelector('.tmd-quote');
      if (old && m && old.dataset.statusId === m[2]) return;
      if (old) frame.querySelectorAll('.tmd-down').forEach(b => b.remove());
      if (!m) return;
      if (!frame.querySelector('a[href*="/photo/"], video, [role="group"][aria-label="Video"], img[src*="pbs.twimg.com/media/"], ' +
        'img[src*="video_thumb"], [data-testid="tweetPhoto"], [data-testid="videoPlayer"], a[href*="/i/broadcasts/"]')) return;
      let status_id = m[2];
      let is_exist = historyHas(status_id);
      let btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tmd-down tmd-quote';
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' + this.svg + '</svg>';
      btn.dataset.statusId = status_id;
      btn.dataset.user = '@' + m[1];
      btn.setAttribute('aria-label', lang.download + ' @' + m[1]);
      this.status(btn, is_exist ? 'completed' : 'download', is_exist ? lang.completed : lang.download);
      btn.onclick = e => {
        e.preventDefault();
        e.stopPropagation();
        this.click(btn, status_id, is_exist);
      };
      // The quote box is itself a link; Enter/Space on the button must not open it.
      btn.onkeydown = e => e.stopPropagation();
      frame.appendChild(btn);
      this.addImageButtons(Array.from(frame.querySelectorAll('a[href*="/status/' + status_id + '/photo/"]')), status_id, is_exist);
    },
    addImageButtons: function (imgs, status_id, is_exist) {
      if (imgs.length < 2) return;
      imgs.forEach(img => {
        let index = img.href.split('/status/').pop().split('/').pop();
        let btn_img = document.createElement('div');
        btn_img.innerHTML = overlayButtonHtml(this.svg);
        btn_img.classList.add('tmd-down', 'tmd-img');
        btn_img.dataset.statusId = status_id;
        this.status(btn_img, 'download');
        img.parentNode.appendChild(btn_img);
        btn_img.onclick = e => {
          e.preventDefault();
          e.stopPropagation();
          this.click(btn_img, status_id, is_exist, index);
        };
      });
    },
    addButtonTo: function (article) {
      if (article.dataset.detected === 'skip') return;
      if (article.dataset.detected) {
        if (Array.from(article.querySelectorAll('.tmd-down:not(.tmd-img)')).some(b => !inQuote(b, article))) return;
        // X rebuilt the action bar (page hydration) and dropped our button: put it back, a few times at most.
        let tries = Number(article.dataset.tmdRetries || 0);
        if (tries >= 5) return;
        article.dataset.tmdRetries = String(tries + 1);
        article.querySelectorAll('.tmd-img').forEach(b => { if (!inQuote(b, article)) b.remove(); });
      }
      let lightbox = location.pathname.match(/\/status\/(\d+)\/(photo|video)\/(\d+)/);
      let pathStatus = location.pathname.match(/\/status\/(\d+)/);
      let inLightboxDialog = !!(lightbox && article.closest('[role="dialog"], [aria-modal="true"]'));
      let media_selector = [
        'a[href*="/photo/1"]',
        'div[role="progressbar"]',
        'button[data-testid="playButton"]',
        'a[href="/settings/content_you_see"]', //hidden content
        'div.media-image-container', // for tweetdeck
        'div.media-preview-container', // for tweetdeck
        'div[aria-labelledby]>div:first-child>div[role="button"][tabindex="0"]', //for audio (experimental)
        '[data-testid="tweetPhoto"]',
        '[data-testid="videoPlayer"]',
        '[data-testid="videoComponent"]',
        'video', // 2026 redesign
        'div[role="group"][aria-label="Video"]',
        'img[src*="pbs.twimg.com/media/"]',
        'img[src*="video_thumb"]',
        'a[href*="/i/broadcasts/"]' // old livestream posts: just a link, no embedded player
      ];
      // Ignore media that only lives inside a quoted tweet (deleted quote, etc.).
      let mediaNodes = article.querySelectorAll(media_selector.join(','));
      let media = null;
      for (let i = 0; i < mediaNodes.length; i++) {
        if (!inQuote(mediaNodes[i], article)) {
          media = mediaNodes[i];
          break;
        }
      }
      let status_id = statusIdFromArticle(article);
      // On /status/{id} (and lightbox), never use a nested quote's id for the focused tweet.
      if (pathStatus) {
        if (inLightboxDialog) {
          if (status_id && status_id !== pathStatus[1]) {
            article.dataset.detected = 'skip';
            return;
          }
          status_id = pathStatus[1];
        } else if (status_id === pathStatus[1] || !status_id) {
          status_id = pathStatus[1];
        }
      }
      let btn_group = findActionBar(article);
      // Photo/video lightbox: player is often outside the article; actions/share still live here.
      if (!media && lightbox && status_id === lightbox[1]) {
        media = btn_group || article.querySelector('div[role="group"]');
      }
      if (!media) {
        // Lightbox side panel may mount before actions exist; retry on later mutations.
        if (inLightboxDialog) return;
        // Don't lock the post out: the redesign can mount media after the article/action bar,
        // and later mutations inside the article re-run this check.
        return;
      }
      if (!status_id) status_id = pathStatus && pathStatus[1];
      if (!status_id) {
        if (inLightboxDialog) return;
        article.dataset.detected = 'skip';
        return;
      }
      if (!btn_group) {
        if (inLightboxDialog) return;
        return;
      }
      let btn_share = btn_group.querySelector('[data-engagement-action="share"]');
      let btn_down;
      if (btn_share) {
        // 2026 redesign: clone the share <button> itself and strip its menu wiring.
        btn_down = btn_share.cloneNode(true);
        ['data-engagement-action', 'aria-haspopup', 'aria-expanded', 'data-slot', 'aria-controls', 'id', 'data-base-ui-tooltip-trigger'].forEach(a => btn_down.removeAttribute(a));
        btn_down.setAttribute('aria-label', lang.download);
        btn_down.style.cursor = 'pointer';
      } else {
        btn_share = Array.from(btn_group.querySelectorAll(':scope>div>div, li.tweet-action-item>a, li.tweet-detail-action-item>a')).pop();
        if (!btn_share) return;
        btn_share = btn_share.parentNode;
        btn_down = btn_share.cloneNode(true);
        btn_down.querySelectorAll('button').forEach(b => {
          b.setAttribute('aria-label', lang.download);
          ['aria-haspopup', 'aria-expanded', 'data-testid'].forEach(a => b.removeAttribute(a));
        });
      }
      let btn_el = btn_down.querySelector('button');
      if (btn_el) btn_el.removeAttribute('disabled');
        if (is_tweetdeck) {
          btn_down.firstElementChild.innerHTML = '<svg viewBox="0 0 24 24" style="width: 18px; height: 18px;">' + this.svg + '</svg>';
          btn_down.firstElementChild.removeAttribute('rel');
        btn_down.classList.replace('pull-left', 'pull-right');
        } else {
        let svg = btn_down.querySelector('svg');
        if (svg) svg.innerHTML = this.svg;
        }
      let is_exist = historyHas(status_id);
        this.status(btn_down, 'tmd-down');
        this.status(btn_down, is_exist ? 'completed' : 'download', is_exist ? lang.completed : lang.download);
      btn_down.dataset.statusId = status_id;
      btn_share.parentNode.insertBefore(btn_down, btn_share.nextSibling);
      btn_down.onclick = e => {
        // Redesigned posts are clickable containers; don't let the click open the tweet.
        e.preventDefault();
        e.stopPropagation();
        this.click(btn_down, status_id, is_exist);
      };
      article.dataset.detected = 'true';
        if (show_sensitive) {
          let btn_show = article.querySelector('div[aria-labelledby] div[role="button"][tabindex="0"]:not([data-testid]) > div[dir] > span > span');
          if (btn_show) btn_show.click();
      }
      // Own photos only: a quoted picture must never be paired with this post's id.
      let imgs = Array.from(article.querySelectorAll('a[href*="/photo/"]')).filter(a => !inQuote(a, article));
      this.addImageButtons(imgs, status_id, is_exist);
    },
    addButtonToMedia: function(listitems) {
      listitems.forEach(li => {
        try {
        if (li.dataset.detected) return;
          // div[role=listitem] is generic in the redesign; only media-grid cells, never lists inside a tweet.
          if (li.closest('article')) return;
          let status_link = li.querySelector('a[href*="/status/"]');
          if (!status_link) return;
          let status_id = statusIdFromHref(status_link.href);
          if (!status_id) return;
          let is_exist = historyHas(status_id);
        let btn_down = document.createElement('div');
          btn_down.innerHTML = overlayButtonHtml(this.svg);
        btn_down.classList.add('tmd-down', 'tmd-media');
          btn_down.dataset.statusId = status_id;
        this.status(btn_down, is_exist ? 'completed' : 'download', is_exist ? lang.completed : lang.download);
          if (getComputedStyle(li).position === 'static') li.style.position = 'relative';
        li.appendChild(btn_down);
          btn_down.onclick = e => {
            e.preventDefault();
            e.stopPropagation();
            this.click(btn_down, status_id, is_exist);
          };
          li.dataset.detected = 'true';
        } catch (e) {
          console.warn('[TMD] addButtonToMedia', e);
        }
      });
    },
    refreshStatusButtons: function (status_id) {
      if (!status_id) return;
      let title = lang.completed;
      document.querySelectorAll('.tmd-down[data-status-id="' + status_id + '"]').forEach(btn => {
        this.status(btn, 'completed', title);
      });
      // Fallback for buttons created before data-status-id existed / edge cases.
      let sel = 'a[href*="/status/' + status_id + '"]';
      document.querySelectorAll('li[role="listitem"] ' + sel + ', div[role="listitem"] ' + sel).forEach(a => {
        let li = a.closest(GRID_ITEM_SEL);
        let btn = li && li.querySelector('.tmd-down');
        if (btn) {
          btn.dataset.statusId = status_id;
          this.status(btn, 'completed', title);
        }
      });
    },
    markDownloaded: async function (status_id) {
      let save_history = await GM_getValue('save_history', true);
      if (save_history && !historyHas(status_id)) {
        historyAdd(status_id);
        await this.storage(status_id);
      }
      this.refreshStatusButtons(status_id);
    },
    buildMediaFiles: function (medias, info, out, index) {
      if (index) medias = [medias[index - 1]].filter(Boolean);
      if (!medias.length) throw new Error('MEDIA_NOT_FOUND');
      let files = [];
      medias.forEach((media, i) => {
        let variants = media.video_info && media.video_info.variants;
        let video = variants && variants.filter(n => n.content_type === 'video/mp4').sort((a, b) => b.bitrate - a.bitrate)[0];
        let url = media.type === 'photo' ? media.media_url_https + ':orig' : video && video.url;
        if (!url) return;
        let file = url.split('/').pop().split(/[:?]/).shift();
        let fileInfo = Object.assign({}, info, {
          url: url,
          file: file,
          'file-name': file.split('.').shift(),
          'file-ext': file.split('.').pop(),
          'file-type': String(media.type || 'video').replace('animated_', '')
        });
        let name = (out.replace(/\.?{file-ext}/, '') + ((medias.length > 1 || index) && !out.match('{file-name}') ? '-' + (index ? index - 1 : i) : '') + '.{file-ext}').replace(/{([^{}:]+)(:[^{}]+)?}/g, (match, key) => fileInfo[key]);
        files.push({url: url, name: name});
      });
      if (!files.length) throw new Error('MEDIA_NOT_FOUND');
      return files;
    },
    // Live broadcasts are a link card (or, on old posts, just a link), not attached media.
    // Returns {key, id, name, width, height} or null.
    broadcastFromPost: async function (card, tweet, info, out, authorId) {
      let legacy = card && card.legacy;
      let list = legacy && /(^|:)broadcast$/.test(legacy.name || '') && Array.isArray(legacy.binding_values) ? legacy.binding_values : [];
      const val = key => {
        let b = list.find(x => x && x.key === key);
        return b && b.value && b.value.string_value || '';
      };
      let id = val('broadcast_id') || broadcastIdFromUrls(tweet);
      let key = val('broadcast_media_key');
      if (!id && !key) return null;
      let width = Number(val('broadcast_width')) || 0, height = Number(val('broadcast_height')) || 0;
      let ownerId = val('broadcaster_twitter_id'), owner = val('broadcaster_username'), ownerName = val('broadcaster_display_name');
      if (id && (!key || !ownerId)) {
        try {
          let b = await this.fetchBroadcastInfo(id);
          key = key || b.media_key || '';
          ownerId = b.twitter_user_id || ownerId;
          owner = b.twitter_username || owner;
          ownerName = b.user_display_name || ownerName;
          width = width || Number(b.width) || 0;
          height = height || Number(b.height) || 0;
        } catch (e) {
          console.warn('[TMD] broadcast info', id, e);
        }
      }
      // A post can link to someone else's stream: name the file after whoever streamed it. Compare account ids,
      // not names: X keeps the handle from the day of the stream, which may since have changed.
      if (owner && ownerId && authorId && String(ownerId) !== String(authorId)) {
        info = Object.assign({}, info, {'user-id': owner, 'user-name': sanitize(ownerName || owner)});
      }
      let fake = 'https://pscp.tv/' + (id || info['status-id']) + '.mp4';
      let file = this.buildMediaFiles([{type: 'video', video_info: {variants: [{content_type: 'video/mp4', url: fake, bitrate: 1}]}}], info, out)[0];
      return {key: key, id: id, name: file.name, width: width, height: height};
    },
    apiHeaders: function () {
      return {
        authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
        'x-twitter-active-user': 'yes',
        'x-twitter-auth-type': 'OAuth2Session',
        'x-csrf-token': this.getCookie('ct0')
      };
    },
    // Details of one broadcast (X ignores lists of ids here): {media_key, twitter_user_id, available_for_replay, ...}
    fetchBroadcastInfo: async function (id) {
      let r = await fetch(`https://${host}/i/api/1.1/broadcasts/show.json?ids=${encodeURIComponent(id)}`, {headers: this.apiHeaders()});
      if (!r.ok) throw new Error('HTTP_' + r.status);
      return (((await r.json()) || {}).broadcasts || {})[id] || {};
    },
    searchPage: async function (query, cursor) {
      const names = ['rweb_video_screen_enabled', 'rweb_cashtags_enabled', 'responsive_web_jetfuel_supplementary_frame_enabled',
        'profile_label_improvements_pcf_label_in_post_enabled', 'responsive_web_profile_redirect_enabled', 'rweb_tipjar_consumption_enabled',
        'verified_phone_label_enabled', 'creator_subscriptions_tweet_preview_api_enabled', 'responsive_web_graphql_timeline_navigation_enabled',
        'premium_content_api_read_enabled', 'communities_web_enable_tweet_community_results_fetch', 'c9s_tweet_anatomy_moderator_badge_enabled',
        'articles_preview_enabled', 'responsive_web_edit_tweet_api_enabled', 'view_counts_everywhere_api_enabled',
        'longform_notetweets_consumption_enabled', 'freedom_of_speech_not_reach_fetch_enabled', 'standardized_nudges_misinfo'];
      let features = {};
      names.forEach(n => { features[n] = true; });
      let variables = {rawQuery: query, count: 20, querySource: 'typed_query', product: 'Latest'};
      if (cursor) variables.cursor = cursor;
      const ask = id => fetch(`https://${host}/i/api/graphql/${id}/SearchTimeline`, {
        method: 'POST',
        headers: Object.assign({'content-type': 'application/json'}, this.apiHeaders()),
        body: JSON.stringify({variables: variables, features: features, queryId: id})
      });
      let r = await ask(await GM_getValue('search_query_id', 'sWZ1gDRWJeyq091NSuyu8A'));
      if (r.status === 404 || r.status === 400) {
        // X renames this endpoint now and then; its current id is in the page's own scripts.
        let srcs = Array.from(document.querySelectorAll('script[src*="abs.twimg.com"]')).map(x => x.src);
        for (let i = 0; i < srcs.length; i++) {
          let text = await fetch(srcs[i]).then(x => x.text()).catch(() => '');
          let m = text.match(/queryId:"([\w-]+)",operationName:"SearchTimeline"/);
          if (!m) continue;
          r = await ask(m[1]);
          if (r.ok) await GM_setValue('search_query_id', m[1]);
          break;
        }
      }
      if (!r.ok) throw new Error('HTTP_' + r.status);
      return await r.json();
    },
    // Lists an account's livestreams through search (same posts as Media > Livestreams).
    // Returns the post ids whose broadcast belongs to this account and can be replayed.
    listBroadcasts: async function (user, shouldStop) {
      let found = new Map(); // post id -> {bid, author}
      let cursor = null;
      for (let page = 0; page < 50 && !(shouldStop && shouldStop()); page++) {
        if (page) await humanPause(400, 900);
        let json = await this.searchPage('from:' + user + ' url:"i/broadcasts"', cursor);
        let before = found.size, next = null;
        const walk = o => {
          if (!o || typeof o !== 'object') return;
          if (o.cursorType === 'Bottom' && o.value) next = o.value;
          if (o.rest_id && o.legacy && o.legacy.created_at && o.legacy.full_text !== undefined) {
            let bid = broadcastIdFromUrls(o.legacy);
            if (bid) found.set(o.rest_id, {bid: bid, author: o.legacy.user_id_str});
          }
          Object.keys(o).forEach(k => walk(o[k]));
        };
        walk(json);
        if (found.size === before || !next || next === cursor) break;
        cursor = next;
      }
      let used = new Set(), keep = [];
      for (let [post, item] of found) {
        if (shouldStop && shouldStop()) break;
        if (used.has(item.bid)) continue; // same broadcast posted twice
        used.add(item.bid);
        let b = await this.fetchBroadcastInfo(item.bid).catch(() => ({})); // unknown: keep it and let the download decide
        if (b.twitter_user_id && item.author && String(b.twitter_user_id) !== String(item.author)) continue;
        if (b.available_for_replay === false) continue;
        keep.push(post);
      }
      return keep;
    },
    fetchStream: async function (url, as) {
      let last;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt) await sleep(1000 * Math.pow(2, attempt - 1));
        let ctrl = new AbortController();
        let cancel = bgTimeout(() => ctrl.abort(), 60000);
        try {
          let r = await fetch(url, {signal: ctrl.signal, credentials: 'omit'});
          if (!r.ok) throw new Error('HTTP_' + r.status);
          return as === 'text' ? await r.text() : new Uint8Array(await r.arrayBuffer());
        } catch (e) {
          last = e;
          if (/HTTP_40[134]/.test(e && e.message)) break;
        } finally {
          cancel();
        }
      }
      // Blocked or failing in the page: one try through the userscript manager.
      try {
        let buf = new Uint8Array(await this.fetchBuffer(url));
        return as === 'text' ? new TextDecoder().decode(buf) : buf;
      } catch (e) {
        throw last || e;
      }
    },
    downloadBroadcast: async function (info, onProgress, shouldStop) {
      let key = info.key, width = info.width, height = info.height;
      if (!key) {
        let b = await this.fetchBroadcastInfo(info.id);
        if (!b.media_key) throw new Error('This broadcast has no replay available');
        key = b.media_key;
        width = Number(b.width) || 0;
        height = Number(b.height) || 0;
      }
      let r = await fetch(`https://${host}/i/api/1.1/live_video_stream/status/${encodeURIComponent(key)}?client=web&use_syndication_guest_id=false&cookie_set_host=${host}`, {headers: this.apiHeaders()});
      let source = r.ok ? ((await r.json()) || {}).source : null;
      let url = source && (source.noRedirectPlaybackUrl || source.location);
      if (!url) throw new Error('This broadcast has no replay available');
      const lines = t => t.split('\n').map(l => l.trim()).filter(Boolean);
      let list = lines(await this.fetchStream(url, 'text'));
      let best = -1, pick = null;
      list.forEach((l, i) => {
        if (!l.startsWith('#EXT-X-STREAM-INF')) return;
        let bw = Number((l.match(/[:,]BANDWIDTH=(\d+)/) || [])[1] || 0);
        let next = list.slice(i + 1).find(x => x[0] !== '#');
        if (!next || bw <= best) return;
        best = bw;
        let size = l.match(/RESOLUTION=(\d+)x(\d+)/);
        pick = {url: new URL(next, url).href, w: size && Number(size[1]), h: size && Number(size[2])};
      });
      if (pick) {
        url = pick.url;
        if (pick.w) { width = pick.w; height = pick.h; }
        list = lines(await this.fetchStream(url, 'text'));
      }
      if (list.indexOf('#EXT-X-ENDLIST') < 0) throw new Error('Still live: try again when the broadcast has ended');
      if (list.some(l => /^#EXT-X-(MAP|BYTERANGE)/.test(l) || (/^#EXT-X-KEY/.test(l) && !/METHOD=NONE/.test(l)))) throw new Error('UNSUPPORTED_STREAM');
      let segs = list.filter(l => l[0] !== '#').map(l => new URL(l, url).href);
      if (!segs.length) throw new Error('This broadcast has no replay available');

      let mux = createTsRemuxer(width || 720, height || 1280);
      let parts = [], ready = new Map(), next = 0, written = 0, failed = false;
      acquireBgKeepAlive();
      try {
        // Six at a time, joined strictly in order. Any missing chunk fails the whole download.
        const worker = async () => {
          while (next < segs.length && !failed) {
            let i = next++;
            try {
              if (shouldStop && shouldStop()) throw new Error('ABORTED');
              ready.set(i, await this.fetchStream(segs[i], 'bytes'));
              while (ready.has(written)) {
                let data = ready.get(written);
                ready.delete(written);
                written += 1;
                parts.push(new Blob([mux.push(data)]));
              }
            } catch (e) {
              failed = true;
              throw e;
            }
            if (onProgress) onProgress(Math.floor(written * 100 / segs.length));
          }
        };
        await Promise.all([1, 2, 3, 4, 5, 6].map(worker));
        let end = mux.finish();
        await this.saveBlob(new Blob([end.head].concat(parts, [end.tail]), {type: 'video/mp4'}), info.name, 15 * 60 * 1000);
      } finally {
        releaseBgKeepAlive();
      }
    },
    resolveFromGraphql: async function (status_id, index, out) {
      let json = await this.fetchJson(status_id);
      if (!json || !json.legacy || !json.core || !json.core.user_results || !json.core.user_results.result || !json.core.user_results.result.legacy) {
        throw new Error('TWEET_UNAVAILABLE');
      }
      let tweet = json.legacy;
      let user = json.core.user_results.result.legacy;
      let datetime = out.match(/{date-time(-local)?:[^{}]+}/) ? out.match(/{date-time(?:-local)?:([^{}]+)}/)[1].replace(/[\\/|<>*?:"]/g, v => INVALID_CHARS[v] || '') : 'YYYYMMDD-hhmmss';
      let info = {};
      info['status-id'] = status_id;
      info['user-name'] = sanitize(user.name);
      info['user-id'] = user.screen_name;
      info['date-time'] = this.formatDate(tweet.created_at, datetime);
      info['date-time-local'] = this.formatDate(tweet.created_at, datetime, true);
      info['full-text'] = sanitize((tweet.full_text || '').split('\n').join(' ').replace(/\s*https:\/\/t\.co\/\w+/g, ''));
      let medias = tweet.extended_entities && tweet.extended_entities.media;
      if (!medias) {
        try {
          let binding = json.card && json.card.legacy && json.card.legacy.binding_values && json.card.legacy.binding_values[0];
          if (binding && binding.value && binding.value.string_value) {
            medias = Object.values(JSON.parse(binding.value.string_value).media_entities);
          }
        } catch (e) {
          medias = null;
        }
      }
      if (!Array.isArray(medias) || medias.length === 0) {
        let err = new Error('MEDIA_NOT_FOUND');
        err.broadcast = await this.broadcastFromPost(json.card, tweet, info, out, tweet.user_id_str || json.core.user_results.result.rest_id);
        throw err;
      }
      let files = this.buildMediaFiles(medias, info, out, index);
      return {status_id: status_id, user_id: user.screen_name, files: files};
    },
    fetchSyndication: async function (status_id) {
      let token = syndicationToken(status_id);
      let url = 'https://cdn.syndication.twimg.com/tweet-result?id=' + encodeURIComponent(status_id) +
        '&lang=en&token=' + encodeURIComponent(token);
      let timeoutMs = await getTimeoutMs();
      return new Promise((resolve, reject) => {
        let settled = false;
        let cancelTimer = bgTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('TWEET_UNAVAILABLE'));
        }, timeoutMs);
        const done = (fn, arg) => {
          if (settled) return;
          settled = true;
          cancelTimer();
          fn(arg);
        };
        GM_xmlhttpRequest({
          method: 'GET',
          url: url,
          // text + manual parse is more reliable than responseType:json across TM/Violentmonkey
          responseType: 'text',
          anonymous: true,
          timeout: timeoutMs,
          onload: r => {
            if (r.status < 200 || r.status >= 300) {
              done(reject, new Error('TWEET_UNAVAILABLE'));
              return;
            }
            let raw = r.responseText != null ? r.responseText : r.response;
            let data = null;
            try { data = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { data = null; }
            if (!data || typeof data !== 'object' || !Object.keys(data).length) {
              done(reject, new Error('TWEET_UNAVAILABLE'));
              return;
            }
            if (data.__typename === 'TweetTombstone' || data.__typename === 'TweetUnavailable') {
              done(reject, new Error('TWEET_UNAVAILABLE'));
              return;
            }
            done(resolve, data);
          },
          onerror: () => done(reject, new Error('TWEET_UNAVAILABLE')),
          ontimeout: () => done(reject, new Error('TWEET_UNAVAILABLE'))
        });
      });
    },
    resolveFromSyndication: async function (status_id, index, out) {
      let data = await this.fetchSyndication(status_id);
      let user = data.user || {};
      let datetime = out.match(/{date-time(-local)?:[^{}]+}/) ? out.match(/{date-time(?:-local)?:([^{}]+)}/)[1].replace(/[\\/|<>*?:"]/g, v => INVALID_CHARS[v] || '') : 'YYYYMMDD-hhmmss';
      let created = data.created_at || new Date().toISOString();
      let info = {};
      info['status-id'] = status_id;
      info['user-name'] = sanitize(user.name || 'unknown');
      info['user-id'] = user.screen_name || 'unknown';
      info['date-time'] = this.formatDate(created, datetime);
      info['date-time-local'] = this.formatDate(created, datetime, true);
      info['full-text'] = sanitize(String(data.text || '').split('\n').join(' ').replace(/\s*https:\/\/t\.co\/\w+/g, ''));
      let medias = Array.isArray(data.mediaDetails) ? data.mediaDetails.slice() : [];
      if (!medias.length && data.video && Array.isArray(data.video.variants)) {
        let variants = data.video.variants.map(v => ({
          content_type: v.type || v.content_type,
          url: v.src || v.url,
          bitrate: v.bitrate
        }));
        medias = [{type: 'video', video_info: {variants: variants}}];
      }
      if (!medias.length && Array.isArray(data.photos) && data.photos.length) {
        medias = data.photos.map(p => ({
          type: 'photo',
          media_url_https: p.url || p.media_url_https
        }));
      }
      if (!medias.length) throw new Error('MEDIA_NOT_FOUND');
      let files = this.buildMediaFiles(medias, info, out, index);
      return {status_id: status_id, user_id: info['user-id'], files: files};
    },
    collectPageMediaUrls: function (status_id) {
      let found = new Set();
      let re = /https?:\/\/video\.twimg\.com\/[^"'\\\s>]+\.mp4[^"'\\\s>]*/gi;
      let push = (u) => {
        if (!u || u.indexOf('blob:') === 0) return;
        let m = String(u).match(re);
        if (m) m.forEach(x => found.add(x.replace(/&amp;/g, '&')));
        else if (/video\.twimg\.com\/.+\.mp4/i.test(u)) found.add(String(u).replace(/&amp;/g, '&'));
      };
      try {
        performance.getEntriesByType('resource').forEach(e => push(e.name));
      } catch (e) {}
      document.querySelectorAll('video source[src], video[src], a[href*="video.twimg.com"]').forEach(el => {
        push(el.src || el.href || el.getAttribute('src') || el.getAttribute('href'));
      });
      // X often leaves media metadata in script/JSON blobs even when GraphQL tombstones the tweet.
      document.querySelectorAll('script').forEach(s => {
        let t = s.textContent || '';
        if (t.indexOf('video.twimg.com') < 0) return;
        let m;
        re.lastIndex = 0;
        while ((m = re.exec(t))) found.add(m[0].replace(/&amp;/g, '&'));
      });
      return Array.from(found);
    },
    resolveFromPage: async function (status_id, index, out) {
      // This guesses from whatever is on the page, so only trust it for the page's own post. For feed or
      // quoted posts it could save someone else's video under the wrong name.
      let own = location.pathname.match(/\/status\/(\d+)/);
      if (!own || own[1] !== status_id) throw new Error('TWEET_UNAVAILABLE');
      let urls = this.collectPageMediaUrls(status_id);
      if (!urls.length) throw new Error('TWEET_UNAVAILABLE');
      // Prefer higher-res variants when path includes size hints (…/avc1/WxH/…).
      urls.sort((a, b) => {
        let sa = (a.match(/\/(\d+)x(\d+)\//) || [0, 0, 0]).slice(1).reduce((n, v) => n * Number(v), 1);
        let sb = (b.match(/\/(\d+)x(\d+)\//) || [0, 0, 0]).slice(1).reduce((n, v) => n * Number(v), 1);
        return sb - sa;
      });
      let best = urls[0];
      let pathUser = (location.pathname.match(/^\/([^/]+)\//) || [])[1] || 'unknown';
      let datetime = out.match(/{date-time(-local)?:[^{}]+}/) ? out.match(/{date-time(?:-local)?:([^{}]+)}/)[1].replace(/[\\/|<>*?:"]/g, v => INVALID_CHARS[v] || '') : 'YYYYMMDD-hhmmss';
      let now = new Date().toISOString();
      let info = {
        'status-id': status_id,
        'user-name': sanitize(pathUser),
        'user-id': pathUser,
        'date-time': this.formatDate(now, datetime),
        'date-time-local': this.formatDate(now, datetime, true),
        'full-text': ''
      };
      let medias = [{type: 'video', video_info: {variants: [{content_type: 'video/mp4', url: best, bitrate: 1}]}}];
      let files = this.buildMediaFiles(medias, info, out, index);
      return {status_id: status_id, user_id: pathUser, files: files};
    },
    resolveTweetMedia: async function (status_id, index) {
      let out = (await GM_getValue('filename', filename)).split('\n').join('');
      try {
        return await this.resolveFromGraphql(status_id, index, out);
      } catch (e1) {
        // A live broadcast has no media file; the other lookups could only guess wrong.
        if (e1 && e1.broadcast) throw e1;
        console.warn('[TMD] graphql resolve failed, trying syndication', status_id, e1 && e1.message);
        try {
          return await this.resolveFromSyndication(status_id, index, out);
        } catch (e2) {
          console.warn('[TMD] syndication resolve failed, trying page media', status_id, e2 && e2.message);
          return await this.resolveFromPage(status_id, index, out);
        }
      }
    },
    click: async function (btn, status_id, is_exist, index) {
      if (btn.classList.contains('loading')) return;
      this.status(btn, 'loading');
      try {
        let resolved;
        try {
          resolved = await this.resolveTweetMedia(status_id, index);
        } catch (e) {
          if (!e || !e.broadcast) throw e;
          await this.downloadBroadcast(e.broadcast, pct => {
            btn.dataset.progress = pct + '%';
            btn.title = 'Downloading broadcast: ' + pct + '%';
          });
          this.status(btn, 'completed', lang.completed);
          if (!is_exist) await this.markDownloaded(status_id);
          return;
        }
        let tasks = resolved.files.length;
        let tasks_result = [];
        resolved.files.forEach((file, i) => {
          this.downloader.add({
            url: file.url,
            name: file.name,
            onload: () => {
              tasks -= 1;
              tasks_result.push(((resolved.files.length > 1 || index) ? (index ? index : i + 1) + ': ' : '') + lang.completed);
              this.status(btn, null, tasks_result.sort().join('\n'));
              if (tasks === 0) {
                this.status(btn, 'completed', lang.completed);
                if (!is_exist) this.markDownloaded(status_id);
              }
            },
            onerror: result => {
              tasks = -1;
              tasks_result.push((resolved.files.length > 1 ? i + 1 + ': ' : '') + (result && result.details && result.details.current || 'ERROR'));
              this.status(btn, 'failed', tasks_result.sort().join('\n'));
            }
          });
        });
      } catch (e) {
        console.warn('[TMD] click', e);
        this.status(btn, 'failed', e && e.message ? e.message : 'ERROR');
      } finally {
        delete btn.dataset.progress;
      }
    },
    status: function (btn, css, title, style) {
      if (css) {
        // Finished under the mouse: keep showing "Saved" until the pointer leaves, not the hover "Again".
        if (css === 'completed' && btn.classList.contains('loading') && btn.matches(':hover')) {
          btn.classList.add('tmd-fresh');
          btn.addEventListener('mouseleave', () => btn.classList.remove('tmd-fresh'), {once: true});
        } else if (css !== 'completed') {
          btn.classList.remove('tmd-fresh');
        }
        btn.classList.remove('download', 'completed', 'loading', 'failed');
        btn.classList.add(css);
      }
      if (css === 'loading' && !title) title = 'Downloading';
      if (title) btn.title = title;
      if (style) btn.style.cssText = style;
    },
    settings: async function () {
      const $element = (parent, tag, style, content, css) => {
        let el = document.createElement(tag);
        if (style) el.style.cssText = style;
        if (typeof content !== 'undefined') {
          if (tag === 'input') {
            if (content === 'checkbox') el.type = content;
            else el.value = content;
          } else if (tag === 'textarea') {
            el.value = content;
          } else el.innerHTML = content;
        }
        if (css) css.split(' ').forEach(c => el.classList.add(c));
        parent.appendChild(el);
        return el;
      };

      const makeSection = (parent, titleText, opts) => {
        opts = opts || {};
        let section = $element(parent, 'div', null, null, 'tmd-settings-section');
        let head = $element(section, 'button', null, null, 'tmd-settings-section-head');
        head.type = 'button';
        let titleEl = $element(head, 'span', null, titleText, 'tmd-settings-section-title');
        let chevron = $element(head, 'span', null, opts.collapsible ? '' : '', 'tmd-settings-section-chevron');
        let body = $element(section, 'div', null, null, 'tmd-settings-section-body');
        if (opts.hint) $element(body, 'div', null, opts.hint, 'tmd-settings-hint');
        if (opts.collapsible) {
          let open = !!opts.open;
          const apply = () => {
            body.style.display = open ? '' : 'none';
            chevron.textContent = open ? '' : '▸';
            head.setAttribute('aria-expanded', open ? 'true' : 'false');
          };
          apply();
          head.onclick = () => {
            open = !open;
            if (opts.persistKey) GM_setValue(opts.persistKey, open);
            apply();
          };
        } else {
          chevron.style.display = 'none';
          head.style.cursor = 'default';
          head.classList.add('tmd-settings-section-head-static');
          head.onclick = e => { e.preventDefault(); };
        }
        return {section: section, body: body, head: head};
      };

      const makeToggleRow = (parent, labelText, checked, title) => {
        let row = $element(parent, 'label', null, null, 'tmd-settings-row');
        $element(row, 'span', null, labelText, 'tmd-settings-label');
        let input = $element(row, 'input', null, 'checkbox', 'tmd-switch');
        input.checked = !!checked;
        if (title) input.title = title;
        return input;
      };

      const makeNumberRow = (parent, labelText, value, min, title) => {
        let row = $element(parent, 'label', null, null, 'tmd-settings-row');
        $element(row, 'span', null, labelText, 'tmd-settings-label');
        let input = $element(row, 'input', null, value, 'tmd-settings-number');
        input.type = 'number';
        input.min = String(min != null ? min : 1);
        if (title) input.title = title;
        return input;
      };

      let wapper = $element(document.body, 'div', null, null, 'tmd-settings-backdrop');
      let wapper_close;
      wapper.onmousedown = e => { wapper_close = e.target === wapper; };
      wapper.onmouseup = e => {
        if (wapper_close && e.target === wapper) wapper.remove();
      };
      let dialog = $element(wapper, 'div', null, null, 'tmd-settings');
      let header = $element(dialog, 'div', null, null, 'tmd-settings-header');
      $element(header, 'h3', null, lang.dialog.title, 'tmd-settings-title');
      let btn_save = $element(header, 'button', null, lang.dialog.save, 'tmd-btn');
      btn_save.type = 'button';

      let tabs = $element(dialog, 'div', null, null, 'tmd-settings-tabs');
      let tab_options = $element(tabs, 'button', null, lang.dialog.tab_options || 'Options', 'tmd-settings-tab');
      tab_options.type = 'button';
      let tab_history = $element(tabs, 'button', null, '', 'tmd-settings-tab');
      tab_history.type = 'button';
      const updateHistoryTabLabel = () => {
        let n = Array.isArray(history) ? history.length : 0;
        tab_history.textContent = (lang.dialog.tab_history || 'History') + ' (' + n + ')';
      };
      updateHistoryTabLabel();

      let page_options = $element(dialog, 'div', null, null, 'tmd-settings-page');
      let page_history = $element(dialog, 'div', null, null, 'tmd-settings-page');
      page_history.style.display = 'none';

      const showPage = (name) => {
        let onOptions = name === 'options';
        page_options.style.display = onOptions ? '' : 'none';
        page_history.style.display = onOptions ? 'none' : '';
        btn_save.style.display = onOptions ? '' : 'none';
        tab_options.classList.toggle('active', onOptions);
        tab_history.classList.toggle('active', !onOptions);
      };
      tab_options.onclick = () => showPage('options');
      tab_history.onclick = () => showPage('history');
      tab_options.classList.add('active');

      // -- Options: General --
      let general = makeSection(page_options, lang.dialog.general_section || 'General');
      let save_history_input = makeToggleRow(general.body, lang.dialog.save_history, await GM_getValue('save_history', true));
      save_history_input.onchange = () => GM_setValue('save_history', save_history_input.checked);
      let show_sensitive_input = makeToggleRow(general.body, lang.dialog.show_sensitive, await GM_getValue('show_sensitive', false));
      show_sensitive_input.onchange = () => {
        show_sensitive = show_sensitive_input.checked;
        GM_setValue('show_sensitive', show_sensitive);
      };
      let cross_tab_input = makeToggleRow(
        general.body,
        lang.dialog.cross_tab_sync,
        await GM_getValue('cross_tab_sync', true),
        lang.dialog.cross_tab_sync_hint || ''
      );
      cross_tab_input.onchange = () => {
        GM_setValue('cross_tab_sync', cross_tab_input.checked);
        TabSync.refresh();
      };

      let compact_bar_input = makeToggleRow(general.body, 'Compact post bar with large download button', GM_getValue('compact_bar', true));
      compact_bar_input.onchange = () => {
        GM_setValue('compact_bar', compact_bar_input.checked);
        applyBarUI();
      };

      // -- Options: Hide X UI (applies instantly, no Save needed) --
      const hideGroups = [
        {group: 'post', title: 'Hide post buttons', key: 'tmd_sec_hide_post'},
        {group: 'left', title: 'Hide left sidebar items', key: 'tmd_sec_hide_left'},
        {group: 'right', title: 'Hide right sidebar', key: 'tmd_sec_hide_right'},
        {group: 'float', title: 'Hide floating buttons', key: 'tmd_sec_hide_float'}
      ];
      for (let g of hideGroups) {
        let sec = makeSection(page_options, g.title, {
          collapsible: true,
          open: await GM_getValue(g.key, false),
          persistKey: g.key
        });
        let cfgNow = getHideUI();
        HIDE_UI.filter(h => h.group === g.group).forEach(h => {
          let input = makeToggleRow(sec.body, h.label, !!cfgNow[h.key]);
          input.onchange = () => {
            let cfg = getHideUI();
            cfg[h.key] = input.checked;
            GM_setValue('hide_ui', cfg);
            applyHideUI();
          };
        });
      }

      // -- Options: Bulk defaults --
      let bulkSec = makeSection(page_options, lang.dialog.bulk_section, {
        hint: lang.dialog.bulk_defaults_hint || 'Defaults for the media-page bulk bar.'
      });
      let bulk_zip_input = makeToggleRow(bulkSec.body, lang.dialog.bulk_zip, await GM_getValue('bulk_zip', true));
      let bulk_chunk_input = makeToggleRow(bulkSec.body, lang.dialog.bulk_zip_chunk, await GM_getValue('bulk_zip_chunk', true));
      let bulk_chunk_row = bulk_chunk_input.closest('.tmd-settings-row');
      let bulk_warn = $element(bulkSec.body, 'div', null, lang.dialog.bulk_zip_unchunked_warn, 'tmd-settings-warn');
      let bulk_files_input = makeNumberRow(bulkSec.body, lang.dialog.bulk_zip_max_files, await getPositiveInt('bulk_zip_max_files', LIMIT_DEFAULTS.bulk_zip_max_files), 1);
      let bulk_files_row = bulk_files_input.closest('.tmd-settings-row');
      let bulk_mb_input = makeNumberRow(bulkSec.body, lang.dialog.bulk_zip_max_mb, await getPositiveInt('bulk_zip_max_mb', LIMIT_DEFAULTS.bulk_zip_max_mb), 1);
      let bulk_mb_row = bulk_mb_input.closest('.tmd-settings-row');
      let bulk_limit_enable_input = makeToggleRow(bulkSec.body, lang.dialog.bulk_scrape_limit_enabled, await GM_getValue('bulk_scrape_limit_enabled', false));
      let bulk_limit_input = makeNumberRow(bulkSec.body, lang.dialog.bulk_scrape_limit, await getPositiveInt('bulk_scrape_limit', LIMIT_DEFAULTS.bulk_scrape_limit), 1);
      let bulk_limit_row = bulk_limit_input.closest('.tmd-settings-row');
      let bulk_redownload_input = makeToggleRow(bulkSec.body, lang.dialog.bulk_redownload, await GM_getValue('bulk_redownload', false));
      let bulk_manual_input = makeToggleRow(bulkSec.body, lang.dialog.bulk_manual_scroll, await GM_getValue('bulk_manual_scroll', false));
      let bulk_stream_input = makeToggleRow(
        bulkSec.body,
        lang.dialog.bulk_stream_download,
        await GM_getValue('bulk_stream_download', true),
        lang.dialog.bulk_stream_download_hint || ''
      );
      let bulk_stream_row = bulk_stream_input.closest('.tmd-settings-row');
      let persist_input = makeToggleRow(
        bulkSec.body,
        lang.dialog.bulk_persist_retry,
        await GM_getValue('bulk_persist_retry', true),
        lang.dialog.bulk_persist_retry_hint || ''
      );

      const syncBulkUi = () => {
        let zipOn = bulk_zip_input.checked;
        bulk_chunk_row.style.display = zipOn ? '' : 'none';
        bulk_files_row.style.display = zipOn && bulk_chunk_input.checked ? '' : 'none';
        bulk_mb_row.style.display = zipOn && bulk_chunk_input.checked ? '' : 'none';
        bulk_warn.style.display = zipOn && !bulk_chunk_input.checked ? '' : 'none';
        bulk_limit_row.style.display = bulk_limit_enable_input.checked ? '' : 'none';
        bulk_stream_row.style.display = zipOn ? 'none' : '';
      };
      bulk_zip_input.onchange = () => { GM_setValue('bulk_zip', bulk_zip_input.checked); syncBulkUi(); };
      bulk_chunk_input.onchange = () => { GM_setValue('bulk_zip_chunk', bulk_chunk_input.checked); syncBulkUi(); };
      bulk_limit_enable_input.onchange = () => { GM_setValue('bulk_scrape_limit_enabled', bulk_limit_enable_input.checked); syncBulkUi(); };
      bulk_redownload_input.onchange = () => GM_setValue('bulk_redownload', bulk_redownload_input.checked);
      bulk_manual_input.onchange = () => GM_setValue('bulk_manual_scroll', bulk_manual_input.checked);
      bulk_stream_input.onchange = () => GM_setValue('bulk_stream_download', bulk_stream_input.checked);
      persist_input.onchange = () => GM_setValue('bulk_persist_retry', persist_input.checked);
      syncBulkUi();

      // -- Options: Speed & retries (collapsed) --
      let advOpen = await GM_getValue('settings_advanced_open', false);
      let speedSec = makeSection(page_options, lang.dialog.limits_section || 'Speed & retries', {
        collapsible: true,
        open: !!advOpen,
        persistKey: 'settings_advanced_open'
      });
      let threads_input = makeNumberRow(speedSec.body, lang.dialog.download_max_threads, await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads), 1);
      let retries_input = makeNumberRow(speedSec.body, lang.dialog.download_max_retries, await getPositiveInt('download_max_retries', LIMIT_DEFAULTS.download_max_retries), 1);
      let throttle_input = makeNumberRow(speedSec.body, lang.dialog.download_throttle_after, await getPositiveInt('download_throttle_after', LIMIT_DEFAULTS.download_throttle_after), 1, lang.dialog.download_throttle_after_hint || '');
      let recover_input = makeNumberRow(speedSec.body, lang.dialog.download_recover_after, await getPositiveInt('download_recover_after', LIMIT_DEFAULTS.download_recover_after), 1, lang.dialog.download_recover_after_hint || '');
      let timeout_input = makeNumberRow(speedSec.body, lang.dialog.download_timeout_sec, await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec), 10, lang.dialog.download_timeout_sec_hint || '');
      let hard_cap_input = makeNumberRow(speedSec.body, lang.dialog.bulk_hard_cap, await getPositiveInt('bulk_hard_cap', LIMIT_DEFAULTS.bulk_hard_cap), 1);
      let zip_conc_input = makeNumberRow(speedSec.body, lang.dialog.zip_fetch_concurrency, await getPositiveInt('zip_fetch_concurrency', LIMIT_DEFAULTS.zip_fetch_concurrency), 1, lang.dialog.zip_fetch_concurrency_hint || '');

      // -- File Name Pattern (unchanged) --
      let filename_div = $element(page_options, 'div', null, null, 'tmd-settings-section');
      let filename_label = $element(filename_div, 'label', null, lang.dialog.pattern, 'tmd-settings-field-label');
      let filename_input = $element(filename_div, 'textarea', null, await GM_getValue('filename', filename), 'tmd-settings-textarea');
      filename_label.setAttribute('for', 'tmd-filename');
      filename_input.id = 'tmd-filename';
      let filename_tags = $element(filename_div, 'div', null, `
<button type="button" class="tmd-tag" title="user name">{user-name}</button>
<button type="button" class="tmd-tag" title="The user name after @ sign.">{user-id}</button>
<button type="button" class="tmd-tag" title="example: 1234567890987654321">{status-id}</button>
<button type="button" class="tmd-tag" title="{date-time} : Posted time in UTC.\n{date-time-local} : Your local time zone.\n\nDefault:\nYYYYMMDD-hhmmss => 20201231-235959\n\nExample of custom:\n{date-time:DD-MMM-YY hh.mm} => 31-DEC-21 23.59">{date-time}</button>
<button type="button" class="tmd-tag" title="Text content in tweet.">{full-text}</button>
<button type="button" class="tmd-tag" title="Type of &#34;video&#34; or &#34;photo&#34; or &#34;gif&#34;.">{file-type}</button>
<button type="button" class="tmd-tag" title="Original filename from URL.">{file-name}</button>
`, 'tmd-settings-tags');
      filename_input.selectionStart = filename_input.value.length;
      filename_tags.querySelectorAll('.tmd-tag').forEach(tag => {
        tag.onclick = () => {
          let ss = filename_input.selectionStart;
          let se = filename_input.selectionEnd;
          filename_input.value = filename_input.value.substring(0, ss) + tag.innerText + filename_input.value.substring(se);
          filename_input.selectionStart = ss + tag.innerText.length;
          filename_input.selectionEnd = ss + tag.innerText.length;
          filename_input.focus();
        };
      });

      btn_save.onclick = async () => {
        await GM_setValue('filename', filename_input.value);
        const savePositive = async (input, key) => {
          let v = parseInt(input.value, 10);
          if (!isNaN(v) && v > 0) await GM_setValue(key, v);
        };
        await savePositive(threads_input, 'download_max_threads');
        await savePositive(retries_input, 'download_max_retries');
        await savePositive(throttle_input, 'download_throttle_after');
        await savePositive(recover_input, 'download_recover_after');
        await savePositive(timeout_input, 'download_timeout_sec');
        await savePositive(hard_cap_input, 'bulk_hard_cap');
        await savePositive(zip_conc_input, 'zip_fetch_concurrency');
        await GM_setValue('bulk_persist_retry', persist_input.checked);
        await GM_setValue('cross_tab_sync', cross_tab_input.checked);
        await savePositive(bulk_files_input, 'bulk_zip_max_files');
        await savePositive(bulk_mb_input, 'bulk_zip_max_mb');
        await GM_setValue('bulk_scrape_limit_enabled', bulk_limit_enable_input.checked);
        await savePositive(bulk_limit_input, 'bulk_scrape_limit');
        await GM_setValue('bulk_manual_scroll', bulk_manual_input.checked);
        await GM_setValue('bulk_stream_download', bulk_stream_input.checked);
        await GM_setValue('bulk_zip', bulk_zip_input.checked);
        await GM_setValue('bulk_zip_chunk', bulk_chunk_input.checked);
        await GM_setValue('bulk_redownload', bulk_redownload_input.checked);
        await GM_setValue('save_history', save_history_input.checked);
        await TabSync.refresh();
        await TMD.downloader.refreshLimits();
        wapper.remove();
      };

      // -- History page --
      const PAGE_SIZE = 50;
      let histFilter = '';
      let histPage = 0;
      let histToolbar = $element(page_history, 'div', null, null, 'tmd-history-toolbar');
      let histSearch = $element(histToolbar, 'input', null, '', 'tmd-history-search');
      histSearch.type = 'search';
      histSearch.placeholder = lang.dialog.history_search || 'Search status ID…';
      let histMeta = $element(histToolbar, 'div', null, '', 'tmd-history-meta');
      let histActions = $element(histToolbar, 'div', null, null, 'tmd-history-actions');
      let btn_export = $element(histActions, 'button', null, lang.dialog.history_export || 'Export', 'tmd-btn-ghost');
      btn_export.type = 'button';
      let btn_import = $element(histActions, 'button', null, lang.dialog.history_import || 'Import', 'tmd-btn-ghost');
      btn_import.type = 'button';
      let btn_replace = $element(histActions, 'button', null, lang.dialog.history_replace || 'Replace all…', 'tmd-btn-ghost');
      btn_replace.type = 'button';
      let btn_clear = $element(histActions, 'button', null, lang.dialog.clear_history.replace(/^\(|\)$/g, '') || 'Clear', 'tmd-btn-ghost');
      btn_clear.type = 'button';
      let importFile = $element(histActions, 'input', null, null, 'tmd-history-file');
      importFile.type = 'file';
      importFile.accept = 'application/json,.json';
      importFile.style.display = 'none';

      let histList = $element(page_history, 'div', null, null, 'tmd-history-list');
      let histPager = $element(page_history, 'div', null, null, 'tmd-history-pager');
      let btn_prev = $element(histPager, 'button', null, lang.dialog.history_prev || 'Prev', 'tmd-btn-ghost');
      btn_prev.type = 'button';
      let histPageLabel = $element(histPager, 'span', null, '', 'tmd-history-page-label');
      let btn_next = $element(histPager, 'button', null, lang.dialog.history_next || 'Next', 'tmd-btn-ghost');
      btn_next.type = 'button';

      const filteredIds = () => {
        let q = histFilter.trim();
        let src = Array.isArray(history) ? history : [];
        // newest first for display
        let idxs = [];
        for (let i = src.length - 1; i >= 0; i--) {
          let id = String(src[i]);
          if (!q || id.indexOf(q) >= 0) idxs.push(i);
        }
        return idxs;
      };

      const renderHistory = () => {
        let idxs = filteredIds();
        let total = idxs.length;
        let pages = Math.max(1, Math.ceil(total / PAGE_SIZE) || 1);
        if (histPage >= pages) histPage = pages - 1;
        if (histPage < 0) histPage = 0;
        let start = histPage * PAGE_SIZE;
        let slice = idxs.slice(start, start + PAGE_SIZE);
        histList.innerHTML = '';
        if (!total) {
          $element(histList, 'div', null, histFilter
            ? (lang.dialog.history_empty_filter || 'No matching IDs.')
            : (lang.dialog.history_empty || 'No download history yet.'), 'tmd-history-empty');
        } else {
          slice.forEach(storageIdx => {
            let id = String(history[storageIdx]);
            let row = $element(histList, 'div', null, null, 'tmd-history-row');
            let idEl = $element(row, 'code', null, id, 'tmd-history-id');
            let open = $element(row, 'a', null, lang.dialog.history_open || 'Open', 'tmd-btn-ghost');
            open.href = 'https://x.com/i/status/' + id;
            open.target = '_blank';
            open.rel = 'noopener noreferrer';
            let remove = $element(row, 'button', null, lang.dialog.history_remove || 'Remove', 'tmd-btn-ghost');
            remove.type = 'button';
            remove.onclick = async () => {
              if (!historyRemove(id)) return;
              await historyPersist();
              document.querySelectorAll('.tmd-down[data-status-id="' + id + '"]').forEach(btn => {
                TMD.status(btn, 'download', lang.download);
              });
              updateHistoryTabLabel();
              renderHistory();
            };
          });
        }
        let from = total ? start + 1 : 0;
        let to = Math.min(start + PAGE_SIZE, total);
        histMeta.textContent = (lang.dialog.history_showing || 'Showing {from}-{to} of {total}')
          .replace('{from}', String(from))
          .replace('{to}', String(to))
          .replace('{total}', String(total));
        histPageLabel.textContent = (lang.dialog.history_page || 'Page {n} / {pages}')
          .replace('{n}', String(histPage + 1))
          .replace('{pages}', String(pages));
        btn_prev.disabled = histPage <= 0;
        btn_next.disabled = histPage >= pages - 1;
        updateHistoryTabLabel();
      };

      histSearch.oninput = () => {
        histFilter = histSearch.value || '';
        histPage = 0;
        renderHistory();
      };
      btn_prev.onclick = () => { histPage -= 1; renderHistory(); };
      btn_next.onclick = () => { histPage += 1; renderHistory(); };

      const parseHistoryPayload = (raw) => {
        let data = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(data)) throw new Error('NOT_ARRAY');
        let out = [];
        for (let i = 0; i < data.length; i++) {
          let v = data[i];
          if (v == null) continue;
          if (typeof v === 'object') throw new Error('BAD_ENTRY');
          let id = String(v).trim();
          if (id) out.push(id);
        }
        return out;
      };

      const applyImport = async (ids, replace) => {
        if (replace) {
          history = [];
          syncHistorySet();
        }
        ids.forEach(id => historyAdd(id));
        await historyPersist();
        histPage = 0;
        renderHistory();
      };

      btn_export.onclick = () => {
        let blob = new Blob([JSON.stringify(Array.isArray(history) ? history : [], null, 2)], {type: 'application/json'});
        let url = URL.createObjectURL(blob);
        let a = document.createElement('a');
        a.href = url;
        a.download = 'tmd-download-history.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      };

      let importMode = 'merge';
      btn_import.onclick = () => { importMode = 'merge'; importFile.value = ''; importFile.click(); };
      btn_replace.onclick = () => {
        if (!confirm(lang.dialog.history_replace_confirm || 'Replace all download history with the imported file? This cannot be undone.')) return;
        importMode = 'replace';
        importFile.value = '';
        importFile.click();
      };
      importFile.onchange = () => {
        let file = importFile.files && importFile.files[0];
        if (!file) return;
        let reader = new FileReader();
        reader.onload = async () => {
          try {
            let ids = parseHistoryPayload(reader.result);
            await applyImport(ids, importMode === 'replace');
          } catch (e) {
            alert(lang.dialog.history_import_error || 'Import failed: file must be a JSON array of status ID strings.');
          }
        };
        reader.readAsText(file);
      };

      btn_clear.onclick = async () => {
        if (!confirm(lang.dialog.clear_confirm)) return;
        history = [];
        await historyPersist();
        histPage = 0;
        renderHistory();
      };

      tab_history.addEventListener('click', () => renderHistory());
      renderHistory();
    },
    fetchJson: async function (status_id) {
      let base_url = `https://${host}/i/api/graphql/2ICDjqPd81tulZcYrtpTuQ/TweetResultByRestId`;
      let variables = {
        tweetId: status_id,
        with_rux_injections: false,
        includePromotedContent: true,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true,
        withV2Timeline: true
      };
      let features = {
        articles_preview_enabled: true,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        communities_web_enable_tweet_community_results_fetch: false,
        creator_subscriptions_quote_tweet_preview_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        longform_notetweets_consumption_enabled: false,
        longform_notetweets_inline_media_enabled: true,
        longform_notetweets_rich_text_read_enabled: false,
        premium_content_api_read_enabled: false,
        profile_label_improvements_pcf_label_in_post_enabled: true,
        responsive_web_edit_tweet_api_enabled: false,
        responsive_web_enhance_cards_enabled: false,
        responsive_web_graphql_exclude_directive_enabled: false,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
        responsive_web_graphql_timeline_navigation_enabled: false,
        responsive_web_grok_analysis_button_from_backend: false,
        responsive_web_grok_analyze_button_fetch_trends_enabled: false,
        responsive_web_grok_analyze_post_followups_enabled: false,
        responsive_web_grok_image_annotation_enabled: false,
        responsive_web_grok_share_attachment_enabled: false,
        responsive_web_grok_show_grok_translated_post: false,
        responsive_web_jetfuel_frame: false,
        responsive_web_media_download_video_enabled: false,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        rweb_tipjar_consumption_enabled: true,
        rweb_video_screen_enabled: false,
        standardized_nudges_misinfo: true,
        tweet_awards_web_tipping_enabled: false,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
        tweetypie_unmention_optimization_enabled: false,
        verified_phone_label_enabled: false,
        view_counts_everywhere_api_enabled: true
      };
      let url = `${base_url}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(features))}`;
      let cookies = this.getCookie();
      let headers = {
        authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': cookies.lang,
        'x-csrf-token': cookies.ct0
      };
      if (cookies.ct0 && cookies.ct0.length === 32) headers['x-guest-token'] = cookies.gt;
      let timeoutMs = await getTimeoutMs();
      let ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let cancelAbort = bgTimeout(() => { if (ctrl) ctrl.abort(); }, timeoutMs);
      let tweet_detail;
      try {
        let fetchPromise = fetch(url, ctrl ? {headers: headers, signal: ctrl.signal} : {headers: headers});
        let result = await Promise.race([
          fetchPromise,
          sleep(timeoutMs).then(() => { throw new Error('TIMEOUT'); })
        ]);
        tweet_detail = await result.json();
      } catch (e) {
        throw new Error('TWEET_UNAVAILABLE');
      } finally {
        cancelAbort();
      }
      let tweet_result = tweet_detail && tweet_detail.data && tweet_detail.data.tweetResult && tweet_detail.data.tweetResult.result;
      if (!tweet_result) throw new Error('TWEET_UNAVAILABLE');
      if (tweet_result.__typename === 'TweetUnavailable' || tweet_result.__typename === 'TweetTombstone') {
        throw new Error('TWEET_UNAVAILABLE');
      }
      let tweet = tweet_result.tweet || tweet_result;
      if (tweet && (tweet.__typename === 'TweetUnavailable' || tweet.__typename === 'TweetTombstone')) {
        throw new Error('TWEET_UNAVAILABLE');
      }
      return tweet;
    },
    getCookie: function (name) {
      let cookies = {};
      document.cookie.split(';').filter(n => n.indexOf('=') > 0).forEach(n => {
        n.replace(/^([^=]+)=(.+)$/, (match, name, value) => {
          cookies[name.trim()] = value.trim();
        });
      });
      return name ? cookies[name] : cookies;
    },
    storage: async function (value) {
      let data = await GM_getValue('download_history', []);
      if (!Array.isArray(data)) data = [];
      let data_length = data.length;
      if (value) {
        if (Array.isArray(value)) data = data.concat(value);
        else if (data.indexOf(value) < 0) data.push(value);
      } else return data;
      if (data.length > data_length) GM_setValue('download_history', data);
    },
    storage_obsolete: function (is_remove) {
      let data = JSON.parse(localStorage.getItem('history') || '[]');
      if (is_remove) localStorage.removeItem('history');
      else return data;
    },
    formatDate: function (i, o, tz) {
      let d = new Date(i);
      if (tz) d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
      let m = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
      let v = {
        YYYY: d.getUTCFullYear().toString(),
        YY: d.getUTCFullYear().toString(),
        MM: d.getUTCMonth() + 1,
        MMM: m[d.getUTCMonth()],
        DD: d.getUTCDate(),
        hh: d.getUTCHours(),
        mm: d.getUTCMinutes(),
        ss: d.getUTCSeconds(),
        h2: d.getUTCHours() % 12,
        ap: d.getUTCHours() < 12 ? 'AM' : 'PM'
      };
      return o.replace(/(YY(YY)?|MMM?|DD|hh|mm|ss|h2|ap)/g, n => ('0' + v[n]).slice(-n.length));
    },
    fetchBuffer: async function (url) {
      let timeoutMs = await getTimeoutMs();
      await TabSync.acquire('fetch');
      try {
        return await new Promise((resolve, reject) => {
          let settled = false;
          let cancelTimer = bgTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('TIMEOUT'));
          }, timeoutMs);
          const done = (fn, arg) => {
            if (settled) return;
            settled = true;
            cancelTimer();
            fn(arg);
          };
          GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            responseType: 'arraybuffer',
            timeout: timeoutMs,
            onload: r => {
              if (r.status >= 200 && r.status < 300) done(resolve, r.response);
              else done(reject, new Error('HTTP_' + r.status));
            },
            onerror: () => done(reject, new Error('NETWORK')),
            ontimeout: () => done(reject, new Error('TIMEOUT'))
          });
        });
      } finally {
        TabSync.release('fetch');
      }
    },
    saveBlob: async function (blob, name, minTimeoutMs) {
      let timeoutMs = Math.max(await getTimeoutMs(), minTimeoutMs || 0);
      await TabSync.acquire('download');
      try {
        return await new Promise((resolve, reject) => {
          let url = URL.createObjectURL(blob);
          let settled = false;
          let cancelTimer = bgTimeout(() => {
            if (settled) return;
            settled = true;
            URL.revokeObjectURL(url);
            reject(new Error('TIMEOUT'));
          }, timeoutMs);
          const finish = (fn, arg) => {
            if (settled) return;
            settled = true;
            cancelTimer();
            URL.revokeObjectURL(url);
            fn(arg);
          };
          acquireBgKeepAlive();
          GM_download({
            url: url,
            name: name,
            onload: () => finish(resolve),
            onerror: result => finish(reject, result || new Error('DOWNLOAD_FAILED')),
            ontimeout: result => finish(reject, result || new Error('TIMEOUT'))
          });
        }).finally(() => {
          releaseBgKeepAlive();
        });
      } finally {
        TabSync.release('download');
      }
    },
    bulk: (function () {
      let bar, fab, statusEl, fabStatusEl, startBtn, stopBtn, hideBtn, optsEl;
      let progressEl, progressFill, moreToggle, morePanel;
      let zipInput, chunkInput, redownloadInput, filesInput, mbInput, limitEnabledInput, limitInput, limitFields, warnEl, chunkFields, manualInput, streamInput, scopeInput, scopeWrap;
      let running = false;
      let abort = false;
      let collapsed = false;
      let lastPath = '';
      let phase = 'idle'; // idle | collect-manual | collect-auto | download
      let manualProceed = false;

      function setStatus(text) {
        let line = text || '';
        if (line) {
          let s = TabSync.summary();
          if (s.enabled && s.peers > 0) {
            let peerLine = (lang.bulk.peers || '+{n} other tab(s)')
              .replace('{n}', String(s.peers));
            if (s.peerBulk > 0) {
              peerLine += ' · ' + (lang.bulk.peers_bulk || '{n} also bulk-downloading')
                .replace('{n}', String(s.peerBulk));
            }
            line += ' | ' + peerLine;
          }
        }
        if (statusEl) statusEl.textContent = line;
        if (fab) {
          let base = lang && lang.bulk ? lang.bulk.show_title : 'Show bulk download panel';
          fab.title = line ? (base + ' - ' + line) : base;
          fab.setAttribute('aria-label', fab.title);
        }
        if (fabStatusEl) {
          fabStatusEl.textContent = line ? '•' : '';
          fabStatusEl.style.display = line && running ? '' : 'none';
        }
      }

      function setProgress(done, total, progPhase) {
        if (!progressEl || !progressFill) return;
        let d = Number(done) || 0;
        let t = Number(total) || 0;
        if (!running || t <= 0) {
          progressEl.style.display = 'none';
          progressEl.setAttribute('aria-hidden', 'true');
          progressEl.removeAttribute('aria-valuenow');
          progressEl.removeAttribute('aria-valuemax');
          progressFill.style.width = '0%';
          progressEl.className = 'tmd-bulk-progress';
          return;
        }
        let pct = Math.max(0, Math.min(100, Math.round((d / t) * 100)));
        progressEl.style.display = '';
        progressEl.setAttribute('aria-hidden', 'false');
        progressEl.setAttribute('role', 'progressbar');
        progressEl.setAttribute('aria-valuemin', '0');
        progressEl.setAttribute('aria-valuenow', String(d));
        progressEl.setAttribute('aria-valuemax', String(t));
        progressFill.style.width = pct + '%';
        progressEl.className = 'tmd-bulk-progress' + (progPhase ? ' tmd-bulk-progress-' + progPhase : '');
      }

      function applyCollapsed() {
        if (!bar) return;
        if (!isMediaPage()) {
          bar.style.display = 'none';
          if (fab) fab.style.display = 'none';
          return;
        }
        if (collapsed) {
          bar.style.display = 'none';
          if (fab) fab.style.display = 'flex';
        } else {
          bar.style.display = '';
          if (fab) fab.style.display = 'none';
        }
      }

      function setCollapsed(value) {
        collapsed = !!value;
        GM_setValue('bulk_bar_collapsed', collapsed);
        applyCollapsed();
      }

      function updateStartLabel(foundCount) {
        if (!startBtn) return;
        if (phase === 'collect-manual') {
          let streaming = !!(streamInput && streamInput.checked && zipInput && !zipInput.checked);
          let tpl = streaming
            ? (lang.bulk.finish_scroll || 'Done scrolling ({n} found)')
            : (lang.bulk.download_found || 'Download {n} found');
          startBtn.textContent = tpl.replace('{n}', String(foundCount != null ? foundCount : 0));
          return;
        }
        if (running) return;
        let manual = !!(manualInput && manualInput.checked);
        startBtn.textContent = manual ? (lang.bulk.watch || 'Watch while I scroll') : lang.bulk.start;
      }

      function setRunning(isRunning, mode) {
        let wasRunning = running;
        running = isRunning;
        phase = isRunning ? (mode || 'download') : 'idle';
        let allowStart = mode === 'collect-manual';
        if (startBtn) startBtn.disabled = isRunning && !allowStart;
        if (stopBtn) stopBtn.disabled = !isRunning;
        if (hideBtn) hideBtn.disabled = false;
        [zipInput, chunkInput, redownloadInput, filesInput, mbInput, limitEnabledInput, limitInput, manualInput, streamInput, scopeInput, moreToggle].forEach(el => {
          if (el) el.disabled = isRunning;
        });
        if (fab) fab.classList.toggle('tmd-bulk-fab-running', isRunning);
        if (isRunning && !wasRunning) acquireBgKeepAlive();
        else if (!isRunning && wasRunning) releaseBgKeepAlive();
        TabSync.setBulk(isRunning, isMediaPage() ? mediaPageUser() : '');
        if (!isRunning) {
          setProgress(0, 0);
          updateStartLabel();
        }
      }

      function syncOptUi() {
        if (!zipInput) return;
        let zipOn = zipInput.checked;
        if (chunkInput) {
          let chunkOpt = chunkInput.closest('.tmd-bulk-opt');
          if (chunkOpt) chunkOpt.style.display = zipOn ? '' : 'none';
        }
        if (chunkFields) chunkFields.style.display = zipOn && chunkInput.checked ? '' : 'none';
        if (warnEl) warnEl.style.display = zipOn && !chunkInput.checked ? '' : 'none';
        if (limitFields) limitFields.style.display = limitEnabledInput && limitEnabledInput.checked ? '' : 'none';
        if (streamInput) {
          let streamOpt = streamInput.closest('.tmd-bulk-opt');
          if (streamOpt) streamOpt.style.display = zipOn ? 'none' : '';
        }
        if (optsEl) {
          let hint = optsEl.querySelector('.tmd-bulk-hint');
          if (hint) {
            let streaming = !zipOn && streamInput && streamInput.checked;
            if (streaming) hint.textContent = lang.bulk.opts_hint_stream || lang.bulk.opts_hint;
            else if (manualInput && manualInput.checked) hint.textContent = lang.bulk.opts_hint_manual || lang.bulk.opts_hint;
            else hint.textContent = lang.bulk.opts_hint;
          }
        }
        if (scopeWrap) {
          scopeWrap.style.display = canSwitchMediaFilter() ? '' : 'none';
        }
        if (!running) updateStartLabel();
      }

      async function loadOptDefaults() {
        if (!zipInput || running) return;
        zipInput.checked = await GM_getValue('bulk_zip', true);
        chunkInput.checked = await GM_getValue('bulk_zip_chunk', true);
        redownloadInput.checked = await GM_getValue('bulk_redownload', false);
        filesInput.value = await getPositiveInt('bulk_zip_max_files', LIMIT_DEFAULTS.bulk_zip_max_files);
        mbInput.value = await getPositiveInt('bulk_zip_max_mb', LIMIT_DEFAULTS.bulk_zip_max_mb);
        limitEnabledInput.checked = await GM_getValue('bulk_scrape_limit_enabled', false);
        limitInput.value = await getPositiveInt('bulk_scrape_limit', LIMIT_DEFAULTS.bulk_scrape_limit);
        if (manualInput) manualInput.checked = await GM_getValue('bulk_manual_scroll', false);
        if (streamInput) streamInput.checked = await GM_getValue('bulk_stream_download', true);
        if (scopeInput) {
          let scope = await GM_getValue('bulk_media_scope', 'both');
          if (['both', 'video', 'photo', 'live'].indexOf(scope) < 0) scope = 'both';
          scopeInput.value = scope;
        }
        syncOptUi();
      }

      function readRunOptions() {
        let maxFiles = parseInt(filesInput && filesInput.value, 10);
        let maxMb = parseInt(mbInput && mbInput.value, 10);
        let limit = parseInt(limitInput && limitInput.value, 10);
        let zip = !!(zipInput && zipInput.checked);
        let scope = scopeInput && scopeInput.value;
        if (['both', 'video', 'photo', 'live'].indexOf(scope) < 0) scope = 'both';
        return {
          zip: zip,
          chunk: !!(chunkInput && chunkInput.checked),
          redownload: !!(redownloadInput && redownloadInput.checked),
          maxFiles: !isNaN(maxFiles) && maxFiles > 0 ? maxFiles : LIMIT_DEFAULTS.bulk_zip_max_files,
          maxMb: !isNaN(maxMb) && maxMb > 0 ? maxMb : LIMIT_DEFAULTS.bulk_zip_max_mb,
          limitEnabled: !!(limitEnabledInput && limitEnabledInput.checked),
          limit: !isNaN(limit) && limit > 0 ? limit : LIMIT_DEFAULTS.bulk_scrape_limit,
          manual: !!(manualInput && manualInput.checked),
          stream: !zip && !!(streamInput && streamInput.checked),
          scope: scope
        };
      }

      function scanIds(seen, ids, onNewId) {
        const add = (id) => {
          if (!id || seen.has(id)) return;
          seen.add(id);
          ids.push(id);
          if (onNewId) onNewId(id);
        };
        // Grid path (legacy media mosaic) - keep for possible X revert.
        document.querySelectorAll(GRID_LINK_SEL).forEach(a => {
          add(statusIdFromHref(a.href));
        });
        // Feed path (new /media timeline).
        document.querySelectorAll('article').forEach(article => {
          // Quoted posts are nested articles by other people; bulk is for this account's media.
          if (article.closest(QUOTE_SEL)) return;
          add(statusIdFromArticle(article));
        });
      }

      function canSwitchMediaFilter() {
        return detectMediaLayout() !== 'grid' || !!document.querySelector('main [role="tab"][aria-haspopup="menu"]');
      }

      function getFeedScrollTargets() {
        let layout = detectMediaLayout();
        if (layout === 'grid') {
          return document.querySelectorAll(GRID_ITEM_SEL);
        }
        return document.querySelectorAll('[data-testid="primaryColumn"] article, main article, article');
      }

      async function downloadOneLoose(status_id, timeoutSec) {
        await bulkHumanPace();
        await TabSync.acquire('fetch');
        let resolved;
        try {
          resolved = await TMD.resolveTweetMedia(status_id);
        } finally {
          TabSync.release('fetch');
        }
        let fileCount = resolved.files.length;
        if (!fileCount) throw new Error('MEDIA_NOT_FOUND');
        let ok = await new Promise(resolve => {
          let left = fileCount;
          let success = true;
          let settled = false;
          let cancelTimer = bgTimeout(() => {
            if (settled) return;
            settled = true;
            resolve(false);
          }, timeoutSec * 1000 * Math.max(1, fileCount));
          const finish = (value) => {
            if (settled) return;
            settled = true;
            cancelTimer();
            resolve(value);
          };
          (async () => {
            for (let i = 0; i < resolved.files.length; i++) {
              if (settled) return;
              if (i > 0) await humanPause(25, 110);
              let file = resolved.files[i];
              TMD.downloader.add({
                url: file.url,
                name: file.name,
                onload: () => {
                  left -= 1;
                  if (left === 0) finish(success);
                },
                onerror: () => {
                  success = false;
                  left -= 1;
                  if (left === 0) finish(false);
                }
              });
            }
          })().catch(e => {
            console.warn('[TMD] bulk loose queue', status_id, e);
            finish(false);
          });
        });
        if (ok) await TMD.markDownloaded(status_id);
        return ok;
      }

      function isWindowScroller(root) {
        return !root || root === document.documentElement || root === document.body || root === document.scrollingElement;
      }

      function getScrollRoot() {
        let best = document.scrollingElement || document.documentElement;
        let bestDelta = (best.scrollHeight || 0) - (best.clientHeight || 0);
        let consider = (el) => {
          if (!el) return;
          let delta = (el.scrollHeight || 0) - (el.clientHeight || 0);
          if (delta > bestDelta + 40) {
            best = el;
            bestDelta = delta;
          }
        };
        consider(primaryColumn());
        consider(document.querySelector('main[role="main"]'));
        consider(document.querySelector('main'));
        let item = document.querySelector(GRID_ITEM_SEL) || document.querySelector('article');
        if (item) {
          let p = item.parentElement;
          while (p && p !== document.body) {
            let st = window.getComputedStyle(p);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') &&
                p.scrollHeight > p.clientHeight + 80) {
              consider(p);
            }
            p = p.parentElement;
          }
        }
        return best;
      }

      function getScrollTop(root) {
        return isWindowScroller(root) ? (window.scrollY || window.pageYOffset || 0) : root.scrollTop;
      }

      function getClientHeight(root) {
        return isWindowScroller(root) ? window.innerHeight : root.clientHeight;
      }

      function getScrollHeight(root) {
        if (isWindowScroller(root)) {
          return Math.max(
            document.documentElement.scrollHeight || 0,
            document.body ? document.body.scrollHeight : 0,
            root.scrollHeight || 0
          );
        }
        return root.scrollHeight || 0;
      }

      function scrollToY(root, y) {
        if (isWindowScroller(root)) window.scrollTo(0, y);
        else root.scrollTo(0, y);
      }

      function scrollByY(root, y) {
        if (isWindowScroller(root)) window.scrollBy(0, y);
        else root.scrollBy(0, y);
      }

      function isNearBottom(root, pad) {
        pad = pad == null ? 400 : pad;
        return getScrollTop(root) + getClientHeight(root) >= getScrollHeight(root) - pad;
      }

      // Only X's own list loader counts. Never our bulk bar (it is a role=progressbar too, which used to
      // make every streaming run look like it was still loading) nor players inside posts.
      function isLoadingMore() {
        let col = primaryColumn();
        if (!col) return false;
        let els = col.querySelectorAll(
          '[role="progressbar"], [role="status"][aria-label="Loading"], [role="status"][aria-busy="true"], ' +
          '[role="status"] svg.animate-spin, svg[aria-label*="Loading" i], svg[aria-label*="Laden" i]');
        for (let i = 0; i < els.length; i++) {
          if (!els[i].closest('[aria-hidden="true"]:not(svg), article, aside, [class*="tmd-"]')) return true;
        }
        return false;
      }

      // X timeline hard-stop (rate limit / fetch fail): "Something went wrong. Try reloading." + Retry.
      // Do not click Retry - treat as end of this collect pass.
      function isFeedLoadError() {
        let col = primaryColumn();
        if (!col) return false;
        // Redesign: <div role="alert">Something went wrong</div> + Retry button.
        let alerts = col.querySelectorAll('[role="alert"]');
        for (let i = 0; i < alerts.length; i++) {
          if (/something went wrong/i.test(alerts[i].textContent || '')) return true;
        }
        // textContent, not innerText: this runs every tick and innerText forces a full layout.
        let text = col.textContent || '';
        if (!/something went wrong/i.test(text)) return false;
        if (/try reloading/i.test(text)) return true;
        let controls = col.querySelectorAll('button, [role="button"]');
        for (let i = 0; i < controls.length; i++) {
          let t = (controls[i].textContent || '').replace(/\s+/g, ' ').trim();
          if (/^(retry|try again)$/i.test(t) || /retry|try again|reload/i.test(t) && t.length < 24) return true;
        }
        return false;
      }

      // Empty videos/photos tab: "@user hasn’t posted videos" / "Once they do, their photos will show up here."
      function isEmptyMediaFeed() {
        let col = primaryColumn();
        if (!col) return false;
        if (col.querySelector('article a[href*="/status/"]') ||
            col.querySelector(GRID_LINK_SEL)) {
          return false;
        }
        if (col.querySelector('[data-testid="emptyState"]')) return true;
        let text = col.innerText || col.textContent || '';
        if (/hasn[’']t posted(?:\s+any)?\s+(videos|photos|media)\b/i.test(text)) return true;
        if (/once they do,?\s+their\s+(videos|photos|media)\s+will show up here/i.test(text)) return true;
        if (/you haven[’']t posted(?:\s+any)?\s+(videos|photos|media)\b/i.test(text)) return true;
        return false;
      }

      function collectPassHardStop() {
        if (isFeedLoadError()) return 'error';
        if (isEmptyMediaFeed()) return 'empty';
        return null;
      }

      function findMediaFilterMenuItem(filter) {
        let labels = filter === 'photo'
          ? ['photos', 'photo', 'bilder', 'fotos', 'images']
          : ['videos', 'video'];
        let items = document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]');
        for (let i = 0; i < items.length; i++) {
          let el = items[i];
          let t = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (!t || t.length > 24) continue;
          if (labels.some(l => t === l)) return el;
        }
        return null;
      }

      // Profile tab is labeled "Media" until first visit; on /media it becomes
      // "Videos"/"Photos" with aria-haspopup=menu (Videos + Photos menuitems).
      function findMediaFilterTab() {
        let col = primaryColumn() || document;
        // Redesign: <button role="tab" aria-haspopup="menu"> with no href and doubled text ("PhotosPhotos").
        let menuTabs = col.querySelectorAll('[role="tab"][aria-haspopup="menu"]');
        for (let i = 0; i < menuTabs.length; i++) {
          let t = (menuTabs[i].textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (/^(media|videos|photos|video|photo|livestreams)/.test(t)) return menuTabs[i];
        }
        let tabs = col.querySelectorAll('a[role="tab"][href*="/media"]');
        for (let i = 0; i < tabs.length; i++) {
          let tab = tabs[i];
          if (tab.getAttribute('aria-haspopup') === 'menu') return tab;
        }
        for (let i = 0; i < tabs.length; i++) {
          let tab = tabs[i];
          let t = (tab.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (/^(media|videos|photos|video|photo)\b/.test(t)) return tab;
        }
        return (
          document.querySelector('a[role="tab"][aria-haspopup="menu"][href*="/media"]') ||
          document.querySelector('a[role="tab"][href*="/media"]')
        );
      }

      async function openMediaFilterMenu() {
        let existing = findMediaFilterMenuItem('photo') || findMediaFilterMenuItem('video');
        if (existing) return true;
        let tab = findMediaFilterTab();
        if (!tab) return false;
        // Already on /media with a plain "Media" tab (no menu yet): one click
        // lands on the videos feed and upgrades the tab to the Videos dropdown.
        try { tab.click(); } catch (e) { return false; }
        let t0 = Date.now();
        while (!abort && Date.now() - t0 < 3500) {
          if (findMediaFilterMenuItem('photo') || findMediaFilterMenuItem('video')) return true;
          // First click may only navigate / rename Media -> Videos; click again to open menu.
          let upgraded = findMediaFilterTab();
          if (upgraded && upgraded.getAttribute('aria-haspopup') === 'menu' &&
              upgraded.getAttribute('aria-expanded') !== 'true') {
            try { upgraded.click(); } catch (e) { /* ignore */ }
          }
          if (upgraded && upgraded.getAttribute('aria-expanded') === 'true') {
            await sleep(120);
            if (findMediaFilterMenuItem('photo') || findMediaFilterMenuItem('video')) return true;
          }
          await sleep(100);
        }
        return !!(findMediaFilterMenuItem('photo') || findMediaFilterMenuItem('video'));
      }

      async function waitForMediaContent(timeoutMs) {
        let deadline = Date.now() + (timeoutMs || 15000);
        while (!abort && Date.now() < deadline) {
          if (document.querySelector(GRID_LINK_SEL) ||
              document.querySelector('article a[href*="/status/"]')) {
            await sleep(jitter(380));
            return true;
          }
          // Empty feed still counts once the column has settled (spinner gone).
          if (!isLoadingMore() && primaryColumn()) {
            await sleep(jitter(280));
            if (!isLoadingMore()) return true;
          }
          await sleep(200);
        }
        return !!(
          document.querySelector(GRID_ITEM_SEL) ||
          document.querySelector('article') ||
          primaryColumn()
        );
      }

      async function switchMediaFilter(filter) {
        if (mediaFilterMatches(filter)) return true;
        let user = mediaPageUser();
        let want = filter === 'photo' ? 'photo' : 'video';
        let target = mediaFilterUrl(user, want);
        // X puts Videos/Photos behind a profile-tab dropdown (aria-haspopup=menu).
        try {
          if (await openMediaFilterMenu()) {
            let item = findMediaFilterMenuItem(want);
            if (item) {
              item.click();
              let t0 = Date.now();
              while (!abort && Date.now() - t0 < 8000) {
                if (mediaFilterMatches(want)) break;
                await sleep(150);
              }
            }
          }
        } catch (e) {
          console.warn('[TMD] media filter menu', e);
        }
        if (!mediaFilterMatches(want) && !abort) {
          try {
            location.assign(target);
          } catch (e) {
            console.warn('[TMD] media filter navigate', e);
          }
        }
        await waitForMediaContent(16000);
        let t1 = Date.now();
        while (!abort && Date.now() - t1 < 10000) {
          if (mediaFilterMatches(want)) {
            await sleep(jitter(320));
            return true;
          }
          await sleep(200);
        }
        return mediaFilterMatches(want);
      }

      function mergeUniqueIds(primary, secondary) {
        let seen = new Set(primary);
        let out = primary.slice();
        for (let i = 0; i < secondary.length; i++) {
          let id = secondary[i];
          if (!id || seen.has(id)) continue;
          seen.add(id);
          out.push(id);
        }
        return out;
      }

      // End of list = sitting at the bottom while X shows no loader. X keeps its loader up for the whole
      // time a next page is pending, so its absence is the real signal; no guessing by retry count.
      async function collectIdsAuto(limit, onProgress, onNewId) {
        const QUIET_AFTER_LOADER = 700;   // loader seen before, now gone
        const QUIET_NO_LOADER = 2500;     // short list or slow first paint: loader never seen yet
        const QUIET_HIDDEN = 15000;       // background tab: X may delay loading, so stay patient
        const LOADER_STUCK = 45000;
        let seen = new Set();
        let ids = [];
        let root = getScrollRoot();
        scrollToY(root, 0);
        await sleep(jitter(320));
        let sawLoader = false;
        let quietSince = 0;
        let quietHeight = 0;
        let nudged = false;
        let lastGrowth = Date.now();
        let stillRounds = 0;

        const endForHardStop = () => {
          let reason = collectPassHardStop();
          if (!reason) return false;
          onProgress(ids.length);
          let tmpl = reason === 'empty'
            ? (lang.bulk.feed_empty_end || 'No {type} here - ending this pass')
            : (lang.bulk.feed_error_end || 'Feed error - ending this pass ({n} found)');
          let type = getMediaFilter() === 'photo' ? 'photos' : 'videos';
          setStatus(tmpl.replace('{n}', String(ids.length)).replace('{type}', type));
          return true;
        };

        while (!abort && ids.length < limit) {
          root = getScrollRoot();
          let before = ids.length;
          scanIds(seen, ids, onNewId);
          if (ids.length > limit) ids.length = limit;
          if (ids.length !== before) {
            onProgress(ids.length);
            quietSince = 0;
            nudged = false;
            lastGrowth = Date.now();
            // Occasional dwell after a successful page, like a human pausing on the grid.
            if (Math.random() < 0.08) await humanPause(200, 600);
          }
          if (ids.length >= limit || endForHardStop()) break;

          let loading = isLoadingMore();
          if (loading) sawLoader = true;

          if (isNearBottom(root, 60)) {
            let now = Date.now();
            let h = getScrollHeight(root);
            if (loading) {
              quietSince = 0;
              if (now - lastGrowth > LOADER_STUCK) break;
            } else if (!quietSince || Math.abs(h - quietHeight) > 60) {
              quietSince = now;
              quietHeight = h;
            } else {
              let need = document.hidden ? QUIET_HIDDEN : (sawLoader ? QUIET_AFTER_LOADER : QUIET_NO_LOADER);
              if (now - quietSince >= need) {
                if (nudged) break;
                // One confirm: leave the bottom and come back, in case X missed the first scroll.
                nudged = true;
                quietSince = 0;
                scrollByY(root, -Math.round(getClientHeight(root) * 0.9));
                await sleep(jitter(160));
                scrollToY(root, getScrollHeight(root));
              }
            }
            await sleep(80);
            continue;
          }

          // Not at the bottom: go to the last post X has rendered. Everything up to it is already
          // scanned, so a virtualized feed can't skip posts the way a jump to the bottom would.
          quietSince = 0;
          let top = getScrollTop(root);
          let items = getFeedScrollTargets();
          let last = items[items.length - 1];
          if (last && last.getBoundingClientRect().bottom > window.innerHeight) {
            try { last.scrollIntoView({ block: 'end', inline: 'nearest' }); } catch (e) { /* ignore */ }
          }
          if (getScrollTop(root) - top < 8) {
            // Already there: give X a beat to render more, then step on by less than a screen.
            stillRounds += 1;
            if (stillRounds >= 2) scrollByY(root, Math.round(getClientHeight(root) * 0.8));
          } else {
            stillRounds = 0;
          }
          await sleep(jitter(140, 0.4));
        }
        return ids;
      }

      async function collectIdsManual(limit, onProgress, onNewId) {
        let seen = new Set();
        let ids = [];
        let lastReported = -1;
        let scrollQueued = false;
        return await new Promise(resolve => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearInterval(iv);
            window.removeEventListener('scroll', onScroll, true);
            document.removeEventListener('scroll', onScroll, true);
            resolve(ids);
          };
          const tick = () => {
            if (done) return;
            scanIds(seen, ids, onNewId);
            if (ids.length > limit) ids.length = limit;
            // Only touch the UI when the count changes - avoids layout thrash while scrolling.
            if (ids.length !== lastReported) {
              lastReported = ids.length;
              onProgress(ids.length);
            }
            if (abort || manualProceed || ids.length >= limit) finish();
          };
          const onScroll = () => {
            if (scrollQueued || done) return;
            scrollQueued = true;
            requestAnimationFrame(() => {
              scrollQueued = false;
              tick();
            });
          };
          // No MutationObserver: updating our status/button would re-fire it and freeze the tab.
          const iv = setInterval(tick, 500);
          window.addEventListener('scroll', onScroll, { passive: true, capture: true });
          document.addEventListener('scroll', onScroll, { passive: true, capture: true });
          tick();
        });
      }

      return {
        ensureBar: async function () {
          let onMedia = isMediaPage();
          if (!onMedia) {
            if (bar) bar.style.display = 'none';
            if (fab) fab.style.display = 'none';
            lastPath = location.pathname + location.search;
            return;
          }
          if (!bar) {
            collapsed = await GM_getValue('bulk_bar_collapsed', false);
            bar = document.createElement('div');
            bar.className = 'tmd-bulk-bar';
            bar.innerHTML =
              '<div class="tmd-bulk-bar-inner">' +
                '<div class="tmd-bulk-actions">' +
                  '<button type="button" class="tmd-btn tmd-bulk-start"></button>' +
                  '<button type="button" class="tmd-btn-ghost tmd-bulk-stop" disabled></button>' +
                  '<span class="tmd-bulk-status"></span>' +
                  '<button type="button" class="tmd-btn-ghost tmd-bulk-hide" title=""></button>' +
                '</div>' +
                '<div class="tmd-bulk-progress" style="display:none" aria-hidden="true">' +
                  '<div class="tmd-bulk-progress-fill"></div>' +
                '</div>' +
                '<div class="tmd-bulk-opts">' +
                  '<div class="tmd-bulk-opts-primary">' +
                    '<label class="tmd-bulk-opt tmd-bulk-scope-wrap"><span class="tmd-bulk-scope-label"></span> ' +
                      '<select class="tmd-bulk-scope">' +
                        '<option value="both"></option>' +
                        '<option value="video"></option>' +
                        '<option value="photo"></option>' +
                        '<option value="live"></option>' +
                      '</select>' +
                    '</label>' +
                    '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-manual"> <span></span></label>' +
                    '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-stream"> <span></span></label>' +
                    '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-zip"> <span></span></label>' +
                    '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-limit-enabled"> <span></span></label>' +
                    '<span class="tmd-bulk-limit-fields">' +
                      '<label class="tmd-bulk-opt tmd-bulk-opt-num"><span></span> <input type="number" min="1" class="tmd-settings-number tmd-bulk-limit"></label>' +
                    '</span>' +
                    '<button type="button" class="tmd-btn-ghost tmd-bulk-more-toggle"></button>' +
                  '</div>' +
                  '<div class="tmd-bulk-opts-more" style="display:none">' +
                    '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-chunk"> <span></span></label>' +
                    '<span class="tmd-bulk-chunk-fields">' +
                      '<label class="tmd-bulk-opt tmd-bulk-opt-num"><span></span> <input type="number" min="1" class="tmd-settings-number tmd-bulk-max-files"></label>' +
                      '<label class="tmd-bulk-opt tmd-bulk-opt-num"><span></span> <input type="number" min="1" class="tmd-settings-number tmd-bulk-max-mb"></label>' +
                    '</span>' +
                    '<label class="tmd-bulk-opt"><input type="checkbox" class="tmd-bulk-redownload"> <span></span></label>' +
                    '<div class="tmd-bulk-warn"></div>' +
                    '<div class="tmd-bulk-hint"></div>' +
                  '</div>' +
                '</div>' +
              '</div>';
            document.body.appendChild(bar);
            fab = document.createElement('button');
            fab.type = 'button';
            fab.className = 'tmd-bulk-fab';
            fab.innerHTML =
              '<svg class="tmd-bulk-fab-icon" viewBox="0 0 24 24" aria-hidden="true">' +
                '<path d="M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l4,4 q1,1 2,0 l4,-4 M12,3 v11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />' +
              '</svg>' +
              '<span class="tmd-bulk-fab-status" aria-hidden="true"></span>';
            document.body.appendChild(fab);
            startBtn = bar.querySelector('.tmd-bulk-start');
            stopBtn = bar.querySelector('.tmd-bulk-stop');
            hideBtn = bar.querySelector('.tmd-bulk-hide');
            statusEl = bar.querySelector('.tmd-bulk-status');
            progressEl = bar.querySelector('.tmd-bulk-progress');
            progressFill = bar.querySelector('.tmd-bulk-progress-fill');
            fabStatusEl = fab.querySelector('.tmd-bulk-fab-status');
            optsEl = bar.querySelector('.tmd-bulk-opts');
            moreToggle = bar.querySelector('.tmd-bulk-more-toggle');
            morePanel = bar.querySelector('.tmd-bulk-opts-more');
            zipInput = bar.querySelector('.tmd-bulk-zip');
            chunkInput = bar.querySelector('.tmd-bulk-chunk');
            redownloadInput = bar.querySelector('.tmd-bulk-redownload');
            filesInput = bar.querySelector('.tmd-bulk-max-files');
            mbInput = bar.querySelector('.tmd-bulk-max-mb');
            limitEnabledInput = bar.querySelector('.tmd-bulk-limit-enabled');
            limitInput = bar.querySelector('.tmd-bulk-limit');
            limitFields = bar.querySelector('.tmd-bulk-limit-fields');
            warnEl = bar.querySelector('.tmd-bulk-warn');
            chunkFields = bar.querySelector('.tmd-bulk-chunk-fields');
            manualInput = bar.querySelector('.tmd-bulk-manual');
            streamInput = bar.querySelector('.tmd-bulk-stream');
            scopeInput = bar.querySelector('.tmd-bulk-scope');
            scopeWrap = bar.querySelector('.tmd-bulk-scope-wrap');
            startBtn.onclick = () => TMD.bulk.start();
            stopBtn.onclick = () => TMD.bulk.stop();
            hideBtn.onclick = () => setCollapsed(true);
            fab.onclick = () => {
              setCollapsed(false);
            };
            (async () => {
              let moreOpen = await GM_getValue('bulk_bar_more_open', false);
              const applyMore = () => {
                if (!morePanel || !moreToggle) return;
                morePanel.style.display = moreOpen ? '' : 'none';
                moreToggle.textContent = moreOpen
                  ? (lang.bulk.more_hide || 'Less options')
                  : (lang.bulk.more_show || 'More for this run');
                moreToggle.setAttribute('aria-expanded', moreOpen ? 'true' : 'false');
              };
              applyMore();
              moreToggle.onclick = () => {
                moreOpen = !moreOpen;
                GM_setValue('bulk_bar_more_open', moreOpen);
                applyMore();
              };
            })();
            zipInput.onchange = syncOptUi;
            chunkInput.onchange = syncOptUi;
            limitEnabledInput.onchange = syncOptUi;
            manualInput.onchange = syncOptUi;
            streamInput.onchange = syncOptUi;
            if (scopeInput) {
              scopeInput.onchange = () => {
                GM_setValue('bulk_media_scope', scopeInput.value);
                syncOptUi();
              };
            }
          }
          stopBtn.textContent = lang.bulk.stop;
          hideBtn.textContent = lang.bulk.hide;
          hideBtn.title = lang.bulk.hide_title;
          fab.title = lang.bulk.show_title;
          fab.setAttribute('aria-label', lang.bulk.show_title);
          if (scopeWrap && scopeInput) {
            let scopeLabel = scopeWrap.querySelector('.tmd-bulk-scope-label');
            if (scopeLabel) scopeLabel.textContent = lang.bulk.scope || 'Media';
            let optBoth = scopeInput.querySelector('option[value="both"]');
            let optVideo = scopeInput.querySelector('option[value="video"]');
            let optPhoto = scopeInput.querySelector('option[value="photo"]');
            if (optBoth) optBoth.textContent = lang.bulk.scope_both || 'Both';
            if (optVideo) optVideo.textContent = lang.bulk.scope_video || 'Videos';
            if (optPhoto) optPhoto.textContent = lang.bulk.scope_photo || 'Photos';
            let optLive = scopeInput.querySelector('option[value="live"]');
            if (optLive) optLive.textContent = 'Livestreams';
          }
          bar.querySelector('.tmd-bulk-manual + span').textContent = lang.dialog.bulk_manual_scroll;
          bar.querySelector('.tmd-bulk-stream + span').textContent = lang.dialog.bulk_stream_download;
          bar.querySelector('.tmd-bulk-limit-enabled + span').textContent = lang.dialog.bulk_scrape_limit_enabled;
          bar.querySelector('.tmd-bulk-limit').previousElementSibling.textContent = lang.dialog.bulk_scrape_limit;
          bar.querySelector('.tmd-bulk-zip + span').textContent = lang.dialog.bulk_zip;
          bar.querySelector('.tmd-bulk-chunk + span').textContent = lang.dialog.bulk_zip_chunk;
          bar.querySelector('.tmd-bulk-redownload + span').textContent = lang.dialog.bulk_redownload;
          bar.querySelector('.tmd-bulk-max-files').previousElementSibling.textContent = lang.dialog.bulk_zip_max_files;
          bar.querySelector('.tmd-bulk-max-mb').previousElementSibling.textContent = lang.dialog.bulk_zip_max_mb;
          warnEl.textContent = lang.dialog.bulk_zip_unchunked_warn;
          if (moreToggle && morePanel) {
            let moreOpen = morePanel.style.display !== 'none';
            moreToggle.textContent = moreOpen
              ? (lang.bulk.more_hide || 'Less options')
              : (lang.bulk.more_show || 'More for this run');
          }
          let pathKey = location.pathname + location.search;
          if (!running && (lastPath !== pathKey || !zipInput.dataset.ready)) {
            if (lastPath !== pathKey) setStatus('');
            loadOptDefaults();
            zipInput.dataset.ready = '1';
          } else {
            syncOptUi();
          }
          lastPath = pathKey;
          applyCollapsed();
        },
        toggleFromMenu: async function () {
          if (!isMediaPage()) {
            alert(lang.bulk.need_media);
            return;
          }
          await this.ensureBar();
          if (collapsed) {
            setCollapsed(false);
            return;
          }
          if (running) this.stop();
          else this.start();
        },
        stop: function () {
          abort = true;
          if (phase === 'collect-manual') manualProceed = false;
          setStatus(lang.bulk.stopping);
        },
        start: async function () {
          if (running && phase === 'collect-manual') {
            manualProceed = true;
            return;
          }
          if (running) return;
          if (!isMediaPage()) {
            alert(lang.bulk.need_media);
            return;
          }
          await this.ensureBar();
          setCollapsed(false);
          let opts = readRunOptions();
          if (opts.redownload && !confirm(lang.bulk.redownload_confirm)) return;
          abort = false;
          manualProceed = false;
          try {
            const HARD_CAP = await getPositiveInt('bulk_hard_cap', LIMIT_DEFAULTS.bulk_hard_cap);
            let limitEnabled = !!opts.limitEnabled;
            let limit = limitEnabled
              ? Math.min(opts.limit || LIMIT_DEFAULTS.bulk_scrape_limit, HARD_CAP)
              : HARD_CAP;
            let collectPass = 'current'; // current | video | photo
            let collectStatus = (n) => {
              if (collectPass === 'video') {
                return (lang.bulk.pass_videos || 'Videos… {n} found').replace('{n}', String(n));
              }
              if (collectPass === 'photo') {
                return (lang.bulk.pass_photos || 'Photos… {n} found').replace('{n}', String(n));
              }
              if (opts.manual) {
                return limitEnabled
                  ? lang.bulk.watching.replace('{n}', String(n)).replace('{limit}', String(limit))
                  : lang.bulk.watching_unlimited.replace('{n}', String(n));
              }
              return limitEnabled
                ? lang.bulk.scrolling.replace('{n}', String(n)).replace('{limit}', String(limit))
                : lang.bulk.scrolling_unlimited.replace('{n}', String(n));
            };
            setRunning(true, opts.manual ? 'collect-manual' : 'collect-auto');
            await bulkHumanPace({reset: true, min: 80, max: 220});
            setStatus(collectStatus(0));
            if (opts.manual) updateStartLabel(0);

            let foundCount = 0;
            let streamQueue = [];
            let streamQueued = new Set();
            let streamDone = 0;
            let streamFailed = 0;
            let streamTotal = 0;
            let collectDone = false;
            let timeoutSec = await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec);

            const refreshStatus = () => {
              let line = collectStatus(foundCount);
              if (opts.stream) {
                line += ' | ' + (lang.bulk.stream_progress || 'DL {done}/{total} (failed {failed}, queued {queued})')
                  .replace('{done}', String(streamDone))
                  .replace('{total}', String(streamTotal))
                  .replace('{failed}', String(streamFailed))
                  .replace('{queued}', String(streamQueue.length));
                setProgress(streamDone, streamTotal || 0, 'download');
              } else if (limitEnabled) {
                setProgress(foundCount, limit, 'collect');
              } else {
                setProgress(0, 0);
              }
              setStatus(line);
              if (opts.manual) updateStartLabel(foundCount);
            };

            let streamWake = null;
            const kickStream = () => {
              if (!streamWake) return;
              let resolve = streamWake;
              streamWake = null;
              resolve();
            };
            const waitStream = async () => {
              await Promise.race([
                new Promise(r => { streamWake = r; }),
                sleep(200)
              ]);
              streamWake = null;
            };

            // Livestreams: search lists the same posts as X's Media > Livestreams filter, without scrolling.
            // Look them up first, save them last (they're big).
            let broadcasts = [], broadcastNote = '';
            let wantBroadcasts = opts.manual ? getMediaFilter() === 'live' : ['both', 'live'].indexOf(opts.scope || 'both') >= 0;
            if (wantBroadcasts) {
              setStatus('Looking for broadcasts\u2026');
              try {
                broadcasts = await TMD.listBroadcasts(mediaPageUser(), () => abort);
              } catch (e) {
                console.warn('[TMD] broadcast lookup', e);
                broadcastNote = ' - couldn\u2019t check for broadcasts';
              }
              setStatus(collectStatus(0));
            }
            let broadcastSet = new Set(broadcasts);

            const onNewId = (id) => {
              if (broadcastSet.has(id)) return;
              if (!opts.stream) return;
              if (!opts.redownload && historyHas(id)) return;
              if (streamQueued.has(id)) return;
              streamQueued.add(id);
              streamQueue.push(id);
              streamTotal += 1;
              refreshStatus();
              kickStream();
            };

            const streamer = (async () => {
              if (!opts.stream) return;
              let conc = await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads);
              let active = 0;
              const pump = async () => {
                while (!abort && active < conc && streamQueue.length) {
                  active += 1;
                  let status_id = streamQueue.shift();
                  (async () => {
                    try {
                      let ok = await downloadOneLoose(status_id, timeoutSec);
                      if (ok) streamDone += 1;
                      else streamFailed += 1;
                    } catch (e) {
                      streamFailed += 1;
                      console.warn('[TMD] bulk stream', status_id, e);
                    } finally {
                      active -= 1;
                      refreshStatus();
                      kickStream();
                    }
                  })();
                  if (streamQueue.length && active < conc) await humanPause(40, 170);
                }
              };
              while (!abort && (!collectDone || streamQueue.length || active > 0)) {
                await pump();
                if (!abort && (streamQueue.length || active > 0 || !collectDone)) await waitStream();
              }
            })();

            const runCollectOnce = async (passLimit) => {
              if (opts.manual) {
                return await collectIdsManual(passLimit, (n) => {
                  foundCount = n;
                  refreshStatus();
                }, onNewId);
              }
              return await collectIdsAuto(passLimit, (n) => {
                foundCount = n;
                refreshStatus();
              }, onNewId);
            };

            let scope = opts.scope || 'both';
            let ids = [];

            if (scope === 'live' && !opts.manual) {
              // Already listed above; nothing to scroll for.
            } else if (!canSwitchMediaFilter() || opts.manual) {
              // Legacy grid without a filter menu: single collect. Manual feed: current filter only (no dual-pass).
              collectPass = 'current';
              ids = await runCollectOnce(limit);
            } else if (scope === 'video' || scope === 'photo') {
              collectPass = scope;
              setStatus(collectStatus(0));
              await switchMediaFilter(scope);
              if (!abort) ids = await runCollectOnce(limit);
            } else {
              // Feed + Both: videos then photos, merge unique (videos first).
              collectPass = 'video';
              foundCount = 0;
              setStatus(collectStatus(0));
              await switchMediaFilter('video');
              let videoIds = abort ? [] : await runCollectOnce(limit);
              if (abort) {
                ids = videoIds;
              } else {
                let remaining = Math.max(0, limit - videoIds.length);
                collectPass = 'photo';
                foundCount = videoIds.length;
                setStatus(collectStatus(foundCount));
                await switchMediaFilter('photo');
                let photoIds = [];
                if (!abort && remaining > 0) {
                  // Progress shows combined count during photo pass.
                  photoIds = await collectIdsAuto(remaining, (n) => {
                    foundCount = videoIds.length + n;
                    refreshStatus();
                  }, onNewId);
                } else if (!abort) {
                  foundCount = videoIds.length;
                  refreshStatus();
                }
                ids = mergeUniqueIds(videoIds, photoIds);
                foundCount = ids.length;
                refreshStatus();
              }
            }

            const pickBroadcasts = () => broadcasts
              .filter(id => !opts.manual || ids.indexOf(id) >= 0) // scrolling yourself: only what you reached
              .slice(0, Math.max(0, limit - ids.filter(id => !broadcastSet.has(id)).length))
              .filter(id => opts.redownload || !historyHas(id));

            collectDone = true;
            kickStream();

            if (opts.stream) {
              setRunning(true, 'download');
              await streamer;
              await this.downloadBroadcasts(pickBroadcasts(), {done: streamDone, failed: streamFailed}, broadcastNote);
              return;
            }

            if (abort) {
              setStatus(lang.bulk.stopped.replace('{n}', String(ids.length)));
              return;
            }
            setRunning(true, 'download');
            let targets = ids.filter(id => !broadcastSet.has(id) && (opts.redownload || !historyHas(id)));
            let lives = pickBroadcasts();
            if (!targets.length && !lives.length) {
              setStatus(lang.bulk.nothing + broadcastNote);
              return;
            }
            let tally = {done: 0, failed: 0};
            if (targets.length) tally = opts.zip ? await this.downloadZip(targets, opts) : await this.downloadLoose(targets);
            await this.downloadBroadcasts(lives, tally, broadcastNote);
          } catch (e) {
            console.warn('[TMD] bulk', e);
            setStatus((lang.bulk.failed || 'Failed') + ': ' + (e && e.message ? e.message : 'ERROR'));
          } finally {
            manualProceed = false;
            setRunning(false);
            abort = false;
          }
        },
        // One at a time, always as separate MP4s (never in the ZIP): each can be hundreds of MB.
        downloadBroadcasts: async function (targets, tally, note) {
          let done = tally.done, failed = tally.failed;
          for (let i = 0; i < targets.length && !abort; i++) {
            let label = 'Broadcast ' + (i + 1) + '/' + targets.length;
            setStatus(label + '\u2026');
            setProgress(0, 100, 'download');
            try {
              await bulkHumanPace();
              let info = null;
              try {
                await TMD.resolveFromGraphql(targets[i], null, String(await GM_getValue('filename', filename)).split('\n').join(''));
              } catch (e) {
                info = e && e.broadcast;
                if (!info) throw e;
              }
              if (!info) throw new Error('MEDIA_NOT_FOUND');
              await TMD.downloadBroadcast(info, pct => {
                if (abort) return;
                setStatus(label + ': ' + pct + '%');
                setProgress(pct, 100, 'download');
              }, () => abort);
              await TMD.markDownloaded(targets[i]);
              done += 1;
            } catch (e) {
              if (abort) break;
              failed += 1;
              console.warn('[TMD] bulk broadcast', targets[i], e);
            }
          }
          setStatus((abort ? lang.bulk.stopped : lang.bulk.done)
            .replace('{n}', String(done))
            .replace('{failed}', String(failed)) + (note || ''));
        },
        downloadLoose: async function (targets) {
          let done = 0;
          let failed = 0;
          let persist = await GM_getValue('bulk_persist_retry', true);
          let timeoutSec = await getPositiveInt('download_timeout_sec', LIMIT_DEFAULTS.download_timeout_sec);
          let queue = targets.slice();
          let round = 0;
          while (queue.length && !abort) {
            round += 1;
            let nextQueue = [];
            for (let i = 0; i < queue.length; i++) {
              if (abort) break;
              let status_id = queue[i];
              setStatus(lang.bulk.downloading
                .replace('{done}', String(done))
                .replace('{total}', String(targets.length))
                .replace('{failed}', String(failed))
                + (nextQueue.length || (persist && queue.length - i > 0)
                  ? ' - ' + (lang.bulk.retrying || '{n} to retry').replace('{n}', String(nextQueue.length + (queue.length - i - 1)))
                  : ''));
              setProgress(done, targets.length, 'download');
              try {
                let ok = await downloadOneLoose(status_id, timeoutSec);
                if (ok) done += 1;
                else if (persist) nextQueue.push(status_id);
                else failed += 1;
              } catch (e) {
                console.warn('[TMD] bulk loose', status_id, e);
                if (persist && isPersistRequeueError(e)) nextQueue.push(status_id);
                else failed += 1;
              }
            }
            queue = nextQueue;
            if (queue.length && persist && !abort) {
              let cool = jitter(Math.min(60000, 4000 * Math.min(round, 10)), 0.4);
              setStatus((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(cool / 1000)))
                + ' - ' + (lang.bulk.retrying || '{n} to retry').replace('{n}', String(queue.length)));
              await sleep(cool);
            }
          }
          setStatus((abort ? lang.bulk.stopped : lang.bulk.done)
            .replace('{n}', String(done))
            .replace('{failed}', String(failed)));
          return {done: done, failed: failed};
        },
        downloadZip: async function (targets, opts) {
          opts = opts || readRunOptions();
          let chunk = !!opts.chunk;
          let maxFiles = opts.maxFiles || LIMIT_DEFAULTS.bulk_zip_max_files;
          let maxMb = opts.maxMb || LIMIT_DEFAULTS.bulk_zip_max_mb;
          let maxBytes = maxMb * 1024 * 1024;
          let configuredConc = await getPositiveInt('zip_fetch_concurrency', LIMIT_DEFAULTS.zip_fetch_concurrency);
          configuredConc = await TabSync.sharedZipConcurrency(configuredConc);
          let activeConc = configuredConc;
          let maxRetry = await getPositiveInt('download_max_retries', LIMIT_DEFAULTS.download_max_retries);
          let recoverAfter = await getPositiveInt('download_recover_after', LIMIT_DEFAULTS.download_recover_after);
          let persist = await GM_getValue('bulk_persist_retry', true);
          let stamp = TMD.formatDate(new Date().toISOString(), 'YYYYMMDD-hhmmss', true);
          let user = mediaPageUser();
          let entries = [];
          let zipFiles = 0;
          let zipBytes = 0;
          let part = 1;
          let usedNames = new Set();
          let pendingIds = [];
          let packed = 0;
          let done = 0;
          let failed = 0;
          let errStreak = 0;
          let okStreak = 0;
          let round = 0;

          const uniqueName = (name) => {
            let base = String(name || 'file').replace(/^\/+/, '');
            if (!usedNames.has(base)) {
              usedNames.add(base);
              return base;
            }
            let m = base.match(/^(.*?)(\.[^.]+)?$/);
            let stem = m[1];
            let ext = m[2] || '';
            let n = 2;
            let candidate = stem + '-' + n + ext;
            while (usedNames.has(candidate)) {
              n += 1;
              candidate = stem + '-' + n + ext;
            }
            usedNames.add(candidate);
            return candidate;
          };

          const flushZip = async () => {
            if (zipFiles === 0) return;
            let toMark = pendingIds.slice();
            let toPack = entries;
            let name = chunk
              ? user + '_media_' + stamp + '_part' + part + '.zip'
              : user + '_media_' + stamp + '.zip';
            let partNum = String(part);
            let fileCount = String(toPack.length);
            setStatus(lang.bulk.zipping
              .replace('{n}', partNum)
              .replace('{pct}', '0')
              .replace('{files}', fileCount));
            let lastPct = -1;
            let bytes = await buildStoreZip(toPack, pct => {
              if (pct === lastPct) return;
              lastPct = pct;
              setStatus(lang.bulk.zipping
                .replace('{n}', partNum)
                .replace('{pct}', String(pct))
                .replace('{files}', fileCount));
              setProgress(pct, 100, 'zip');
            });
            setStatus(lang.bulk.zip_saving.replace('{n}', partNum));
            setProgress(100, 100, 'zip');
            await TMD.saveBlob(new Blob([bytes], {type: 'application/zip'}), name);
            await Promise.all(toMark.map(id => TMD.markDownloaded(id)));
            done += toMark.length;
            pendingIds = [];
            part += 1;
            entries = [];
            zipFiles = 0;
            zipBytes = 0;
            usedNames = new Set();
          };

          const progress = (extra, left) => {
            let base = lang.bulk.downloading
              .replace('{done}', String(packed))
              .replace('{total}', String(targets.length))
              .replace('{failed}', String(failed));
            if (left > 0) {
              base += ' - ' + (lang.bulk.retrying || '{n} to retry').replace('{n}', String(left));
            }
            setStatus(extra ? (base + ' - ' + extra) : base);
            setProgress(packed, targets.length, 'download');
          };

          const fetchBufferRetry = async (url) => {
            let lastErr = null;
            for (let attempt = 0; attempt <= maxRetry; attempt++) {
              if (abort) throw new Error('ABORTED');
              try {
                if (attempt > 0) {
                  let wait = jitter(Math.min(12000, 1000 * Math.pow(2, attempt - 1)), 0.45);
                  progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(wait / 1000))));
                  await sleep(wait);
                }
                return await TMD.fetchBuffer(url);
              } catch (e) {
                lastErr = e;
                if (!isRetryableError(e, attempt) || attempt >= maxRetry) throw e;
              }
            }
            throw lastErr;
          };

          const fetchOne = async (status_id) => {
            let lastErr = null;
            for (let attempt = 0; attempt <= maxRetry; attempt++) {
              if (abort) throw new Error('ABORTED');
              try {
                if (attempt > 0) {
                  let wait = jitter(Math.min(15000, 1500 * Math.pow(2, attempt - 1)), 0.45);
                  progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(wait / 1000))));
                  await sleep(wait);
                } else {
                  await bulkHumanPace({min: 55, max: 210});
                }
                await TabSync.acquire('fetch');
                let resolved;
                try {
                  resolved = await TMD.resolveTweetMedia(status_id);
                } finally {
                  TabSync.release('fetch');
                }
                let buffers = await Promise.all(resolved.files.map(async (file, idx) => {
                  await humanPause(15 + idx * 45, 70 + idx * 100);
                  let buf = await fetchBufferRetry(file.url);
                  let data = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
                  return {
                    origName: file.name,
                    data: data,
                    size: data.byteLength || 0,
                    crc: crc32Bytes(data)
                  };
                }));
                return {status_id: status_id, buffers: buffers};
              } catch (e) {
                lastErr = e;
                if (!isRetryableError(e, attempt) || attempt >= maxRetry) throw e;
              }
            }
            throw lastErr;
          };

          let queue = targets.slice();
          while (queue.length && !abort) {
            round += 1;
            let nextQueue = [];
            let i = 0;
            while (i < queue.length && !abort) {
              let batch = [];
              while (batch.length < activeConc && i < queue.length) {
                batch.push(queue[i++]);
              }
              let left = (queue.length - i) + nextQueue.length;
              progress(activeConc < configuredConc ? ('slow mode x' + activeConc) : '', left);
              let results = await Promise.all(batch.map(async (status_id, batchIdx) => {
                try {
                  if (batchIdx > 0) await humanPause(batchIdx * 35, batchIdx * 35 + 120);
                  return await fetchOne(status_id);
                } catch (e) {
                  console.warn('[TMD] bulk zip', status_id, e);
                  return {status_id: status_id, error: e};
                }
              }));
              let batchFail = 0;
              let batchOk = 0;
              for (let r = 0; r < results.length; r++) {
                if (abort) break;
                let item = results[r];
                if (item.error || !item.buffers || !item.buffers.length) {
                  batchFail += 1;
                  let err = item.error || new Error('MEDIA_NOT_FOUND');
                  // Persist: keep soft/rate-limit failures for later rounds. Skip deleted/missing.
                  if (persist && isPersistRequeueError(err)) nextQueue.push(item.status_id);
                  else failed += 1;
                  continue;
                }
                batchOk += 1;
                let addSize = item.buffers.reduce((s, b) => s + b.size, 0);
                if (chunk && zipFiles > 0 && (zipFiles + item.buffers.length > maxFiles || zipBytes + addSize > maxBytes)) {
                  await flushZip();
                }
                item.buffers.forEach(b => {
                  entries.push({
                    name: uniqueName(b.origName),
                    data: b.data,
                    crc: b.crc
                  });
                  zipFiles += 1;
                  zipBytes += b.size;
                });
                pendingIds.push(item.status_id);
                packed += 1;
                if (chunk && (zipFiles >= maxFiles || zipBytes >= maxBytes)) {
                  await flushZip();
                }
              }
              if (batchFail > 0) {
                errStreak += batchFail;
                okStreak = 0;
                activeConc = 1;
                let cool = jitter(Math.min(20000, 2000 + errStreak * 750), 0.4);
                progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(cool / 1000))), nextQueue.length + (queue.length - i));
                await sleep(cool);
              } else if (batchOk > 0) {
                errStreak = 0;
                okStreak += batchOk;
                if (okStreak >= recoverAfter && activeConc < configuredConc) {
                  activeConc = Math.min(configuredConc, activeConc + 1);
                  okStreak = 0;
                }
                // Brief settle between successful batches.
                await humanPause(40, 160);
              }
            }
            queue = nextQueue;
            if (queue.length && persist && !abort) {
              let cool = jitter(Math.min(60000, 5000 * Math.min(round, 10)), 0.4);
              progress((lang.bulk.waiting || 'Waiting {sec}s…').replace('{sec}', String(Math.ceil(cool / 1000))), queue.length);
              await sleep(cool);
              activeConc = 1;
            } else if (!persist) {
              break;
            }
          }
          if (zipFiles > 0) await flushZip();
          setStatus((abort ? lang.bulk.stopped : lang.bulk.done)
            .replace('{n}', String(done))
            .replace('{failed}', String(failed)));
          return {done: done, failed: failed};
        }
      };
    })(),
    downloader: (function () {
      let tasks = [], thread = 0;
      let max_thread = LIMIT_DEFAULTS.download_max_threads;
      let configured_max_thread = LIMIT_DEFAULTS.download_max_threads;
      let retry = 0;
      let success_streak = 0;
      let max_retry = LIMIT_DEFAULTS.download_max_retries;
      let throttle_after = LIMIT_DEFAULTS.download_throttle_after;
      let recover_after = LIMIT_DEFAULTS.download_recover_after;
      let download_timeout_ms = LIMIT_DEFAULTS.download_timeout_sec * 1000;
      let failed = 0, notifier, has_failed = false;
      return {
        refreshLimits: async function () {
          configured_max_thread = await getPositiveInt('download_max_threads', LIMIT_DEFAULTS.download_max_threads);
          max_retry = await getPositiveInt('download_max_retries', LIMIT_DEFAULTS.download_max_retries);
          throttle_after = await getPositiveInt('download_throttle_after', LIMIT_DEFAULTS.download_throttle_after);
          recover_after = await getPositiveInt('download_recover_after', LIMIT_DEFAULTS.download_recover_after);
          download_timeout_ms = await getTimeoutMs();
          max_thread = retry >= throttle_after ? 1 : configured_max_thread;
        },
        pump: function () {
          while (thread < max_thread && tasks.length > 0) {
            thread += 1;
            this.next();
          }
          this.update();
        },
        add: function (task) {
          tasks.push(task);
          this.pump();
        },
        next: async function () {
          let task = tasks.shift();
          if (!task) {
            thread -= 1;
          this.update();
            return;
          }
          await TabSync.acquire('download');
          try {
            await this.start(task);
          } finally {
            TabSync.release('download');
          }
          if (tasks.length > 0) {
            // If concurrency was restored mid-run, fill spare worker slots first.
            this.pump();
            this.next();
          } else {
            thread -= 1;
            this.pump();
          }
        },
        start: function (task) {
          this.update();
          return new Promise(resolve => {
            let settled = false;
            let cancelTimer = bgTimeout(() => {
              finish(() => this.retry(task, {details: {current: 'TIMEOUT'}}));
            }, download_timeout_ms);
            const finish = (fn) => {
              if (settled) return;
              settled = true;
              cancelTimer();
              try { fn(); } catch (e) { console.warn('[TMD] download finish', e); }
              resolve();
            };
            acquireBgKeepAlive();
            GM_download({
              url: task.url,
              name: task.name,
              onload: result => {
                finish(() => {
                  success_streak += 1;
                  if (retry > 0) retry -= 1;
                  if (success_streak >= recover_after && max_thread < configured_max_thread) {
                    max_thread = configured_max_thread;
                    success_streak = 0;
                  }
                task.onload();
                });
              },
              onerror: result => {
                finish(() => this.retry(task, result));
              },
              ontimeout: result => {
                finish(() => this.retry(task, result));
              }
            });
          }).finally(() => {
            releaseBgKeepAlive();
          });
        },
        retry: function (task, result) {
          retry += 1;
          success_streak = 0;
          if (retry >= throttle_after) max_thread = 1;
          let canceled = result && result.details && result.details.current === 'USER_CANCELED';
          if (canceled || (task.retry || 0) >= max_retry) {
            task.onerror(result);
            failed += 1;
          } else {
            task.retry = (task.retry || 0) + 1;
            // Re-queue only - current worker will pick it up after start() resolves.
            tasks.push(task);
            this.update();
          }
        },
        update: function() {
          if (!notifier) {
            notifier = document.createElement('div');
            notifier.title = 'Twitter Media Downloader';
            notifier.classList.add('tmd-notifier');
            notifier.innerHTML = '<label>0</label>|<label>0</label>';
            document.body.appendChild(notifier);
          }
          if (failed > 0 && !has_failed) {
            has_failed = true;
            notifier.innerHTML += '|';
            let clear = document.createElement('label');
            notifier.appendChild(clear);
            clear.onclick = () => {
              notifier.innerHTML = '<label>0</label>|<label>0</label>';
              failed = 0;
              has_failed = false;
              this.update();
            };
          }
          notifier.firstChild.innerText = thread;
          notifier.firstChild.nextElementSibling.innerText = tasks.length;
          if (failed > 0) notifier.lastChild.innerText = failed;
          if (thread > 0 || tasks.length > 0 || failed > 0) notifier.classList.add('running');
          else notifier.classList.remove('running');
        }
      };
    })(),
    language: {
      en: {
        download: 'Download', completed: 'Download Completed', settings: 'Settings',
        dialog: {
          title: 'Download Settings', save: 'Save',
          tab_options: 'Options', tab_history: 'History',
          general_section: 'General',
          save_history: 'Remember download history', clear_history: '(Clear)', clear_confirm: 'Clear download history?', show_sensitive: 'Always show sensitive content', pattern: 'File Name Pattern',
          limits_section: 'Speed & retries', download_max_threads: 'Concurrent downloads', download_max_retries: 'Retries per file', download_throttle_after: 'Slow down after N errors', download_throttle_after_hint: 'After this many download errors, concurrency drops to 1.', download_recover_after: 'Restore speed after N successes', download_recover_after_hint: 'After this many successful downloads in a row, concurrency returns to normal.', download_timeout_sec: 'Download timeout (seconds)', download_timeout_sec_hint: 'Give up on a hung download/fetch after this many seconds so the bulk run can continue.', bulk_hard_cap: 'Max items per bulk run', zip_fetch_concurrency: 'ZIP fetch concurrency', zip_fetch_concurrency_hint: 'How many tweets to resolve/fetch in parallel while building ZIPs. Higher is faster; too high may rate-limit.', bulk_persist_retry: 'Keep retrying until done', bulk_persist_retry_hint: 'Soft failures (timeouts, rate limits) are retried with backoff until they succeed or you press Stop. Deleted/missing media is still skipped. Turn off to finish with whatever succeeded after normal retries.', cross_tab_sync: 'Coordinate across tabs', cross_tab_sync_hint: 'Share download/fetch limits across open X tabs. Prevents two media-page bulk runs from each using full concurrency. Status shows other active tabs.',
          bulk_section: 'Bulk defaults', bulk_defaults_hint: 'Defaults for the media-page bulk bar.', bulk_zip: 'Download as ZIP', bulk_zip_chunk: 'Split ZIP into chunks', bulk_zip_unchunked_warn: 'One very large ZIP uses more RAM while packing. Prefer chunks on low-memory machines.', bulk_zip_max_files: 'Max files per ZIP', bulk_zip_max_mb: 'Max MB per ZIP', bulk_scrape_limit_enabled: 'Limit scrape count', bulk_scrape_limit: 'Scrape limit', bulk_redownload: 'Also re-download already completed', bulk_manual_scroll: 'I\'ll scroll myself', bulk_stream_download: 'Download while scrolling', bulk_stream_download_hint: 'Loose downloads only. Starts saving as soon as media is found during auto/manual scroll. Hidden when ZIP is on.',
          history_search: 'Search status ID…', history_showing: 'Showing {from}-{to} of {total}', history_page: 'Page {n} / {pages}', history_prev: 'Prev', history_next: 'Next', history_open: 'Open', history_remove: 'Remove', history_empty: 'No download history yet.', history_empty_filter: 'No matching IDs.', history_export: 'Export', history_import: 'Import', history_replace: 'Replace all…', history_replace_confirm: 'Replace all download history with the imported file? This cannot be undone.', history_import_error: 'Import failed: file must be a JSON array of status ID strings.'
        },
        bulk: {
          menu: 'Bulk download media page', start: 'Download all', watch: 'Watch while I scroll', download_found: 'Download {n} found', finish_scroll: 'Done scrolling ({n} found)', stop: 'Stop', need_media: 'Open a profile Media tab first.',
          hide: 'Hide', hide_title: 'Hide bulk panel', show: 'Bulk download', show_title: 'Show bulk download panel',
          more_show: 'More for this run', more_hide: 'Less options',
          scope: 'Media', scope_both: 'Everything', scope_video: 'Videos', scope_photo: 'Photos',
          pass_videos: 'Videos… {n} found', pass_photos: 'Photos… {n} found',
          feed_error_end: 'Feed error - ending this pass ({n} found)',
          feed_empty_end: 'No {type} here - ending this pass',
          opts_hint: 'These options apply to this run only. Defaults come from Settings.',
          opts_hint_manual: 'Scroll until you reach the bottom (or your limit). The count updates live - then click Download N found. Manual mode collects the current media filter only.',
          opts_hint_stream: 'Loose mode: downloads start as items are found while scrolling. Click Done scrolling when finished (manual), or wait for auto-scroll to end.',
          redownload_confirm: 'Re-download is on. Previously completed tweets will be fetched again. Continue?',
          scrolling: 'Scrolling… {n}/{limit} found', scrolling_unlimited: 'Scrolling… {n} found',
          watching: 'Scroll freely… {n}/{limit} found - click Download when ready', watching_unlimited: 'Scroll freely… {n} found - click Download when ready',
          stream_progress: 'DL {done}/{total} (failed {failed}, queued {queued})',
          peers: '+{n} other tab(s)',
          peers_bulk: '{n} also bulk-downloading',
          nothing: 'Nothing to download', stopping: 'Stopping…',
          waiting: 'Waiting {sec}s…',
          retrying: '{n} to retry',
          downloading: 'Downloading {done}/{total} (failed {failed})',
          resolving: 'Resolving {done}/{total}… ({id})',
          fetching: 'Fetching media {done}/{total} - file {file}/{files} (failed {failed})',
          zipping: 'Packing ZIP part {n} locally… {pct}% ({files} files) - not re-downloading',
          zip_saving: 'Writing ZIP part {n} to disk…',
          done: 'Done: {n} saved, {failed} failed', stopped: 'Stopped after {n}', failed: 'Failed'
        }
      }
    },
    css: `
html.tmd-ghost-menu [role="menu"], html.tmd-ghost-menu [role="menu"] * {opacity: 0 !important;}
.tmd-down {margin-left: 12px; order: 99;}
.tmd-down:hover > div > div > div > div {color: rgba(29, 161, 242, 1.0);}
.tmd-down:hover > div > div > div > div > div {background-color: rgba(29, 161, 242, 0.1);}
.tmd-down:active > div > div > div > div > div {background-color: rgba(29, 161, 242, 0.2);}
.tmd-down:hover svg {color: rgba(29, 161, 242, 1.0);}
.tmd-down:hover div:first-child:not(:last-child) {background-color: rgba(29, 161, 242, 0.1);}
.tmd-down:active div:first-child:not(:last-child) {background-color: rgba(29, 161, 242, 0.2);}
.tmd-down.tmd-media {position: absolute; right: 0; top: 0; z-index: 10; pointer-events: auto;}
.tmd-down.tmd-media > div {display: flex; border-radius: 99px; margin: 2px;}
.tmd-down.tmd-media > div > div {display: flex; margin: 6px; color: #fff;}
.tmd-down.tmd-media:hover > div {background-color: rgba(255,255,255, 0.6);}
.tmd-down.tmd-media:hover > div > div {color: rgba(29, 161, 242, 1.0);}
.tmd-down.tmd-media:not(:hover) > div > div {filter: drop-shadow(0 0 1px #000);}
.tmd-down g {display: none;}
.tmd-down.tmd-quote {position: relative; z-index: 2; box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 7px; width: calc(100% - 24px); height: 32px; margin: 10px 12px 12px; padding: 0 12px; border: 0; border-radius: 999px; cursor: pointer; background: rgba(29,155,240,0.16); color: #1d9bf0; font: 600 13px/1 system-ui, -apple-system, sans-serif; white-space: nowrap; overflow: hidden; transition: background-color .15s, color .15s;}
.tmd-down.tmd-quote svg {flex: none; color: inherit;}
.tmd-down.tmd-quote g.completed path, .tmd-down.tmd-quote g.loading > * {stroke: currentColor;}
.tmd-down.tmd-quote::after {content: "Download from " attr(data-user); line-height: 1.3; overflow: hidden; text-overflow: ellipsis;}
.tmd-down.tmd-quote.loading::after {content: "Saving\\2026";}
.tmd-down.tmd-quote.loading[data-progress]::after {content: "Saving " attr(data-progress); position: static; font: inherit;}
.tmd-down.loading[data-progress]::after {content: attr(data-progress); position: absolute; font: 600 10px/1 system-ui, sans-serif; color: #1d9bf0;}
.tmd-down.tmd-quote.completed {background: transparent; box-shadow: inset 0 0 0 1px rgba(113,118,123,0.45); color: #71767b;}
.tmd-down.tmd-quote.completed::after {content: "Saved from " attr(data-user);}
.tmd-down.tmd-quote.failed {background: rgba(244,33,46,0.16); color: #f4212e;}
.tmd-down.tmd-quote.failed::after {content: "Retry";}
.tmd-down.tmd-quote:not(.loading):not(.tmd-fresh):hover {background: #1d9bf0; box-shadow: none; color: #fff;}
.tmd-down.tmd-quote.completed:not(.tmd-fresh):hover::after {content: "Download again";}
.tmd-down.download g.download, .tmd-down.completed g.completed, .tmd-down.loading g.loading,.tmd-down.failed g.failed {display: unset;}
.tmd-down.loading g.loading {animation: tmd-spin 1s linear infinite; transform-box: view-box; transform-origin: 50% 50%;}
@keyframes tmd-spin {0% {transform: rotate(0deg);} 100% {transform: rotate(360deg);}}
.tmd-btn {appearance: none; border: 0; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; background: #1d9bf0; color: #fff; font: 600 14px/1.2 system-ui, -apple-system, sans-serif; padding: 8px 18px; border-radius: 999px;}
.tmd-btn:hover {background: #1a8cd8;}
.tmd-btn:disabled {opacity: 0.5; cursor: default;}
.tmd-btn-ghost {appearance: none; border: 0; cursor: pointer; background: transparent; color: #1d9bf0; font: 500 13px/1.2 system-ui, -apple-system, sans-serif; padding: 4px 8px; border-radius: 6px;}
.tmd-btn-ghost:hover {background: rgba(29,155,240,0.12);}
.tmd-btn-ghost:disabled {opacity: 0.4; cursor: default;}
.tmd-tag {appearance: none; cursor: pointer; display: inline-flex; align-items: center; background: #202327; color: #e7e9ea; padding: 5px 10px; border-radius: 999px; border: 1px solid #2f3336; font: 600 12px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; margin: 0;}
.tmd-tag:hover {border-color: #1d9bf0; color: #1d9bf0; background: rgba(29,155,240,0.08);}
.tmd-settings-backdrop {position: fixed; inset: 0; z-index: 10000; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0,0,0,0.65); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px); font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #e7e9ea;}
.tmd-settings {width: min(640px, 100%); max-height: min(92vh, 820px); overflow: auto; background: #16181c; border: 1px solid #2f3336; border-radius: 16px; box-shadow: 0 24px 80px rgba(0,0,0,0.55); color: #e7e9ea;}
.tmd-settings-header {display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 20px 12px; border-bottom: 0; position: sticky; top: 0; background: #16181c; z-index: 2;}
.tmd-settings-title {margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #e7e9ea;}
.tmd-settings-tabs {display: flex; gap: 4px; padding: 0 20px 12px; position: sticky; top: 58px; background: #16181c; z-index: 2; border-bottom: 1px solid #2f3336;}
.tmd-settings-tab {appearance: none; border: 0; cursor: pointer; background: transparent; color: #71767b; font: 600 14px/1.2 system-ui, -apple-system, sans-serif; padding: 8px 14px; border-radius: 999px;}
.tmd-settings-tab:hover {color: #e7e9ea; background: rgba(231,233,234,0.06);}
.tmd-settings-tab.active {color: #fff; background: #1d9bf0;}
.tmd-settings-page {padding-bottom: 8px;}
.tmd-settings-section {margin: 16px 20px; padding: 0; border: 1px solid #2f3336; border-radius: 12px; background: #0f1419; overflow: hidden;}
.tmd-settings-section-head {appearance: none; width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0; padding: 12px 16px; border: 0; background: transparent; color: #71767b; font: 600 12px/1.2 system-ui, -apple-system, sans-serif; text-transform: uppercase; letter-spacing: 0.04em; cursor: pointer; text-align: left;}
.tmd-settings-section-head-static {cursor: default; opacity: 1;}
.tmd-settings-section-head:not(.tmd-settings-section-head-static):hover {color: #e7e9ea;}
.tmd-settings-section-title {color: inherit;}
.tmd-settings-section-chevron {color: #71767b; font-size: 12px;}
.tmd-settings-section-body {border-top: 1px solid #2f3336;}
.tmd-settings-hint {padding: 10px 16px 0; font-size: 12px; line-height: 1.4; color: #71767b;}
.tmd-settings-row {display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; cursor: pointer;}
.tmd-settings-row + .tmd-settings-row {border-top: 1px solid #2f3336;}
.tmd-settings-label {font-size: 15px; font-weight: 500; color: #e7e9ea;}
.tmd-settings-actions {display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0;}
.tmd-settings-field-label {display: block; padding: 14px 16px 8px; font-size: 13px; font-weight: 600; color: #71767b; text-transform: uppercase; letter-spacing: 0.04em;}
.tmd-settings-warn {display: none; padding: 0 16px 12px; font-size: 13px; line-height: 1.4; color: #e7a238;}
.tmd-settings-number {width: 88px; box-sizing: border-box; border: 1px solid #2f3336; border-radius: 8px; background: #000; color: #e7e9ea; font: 13px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 6px 8px; outline: none;}
.tmd-settings-number:focus {border-color: #1d9bf0;}
.tmd-settings-textarea {display: block; width: calc(100% - 32px); margin: 0 16px 12px; box-sizing: border-box; min-height: 96px; resize: vertical; border: 1px solid #2f3336; border-radius: 10px; background: #000; color: #e7e9ea; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 12px 14px; outline: none;}
.tmd-settings-textarea:focus {border-color: #1d9bf0; box-shadow: 0 0 0 1px #1d9bf0;}
.tmd-settings-tags {display: flex; flex-wrap: wrap; gap: 8px; padding: 0 16px 16px;}
.tmd-history-toolbar {display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 16px 20px 8px;}
.tmd-history-search {flex: 1 1 180px; min-width: 140px; box-sizing: border-box; border: 1px solid #2f3336; border-radius: 8px; background: #000; color: #e7e9ea; font: 13px/1.2 system-ui, -apple-system, sans-serif; padding: 8px 10px; outline: none;}
.tmd-history-search:focus {border-color: #1d9bf0;}
.tmd-history-meta {flex: 1 1 auto; font-size: 12px; color: #71767b;}
.tmd-history-actions {display: flex; flex-wrap: wrap; gap: 4px; align-items: center;}
.tmd-history-list {margin: 0 20px 8px; border: 1px solid #2f3336; border-radius: 12px; background: #0f1419; max-height: 360px; overflow: auto;}
.tmd-history-row {display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #2f3336;}
.tmd-history-row:last-child {border-bottom: 0;}
.tmd-history-id {flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 12px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #e7e9ea;}
.tmd-history-empty {padding: 24px 16px; text-align: center; color: #71767b; font-size: 13px;}
.tmd-history-pager {display: flex; align-items: center; justify-content: center; gap: 12px; padding: 8px 20px 16px;}
.tmd-history-page-label {font-size: 12px; color: #71767b;}
.tmd-switch {appearance: none; width: 42px; height: 24px; margin: 0; border-radius: 999px; background: #333639; border: 0; position: relative; cursor: pointer; transition: background 0.15s ease; flex-shrink: 0;}
.tmd-switch::after {content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff; transition: transform 0.15s ease;}
.tmd-switch:checked {background: #1d9bf0;}
.tmd-switch:checked::after {transform: translateX(18px);}
.tmd-switch:focus-visible {outline: 2px solid #1d9bf0; outline-offset: 2px;}
.tmd-bulk-bar {position: fixed; top: 0; left: 0; right: 0; z-index: 9990; pointer-events: none; padding: 10px 12px; background: linear-gradient(to bottom, rgba(0,0,0,0.72), transparent 80%);}
.tmd-bulk-bar-inner {pointer-events: auto; display: flex; flex-direction: column; gap: 10px; max-width: 920px; margin: 0 auto; padding: 12px 14px; background: #16181c; border: 1px solid #2f3336; border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); color: #e7e9ea; font: 500 13px/1.3 system-ui, -apple-system, sans-serif;}
.tmd-bulk-actions {display: flex; align-items: center; gap: 10px;}
.tmd-bulk-status {flex: 1; min-width: 0; color: #71767b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;}
.tmd-bulk-hide {flex-shrink: 0; color: #71767b !important;}
.tmd-bulk-hide:hover {color: #e7e9ea !important;}
.tmd-bulk-progress {display: none; width: 100%; height: 4px; border-radius: 999px; background: #2f3336; overflow: hidden;}
.tmd-bulk-progress-fill {height: 100%; width: 0%; background: #1d9bf0; border-radius: 999px; transition: width 0.2s ease;}
.tmd-bulk-opts {display: flex; flex-direction: column; gap: 8px; padding-top: 8px; border-top: 1px solid #2f3336;}
.tmd-bulk-opts-primary, .tmd-bulk-opts-more {display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px;}
.tmd-bulk-opts-more {padding-top: 6px; border-top: 1px dashed #2f3336;}
.tmd-bulk-more-toggle {margin-left: auto;}
.tmd-bulk-opt {display: inline-flex; align-items: center; gap: 6px; cursor: pointer; color: #e7e9ea; font-weight: 500; user-select: none;}
.tmd-bulk-opt input[type="checkbox"] {accent-color: #1d9bf0; width: 15px; height: 15px; margin: 0;}
.tmd-bulk-scope-wrap {gap: 8px;}
.tmd-bulk-scope {appearance: none; border: 1px solid #2f3336; border-radius: 8px; background: #000; color: #e7e9ea; font: 13px/1.2 system-ui, -apple-system, sans-serif; padding: 5px 28px 5px 10px; outline: none; cursor: pointer; background-image: url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2212%22 height=%2212%22 viewBox=%220 0 24 24%22><path d=%22M6 9l6 6 6-6%22 fill=%22none%22 stroke=%22%2371767b%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22/></svg>"); background-repeat: no-repeat; background-position: right 8px center;}
.tmd-bulk-scope:focus {border-color: #1d9bf0;}
.tmd-bulk-opt-num {gap: 8px;}
.tmd-bulk-opt-num .tmd-settings-number {width: 72px;}
.tmd-bulk-chunk-fields, .tmd-bulk-limit-fields {display: inline-flex; flex-wrap: wrap; gap: 8px 14px; align-items: center;}
.tmd-bulk-warn {display: none; width: 100%; font-size: 12px; line-height: 1.35; color: #e7a238;}
.tmd-bulk-hint {width: 100%; font-size: 11px; line-height: 1.35; color: #71767b;}
/* Stack above X's bottom-right FABs (chat + companion), matching their circular size/spacing. */
.tmd-bulk-fab {position: fixed; right: 20px; bottom: calc(20px + 52px + 16px + 52px + 16px); z-index: 9991; display: none; align-items: center; justify-content: center; width: 52px; height: 52px; margin: 0; padding: 0; border: 0; border-radius: 9999px; background: #1d9bf0; color: #fff; box-shadow: rgba(0,0,0,0.08) 0px 8px 28px, rgba(0,0,0,0.2) 0 0 1px; cursor: pointer; transition: background 0.15s ease, transform 0.15s ease; overflow: visible;}
.tmd-bulk-fab:hover {background: #1a8cd8;}
.tmd-bulk-fab:active {transform: scale(0.96);}
.tmd-bulk-fab-icon {width: 22px; height: 22px; display: block;}
.tmd-bulk-fab-status {display: none; position: absolute; top: 2px; right: 2px; width: 10px; height: 10px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 2px #1d9bf0;}
.tmd-bulk-fab-running {background: #1d9bf0;}
.tmd-bulk-fab-running .tmd-bulk-fab-icon {animation: tmd-spin 1s linear infinite;}
.tmd-bulk-fab-running .tmd-bulk-fab-status {display: block;}
@media (max-width: 700px) {
  .tmd-bulk-fab {right: 16px; bottom: calc(16px + 48px + 12px + 48px + 12px); width: 48px; height: 48px;}
  .tmd-bulk-fab-icon {width: 20px; height: 20px;}
}
.tmd-notifier {display: none; position: fixed; left: 16px; bottom: 16px; color: #e7e9ea; background: #16181c; border: 1px solid #2f3336; border-radius: 12px; padding: 6px 4px; box-shadow: 0 8px 32px rgba(0,0,0,0.45);}
.tmd-notifier.running {display: flex; align-items: center;}
.tmd-notifier label {display: inline-flex; align-items: center; margin: 0 8px; color: #e7e9ea;}
.tmd-notifier label:before {content: " "; width: 32px; height: 16px; background-position: center; background-repeat: no-repeat;}
.tmd-notifier label:nth-child(1):before {background-image:url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22 viewBox=%220 0 24 24%22><path d=%22M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l4,4 q1,1 2,0 l4,-4 M12,3 v11%22 fill=%22none%22 stroke=%22%23e7e9ea%22 stroke-width=%222%22 stroke-linecap=%22round%22 /></svg>");}
.tmd-notifier label:nth-child(2):before {background-image:url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22 viewBox=%220 0 24 24%22><path d=%22M12,2 a1,1 0 0 1 0,20 a1,1 0 0 1 0,-20 M12,5 v7 h6%22 fill=%22none%22 stroke=%22%2371767b%22 stroke-width=%222%22 stroke-linejoin=%22round%22 stroke-linecap=%22round%22 /></svg>");}
.tmd-notifier label:nth-child(3):before {background-image:url("data:image/svg+xml;charset=utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2216%22 viewBox=%220 0 24 24%22><path d=%22M12,0 a2,2 0 0 0 0,24 a2,2 0 0 0 0,-24%22 fill=%22%23f66%22 stroke=%22none%22 /><path d=%22M14.5,5 a1,1 0 0 0 -5,0 l0.5,9 a1,1 0 0 0 4,0 z M12,17 a2,2 0 0 0 0,5 a2,2 0 0 0 0,-5%22 fill=%22%23fff%22 stroke=%22none%22 /></svg>");}
.tmd-down.tmd-img {position: absolute; right: 0; bottom: 0; display: none !important;}
.tmd-down.tmd-img > div {display: flex; border-radius: 99px; margin: 2px; background-color: rgba(255,255,255, 0.6);}
.tmd-down.tmd-img > div > div {display: flex; margin: 6px; color: #fff !important;}
.tmd-down.tmd-img:not(:hover) > div > div {filter: drop-shadow(0 0 1px #000);}
.tmd-down.tmd-img:hover > div > div {color: rgba(29, 161, 242, 1.0);}
:hover > .tmd-down.tmd-img, .tmd-img.loading, .tmd-img.completed, .tmd-img.failed {display: block !important;}
.tweet-detail-action-item {width: 20% !important;}
`,
    css_ss: `
/* show sensitive in media tab */
li[role="listitem"]>div>div>div>div:not(:last-child) {filter: none;}
li[role="listitem"]>div>div>div>div+div:last-child {display: none;}
`,
    svg: `
<g class="download"><path d="M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l4,4 q1,1 2,0 l4,-4 M12,3 v11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></g>
<g class="completed"><path d="M3,14 v5 q0,2 2,2 h14 q2,0 2,-2 v-5 M7,10 l3,4 q1,1 2,0 l8,-11" fill="none" stroke="#1DA1F2" stroke-width="2" stroke-linecap="round" /></g>
<g class="loading"><circle cx="12" cy="12" r="8" fill="none" stroke="#1DA1F2" stroke-width="3" opacity="0.3" /><path d="M12,4 a8,8 0 0 1 8,8" fill="none" stroke="#1DA1F2" stroke-width="3" stroke-linecap="round" /></g>
<g class="failed"><circle cx="12" cy="12" r="11" fill="#f33" stroke="currentColor" stroke-width="2" opacity="0.8" /><path d="M14,5 a1,1 0 0 0 -4,0 l0.5,9.5 a1.5,1.5 0 0 0 3,0 z M12,17 a2,2 0 0 0 0,4 a2,2 0 0 0 0,-4" fill="#fff" stroke="none" /></g>
`
  };
})();

TMD.earlyHide();
// @run-at document-start: body/head don't exist yet, so the rest waits for the DOM.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => TMD.init(), {once: true});
} else {
  TMD.init();
}
