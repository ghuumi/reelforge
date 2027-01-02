#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';

// Two seconds of VP8, red until 0.5 s and green after. A correctly trimmed project opens on green.
const video = readFileSync(new URL('./upgrade.webm', import.meta.url)).toString('base64');

/** How long one DevTools command may go unanswered before it counts as lost. */
const CALL_TIMEOUT_MS = 20_000;
/** How long the WebView may take to list its DevTools targets or open a DevTools socket. */
const CONNECT_TIMEOUT_MS = 10_000;

const adb = (...argv) => execFileSync('adb', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const adbQuiet = (...argv) => {
  try {
    return { ok: true, output: adb(...argv) };
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() };
  }
};

export function requestsInstallPackages(packageDump) {
  const lines = packageDump.split('\n');
  const start = lines.findIndex(line => /^\s*requested permissions:\s*$/.test(line));
  if (start < 0) throw new Error('Package dump has no requested permissions section.');
  const indent = lines[start].match(/^[ \t]*/)[0].length;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (line.match(/^[ \t]*/)[0].length <= indent) break;
    // A listed permission may be followed by flags, as in "android.permission.NAME: restricted=true".
    if (line.trim().split(/[\s:]/)[0] === 'android.permission.REQUEST_INSTALL_PACKAGES') return true;
  }
  return false;
}

function verifyInstallPermission(packageName, expected) {
  const actual = requestsInstallPackages(adb('shell', 'dumpsys', 'package', packageName));
  if (actual !== expected) throw new Error(`${packageName} install-package permission: expected ${expected}, got ${actual}.`);
}

function withTimeout(promise, ms, label) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} took longer than ${ms} ms.`)), ms);
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Repeats `operation` until it returns something other than false or null, or `timeoutMs` passes. */
export async function retry(label, operation, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      // An attempt gets only the time that is left, so one that never settles can't outlast the deadline.
      const result = await withTimeout(Promise.resolve().then(operation), Math.max(1, end - Date.now()), label);
      if (result !== false && result !== null) return result;
    } catch (error) {
      last = error;
    }
    await sleep(500);
  }
  throw new Error(`${label} did not become ready.${last ? ` ${last.message ?? last}` : ''}`);
}

/**
 * One Chrome DevTools Protocol socket to the Reelly? WebView. Every wait on it ends: a socket that fails or closes,
 * or a command that gets no answer, rejects. Otherwise a dropped socket would leave a wait that never settles, and
 * once nothing else kept Node busy it would exit with code 13 (unsettled top-level await).
 */
export class DevTools {
  #socket;
  #opened;
  #closed = null;
  #id = 0;
  #pending = new Map();
  #logs;

  /** Opens a DevTools socket, failing as soon as it closes or after `timeoutMs`. */
  static async open(url, { logs = [], timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const devtools = new DevTools(url, logs);
    try {
      await withTimeout(devtools.#opened, timeoutMs, 'Opening the WebView DevTools socket');
    } catch (error) {
      devtools.close();
      throw error;
    }
    return devtools;
  }

  /** Attaches to the running app's WebView page and turns on the events the test reads. */
  static async connect(packageName, logs) {
    const pid = adbQuiet('shell', 'pidof', packageName);
    if (!pid.ok || !pid.output) throw new Error(`${packageName} is not running.`);
    const processId = pid.output.split(/\s+/)[0];
    adbQuiet('forward', '--remove', 'tcp:9222');
    const forward = adbQuiet('forward', 'tcp:9222', `localabstract:webview_devtools_remote_${processId}`);
    if (!forward.ok) throw new Error(`Could not forward the WebView DevTools socket: ${forward.output}`);
    const response = await fetch('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) });
    const targets = response.ok ? await response.json() : [];
    const page = targets.find((target) => target.type === 'page' && /^https:\/\/localhost/.test(target.url));
    if (!page?.webSocketDebuggerUrl) throw new Error('The Reelly? WebView page is not inspectable yet.');
    const devtools = await DevTools.open(page.webSocketDebuggerUrl, { logs });
    try {
      await devtools.send('Runtime.enable');
      await devtools.send('Page.enable');
    } catch (error) {
      devtools.close();
      throw error;
    }
    return devtools;
  }

  constructor(url, logs = []) {
    this.#logs = logs;
    this.#socket = new WebSocket(url);
    this.#socket.addEventListener('close', (event) => {
      this.#closed = new Error(`The WebView DevTools socket closed (code ${event.code}).`);
      for (const pending of this.#pending.values()) pending.reject(this.#closed);
      this.#pending.clear();
    });
    // A WebSocket is an EventTarget, so events.once() would never reject here: it is settled by hand instead.
    this.#opened = new Promise((resolve, reject) => {
      this.#socket.addEventListener('open', () => resolve(), { once: true });
      this.#socket.addEventListener('close', () => reject(this.#closed), { once: true });
    });
    this.#opened.catch(() => undefined);
    this.#socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === 'Runtime.consoleAPICalled') {
        this.#logs.push(message.params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(' '));
        return;
      }
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  get connected() {
    return this.#closed === null && this.#socket.readyState === WebSocket.OPEN;
  }

  /** Sends one command, which fails if the socket closes first or no answer comes within `timeoutMs`. */
  send(method, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`DevTools ${method} got no answer within ${timeoutMs} ms.`));
        // A socket that stops answering may never close by itself; closing it makes the next attempt reconnect.
        this.close();
      }, timeoutMs);
      const settle = (finish) => (value) => {
        clearTimeout(timer);
        finish(value);
      };
      this.#pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      try {
        this.#socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.#pending.get(id)?.reject(error);
        this.#pending.delete(id);
      }
    });
  }

  async evaluate(expression) {
    const response = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'WebView evaluation failed.');
    }
    return response.result.value;
  }

  close() {
    this.#socket.close();
  }
}

/** The app under test, reached through its WebView's DevTools socket, which is reopened if the WebView drops it. */
class App {
  #devtools = null;
  #logs = [];

  constructor(packageName) {
    this.packageName = packageName;
    this.recoveryPath = `ReelForge/Library/${packageName}`;
  }

  async #connection() {
    if (!this.#devtools?.connected) {
      this.disconnect();
      this.#devtools = await DevTools.connect(this.packageName, this.#logs);
    }
    return this.#devtools;
  }

  async evaluate(expression) {
    return (await this.#connection()).evaluate(expression);
  }

  async send(method, params) {
    return (await this.#connection()).send(method, params);
  }

  screenshot() {
    return execFileSync('adb', ['exec-out', 'screencap', '-p'], { maxBuffer: 16 * 1024 * 1024, timeout: CONNECT_TIMEOUT_MS });
  }

  /** Launches the app and waits for its Home screen. */
  async start() {
    const launched = adbQuiet('shell', 'monkey', '-p', this.packageName, '-c', 'android.intent.category.LAUNCHER', '1');
    if (!launched.ok || launched.output.includes('No activities found')) {
      throw new Error(`Could not launch ${this.packageName}: ${launched.output}`);
    }
    await retry(
      'Reelly? Home screen',
      () => this.evaluate(`document.readyState === 'complete' && !!document.querySelector('.home')`),
      120_000,
    );
  }

  disconnect() {
    this.#devtools?.close();
    this.#devtools = null;
  }

  logs() {
    return this.#logs.slice(-40);
  }
}

async function readState(app) {
  return app.evaluate(`(async () => {
    const known = (await indexedDB.databases()).find((database) => database.name === 'reelforge');
    if (!known || !known.version) return { project: null, media: null, mediaName: null };
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('reelforge', known.version);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (!db.objectStoreNames.contains('projects') || !db.objectStoreNames.contains('media')) {
      db.close();
      return { project: null, media: null, mediaName: null };
    }
    const tx = db.transaction(['projects', 'media', 'clips']);
    const get = (store, id) => new Promise((resolve, reject) => {
      const request = tx.objectStore(store).get(id);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error);
    });
    const [project, media, clip] = await Promise.all([
      get('projects', 'upgrade-e2e-project'), get('media', 'upgrade-e2e-media'), get('clips', 'upgrade-e2e-clip')
    ]);
    db.close();
    const original = atob('${video}');
    const intact = async (blob) => blob?.size === original.length &&
      new Uint8Array(await blob.arrayBuffer()).every((byte, i) => byte === original.charCodeAt(i));
    const item = project?.main[0];
    return {
      project: project?.name ?? null, media: media?.asset?.name ?? null, clip: clip?.meta?.name ?? null,
      edited: item?.type === 'video' && item.mediaId === media?.asset.id && item.in === 0.8 && item.duration === 1,
      mediaIntact: await intact(media?.blob), clipIntact: await intact(clip?.blob)
    };
  })()`);
}

export async function seedLegacyState(app) {
  // Every put replaces the same keys, so a write interrupted by a dropped socket is safe to repeat.
  await retry('legacy IndexedDB seed write', () => app.evaluate(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('reelforge', 2);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains('projects')) database.createObjectStore('projects', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('media')) database.createObjectStore('media');
        if (!database.objectStoreNames.contains('thumbs')) database.createObjectStore('thumbs', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('peaks')) database.createObjectStore('peaks', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('clips')) database.createObjectStore('clips', { keyPath: 'meta.id' });
        if (!database.objectStoreNames.contains('folders')) database.createObjectStore('folders', { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const blob = new Blob([Uint8Array.from(atob('${video}'), c => c.charCodeAt(0))], { type: 'video/webm' });
    const properties = { kind: 'video', mime: blob.type, size: blob.size, duration: 2, width: 64, height: 64, createdAt: 1 };
    const tx = db.transaction(['projects', 'media', 'clips'], 'readwrite');
    tx.objectStore('projects').put({
      id: 'upgrade-e2e-project',
      name: 'Android upgrade project',
      createdAt: 1,
      updatedAt: 2,
      version: 1,
      aspect: '1:1',
      fps: 30,
      background: { mode: 'blur', color: '#000000', blur: 0.6 },
      main: [{
        id: 'upgrade-e2e-item', type: 'video', mediaId: 'upgrade-e2e-media', start: 0, lane: 0,
        in: 0.8, duration: 1, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
        transform: { x: 0, y: 0, scale: 1, rotation: 0 }, opacity: 1, flipH: false, flipV: false,
        fit: 'fit', crop: { l: 0, t: 0, r: 0, b: 0 }, filter: 'none', filterAmount: 1,
        adjust: { brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0, tint: 0,
          highlights: 0, shadows: 0, fade: 0, vignette: 0, grain: 0, sharpen: 0 },
        animIn: { type: 'none', duration: 0.5 }, animOut: { type: 'none', duration: 0.5 },
        motion: 'none', keyframes: [], blend: 'normal', mask: { shape: 'none', radius: 0.18, feather: 0.01 },
        chroma: { enabled: false, color: '#00ff00', similarity: 0.4, smoothness: 0.08 }
      }],
      overlays: [],
      texts: [],
      audios: []
    });
    tx.objectStore('media').put({
      asset: {
        id: 'upgrade-e2e-media',
        name: 'upgrade.webm',
        ...properties,
        hasAudio: false,
        canDecodeVideo: true,
        canDecodeAudio: false
      },
      blob
    }, 'upgrade-e2e-media');
    tx.objectStore('clips').put({
      meta: { ...properties, id: 'upgrade-e2e-clip', name: 'Saved clip', fileName: 'upgrade.webm',
        start: 0, end: 2, folderId: null },
      blob, poster: null
    });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return true;
  })()`));
}

export async function requireState(app, label) {
  try {
    return await retry(label, async () => {
      const state = await readState(app);
      return state.project === 'Android upgrade project' && state.media === 'upgrade.webm' && state.clip === 'Saved clip' &&
        state.edited && state.mediaIntact && state.clipIntact ? state : false;
    });
  } catch (error) {
    const deviceState = await readState(app).catch((readError) => ({ readError: String(readError) }));
    const page = await app
      .evaluate(`(async () => {
        let recovery = null;
        try {
          const result = await Capacitor.Plugins.Filesystem.readFile({
            path: '${app.recoveryPath}/manifest.json',
            directory: 'DOCUMENTS',
            encoding: 'utf8'
          });
          recovery = { ok: true, size: result.data.length, preview: result.data.slice(0, 120) };
        } catch (error) {
          recovery = { ok: false, error: String(error?.message ?? error) };
        }
        return {
          recovery,
          text: document.body.innerText.slice(0, 1000),
          databases: await indexedDB.databases(),
          revision: localStorage.getItem('rf-library-mirror-revision-v2'),
          imported: localStorage.getItem('rf-library-imported-snapshot-v2')
        };
      })()`)
      .catch((pageError) => ({ pageError: String(pageError) }));
    const logcat = adbQuiet('logcat', '-d', '-t', '3000');
    const appLogs = logcat.output
      .split(/\r?\n/)
      .filter((line) => /reelforge|capacitor|chromium|filesystem/i.test(line))
      .slice(-120);
    console.error(JSON.stringify({ label, deviceState, page, console: app.logs(), logcat: appLogs }, null, 2));
    throw error;
  }
}

async function verifyRecoveryFiles(app) {
  return retry('package-owned recovery snapshot', () => {
    const manifest = adb('shell', 'cat', `/sdcard/Documents/${app.recoveryPath}/manifest.json`);
    const { records } = JSON.parse(manifest);
    return ['project', 'media', 'clip'].every(kind => {
      const record = records.find(entry => entry.id === `upgrade-e2e-${kind}` && !entry.deleted);
      if (!record || kind === 'project') return !!record;
      const chunk = record.file.chunks[0];
      if (!/^[a-f0-9]{64}$/.test(chunk?.sha256)) return false;
      const path = `${app.recoveryPath}/chunks/${chunk.sha256}.bin`;
      return chunk.path === path && adbQuiet('shell', 'test', '-s', `/sdcard/Documents/${path}`).ok;
    });
  }, 90_000);
}

// Build-tools 37 labels the certificate with its signature scheme ("V3.0 Signer:"); older releases number the signers.
export function parseApkSigner(report) {
  const signers = [...report.matchAll(/^(?:Signer #\d+|V\d+(?:\.\d+)? Signer:) certificate SHA-256 digest:[ \t]*([^\r\n]*)/gim)];
  const digest = signers[0]?.[1].trim();
  if (signers.length !== 1 || !digest || !/^[0-9a-f]{64}$/i.test(digest)) {
    throw new Error(`The candidate APK must have exactly one valid signing certificate. apksigner reported:\n${report.trim().slice(0, 2000)}`);
  }
  return digest.toLowerCase();
}

function candidateApkSigner(candidate) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error('ANDROID_HOME or ANDROID_SDK_ROOT is required to locate apksigner.');
  const buildTools = join(sdk, 'build-tools');
  const apksigner = readdirSync(buildTools)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(version => join(buildTools, version, 'apksigner'))
    .find(existsSync);
  if (!apksigner) throw new Error('apksigner was not found in the Android SDK build tools.');
  const report = execFileSync(apksigner, ['verify', '--print-certs', candidate], { encoding: 'utf8' });
  return parseApkSigner(report);
}

export async function verifyNativeReleaseBridge(app, expected) {
  const info = await app.evaluate('Capacitor.Plugins.ReelForgeSystem.appInfo()');
  if (info?.packageName !== app.packageName || info?.certSha256 !== expected) {
    throw new Error(`Installed app signing certificate did not match the candidate APK: ${JSON.stringify(info)}.`);
  }

  const rejection = await app.evaluate(`(async () => {
    try {
      await Capacitor.Plugins.ReelForgeSystem.openRelease({
        url: 'https://github.com/ghuumi/reelforge/releases/%2e%2e/issues'
      });
      return null;
    } catch (error) {
      return String(error?.message ?? error);
    }
  })()`);
  if (!rejection?.includes('That URL is not a Reelly? release.')) {
    throw new Error(`The native release bridge did not reject path traversal: ${rejection}`);
  }

  const invalid = await app.evaluate(`(async () => {
    const valid = { sha256: 'a'.repeat(64), certSha256: 'b'.repeat(64), size: 1, versionCode: 1 };
    const cases = [
      { ...valid, sha256: 'bad' },
      { ...valid, size: -1 },
      { ...valid, versionCode: 1.5 },
      ...(${JSON.stringify(app.packageName)}.endsWith('.experimental') ? [valid] : [])
    ];
    return Promise.all(cases.map(async (options) => {
      try {
        await Capacitor.Plugins.ReelForgeSystem.installRelease(options);
        return null;
      } catch (error) {
        return error?.code ?? null;
      }
    }));
  })()`);
  const count = app.packageName.endsWith('.experimental') ? 4 : 3;
  if (!Array.isArray(invalid) || invalid.length !== count || invalid.some(code => code !== 'RELEASE_VALIDATION_FAILED')) {
    throw new Error(`The native release bridge accepted invalid metadata or a non-Stable install: ${JSON.stringify(invalid)}`);
  }
}

async function clickButton(app, label) {
  await retry(label, () => app.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('button')).find(b =>
      !b.disabled && b.getClientRects().length && b.innerText.trim() === ${JSON.stringify(label)});
    button?.click();
    return !!button;
  })()`));
}

/** Each node of a `uiautomator dump`, with its text, resource id, package, enabled state and centre point. */
function screenNodes(xml) {
  return (xml.match(/<node [^>]*>/g) ?? []).map(node => {
    const attribute = name => node.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? '';
    const bounds = attribute('bounds').match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/)?.slice(1).map(Number);
    return {
      text: attribute('text'),
      id: attribute('resource-id'),
      app: attribute('package'),
      enabled: attribute('enabled') === 'true',
      point: bounds && [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)],
    };
  });
}

/** Dumps the views on screen with uiautomator. */
function screenDump() {
  const file = '/sdcard/upgrade-e2e-screen.xml';
  // uiautomator exits 0 even when it writes nothing, so the old dump is removed first and can't pass for this one.
  adb('shell', 'rm', '-f', file);
  adb('shell', 'uiautomator', 'dump', file);
  return adb('shell', 'cat', file);
}

/**
 * Finds Wait on a system "<app> isn't responding" dialog in a `uiautomator dump`, with the dialog's title, or returns
 * null. The title's apostrophe may be straight, curly or escaped.
 */
export function notRespondingWait(xml) {
  const nodes = screenNodes(xml);
  const title = nodes.find(node => /\bisn\S{1,8}t responding\b/i.test(node.text))?.text;
  const wait = title && nodes.find(node => node.enabled && node.point &&
    (node.id === 'android:id/aerr_wait' || node.text.toLowerCase() === 'wait'));
  return wait ? { point: wait.point, title } : null;
}

/**
 * The emulator's Pixel Launcher can stop responding. While it stays stuck, Android shows its "isn't responding" dialog
 * again about five seconds after each Wait, and the dialog covers and dims what the test reads on screen. So a step
 * that finds the dialog in `xml` taps Wait, says so, and throws to look again.
 */
function answerNotResponding(xml, what) {
  const dialog = notRespondingWait(xml);
  if (!dialog) return;
  adb('shell', 'input', 'tap', ...dialog.point.map(String));
  console.log(`Tapped Wait on "${dialog.title}", which covered ${what}`);
  throw new Error(`"${dialog.title}" covered ${what}, so the test tapped Wait.`);
}

/** Whether a system "isn't responding" dialog is up, found without the seconds a uiautomator dump takes. */
function notRespondingShown() {
  // Android titles the dialog's window "Application Not Responding: <process>".
  return adbQuiet('shell', 'dumpsys window windows | grep -q "Application Not Responding"').ok;
}

export async function openRecoveredVideo(app) {
  await retry('Opening the recovered project from Home', () => app.evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('.project-open')).find(b => b.innerText.includes('Android upgrade project'));
    row?.click();
    return !!row;
  })()`));
  // The WebGL preview discards its drawing buffer after presenting. Sample what the user actually sees.
  return retry('Green frame at the edited in-point', async () => {
    const point = await app.evaluate(`(() => {
      const box = document.querySelector('.editor canvas[aria-label="Video preview"]')?.getBoundingClientRect();
      if (!box?.width || !box.height) return null;
      return { left: Math.round((box.x + box.width / 2) * devicePixelRatio),
        top: Math.round((box.y + box.height / 2) * devicePixelRatio) };
    })()`);
    if (!point) return false;
    const rgb = await sharp(await app.screenshot()).extract({ ...point, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    if (rgb[0] >= 50 || rgb[1] <= 200 || rgb[2] >= 50) {
      // An "isn't responding" dialog dims the whole screen: in CI it turned this green frame into 0,102,0.
      if (notRespondingShown()) answerNotResponding(screenDump(), 'the preview');
      throw new Error(`Preview at ${JSON.stringify(point)} was RGB ${[...rgb]}.`);
    }
    return [...rgb];
  });
}

/** Finds the enabled DocumentsUI button labelled `label` once the folder picker shows ReelForge, or throws. */
export function pickerButton(xml, label) {
  const nodes = screenNodes(xml);
  const button = nodes.find(node => node.app.endsWith('.documentsui') && node.enabled && node.point &&
    node.text.toLowerCase() === label.toLowerCase());
  if (!button || !xml.includes('ReelForge')) {
    throw new Error(`Picker labels: ${nodes.map(node => node.text).filter(Boolean).join(', ')}`);
  }
  return button.point;
}

// Exercise DocumentsUI on the English API 35 emulator, not a synthetic URI or a mocked plugin.
async function tapPickerButton(label) {
  const point = await retry(`DocumentsUI: ${label}`, () => {
    const xml = screenDump();
    answerNotResponding(xml, 'the folder picker');
    return pickerButton(xml, label);
  }, 30_000);
  adb('shell', 'input', 'tap', ...point.map(String));
  console.log(`DocumentsUI: ${label} for ReelForge`);
}

async function verifyFolderRecovery(stableApk) {
  const stable = new App('io.github.monicariverawork.reelforge');
  adb('install', stableApk);
  try {
    verifyInstallPermission(stable.packageName, true);
    await stable.start();
    const before = await readState(stable);
    if (before.project || before.media || before.clip) throw new Error('Expected an empty Stable install before granting access.');
    await clickButton(stable, 'Find projects from older versions');
    await tapPickerButton('Use this folder');
    await tapPickerButton('Allow');
    await retry('Folder recovery summary', () => stable.evaluate(`['Projects brought back', 'Videos, photos and audio', 'Library clips']
      .every(label => document.body.innerText.includes(label))`));
    await clickButton(stable, 'Done');
    const recovered = await requireState(stable, 'Stable after picking the Experimental recovery folder');
    await verifyRecoveryFiles(stable);
    stable.disconnect();
    adb('shell', 'am', 'force-stop', stable.packageName);
    await stable.start();
    const reopened = await requireState(stable, 'Recovered files after restarting Stable');
    await clickButton(stable, 'Clips');
    await retry('Saved clip in the library', () => stable.evaluate(`document.querySelector('.project-open b')?.innerText === 'Saved clip'`));
    await clickButton(stable, 'Projects');
    const preview = await openRecoveredVideo(stable);
    console.log(JSON.stringify({ package: stable.packageName, before, recovered, reopened, preview }));
  } catch (error) {
    console.error(await stable.evaluate('document.body.innerText.slice(-1500)').catch(String), stable.logs());
    throw error;
  } finally {
    stable.disconnect();
  }
}

async function main(args) {
  const option = (name) => {
    const at = args.indexOf(`--${name}`);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const baseline = option('baseline');
  const candidate = option('candidate');
  const stable = option('stable');
  const packageName = option('package') ?? 'io.github.monicariverawork.reelforge.experimental';
  if (!/^[A-Za-z0-9_.]+$/.test(packageName)) throw new Error(`The Android package name is invalid: ${packageName}`);
  const expectedVersionCode = option('candidate-version-code');
  if (!baseline || !candidate) {
    console.error(
      'Usage: node scripts/android-upgrade-e2e.mjs --baseline path.apk --candidate path.apk [--stable path.apk] [--package app.id] [--candidate-version-code number]',
    );
    process.exitCode = 2;
    return;
  }

  if (!['ro.boot.qemu', 'ro.kernel.qemu'].some(key => adb('shell', 'getprop', key) === '1')) {
    throw new Error('Run this destructive test only on a disposable emulator.');
  }
  const app = new App(packageName);
  try {
    console.log(`Installing legacy baseline: ${baseline}`);
    adbQuiet('uninstall', packageName);
    const installBaseline = adbQuiet('install', '-r', baseline);
    if (!installBaseline.ok) throw new Error(`Legacy APK install failed: ${installBaseline.output}`);

    await app.start();
    await seedLegacyState(app);
    await requireState(app, 'legacy IndexedDB seed');
    app.disconnect();
    adb('shell', 'am', 'force-stop', packageName);

    console.log(`Installing candidate update: ${candidate}`);
    const installCandidate = adbQuiet('install', '-r', candidate);
    if (!installCandidate.ok) throw new Error(`Candidate APK did not install as an update: ${installCandidate.output}`);
    if (packageName === 'io.github.monicariverawork.reelforge.experimental') verifyInstallPermission(packageName, false);
    await app.start();
    await verifyNativeReleaseBridge(app, candidateApkSigner(candidate));
    const retained = await requireState(app, 'IndexedDB after APK update');
    await verifyRecoveryFiles(app);

    const origin = 'https://localhost';
    await retry('Clearing the WebView data', async () => {
      await app.send('Storage.clearDataForOrigin', { origin, storageTypes: 'indexeddb,local_storage' });
      return true;
    });
    app.disconnect();
    await sleep(500);
    adb('shell', 'am', 'force-stop', packageName);
    await sleep(2500);

    await app.start();
    const recovered = await requireState(app, 'recovery after clearing WebView data');
    app.disconnect();
    adb('shell', 'am', 'force-stop', packageName);

    const packageInfo = adb('shell', 'dumpsys', 'package', packageName);
    const installedVersion = packageInfo.match(/versionName=(\S+)/)?.[1] ?? 'unknown';
    const installedVersionCode = packageInfo.match(/versionCode=(\d+)/)?.[1] ?? 'unknown';
    if (expectedVersionCode && installedVersionCode !== expectedVersionCode) {
      throw new Error(`The installed APK has version code ${installedVersionCode}, expected ${expectedVersionCode}.`);
    }
    console.log(
      JSON.stringify({ package: packageName, installedVersion, installedVersionCode, retained, recovered, recoveryPath: app.recoveryPath }),
    );
    if (stable) await verifyFolderRecovery(stable);
  } finally {
    app.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error);
    // Exit now: a socket or timer left over from the failure must not keep a failed run waiting for the job timeout.
    process.exit(1);
  });
}
