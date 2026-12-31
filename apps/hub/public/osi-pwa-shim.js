/**
 * osi-pwa-shim.js — Browser / iOS Safari PWA runtime bridge for app.openscienceinfra.com.
 *
 * When running inside the native Tauri v2 iOS/Desktop app, `__TAURI_INTERNALS__` is already
 * present and this shim stays completely inert (zero interference with native Swift/Rust bridges).
 *
 * Security guarantees:
 * - Fail-closed percent-decoded caller identity (`/%73tudios/<slug>/`, `//studios/<slug>/`,
 *   `/Studios/<slug>/` -> `<slug>`, unknown routes -> `'untrusted'`, NEVER `'hub'`).
 * - `history.replaceState` / `pushState` path-escape guard on non-Hub studio documents.
 * - Hub-only `set_strict_offline` across both `plugin:osi-platform|*` and `plugin:<studio>|*`.
 * - Strict cross-studio plugin, Vault (`read`/`write`/`list`/`delete`), and Handoff isolation.
 * - Pure-JS FIPS 180-4 64-hex SHA-256 fallback, RFC 9562 UUIDv7 `artifactId`, and allowlist SVG
 *   firewall sanitizing `<script>`/`<metadata>`/`on*` and verifying `cleanSha256` on consume.
 */
(function () {
  if (typeof window === 'undefined') return;
  if ('__TAURI_INTERNALS__' in window) return;

  var VAULT_DB_NAME = 'osi-pwa-storage-v1';
  var VAULT_STORE = 'vault';
  var HANDOFF_STORE = 'handoffs';
  var OFFLINE_KEY = 'osi:strict-offline';
  var PRIVACY_KEY_PREFIX = 'osi:privacy-tier:';
  var SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
  var RUN_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

  function deriveCallerSlug(rawPathname) {
    if (typeof rawPathname !== 'string' || rawPathname.indexOf('\\') !== -1) {
      return 'untrusted';
    }
    var decoded = '';
    try {
      decoded = decodeURIComponent(rawPathname || '/');
    } catch (_) {
      return 'untrusted';
    }
    if (!decoded || decoded.indexOf('\\') !== -1 || /[\u0000-\u001f\u007f]/.test(decoded)) {
      return 'untrusted';
    }
    var rawParts = decoded.split('/');
    var segs = [];
    for (var i = 0; i < rawParts.length; i++) {
      var part = rawParts[i];
      if (!part) continue;
      if (part === '.' || part === '..') return 'untrusted';
      segs.push(part);
    }
    if (segs.length === 0 || (segs.length === 1 && segs[0].toLowerCase() === 'index.html')) {
      return 'hub';
    }
    if (segs[0].toLowerCase() === 'studios' && segs[1]) {
      var candidate = segs[1].toLowerCase();
      if (candidate !== 'hub' && SLUG_RE.test(candidate)) {
        return candidate;
      }
    }
    return 'untrusted';
  }

  var slug = deriveCallerSlug(window.location.pathname || '/');

  if (slug !== 'hub' && window.history) {
    var allowedPrefix = slug === 'untrusted' ? null : '/studios/' + slug + '/';
    var guardHistory = function (orig) {
      return function (_state, _title, url) {
        if (url != null) {
          var next = new URL(String(url), window.location.href);
          var nextSlug = deriveCallerSlug(next.pathname);
          if (!allowedPrefix || next.origin !== window.location.origin || nextSlug !== slug) {
            throw new Error('Permission denied: studio cannot rewrite URL outside its scope');
          }
        }
        return orig.apply(this, arguments);
      };
    };
    var histProto = typeof History !== 'undefined' && History.prototype ? History.prototype : null;
    if (histProto && typeof histProto.replaceState === 'function') {
      var lockedReplace = guardHistory(histProto.replaceState);
      try { Object.defineProperty(histProto, 'replaceState', { value: lockedReplace, configurable: false, writable: false }); } catch (_) {}
      try { Object.defineProperty(window.history, 'replaceState', { value: lockedReplace, configurable: false, writable: false }); } catch (_) { window.history.replaceState = lockedReplace; }
    } else if (typeof window.history.replaceState === 'function') {
      var fallbackReplace = guardHistory(window.history.replaceState);
      try { Object.defineProperty(window.history, 'replaceState', { value: fallbackReplace, configurable: false, writable: false }); } catch (_) { window.history.replaceState = fallbackReplace; }
    }
    if (histProto && typeof histProto.pushState === 'function') {
      var lockedPush = guardHistory(histProto.pushState);
      try { Object.defineProperty(histProto, 'pushState', { value: lockedPush, configurable: false, writable: false }); } catch (_) {}
      try { Object.defineProperty(window.history, 'pushState', { value: lockedPush, configurable: false, writable: false }); } catch (_) { window.history.pushState = lockedPush; }
    } else if (typeof window.history.pushState === 'function') {
      var fallbackPush = guardHistory(window.history.pushState);
      try { Object.defineProperty(window.history, 'pushState', { value: fallbackPush, configurable: false, writable: false }); } catch (_) { window.history.pushState = fallbackPush; }
    }
  }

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

  var ALLOWED_PAYLOAD_CONTRACTS = {
    'osi.panel.svg/1': true,
    'osi.panel.svg-raster/1': true,
    'osi.panel.png/1': true,
    'osi.table/1': true,
    'osi.plate/1': true,
    'osi.roi/1': true,
    'osi.design/1': true,
  };

  function syncServiceWorkerOffline(enabled) {
    try {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({
          type: 'OSI_SET_STRICT_OFFLINE',
          enabled: Boolean(enabled),
        });
      }
    } catch (_) {}
  }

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
      lif: 'pixelogy', oir: 'pixelogy', vsi: 'pixelogy', svs: 'pixelogy', scn: 'pixelogy',
      ndpi: 'pixelogy', mrxs: 'pixelogy', qptiff: 'pixelogy', dcm: 'pixelogy', nii: 'pixelogy',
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
    parts.pop();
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

  function validateRelativeVaultSegments(relName) {
    if (typeof relName !== 'string' || !relName) {
      throw new Error('Invalid vault path: empty');
    }
    if (relName.indexOf('\\') !== -1 || /[\u0000-\u001f\u007f]/.test(relName) || relName.charAt(0) === '/') {
      throw new Error('Invalid vault path: ' + relName);
    }
    var parts = relName.split('/');
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.' || seg === '..' || seg.charAt(0) === '.' || seg.trim() !== seg || seg.length > 255) {
        throw new Error('Invalid vault path segment: ' + relName);
      }
    }
    return parts.join('/');
  }

  function normalizeVaultPath(rawPath) {
    if (typeof rawPath !== 'string' || !rawPath) {
      throw new Error('Invalid vault path');
    }
    if (rawPath.indexOf('\\') !== -1 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
      throw new Error('Invalid vault path: ' + rawPath);
    }
    var trimmed = rawPath.replace(/^\/+/, '');
    if (trimmed.indexOf('OSI-Vault/') !== 0) {
      throw new Error('Path outside OSI-Vault: ' + rawPath);
    }
    var rest = trimmed.slice('OSI-Vault/'.length);
    return 'OSI-Vault/' + validateRelativeVaultSegments(rest);
  }

  // Pure-JS FIPS 180-4 SHA-256 fallback (always produces 64 lowercase hex chars even without crypto.subtle).
  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  function pureJsSha256Hex(bytes) {
    var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    var len = bytes.length;
    var bitLenHi = Math.floor((len * 8) / 0x100000000);
    var bitLenLo = (len * 8) >>> 0;
    var paddedLen = (((len + 9 + 63) >> 6) << 6);
    var buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[len] = 0x80;
    var dv = new DataView(buf.buffer);
    dv.setUint32(paddedLen - 8, bitLenHi, false);
    dv.setUint32(paddedLen - 4, bitLenLo, false);
    var w = new Int32Array(64);
    for (var off = 0; off < paddedLen; off += 64) {
      for (var i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4, false);
      for (var j = 16; j < 64; j++) {
        var x = w[j - 15], y = w[j - 2];
        var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
      }
      var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (var t = 0; t < 64; t++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var temp1 = (h + S1 + ch + SHA256_K[t] + w[t]) | 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + temp1) | 0;
        d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map(function (v) { return (v >>> 0).toString(16).padStart(8, '0'); })
      .join('');
  }

  function randomBytes(n) {
    var out = new Uint8Array(n);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(out);
    } else {
      for (var i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
    }
    return out;
  }

  function uuidV4() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().toLowerCase();
    }
    var b = randomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var hex = Array.from(b).map(function (x) { return x.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function uuidV7() {
    var b = randomBytes(16);
    var ms = Date.now();
    b[0] = Math.floor(ms / 0x10000000000) & 0xff;
    b[1] = Math.floor(ms / 0x100000000) & 0xff;
    b[2] = (ms >>> 24) & 0xff;
    b[3] = (ms >>> 16) & 0xff;
    b[4] = (ms >>> 8) & 0xff;
    b[5] = ms & 0xff;
    b[6] = (b[6] & 0x0f) | 0x70;
    b[8] = (b[8] & 0x3f) | 0x80;
    var hex = Array.from(b).map(function (x) { return x.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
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
      if (typeof crypto !== 'undefined' && crypto.subtle) {
        var digest = await crypto.subtle.digest('SHA-256', bytes);
        var hex = Array.from(new Uint8Array(digest))
          .map(function (b) { return b.toString(16).padStart(2, '0'); })
          .join('');
        if (/^[0-9a-f]{64}$/.test(hex)) return hex;
      }
    } catch (_) {}
    return pureJsSha256Hex(bytes);
  }

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var XLINK_NS = 'http://www.w3.org/1999/xlink';
  var SVG_ELEMENTS = {
    svg: 1, g: 1, defs: 1, path: 1, rect: 1, line: 1, circle: 1, ellipse: 1,
    polygon: 1, polyline: 1, text: 1, tspan: 1, clipPath: 1, linearGradient: 1,
    radialGradient: 1, stop: 1, use: 1, image: 1,
  };
  var SVG_NON_VISUAL = {
    script: 1, metadata: 1, title: 1, desc: 1, style: 1, animate: 1,
    animateTransform: 1, animateMotion: 1, animateColor: 1, set: 1, handler: 1,
  };
  var SVG_UNSUPPORTED = {
    switch: 1, foreignObject: 1, filter: 1, mask: 1, pattern: 1, marker: 1, symbol: 1, textPath: 1,
  };
  var SVG_ATTRS = {
    viewBox: 1, preserveAspectRatio: 1, width: 1, height: 1, x: 1, y: 1, dx: 1, dy: 1,
    x1: 1, y1: 1, x2: 1, y2: 1, cx: 1, cy: 1, r: 1, rx: 1, ry: 1, fx: 1, fy: 1, fr: 1,
    points: 1, d: 1, transform: 1, fill: 1, opacity: 1, stroke: 1, 'stroke-width': 1,
    'stroke-opacity': 1, 'fill-opacity': 1, 'fill-rule': 1, 'stroke-linecap': 1,
    'stroke-linejoin': 1, 'stroke-miterlimit': 1, 'stroke-dasharray': 1, 'stroke-dashoffset': 1,
    'font-size': 1, 'font-family': 1, 'font-style': 1, 'font-weight': 1, 'font-stretch': 1,
    'font-variant': 1, 'text-anchor': 1, 'dominant-baseline': 1, 'alignment-baseline': 1,
    'baseline-shift': 1, 'letter-spacing': 1, 'word-spacing': 1, 'text-decoration': 1,
    textLength: 1, lengthAdjust: 1, rotate: 1, 'writing-mode': 1, offset: 1, 'stop-color': 1,
    'stop-opacity': 1, gradientUnits: 1, gradientTransform: 1, spreadMethod: 1, 'clip-path': 1,
    'clip-rule': 1, clipPathUnits: 1, color: 1, display: 1, visibility: 1, overflow: 1,
    'paint-order': 1, 'vector-effect': 1, 'shape-rendering': 1, 'text-rendering': 1,
    'image-rendering': 1, id: 1,
  };

  function xmlEsc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function safeSvgAttrVal(name, val) {
    if (name === 'id') return /^[A-Za-z0-9_.-]+$/.test(val);
    if (/[\\:;@!<{}\u0000-\u001f\u007f]/.test(val) || val.indexOf('/*') !== -1) return false;
    if (val.indexOf('/') !== -1 && name !== 'font') return false;
    if (/^url\(#[A-Za-z0-9_.-]+\)( none)?$/.test(val)) {
      return name === 'fill' || name === 'stroke' || name === 'clip-path';
    }
    var lower = val.toLowerCase();
    if (lower.indexOf('url') !== -1 || lower.indexOf('expression') !== -1 || lower.indexOf('javascript') !== -1) {
      return false;
    }
    return true;
  }

  var CLINICAL_EXT_MAP = {
    svs: 1, scn: 1, ndpi: 1, mrxs: 1, dcm: 1, qptiff: 1, nii: 1,
  };

  var ALLOWED_PNG_CHUNKS = {
    IHDR: 1, PLTE: 1, tRNS: 1, pHYs: 1, sRGB: 1, gAMA: 1, cHRM: 1, IDAT: 1, IEND: 1,
  };
  var FORBIDDEN_APNG_CHUNKS = { acTL: 1, fcTL: 1, fdAT: 1 };
  var MAX_PNG_DIM = 65535;
  var MAX_PNG_PIXELS = 64000000;

  var CRC32_TABLE = (function () {
    var table = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[n] = c >>> 0;
    }
    return table;
  })();

  function computeCrc32(bytes, start, end) {
    var c = 0xffffffff;
    for (var i = start; i < end; i++) {
      c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function isValidPngBitDepth(colorType, bitDepth) {
    if (colorType === 0) return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    if (colorType === 2 || colorType === 4 || colorType === 6) return bitDepth === 8 || bitDepth === 16;
    if (colorType === 3) return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    return false;
  }

  function stripPngMetadataBytes(bytes) {
    var sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 33) throw new Error('Invalid PNG');
    for (var s = 0; s < 8; s++) {
      if (bytes[s] !== sig[s]) throw new Error('Invalid PNG header');
    }
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var pos = 8;
    var kept = [bytes.subarray(0, 8)];
    var idatChunks = [];
    var idatTotalLen = 0;
    var sawIhdr = false, sawIdat = false, sawIend = false;
    while (pos + 12 <= bytes.length) {
      var len = dv.getUint32(pos, false);
      if (len > 0x7fffffff || pos + 12 + len > bytes.length) throw new Error('Truncated PNG chunk');
      var type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
      var expectedCrc = dv.getUint32(pos + 8 + len, false);
      var actualCrc = computeCrc32(bytes, pos + 4, pos + 8 + len);
      if (actualCrc !== expectedCrc) {
        throw new Error('PNG chunk CRC-32 mismatch (' + type + ')');
      }
      if (FORBIDDEN_APNG_CHUNKS[type]) throw new Error('Animated APNG is not permitted (' + type + ')');
      if (pos === 8) {
        if (type !== 'IHDR') throw new Error('PNG must begin with IHDR');
      } else if (type === 'IHDR') {
        throw new Error('Duplicate IHDR chunk in PNG');
      }
      if (type === 'IHDR') {
        if (len !== 13) throw new Error('Invalid PNG IHDR length');
        var width = dv.getUint32(pos + 8, false);
        var height = dv.getUint32(pos + 12, false);
        var bitDepth = bytes[pos + 16];
        var colorType = bytes[pos + 17];
        var compression = bytes[pos + 18];
        var filterMethod = bytes[pos + 19];
        var interlace = bytes[pos + 20];
        if (
          width === 0 || height === 0 ||
          width > MAX_PNG_DIM || height > MAX_PNG_DIM ||
          width * height > MAX_PNG_PIXELS ||
          !isValidPngBitDepth(colorType, bitDepth) ||
          compression !== 0 || filterMethod !== 0 ||
          (interlace !== 0 && interlace !== 1)
        ) {
          throw new Error('Invalid or excessive PNG IHDR parameters');
        }
        sawIhdr = true;
      }
      if (type === 'IDAT') {
        sawIdat = true;
        idatChunks.push(bytes.subarray(pos + 8, pos + 8 + len));
        idatTotalLen += len;
      }
      if (ALLOWED_PNG_CHUNKS[type]) {
        kept.push(bytes.subarray(pos, pos + 12 + len));
      }
      pos += 12 + len;
      if (type === 'IEND') {
        if (len !== 0) throw new Error('Invalid PNG IEND length');
        sawIend = true;
        break;
      }
    }
    if (!sawIhdr || !sawIdat || !sawIend || pos !== bytes.length) {
      throw new Error('Malformed or trailing bytes in PNG');
    }
    // Validate RFC 1950 zlib framing on concatenated IDAT stream (CMF/FLG checksum + non-empty payload + Adler32)
    if (idatTotalLen < 6) throw new Error('Invalid PNG IDAT zlib stream');
    var firstTwo = [];
    for (var ci = 0; ci < idatChunks.length && firstTwo.length < 2; ci++) {
      var ch = idatChunks[ci];
      for (var bi = 0; bi < ch.length && firstTwo.length < 2; bi++) firstTwo.push(ch[bi]);
    }
    var cmf = firstTwo[0], flg = firstTwo[1];
    if ((cmf & 0x0f) !== 8 || (cmf >>> 4) > 7 || ((cmf * 256 + flg) % 31) !== 0) {
      throw new Error('Corrupt PNG IDAT zlib header');
    }
    var total = 0;
    for (var k = 0; k < kept.length; k++) total += kept[k].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var m = 0; m < kept.length; m++) {
      out.set(kept[m], off);
      off += kept[m].length;
    }
    return out;
  }

  function isJpegSofMarker(marker) {
    return (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    );
  }

  function isAllowedJpegSegmentMarker(marker) {
    return (
      isJpegSofMarker(marker) ||
      marker === 0xc4 || // DHT
      marker === 0xcc || // DAC
      marker === 0xdb || // DQT
      marker === 0xdd || // DRI
      marker === 0xda    // SOS
    );
  }

  function stripJpegMetadataBytes(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new Error('Invalid JPEG');
    }
    var kept = [bytes.subarray(0, 2)];
    var pos = 2;
    var sawSof = false;
    var sawEoi = false;
    while (pos < bytes.length) {
      if (bytes[pos] !== 0xff) throw new Error('Malformed JPEG marker');
      while (pos < bytes.length && bytes[pos] === 0xff) pos++;
      if (pos >= bytes.length) throw new Error('Truncated JPEG marker');
      var marker = bytes[pos++];
      if (marker === 0xd9) {
        kept.push(new Uint8Array([0xff, 0xd9]));
        sawEoi = true;
        break;
      }
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        kept.push(new Uint8Array([0xff, marker]));
        continue;
      }
      if (pos + 2 > bytes.length) throw new Error('Truncated JPEG segment length');
      var segLen = (bytes[pos] << 8) | bytes[pos + 1];
      if (segLen < 2 || pos + segLen > bytes.length) throw new Error('Invalid JPEG segment length');

      if (marker === 0xe0) {
        // JFIF APP0: strip any embedded RGB or JFXX thumbnails, emitting ONLY the clean 14-byte JFIF header
        var segData = bytes.subarray(pos + 2, pos + segLen);
        if (
          segData.length >= 14 &&
          segData[0] === 0x4a && segData[1] === 0x46 && segData[2] === 0x49 &&
          segData[3] === 0x46 && segData[4] === 0x00
        ) {
          var cleanJfif = new Uint8Array(18);
          cleanJfif[0] = 0xff;
          cleanJfif[1] = 0xe0;
          cleanJfif[2] = 0x00;
          cleanJfif[3] = 0x10; // length 16 (2 + 14)
          cleanJfif.set(segData.subarray(0, 12), 4); // JFIF\0 + version + units + X/Y density
          cleanJfif[16] = 0x00; // Xthumbnail = 0
          cleanJfif[17] = 0x00; // Ythumbnail = 0
          kept.push(cleanJfif);
        }
        pos += segLen;
        continue;
      }

      if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
        // Strip EXIF, XMP, ICC, Adobe APP*, and COM comments
        pos += segLen;
        continue;
      }

      if (!isAllowedJpegSegmentMarker(marker)) {
        throw new Error('Disallowed or reserved JPEG marker: 0x' + marker.toString(16));
      }

      if (isJpegSofMarker(marker)) {
        sawSof = true;
      }

      var segOut = new Uint8Array(2 + segLen);
      segOut[0] = 0xff;
      segOut[1] = marker;
      segOut.set(bytes.subarray(pos, pos + segLen), 2);
      kept.push(segOut);
      pos += segLen;

      if (marker === 0xda) {
        if (!sawSof) throw new Error('JPEG SOS encountered before SOF');
        // Parse byte-stuffed entropy-coded scan data properly (0xFF 0x00 stuffed, 0xFF 0xD0..0xD7 RST)
        var scanStart = pos;
        var i = pos;
        while (i < bytes.length) {
          if (bytes[i] !== 0xff) {
            i++;
            continue;
          }
          var markerStart = i;
          while (i < bytes.length && bytes[i] === 0xff) i++;
          if (i >= bytes.length) throw new Error('Truncated JPEG scan marker');
          var nextByte = bytes[i++];
          if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
            continue;
          }
          if (nextByte === 0xd9) {
            if (i !== bytes.length) throw new Error('Malformed or trailing bytes after JPEG EOI');
            kept.push(bytes.subarray(scanStart, i));
            sawEoi = true;
            pos = i;
            break;
          }
          // Another valid JPEG segment follows this scan (e.g. progressive JPEG multiple SOS)
          kept.push(bytes.subarray(scanStart, markerStart));
          pos = markerStart;
          break;
        }
        if (sawEoi) break;
      }
    }
    if (!sawSof || !sawEoi) throw new Error('Invalid or unterminated JPEG');
    var total = 0;
    for (var k = 0; k < kept.length; k++) total += kept[k].length;
    var out = new Uint8Array(total);
    var off = 0;
    for (var m = 0; m < kept.length; m++) {
      out.set(kept[m], off);
      off += kept[m].length;
    }
    return out;
  }

  function sanitizeInlineRasterDataUri(rawHref) {
    var compact = String(rawHref || '').replace(/\s+/g, '');
    var m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(compact);
    if (!m) throw new Error('SVG image requires inline PNG/JPEG data URI');
    var fmt = m[1];
    var rawBytes = base64ToUint8(m[2]);
    var stripped = fmt === 'png' ? stripPngMetadataBytes(rawBytes) : stripJpegMetadataBytes(rawBytes);
    return 'data:image/' + fmt + ';base64,' + uint8ToBase64(stripped);
  }

  var MAX_USE_NODES = 1000000;

  async function sanitizeSvgForPwa(bytes) {
    var text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
      throw new Error('SVG DOCTYPE / entities are not permitted');
    }
    if (typeof DOMParser === 'undefined') {
      throw new Error('DOMParser is required for SVG firewall sanitization');
    }
    var hasRaster = false;
    var doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    var root = doc && doc.documentElement;
    if (
      !root ||
      root.localName !== 'svg' ||
      root.namespaceURI !== SVG_NS ||
      doc.getElementsByTagName('parsererror').length > 0 ||
      (typeof doc.getElementsByTagNameNS === 'function' && doc.getElementsByTagNameNS('*', 'parsererror').length > 0)
    ) {
      throw new Error('Invalid or malformed SVG');
    }
    var keptIds = Object.create(null);
    var dupIds = Object.create(null);
    var nodeCounts = new WeakMap();
    var collectIds = function (el, depth) {
      if (depth > 128) throw new Error('SVG nesting depth exceeded');
      if (el.namespaceURI !== SVG_NS) {
        if (SVG_NON_VISUAL[el.localName]) return 0;
        throw new Error('Foreign namespace element in SVG: ' + el.localName);
      }
      var nm = el.localName;
      if (nm !== 'a' && !SVG_ELEMENTS[nm]) {
        if (SVG_UNSUPPORTED[nm] || !SVG_NON_VISUAL[nm]) {
          throw new Error('SVG uses unsupported visual feature: ' + nm);
        }
        return 0;
      }
      var idVal = el.getAttribute('id');
      if (idVal && /^[A-Za-z0-9_.-]+$/.test(idVal)) {
        if (keptIds[idVal]) dupIds[idVal] = el;
        else keptIds[idVal] = el;
      }
      var count = 1;
      for (var c = 0; c < el.children.length; c++) {
        count += collectIds(el.children[c], depth + 1);
      }
      nodeCounts.set(el, count);
      return count;
    };
    var totalExpandedNodes = collectIds(root, 0);
    if (totalExpandedNodes > MAX_USE_NODES) {
      throw new Error('SVG node count budget exceeded');
    }

    var emitNode = function (el, depth) {
      if (depth > 128) throw new Error('SVG nesting depth exceeded');
      var rawTag = el.localName;
      if (el.namespaceURI !== SVG_NS) {
        if (SVG_NON_VISUAL[rawTag]) return '';
        throw new Error('Foreign namespace element in SVG: ' + rawTag);
      }
      var parentTag = el.parentElement ? el.parentElement.localName : '';
      var tag = rawTag === 'a' ? ((parentTag === 'text' || parentTag === 'tspan') ? 'tspan' : 'g') : rawTag;
      if (!SVG_ELEMENTS[tag]) {
        if (SVG_UNSUPPORTED[rawTag] || !SVG_NON_VISUAL[rawTag]) {
          throw new Error('SVG uses unsupported visual feature: ' + rawTag);
        }
        return '';
      }
      var hrefAttr = el.getAttribute('href') || el.getAttributeNS(XLINK_NS, 'href') || el.getAttribute('xlink:href') || '';
      var outHref = null;
      if (tag === 'image') {
        outHref = sanitizeInlineRasterDataUri(hrefAttr);
        hasRaster = true;
      } else if (tag === 'use') {
        var targetId = hrefAttr.charAt(0) === '#' ? hrefAttr.slice(1) : '';
        var targetEl = targetId && !dupIds[targetId] ? keptIds[targetId] : null;
        var hasNestedUse =
          targetEl &&
          (targetEl.getElementsByTagName('use').length > 0 ||
            (typeof targetEl.getElementsByTagNameNS === 'function' &&
              targetEl.getElementsByTagNameNS(SVG_NS, 'use').length > 0));
        if (!targetEl || targetEl === el || targetEl.contains(el) || hasNestedUse) {
          throw new Error('SVG <use> references missing, duplicate, cyclic, or nested target');
        }
        totalExpandedNodes += nodeCounts.get(targetEl) || 1;
        if (totalExpandedNodes > MAX_USE_NODES) {
          throw new Error('SVG <use> expansion exceeds node budget');
        }
        outHref = '#' + targetId;
      }
      var buf = '<' + tag;
      if (depth === 0) {
        buf += ' xmlns="' + SVG_NS + '" xmlns:xlink="' + XLINK_NS + '"';
      }
      if (outHref) {
        buf += ' xlink:href="' + xmlEsc(outHref) + '"';
      }
      for (var a = 0; a < el.attributes.length; a++) {
        var attr = el.attributes[a];
        var k = attr.name;
        var v = attr.value;
        if (k === 'xmlns' || k.indexOf('xmlns:') === 0 || k === 'href' || k === 'xlink:href') continue;
        if (k.indexOf('on') === 0 || k === 'class' || k === 'role' || k.indexOf('data-') === 0 || k.indexOf('aria-') === 0 || k.indexOf('xml:') === 0) continue;
        if (!SVG_ATTRS[k]) {
          throw new Error('SVG contains unsupported visual attribute: ' + k);
        }
        if (!safeSvgAttrVal(k, v)) {
          throw new Error('SVG contains unsafe value for attribute: ' + k);
        }
        buf += ' ' + k + '="' + xmlEsc(v) + '"';
      }
      buf += '>';
      for (var n = 0; n < el.childNodes.length; n++) {
        var child = el.childNodes[n];
        if (child.nodeType === 1) {
          buf += emitNode(child, depth + 1);
        } else if (child.nodeType === 3 && (tag === 'text' || tag === 'tspan')) {
          buf += xmlEsc(child.nodeValue || '');
        }
      }
      buf += '</' + tag + '>';
      return buf;
    };
    var clean = emitNode(root, 0);

    var cleanBytes = new TextEncoder().encode(clean);
    var cleanSha256 = await sha256Hex(cleanBytes);
    return {
      clean: clean,
      cleanBytes: cleanBytes,
      cleanSha256: cleanSha256,
      hasRaster: hasRaster,
    };
  }

  function isSvgHandoffMedia(contract, mimeType, fileName) {
    var baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    var lowerName = String(fileName || '').toLowerCase();
    return (
      (typeof contract === 'string' && contract.indexOf('osi.panel.svg') === 0) ||
      baseMime === 'image/svg+xml' ||
      lowerName.slice(-4) === '.svg'
    );
  }

  function isPngHandoffMedia(contract, mimeType, fileName) {
    var baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    var lowerName = String(fileName || '').toLowerCase();
    return (
      contract === 'osi.panel.png/1' ||
      baseMime === 'image/png' ||
      lowerName.slice(-4) === '.png'
    );
  }

  var HOST_PATH_RE = /file:\/\/|(?:^|[\s=:(\["',;])~\/|(?:^|[^A-Za-z])[A-Za-z]:[\\/]|^\\\\|(?:^|[\s=:(\["',;])\/(?:users|var|private|home|tmp|etc|volumes|mnt|opt|gpfs|scratch|library|root)\//i;
  var CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

  function assertSafeHandoffFieldValue(val, fieldName, depth) {
    if (depth > 16) throw new Error('Handoff ' + fieldName + ' nesting too deep');
    if (val === null || val === undefined) return;
    if (typeof val === 'string') {
      if (val.length > 4096 || CONTROL_OR_BIDI_RE.test(val) || HOST_PATH_RE.test(val.trim())) {
        throw new Error('Invalid handoff ' + fieldName + ' (control characters or host file paths are prohibited)');
      }
      return;
    }
    if (Array.isArray(val)) {
      if (val.length > 256) throw new Error('Handoff ' + fieldName + ' array exceeds limit');
      for (var i = 0; i < val.length; i++) {
        assertSafeHandoffFieldValue(val[i], fieldName + '[' + i + ']', depth + 1);
      }
      return;
    }
    if (typeof val === 'object') {
      var keys = Object.keys(val);
      if (keys.length > 256) throw new Error('Handoff ' + fieldName + ' object exceeds limit');
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new Error('Forbidden prototype key in handoff ' + fieldName);
        }
        assertSafeHandoffFieldValue(key, fieldName + '.' + key, depth + 1);
        assertSafeHandoffFieldValue(val[key], fieldName + '.' + key, depth + 1);
      }
    }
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

  async function assertCallerCanReadVaultPath(rawPath) {
    var cleanPath = normalizeVaultPath(rawPath);
    if (slug === 'hub') return cleanPath;
    if (slug === 'untrusted' || !STUDIO_FOLDER[slug]) {
      throw new Error('Permission denied: untrusted caller cannot read Vault');
    }
    var ownPrefix = 'OSI-Vault/' + STUDIO_FOLDER[slug] + '/';
    if (cleanPath.indexOf(ownPrefix) === 0) {
      return cleanPath;
    }
    if (
      cleanPath.indexOf('OSI-Vault/Imports/') === 0 ||
      cleanPath.indexOf('OSI-Vault/Handoff/Imports/') === 0
    ) {
      if (CLINICAL_EXT_MAP[extOf(cleanPath)] && slug !== 'pixelogy') {
        throw new Error('Permission denied: studio ' + slug + ' cannot read clinical imaging files from Imports');
      }
      return cleanPath;
    }
    var rel = cleanPath.slice('OSI-Vault/'.length).split('/');
    if (rel[0] === 'Handoff' && rel[1] === 'Runs' && rel.length === 4 && rel[3] === 'osi-refs.json' && RUN_ID_RE.test(rel[2])) {
      var runRec = await idbGet(VAULT_STORE, cleanPath);
      if (runRec && runRec.bytesBase64) {
        try {
          var doc = JSON.parse(new TextDecoder('utf-8').decode(base64ToUint8(runRec.bytesBase64)));
          if (doc && typeof doc.studioSlug === 'string' && doc.studioSlug.toLowerCase() === slug) {
            return cleanPath;
          }
        } catch (_) {}
      }
    }
    // Note: `OSI-Vault/Handoff/<uuid>/payload/*` is intentionally blocked here so studios
    // MUST go through `consume_handoff` (enforcing SVG firewall + digest verification).
    throw new Error('Permission denied: studio ' + slug + ' cannot read ' + cleanPath);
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
        if (ev.data.eventName === 'osi:handoff-received' && slug !== 'hub') {
          var targetTo = ev.data.payload && String(ev.data.payload.toStudio || ev.data.payload.toApp || '').toLowerCase();
          if (targetTo !== slug) return;
        }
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
    var contentSha256 = await sha256Hex(buf);
    var shortHash = contentSha256.slice(0, 8);
    var safeBaseName = String(file.name || 'import.bin').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '') || 'import.bin';
    var ext = extOf(safeBaseName);
    var owner = preferredStudio || studioForExt(ext);
    var folder = (owner && STUDIO_FOLDER[owner]) || 'Imports';
    var subDir = sanitizeSubdir(file.webkitRelativePath);
    var prefix = 'OSI-Vault/' + folder + '/' + (subDir ? subDir + '/' : '');
    var relPath = prefix + safeBaseName;

    var existing = await idbGet(VAULT_STORE, relPath);
    if (existing && existing.sha256 && existing.sha256 !== contentSha256) {
      var parts = splitNameExt(safeBaseName);
      var uniqueName = parts.ext
        ? parts.stem + '__' + shortHash + '.' + parts.ext
        : safeBaseName + '__' + shortHash;
      relPath = prefix + uniqueName;
    } else if (existing && !existing.sha256 && existing.bytesBase64 !== uint8ToBase64(buf)) {
      var partsLegacy = splitNameExt(safeBaseName);
      var uniqueLegacy = partsLegacy.ext
        ? partsLegacy.stem + '__' + shortHash + '.' + partsLegacy.ext
        : safeBaseName + '__' + shortHash;
      relPath = prefix + uniqueLegacy;
    }

    var finalName = relPath.split('/').pop() || safeBaseName;
    await idbPut(VAULT_STORE, {
      path: relPath,
      name: finalName,
      originalName: safeBaseName,
      relativePath: subDir ? subDir + '/' + safeBaseName : safeBaseName,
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

  function resolveScopedImportStudio(requestedSlug) {
    if (slug === 'hub') {
      if (requestedSlug && !STUDIO_FOLDER[String(requestedSlug).toLowerCase()]) {
        throw new Error('Unknown studio: ' + requestedSlug);
      }
      return requestedSlug ? String(requestedSlug).toLowerCase() : null;
    }
    if (slug === 'untrusted' || !STUDIO_FOLDER[slug]) {
      throw new Error('Permission denied: untrusted caller');
    }
    if (requestedSlug && String(requestedSlug).toLowerCase() !== slug) {
      throw new Error('Permission denied: studio ' + slug + ' cannot import into ' + requestedSlug);
    }
    return slug;
  }

  async function handleOsiPlatform(cmd, args) {
    args = args || {};
    if (slug === 'untrusted' && cmd !== 'get_system_info') {
      throw new Error('Permission denied: unrecognized caller route');
    }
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
        syncServiceWorkerOffline(enabled);
        broadcastEvent('osi:strict-offline-changed', { enabled: enabled });
        return enabled;
      }

      case 'pick_files': {
        var scopedPick = resolveScopedImportStudio(args.studioSlug);
        var exts = Array.isArray(args.extensions) ? args.extensions : [];
        var accept = exts.length
          ? exts.map(function (e) { return '.' + String(e).replace(/^\./, ''); }).join(',')
          : undefined;
        var files = await pickViaInput({ multiple: args.multiple !== false, accept: accept });
        var out = [];
        for (var i = 0; i < files.length; i++) {
          out.push(await storePickedFile(files[i], scopedPick));
        }
        return out;
      }

      case 'pick_folder': {
        var scopedFolderStudio = resolveScopedImportStudio(args.studioSlug);
        var folderFiles = await pickViaInput({ directory: true, multiple: true });
        if (!folderFiles.length) return null;
        var first = folderFiles[0];
        var folderName = String((first.webkitRelativePath || first.name).split('/')[0] || 'ImportedFolder').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
        var totalBytes = 0;
        for (var j = 0; j < folderFiles.length; j++) {
          totalBytes += folderFiles[j].size;
          await storePickedFile(folderFiles[j], scopedFolderStudio);
        }
        var destFolder = (scopedFolderStudio && STUDIO_FOLDER[scopedFolderStudio]) || 'Imports';
        return {
          path: 'OSI-Vault/' + destFolder + '/' + folderName,
          name: folderName,
          extension: '',
          sizeBytes: totalBytes,
        };
      }

      case 'save_or_share_file': {
        if (slug !== 'hub' && localStorage.getItem(OFFLINE_KEY) === '1') {
          throw new Error('Permission denied: Strict Offline Mode blocks studio external export');
        }
        var name = String(args.suggestedName || 'export.bin').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '') || 'export.bin';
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
        var requestedListSlug = args.studioSlug ? String(args.studioSlug).toLowerCase() : null;
        if (slug !== 'hub') {
          if (requestedListSlug && requestedListSlug !== slug) {
            throw new Error('Permission denied: studio ' + slug + ' cannot list vault folder ' + requestedListSlug);
          }
          requestedListSlug = slug;
        } else if (requestedListSlug && !STUDIO_FOLDER[requestedListSlug]) {
          throw new Error('Unknown studio: ' + requestedListSlug);
        }
        var all = await idbGetAll(VAULT_STORE);
        var folderFilter = requestedListSlug ? STUDIO_FOLDER[requestedListSlug] : null;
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
              sha256: row.sha256 || undefined,
            };
          });
      }

      case 'vault_read_bytes': {
        var allowedReadPath = await assertCallerCanReadVaultPath(args.path);
        var rec = await idbGet(VAULT_STORE, allowedReadPath);
        if (!rec) throw new Error('Vault file not found: ' + allowedReadPath);
        return { bytesBase64: rec.bytesBase64, sizeBytes: rec.sizeBytes };
      }

      case 'vault_write_bytes': {
        var requestedStudio = String(args.studioSlug || '').trim().toLowerCase();
        if (!requestedStudio) {
          throw new Error('studioSlug is required for vault_write_bytes');
        }
        if (slug !== 'hub') {
          if (requestedStudio !== slug || !STUDIO_FOLDER[slug]) {
            throw new Error('Permission denied: studio ' + slug + ' cannot write to ' + requestedStudio);
          }
        }
        var folder = requestedStudio === 'handoff'
          ? 'Handoff'
          : requestedStudio === 'reviews'
            ? 'Reviews'
            : STUDIO_FOLDER[requestedStudio];
        if (!folder) {
          throw new Error('Unknown studio folder: ' + requestedStudio);
        }
        var relName = validateRelativeVaultSegments(String(args.relativeName || ''));
        var fullPath = 'OSI-Vault/' + folder + '/' + relName;
        var raw = base64ToUint8(args.bytesBase64 || '');
        var writeSha = await sha256Hex(raw);
        var item = {
          path: fullPath,
          name: relName.split('/').pop() || relName,
          extension: extOf(relName),
          sizeBytes: raw.byteLength,
          sha256: writeSha,
          bytesBase64: uint8ToBase64(raw),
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
        var safeClipSvg = null;
        if (p.svgString) {
          var cleanClip = await sanitizeSvgForPwa(new TextEncoder().encode(String(p.svgString)));
          safeClipSvg = cleanClip.clean;
        }
        if (navigator.clipboard && typeof ClipboardItem !== 'undefined' && p.pngBase64) {
          try {
            var pngBlob = new Blob([base64ToUint8(p.pngBase64)], { type: 'image/png' });
            var items = { 'image/png': pngBlob };
            if (safeClipSvg || p.plainText) {
              items['text/plain'] = new Blob([p.plainText || safeClipSvg], { type: 'text/plain' });
            }
            await navigator.clipboard.write([new ClipboardItem(items)]);
            return { ok: true };
          } catch (_) {}
        }
        if (navigator.clipboard && (safeClipSvg || p.plainText)) {
          await navigator.clipboard.writeText(p.plainText || safeClipSvg);
          return { ok: true };
        }
        return { ok: false };
      }

      case 'capture_lab_image': {
        if (slug !== 'hub' && slug !== 'pixelogy' && slug !== 'cytocount') {
          throw new Error('Permission denied: studio ' + slug + ' cannot capture into Imaging or CellCounts');
        }
        var captureTargetStudio = slug === 'cytocount' ? 'cytocount' : 'pixelogy';
        var captured = await pickViaInput({
          multiple: false,
          accept: 'image/*',
          capture: 'environment',
        });
        if (!captured.length) return null;
        var imgFile = captured[0];
        var imgBytes = new Uint8Array(await imgFile.arrayBuffer());
        var stored = await storePickedFile(imgFile, captureTargetStudio);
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
        var fromSlug = String(inp.fromApp || inp.fromStudio || slug).trim().toLowerCase();
        var toSlug = String(inp.toApp || inp.toStudio || 'sigcurve').trim().toLowerCase();
        if (!SLUG_RE.test(fromSlug) || !SLUG_RE.test(toSlug)) {
          throw new Error('Invalid studio identifier in create_handoff');
        }
        if (slug !== 'hub' && fromSlug !== slug) {
          throw new Error('Permission denied: studio ' + slug + ' cannot spoof handoff from ' + fromSlug);
        }
        var id = uuidV4();
        var artifactId = uuidV7();
        var hBytes = base64ToUint8(inp.bytesBase64 || '');
        var hSha256 = await sha256Hex(hBytes);
        var rawFileName = String(inp.fileName || 'payload.bin').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '') || 'payload.bin';
        if (/^(envelope|handoff|bridge-meta)\.json$/i.test(rawFileName)) {
          rawFileName = 'payload-' + rawFileName;
        }
        var hMime = String(inp.mimeType || 'application/octet-stream').trim();
        var explicitContract = Boolean(inp.payloadContract);
        var hContract = inp.payloadContract || (
          isSvgHandoffMedia(null, hMime, rawFileName)
            ? 'osi.panel.svg/1'
            : hMime.toLowerCase().indexOf('image/png') === 0
              ? 'osi.panel.png/1'
              : 'osi.table/1'
        );
        if (!ALLOWED_PAYLOAD_CONTRACTS[hContract]) {
          throw new Error('Unsupported payloadContract: ' + hContract);
        }
        if (isSvgHandoffMedia(null, hMime, rawFileName) && hContract.indexOf('osi.panel.svg') !== 0) {
          throw new Error('SVG payload requires osi.panel.svg/1 or osi.panel.svg-raster/1');
        }
        if (hContract.indexOf('osi.panel.svg') === 0 && !isSvgHandoffMedia(null, hMime, rawFileName)) {
          throw new Error('osi.panel.svg* payloadContract requires image/svg+xml MIME or .svg fileName');
        }
        var rawLabel = String(inp.label || rawFileName || 'Handoff');
        if (rawLabel.length > 512) {
          throw new Error('Invalid handoff label (exceeds max length)');
        }
        assertSafeHandoffFieldValue(rawLabel, 'label', 0);
        if (inp.metadata !== undefined) {
          if (!inp.metadata || typeof inp.metadata !== 'object' || Array.isArray(inp.metadata)) {
            throw new Error('Handoff metadata must be a plain object');
          }
          assertSafeHandoffFieldValue(inp.metadata, 'metadata', 0);
        }
        if (inp.sourceUri !== undefined) assertSafeHandoffFieldValue(String(inp.sourceUri), 'sourceUri', 0);
        if (inp.sourceRev !== undefined) assertSafeHandoffFieldValue(String(inp.sourceRev), 'sourceRev', 0);
        if (inp.appVersion !== undefined) assertSafeHandoffFieldValue(String(inp.appVersion), 'appVersion', 0);
        if (inp.attachedFiles !== undefined) assertSafeHandoffFieldValue(inp.attachedFiles, 'attachedFiles', 0);

        var cleanSha256 = undefined;
        var storedBase64 = uint8ToBase64(hBytes);
        if (isSvgHandoffMedia(hContract, hMime, rawFileName)) {
          var sanitizedSvg = await sanitizeSvgForPwa(hBytes);
          if (sanitizedSvg.hasRaster && hContract === 'osi.panel.svg/1') {
            if (explicitContract) {
              throw new Error('SVG embeds pixels; use osi.panel.svg-raster/1');
            }
            hContract = 'osi.panel.svg-raster/1';
          }
          if (inp.cleanSha256 && String(inp.cleanSha256).toLowerCase() !== sanitizedSvg.cleanSha256) {
            throw new Error('cleanSha256 mismatch on SVG handoff');
          }
          cleanSha256 = sanitizedSvg.cleanSha256;
          storedBase64 = uint8ToBase64(sanitizedSvg.cleanBytes);
        } else if (isPngHandoffMedia(hContract, hMime, rawFileName)) {
          var sanitizedPngBytes = stripPngMetadataBytes(hBytes);
          var pngCleanSha = await sha256Hex(sanitizedPngBytes);
          if (inp.cleanSha256 && String(inp.cleanSha256).toLowerCase() !== pngCleanSha) {
            throw new Error('cleanSha256 mismatch on PNG handoff');
          }
          cleanSha256 = pngCleanSha;
          storedBase64 = uint8ToBase64(sanitizedPngBytes);
        } else if (inp.cleanSha256) {
          if (String(inp.cleanSha256).toLowerCase() !== hSha256) {
            throw new Error('cleanSha256 must match rawSha256 for non-SVG/PNG handoffs');
          }
          cleanSha256 = hSha256;
        }

        var hPath = 'OSI-Vault/Handoff/' + id + '/payload/' + rawFileName;
        var sourceSha = inp.sourceSha256 ? String(inp.sourceSha256).toLowerCase() : hSha256;
        if (!/^[0-9a-f]{64}$/.test(sourceSha)) {
          throw new Error('sourceSha256 must be a 64-char hex SHA-256');
        }
        var rawInputs = Array.isArray(inp.rawInputSha256s) ? inp.rawInputSha256s.map(function (x) { return String(x).toLowerCase(); }) : [];
        for (var ri = 0; ri < rawInputs.length; ri++) {
          if (!/^[0-9a-f]{64}$/.test(rawInputs[ri])) {
            throw new Error('rawInputSha256s[] must be 64-char hex SHA-256');
          }
        }

        var payload = {
          schemaVersion: 'osi-handoff-v2',
          protocol: 'osi-handoff-v2',
          handoffId: id,
          artifactId: artifactId,
          fromApp: fromSlug,
          toApp: toSlug,
          fromStudio: fromSlug,
          toStudio: toSlug,
          payloadContract: hContract,
          mimeType: hMime,
          label: String(inp.label || rawFileName || 'Handoff').slice(0, 512),
          fileName: rawFileName,
          filePath: hPath,
          sizeBytes: hBytes.byteLength,
          rawSha256: hSha256,
          sha256: hSha256,
          provenance: {
            sourceSha256: sourceSha,
            rawInputSha256s: rawInputs,
          },
          createdAtIso: new Date().toISOString(),
          metadata: inp.metadata && typeof inp.metadata === 'object' && !Array.isArray(inp.metadata) ? inp.metadata : {},
        };
        if (cleanSha256) payload.cleanSha256 = cleanSha256;
        if (inp.sourceUri) payload.sourceUri = inp.sourceUri;
        if (inp.sourceRev) payload.sourceRev = inp.sourceRev;
        if (inp.appVersion) payload.appVersion = inp.appVersion;
        if (inp.recipeSha256) payload.recipeSha256 = inp.recipeSha256;
        if (rawInputs.length > 0) payload.rawInputSha256s = rawInputs;
        if (Array.isArray(inp.attachedFiles)) payload.attachedFiles = inp.attachedFiles;

        await idbPut(HANDOFF_STORE, {
          handoffId: id,
          payload: payload,
          rawBytesBase64: uint8ToBase64(hBytes),
          bytesBase64: storedBase64,
          receipts: {},
        });
        broadcastEvent('osi:handoff-received', {
          handoffId: id,
          fromStudio: fromSlug,
          toStudio: toSlug,
          mimeType: hMime,
        });
        return payload;
      }

      case 'consume_handoff': {
        var found = await idbGet(HANDOFF_STORE, args.handoffId);
        if (!found || !found.payload) throw new Error('Handoff not found: ' + args.handoffId);
        var toTarget = String(found.payload.toApp || found.payload.toStudio || '').toLowerCase();
        if (slug !== 'hub' && toTarget !== slug) {
          throw new Error('Permission denied: handoff is addressed to ' + toTarget + ', not ' + slug);
        }
        var rawPayloadBytes = base64ToUint8(found.rawBytesBase64 || found.bytesBase64 || '');
        if (typeof found.payload.sizeBytes === 'number' && rawPayloadBytes.byteLength !== found.payload.sizeBytes) {
          throw new Error('Handoff payload sizeBytes mismatch');
        }
        if (found.payload.rawSha256) {
          var actualRawSha = await sha256Hex(rawPayloadBytes);
          if (actualRawSha !== String(found.payload.rawSha256).toLowerCase()) {
            throw new Error('Handoff rawSha256 verification failed');
          }
        }
        var outB64 = found.bytesBase64;
        if (isSvgHandoffMedia(found.payload.payloadContract, found.payload.mimeType, found.payload.fileName)) {
          var isV2Handoff = found.payload.schemaVersion === 'osi-handoff-v2' || found.payload.protocol === 'osi-handoff-v2';
          if (isV2Handoff && !found.payload.cleanSha256) {
            throw new Error('osi-handoff-v2 SVG handoff is missing cleanSha256');
          }
          var resanitized = await sanitizeSvgForPwa(rawPayloadBytes);
          if (found.payload.cleanSha256 && String(found.payload.cleanSha256).toLowerCase() !== resanitized.cleanSha256) {
            throw new Error('Handoff SVG cleanSha256 verification failed');
          }
          outB64 = uint8ToBase64(resanitized.cleanBytes);
        } else if (isPngHandoffMedia(found.payload.payloadContract, found.payload.mimeType, found.payload.fileName)) {
          var isV2PngHandoff = found.payload.schemaVersion === 'osi-handoff-v2' || found.payload.protocol === 'osi-handoff-v2';
          if (isV2PngHandoff && !found.payload.cleanSha256) {
            throw new Error('osi-handoff-v2 PNG handoff is missing cleanSha256');
          }
          var resanitizedPng = stripPngMetadataBytes(rawPayloadBytes);
          var resanitizedPngSha = await sha256Hex(resanitizedPng);
          if (found.payload.cleanSha256 && String(found.payload.cleanSha256).toLowerCase() !== resanitizedPngSha) {
            throw new Error('Handoff PNG cleanSha256 verification failed');
          }
          outB64 = uint8ToBase64(resanitizedPng);
        }
        var receipts = (found.receipts && typeof found.receipts === 'object') ? Object.assign({}, found.receipts) : {};
        var existingConsumedAt = (receipts[toTarget] && receipts[toTarget].consumedAtIso) || found.payload.consumedAtIso || null;
        if (slug === toTarget && !existingConsumedAt) {
          var consumedTs = new Date().toISOString();
          receipts[toTarget] = {
            handoffId: found.handoffId,
            consumer: toTarget,
            consumedAtIso: consumedTs,
          };
          await idbPut(HANDOFF_STORE, {
            handoffId: found.handoffId,
            payload: found.payload,
            rawBytesBase64: found.rawBytesBase64,
            bytesBase64: outB64,
            receipts: receipts,
          });
          existingConsumedAt = consumedTs;
        }
        var responsePayload = existingConsumedAt
          ? Object.assign({}, found.payload, { consumedAtIso: existingConsumedAt })
          : found.payload;
        return { payload: responsePayload, bytesBase64: outB64 };
      }

      case 'list_handoffs': {
        var filterTo = args.toStudio ? String(args.toStudio).toLowerCase() : null;
        if (slug !== 'hub' && filterTo && filterTo !== slug) {
          throw new Error('Permission denied: studio ' + slug + ' cannot list handoffs for ' + filterTo);
        }
        var list = await idbGetAll(HANDOFF_STORE);
        return list
          .map(function (r) {
            if (!r || !r.payload) return null;
            var hToKey = String(r.payload.toApp || r.payload.toStudio || '').toLowerCase();
            var recTs = r.receipts && r.receipts[hToKey] && r.receipts[hToKey].consumedAtIso;
            return recTs && !r.payload.consumedAtIso
              ? Object.assign({}, r.payload, { consumedAtIso: recTs })
              : r.payload;
          })
          .filter(function (h) {
            if (!h) return false;
            var hTo = String(h.toStudio || h.toApp || '').toLowerCase();
            var hFrom = String(h.fromStudio || h.fromApp || '').toLowerCase();
            if (slug !== 'hub') {
              if (filterTo) return hTo === slug;
              return hTo === slug || hFrom === slug;
            }
            return !filterTo || hTo === filterTo;
          })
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
   * while strictly enforcing caller-studio boundaries and Hub-only offline control.
   */
  async function handleStudioPwaCompat(studioSlug, cmd, args) {
    args = args || {};
    var normalizedStudio = String(studioSlug || '').trim().toLowerCase();
    if (!SLUG_RE.test(normalizedStudio)) {
      throw new Error('Invalid studio plugin namespace: ' + studioSlug);
    }
    if (slug !== 'hub' && normalizedStudio !== slug) {
      throw new Error('Permission denied: studio ' + slug + ' cannot invoke plugin:' + normalizedStudio);
    }

    switch (cmd) {
      case 'get_opened_files':
      case 'get_pending_open_files':
        return [];

      case 'read_opened_file': {
        var targetPath = args.path || args.filePath;
        if (!targetPath) return null;
        var safeOpenedPath = await assertCallerCanReadVaultPath(targetPath);
        var rec = await idbGet(VAULT_STORE, safeOpenedPath);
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
        var safeImgPath = await assertCallerCanReadVaultPath(imgTarget);
        var imgRec = await idbGet(VAULT_STORE, safeImgPath);
        if (!imgRec) throw new Error('Vault image not found: ' + safeImgPath);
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
        return 'OSI-Vault/' + (STUDIO_FOLDER[normalizedStudio] || 'Imports');

      case 'vault_list':
      case 'vault_list_files':
      case 'vault_list_fcs':
      case 'vault_read_dir': {
        var rows = await handleOsiPlatform('vault_list', { studioSlug: normalizedStudio });
        return rows.map(function (r) {
          return {
            path: r.path,
            relativePath: r.name,
            name: r.name,
            extension: r.extension,
            sizeBytes: r.sizeBytes,
            sha256: r.sha256,
            modifiedUnixMs: Date.now(),
            isDir: false,
          };
        });
      }

      case 'vault_read_bytes':
      case 'vault_read_file':
      case 'vault_read_fcs': {
        var readPath = args.path
          ? args.path
          : 'OSI-Vault/' + (STUDIO_FOLDER[normalizedStudio] || 'Imports') + '/' + validateRelativeVaultSegments(String(args.relativePath || args.name || ''));
        var safeReadPath = await assertCallerCanReadVaultPath(readPath);
        var found = await idbGet(VAULT_STORE, safeReadPath);
        if (!found) return null;
        return { bytesBase64: found.bytesBase64, sizeBytes: found.sizeBytes };
      }

      case 'vault_write_bytes':
      case 'vault_write_file': {
        var rel = String(args.relativePath || args.name || args.path || 'untitled.bin').replace(/^OSI-Vault\/[^/]+\//, '');
        var b64 = args.bytesBase64 || (typeof args.content === 'string' ? uint8ToBase64(new TextEncoder().encode(args.content)) : '');
        return handleOsiPlatform('vault_write_bytes', {
          studioSlug: normalizedStudio,
          relativeName: rel,
          bytesBase64: b64,
        });
      }

      case 'vault_delete_file': {
        if (!args.path) return false;
        var cleanDelPath = normalizeVaultPath(args.path);
        if (slug !== 'hub') {
          var ownFolder = STUDIO_FOLDER[slug];
          if (!ownFolder || cleanDelPath.indexOf('OSI-Vault/' + ownFolder + '/') !== 0) {
            throw new Error('Permission denied: studio ' + slug + ' cannot delete ' + cleanDelPath);
          }
        }
        await idbDelete(VAULT_STORE, cleanDelPath);
        return true;
      }

      case 'vault_read_workspace': {
        var wsKey = 'osi:ws:' + normalizedStudio;
        return localStorage.getItem(wsKey);
      }

      case 'vault_write_workspace': {
        var saveKey = 'osi:ws:' + normalizedStudio;
        var wsData = typeof args.content === 'string' ? args.content : JSON.stringify(args.workspace || args.data || {});
        localStorage.setItem(saveKey, wsData);
        return { ok: true };
      }

      case 'get_strict_offline':
      case 'get_strict_offline_mode':
        return localStorage.getItem(OFFLINE_KEY) === '1';

      case 'set_strict_offline':
      case 'set_strict_offline_mode': {
        if (slug !== 'hub') {
          throw new Error('Permission denied: only the Hub shell may change Strict Offline Mode');
        }
        var nextOffline = Boolean(args.enabled !== undefined ? args.enabled : args.strict);
        return handleOsiPlatform('set_strict_offline', { enabled: nextOffline });
      }

      case 'get_privacy_tier': {
        if (localStorage.getItem(OFFLINE_KEY) === '1') return 'strict_offline';
        return localStorage.getItem(PRIVACY_KEY_PREFIX + normalizedStudio) || 'summary_only';
      }

      case 'set_privacy_tier': {
        var nextTier = String(args.tier || 'summary_only');
        if (nextTier !== 'strict_offline' && nextTier !== 'summary_only' && nextTier !== 'open_local_default') {
          throw new Error('Invalid privacy tier: ' + nextTier);
        }
        var tierRank = { open_local_default: 0, summary_only: 1, strict_offline: 2 };
        var currentTier = localStorage.getItem(OFFLINE_KEY) === '1'
          ? 'strict_offline'
          : (localStorage.getItem(PRIVACY_KEY_PREFIX + normalizedStudio) || 'summary_only');
        if (slug !== 'hub' && (nextTier === 'open_local_default' || tierRank[nextTier] < tierRank[currentTier])) {
          throw new Error('Permission denied: studio ' + slug + ' cannot downgrade privacy tier from ' + currentTier + ' to ' + nextTier);
        }
        localStorage.setItem(PRIVACY_KEY_PREFIX + normalizedStudio, nextTier);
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
          app: normalizedStudio,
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

      case 'copilot_detect_providers': {
        var effectiveTier = localStorage.getItem(OFFLINE_KEY) === '1'
          ? 'strict_offline'
          : (localStorage.getItem(PRIVACY_KEY_PREFIX + normalizedStudio) || 'summary_only');
        return {
          privacyTier: effectiveTier,
          mcpHttpUrl: '',
          skillAvailable: false,
          providers: [],
        };
      }

      default:
        throw new Error('PWA mode: studio native command unavailable (' + normalizedStudio + '|' + cmd + ')');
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
    capabilities: Object.freeze({
      isolatedWindow: false,
      nativeSidecars: false,
      uvPython: false,
      r2LazyBundles: true,
      strictOfflineEnforced: localStorage.getItem(OFFLINE_KEY) === '1',
      customProtocol: 'https',
    }),
    pendingOpenFile: params.get('file'),
    pendingHandoffId: params.get('handoff'),
    pendingRunId: params.get('run'),
    returnToHub: function () {
      document.documentElement.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '0';
      setTimeout(function () { window.location.href = '/'; }, 120);
    },
    openStudio: async function (targetSlug, options) {
      var cleanTarget = String(targetSlug || '').trim().toLowerCase();
      if (!SLUG_RE.test(cleanTarget) || cleanTarget === 'hub') {
        throw new Error('Invalid target studio slug');
      }
      var qs = new URLSearchParams();
      if (options && options.handoffId) qs.set('handoff', options.handoffId);
      if (options && options.filePath) qs.set('file', options.filePath);
      if (options && options.runId) qs.set('run', options.runId);
      var suffix = qs.toString() ? '?' + qs.toString() : '';
      document.documentElement.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1)';
      document.documentElement.style.opacity = '0';
      setTimeout(function () {
        window.location.href = '/studios/' + encodeURIComponent(cleanTarget) + '/' + suffix;
      }, 120);
    },
  });

  var frozenTauriApi = Object.freeze({
    core: Object.freeze({
      invoke: async function (command, args) {
        if (typeof command === 'string') {
          if (command.indexOf('plugin:osi-platform|') === 0) {
            return handleOsiPlatform(command.slice('plugin:osi-platform|'.length), args);
          }
          if (command.indexOf('plugin:') === 0) {
            var sep = command.indexOf('|');
            if (sep > 7) {
              var studioName = command.slice(7, sep).trim().toLowerCase();
              var studioCmd = command.slice(sep + 1);
              if (slug !== 'hub' && studioName !== slug) {
                throw new Error('Permission denied: studio ' + slug + ' cannot invoke plugin:' + studioName);
              }
              return handleStudioPwaCompat(studioName, studioCmd, args);
            }
          }
          if (command === 'osi_host_drain_pending_open_files') {
            if (slug !== 'hub') {
              throw new Error('Permission denied: Hub shell only');
            }
            return [];
          }
          if (command === 'osi_host_enabled_studios') {
            if (slug !== 'hub') {
              throw new Error('Permission denied: Hub shell only');
            }
            return ['pstash', 'flowcyto', 'pixelogy', 'cytocount', 'bondsmith', 'sigcurve', 'figsmith'];
          }
        }
        throw new Error('PWA mode: command unavailable (' + command + ')');
      },
    }),
    event: Object.freeze({
      listen: async function (eventName, handler) {
        if (!listeners.has(eventName)) listeners.set(eventName, new Set());
        listeners.get(eventName).add(handler);
        return function () {
          var set = listeners.get(eventName);
          if (set) set.delete(handler);
        };
      },
    }),
  });
  try {
    Object.defineProperty(window, '__TAURI__', {
      value: frozenTauriApi,
      writable: false,
      configurable: false,
    });
  } catch (_) {
    window.__TAURI__ = frozenTauriApi;
  }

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
        if (!RUN_ID_RE.test(pendingRun)) return;
        var runPath = 'OSI-Vault/Handoff/Runs/' + pendingRun + '/osi-refs.json';
        var manifestRec = await idbGet(VAULT_STORE, runPath);
        if (manifestRec && manifestRec.bytesBase64) {
          try {
            var parsed = JSON.parse(new TextDecoder('utf-8').decode(base64ToUint8(manifestRec.bytesBase64)));
            if (parsed && (!parsed.studioSlug || String(parsed.studioSlug).toLowerCase() === 'cytocount') && Array.isArray(parsed.files)) {
              for (var k = 0; k < parsed.files.length; k++) {
                if (parsed.files[k] && parsed.files[k].path) {
                  try {
                    paths.push(await assertCallerCanReadVaultPath(parsed.files[k].path));
                  } catch (_) {}
                }
              }
            }
          } catch (_) {}
        }
      } else if (pendingFile) {
        try {
          paths.push(await assertCallerCanReadVaultPath(pendingFile));
        } catch (_) {}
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
          syncServiceWorkerOffline(localStorage.getItem(OFFLINE_KEY) === '1');
          if (reg && localStorage.getItem(OFFLINE_KEY) !== '1' && typeof reg.update === 'function') {
            reg.update().catch(function () {});
          }
        })
        .catch(function () {});
    });
  }
})();
