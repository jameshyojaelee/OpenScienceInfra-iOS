/**
 * osi-pwa-shim.js — Browser / iOS Safari PWA runtime bridge for app.openscienceinfra.com.
 *
 * When running inside the native Tauri v2 iOS app, `__TAURI_INTERNALS__` is already present
 * and this shim stays completely inert (zero interference with native Swift/Rust bridges).
 *
 * When running on the web (iOS/iPadOS Safari, "Add to Home Screen" standalone PWA, Android,
 * or desktop browser), this shim installs:
 * - `window.__OSI_HOST__` (studioSlug, zero-flash obsidian transitions, returnToHub, openStudio)
 * - `window.__TAURI__.core.invoke` handling `plugin:osi-platform|*` AND lightweight studio
 *   lifecycle/vault/privacy/opened-files/runtime commands cleanly via IndexedDB & localStorage
 *   so zero "studio native command unavailable" errors ever appear in PWA mode.
 */
(function () {
  if (typeof window === 'undefined') return;
  if ('__TAURI_INTERNALS__' in window) return;

  var VAULT_DB_NAME = 'osi-pwa-storage-v1';
  var VAULT_STORE = 'vault';
  var HANDOFF_STORE = 'handoffs';
  var OFFLINE_KEY = 'osi:strict-offline';
  var PRIVACY_KEY_PREFIX = 'osi:privacy-tier:';

  var path = window.location.pathname || '/';
  var match = path.match(/\/studios\/([a-z0-9_-]+)(?:\/|$)/i);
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
    cytocount: 'CellCounts',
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
      pstash: 'pstash', dna: 'pstash', rna: 'pstash', prot: 'pstash', ftrs: 'pstash',
      gb: 'pstash', gbk: 'pstash', genbank: 'pstash', ape: 'pstash', fa: 'pstash',
      fasta: 'pstash', fna: 'pstash', faa: 'pstash', fastq: 'pstash', fq: 'pstash',
      ab1: 'pstash', abi: 'pstash', scf: 'pstash', ztr: 'pstash', gff: 'pstash',
      gff3: 'pstash', xdna: 'pstash', embl: 'pstash', sbol: 'pstash',
      fcs: 'flowcyto', lmd: 'flowcyto', wsp: 'flowcyto', flowcyto: 'flowcyto',
      tif: 'pixelogy', tiff: 'pixelogy', ome: 'pixelogy', czi: 'pixelogy', nd2: 'pixelogy',
      lif: 'pixelogy', svs: 'pixelogy', qptiff: 'pixelogy', dcm: 'pixelogy', nii: 'pixelogy',
      png: 'pixelogy', jpg: 'pixelogy', jpeg: 'pixelogy', dng: 'pixelogy', heic: 'pixelogy', heif: 'pixelogy',
      chem: 'bondsmith', chemz: 'bondsmith', mol: 'bondsmith', sdf: 'bondsmith',
      cdxml: 'bondsmith', cdx: 'bondsmith', jdx: 'bondsmith', dx: 'bondsmith', fid: 'bondsmith',
      sigcurve: 'sigcurve', pzfx: 'sigcurve', prism: 'sigcurve', csv: 'sigcurve', tsv: 'sigcurve', xlsx: 'sigcurve', xls: 'sigcurve',
      figsmith: 'figsmith', figsmithz: 'figsmith', svg: 'figsmith',
    };
    return map[ext] || null;
  }

  function mimeForExt(ext) {
    var mimes = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      tif: 'image/tiff',
      tiff: 'image/tiff',
      heic: 'image/heic',
      heif: 'image/heif',
      dng: 'image/x-adobe-dng',
      svg: 'image/svg+xml',
      csv: 'text/csv',
      tsv: 'text/tab-separated-values',
      json: 'application/json',
    };
    return mimes[ext] || 'application/octet-stream';
  }

  function sanitizeSubdir(webkitRelativePath) {
    if (!webkitRelativePath || typeof webkitRelativePath !== 'string') return '';
    var parts = webkitRelativePath.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length <= 1) return '';
    parts.pop(); // drop basename
    var safe = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i].trim();
      if (!seg || seg === '.' || seg === '..' || seg.charAt(0) === '.') continue;
      safe.push(seg.replace(/[:*?"<>|]/g, '_'));
    }
    return safe.join('/');
  }

  function splitNameExt(name) {
    var idx = name.lastIndexOf('.');
    if (idx > 0 && idx + 1 < name.length) {
      return { stem: name.slice(0, idx), ext: name.slice(idx + 1) };
    }
    return { stem: name, ext: '' };
  }

  function fallbackHashHex(bytes) {
    // Deterministic 64-bit FNV-1a-derived hex fallback when crypto.subtle is unavailable.
    var h1 = 0x811c9dc5;
    var h2 = 0x9e3779b9;
    for (var i = 0; i < bytes.length; i++) {
      h1 ^= bytes[i];
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= bytes[i] ^ (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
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

  async function idbDelete(storeName, key) {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readwrite');
      var req = tx.objectStore(storeName).delete(key);
      req.onsuccess = function () { resolve(true); };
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
    var contentSha256 = (await sha256Hex(buf)) || fallbackHashHex(buf);
    var shortHash = contentSha256.slice(0, 8);
    var ext = extOf(file.name);
    var owner = preferredStudio || studioForExt(ext);
    var folder = (owner && STUDIO_FOLDER[owner]) || 'Imports';
    var subDir = sanitizeSubdir(file.webkitRelativePath);
    var prefix = 'OSI-Vault/' + folder + '/' + (subDir ? subDir + '/' : '');
    var relPath = prefix + file.name;

    // Never silently overwrite a colliding filename (e.g. two Tube_001.fcs from different folders).
    var existing = await idbGet(VAULT_STORE, relPath);
    if (existing && existing.sha256 && existing.sha256 !== contentSha256) {
      var parts = splitNameExt(file.name);
      var uniqueName = parts.ext
        ? parts.stem + '__' + shortHash + '.' + parts.ext
        : file.name + '__' + shortHash;
      relPath = prefix + uniqueName;
    } else if (existing && !existing.sha256 && existing.bytesBase64 !== uint8ToBase64(buf)) {
      var partsLegacy = splitNameExt(file.name);
      var uniqueLegacy = partsLegacy.ext
        ? partsLegacy.stem + '__' + shortHash + '.' + partsLegacy.ext
        : file.name + '__' + shortHash;
      relPath = prefix + uniqueLegacy;
    }

    var finalName = relPath.split('/').pop() || file.name;
    await idbPut(VAULT_STORE, {
      path: relPath,
      name: finalName,
      originalName: file.name,
      relativePath: subDir ? subDir + '/' + file.name : file.name,
      extension: ext,
      sizeBytes: buf.byteLength,
      sha256: contentSha256,
      bytesBase64: uint8ToBase64(buf),
      updatedAt: Date.now(),
    });
    return {
      path: relPath,
      name: finalName,
      extension: ext,
      sizeBytes: buf.byteLength,
      sha256: contentSha256,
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
        if (slug !== 'hub') {
          throw new Error('Permission denied: only the Hub shell may change Strict Offline Mode');
        }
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
        var requestedStudio = String(args.studioSlug || '');
        if (slug !== 'hub' && requestedStudio && requestedStudio.toLowerCase() !== slug && requestedStudio.toLowerCase() !== 'handoff') {
          throw new Error('Permission denied: studio ' + slug + ' cannot write to ' + requestedStudio);
        }
        var folder = requestedStudio.toLowerCase() === 'handoff'
          ? 'Handoff'
          : requestedStudio.toLowerCase() === 'reviews'
            ? 'Reviews'
            : (STUDIO_FOLDER[requestedStudio] || 'Imports');
        var relName = String(args.relativeName || 'untitled').replace(/^\/+/, '');
        if (relName.indexOf('..') !== -1 || relName.indexOf('\\') !== -1) {
          throw new Error('Invalid vault path: ' + relName);
        }
        var fullPath = 'OSI-Vault/' + folder + '/' + relName;
        var raw = base64ToUint8(args.bytesBase64 || '');
        var writeSha = (await sha256Hex(raw)) || fallbackHashHex(raw);
        var item = {
          path: fullPath,
          name: relName.split('/').pop() || relName,
          extension: extOf(relName),
          sizeBytes: raw.byteLength,
          sha256: writeSha,
          bytesBase64: args.bytesBase64 || '',
          updatedAt: Date.now(),
        };
        await idbPut(VAULT_STORE, item);
        return {
          path: item.path,
          name: item.name,
          extension: item.extension,
          sizeBytes: item.sizeBytes,
          sha256: item.sha256,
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
        var fromSlug = inp.fromApp || inp.fromStudio || slug;
        var toSlug = inp.toApp || inp.toStudio || 'sigcurve';
        if (slug !== 'hub' && fromSlug && fromSlug !== slug) {
          throw new Error('Permission denied: studio ' + slug + ' cannot spoof handoff from ' + fromSlug);
        }
        var id =
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : 'ho-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        var hBytes = base64ToUint8(inp.bytesBase64 || '');
        var hSha256 = (await sha256Hex(hBytes)) || fallbackHashHex(hBytes);
        var hFileName = inp.fileName || 'payload.bin';
        var hMime = inp.mimeType || 'application/octet-stream';
        var hPath = 'OSI-Vault/Handoff/' + id + '/payload/' + hFileName;
        var hContract = inp.payloadContract || (
          hMime.indexOf('image/svg+xml') === 0 ? 'osi.panel.svg/1'
            : hMime.indexOf('image/png') === 0 ? 'osi.panel.png/1'
              : 'osi.table/1'
        );
        var payload = {
          schemaVersion: 'osi-handoff-v2',
          protocol: 'osi-handoff-v2',
          handoffId: id,
          fromApp: fromSlug,
          toApp: toSlug,
          fromStudio: fromSlug,
          toStudio: toSlug,
          payloadContract: hContract,
          mimeType: hMime,
          label: inp.label || hFileName || 'Handoff',
          fileName: hFileName,
          filePath: hPath,
          sizeBytes: hBytes.byteLength,
          rawSha256: hSha256,
          sha256: hSha256,
          provenance: {
            sourceSha256: inp.sourceSha256 || hSha256,
            rawInputSha256s: Array.isArray(inp.rawInputSha256s) ? inp.rawInputSha256s : [],
          },
          createdAtIso: new Date().toISOString(),
          metadata: inp.metadata || {},
        };
        if (inp.cleanSha256 || hContract.indexOf('osi.panel.svg') === 0) {
          payload.cleanSha256 = inp.cleanSha256 || hSha256;
        }
        if (inp.sourceUri) payload.sourceUri = inp.sourceUri;
        if (inp.sourceRev) payload.sourceRev = inp.sourceRev;
        if (inp.appVersion) payload.appVersion = inp.appVersion;
        if (inp.recipeSha256) payload.recipeSha256 = inp.recipeSha256;
        if (Array.isArray(inp.rawInputSha256s)) payload.rawInputSha256s = inp.rawInputSha256s;
        if (Array.isArray(inp.attachedFiles)) payload.attachedFiles = inp.attachedFiles;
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

  /**
   * Handle common studio lifecycle/vault/privacy/runtime commands cleanly in PWA mode
   * so studios never show spurious "native command unavailable" error banners in Safari.
   */
  async function handleStudioPwaCompat(studioSlug, cmd, args) {
    args = args || {};
    switch (cmd) {
      case 'get_opened_files':
      case 'get_pending_open_files':
        return [];

      case 'read_opened_file': {
        var targetPath = args.path || args.filePath;
        if (!targetPath) return null;
        var rec = await idbGet(VAULT_STORE, targetPath);
        if (!rec) return null;
        var rawBytes = base64ToUint8(rec.bytesBase64);
        return {
          path: rec.path,
          name: rec.name,
          extension: rec.extension || extOf(rec.name),
          bytesBase64: rec.bytesBase64,
          text: new TextDecoder('utf-8', { fatal: false }).decode(rawBytes),
          sizeBytes: rec.sizeBytes,
          sha256: rec.sha256 || '',
        };
      }

      case 'open_image_path':
      case 'open_file_path':
      case 'load_image_path': {
        var imgTarget = args.path || args.filePath || args.file;
        if (!imgTarget) throw new Error('open_image_path requires a Vault file path');
        var imgRec = await idbGet(VAULT_STORE, imgTarget);
        if (!imgRec) throw new Error('Vault image not found: ' + imgTarget);
        var imgExt = imgRec.extension || extOf(imgRec.name);
        return {
          path: imgRec.path,
          name: imgRec.name,
          extension: imgExt,
          mimeType: mimeForExt(imgExt),
          bytesBase64: imgRec.bytesBase64,
          sizeBytes: imgRec.sizeBytes,
          sha256: imgRec.sha256 || '',
          // OSI v2 spatial calibration invariant: NEVER fabricate 1.0 um/px when uncalibrated.
          um_per_px: null,
          calibrationSource: 'uncalibrated',
        };
      }

      case 'vault_get_root':
      case 'vault_set_root':
        return 'OSI-Vault/' + (STUDIO_FOLDER[studioSlug] || 'Imports');

      case 'vault_list':
      case 'vault_list_files':
      case 'vault_list_fcs':
      case 'vault_read_dir': {
        var rows = await handleOsiPlatform('vault_list', { studioSlug: studioSlug });
        return rows.map(function (r) {
          return {
            path: r.path,
            relativePath: r.name,
            name: r.name,
            extension: r.extension,
            sizeBytes: r.sizeBytes,
            modifiedUnixMs: Date.now(),
            isDir: false,
          };
        });
      }

      case 'vault_read_bytes':
      case 'vault_read_file':
      case 'vault_read_fcs': {
        var readPath = args.path || ('OSI-Vault/' + (STUDIO_FOLDER[studioSlug] || 'Imports') + '/' + (args.relativePath || args.name || ''));
        var found = await idbGet(VAULT_STORE, readPath);
        if (!found) return null;
        return { bytesBase64: found.bytesBase64, sizeBytes: found.sizeBytes };
      }

      case 'vault_write_bytes':
      case 'vault_write_file': {
        var rel = args.relativePath || args.name || args.path || 'untitled.bin';
        var b64 = args.bytesBase64 || (typeof args.content === 'string' ? uint8ToBase64(new TextEncoder().encode(args.content)) : '');
        return handleOsiPlatform('vault_write_bytes', {
          studioSlug: studioSlug,
          relativeName: rel,
          bytesBase64: b64,
        });
      }

      case 'vault_delete_file': {
        if (args.path) await idbDelete(VAULT_STORE, args.path);
        return true;
      }

      case 'vault_read_workspace': {
        var wsKey = 'osi:ws:' + studioSlug;
        return localStorage.getItem(wsKey);
      }

      case 'vault_write_workspace': {
        var saveKey = 'osi:ws:' + studioSlug;
        var wsData = typeof args.content === 'string' ? args.content : JSON.stringify(args.workspace || args.data || {});
        localStorage.setItem(saveKey, wsData);
        return { ok: true };
      }

      case 'get_strict_offline':
      case 'get_strict_offline_mode':
        return localStorage.getItem(OFFLINE_KEY) === '1';

      case 'set_strict_offline':
      case 'set_strict_offline_mode': {
        var nextOffline = Boolean(args.enabled !== undefined ? args.enabled : args.strict);
        localStorage.setItem(OFFLINE_KEY, nextOffline ? '1' : '0');
        return nextOffline;
      }

      case 'get_privacy_tier':
        return localStorage.getItem(PRIVACY_KEY_PREFIX + studioSlug) || 'summary_only';

      case 'set_privacy_tier': {
        var nextTier = String(args.tier || 'summary_only');
        localStorage.setItem(PRIVACY_KEY_PREFIX + studioSlug, nextTier);
        return nextTier;
      }

      case 'update_document_sensitivity':
      case 'mark_document_dirty':
      case 'sync_active_document':
      case 'flush_caches':
      case 'flush_asset_cache':
        return { ok: true };

      case 'get_platform_info':
        return {
          os: 'ios',
          arch: 'wasm32',
          version: '0.1.0-pwa',
          displayServer: 'webkit-pwa',
          platform: isPad ? 'ipados' : 'ios',
        };

      case 'get_desktop_runtime_info':
      case 'get_runtime_info':
      case 'get_handoff_runtime_info':
        return {
          app: studioSlug,
          identifier: 'com.openscienceinfra.app',
          version: '0.1.0-pwa',
          platform: isPad ? 'ipados' : 'ios',
          runtime: 'pwa',
          pid: 0,
          host: window.location.host,
          port: 0,
          wsUrl: '',
          mcpUrl: '',
          mcpHttpUrl: '',
          protocolScheme: '',
          ownedRuntimeFile: false,
        };

      case 'get_platform_capabilities':
        return {
          platform: isPad ? 'ipados' : 'ios',
          runtime: 'pwa',
          clipboardBackend: 'web-clipboard',
          motionBackend: 'browser',
          supportsMultiWindow: false,
          supportsLocalCli: false,
          supportsOdr: false,
        };

      case 'ws_bridge_status':
        return {
          running: false,
          host: '',
          port: 0,
          url: '',
          connectedClients: 0,
          allowedOrigins: [],
        };

      case 'detect_agent_configs':
      case 'get_agent_statuses':
      case 'detect_local_ai_clis':
      case 'discover_biosuite_peers':
      case 'detect_external_vector_apps':
      case 'list_open_windows':
      case 'list_installed_onnx_models':
      case 'list_onnx_runtimes':
      case 'list_synthetic_fixtures':
      case 'crispr_list_genomes':
        return [];

      case 'detect_external_tools':
        return { personal_ai_clis: [] };

      case 'copilot_detect_providers':
        return {
          privacyTier: localStorage.getItem(PRIVACY_KEY_PREFIX + studioSlug) || 'open_local_default',
          mcpHttpUrl: '',
          skillAvailable: false,
          providers: [],
        };

      default:
        throw new Error('PWA mode: studio native command unavailable (' + studioSlug + '|' + cmd + ')');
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
    pendingRunId: params.get('run'),
    returnToHub: function () {
      document.documentElement.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '0';
      setTimeout(function () { window.location.href = '/'; }, 120);
    },
    openStudio: async function (targetSlug, options) {
      var qs = new URLSearchParams();
      if (options && options.handoffId) qs.set('handoff', options.handoffId);
      if (options && options.filePath) qs.set('file', options.filePath);
      if (options && options.runId) qs.set('run', options.runId);
      var suffix = qs.toString() ? '?' + qs.toString() : '';
      document.documentElement.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '0';
      setTimeout(function () {
        window.location.href = '/studios/' + encodeURIComponent(targetSlug) + '/' + suffix;
      }, 120);
    },
  });

  window.__TAURI__ = {
    core: {
      invoke: async function (command, args) {
        if (typeof command === 'string') {
          if (command.indexOf('plugin:osi-platform|') === 0) {
            return handleOsiPlatform(command.slice('plugin:osi-platform|'.length), args);
          }
          if (command.indexOf('plugin:') === 0) {
            var sep = command.indexOf('|');
            if (sep > 7) {
              var studioName = command.slice(7, sep);
              var studioCmd = command.slice(sep + 1);
              return handleStudioPwaCompat(studioName, studioCmd, args);
            }
          }
          if (command === 'osi_host_drain_pending_open_files') {
            return [];
          }
          if (command === 'osi_host_enabled_studios') {
            return ['pstash', 'flowcyto', 'pixelogy', 'cytocount', 'bondsmith', 'sigcurve', 'figsmith'];
          }
        }
        throw new Error('PWA mode: command unavailable (' + command + ')');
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

  // Mount a native-feeling "<- Hub" button inside CytoCount's top bar when running under OSI Hub,
  // and deliver any Hub pending file or batch run into CytoCount's #fileInput without modifying CytoCount.
  if (slug === 'cytocount') {
    var deliverPendingToCytoCount = async function () {
      var pendingFile = params.get('file');
      var pendingRun = params.get('run');
      if (!pendingFile && !pendingRun) return;
      var inputEl = document.getElementById('fileInput');
      if (!inputEl || typeof DataTransfer === 'undefined') return;
      var paths = [];
      if (pendingRun) {
        var manifestRec = await idbGet(VAULT_STORE, 'OSI-Vault/Handoff/Runs/' + pendingRun + '/osi-refs.json');
        if (manifestRec && manifestRec.bytesBase64) {
          try {
            var parsed = JSON.parse(new TextDecoder('utf-8').decode(base64ToUint8(manifestRec.bytesBase64)));
            if (parsed && Array.isArray(parsed.files)) {
              for (var k = 0; k < parsed.files.length; k++) {
                if (parsed.files[k] && parsed.files[k].path) paths.push(parsed.files[k].path);
              }
            }
          } catch (_) {}
        }
      } else if (pendingFile) {
        paths.push(pendingFile);
      }
      if (!paths.length) return;
      var dt = new DataTransfer();
      for (var p = 0; p < paths.length; p++) {
        var rec = await idbGet(VAULT_STORE, paths[p]);
        if (!rec || !rec.bytesBase64) continue;
        var bytes = base64ToUint8(rec.bytesBase64);
        var fExt = rec.extension || extOf(rec.name);
        dt.items.add(new File([bytes], rec.name, { type: mimeForExt(fExt) }));
      }
      if (dt.files.length > 0) {
        inputEl.files = dt.files;
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    var mountCytoCountHubButton = function () {
      var left = document.querySelector('.topbar-left');
      if (!left || left.querySelector('[data-osi-hub-return]')) return;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary';
      btn.setAttribute('data-osi-hub-return', '1');
      btn.setAttribute('aria-label', 'Return to Open Science Infra Hub');
      btn.textContent = '\u2190 Hub';
      btn.style.flex = '0 0 auto';
      btn.style.width = 'auto';
      btn.style.minWidth = '0';
      btn.style.paddingInline = '8px';
      btn.style.whiteSpace = 'nowrap';
      btn.addEventListener('click', function () {
        if (window.__OSI_HOST__ && typeof window.__OSI_HOST__.returnToHub === 'function') {
          window.__OSI_HOST__.returnToHub();
        } else {
          window.location.href = '/';
        }
      });
      left.insertBefore(btn, left.firstChild);
      setTimeout(function () { deliverPendingToCytoCount().catch(function () {}); }, 150);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountCytoCountHubButton, { once: true });
    } else {
      mountCytoCountHubButton();
    }
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker
        .register('/sw.js', { scope: '/' })
        .then(function (reg) {
          if (reg && typeof reg.update === 'function') reg.update().catch(function () {});
        })
        .catch(function () {});
    });
  }
})();
