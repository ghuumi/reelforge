import { useRef, useState } from 'react';
import legacyExportScript from '../../lib/legacy/legacyExport.js?raw';
import { LEGACY_WEB_URL, legacyExportName } from '../../lib/legacy/legacy';
import { LEGACY_MOVE_URL, openLegacyMovePage } from '../../lib/legacy/legacyMove';
import { downloadBlob } from '../../lib/shared/util';

/** Recovery for data stranded in the old GitHub Pages browser origin. */
export function LegacyBrowserHelp() {
  const [blocked, setBlocked] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const code = useRef<HTMLTextAreaElement>(null);

  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(legacyExportScript);
      setCopied(true);
      setError('');
    } catch {
      setShowCode(true);
      setError('Copy is unavailable here. Select and copy the script below.');
    }
  };

  return (
    <details className="storage-advanced">
      <summary>Moving from the old ReelForge website?</summary>
      <p className="note">ReelForge used to be at {LEGACY_WEB_URL}. Browsers keep each address’s files separately, so projects made there don’t show up here on their own. They are still in that browser.</p>
      <p className="note">Use the browser you used for ReelForge. A page at the old address finds your projects and sends them here, and you check them before anything is restored. Nothing is deleted there.</p>
      <button className="secondary-btn block" onClick={() => setBlocked(!openLegacyMovePage())}>Bring my ReelForge projects here</button>
      {blocked && <p className="error-text" role="alert">Your browser blocked the new tab. Open <a href={LEGACY_MOVE_URL} target="_blank" rel="opener">{LEGACY_MOVE_URL}</a> in this browser.</p>}
      <p className="note">If that page can’t send them, it downloads a backup file instead. Then choose Restore from a backup here.</p>
      <details className="storage-advanced">
        <summary>Other ways to get the old files</summary>
        <p className="note">If the installed ReelForge app still opens, use Settings → Back up and restore → Download a backup there, then restore that file here. Do not clear the old site’s data.</p>
        <p className="note">On a computer you can also open <a href={LEGACY_WEB_URL} target="_blank" rel="noreferrer">the old ReelForge address</a> in the same browser profile, open DevTools (F12), choose Console, paste the export script and press Enter. It downloads a .rfbackup file from that origin.</p>
        <button className="secondary-btn block" onClick={() => void copy()}>{copied ? 'Script copied' : 'Copy legacy export script'}</button>
        <button className="text-btn" onClick={() => downloadBlob(new Blob([legacyExportScript], { type: 'text/javascript' }), legacyExportName)}>Download export script</button>
        <button className="text-btn" onClick={() => setShowCode((shown) => !shown)}>{showCode ? 'Hide script' : 'Show script to copy manually'}</button>
        {error && <p className="error-text" role="alert">{error}</p>}
        {showCode && <textarea ref={code} className="input legacy-export-code" aria-label="Legacy export script" readOnly value={legacyExportScript} rows={6}
          onFocus={() => code.current?.select()} />}
        <p className="note">The script never sends data anywhere. It includes projects, media, clips and non-secret connection setup. To include a saved Azure SAS, run <code>reelforgeLegacyExport({'{ includeSas: true }'})</code> after it; that file contains a credential and must be kept private. Microsoft tokens and shared-library trust are never exported.</p>
      </details>
    </details>
  );
}
