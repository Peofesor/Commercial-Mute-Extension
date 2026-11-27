// On-screen badge in the stream tab: shows when a commercial is muted, with override buttons.
// Injected into every frame; only one frame shows it:
//   - the frame whose fullscreen element is the player (works with fullscreen iframes), or
//   - the top frame when nothing is fullscreen.

(() => {
  if (window.__commercialMuteBadge) return;
  window.__commercialMuteBadge = true;

  // Reloading the extension cuts the badge already on the page off from it: it stays, frozen in its last
  // state (e.g. "Commercial: muted"), and the detector would learn it as a graphic. This injection runs
  // apart from it, so it removes it; an orphaned badge also removes itself (alive()).
  const MARKER = 'data-commercial-mute-badge';
  const removeOrphans = () => {
    for (const el of document.querySelectorAll(`[${MARKER}]`)) if (el !== host) el.remove();
  };
  const alive = () => {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };

  const FLASH_MS = 3500;
  let state = null;
  let flash = null;
  let flashTimer = null;

  const host = document.createElement('div');
  host.setAttribute(MARKER, '');
  host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; top: 16px; right: 16px;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .box { font: 13px/1.35 system-ui, -apple-system, Segoe UI, sans-serif; color: #fff;
        background: rgba(20, 22, 26, 0.88); border: 1px solid rgba(255,255,255,0.14); border-radius: 10px;
        padding: 8px 10px; box-shadow: 0 6px 24px rgba(0,0,0,0.35); display: flex; align-items: center; gap: 10px;
        backdrop-filter: blur(6px); max-width: 420px; }
      .box[hidden] { display: none; }
      .icon { font-size: 18px; }
      .title { font-weight: 650; }
      .sub { color: rgba(255,255,255,0.65); font-size: 11.5px; }
      .btns { display: flex; gap: 6px; margin-left: 4px; }
      button { all: unset; cursor: pointer; font: 12px system-ui, sans-serif; color: #fff; padding: 4px 9px;
        border-radius: 6px; background: rgba(255,255,255,0.12); white-space: nowrap; }
      button:hover { background: rgba(255,255,255,0.22); }
      button.primary { background: #d33; }
      button.primary:hover { background: #e44; }
      .muted { border-color: rgba(221, 51, 51, 0.7); }
      .mini { padding: 3px; gap: 0; opacity: 0.4; transition: opacity 0.15s; }
      .mini:hover { opacity: 1; }
      .mini .icon, .mini .title, .mini .sub { display: none; }
      .mini .btns { margin-left: 0; }
    </style>
    <div class="box" hidden>
      <span class="icon"></span>
      <div><div class="title"></div><div class="sub"></div></div>
      <div class="btns"></div>
    </div>`;
  const box = root.querySelector('.box');
  const icon = root.querySelector('.icon');
  const title = root.querySelector('.title');
  const sub = root.querySelector('.sub');
  const btns = root.querySelector('.btns');

  function send(action) {
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'override', action }).catch(() => {});
  }

  function button(label, action, primary) {
    const b = document.createElement('button');
    b.textContent = label;
    if (primary) b.className = 'primary';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      send(action);
    });
    return b;
  }

  function container() {
    const fs = document.fullscreenElement;
    if (fs) return fs.tagName === 'IFRAME' || fs.tagName === 'VIDEO' ? null : fs;
    return window === window.top ? document.documentElement : null;
  }

  function place() {
    const c = alive() ? container() : null; // orphaned (extension reloaded): gone for good
    if (!c) host.remove();
    else if (host.parentNode !== c) c.appendChild(host);
    if (c) removeOrphans();
  }

  function render() {
    place();
    btns.replaceChildren();
    box.classList.remove('muted', 'mini');
    if (!state || state.stopped) {
      box.hidden = true;
      report();
      return;
    }
    if (state.muted) {
      box.classList.add('muted');
      icon.textContent = '🔇';
      title.textContent = state.markedAd ? 'Marked as ad: muted' : state.override === 'manual' ? 'Muted (by you)' : 'Commercial: muted';
      sub.textContent = flash || 'Alt+Shift+M to unmute'; // e.g. the break music didn't start
      btns.append(button('Unmute', 'toggle', true), button('Wrong!', 'wrong'), button('Pause auto', 'pause'));
    } else if (flash) {
      icon.textContent = '🔊';
      title.textContent = flash;
      sub.textContent = '';
      if (flash.startsWith('Back to the game')) btns.append(button('Wrong!', 'wrong'));
    } else if (state.autoEnabled === false) {
      icon.textContent = '⏸';
      title.textContent = 'Auto-mute paused';
      sub.textContent = 'Alt+Shift+P to resume';
      btns.append(button('Resume', 'resume', true));
    } else {
      // Sound on: just a faded button, for the commercials it doesn't catch yet (the first ones).
      box.classList.add('mini');
      const b = button('Mark ad', 'mark-ad');
      b.title = 'A commercial is playing: mute it and learn its sound';
      btns.append(b);
    }
    box.hidden = false;
    report();
  }

  // The badge is part of the captured tab and stays put, so the detector would learn it as a graphic.
  // The frame showing it reports where it is (share of the viewport); null once it's gone.
  let reported = null;
  function report() {
    const shown = host.isConnected && !box.hidden;
    let rect = null;
    if (shown) {
      const r = box.getBoundingClientRect(), vw = window.innerWidth || 1, vh = window.innerHeight || 1;
      if (r.width && r.height) rect = { x0: r.left / vw, y0: r.top / vh, x1: r.right / vw, y1: r.bottom / vh };
    }
    const key = rect ? [rect.x0, rect.y0, rect.x1, rect.y1].map((v) => v.toFixed(3)).join() : null;
    if (key === reported) return;
    reported = key;
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'badge-rect', rect }).catch(() => {});
  }
  new ResizeObserver(report).observe(box);
  window.addEventListener('resize', report);

  function showFlash(text) {
    flash = text;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flash = null;
      render();
    }, text.length > 45 ? 2.5 * FLASH_MS : FLASH_MS); // longer notes need longer to read
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.target !== 'badge') return;
    const prev = state;
    state = msg.state;
    if (state.flash) showFlash(state.flash);
    else if (prev && prev.muted && !state.muted && state.autoEnabled !== false) {
      showFlash(state.override === 'skip' ? 'Unmuted for the rest of this break' : 'Back to the game');
    }
    render();
  });

  // While a tab is captured, Chrome keeps page fullscreen inside the tab (taskbar and address bar stay
  // visible). The top frame tells the service worker, which puts the whole window into fullscreen.
  // The top document's fullscreenElement is set even when a player iframe went fullscreen.
  function reportFullscreen() {
    if (window !== window.top) return;
    chrome.runtime.sendMessage({ target: 'sw', type: 'page-fullscreen', on: !!document.fullscreenElement }).catch(() => {});
  }

  document.addEventListener('fullscreenchange', () => {
    render();
    reportFullscreen();
  });
})();
