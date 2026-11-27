// Service worker side of the break actions (see break-actions.js): when a commercial is auto-muted,
// play the chosen music in its tab, in the background unless switching to it is turned on. It fades
// in, and fades out before it pauses when the game is back (then switches back, if it switched).
//
// The running break lives in chrome.storage.session ('breakRun') because the service worker can be
// stopped mid-break. 'breakTabId' remembers the music tab (opened when the extension is switched on, or
// by a break) so the next break reuses it.

// Breaks start/end from a stream of state messages; run them one at a time so two quick
// messages can't open two tabs.
let breakQueue = Promise.resolve();
function queueBreak(fn) {
  breakQueue = breakQueue.then(fn).catch((err) => console.warn('break action:', err));
  return breakQueue;
}

// Called with every state the offscreen document reports for the stream tab.
function onStreamState(state) {
  if (state.tabId == null) return;
  if (!state.stopped && state.muted && state.override !== 'manual') queueBreak(() => startBreak(state.tabId));
  else if (state.stopped || !state.muted) queueBreak(() => endBreak());
}

async function startBreak(streamTabId) {
  const { breakRun } = await chrome.storage.session.get('breakRun');
  if (breakRun) return;
  const cfg = await getBreakSettings();
  const mode = breakMode(cfg.mode);
  if (mode.id === 'none') return;
  const streamTab = await chrome.tabs.get(streamTabId).catch(() => null);
  if (!streamTab) return;

  // Only take you away from the game if you're watching it.
  const doSwitch = cfg.switchToMusic && streamTab.active;
  let tab = null;
  let opened = false;
  if (mode.id === 'tab') {
    tab = await findChosenTab(cfg.tab);
    if (!tab) return;
  } else {
    const url = normalizeUrl(cfg[mode.field]);
    if (!url) return;
    tab = await reusableTab(url);
    if (!tab) {
      tab = await chrome.tabs.create({ url, windowId: streamTab.windowId, index: streamTab.index + 1, active: doSwitch });
      opened = true;
    }
  }
  if (doSwitch) await activate(tab);
  await chrome.storage.session.set({
    breakRun: { mode: mode.id, streamTabId, tabId: tab.id, switched: doSwitch, opened },
    ...(mode.id === 'tab' ? {} : { breakTabId: tab.id }),
  });
  if (!mode.media) return;
  if (opened) await waitForLoad(tab.id);
  // A tab opened ahead (prepareBreakTab()) hasn't played the link yet: its big play button starts it.
  const { breakTabFresh } = await chrome.storage.session.get('breakTabFresh');
  const fresh = opened || breakTabFresh === tab.id;
  const res = await runMedia(tab.id, fresh ? 'start' : 'play');
  if (res.playing) {
    if (fresh) await chrome.storage.session.set({ breakTabFresh: null });
    return;
  }
  // Chrome only lets a tab start sound on its own after you've clicked in it once (or if you play media
  // on that site a lot). Showing the tab doesn't change that, only your click does.
  if (!doSwitch) breakNote(`Music didn't start: press play once in the ${siteName(tab.url)} tab, then it starts on its own`);
}

// When the extension is switched on: open the music tab now (in the background, next to the stream), so
// the first break doesn't wait for it to load, and tell right away if it needs your click first, rather
// than in the middle of a commercial.
async function prepareBreakTab(streamTabId) {
  const cfg = await getBreakSettings();
  const mode = breakMode(cfg.mode);
  if (!mode.media) return;
  const streamTab = await chrome.tabs.get(streamTabId).catch(() => null);
  if (!streamTab) return;
  let tab;
  if (mode.id === 'tab') {
    tab = await findChosenTab(cfg.tab);
  } else {
    const url = normalizeUrl(cfg[mode.field]);
    if (!url) return;
    tab = await reusableTab(url);
    if (!tab) {
      tab = await chrome.tabs.create({ url, windowId: streamTab.windowId, index: streamTab.index + 1, active: false });
      await chrome.storage.session.set({ breakTabId: tab.id, breakTabFresh: tab.id });
      await waitForLoad(tab.id);
    }
  }
  if (!tab || (await tabActivated(tab.id))) return;
  breakNote(`For music during breaks: press play once in the ${siteName(tab.url)} tab next to this one`);
}

// Whether you've clicked in the tab since it loaded: until then Chrome won't let it start sound itself.
async function tabActivated(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => navigator.userActivation?.hasBeenActive ?? true });
    return r ? r.result !== false : true;
  } catch {
    return true; // can't tell
  }
}

function siteName(url) {
  try {
    const host = new URL(url).hostname.replace(/^(www|open|music)\./, '');
    return { 'spotify.com': 'Spotify', 'youtube.com': 'YouTube', 'soundcloud.com': 'SoundCloud' }[host] || host;
  } catch {
    return 'music';
  }
}

async function endBreak() {
  const { breakRun: run } = await chrome.storage.session.get('breakRun');
  if (!run) return;
  await chrome.storage.session.set({ breakRun: null });
  const cfg = await getBreakSettings();
  const mode = breakMode(run.mode);
  const tab = await chrome.tabs.get(run.tabId).catch(() => null);
  if (!tab) return;
  if (mode.media && cfg.pauseOnReturn) await runMedia(tab.id, 'pause');
  // Switch back only if you're still on the tab it switched to.
  if (run.switched && cfg.returnToGame && tab.active) {
    const streamTab = await chrome.tabs.get(run.streamTabId).catch(() => null);
    if (streamTab) await activate(streamTab);
  }
  if (cfg.closeOnReturn && run.opened) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    await chrome.storage.session.set({ breakTabId: null });
  }
}

async function activate(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  const win = await chrome.windows.getLastFocused().catch(() => null);
  if (!win || win.id !== tab.windowId) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}

// The tab opened in an earlier break, if it's still on the same site. For Spotify, any open web player:
// there's only one, and it's the one you've clicked play in (reloading the extension forgets breakTabId).
async function reusableTab(url) {
  const host = (u) => {
    try {
      return new URL(u).hostname;
    } catch {
      return null;
    }
  };
  const { breakTabId } = await chrome.storage.session.get('breakTabId');
  const tab = breakTabId != null ? await chrome.tabs.get(breakTabId).catch(() => null) : null;
  if (tab && tab.url && host(tab.url) === host(url)) return tab;
  if (host(url) !== 'open.spotify.com') return null;
  const [any] = await chrome.tabs.query({ url: 'https://open.spotify.com/*' }).catch(() => []);
  if (any) await chrome.storage.session.set({ breakTabId: any.id });
  return any || null;
}

// Tab ids don't survive a browser restart, so fall back to the saved URL.
async function findChosenTab(saved) {
  if (!saved) return null;
  const byId = saved.id != null ? await chrome.tabs.get(saved.id).catch(() => null) : null;
  if (byId) return byId;
  const [byUrl] = saved.url ? await chrome.tabs.query({ url: saved.url.split('#')[0] }).catch(() => []) : [];
  return byUrl || null;
}

function waitForLoad(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done(), done);
  });
}

// Runs breakMediaControl() in every frame of the tab. Returns { playing, blocked } over all frames:
// playing = music is actually sounding; blocked = Chrome refused to start it (autoplay rules).
// Runs in the page's own context ('MAIN'), so it also reaches players that aren't in the page's
// elements (Spotify's), see breakMediaControl().
async function runMedia(tabId, action) {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: breakMediaControl, args: [action] });
    const rs = res.map((r) => r.result || {});
    return { playing: rs.some((r) => r.playing), blocked: rs.some((r) => r.blocked) };
  } catch {
    return { playing: false, blocked: false }; // e.g. the tab navigated to a page scripts can't run on
  }
}

// Short note on the stream's on-screen badge.
function breakNote(text) {
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'flash', text }).catch(() => {});
}

// Runs inside the music tab (every frame). action: 'start' (just opened), 'play' (resume), 'pause',
// 'status' (only report). Media elements it pauses are marked, so resuming restarts exactly those. The
// music fades in when it starts and fades out before it pauses (FADE_*).
// Returns { playing, blocked } (see runMedia()).
async function breakMediaControl(action) {
  // Short fades. A background tab is only kept at full speed while it makes sound (Chrome slows its timers
  // to about once a second otherwise), so the fade-in starts at FADE_FROM, not silence, and both follow
  // the clock rather than counting steps.
  const FADE_IN_MS = 600;
  const FADE_OUT_MS = 1000;
  const FADE_FROM = 0.3; // share of the full volume the music starts at
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MARK = 'data-commercial-mute-paused';
  const spotify = location.hostname === 'open.spotify.com';

  // Volume before a fade, so it's restored exactly (also when a fade is cut short by the next one).
  const full = (window.__commercialMuteVolume ||= new WeakMap());

  // Players kept outside the page's elements (Spotify's) are only reachable when they play: remember
  // every media element that's played from now on, and whether Chrome refused to start one. While a
  // start is pending (__commercialMuteQuiet), it starts at the fade's first level. Installed once per
  // page (and again by a newer version of this code, on top).
  if (window.__commercialMuteHook !== 2) {
    window.__commercialMuteHook = 2;
    const seen = (window.__commercialMuteMedia ||= new Set());
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      seen.add(this);
      if (window.__commercialMuteQuiet && !full.has(this)) {
        full.set(this, this.volume);
        this.volume = this.volume * FADE_FROM;
      }
      const p = play.apply(this, args);
      if (p && p.catch) p.catch((e) => { if (e && e.name === 'NotAllowedError') window.__commercialMuteBlocked = true; });
      return p;
    };
  }
  const media = () => [...new Set([...document.querySelectorAll('video, audio'), ...window.__commercialMuteMedia])];
  // Actually sounding: in a tab Chrome holds back (never on screen) a player can be "playing" with no
  // data, and Spotify reports "playing" even when Chrome refused to start it.
  const playing = () => media().filter((m) => !m.paused && m.readyState >= 3);
  const status = () => ({ playing: playing().length > 0, blocked: !!window.__commercialMuteBlocked });

  const fadeTo = async (els, up) => {
    for (const m of els) if (!full.has(m)) full.set(m, m.volume);
    const from = els.map((m) => m.volume);
    const ms = up ? FADE_IN_MS : FADE_OUT_MS, t0 = performance.now();
    for (let t = 0; t < 1; ) {
      await sleep(40);
      t = Math.min(1, (performance.now() - t0) / ms);
      els.forEach((m, j) => {
        const to = up ? full.get(m) : 0;
        m.volume = Math.max(0, Math.min(1, from[j] + (to - from[j]) * t));
      });
    }
  };
  const restore = (els) => {
    for (const m of els) {
      if (full.has(m)) m.volume = full.get(m);
      full.delete(m);
    }
  };
  // Waits for the music to sound, then fades it in from FADE_FROM (not awaited, so it's reported at once).
  // Stops waiting once Chrome refused to start it, and soon in a tab you haven't clicked in yet (Chrome
  // most likely won't let it start, so you're told quickly).
  const fadeInWhenPlaying = async () => {
    const t0 = performance.now(), wait = navigator.userActivation?.hasBeenActive === false ? 2000 : 5000;
    while (!playing().length && !window.__commercialMuteBlocked && performance.now() - t0 < wait) await sleep(100);
    window.__commercialMuteQuiet = false;
    const els = playing();
    // Gave up: a player turned down at its start (still loading) gets its volume back, not stuck at FADE_FROM.
    if (!els.length) restore(media());
    for (const m of els) {
      if (!full.has(m)) {
        full.set(m, m.volume);
        m.volume *= FADE_FROM;
      }
    }
    if (els.length) fadeTo(els, true).then(() => restore(els));
    return status();
  };

  if (action === 'status') return status();

  if (action === 'pause') {
    const els = playing();
    await fadeTo(els, false);
    if (spotify && navigator.mediaSession.playbackState === 'playing') {
      document.querySelector('[data-testid="control-button-playpause"]')?.click();
    }
    for (const m of els) {
      if (!m.paused) {
        if (m.isConnected) m.setAttribute(MARK, '');
        m.pause();
      }
    }
    await sleep(300);
    restore(els); // its own volume again, for when it's resumed (or played by you)
    // Mini player: Chrome opens one when a playing tab is switched away from (the first break shows the
    // music tab for a moment). The game is back, so it goes too.
    try {
      window.documentPictureInPicture?.window?.close(); // Spotify's mini player
    } catch {}
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); // a video's
    return status();
  }

  window.__commercialMuteBlocked = false;
  if (spotify) {
    if (window !== window.top) return status();
    if (playing().length) return status();
    // Spotify already thinks it's playing (e.g. held back by Chrome): pressing the button would pause it.
    if (navigator.mediaSession.playbackState === 'playing') return fadeInWhenPlaying();
    // The player loads after the page; give it a few seconds.
    for (let i = 0; i < 20; i++) {
      const big = action === 'start' && document.querySelector('[data-testid="action-bar-row"] [data-testid="play-button"]');
      const ctl = document.querySelector('[data-testid="control-button-playpause"]');
      if (big || ctl) {
        window.__commercialMuteQuiet = true; // the player it starts begins at FADE_FROM (see the play hook)
        (big || ctl).click();
        return fadeInWhenPlaying();
      }
      await sleep(500);
    }
    return status();
  }

  // Wait for the page's player to appear (YouTube builds it after load).
  for (let i = 0; i < 20 && !media().length; i++) await sleep(500);
  if (!media().length || playing().length) return status();
  const marked = media().filter((m) => m.hasAttribute(MARK));
  const targets = marked.length ? marked : media().filter((m) => m.paused && (m.currentSrc || m.srcObject)).slice(0, 1);
  window.__commercialMuteQuiet = true;
  for (const m of targets) {
    m.removeAttribute(MARK);
    m.play().catch(() => {}); // refused by autoplay rules until you've clicked play in that tab once
  }
  return fadeInWhenPlaying();
}
