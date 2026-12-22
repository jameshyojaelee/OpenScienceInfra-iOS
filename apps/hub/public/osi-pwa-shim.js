/**
 * osi-pwa-shim.js — Browser / iOS Safari PWA runtime bridge for app.openscienceinfra.com.
 *
 * When running inside the native Tauri v2 iOS app, `__TAURI_INTERNALS__` is already present
 * and this shim stays completely inert (zero interference with native Swift/Rust bridges).
 *
 * When running on the web (iOS/iPadOS Safari, "Add to Home Screen" standalone PWA, Android,
 * or desktop browser), this shim installs:
 * - `window.__OSI_HOST__` (studioSlug, zero-flash obsidian transitions, returnToHub, openStudio)
 * - `window.__TAURI__.core.invoke` for `plugin:osi-platform|*` backed by IndexedDB Vault/Handoffs,
 *   native iOS `<input type="file">`, `navigator.share` Share Sheet, camera capture, and clipboard.
 */
(function () {
  if (typeof window === 'undefined') return;
  if ('__TAURI_INTERNALS__' in window) return;

  var VAULT_DB_NAME = 'osi-pwa-storage-v1';
  var VAULT_STORE = 'vault';
  var HANDOFF_STORE = 'handoffs';
  var OFFLINE_KEY = 'osi:strict-offline';

  var path = window.location.pathname || '/';
  var match = path.match(/\/studios\/([a-z0-9_-]+)\//i);
  var slug = match ? match[1].toLowerCase() : 'hub';
  var params = new URLSearchParams(window.location.search || '');
  var isPad =
    /iPad/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
  var isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || isPad;

  var STUDIO_FOLDER = {
    pstash: 'Plasmids',
    flowcyto: 'Cytometry',
    pixelogy: 'Imaging',
    bondsmith: 'Chemistry',
    sigcurve: 'Stats',
    figsmith: 'Figures',
  };

  function extOf(name) {
    var base = String(name || '').split('/').pop() || '';
    var i = base.lastIndexOf('.');
    return i > 0 ? base.slice(i + 1).toLowerCase() : '';
  }

  function studioForExt(ext) {
    var map = {
      pstash: 'pstash', dna: 'pstash', rna: 'pstash', prot: 'pstash', gb: 'pstash',
      gbk: 'pstash', ape: 'pstash', fa: 'pstash', fasta: 'pstash', fastq: 'pstash', ab1: 'pstash',
      fcs: 'flowcyto', wsp: 'flowcyto', flowcyto: 'flowcyto',
      tif: 'pixelogy', tiff: 'pixelogy', czi: 'pixelogy', nd2: 'pixelogy', lif: 'pixelogy',
      svs: 'pixelogy', dcm: 'pixelogy', nii: 'pixelogy', png: 'pixelogy', jpg: 'pixelogy', jpeg: 'pixelogy', dng: 'pixelogy',
      chem: 'bondsmith', chemz: 'bondsmith', mol: 'bondsmith', sdf: 'bondsmith', cdxml: 'bondsmith', jdx: 'bondsmith', dx: 'bondsmith', fid: 'bondsmith',
      sigcurve: 'sigcurve', pzfx: 'sigcurve', prism: 'sigcurve', csv: 'sigcurve', tsv: 'sigcurve', xlsx: 'sigcurve',
      figsmith: 'figsmith', figsmithz: 'figsmith', svg: 'figsmith',
    };
    return map[ext] || null;
  }

  function uint8ToBase64(bytes) {
    var chunkSize = 24576;
    var chunks = [];
    for (var i = 0; i < bytes.length; i += chunkSize) {
      chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
    }
    return btoa(chunks.join(''));
  }

  function base64ToUint8(b64) {
    var bin = atob(b64 || '');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function sha256Hex(bytes) {
    try {
      if (crypto && crypto.subtle) {
        var digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest))
          .map(function (b) { return b.toString(16).padStart(2, '0'); })
          .join('');
      }
    } catch (_) {}
    return '';
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(VAULT_DB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(VAULT_STORE)) {
          db.createObjectStore(VAULT_STORE, { keyPath: 'path' });
        }
        if (!db.objectStoreNames.contains(HANDOFF_STORE)) {
          db.createObjectStore(HANDOFF_STORE, { keyPath: 'handoffId' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  async function idbGetAll(storeName) {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readonly');
      var req = tx.objectStore(storeName).getAll();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error); };
    });
  }

  async function idbGet(storeName, key) {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readonly');
      var req = tx.objectStore(storeName).get(key);
      req.onsuccess = function () { resolve(req.result || null); };
      req.onerror = function () { reject(req.error); };
    });
  }

  async function idbPut(storeName, value) {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readwrite');
      var req = tx.objectStore(storeName).put(value);
      req.onsuccess = function () { resolve(value); };
      req.onerror = function () { reject(req.error); };
    });
  }

  var channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('osi-pwa-events') : null;
  var listeners = new Map();

  function emitLocal(eventName, payload) {
    var set = listeners.get(eventName);
    if (set) {
      set.forEach(function (fn) {
        try { fn({ payload: payload }); } catch (_) {}
      });
    }
    try {
      window.dispatchEvent(new CustomEvent(eventName, { detail: payload }));
    } catch (_) {}
  }

  if (channel) {
    channel.onmessage = function (ev) {
      if (ev.data && ev.data.eventName) {
        emitLocal(ev.data.eventName, ev.data.payload);
      }
    };
  }

  function broadcastEvent(eventName, payload) {
    emitLocal(eventName, payload);
    if (channel) {
      try { channel.postMessage({ eventName: eventName, payload: payload }); } catch (_) {}
    }
  }

  function pickViaInput(opts) {
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      input.type = 'file';
      if (opts.multiple) input.multiple = true;
      if (opts.accept) input.accept = opts.accept;
      if (opts.capture) input.setAttribute('capture', opts.capture);
      if (opts.directory) {
        input.setAttribute('webkitdirectory', '');
        input.setAttribute('directory', '');
      }
      input.style.position = 'fixed';
      input.style.left = '-9999px';
      document.body.appendChild(input);

      var settled = false;
      function finish(files) {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(files);
      }

      input.addEventListener('change', function () {
        finish(Array.from(input.files || []));
      });
      input.addEventListener('cancel', function () { finish([]); });
      window.addEventListener(
        'focus',
        function () {
          setTimeout(function () {
            if (!settled) finish(Array.from(input.files || []));
          }, 400);
        },
        { once: true },
      );
      input.click();
    });
  }

  async function storePickedFile(file, preferredStudio) {
    var buf = new Uint8Array(await file.arrayBuffer());
    var ext = extOf(file.name);
    var owner = preferredStudio || studioForExt(ext);
    var folder = (owner && STUDIO_FOLDER[owner]) || 'Imports';
    var relPath = 'OSI-Vault/' + folder + '/' + file.name;
    await idbPut(VAULT_STORE, {
      path: relPath,
      name: file.name,
      extension: ext,
      sizeBytes: buf.byteLength,
      bytesBase64: uint8ToBase64(buf),
      updatedAt: Date.now(),
    });
    return {
      path: relPath,
      name: file.name,
      extension: ext,
      sizeBytes: buf.byteLength,
    };
  }

  async function handleOsiPlatform(cmd, args) {
    args = args || {};
    switch (cmd) {
      case 'get_system_info':
        return {
          deviceClass: isPad ? 'ipad' : isIOS ? 'iphone' : 'desktop',
          osVersion: navigator.userAgent,
          memoryTierMb: (navigator.deviceMemory || 4) * 1024,
          safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
          vaultRoot: 'OSI-Vault',
          strictOffline: localStorage.getItem(OFFLINE_KEY) === '1',
          applePencilSupported: isPad,
        };

      case 'set_strict_offline': {
        var enabled = Boolean(args.enabled);
        localStorage.setItem(OFFLINE_KEY, enabled ? '1' : '0');
        broadcastEvent('osi:strict-offline-changed', { enabled: enabled });
        return enabled;
      }

      case 'pick_files': {
        var exts = Array.isArray(args.extensions) ? args.extensions : [];
        var accept = exts.length
          ? exts.map(function (e) { return '.' + String(e).replace(/^\./, ''); }).join(',')
          : undefined;
        var files = await pickViaInput({ multiple: args.multiple !== false, accept: accept });
        var out = [];
        for (var i = 0; i < files.length; i++) {
          out.push(await storePickedFile(files[i], args.studioSlug));
        }
        return out;
      }

      case 'pick_folder': {
        var folderFiles = await pickViaInput({ directory: true, multiple: true });
        if (!folderFiles.length) return null;
        var first = folderFiles[0];
        var folderName = (first.webkitRelativePath || first.name).split('/')[0] || 'ImportedFolder';
        var totalBytes = 0;
        for (var j = 0; j < folderFiles.length; j++) {
          totalBytes += folderFiles[j].size;
          await storePickedFile(folderFiles[j], args.studioSlug);
        }
        return {
          path: 'OSI-Vault/Imports/' + folderName,
          name: folderName,
          extension: '',
          sizeBytes: totalBytes,
        };
      }

      case 'save_or_share_file': {
        var name = args.suggestedName || 'export.bin';
        var mime = args.mimeType || 'application/octet-stream';
        var bytes = base64ToUint8(args.bytesBase64 || '');
        var fileObj = new File([bytes], name, { type: mime });
        var shared = false;
        if (navigator.share && navigator.canShare && navigator.canShare({ files: [fileObj] })) {
          try {
            await navigator.share({ files: [fileObj], title: name });
            shared = true;
          } catch (err) {
            if (err && err.name === 'AbortError') {
              return { path: 'OSI-Vault/Exports/' + name, shared: false };
            }
          }
        }
        if (!shared) {
          var blobUrl = URL.createObjectURL(fileObj);
          var a = document.createElement('a');
          a.href = blobUrl;
          a.download = name;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          setTimeout(function () {
            a.remove();
            URL.revokeObjectURL(blobUrl);
          }, 1500);
        }
        return { path: 'OSI-Vault/Exports/' + name, shared: shared };
      }

      case 'vault_list': {
        var all = await idbGetAll(VAULT_STORE);
        var folderFilter = args.studioSlug ? STUDIO_FOLDER[args.studioSlug] : null;
        return all
          .filter(function (row) {
            if (!folderFilter) return true;
            return row.path.indexOf('OSI-Vault/' + folderFilter + '/') === 0;
          })
          .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
          .map(function (row) {
            return {
              path: row.path,
              name: row.name,
              extension: row.extension,
              sizeBytes: row.sizeBytes,
            };
          });
      }

      case 'vault_read_bytes': {
        var rec = await idbGet(VAULT_STORE, args.path);
        if (!rec) throw new Error('Vault file not found: ' + args.path);
        return { bytesBase64: rec.bytesBase64, sizeBytes: rec.sizeBytes };
      }

      case 'vault_write_bytes': {
        var folder = STUDIO_FOLDER[args.studioSlug] || 'Imports';
        var relName = String(args.relativeName || 'untitled').replace(/^\/+/, '');
        var fullPath = 'OSI-Vault/' + folder + '/' + relName;
        var raw = base64ToUint8(args.bytesBase64 || '');
        var item = {
          path: fullPath,
          name: relName.split('/').pop() || relName,
          extension: extOf(relName),
          sizeBytes: raw.byteLength,
          bytesBase64: args.bytesBase64 || '',
          updatedAt: Date.now(),
        };
        await idbPut(VAULT_STORE, item);
        return {
          path: item.path,
          name: item.name,
          extension: item.extension,
          sizeBytes: item.sizeBytes,
        };
      }

      case 'write_clipboard_multi_uti': {
        var p = args.payload || {};
        if (navigator.clipboard && typeof ClipboardItem !== 'undefined' && p.pngBase64) {
          try {
            var pngBlob = new Blob([base64ToUint8(p.pngBase64)], { type: 'image/png' });
            var items = { 'image/png': pngBlob };
            if (p.svgString || p.plainText) {
              items['text/plain'] = new Blob([p.plainText || p.svgString], { type: 'text/plain' });
            }
            await navigator.clipboard.write([new ClipboardItem(items)]);
            return { ok: true };
          } catch (_) {}
        }
        if (navigator.clipboard && (p.svgString || p.plainText)) {
          await navigator.clipboard.writeText(p.plainText || p.svgString);
          return { ok: true };
        }
        return { ok: false };
      }

      case 'capture_lab_image': {
        var captured = await pickViaInput({
          multiple: false,
          accept: 'image/*',
          capture: 'environment',
        });
        if (!captured.length) return null;
        var imgFile = captured[0];
        var imgBytes = new Uint8Array(await imgFile.arrayBuffer());
        var stored = await storePickedFile(imgFile, 'pixelogy');
        var dims = { width: 0, height: 0 };
        try {
          var bmp = await createImageBitmap(imgFile);
          dims.width = bmp.width;
          dims.height = bmp.height;
          bmp.close();
        } catch (_) {}
        return {
          path: stored.path,
          name: stored.name,
          width: dims.width,
          height: dims.height,
          bitDepth: 8,
          format: stored.extension || 'png',
          sha256: await sha256Hex(imgBytes),
        };
      }

      case 'video_export_probe':
        return {
          available: false,
          backend: 'unavailable',
          encoders: { h264: false, hevc: false, gif: false, webp: false },
        };

      case 'create_handoff': {
        var inp = args.input || {};
        var id =
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : 'ho-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        var hPath = 'OSI-Vault/Handoff/' + id + '/' + (inp.fileName || 'payload.bin');
        var payload = {
          handoffId: id,
          fromStudio: inp.fromStudio || slug,
          toStudio: inp.toStudio || 'sigcurve',
          mimeType: inp.mimeType || 'application/octet-stream',
          label: inp.label || inp.fileName || 'Handoff',
          fileName: inp.fileName || 'payload.bin',
          filePath: hPath,
          createdAtIso: new Date().toISOString(),
          metadata: inp.metadata || {},
        };
        await idbPut(HANDOFF_STORE, {
          handoffId: id,
          payload: payload,
          bytesBase64: inp.bytesBase64 || '',
        });
        broadcastEvent('osi:handoff-received', payload);
        return payload;
      }

      case 'consume_handoff': {
        var found = await idbGet(HANDOFF_STORE, args.handoffId);
        if (!found) throw new Error('Handoff not found: ' + args.handoffId);
        return { payload: found.payload, bytesBase64: found.bytesBase64 };
      }

      case 'list_handoffs': {
        var list = await idbGetAll(HANDOFF_STORE);
        return list
          .map(function (r) { return r.payload; })
          .filter(function (h) { return !args.toStudio || h.toStudio === args.toStudio; })
          .sort(function (a, b) { return b.createdAtIso.localeCompare(a.createdAtIso); });
      }

      case 'trigger_haptic':
        if (navigator.vibrate) {
          try { navigator.vibrate(args.style === 'medium' ? 14 : 8); } catch (_) {}
        }
        return null;

      case 'ensure_odr_pack':
        return { tag: args.tag || '', ready: true, mountPath: null };

      default:
        throw new Error('Unsupported PWA osi-platform command: ' + cmd);
    }
  }

  window.__OSI_HOST__ = Object.freeze({
    schemaVersion: 1,
    hostVersion: '0.1.0-pwa',
    runtime: 'pwa',
    platform: isPad ? 'ipados' : 'ios',
    studioSlug: slug,
    vaultRoot: 'OSI-Vault',
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    applePencilConnected: isPad,
    pendingOpenFile: params.get('file'),
    pendingHandoffId: params.get('handoff'),
    returnToHub: function () {
      document.documentElement.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '0';
      setTimeout(function () { window.location.href = '/index.html'; }, 120);
    },
    openStudio: async function (targetSlug, options) {
      var qs = new URLSearchParams();
      if (options && options.handoffId) qs.set('handoff', options.handoffId);
      if (options && options.filePath) qs.set('file', options.filePath);
      var suffix = qs.toString() ? '?' + qs.toString() : '';
      document.documentElement.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '0';
      setTimeout(function () {
        window.location.href = '/studios/' + encodeURIComponent(targetSlug) + '/index.html' + suffix;
      }, 120);
    },
  });

  // Expose ONLY `plugin:osi-platform|*` via `window.__TAURI__` so studios keep using their
  // browser/WASM scientific engines while getting native-grade Vault, Handoff, Share & Camera!
  window.__TAURI__ = {
    core: {
      invoke: async function (command, args) {
        if (typeof command === 'string' && command.indexOf('plugin:osi-platform|') === 0) {
          return handleOsiPlatform(command.slice('plugin:osi-platform|'.length), args);
        }
        throw new Error('PWA mode: studio native command unavailable (' + command + ')');
      },
    },
    event: {
      listen: async function (eventName, handler) {
        if (!listeners.has(eventName)) listeners.set(eventName, new Set());
        listeners.get(eventName).add(handler);
        return function () {
          var set = listeners.get(eventName);
          if (set) set.delete(handler);
        };
      },
    },
  };

  document.documentElement.classList.add('osi-mobile-host', 'osi-pwa-mode');
  document.documentElement.dataset.osiStudio = slug;
  document.documentElement.style.backgroundColor = '#050608';
  if (slug !== 'hub') {
    document.documentElement.style.opacity = '0';
    requestAnimationFrame(function () {
      document.documentElement.style.transition = 'opacity 220ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '1';
    });
  }
})();
