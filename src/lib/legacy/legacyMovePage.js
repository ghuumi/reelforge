/* Move page for the old ReelForge origin (https://ghuumiruma.github.io). Standalone: no imports or network access.
   It runs after legacyExport.js (loaded with REELFORGE_LEGACY_AUTO = false), reads what this browser saved for
   ReelForge and hands a normal backup to Reelly? through postMessage, or downloads it. */
(() => {
  const APP_ORIGIN = 'https://ghuumi.github.io';
  const APP_URL = APP_ORIGIN + '/reelforge/';
  const PROTOCOL = 'reelforge-move';
  const VERSION = 1;
  const READY_MS = 45_000;
  const RECEIVED_MS = 15_000;
  const doc = document;

  let backup = null;
  let summary = null;
  let app = null;
  let opened = null;
  let waiting = null;

  const style = doc.createElement('style');
  style.textContent = `
    :root { color-scheme: dark; }
    body { margin: 0; background: #0b0b0f; color: #f2f2f5; font: 16px/1.5 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
    main { max-width: 34rem; margin: 0 auto; padding: 2.5rem 1.25rem 3rem; }
    h1 { font-size: 1.6rem; line-height: 1.25; margin: 0 0 1rem; }
    h1:focus { outline: none; }
    p { margin: 0 0 1rem; color: #c9c9d3; }
    ul { margin: 0 0 1.5rem; padding: 1rem 1.25rem; list-style: none; background: #17171f; border-radius: 14px; }
    li { padding: .25rem 0; font-weight: 600; }
    button, a.button { display: block; box-sizing: border-box; width: 100%; margin: 0 0 .75rem; padding: .9rem 1rem; border-radius: 14px;
      border: 1px solid #3a3a48; background: #1d1d27; color: inherit; font: inherit; font-weight: 700; text-align: center; text-decoration: none; cursor: pointer; }
    button.primary, a.button.primary { background: #ff3d6e; border-color: #ff3d6e; color: #fff; }
    button:focus-visible, a:focus-visible { outline: 3px solid #8ab4ff; outline-offset: 2px; }
    .note { font-size: .9rem; color: #9a9aa8; }
    .error { color: #ff8a8a; }
  `;
  doc.head.append(style);

  const root = doc.createElement('main');
  root.setAttribute('aria-live', 'polite');
  doc.body.append(root);

  function h(tag, attrs, ...children) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'onclick') node.addEventListener('click', value);
      else node.setAttribute(key, value);
    }
    for (const child of children) if (child !== null && child !== undefined && child !== false) node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
    return node;
  }

  function show(title, ...nodes) {
    const heading = h('h1', { tabindex: '-1' }, title);
    root.replaceChildren(heading, ...nodes);
    try { heading.focus(); } catch { /* focus is best-effort */ }
  }

  const plural = (count, one, many) => count + ' ' + (count === 1 ? one : many);
  function bytes(size) {
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
    let value = size;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return (unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)) + ' ' + units[unit];
  }
  const fileName = () => 'ReelForge-old-website-' + new Date().toISOString().slice(0, 10) + '.rfbackup';
  const restoreSteps = 'Then open Reelly?, choose Back up and restore → Restore from a backup, and pick that file.';

  function post(target, message) {
    try {
      target.postMessage(Object.assign({ protocol: PROTOCOL, version: VERSION }, message), APP_ORIGIN);
      return true;
    } catch (error) {
      console.warn('ReelForge: could not reach Reelly?', error);
      return false;
    }
  }

  function wait(kind, ms, onTimeout) {
    if (waiting) clearTimeout(waiting.timer);
    waiting = { kind, timer: setTimeout(() => { waiting = null; onTimeout(); }, ms) };
  }

  function stopWaiting() {
    if (waiting) clearTimeout(waiting.timer);
    waiting = null;
  }

  function download() {
    const name = fileName();
    const url = URL.createObjectURL(backup);
    const link = h('a', { href: url, download: name });
    doc.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    stopWaiting();
    show('Backup file saved',
      h('p', null, 'Look for ' + name + ' in your downloads. ' + restoreSteps),
      h('a', { class: 'button primary', href: APP_URL }, 'Open Reelly?'),
      h('button', { type: 'button', onclick: found }, 'Back'),
      h('p', { class: 'note' }, 'The file holds your projects and videos, so keep it private.'));
  }

  function unanswered(title) {
    show(title,
      h('p', null, 'Download a backup file instead. ' + restoreSteps),
      h('button', { type: 'button', class: 'primary', onclick: download }, 'Download a backup file'),
      h('button', { type: 'button', onclick: move }, 'Try again'));
  }

  function deliver() {
    if (!post(app, { kind: 'backup', backup, name: fileName() })) {
      unanswered('Reelly? didn’t answer');
      return;
    }
    show('Sending to Reelly?…', h('p', null, 'Keep this page open for a moment.'));
    wait('received', RECEIVED_MS, () => unanswered('Reelly? didn’t answer'));
  }

  function move() {
    if (app && !app.closed) {
      deliver();
      return;
    }
    opened = window.open(APP_URL, '_blank');
    if (!opened) {
      unanswered('Your browser blocked the new tab');
      return;
    }
    show('Opening Reelly?…',
      h('p', null, 'Keep this page open. Reelly? opens in a new tab and asks for your projects.'),
      h('button', { type: 'button', onclick: download }, 'Download a backup file instead'));
    wait('ready', READY_MS, () => unanswered('Reelly? didn’t answer'));
  }

  function sent() {
    show('Sent to Reelly?',
      h('p', null, 'Switch to Reelly?. It shows what’s in the backup, then tap Restore to add everything.'),
      h('p', { class: 'note' }, 'Your projects also stay in this browser, so you can do this again any time.'),
      h('a', { class: 'button', href: APP_URL }, 'Open Reelly?'));
    // A tab Reelly? opened can close itself, which takes the user straight back to the restore preview.
    if (app === window.opener) setTimeout(() => { try { window.close(); } catch { /* stays open */ } }, 1200);
  }

  function found() {
    const rows = [
      summary.projects && plural(summary.projects, 'project', 'projects'),
      summary.media && plural(summary.media, 'video, photo or audio file', 'videos, photos and audio files'),
      summary.clips && plural(summary.clips, 'library clip', 'library clips'),
      summary.newsroomTakes && plural(summary.newsroomTakes, 'Newsroom take', 'Newsroom takes'),
      summary.bytes && bytes(summary.bytes) + ' in total',
    ].filter(Boolean);
    show('Your ReelForge projects are still here',
      h('p', null, 'This browser kept them at ReelForge’s old address. Send them to Reelly?, the new app, to keep editing.'),
      h('ul', null, ...rows.map((row) => h('li', null, row))),
      h('button', { type: 'button', class: 'primary', onclick: move }, 'Move them to Reelly?'),
      h('button', { type: 'button', onclick: download }, 'Download a backup file instead'),
      h('p', { class: 'note' }, 'Nothing is deleted here. Reelly? shows what’s in the backup and adds it only when you tap Restore.'));
  }

  function empty() {
    show('No ReelForge projects in this browser',
      h('p', null, 'This page can only see what this browser saved for ReelForge. Open it in the browser where you used ReelForge before. On a phone that’s usually Chrome. If you added ReelForge to your Home screen, open that icon.'),
      h('p', null, 'Used ReelForge on more than one phone or computer? Open this page on each of them.'),
      h('a', { class: 'button', href: APP_URL }, 'Open Reelly?'));
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.origin !== APP_ORIGIN || typeof data !== 'object' || data === null || data.protocol !== PROTOCOL || data.version !== VERSION) return;
    if (data.kind === 'ready') {
      if (!event.source || (event.source !== window.opener && event.source !== opened)) return;
      app = event.source;
      if (waiting && waiting.kind === 'ready') {
        stopWaiting();
        deliver();
      }
    } else if (data.kind === 'received' && event.source === app && waiting && waiting.kind === 'received') {
      stopWaiting();
      sent();
    }
  });

  async function load() {
    show('Looking for your ReelForge projects…', h('p', null, 'This takes a moment.'));
    if (window.opener) post(window.opener, { kind: 'hello' });
    const exporter = globalThis.reelforgeLegacyExport;
    try {
      if (typeof exporter !== 'function') throw new Error('The export script did not load.');
      summary = null;
      backup = await exporter({ download: false, onSummary: (value) => { summary = value; } });
    } catch (error) {
      console.error('ReelForge: could not read the saved data', error);
      show('Couldn’t read ReelForge’s saved data',
        h('p', { class: 'error' }, 'Nothing was changed. Close other ReelForge tabs, then try again.'),
        h('button', { type: 'button', class: 'primary', onclick: () => void load() }, 'Try again'));
      return;
    }
    if (!summary || !(summary.projects || summary.media || summary.clips || summary.newsroomTakes)) empty();
    else found();
  }

  globalThis.reelforgeMoveLoaded = load();
})();
