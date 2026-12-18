/**
 * app.js — Application bootstrap.
 *
 * boot() is called once by main.js after authentication succeeds.
 * It wires up the tab navigation, registers the Service Worker, and
 * kicks off all feature modules in parallel (weather, transit, background
 * image, todo list, colour picker).
 *
 * updateLocalStatus() polls the local server every 30 seconds and updates
 * the green/grey status dot in the top-right corner of the home screen.
 */

import { loadWeather }         from './modules/weather.js';
import { loadTransit }         from './modules/transit.js';
import { setFamilyBackground } from './modules/background.js';
import { initTodo }            from './modules/todo.js';
import { initSwatch }          from './modules/swatch.js';
import { initPhotos }          from './modules/photos.js';
import { initHauschat }        from './modules/hauschat.js';
import { initInfo, setSwError } from './modules/info.js';
import { initAudiotest }       from './modules/audiotest.js';
import { initAi }             from './modules/ai.js';
import { initShare }          from './modules/share.js';
import { initScan }           from './modules/scan.js';
import { initAdminBoard }     from './modules/adminboard.js';
import { loadSiteConfig, getSiteConfig } from './siteConfig.js';
import { isLocalAvailable }    from './localBridge.js';
import { hasRole }             from './auth.js';

/**
 * Applies role-based UI visibility. Any element with a data-min-role attribute
 * is hidden when the device's current role is below that minimum. Called once
 * on boot, and again whenever auth.js fires `pwa:role-changed` (e.g. after a
 * background /api/whoami succeeded and learned the device was promoted).
 *
 * The server enforces the same rules — this is purely a UX nicety so users
 * don't see menu entries that would just give them a 403.
 */
function applyRoleVisibility() {
  document.querySelectorAll('[data-min-role]').forEach(el => {
    el.hidden = !hasRole(el.dataset.minRole);
  });
}

export async function boot() {
  applyRoleVisibility();
  // Re-apply whenever the role changes (admin promotion, cold-start retry).
  window.addEventListener('pwa:role-changed', applyRoleVisibility);
  const { show: showPage, saved: initialPage } = initTabs();

  // Register the Service Worker for offline caching of the app shell.
  // The app works without a SW, so a failure is not fatal — but it is logged
  // and remembered so the Info page can show why offline start is unavailable.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(err => {
      setSwError(err);
      console.warn('Service worker registration failed:', err);
    });
    // The SW posts {type:'open-hauschat'} when the user taps a chat
    // notification on a window that's already focused. Route to Hauschat.
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data?.type === 'open-hauschat') {
        window.dispatchEvent(new CustomEvent('pwa:navigate', { detail: 'hauschat' }));
      }
      if (e.data?.type === 'open-ai') {
        window.dispatchEvent(new CustomEvent('pwa:navigate', { detail: 'ai' }));
      }
    });
  }
  // Also handle direct URL navigation via "./#hauschat" / "./#ai" (notificationclick fallback).
  if (location.hash === '#hauschat') {
    window.dispatchEvent(new CustomEvent('pwa:navigate', { detail: 'hauschat' }));
  }
  if (location.hash === '#ai') {
    window.dispatchEvent(new CustomEvent('pwa:navigate', { detail: 'ai' }));
  }

  // Weather and departures need the location config from the local server.
  // Fetch it (cached after the first home-network visit), then start them.
  loadSiteConfig().then(() => { loadWeather(); loadTransit(); });
  setInterval(locationTick, 60_000); // refresh config + departures every minute

  setFamilyBackground(document.getElementById('family-bg'));
  initTodo();
  initSwatch();
  initPhotos();
  initHauschat();
  initInfo();
  initAudiotest();
  initAi();
  initShare();
  initScan();
  initAdminBoard();

  // Restore the last-open page only now — every subapp's `pwa:page`
  // listener is registered by this point. Firing it from inside initTabs()
  // (i.e. before initAi() etc. ran) silently dropped the cold-boot signal
  // that ai.js's resumePendingJob() needs to re-attach to a still-running
  // server job: the KI-Assistent answer would keep generating on the
  // server but the UI stayed stuck on the "thinking" cursor forever,
  // reading as "the message disappeared".
  showPage(initialPage);

  // Show initial server status, then refresh every 30 s (matches health-check TTL).
  updateLocalStatus();
  setInterval(updateLocalStatus, 30_000);
}

/**
 * Runs every 60 seconds: refreshes the site config so weather and departures
 * start working as soon as the device reaches the home network, then reloads
 * the departures. Weather is reloaded only when the config first arrives.
 */
async function locationTick() {
  const hadConfig = !!getSiteConfig();
  await loadSiteConfig();
  if (!hadConfig && getSiteConfig()) loadWeather();
  loadTransit();
}

/**
 * Checks whether the local WLAN server is reachable and updates the
 * status dot (#local-status) with CSS classes 'online' or 'offline'.
 */
async function updateLocalStatus() {
  const online = await isLocalAvailable();

  const el = document.getElementById('local-status');
  if (el) {
    el.classList.toggle('online',  online);
    el.classList.toggle('offline', !online);
    el.title = online ? 'Local server: Online' : 'Local server: Offline';
  }

  // Subapps listen for this to show their ultrasound option only when the
  // home server is NOT reachable — ultrasound is the no-server fallback.
  window.dispatchEvent(new CustomEvent('pwa:server', { detail: online }));
}

// Subpages are opened from a menu rather than the tab bar (the colour picker
// and Hauschat, from the "Diverses" menu). The value is the tab that stays
// highlighted while the subpage is open.
const SUBPAGE_OWNER = { color: 'diverses', hauschat: 'diverses', ai: 'diverses', share: 'diverses', scan: 'diverses', info: 'diverses', adminboard: 'diverses' };

/**
 * Sets up the bottom tab bar and the subpage navigation.
 *
 * Tab buttons (.tab-btn[data-page]) switch between the top-level pages.
 * Menu items ([data-subpage]) open a subpage. Back buttons ([data-back])
 * return from a subpage to its owning tab page. The current page — tab OR
 * subpage — is stored in localStorage, so a reload restores exactly where
 * the user was (e.g. inside the colour picker, not the Diverses menu).
 */
function initTabs() {
  const tabBtns = document.querySelectorAll('.tab-btn');
  const pages   = document.querySelectorAll('.page');

  /** Shows the given page, highlights its owning tab, and remembers it. */
  function show(name) {
    pages.forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
    const ownerTab = SUBPAGE_OWNER[name] ?? name;
    tabBtns.forEach(t => t.classList.toggle('active', t.dataset.page === ownerTab));
    localStorage.setItem('pwa.page', name);
    // Notify subapps (todo, photos) so they can refresh on tab activation.
    window.dispatchEvent(new CustomEvent('pwa:page', { detail: name }));
  }

  // Restore the page the user last had open (tab or subpage). 'pwa.tab' is
  // the older key, kept so existing installs migrate cleanly. Falls back to
  // "home" if the stored page no longer exists OR the user's current role
  // doesn't allow it (e.g. demoted Family → Visitor while last on Fotos).
  let saved = localStorage.getItem('pwa.page') || localStorage.getItem('pwa.tab') || 'home';
  if (!document.getElementById('page-' + saved)) saved = 'home';
  // If a tab/menu element for this page has data-min-role that the current
  // role doesn't meet, bounce back to home.
  const ownerName = SUBPAGE_OWNER[saved] ?? saved;
  const owner     = document.querySelector(`[data-page="${ownerName}"], [data-subpage="${saved}"]`);
  if (owner && owner.dataset.minRole && !hasRole(owner.dataset.minRole)) saved = 'home';

  // External navigation requests (e.g., SW notification tap fires this).
  window.addEventListener('pwa:navigate', e => {
    if (typeof e.detail === 'string' && document.getElementById('page-' + e.detail)) {
      show(e.detail);
    }
  });

  tabBtns.forEach(btn => {
    btn.addEventListener('click', () => show(btn.dataset.page));
  });

  // Menu items open a subpage; back buttons return to a tab page.
  document.querySelectorAll('[data-subpage]').forEach(el => {
    el.addEventListener('click', () => show(el.dataset.subpage));
  });
  document.querySelectorAll('[data-back]').forEach(el => {
    el.addEventListener('click', () => show(el.dataset.back));
  });

  // `show(saved)` is deliberately NOT called here — see the call site in
  // boot(), which fires it only after every subapp's own `pwa:page`
  // listener is registered.
  return { show, saved };
}
