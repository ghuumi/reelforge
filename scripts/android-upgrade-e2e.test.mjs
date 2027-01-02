import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DevTools, notRespondingWait, openRecoveredVideo, parseApkSigner, pickerButton, requestsInstallPackages, retry, verifyNativeReleaseBridge,
} from './android-upgrade-e2e.mjs';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

// Stands in for the WebView's DevTools endpoint: it refuses the WebSocket handshake, or accepts it and never answers.
async function endpoint({ refuse = false } = {}) {
  const sockets = new Set();
  const server = createServer((_, response) => response.writeHead(404).end());
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    if (refuse) {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const drop = () => sockets.forEach((socket) => socket.destroy());
  return {
    url: `ws://127.0.0.1:${server.address().port}/devtools/page/test`,
    drop,
    close: () => new Promise((resolve) => {
      drop();
      server.close(resolve);
    }),
  };
}

// A wait that never settles once nothing else keeps Node busy ends the run with exit code 13 instead of a retry.
describe('the upgrade test’s WebView DevTools connection', () => {
  const cleanup = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  describe('the native release bridge upgrade check', () => {
    const fingerprint = 'a'.repeat(64);
    const signer = (number, digest) => `Signer #${number} certificate SHA-256 digest: ${digest}\n`;
    const packageName = 'io.github.monicariverawork.reelforge.experimental';

    it('checks requested installer permission rather than unrelated package details', () => {
      const dump = '  requested permissions:\n    example.permission.CUSTOM\n    android.permission.INTERNET\n    android.permission.REQUEST_INSTALL_PACKAGES\n  install permissions:\n';
      expect(requestsInstallPackages(dump)).toBe(true);
      expect(requestsInstallPackages(dump.replace('REQUEST_INSTALL_PACKAGES\n', 'REQUEST_INSTALL_PACKAGES: restricted=false\n'))).toBe(true);
      expect(requestsInstallPackages(dump.replace('    android.permission.REQUEST_INSTALL_PACKAGES\n', ''))).toBe(false);
      expect(() => requestsInstallPackages('  install permissions:\n    android.permission.REQUEST_INSTALL_PACKAGES: granted=true\n')).toThrow(/no requested permissions/);
    });

    it('reads one APK certificate fingerprint and rejects missing, malformed or multiple signers', () => {
      expect(parseApkSigner(signer(1, fingerprint.toUpperCase()))).toBe(fingerprint);
      expect(() => parseApkSigner('')).toThrow(/exactly one valid/);
      expect(() => parseApkSigner(signer(1, 'short'))).toThrow(/exactly one valid/);
      expect(() => parseApkSigner(signer(1, fingerprint) + signer(2, fingerprint))).toThrow(/exactly one valid/);
      expect(() => parseApkSigner(signer(1, fingerprint) + signer(2, ''))).toThrow(/exactly one valid/);
    });

    it('reads the scheme-labelled report of build-tools 37 and shows the report when it cannot read one', () => {
      const report = (label) => [
        `${label} certificate DN: CN=E2E`,
        `${label} certificate SHA-256 digest: ${fingerprint}`,
        `${label} certificate SHA-1 digest: ${'b'.repeat(40)}`,
        `${label} certificate MD5 digest: ${'c'.repeat(32)}`,
      ].join('\r\n');
      for (const label of ['Signer #1', 'V2 Signer:', 'V3.0 Signer:']) expect(parseApkSigner(report(label))).toBe(fingerprint);
      expect(() => parseApkSigner(`${report('V2 Signer:')}\r\n${report('V3.0 Signer:')}`)).toThrow(/exactly one valid/);
      expect(() => parseApkSigner(`WARNING: unexpected format\nSource Stamp Signer certificate SHA-256 digest: ${fingerprint}`))
        .toThrow(/apksigner reported:\nWARNING: unexpected format/);
    });

    it('checks the installed fingerprint and rejects traversal and invalid installer requests', async () => {
      const app = {
        packageName,
        evaluate: vi.fn().mockResolvedValueOnce({ packageName, certSha256: fingerprint })
          .mockResolvedValueOnce('That URL is not a Reelly? release.')
          .mockResolvedValueOnce(Array(4).fill('RELEASE_VALIDATION_FAILED')),
      };
      await expect(verifyNativeReleaseBridge(app, fingerprint)).resolves.toBeUndefined();
      expect(app.evaluate).toHaveBeenNthCalledWith(1, 'Capacitor.Plugins.ReelForgeSystem.appInfo()');
      expect(app.evaluate.mock.calls[1][0]).toContain('/releases/%2e%2e/issues');
      expect(app.evaluate.mock.calls[2][0]).toContain('ReelForgeSystem.installRelease(options)');
    });

    it('fails for an incorrect installed fingerprint or an accepted traversal URL', async () => {
      const wrongSigner = { packageName, evaluate: vi.fn().mockResolvedValue({ packageName, certSha256: 'b'.repeat(64) }) };
      await expect(verifyNativeReleaseBridge(wrongSigner, fingerprint)).rejects.toThrow(/did not match/);
      const accepted = {
        packageName,
        evaluate: vi.fn().mockResolvedValueOnce({ packageName, certSha256: fingerprint }).mockResolvedValueOnce(null),
      };
      await expect(verifyNativeReleaseBridge(accepted, fingerprint)).rejects.toThrow(/did not reject path traversal/);
    });

    it('fails if the native bridge accepts an invalid installer request', async () => {
      const app = {
        packageName,
        evaluate: vi.fn().mockResolvedValueOnce({ packageName, certSha256: fingerprint })
          .mockResolvedValueOnce('That URL is not a Reelly? release.')
          .mockResolvedValueOnce(['RELEASE_VALIDATION_FAILED', null, 'RELEASE_VALIDATION_FAILED', 'RELEASE_VALIDATION_FAILED']),
      };
      await expect(verifyNativeReleaseBridge(app, fingerprint)).rejects.toThrow(/accepted invalid metadata/);
    });
  });

  it('fails at once when the WebView closes the socket before it opens', async () => {
    const server = await endpoint({ refuse: true });
    cleanup.push(server.close);

    await expect(DevTools.open(server.url, { timeoutMs: 60_000 })).rejects.toThrow('socket closed');
  });

  it('fails a command still waiting when the socket drops', async () => {
    const server = await endpoint();
    cleanup.push(server.close);
    const devtools = await DevTools.open(server.url);
    cleanup.push(() => devtools.close());

    const answer = devtools.send('Runtime.evaluate', { expression: '1' }, 60_000);
    server.drop();

    await expect(answer).rejects.toThrow('socket closed');
    expect(devtools.connected).toBe(false);
    await expect(devtools.send('Runtime.evaluate', { expression: '1' })).rejects.toThrow('socket closed');
  });

  it('gives up on a command that is never answered and drops its socket so the next attempt reconnects', async () => {
    const server = await endpoint();
    cleanup.push(server.close);
    const devtools = await DevTools.open(server.url);
    cleanup.push(() => devtools.close());

    await expect(devtools.send('Runtime.evaluate', { expression: '1' }, 50)).rejects.toThrow('no answer within 50 ms');
    expect(devtools.connected).toBe(false);
  });

  it('stops retrying at its deadline even when an attempt never settles', async () => {
    await expect(retry('WebView', () => new Promise(() => undefined), 100)).rejects.toThrow('WebView did not become ready');
  });
});

// One node of a `uiautomator dump`.
const node = ({ text, id = '', app = 'android', bounds }) =>
  `<node index="0" text="${text}" resource-id="${id}" class="android.widget.Button" package="${app}" content-desc="" ` +
  'checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" ' +
  `scrollable="false" long-clickable="false" password="false" selected="false" bounds="${bounds}" />`;
const dump = (...nodes) =>
  `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${nodes.join('')}</hierarchy>`;

describe('the upgrade test’s screen reading', () => {
  // In run 50559273642 this dialog covered DocumentsUI for the whole 30 s the test waited for the picker.
  it.each([`isn't`, 'isn’t', 'isn&apos;t'])('finds Wait on a "Pixel Launcher %s responding" dialog', (isnt) => {
    const title = `Pixel Launcher ${isnt} responding`;
    const xml = dump(
      node({ text: title, id: 'android:id/alertTitle', bounds: '[140,1012][940,1083]' }),
      node({ text: 'Close app', id: 'android:id/aerr_close', bounds: '[77,1146][1003,1272]' }),
      node({ text: 'Wait', id: 'android:id/aerr_wait', bounds: '[77,1272][1003,1398]' }),
    );

    expect(notRespondingWait(xml)).toEqual({ point: [540, 1335], title });
  });

  it('finds the DocumentsUI button once the picker shows the ReelForge folder, with no dialog to answer', () => {
    const app = 'com.google.android.documentsui';
    const xml = dump(
      node({ text: 'ReelForge', app, bounds: '[42,326][320,410]' }),
      node({ text: 'Cancel', id: 'android:id/button2', app, bounds: '[160,2220][580,2340]' }),
      node({ text: 'Use this folder', id: 'android:id/button1', app, bounds: '[600,2220][1040,2340]' }),
    );

    expect(notRespondingWait(xml)).toBeNull();
    expect(pickerButton(xml, 'Use this folder')).toEqual([820, 2280]);
  });
});

describe('the recovered video preview', () => {
  afterEach(() => vi.mocked(execFileSync).mockReset());

  async function appWithFrames(first) {
    const image = (green) => sharp({
      create: { width: 1, height: 1, channels: 3, background: { r: 0, g: green, b: 0 } },
    }).png().toBuffer();
    const app = {
      evaluate: vi.fn().mockResolvedValueOnce(true).mockResolvedValue({ left: 0, top: 0 }),
      screenshot: vi.fn().mockResolvedValueOnce(await image(first)).mockResolvedValue(await image(255)),
    };
    return app;
  }

  it('taps Wait on an ANR covering a dimmed frame, then checks the preview again', async () => {
    const xml = dump(
      node({ text: "Pixel Launcher isn't responding", id: 'android:id/alertTitle', bounds: '[140,1012][940,1083]' }),
      node({ text: 'Wait', id: 'android:id/aerr_wait', bounds: '[77,1272][1003,1398]' }),
    );
    vi.mocked(execFileSync).mockImplementation((_, args) => args[1] === 'cat' ? xml : '');
    const app = await appWithFrames(102);

    await expect(openRecoveredVideo(app)).resolves.toEqual([0, 255, 0]);
    expect(app.screenshot).toHaveBeenCalledTimes(2);
    expect(vi.mocked(execFileSync).mock.calls.map(([, args]) => args)).toEqual([
      ['shell', 'dumpsys window windows | grep -q "Application Not Responding"'],
      ['shell', 'rm', '-f', '/sdcard/upgrade-e2e-screen.xml'],
      ['shell', 'uiautomator', 'dump', '/sdcard/upgrade-e2e-screen.xml'],
      ['shell', 'cat', '/sdcard/upgrade-e2e-screen.xml'],
      ['shell', 'input', 'tap', '540', '1335'],
    ]);
    expect(vi.mocked(execFileSync).mock.invocationCallOrder[4]).toBeLessThan(app.screenshot.mock.invocationCallOrder[1]);
  });

  it('retries a bad frame without dumping the screen when no ANR window is present', async () => {
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error('No ANR window'); });
    const app = await appWithFrames(102);

    await expect(openRecoveredVideo(app)).resolves.toEqual([0, 255, 0]);
    expect(app.screenshot).toHaveBeenCalledTimes(2);
    expect(vi.mocked(execFileSync).mock.calls.map(([, args]) => args)).toEqual([
      ['shell', 'dumpsys window windows | grep -q "Application Not Responding"'],
    ]);
  });
});
