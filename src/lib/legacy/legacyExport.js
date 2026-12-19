/* Standalone export for the old ReelForge browser origin. No network access or app imports. */
(() => {
  const MAGIC = new TextEncoder().encode('RFBACKUP');
  const SETTINGS = [
    'rf-theme', 'rf-look', 'rf-text-style', 'rf-studio', 'rf-export', 'rf-captions', 'rf-camera',
    'rf-cloud-view', 'rf-cloud-browse-source', 'rf-magic-mirror',
  ];
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const AZURE = ['.blob.core.windows.net', '.blob.core.usgovcloudapi.net', '.blob.core.chinacloudapi.cn', '.blob.core.cloudapi.de'];
  const object = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
  const guid = (value) => typeof value === 'string' && GUID.test(value);

  function address(value, azure) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    try {
      const url = new URL(value.trim());
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
      if (azure) {
        if (!AZURE.some((suffix) => url.hostname.toLowerCase().endsWith(suffix)) || url.pathname.split('/').filter(Boolean).length !== 1) return null;
      } else {
        url.pathname = url.pathname.replace(/\/+$/, '') + '/';
      }
      return url.toString();
    } catch {
      return null;
    }
  }

  function setup(key, raw) {
    try {
      const value = JSON.parse(raw);
      if (!object(value) || !guid(value.clientId)) return null;
      if (key === 'rf-microsoft-storage-settings') {
        if (value.tenantId !== undefined && value.tenantId !== '' && !guid(value.tenantId)) return null;
        const containerUrl = address(value.containerUrl, true);
        return containerUrl ? JSON.stringify({
          tenantId: typeof value.tenantId === 'string' ? value.tenantId : '', clientId: value.clientId,
          containerUrl, staySignedIn: value.staySignedIn === true,
        }) : null;
      }
      if (!guid(value.tenantId)) return null;
      const serviceAddress = address(value.serviceAddress, false);
      return serviceAddress ? JSON.stringify({
        tenantId: value.tenantId, clientId: value.clientId, serviceAddress, staySignedIn: value.staySignedIn === true,
      }) : null;
    } catch {
      return null;
    }
  }

  function storage(name) {
    try { return globalThis[name]; } catch { return null; }
  }

  function savedSas() {
    for (const [name, remembered] of [['sessionStorage', false], ['localStorage', true]]) {
      try {
        const raw = storage(name)?.getItem('rf-cloud-storage');
        if (!raw) continue;
        const saved = JSON.parse(raw);
        const url = typeof saved === 'string' ? saved : saved?.connection?.containerUrl;
        if (typeof url !== 'string' || url.length > 8192) continue;
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || !parsed.searchParams.get('sig')
          || !AZURE.some((suffix) => parsed.hostname.toLowerCase().endsWith(suffix)) || parsed.pathname.split('/').filter(Boolean).length !== 1) continue;
        return { url, remembered, ...(Number.isFinite(saved?.connection?.connectedAt) ? { connectedAt: saved.connection.connectedAt } : {}) };
      } catch {
        // A malformed or blocked entry must not stop the rest of the export.
      }
    }
    return undefined;
  }

  function open(name) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => {
        if (request.result.version === 1 && !request.result.objectStoreNames.length) request.transaction.abort();
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        if (request.error?.name === 'AbortError') { request.preventDefault?.(); resolve(null); }
        else reject(request.error || new Error('Could not open ' + name));
      };
    });
  }

  function all(db, name) {
    if (!db || !db.objectStoreNames.contains(name)) return Promise.resolve([]);
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(name, 'readonly');
      const request = transaction.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not read ' + name));
    });
  }

  function u32(value) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    return bytes;
  }

  async function exportLegacy(options = {}) {
    const db = await open('reelforge');
    const newsroom = await open('reelforge-newsroom');
    const parts = [MAGIC.slice(), u32(1)];
    let offset = MAGIC.length + 4;
    const append = (blob) => {
      const ref = { offset, size: blob.size, type: blob.type || '' };
      parts.push(blob);
      offset += blob.size;
      return ref;
    };
    const file = (value) => value instanceof Blob ? value : value instanceof ArrayBuffer ? new Blob([value]) : null;
    const index = {
      app: 'reelforge', format: 1, createdAt: Date.now(), build: 'legacy-origin-export', files: true,
      settings: {}, folders: [], projects: [], media: [], clips: [],
    };
    try {
      for (const key of SETTINGS) {
        try {
          const value = storage('localStorage')?.getItem(key);
          if (typeof value === 'string') index.settings[key] = value;
        } catch {
          console.warn('ReelForge: could not read ' + key);
        }
      }
      for (const key of ['rf-microsoft-storage-settings', 'rf-shared-library']) {
        try {
          const raw = storage('localStorage')?.getItem(key);
          const value = typeof raw === 'string' ? setup(key, raw) : null;
          if (value) index.settings[key] = value;
        } catch {
          console.warn('ReelForge: could not read ' + key);
        }
      }
      if (options.includeSas === true) {
        const sas = savedSas();
        if (sas) index.legacySas = sas;
        else console.warn('ReelForge: no saved Azure SAS was found.');
      }
      index.projects = await all(db, 'projects');
      index.folders = await all(db, 'folders');
      for (const record of await all(db, 'media')) {
        const blob = file(record?.blob);
        if (record?.asset && blob) index.media.push({ asset: record.asset, file: append(blob) });
      }
      for (const record of await all(db, 'clips')) {
        const blob = file(record?.blob);
        if (!record?.meta || !blob) continue;
        const poster = file(record.poster);
        index.clips.push({ meta: record.meta, file: append(blob), poster: poster ? append(poster) : null });
      }
      if (newsroom) {
        const [shows, scripts, takes, blobs, settings] = await Promise.all([
          all(newsroom, 'shows'), all(newsroom, 'scripts'), all(newsroom, 'takes'), all(newsroom, 'takeBlobs'), all(newsroom, 'settings'),
        ]);
        const kept = {};
        for (const entry of settings) if (entry && ['types', 'prefs', 'graphics', 'looks'].includes(entry.key)) kept[entry.key] = entry.value;
        const videos = new Map(blobs.map((record) => [record?.id, file(record?.blob)]));
        const stories = new Map(shows.map((show) => [show.id, new Set((show.stories || []).map((story) => story.id))]));
        const saved = takes.filter((take) => videos.get(take.id) && stories.get(take.showId)?.has(take.storyId));
        if (shows.length || scripts.length || saved.length || Object.keys(kept).length) {
          const files = {};
          for (const take of saved) files[take.id] = append(videos.get(take.id));
          index.extras = { newsroom: {
            data: { shows, scripts, takes: saved, settings: kept },
            counts: [{ label: 'Newsroom shows', count: shows.length }, { label: 'Newsroom scripts', count: scripts.length }, { label: 'Newsroom takes', count: saved.length }],
            files,
          } };
        }
      }
      const json = new TextEncoder().encode(JSON.stringify(index));
      parts.push(json, u32(json.byteLength), MAGIC.slice());
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      if (typeof options.onSummary === 'function') {
        options.onSummary({
          projects: index.projects.length, folders: index.folders.length, media: index.media.length, clips: index.clips.length,
          newsroomTakes: index.extras ? index.extras.newsroom.data.takes.length : 0, bytes: blob.size,
        });
      }
      if (options.download !== false) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'ReelForge-legacy-' + new Date().toISOString().slice(0, 10) + '.rfbackup';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      console.info('ReelForge legacy export: ' + index.projects.length + ' projects, ' + index.media.length + ' media files, ' + index.clips.length + ' library assets.');
      return blob;
    } finally {
      db?.close();
      newsroom?.close();
    }
  }

  globalThis.reelforgeLegacyExport = exportLegacy;
  if (globalThis.REELFORGE_LEGACY_AUTO !== false) {
    globalThis.reelforgeLegacyExportRun = exportLegacy().catch((error) => {
      console.error('Could not export ReelForge data. Nothing was changed.', error);
      throw error;
    });
  }
})();
