'use strict';
/*
 * Dataroutes Atlas — a map dashboard for the Dataroutes vault.
 *
 * Plain JavaScript, no build step. Leaflet 1.9.4 sits next to this file
 * (leaflet.js / leaflet.css) and is evaluated at runtime.
 *
 * Data sources, all read-only:
 *   - a local cartography folder (GeoJSON and ESRI shapefiles, read in place)
 *   - the five RIR "delegated-extended" statistics files (ASN -> registry
 *     country), cached in this plugin folder and refreshed on a schedule
 *   - Zotero: the local API on localhost:23119 (Mac) or the zotero.org web API (iPad)
 *   - the vault itself (ASN mentions, frontmatter)
 */

let obsidian = null;
try { obsidian = require('obsidian'); } catch (e) { /* loaded by the test harness */ }
// Node modules exist in desktop Obsidian and in the test harness only. On the
// iPad and iPhone they are null, and every file access goes through the vault
// adapter instead.
function nodeModule(name) { try { return require(name); } catch (e) { return null; } }
const fs = nodeModule('fs');
const path = nodeModule('path');
const os = nodeModule('os');
const http = nodeModule('http');
const crypto = nodeModule('crypto');
const HAS_NODE = !!(fs && path && os);

const VIEW_TYPE = 'dataroutes-atlas';
const REGISTRY_CACHE = 'rir-asn-cache.json';
const NAMES_CACHE = 'asn-names.tsv';
const ASN_NAMES_URL = 'https://ftp.ripe.net/ripe/asnames/asn.txt';
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
const SECRET_IDS = {
  clientSecret: 'dataroutes-atlas-google-client-secret',
  refreshToken: 'dataroutes-atlas-google-refresh-token',
  zoteroApiKey: 'dataroutes-atlas-zotero-api-key',
};

const RIR_SOURCES = {
  ripencc: 'https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest',
  arin: 'https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest',
  apnic: 'https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest',
  lacnic: 'https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest',
  afrinic: 'https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest',
};

/**
 * Nearest line or point to a click, within `slack` pixels of its edge.
 * Reads the pixel geometry Leaflet has already computed for drawing, so it also
 * covers layers too large to be interactive. Polygons are left to Leaflet.
 */
function pickNearest(L, layers, p, slack) {
  let best = null, bestD = slack;
  const visit = (lyr, owner) => {
    if (lyr.eachLayer) { lyr.eachLayer(c => visit(c, owner)); return; }
    if (lyr instanceof L.Polygon) return;
    if (lyr instanceof L.CircleMarker) {
      if (!lyr._point) return;
      const d = Math.max(0, p.distanceTo(lyr._point) - lyr._radius);
      if (d <= bestD) { bestD = d; best = { layer: lyr, owner }; }
      return;
    }
    const b = lyr._pxBounds;
    if (!b || !lyr._parts || p.x < b.min.x - slack || p.x > b.max.x + slack || p.y < b.min.y - slack || p.y > b.max.y + slack) return;
    for (const part of lyr._parts) {
      for (let i = 1; i < part.length; i++) {
        const d = L.LineUtil.pointToSegmentDistance(p, part[i - 1], part[i]);
        if (d <= bestD) { bestD = d; best = { layer: lyr, owner }; }
      }
    }
  };
  for (const { layer, owner } of layers) visit(layer, owner);
  return best;
}

/** Folder path -> short heading: its last folder, plus the parent when two folders share a name. */
function groupLabels(paths) {
  const parts = p => p.split(/[\\/]/);
  const seen = new Map();
  for (const p of paths) { const n = parts(p).pop(); seen.set(n, (seen.get(n) || 0) + 1); }
  return new Map(paths.map(p => {
    const a = parts(p), n = a.pop();
    return [p, seen.get(n) > 1 && a.length ? `${n} · ${a.pop()}` : n];
  }));
}

const DEFAULT_SETTINGS = {
  cartoRoot: '~/Documents/Cartography',
  cartoRootMobile: 'Cartography',
  skipDirs: ['raster', 'CSV', 'MapsGeode'],
  baseLayer: 'Shapefiles/50m/countries/ne_50m_admin_0_countries.shp',
  activeLayers: ['Shapefiles/internet/telegeography_cables_full.geojson'],
  vaultFolder: 'Dataroutes',
  registryMaxAgeDays: 7,
  zoteroSort: 'dateAdded',
  zoteroLimit: 12,
  zoteroUserId: '',
  zoteroApiKey: '', // used only where Obsidian has no keychain (SecretStorage)
  googleClientId: '',
  googleConnected: false,
  googleOrder: 'viewedByMeTime',
  googleLimit: 12,
  mapView: null,
  // Panel sizes set by dragging the dividers, kept apart per kind of device
  // because data.json syncs between the Mac and the iPad. null = stylesheet default.
  layout: { desktop: { side: null, bottom: null }, mobile: { side: null, bottom: null } },
};

const PALETTE = ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f',
  '#edc948', '#b07aa1', '#ff9da7', '#9c755f', '#17becf', '#bcbd22', '#8c6bb1'];

/* ------------------------------------------------------------------ */
/* Pure helpers — no Obsidian dependency, exercised by the test script */
/* ------------------------------------------------------------------ */

function expandHome(p) {
  if (!p || !HAS_NODE) return p;
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** A path with no leading /, ~ or drive letter is read from inside the vault. */
function isVaultPath(p) {
  return !!p && !/^(\/|~|[A-Za-z]:[\\/])/.test(p);
}

/** Join vault-relative path parts with forward slashes, dropping empty and "." parts. */
function vjoin(...parts) {
  return parts.join('/').split('/').filter(x => x && x !== '.').join('/');
}

/** Bytes as latin1 text (Buffer#toString('latin1') without Buffer). */
function latin1(bytes, start, end) {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

/** RFC 5398 / 6996 / 7300 / 7607 and AS_TRANS: never a real network. */
function isReservedAsn(a) {
  return a === 0 || a === 23456 || (a >= 64496 && a <= 131071) ||
    a === 4294967295 || a >= 4200000000;
}

// Not when it is the tail of a network name (EXAMPLE-AS1) or a
// quoted company name (EXAMPLE-AS "AS64500" LIMITED COMPANY).
const ASN_RE = /(?<![A-Za-z0-9][-_])\bASN?[  ]?(\d{1,10})\b(?!" [A-Z]{3})/g;

/**
 * ASNs written as bare numbers in a table column. A column counts when its
 * header says so ("ASN", "Peer AS"), or when it has no header but sits in a
 * table with a country-code column and looks like ASNs: mostly distinct, large
 * integers. Plural headers ("Peer ASNs") are counts, so they are left out.
 */
function tableAsns(text) {
  const out = [];
  for (const t of text.match(/(?:^[ \t]*\|.*(?:\n|$))+/gm) || []) {
    const rows = t.trim().split('\n').map(l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.replace(/[*`]/g, '').trim()));
    if (rows.length < 3 || !rows[1].every(c => /^:?-+:?$/.test(c))) continue;
    const body = rows.slice(2);
    const hasCc = rows[0].some((_, j) => body.every(r => /^[A-Z]{2}$/.test(r[j] || '')));
    rows[0].forEach((h, j) => {
      const nums = body.map(r => r[j] || '').filter(c => /^\d{1,10}$/.test(c)).map(Number);
      if (!nums.length) return;
      const named = /^(?:(?:peer|origin|upstream|transit|customer) )?(?:ASN?|AS number)$/i.test(h);
      const inferred = !h && hasCc && nums.length >= 5 && nums.length >= body.length * 0.9 &&
        new Set(nums).size >= nums.length * 0.9 &&
        [...nums].sort((a, b) => a - b)[nums.length >> 1] >= 1000;
      if (named || inferred) out.push(...nums);
    });
  }
  return out;
}

/** Map<asn, mentionCount> for every non-reserved ASN written as AS123 / ASN 123. */
function extractAsns(text) {
  const out = new Map();
  const found = [...text.matchAll(ASN_RE)].map(m => Number(m[1])).concat(tableAsns(text));
  for (const a of found) {
    if (!Number.isSafeInteger(a) || a > 4294967295 || isReservedAsn(a)) continue;
    out.set(a, (out.get(a) || 0) + 1);
  }
  return out;
}

function asnFromValue(v) {
  const m = String(v).match(/(\d{1,10})/);
  return m ? Number(m[1]) : null;
}

/** Parse one RIR delegated-extended file into [[start, count, cc], ...] for ASN records. */
function parseRir(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line || line[0] === '#') continue;
    const f = line.split('|');
    if (f.length < 7 || f[2] !== 'asn') continue;
    const start = Number(f[3]);
    const count = Number(f[4]);
    if (!Number.isFinite(start) || !(count > 0)) continue;
    if (f[6] === 'allocated' || f[6] === 'assigned') out.push([start, count, f[1]]);
    else if (f[6] === 'available' || f[6] === 'reserved') out.push([start, count, '', f[6]]);
  }
  return out;
}

/** RIPE asn.txt ("64500 EXAMPLE-AS Example Networks, FR") -> Map<asn, name without the country suffix>. */
function parseAsNames(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = /^(\d+)[ \t]+(.+?)\s*$/.exec(line);
    if (!m) continue;
    out.set(Number(m[1]), m[2].replace(/,\s*[A-Z]{2}$/, ''));
  }
  return out;
}

/** Flatten per-RIR ranges into a sorted index with binary-search lookup. */
function buildRirIndex(rangesByRir) {
  const rows = [];
  for (const [rir, ranges] of Object.entries(rangesByRir || {})) {
    for (const r of ranges) rows.push([r[0], r[1], r[2], rir, r[3] || 'allocated']);
  }
  rows.sort((a, b) => a[0] - b[0]);
  const starts = rows.map(r => r[0]);
  return {
    size: rows.length,
    lookup(asn) {
      let lo = 0, hi = starts.length - 1, hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= asn) { hit = mid; lo = mid + 1; } else hi = mid - 1;
      }
      if (hit < 0) return null;
      const r = rows[hit];
      return asn < r[0] + r[1] ? { cc: r[2], rir: r[3], status: r[4] } : null;
    },
  };
}

/* ---- ESRI shapefile reader (types 1/3/5/8 and their Z/M variants) ---- */

function ringIsClockwise(ring) {
  let s = 0;
  for (let i = 0, n = ring.length; i < n - 1; i++) {
    s += (ring[i + 1][0] - ring[i][0]) * (ring[i + 1][1] + ring[i][1]);
  }
  return s > 0;
}

function readShpGeometry(dv, o, end) {
  const t = dv.getInt32(o, true);
  if (t === 0 || t === 31 || o + 4 > end) return null;
  const base = t % 10;
  if (base === 1) {
    return { type: 'Point', coordinates: [dv.getFloat64(o + 4, true), dv.getFloat64(o + 12, true)] };
  }
  if (base === 8) {
    const n = dv.getInt32(o + 36, true);
    const pts = [];
    for (let i = 0; i < n; i++) {
      const p = o + 40 + 16 * i;
      pts.push([dv.getFloat64(p, true), dv.getFloat64(p + 8, true)]);
    }
    return { type: 'MultiPoint', coordinates: pts };
  }
  if (base !== 3 && base !== 5) return null;
  const nParts = dv.getInt32(o + 36, true);
  const nPts = dv.getInt32(o + 40, true);
  const parts = [];
  for (let i = 0; i < nParts; i++) parts.push(dv.getInt32(o + 44 + 4 * i, true));
  const p0 = o + 44 + 4 * nParts;
  const rings = [];
  for (let i = 0; i < nParts; i++) {
    const stop = i + 1 < nParts ? parts[i + 1] : nPts;
    const ring = [];
    for (let j = parts[i]; j < stop; j++) {
      const p = p0 + 16 * j;
      ring.push([dv.getFloat64(p, true), dv.getFloat64(p + 8, true)]);
    }
    if (ring.length) rings.push(ring);
  }
  if (!rings.length) return null;
  if (base === 3) {
    return rings.length === 1
      ? { type: 'LineString', coordinates: rings[0] }
      : { type: 'MultiLineString', coordinates: rings };
  }
  // Polygon: clockwise rings are outer shells, counter-clockwise rings are
  // holes of the shell before them.
  const polys = [];
  for (const ring of rings) {
    if (ringIsClockwise(ring) || !polys.length) polys.push([ring]);
    else polys[polys.length - 1].push(ring);
  }
  return polys.length === 1
    ? { type: 'Polygon', coordinates: polys[0] }
    : { type: 'MultiPolygon', coordinates: polys };
}

function readDbf(buf, encoding) {
  if (!buf || buf.length < 32) return [];
  // DataView rather than Buffer methods, so a plain Uint8Array works (mobile).
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = dv.getUint32(4, true);
  const headerLen = dv.getUint16(8, true);
  const recLen = dv.getUint16(10, true);
  const fields = [];
  for (let i = 32; i + 32 <= headerLen && buf[i] !== 0x0d; i += 32) {
    fields.push({
      name: latin1(buf, i, i + 11).replace(/\0.*$/, ''),
      type: String.fromCharCode(buf[i + 11]),
      len: buf[i + 16],
    });
  }
  let dec;
  try { dec = new TextDecoder(encoding || 'utf-8'); } catch (e) { dec = new TextDecoder('utf-8'); }
  const rows = [];
  for (let r = 0; r < n; r++) {
    const off = headerLen + r * recLen;
    if (off + recLen > buf.length) break;
    const row = {};
    let pos = off + 1;
    for (const f of fields) {
      const raw = dec.decode(buf.subarray(pos, pos + f.len)).replace(/\0/g, '').trim();
      pos += f.len;
      if (f.type === 'N' || f.type === 'F') row[f.name] = raw === '' ? null : Number(raw);
      else if (f.type === 'L') row[f.name] = /^[YyTt]$/.test(raw) ? true : /^[NnFf]$/.test(raw) ? false : null;
      else row[f.name] = raw;
    }
    rows.push(row);
  }
  return rows;
}

/**
 * shp/dbf buffers (+ optional .cpg/.prj text) -> { fc } or { error }.
 * Only geographic (lon/lat) data is drawn; projected shapefiles are refused
 * rather than drawn in the wrong place.
 */
function readShapefile(shpBuf, dbfBuf, cpgText, prjText) {
  if (prjText && /^\s*PROJCS/i.test(prjText)) {
    return { error: 'projected coordinate system (.prj is PROJCS); only lon/lat data is supported' };
  }
  const dv = new DataView(shpBuf.buffer, shpBuf.byteOffset, shpBuf.byteLength);
  if (shpBuf.byteLength < 100 || dv.getInt32(0, false) !== 9994) return { error: 'not a shapefile' };
  const bbox = [dv.getFloat64(36, true), dv.getFloat64(44, true), dv.getFloat64(52, true), dv.getFloat64(60, true)];
  if (!prjText && (Math.abs(bbox[0]) > 360 || Math.abs(bbox[2]) > 360 || Math.abs(bbox[1]) > 91 || Math.abs(bbox[3]) > 91)) {
    return { error: 'no .prj and coordinates are outside lon/lat range' };
  }
  const end = Math.min(dv.getInt32(24, false) * 2, shpBuf.byteLength);
  const geoms = [];
  let off = 100;
  while (off + 12 <= end) {
    const contentLen = dv.getInt32(off + 4, false) * 2;
    const rs = off + 8;
    geoms.push(readShpGeometry(dv, rs, Math.min(rs + contentLen, end)));
    off = rs + contentLen;
  }
  const enc = cpgText && /utf-?8/i.test(cpgText) ? 'utf-8' : (cpgText ? 'windows-1252' : 'utf-8');
  const props = readDbf(dbfBuf, enc);
  const features = geoms.map((g, i) => ({ type: 'Feature', geometry: g, properties: props[i] || {} }));
  return { fc: { type: 'FeatureCollection', features } };
}

function normaliseGeoJson(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.type === 'FeatureCollection' && Array.isArray(obj.features)) return obj;
  if (obj.type === 'Feature') return { type: 'FeatureCollection', features: [obj] };
  if (typeof obj.type === 'string' && (obj.coordinates || obj.geometries)) {
    return { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: obj, properties: {} }] };
  }
  return null;
}

/** Natural Earth ISO code; ISO_A2 is "-99" for France, Norway and a few others. */
function isoOf(p) {
  if (!p) return null;
  for (const k of ['ISO_A2_EH', 'ISO_A2', 'iso_a2']) {
    if (p[k] && p[k] !== '-99') return String(p[k]).toUpperCase();
  }
  return null;
}

function humanSize(b) {
  if (b >= 1048576) return (b / 1048576).toFixed(b >= 10485760 ? 0 : 1) + ' MB';
  if (b >= 1024) return Math.round(b / 1024) + ' KB';
  return b + ' B';
}

function colourFor(key) {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function httpGetJson(url, timeoutMs) {
  // Node http, not requestUrl: Zotero's local server answers Obsidian's
  // requestUrl with an empty body.
  return new Promise((resolve, reject) => {
    if (!http) return reject(new Error('no local HTTP on this device'));
    const req = http.get(url, { headers: { 'Zotero-API-Version': '3' } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 4000, () => req.destroy(new Error('timeout')));
  });
}

/* ---- debug log: steps, errors and main-thread stalls, written to debug.log ---- */

// Desktop: synchronous append to an absolute path, so the last line survives a
// hang. Mobile: queued appends through the vault adapter.
let DLOG = null;
let DLOG_ADAPTER = null;
let dlogQueue = Promise.resolve();
let lastOp = '(none)';
function dlog(msg) {
  if (!DLOG) return;
  const line = new Date().toISOString() + ' ' + msg + '\n';
  if (!DLOG_ADAPTER) {
    try { fs.appendFileSync(DLOG, line); } catch (e) { /* ignore */ }
    return;
  }
  dlogQueue = dlogQueue.then(() => DLOG_ADAPTER.append(DLOG, line)).catch(() => { /* ignore */ });
}
function op(label) { lastOp = label; dlog('op ' + label); }

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function driveKind(mime, name) {
  const g = {
    'application/vnd.google-apps.document': 'Doc', 'application/vnd.google-apps.spreadsheet': 'Sheet',
    'application/vnd.google-apps.presentation': 'Slides', 'application/vnd.google-apps.form': 'Form',
    'application/vnd.google-apps.drawing': 'Drawing', 'application/pdf': 'PDF',
  };
  if (g[mime]) return g[mime];
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name || '');
  return ext ? ext[1].toUpperCase() : (mime || '').split('/').pop();
}

const internals = {
  extractAsns, isReservedAsn, parseRir, parseAsNames, NAMES_CACHE, buildRirIndex, readShapefile, readDbf,
  normaliseGeoJson, isoOf, httpGetJson, RIR_SOURCES, REGISTRY_CACHE,
  base64url, driveKind, isVaultPath, vjoin, latin1,
};

/* ------------------------------------------------------------------ */
/* Obsidian plugin                                                     */
/* ------------------------------------------------------------------ */

if (!obsidian) {
  module.exports = { internals };
} else {
  const { Plugin, ItemView, PluginSettingTab, Setting, Notice, requestUrl, debounce, Platform } = obsidian;
  // iPad / iPhone (or anywhere Node is missing): vault-only files, Zotero web API, no Google panel.
  const IS_MOBILE = !HAS_NODE || !!(Platform && Platform.isMobileApp);
  // The iPhone stacks the panels instead, so it gets no dividers.
  const IS_PHONE = !!(Platform && Platform.isPhone);
  const LAYOUT_KEY = IS_MOBILE ? 'mobile' : 'desktop';

  // Map zoom levels per unit of wheel travel; higher is faster.
  const MAP_PINCH_SPEED = 0.045, MAP_SCROLL_SPEED = 0.012;

  /** Continuous wheel and trackpad-pinch zoom around the pointer. Leaflet's own handler moves one snap per
   *  debounce, which caps a pinch. While zooming, layers are only scaled (as in Leaflet's touch zoom);
   *  they are redrawn once at the end. */
  function attachWheelZoom(map) {
    const el = map.getContainer();
    let zoom = null, at, point, frame = 0, timer = 0;
    const centerFor = z => map.unproject(map.project(at, z).subtract(point.subtract(map.getSize().divideBy(2))), z);
    const draw = () => {
      frame = 0;
      if (zoom !== null) map._move(centerFor(zoom), zoom, { pinch: true, round: false });
    };
    const finish = () => {
      if (zoom === null) return;
      cancelAnimationFrame(frame);
      frame = 0;
      const z = map._limitZoom(zoom);
      zoom = null;
      map._resetView(centerFor(z), z);
    };
    const onWheel = e => {
      e.preventDefault();
      e.stopPropagation();
      if (!e.deltaY) return;
      const fresh = zoom === null;
      if (fresh) {
        map._stop();
        zoom = map.getZoom();
        map._moveStart(true, false);
      }
      const p = map.mouseEventToContainerPoint(e);
      if (fresh || !p.equals(point)) { // keep the anchor while the pointer is still, or rounding adds up
        point = p;
        at = map.containerPointToLatLng(p);
      }
      const px = e.deltaY * (e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? 60 : 1);
      const step = Math.max(-1, Math.min(1, -px * (e.ctrlKey && !Number.isInteger(e.deltaY) ? MAP_PINCH_SPEED : MAP_SCROLL_SPEED)));
      zoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), zoom + step));
      if (!frame) frame = requestAnimationFrame(draw);
      clearTimeout(timer);
      timer = setTimeout(finish, 120);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('pointerdown', finish, { capture: true }); // settle before a drag or click
    map.on('unload', () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      zoom = null;
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', finish, { capture: true });
    });
  }

  class DataroutesAtlasPlugin extends Plugin {
    async onload() {
      const adapter = this.app.vault.adapter;
      if (!IS_MOBILE && typeof adapter.getBasePath === 'function') {
        DLOG = path.join(adapter.getBasePath(), this.manifest.dir, 'debug.log');
      } else {
        // Separate file, so the Mac and the iPad never append to the same synced log.
        DLOG = vjoin(this.manifest.dir, 'debug-mobile.log');
        DLOG_ADAPTER = adapter;
      }
      dlog('---- onload ' + this.manifest.version);
      const mine = x => /dataroutes/i.test(String((x && (x.stack || x.message)) || x));
      this.registerDomEvent(window, 'error', e => { if (mine(e.error) || /dataroutes/.test(e.filename || '')) dlog('ERROR ' + ((e.error && e.error.stack) || e.message) + ' | last op: ' + lastOp); });
      this.registerDomEvent(window, 'unhandledrejection', e => { if (mine(e.reason)) dlog('REJECTION ' + ((e.reason && e.reason.stack) || e.reason) + ' | last op: ' + lastOp); });
      let tick = Date.now();
      this.registerInterval(window.setInterval(() => {
        const now = Date.now();
        if (now - tick > 2500) dlog(`STALL main thread blocked ~${now - tick - 1000} ms; last op: ${lastOp}`);
        tick = now;
      }, 1000));
      this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
      this.registry = null;
      this.registryInfo = null;
      this.registryBusy = false;
      this.asNames = null;
      this.vaultIndex = { asnFiles: new Map(), primary: new Map(), countryNotes: new Map(), built: false };
      this.L = null;

      this.registerView(VIEW_TYPE, leaf => new AtlasView(leaf, this));
      this.addRibbonIcon('globe', 'Open Dataroutes Atlas', () => this.activateView());
      this.addCommand({ id: 'open', name: 'Open atlas', callback: () => this.activateView() });
      this.addCommand({
        id: 'refresh-registry', name: 'Refresh registry data (RIR ASN allocations)',
        callback: () => this.refreshRegistry(true),
      });
      this.addCommand({
        id: 'rebuild-index', name: 'Rebuild vault ASN index',
        callback: () => this.rebuildVaultIndex(),
      });
      this.addSettingTab(new AtlasSettingTab(this.app, this));

      this.app.workspace.onLayoutReady(async () => {
        dlog('layout ready');
        await this.rebuildVaultIndex();
        await this.loadRegistry();
        const rebuild = debounce(() => this.rebuildVaultIndex(), 2500, true);
        this.registerEvent(this.app.metadataCache.on('changed', rebuild));
        this.registerEvent(this.app.vault.on('delete', rebuild));
        this.registerEvent(this.app.vault.on('rename', rebuild));
      });
    }

    onunload() {
      const s = document.getElementById('dataroutes-atlas-leaflet-css');
      if (s) s.remove();
    }

    async saveSettings() { op('saveSettings'); await this.saveData(this.settings); dlog('saved settings'); }

    /** Vault-relative path of a file in this plugin's folder; works on every platform. */
    pluginFile(name) {
      return vjoin(this.manifest.dir, name);
    }

    /** The cartography folder for this device: absolute on the Mac, vault-relative on the iPad. */
    cartoRootSetting() {
      return IS_MOBILE ? this.settings.cartoRootMobile : this.settings.cartoRoot;
    }

    cartoPath(rel) {
      const root = this.cartoRootSetting();
      return isVaultPath(root) || !HAS_NODE ? vjoin(root, rel) : path.join(expandHome(root), rel);
    }

    async activateView() {
      const { workspace } = this.app;
      let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
      if (!leaf) {
        leaf = workspace.getLeaf('tab');
        await leaf.setViewState({ type: VIEW_TYPE, active: true });
      }
      workspace.revealLeaf(leaf);
    }

    views() {
      return this.app.workspace.getLeavesOfType(VIEW_TYPE).map(l => l.view).filter(v => v instanceof AtlasView);
    }

    notifyViews() { for (const v of this.views()) v.onDataChanged(); }

    /* ---- Leaflet ---- */

    async getLeaflet() {
      op('getLeaflet');
      if (this.L) return this.L;
      const A = this.app.vault.adapter;
      const src = await A.read(this.pluginFile('leaflet.js'));
      const css = await A.read(this.pluginFile('leaflet.css'));
      const mod = { exports: {} };
      // UMD: with module/exports defined, Leaflet populates exports and sets no global.
      new Function('module', 'exports', 'define', src)(mod, mod.exports, undefined);
      if (!document.getElementById('dataroutes-atlas-leaflet-css')) {
        const style = document.createElement('style');
        style.id = 'dataroutes-atlas-leaflet-css';
        style.textContent = css;
        document.head.appendChild(style);
      }
      this.L = mod.exports;
      return this.L;
    }

    /* ---- Cartography folder ---- */

    async scanCatalogue() {
      const setting = this.cartoRootSetting();
      if (isVaultPath(setting)) return this.scanVaultCatalogue(setting.replace(/\/+$/, ''));
      if (!HAS_NODE) {
        return { root: setting, entries: [], error: 'On this device the cartography folder must be a folder inside the vault (Settings → Dataroutes Atlas).' };
      }
      const root = expandHome(setting);
      const skip = new Set(this.settings.skipDirs);
      const entries = [];
      try { await fs.promises.access(root); } catch (e) {
        return { root, entries, error: 'Folder not found: ' + root };
      }
      const walk = async dir => {
        let ents;
        try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const e of ents) {
          if (e.name.startsWith('.')) continue;
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            if (!skip.has(e.name)) await walk(full);
            continue;
          }
          const m = e.name.match(/\.(geojson|json|shp)$/i);
          if (!m) continue;
          const st = await fs.promises.stat(full);
          const rel = path.relative(root, full);
          entries.push({
            rel, abs: full, size: st.size,
            kind: m[1].toLowerCase() === 'shp' ? 'shp' : 'geojson',
            name: e.name.replace(/\.(geojson|json|shp)$/i, ''),
            group: path.relative(root, dir) || '.',
            color: colourFor(rel),
          });
        }
      };
      await walk(root);
      entries.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
      return { root, entries, error: null };
    }

    /** Same catalogue, read through the vault adapter (the only way in on iOS). */
    async scanVaultCatalogue(root) {
      const A = this.app.vault.adapter;
      const skip = new Set(this.settings.skipDirs);
      const entries = [];
      if (!(await A.exists(root))) {
        return { root, entries, error: 'Folder not found in the vault: ' + root };
      }
      const base = n => n.slice(n.lastIndexOf('/') + 1);
      const relTo = p => (p === root ? '' : p.slice(root.length + 1));
      const walk = async dir => {
        let ls;
        try { ls = await A.list(dir); } catch (e) { return; }
        for (const f of ls.files) {
          const name = base(f);
          if (name.startsWith('.')) continue;
          const m = name.match(/\.(geojson|json|shp)$/i);
          if (!m) continue;
          let size = 0;
          try { const st = await A.stat(f); size = (st && st.size) || 0; } catch (e) { /* unknown size */ }
          const rel = relTo(f);
          entries.push({
            rel, abs: f, size,
            kind: m[1].toLowerCase() === 'shp' ? 'shp' : 'geojson',
            name: name.replace(/\.(geojson|json|shp)$/i, ''),
            group: relTo(dir) || '.',
            color: colourFor(rel),
          });
        }
        for (const d of ls.folders) {
          const name = base(d);
          if (name.startsWith('.') || skip.has(name)) continue;
          await walk(d);
        }
      };
      await walk(root);
      entries.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
      return { root, entries, error: null };
    }

    async readLayer(abs, kind) {
      if (isVaultPath(abs)) return this.readVaultLayer(abs, kind);
      if (!HAS_NODE) throw new Error('only files inside the vault can be read on this device');
      if (kind === 'shp') {
        const stem = abs.slice(0, -4);
        const opt = async (p, enc) => { try { return await fs.promises.readFile(p, enc); } catch (e) { return null; } };
        const shp = await fs.promises.readFile(abs);
        const r = readShapefile(shp, await opt(stem + '.dbf'), await opt(stem + '.cpg', 'utf8'), await opt(stem + '.prj', 'utf8'));
        if (r.error) throw new Error(r.error);
        return r.fc;
      }
      const fc = normaliseGeoJson(JSON.parse(await fs.promises.readFile(abs, 'utf8')));
      if (!fc) throw new Error('not GeoJSON');
      return fc;
    }

    async readVaultLayer(p, kind) {
      const A = this.app.vault.adapter;
      if (kind === 'shp') {
        const stem = p.slice(0, -4);
        const bin = async q => { try { return new Uint8Array(await A.readBinary(q)); } catch (e) { return null; } };
        const txt = async q => { try { return await A.read(q); } catch (e) { return null; } };
        const shp = await bin(p);
        if (!shp) throw new Error('cannot read ' + p);
        const r = readShapefile(shp, await bin(stem + '.dbf'), await txt(stem + '.cpg'), await txt(stem + '.prj'));
        if (r.error) throw new Error(r.error);
        return r.fc;
      }
      const fc = normaliseGeoJson(JSON.parse(await A.read(p)));
      if (!fc) throw new Error('not GeoJSON');
      return fc;
    }

    /* ---- Vault ASN index ---- */

    async rebuildVaultIndex() {
      op('rebuildVaultIndex');
      const folder = this.settings.vaultFolder.replace(/\/+$/, '');
      const files = this.app.vault.getMarkdownFiles()
        .filter(f => !folder || f.path.startsWith(folder + '/'));
      const asnFiles = new Map();   // asn -> Map(path -> mentions)
      const primary = new Map();    // asn -> Set(path) whose frontmatter asn: lists it
      const countryNotes = new Map(); // cc -> Set(path) from frontmatter country:
      const dossierNames = new Map(); // asn -> frontmatter name of a note whose asn: lists it
      for (const f of files) {
        const text = await this.app.vault.cachedRead(f);
        for (const [a, n] of extractAsns(text)) {
          if (!asnFiles.has(a)) asnFiles.set(a, new Map());
          asnFiles.get(a).set(f.path, n);
        }
        const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
        if (!fm) continue;
        for (const v of [].concat(fm.asn || [])) {
          const a = asnFromValue(v);
          if (a == null) continue;
          if (!primary.has(a)) primary.set(a, new Set());
          primary.get(a).add(f.path);
          if (fm.name && !dossierNames.has(a)) dossierNames.set(a, String(fm.name));
        }
        for (const v of [].concat(fm.country || [])) {
          if (typeof v !== 'string' || !/^[A-Za-z]{2}$/.test(v.trim())) continue;
          const cc = v.trim().toUpperCase();
          if (!countryNotes.has(cc)) countryNotes.set(cc, new Set());
          countryNotes.get(cc).add(f.path);
        }
      }
      this.vaultIndex = { asnFiles, primary, countryNotes, dossierNames, built: true, fileCount: files.length };
      dlog('vault index: ' + files.length + ' files, ' + asnFiles.size + ' ASNs');
      this.notifyViews();
    }

    investigationOf(p) {
      const folder = this.settings.vaultFolder.replace(/\/+$/, '');
      const rest = folder ? p.slice(folder.length + 1) : p;
      const parts = rest.split('/');
      return parts.length > 1 ? parts[0] : '(top level)';
    }

    /** cc -> Set(asn) for vault ASNs, by registry country. */
    asnsByRegistryCountry() {
      const out = new Map();
      if (!this.registry) return out;
      for (const a of this.vaultIndex.asnFiles.keys()) {
        const hit = this.registry.lookup(a);
        if (!hit || hit.status !== 'allocated') continue;
        if (!out.has(hit.cc)) out.set(hit.cc, new Set());
        out.get(hit.cc).add(a);
      }
      return out;
    }

    /* ---- RIR registry ---- */

    async readRegistryCache() {
      try {
        return JSON.parse(await this.app.vault.adapter.read(this.pluginFile(REGISTRY_CACHE)));
      } catch (e) { return null; }
    }

    asName(a) {
      return (this.asNames && this.asNames.get(a)) || (this.vaultIndex.dossierNames && this.vaultIndex.dossierNames.get(a)) || null;
    }

    async readNamesCache() {
      const A = this.app.vault.adapter;
      const file = this.pluginFile(NAMES_CACHE);
      try {
        const [text, st] = await Promise.all([A.read(file), A.stat(file)]);
        const m = new Map();
        for (const line of text.split('\n')) {
          const i = line.indexOf('\t');
          if (i > 0) m.set(Number(line.slice(0, i)), line.slice(i + 1));
        }
        return { names: m, mtime: (st && st.mtime) || 0 };
      } catch (e) { return null; }
    }

    async loadRegistry() {
      op('loadRegistry');
      const cache = await this.readRegistryCache();
      if (cache) this.applyRegistry(cache);
      const nc = await this.readNamesCache();
      if (nc) this.asNames = nc.names;
      const namesStale = !nc || Date.now() - nc.mtime > this.settings.registryMaxAgeDays * 86400000;
      const maxAge = this.settings.registryMaxAgeDays * 86400000;
      const stale = !cache || Object.keys(RIR_SOURCES).some(r =>
        !cache.fetchedAt || !cache.fetchedAt[r] || Date.now() - Date.parse(cache.fetchedAt[r]) > maxAge);
      if (stale || namesStale) await this.refreshRegistry(false);
      else this.notifyViews();
    }

    applyRegistry(cache) {
      this.registry = buildRirIndex(cache.ranges);
      this.registryInfo = cache.fetchedAt || {};
    }

    async refreshRegistry(manual) {
      op('refreshRegistry');
      if (this.registryBusy) return;
      this.registryBusy = true;
      const cache = (await this.readRegistryCache()) || { fetchedAt: {}, ranges: {} };
      const failed = [];
      try {
        if (manual) new Notice('Dataroutes Atlas: fetching RIR allocation files…');
        for (const [rir, url] of Object.entries(RIR_SOURCES)) {
          try {
            const res = await requestUrl({ url, throw: true });
            const ranges = parseRir(res.text);
            if (ranges.length < 100) throw new Error('only ' + ranges.length + ' ASN records');
            cache.ranges[rir] = ranges;
            cache.fetchedAt[rir] = new Date().toISOString();
          } catch (e) {
            failed.push(rir);
            console.warn('[dataroutes-atlas] registry fetch failed', rir, e);
          }
        }
        await this.app.vault.adapter.write(this.pluginFile(REGISTRY_CACHE), JSON.stringify(cache));
        try {
          const res = await requestUrl({ url: ASN_NAMES_URL, throw: true });
          const names = parseAsNames(res.text);
          if (names.size < 1000) throw new Error('only ' + names.size + ' names');
          await this.app.vault.adapter.write(this.pluginFile(NAMES_CACHE),
            [...names].map(([a, n]) => a + '\t' + n.replace(/[\t\n]/g, ' ')).join('\n'));
          this.asNames = names;
        } catch (e) {
          failed.push('asn.txt');
          console.warn('[dataroutes-atlas] AS names fetch failed', e);
        }
        this.applyRegistry(cache);
        if (failed.length) new Notice('Dataroutes Atlas: registry fetch failed for ' + failed.join(', ') + '; kept the cached copy.');
        else if (manual) new Notice('Dataroutes Atlas: registry data refreshed.');
      } finally {
        this.registryBusy = false;
        this.notifyViews();
      }
    }

    /* ---- secrets: Obsidian's SecretStorage (Settings → Keychain), encrypted via the OS keychain ---- */

    secretGet(name) {
      op('secretGet ' + name);
      const st = this.app.secretStorage;
      // The Zotero key may fall back to data.json where there is no keychain.
      const fallback = name === 'zoteroApiKey' ? (this.settings.zoteroApiKey || null) : null;
      if (!st) return fallback;
      try { return st.getSecret(SECRET_IDS[name]) || fallback; } catch (e) { dlog('secretGet failed: ' + e.message); return fallback; }
    }

    hasKeychain() { return !!this.app.secretStorage; }

    secretSet(name, value) {
      op('secretSet ' + name);
      const st = this.app.secretStorage;
      if (!st) {
        if (name === 'zoteroApiKey') { this.settings.zoteroApiKey = value; return this.saveSettings(); }
        throw new Error('this Obsidian version has no secret storage');
      }
      st.setSecret(SECRET_IDS[name], value);
    }

    secretDelete(name) {
      const st = this.app.secretStorage;
      if (st) { try { st.deleteSecret(SECRET_IDS[name]); } catch (e) { /* already gone */ } }
      if (name === 'zoteroApiKey' && this.settings.zoteroApiKey) { this.settings.zoteroApiKey = ''; this.saveSettings(); }
    }

    /* ---- Google Drive (OAuth 2.0 desktop flow, loopback redirect + PKCE) ---- */

    async googleTokenRequest(params) {
      const secret = this.secretGet('clientSecret');
      if (!this.settings.googleClientId || !secret) throw new Error('client ID or secret missing');
      const body = new URLSearchParams(Object.assign({ client_id: this.settings.googleClientId, client_secret: secret }, params)).toString();
      const r = await requestUrl({
        url: 'https://oauth2.googleapis.com/token', method: 'POST',
        contentType: 'application/x-www-form-urlencoded', body, throw: false,
      });
      let j = null;
      try { j = r.json; } catch (e) { /* not JSON */ }
      if (r.status !== 200) {
        const msg = (j && (j.error_description || j.error)) || ('HTTP ' + r.status);
        const err = new Error(msg);
        err.code = j && j.error;
        throw err;
      }
      return j;
    }

    async googleConnect() {
      op('googleConnect');
      const verifier = base64url(crypto.randomBytes(48));
      const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
      const state = base64url(crypto.randomBytes(16));
      const server = http.createServer();
      await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
      const redirect = `http://127.0.0.1:${server.address().port}`;
      const gotCode = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for Google (5 min)')), 300000);
        server.on('request', (req, res) => {
          const u = new URL(req.url, redirect);
          if (u.pathname !== '/') { res.writeHead(404); res.end(); return; }
          const code = u.searchParams.get('code');
          const ok = code && u.searchParams.get('state') === state;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(ok ? '<p style="font-family:sans-serif">Dataroutes Atlas is connected to Google Drive. You can close this tab.</p>'
            : '<p style="font-family:sans-serif">Authorisation did not complete. You can close this tab.</p>');
          clearTimeout(timer);
          if (ok) resolve(code); else reject(new Error(u.searchParams.get('error') || 'state mismatch'));
        });
      });
      const auth = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: this.settings.googleClientId, redirect_uri: redirect, response_type: 'code',
        scope: GOOGLE_SCOPE, code_challenge: challenge, code_challenge_method: 'S256',
        state, access_type: 'offline', prompt: 'consent',
      }).toString();
      try {
        if (!this.settings.googleClientId || !(this.secretGet('clientSecret'))) {
          throw new Error('enter the client ID and secret first');
        }
        window.open(auth);
        new Notice('Dataroutes Atlas: finish the Google sign-in in your browser.');
        const code = await gotCode;
        const tok = await this.googleTokenRequest({ code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirect });
        if (!tok.refresh_token) throw new Error('Google returned no refresh token');
        this.secretSet('refreshToken', tok.refresh_token);
        this.googleAccess = { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 };
        this.settings.googleConnected = true;
        await this.saveSettings();
        new Notice('Dataroutes Atlas: Google Drive connected.');
      } catch (e) {
        new Notice('Dataroutes Atlas: Google connection failed: ' + e.message);
      } finally {
        server.close();
        this.notifyViews();
      }
    }

    async googleDisconnect() {
      const rt = this.secretGet('refreshToken');
      if (rt) {
        try {
          await requestUrl({ url: 'https://oauth2.googleapis.com/revoke', method: 'POST',
            contentType: 'application/x-www-form-urlencoded', body: 'token=' + encodeURIComponent(rt), throw: false });
        } catch (e) { /* revoking is best effort */ }
      }
      this.secretDelete('refreshToken');
      this.googleAccess = null;
      this.settings.googleConnected = false;
      await this.saveSettings();
      this.notifyViews();
    }

    async googleAccessToken() {
      if (this.googleAccess && Date.now() < this.googleAccess.exp) return this.googleAccess.token;
      const rt = this.secretGet('refreshToken');
      if (!rt) throw new Error('not connected');
      try {
        const tok = await this.googleTokenRequest({ grant_type: 'refresh_token', refresh_token: rt });
        this.googleAccess = { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 };
        return tok.access_token;
      } catch (e) {
        if (e.code === 'invalid_grant') throw new Error('Google authorisation expired or was revoked; reconnect in the plugin settings');
        throw e;
      }
    }

    async fetchGoogleRecent(retry) {
      op('fetchGoogleRecent');
      const token = await this.googleAccessToken();
      const byViewed = this.settings.googleOrder !== 'modifiedTime';
      const n = Math.max(1, Math.min(50, Number(this.settings.googleLimit) || 12));
      const q = "trashed = false and mimeType != 'application/vnd.google-apps.folder'" + (byViewed ? ' and viewedByMeTime > \'1970-01-01T00:00:00\'' : '');
      const url = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({
        orderBy: byViewed ? 'viewedByMeTime desc' : 'modifiedTime desc',
        pageSize: String(n), q,
        fields: 'files(id,name,mimeType,modifiedTime,viewedByMeTime,webViewLink,owners(displayName,me))',
      }).toString();
      const r = await requestUrl({ url, headers: { Authorization: 'Bearer ' + token }, throw: false });
      if (r.status === 401 && !retry) { this.googleAccess = null; return this.fetchGoogleRecent(true); }
      if (r.status !== 200) {
        let msg = 'HTTP ' + r.status;
        try { msg = r.json.error.message || msg; } catch (e) { /* keep status */ }
        throw new Error(msg);
      }
      return r.json.files || [];
    }

    /* ---- Zotero ---- */

    async fetchZotero() {
      const sort = this.settings.zoteroSort === 'dateModified' ? 'dateModified' : 'dateAdded';
      const n = Math.max(1, Math.min(50, Number(this.settings.zoteroLimit) || 12));
      // Mac: Zotero desktop's local API, falling back to zotero.org when Zotero
      // isn't running and a web key is set. iPad: zotero.org only (the iOS app
      // has no local API). Both return the same item JSON.
      if (!IS_MOBILE) {
        const url = `http://localhost:23119/api/users/0/items/top?limit=${n}&sort=${sort}&direction=desc&format=json`;
        try { return await httpGetJson(url, 4000); } catch (e) {
          if (!this.zoteroWebReady()) throw e;
          dlog('zotero local failed (' + e.message + '), trying zotero.org');
        }
      }
      return this.fetchZoteroWeb(n, sort);
    }

    zoteroWebReady() {
      return !!((this.settings.zoteroUserId || '').trim() && this.secretGet('zoteroApiKey'));
    }

    async fetchZoteroWeb(n, sort) {
      op('fetchZoteroWeb');
      const uid = (this.settings.zoteroUserId || '').trim();
      const key = this.secretGet('zoteroApiKey');
      if (!uid || !key) throw new Error('set the Zotero user ID and API key in the plugin settings');
      const url = `https://api.zotero.org/users/${encodeURIComponent(uid)}/items/top?` +
        new URLSearchParams({ limit: String(n), sort, direction: 'desc', format: 'json' }).toString();
      const res = await requestUrl({ url, throw: false, headers: { 'Zotero-API-Key': key, 'Zotero-API-Version': '3' } });
      if (res.status === 403) throw new Error('zotero.org refused the key (HTTP 403)');
      if (res.status !== 200) throw new Error('zotero.org HTTP ' + res.status);
      return res.json;
    }
  }

  /* ---------------------------------------------------------------- */

  class AtlasView extends ItemView {
    constructor(leaf, plugin) {
      super(leaf);
      this.plugin = plugin;
      this.layerState = new Map(); // rel -> { entry, layer, checkbox, statusEl }
      this.selectedCC = null;
      this.selectedName = null;
      this.zoteroItems = null;
      this.zoteroError = null;
    }

    getViewType() { return VIEW_TYPE; }
    getDisplayText() { return 'Dataroutes Atlas'; }
    getIcon() { return 'globe'; }

    async onOpen() {
      op('view onOpen');
      const root = this.contentEl;
      root.empty();
      root.addClass('dra-root');

      const top = root.createDiv('dra-top');
      this.mapEl = top.createDiv('dra-map');
      const vSplit = IS_PHONE ? null : top.createDiv({ cls: 'dra-split dra-split-v', attr: { 'aria-label': 'Drag to resize; double-click to reset' } });
      const side = top.createDiv('dra-side');
      const tabs = side.createDiv('dra-tabs');
      this.tabLayers = tabs.createEl('button', { text: 'Layers' });
      this.tabCountry = tabs.createEl('button', { text: 'Country' });
      this.layersEl = side.createDiv('dra-pane');
      this.countryEl = side.createDiv('dra-pane');
      this.tabLayers.onclick = () => this.showTab('layers');
      this.tabCountry.onclick = () => this.showTab('country');
      this.showTab('country');

      const hSplit = IS_PHONE ? null : root.createDiv({ cls: 'dra-split dra-split-h', attr: { 'aria-label': 'Drag to resize; double-click to reset' } });
      const bottom = root.createDiv('dra-bottom');
      this.topEl = top; this.sideEl = side; this.bottomEl = bottom;
      if (!IS_PHONE) {
        this.applyLayout();
        this.makeSplitter(vSplit, 'side');
        this.makeSplitter(hSplit, 'bottom');
      }
      this.initTextZoom(root);
      this.recentEl = this.card(bottom, 'Recently modified notes');
      this.zoteroEl = this.card(bottom, 'Zotero');
      this.nbEl = this.card(bottom, 'Live notebooks');
      // Google Drive sign-in needs a loopback server, which iOS can't run.
      this.filesEl = IS_MOBILE ? null : this.card(bottom, 'Recent files');

      this.renderRecent();
      this.renderNotebooks();
      this.refreshZotero();
      this.refreshFiles();
      const recent = debounce(() => this.renderRecent(), 1500, true);
      this.registerEvent(this.app.vault.on('modify', recent));
      this.registerEvent(this.app.vault.on('create', recent));
      this.registerEvent(this.app.vault.on('delete', recent));
      this.registerEvent(this.app.vault.on('rename', recent));
      this.registerInterval(window.setInterval(() => { this.refreshZotero(); this.refreshFiles(); }, 5 * 60 * 1000));

      try {
        this.L = await this.plugin.getLeaflet();
      } catch (e) {
        this.mapEl.setText('Could not load Leaflet: ' + e.message);
        return;
      }
      this.initMap();
      this.renderCountry();
      this.catalogue = await this.plugin.scanCatalogue();
      this.renderLayerPanel();
      await this.loadBase();
      for (const rel of this.plugin.settings.activeLayers) {
        const st = this.layerState.get(rel);
        if (st) { st.checkbox.checked = true; this.toggleLayer(st, true); }
      }
    }

    async onClose() {
      if (this.ro) this.ro.disconnect();
      if (this.map) this.map.remove();
      this.map = null;
    }

    /* ---- text zoom ---- */

    /** A pinch over the panels resizes their text; over the map it zooms. Tablets only. Chromium reports a trackpad pinch as
     *  ctrl+wheel, WebKit (iPad) as gesture events, Android a finger pinch as plain touches. */
    initTextZoom(root) {
      const sizes = this.layoutSizes();
      let scale = Number(sizes.text) || 1;
      const apply = () => root.style.setProperty('--dra-text-scale', scale.toFixed(3));
      const save = debounce(() => {
        this.layoutSizes().text = Math.round(scale * 1000) / 1000;
        this.plugin.saveSettings();
      }, 600, true);
      const setScale = v => {
        scale = Math.max(0.7, Math.min(2.5, v));
        apply();
        save();
      };
      apply();
      if (!IS_MOBILE) return; // on computers the panels keep their saved size; only the map zooms
      // iPadOS keeps trackpad pinches to itself, so there Cmd or Ctrl + scroll does the job;
      // its wheel events may lack the modifier, hence the key tracking.
      let held = false;
      const key = e => { held = e.metaKey || e.ctrlKey; };
      this.registerDomEvent(document, 'keydown', key, { capture: true });
      this.registerDomEvent(document, 'keyup', key, { capture: true });
      this.registerDomEvent(window, 'blur', () => { held = false; });
      this.registerDomEvent(root, 'wheel', e => {
        if (!(e.ctrlKey || held) || this.mapEl.contains(e.target)) return;
        e.preventDefault();
        const d = Math.max(-10, Math.min(10, e.deltaY)); // a mouse wheel notch is ~100
        setScale(scale * Math.exp(-d * 0.004));
      }, { passive: false });

      const opts = { passive: false, capture: true };
      let fingers = 0, pinch = null;
      const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
      const webkit = 'ongesturestart' in window || typeof window.GestureEvent !== 'undefined';
      const take = e => { if (e.cancelable) e.preventDefault(); e.stopPropagation(); };
      const count = e => {
        fingers = e.touches.length;
        if (webkit) return;
        pinch = fingers === 2 && !this.mapEl.contains(e.target) ? { scale, dist: dist(e.touches) } : null;
      };
      for (const t of ['touchstart', 'touchend', 'touchcancel']) this.registerDomEvent(root, t, count, opts);
      if (!webkit) {
        this.registerDomEvent(root, 'touchmove', e => {
          if (!pinch || e.touches.length !== 2) return;
          take(e);
          setScale(pinch.scale * dist(e.touches) / pinch.dist);
        }, opts);
        return;
      }
      this.registerDomEvent(root, 'gesturestart', e => {
        const onMap = this.mapEl.contains(e.target);
        if (onMap && (fingers || !this.map)) return; // Leaflet handles fingers on the map itself
        take(e);
        pinch = { scale };
        if (onMap) {
          const r = this.mapEl.getBoundingClientRect();
          pinch.zoom = this.map.getZoom();
          pinch.at = this.map.containerPointToLatLng([e.clientX - r.left, e.clientY - r.top]);
        }
        dlog(`pinch on ${onMap ? 'map' : 'panel'}, fingers: ${fingers}`);
      }, opts);
      this.registerDomEvent(root, 'gesturechange', e => {
        if (!pinch || !(e.scale > 0)) return;
        take(e);
        if (pinch.at) {
          const snap = this.map.options.zoomSnap || 1;
          const z = Math.round((pinch.zoom + Math.log2(e.scale)) / snap) * snap;
          if (z !== this.map.getZoom()) this.map.setZoomAround(pinch.at, z, { animate: false });
        } else setScale(pinch.scale * e.scale);
      }, opts);
      this.registerDomEvent(root, 'gestureend', e => { if (pinch) { take(e); pinch = null; } }, opts);
    }

    /* ---- resizable panels ---- */

    layoutSizes() {
      const s = this.plugin.settings;
      if (!s.layout || typeof s.layout !== 'object') s.layout = {};
      if (!s.layout[LAYOUT_KEY]) s.layout[LAYOUT_KEY] = { side: null, bottom: null };
      return s.layout[LAYOUT_KEY];
    }

    applyLayout() {
      const sz = this.layoutSizes();
      this.sideEl.style.flex = sz.side ? `0 1 ${sz.side}px` : '';
      this.bottomEl.style.flex = sz.bottom ? `0 1 ${sz.bottom}px` : '';
    }

    /** Pointer drag (mouse, trackpad, finger, pencil) on a divider; double-click resets. */
    makeSplitter(el, which) {
      const horizontal = which === 'side';
      const target = horizontal ? this.sideEl : this.bottomEl;
      const clamp = v => {
        const total = horizontal ? this.topEl.clientWidth : this.contentEl.clientHeight;
        const min = horizontal ? 180 : 32; // 32: the cards' title row only
        const max = Math.max(min, total - (horizontal ? 240 : 220)); // leave room for the map
        return Math.round(Math.min(max, Math.max(min, v)));
      };
      let start = 0, startSize = 0, id = null;
      // On the iPad, Obsidian's own swipe gestures (pull down, sidebars) listen for
      // touches on the workspace and steal the drag; keep the divider's touches to itself.
      const keep = e => { e.stopPropagation(); if (e.cancelable) e.preventDefault(); };
      el.addEventListener('touchstart', keep, { passive: false });
      el.addEventListener('touchmove', keep, { passive: false });
      el.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        id = e.pointerId;
        el.setPointerCapture(id);
        el.addClass('is-dragging');
        start = horizontal ? e.clientX : e.clientY;
        startSize = horizontal ? target.getBoundingClientRect().width : target.getBoundingClientRect().height;
      });
      el.addEventListener('pointermove', e => {
        if (id !== e.pointerId) return;
        e.stopPropagation();
        const d = (horizontal ? e.clientX : e.clientY) - start;
        target.style.flex = `0 1 ${clamp(startSize - d)}px`; // dragging toward the map enlarges the panel
      });
      const end = e => {
        if (id !== e.pointerId) return;
        id = null;
        el.removeClass('is-dragging');
        const v = horizontal ? target.getBoundingClientRect().width : target.getBoundingClientRect().height;
        this.layoutSizes()[which] = Math.round(v);
        this.plugin.saveSettings();
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('dblclick', () => {
        this.layoutSizes()[which] = null;
        this.applyLayout();
        this.plugin.saveSettings();
      });
    }

    card(parent, title) {
      const c = parent.createDiv('dra-card');
      const h = c.createDiv('dra-card-head');
      h.createSpan({ text: title });
      const body = c.createDiv('dra-card-body');
      body.headEl = h;
      return body;
    }

    showTab(which) {
      this.layersEl.toggle(which === 'layers');
      this.countryEl.toggle(which === 'country');
      this.tabLayers.toggleClass('is-active', which === 'layers');
      this.tabCountry.toggleClass('is-active', which === 'country');
    }

    onDataChanged() {
      op('view onDataChanged');
      this.renderNotebooks();
      if (this.filesEl && this._filesConnected !== this.plugin.settings.googleConnected) this.refreshFiles();
      this._ccCounts = this.plugin.asnsByRegistryCountry(); // before restyling: the shading reads it
      if (this.baseLayer) this.baseLayer.setStyle(f => this.countryStyle(f));
      if (this.L) this.renderCountry();
    }

    /* ---- theme colours, normalised so canvas can mix them ---- */

    themeColour(varName, fallback) {
      const raw = getComputedStyle(document.body).getPropertyValue(varName).trim() || fallback;
      const ctx = (this._cctx = this._cctx || document.createElement('canvas').getContext('2d'));
      ctx.fillStyle = fallback;
      ctx.fillStyle = raw;
      return ctx.fillStyle;
    }

    mix(a, b, t) {
      const p = h => { const m = /^#([0-9a-f]{6})$/i.exec(h); const n = m ? parseInt(m[1], 16) : 0; return [n >> 16, (n >> 8) & 255, n & 255]; };
      const x = p(a), y = p(b);
      return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
    }

    readTheme() {
      this.colours = {
        land: this.themeColour('--background-primary', '#ffffff'),
        border: this.themeColour('--text-faint', '#999999'),
        accent: this.themeColour('--interactive-accent', '#7b6cd9'),
        text: this.themeColour('--text-normal', '#222222'),
      };
    }

    /* ---- map ---- */

    initMap() {
      const L = this.L;
      this.readTheme();
      const v = this.plugin.settings.mapView;
      this.map = L.map(this.mapEl, {
        preferCanvas: true, worldCopyJump: true, minZoom: 1, maxZoom: 12,
        zoomSnap: 0.25, attributionControl: false,
        scrollWheelZoom: IS_MOBILE, // computers use attachWheelZoom
      }).setView(v ? [v.lat, v.lng] : [30, 20], v ? v.zoom : 2);
      if (!IS_MOBILE) attachWheelZoom(this.map);
      this.canvas = L.canvas({ padding: 0.5, tolerance: 3 });
      const save = debounce(() => {
        if (!this.map) return;
        const c = this.map.getCenter();
        this.plugin.settings.mapView = { lat: c.lat, lng: c.lng, zoom: this.map.getZoom() };
        this.plugin.saveSettings();
      }, 1500, true);
      this.map.on('moveend', save);
      this.map.on('click', e => this.openNearest(e)); // clicks at sea, outside any country
      this.ro = new ResizeObserver(() => this.map && this.map.invalidateSize());
      this.ro.observe(this.mapEl);
      this.registerEvent(this.app.workspace.on('css-change', () => {
        this.readTheme();
        if (this.baseLayer) this.baseLayer.setStyle(f => this.countryStyle(f));
      }));
    }

    countryStyle(f) {
      const cc = isoOf(f.properties);
      const counts = this._ccCounts || new Map();
      const n = cc && counts.has(cc) ? counts.get(cc).size : 0;
      const sel = cc && cc === this.selectedCC;
      const t = n ? Math.min(0.2 + 0.13 * Math.log2(1 + n), 0.8) : 0;
      return {
        renderer: this.canvas,
        color: sel ? this.colours.accent : this.colours.border,
        weight: sel ? 2 : 0.4,
        opacity: sel ? 1 : 0.6,
        fillColor: n ? this.mix(this.colours.land, this.colours.accent, t) : this.colours.land,
        fillOpacity: 1,
      };
    }

    async loadBase() {
      const entry = (this.catalogue.entries || []).find(e => e.rel === this.plugin.settings.baseLayer);
      if (!entry) {
        new Notice('Dataroutes Atlas: base layer not found: ' + this.plugin.settings.baseLayer);
        return;
      }
      const fc = await this.plugin.readLayer(entry.abs, entry.kind);
      this._ccCounts = this.plugin.asnsByRegistryCountry();
      this.baseLayer = this.L.geoJSON(fc, {
        renderer: this.canvas,
        style: f => this.countryStyle(f),
      }).addTo(this.map);
      this.baseLayer.bindTooltip(l => this.countryTip(l.feature.properties), { sticky: true });
      this.baseLayer.on('click', e => {
        // A cable or point under the cursor wins over the country beneath it.
        if (this.openNearest(e)) { this.L.DomEvent.stop(e); return; }
        const p = e.layer.feature.properties || {};
        this.selectCountry(isoOf(p), p.NAME_LONG || p.NAME || p.ADMIN || isoOf(p));
      });
      this.baseLayer.bringToBack();
    }

    /** Hover text of a country: "Moldova: 132 vault ASNs". */
    countryTip(p) {
      const set = this._ccCounts && this._ccCounts.get(isoOf(p));
      const n = set ? set.size : 0;
      return `${p.NAME_LONG || p.NAME || isoOf(p) || '?'}: ${n || 'no'} vault ASN${n === 1 ? '' : 's'}`;
    }

    /** Open the popup of the overlay feature nearest to a click; false if none is close enough. */
    openNearest(e) {
      const layers = [];
      for (const st of this.orderedLayers()) { // bottom first: on a tie the upper layer wins
        if (st.layer && this.map.hasLayer(st.layer)) layers.push({ layer: st.layer, owner: st.entry.name });
      }
      const hit = pickNearest(this.L, layers, e.layerPoint, 6);
      if (!hit) return false;
      this.L.popup().setLatLng(e.latlng)
        .setContent(this.propsPopup(hit.owner, hit.layer.feature && hit.layer.feature.properties))
        .openOn(this.map);
      return true;
    }

    selectCountry(cc, name) {
      this.selectedCC = cc;
      this.selectedName = name;
      this.baseLayer.setStyle(f => this.countryStyle(f));
      this.showTab('country');
      this.renderCountry();
    }

    propsPopup(title, props) {
      const el = createDiv({ cls: 'dra-popup' });
      el.createDiv({ cls: 'dra-popup-title', text: title });
      const tbl = el.createEl('table');
      let n = 0;
      for (const [k, v] of Object.entries(props || {})) {
        if (v == null || v === '' || n >= 14) continue;
        n++;
        const tr = tbl.createEl('tr');
        tr.createEl('th', { text: k });
        tr.createEl('td', { text: String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 180) });
      }
      return el;
    }

    makeLayer(entry, fc) {
      const L = this.L;
      const many = fc.features.length > 20000;
      const c = entry.color;
      return L.geoJSON(fc, {
        renderer: this.canvas,
        interactive: !many,
        style: () => ({ color: c, weight: many ? 0.6 : 1.2, opacity: 0.85, fillColor: c, fillOpacity: 0.25 }),
        pointToLayer: (f, ll) => L.circleMarker(ll, {
          renderer: this.canvas, interactive: !many, radius: many ? 1.5 : 3,
          color: c, weight: 0.5, fillColor: c, fillOpacity: 0.8,
        }),
        onEachFeature: many ? undefined : (f, lyr) => lyr.bindPopup(() => this.propsPopup(entry.name, f.properties)),
      });
    }

    async toggleLayer(st, on) {
      op('toggleLayer ' + st.entry.rel + ' ' + on);
      const rel = st.entry.rel, s = this.plugin.settings;
      const drop = () => { s.activeLayers = s.activeLayers.filter(r => r !== rel); };
      if (on) {
        if (!s.activeLayers.includes(rel)) s.activeLayers = [...s.activeLayers, rel]; // a newly ticked layer goes on top
      } else {
        drop();
        if (st.layer && this.map.hasLayer(st.layer)) this.map.removeLayer(st.layer);
      }
      this.renderOrder();
      if (on && !st.layer) {
        st.statusEl.setText('loading…');
        try {
          const fc = await this.plugin.readLayer(st.entry.abs, st.entry.kind);
          if (!st.layer) st.layer = this.makeLayer(st.entry, fc);
          st.statusEl.setText(fc.features.length.toLocaleString());
        } catch (e) {
          st.statusEl.setText('error: ' + e.message);
          st.statusEl.addClass('dra-error');
          st.checkbox.checked = false;
          drop();
          this.renderOrder();
        }
      }
      if (on && st.layer && st.checkbox.checked && this.map && !this.map.hasLayer(st.layer)) {
        st.layer.addTo(this.map);
        this.applyOrder(); // layers finish loading in any order
      }
      await this.plugin.saveSettings();
    }

    /* ---- stacking order: settings.activeLayers runs from bottom to top ---- */

    /** Active layers that exist on this device, bottom first. */
    orderedLayers() {
      return this.plugin.settings.activeLayers.map(r => this.layerState.get(r)).filter(Boolean);
    }

    applyOrder() {
      for (const st of this.orderedLayers()) {
        if (st.layer && this.map && this.map.hasLayer(st.layer)) st.layer.bringToFront();
      }
    }

    /** Move a layer one step up (+1) or down (-1) in the stack. */
    moveLayer(rel, step) {
      const visible = this.orderedLayers().map(st => st.entry.rel);
      const other = visible[visible.indexOf(rel) + step];
      if (!visible.includes(rel) || !other) return;
      this.plugin.settings.activeLayers = this.plugin.settings.activeLayers.map(r => (r === rel ? other : r === other ? rel : r));
      this.applyOrder();
      this.renderOrder();
      this.plugin.saveSettings();
    }

    renderOrder() {
      const el = this.orderEl;
      if (!el) return;
      el.empty();
      const list = this.orderedLayers().reverse(); // top of the list = top of the map
      if (list.length < 2) return;
      el.createEl('h5', { text: 'Order on the map (top first)' });
      list.forEach((st, i) => {
        const row = el.createDiv('dra-layer');
        row.createSpan({ cls: 'dra-swatch' }).style.background = st.entry.color;
        row.createSpan({ cls: 'dra-layer-name', text: st.entry.name, attr: { title: st.entry.rel } });
        for (const [label, step, off] of [['↑', 1, i === 0], ['↓', -1, i === list.length - 1]]) {
          const b = row.createEl('button', { cls: 'dra-order-btn', text: label, attr: { 'aria-label': step > 0 ? 'Move up' : 'Move down' } });
          b.disabled = off;
          b.onclick = () => this.moveLayer(st.entry.rel, step);
        }
      });
    }

    /* ---- side panel: layers ---- */

    renderLayerPanel() {
      const el = this.layersEl;
      el.empty();
      if (this.catalogue.error) {
        el.createDiv({ cls: 'dra-error', text: this.catalogue.error });
        return;
      }
      this.orderEl = el.createDiv('dra-order');
      const groups = new Map();
      for (const e of this.catalogue.entries) {
        if (e.rel === this.plugin.settings.baseLayer) continue;
        if (!groups.has(e.group)) groups.set(e.group, []);
        groups.get(e.group).push(e);
      }
      const active = new Set(this.plugin.settings.activeLayers);
      const labels = groupLabels([...groups.keys()]);
      for (const [g, items] of groups) {
        const d = el.createEl('details', { cls: 'dra-group' });
        d.open = items.some(i => active.has(i.rel)) || /internet/i.test(g);
        d.createEl('summary', { text: labels.get(g) + (items.length > 1 ? ` (${items.length})` : ''), attr: { title: g } }); // full path on hover
        for (const entry of items) {
          const row = d.createDiv('dra-layer');
          const cb = row.createEl('input', { type: 'checkbox' });
          const sw = row.createSpan({ cls: 'dra-swatch' });
          sw.style.background = entry.color;
          row.createSpan({ cls: 'dra-layer-name', text: entry.name });
          const meta = row.createSpan({ cls: 'dra-layer-meta', text: humanSize(entry.size) });
          if (entry.size > 10 * 1048576) meta.addClass('dra-heavy');
          const st = { entry, checkbox: cb, statusEl: meta, layer: null };
          this.layerState.set(entry.rel, st);
          cb.onchange = () => this.toggleLayer(st, cb.checked);
        }
      }
      const foot = el.createDiv('dra-foot');
      foot.setText(`${this.catalogue.entries.length} files in ${this.catalogue.root}`);
      this.renderOrder();
    }

    /* ---- side panel: country ---- */

    noteLinks(parent, a, max) {
      const files = this.plugin.vaultIndex.asnFiles.get(a);
      if (!files) return;
      const prim = this.plugin.vaultIndex.primary.get(a) || new Set();
      const paths = [...files.keys()].sort((x, y) =>
        (prim.has(y) - prim.has(x)) || (files.get(y) - files.get(x)));
      paths.slice(0, max).forEach(p => this.link(parent, p, prim.has(p)));
      if (paths.length > max) parent.createSpan({ cls: 'dra-muted', text: ` +${paths.length - max}` });
    }

    link(parent, p, strong) {
      const name = p.split('/').pop().replace(/\.md$/, '');
      const a = parent.createEl('a', { cls: 'dra-link' + (strong ? ' dra-strong' : ''), text: name, href: '#' });
      a.title = p;
      a.onclick = ev => { ev.preventDefault(); this.app.workspace.openLinkText(p, '', ev.metaKey || ev.ctrlKey); };
      return a;
    }

    renderCountry() {
      op('renderCountry');
      const el = this.countryEl;
      if (!el) return;
      el.empty();
      const plugin = this.plugin;
      const idx = plugin.vaultIndex;
      this._ccCounts = plugin.asnsByRegistryCountry();
      const reg = plugin.registry;

      if (!this.selectedCC) {
        el.createEl('h4', { text: 'Overview' });
        const total = idx.asnFiles.size;
        let resolved = 0;
        const returned = [], unknown = [];
        if (reg) for (const a of idx.asnFiles.keys()) {
          const h = reg.lookup(a);
          if (!h) unknown.push(a);
          else if (h.status === 'allocated') resolved++;
          else returned.push([a, h]);
        }
        el.createDiv({ text: `${total} ASNs mentioned across ${idx.fileCount || 0} notes in ${plugin.settings.vaultFolder}/.` });
        el.createDiv({ text: reg ? `${resolved} currently allocated; ${returned.length} back in a registry pool; ${unknown.length} not in any RIR file.` : 'Registry data not loaded yet.' });
        el.createDiv({ cls: 'dra-muted', text: 'Shaded countries are where vault ASNs are registered. Click a country.' });
        const top = [...this._ccCounts.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 15);
        if (top.length) {
          const ul = el.createEl('ul', { cls: 'dra-list' });
          for (const [cc, set] of top) {
            const li = ul.createEl('li');
            const a = li.createEl('a', { text: cc, href: '#', cls: 'dra-link' });
            a.onclick = ev => { ev.preventDefault(); this.selectCountry(cc, cc); };
            li.createSpan({ cls: 'dra-muted', text: ` ${set.size} ASNs` });
          }
        }
        if (returned.length) {
          el.createEl('h5', { text: 'Returned to registry pool' });
          const tbl = el.createEl('table', { cls: 'dra-asn-table' });
          for (const [a, h] of returned.sort((x, y) => x[0] - y[0])) {
            const tr = tbl.createEl('tr');
            const th = tr.createEl('th');
            th.createSpan({ text: 'AS' + a });
            th.createSpan({ cls: 'dra-muted', text: ` ${h.rir} "${h.status}"` });
            this.noteLinks(tr.createEl('td', 'dra-links'), a, 4);
          }
        }
        this.registryFooter(el);
        return;
      }

      const cc = this.selectedCC;
      const head = el.createDiv('dra-country-head');
      head.createEl('h4', { text: `${this.selectedName} · ${cc}` });
      const clear = head.createEl('a', { text: 'overview', href: '#', cls: 'dra-muted' });
      clear.onclick = ev => { ev.preventDefault(); this.selectedCC = null; this.baseLayer.setStyle(f => this.countryStyle(f)); this.renderCountry(); };

      if (!reg) {
        el.createDiv({ cls: 'dra-muted', text: 'Registry data not loaded yet.' });
        this.registryFooter(el);
        return;
      }
      const asns = [...(this._ccCounts.get(cc) || [])].sort((x, y) => x - y);
      el.createDiv({ cls: 'dra-muted', text: `${asns.length} vault ASN${asns.length === 1 ? '' : 's'} registered in ${cc}` });
      const list = el.createDiv('dra-asn-list');
      for (const a of asns) {
        const row = list.createDiv('dra-asn-row');
        const line = row.createDiv('dra-asn-line');
        line.createSpan({ cls: 'dra-asn-num', text: 'AS' + a });
        const name = plugin.asName(a);
        line.createSpan({ cls: 'dra-asn-name' + (name ? '' : ' dra-muted'), text: name || '(name not available)' });
        this.noteLinks(row.createDiv('dra-links'), a, Infinity);
      }
      this.registryFooter(el);
    }

    registryFooter(el) {
      const info = this.plugin.registryInfo;
      const f = el.createDiv('dra-foot');
      if (!info) { f.setText('RIR data: not fetched yet.'); return; }
      const dates = Object.values(info).map(d => Date.parse(d)).filter(Number.isFinite);
      const oldest = dates.length ? new Date(Math.min(...dates)).toISOString().slice(0, 16).replace('T', ' ') : '?';
      f.setText(`RIR allocation files fetched ${oldest} UTC (oldest of ${dates.length}). Registration country is where an ASN was assigned, not necessarily where it operates.`);
    }

    /* ---- bottom cards ---- */

    renderRecent() {
      const el = this.recentEl;
      if (!el) return;
      el.empty();
      const files = this.app.vault.getMarkdownFiles().filter(f => {
        const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
        return !(fm && fm.type === 'notebook') && !/^Notebook —/.test(f.basename) && !/^claude$/i.test(f.basename);
      }).sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 12);
      if (!files.length) { el.createDiv({ cls: 'dra-muted', text: 'No notes.' }); return; }
      const today = new Date().toDateString();
      const ul = el.createEl('ul', { cls: 'dra-list' });
      for (const f of files) {
        const li = ul.createEl('li');
        const a = this.link(li, f.path, false);
        if (/^handoff$/i.test(f.basename)) {
          a.addClass('dra-italic');
          if (f.parent && f.parent.name) a.setText(`${f.basename} · ${f.parent.name}`);
        }
        const d = new Date(f.stat.mtime);
        const when = d.toDateString() === today
          ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
        li.createSpan({ cls: 'dra-muted dra-small', text: ' ' + when });
      }
    }

    renderNotebooks() {
      const el = this.nbEl;
      if (!el) return;
      el.empty();
      const folder = this.plugin.settings.vaultFolder.replace(/\/+$/, '');
      const nbs = this.app.vault.getMarkdownFiles().filter(f => {
        if (folder && !f.path.startsWith(folder + '/')) return false;
        const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
        return fm && fm.type === 'notebook' && String(fm.status).toUpperCase() === 'LIVE';
      }).sort((a, b) => b.stat.mtime - a.stat.mtime);
      if (!nbs.length) { el.createDiv({ cls: 'dra-muted', text: 'No live notebooks.' }); return; }
      const ul = el.createEl('ul', { cls: 'dra-list' });
      for (const f of nbs) {
        const li = ul.createEl('li');
        this.link(li, f.path, false);
        const fm = this.app.metadataCache.getFileCache(f).frontmatter;
        if (fm.spent_when) li.createDiv({ cls: 'dra-muted dra-small', text: 'spent when: ' + fm.spent_when });
      }
    }

    async refreshFiles() {
      if (!this.filesEl) return;
      this._filesConnected = this.plugin.settings.googleConnected;
      if (!this.plugin.settings.googleConnected) { this.googleFiles = null; this.googleError = null; this.renderFiles(); return; }
      try {
        this.googleFiles = await this.plugin.fetchGoogleRecent();
        this.googleError = null;
      } catch (e) {
        this.googleError = e.message;
      }
      this.renderFiles();
    }

    renderFiles() {
      const el = this.filesEl;
      if (!el) return;
      el.empty();
      el.headEl.empty();
      const viewed = this.plugin.settings.googleOrder !== 'modifiedTime';
      el.headEl.createSpan({ text: viewed ? 'Google Drive — recently opened' : 'Google Drive — recently modified' });
      const r = el.headEl.createEl('a', { cls: 'dra-muted', text: '↻', href: '#' });
      r.onclick = ev => { ev.preventDefault(); this.refreshFiles(); };
      if (!this.plugin.settings.googleConnected) {
        el.createDiv({ cls: 'dra-muted', text: 'Not connected. Settings → Dataroutes Atlas → Google Drive.' });
        return;
      }
      if (this.googleError) {
        el.createDiv({ cls: 'dra-muted', text: `Google Drive not reachable (${this.googleError}).` + (this.googleFiles ? ' Showing the last list.' : '') });
      }
      if (!this.googleFiles) return;
      const ul = el.createEl('ul', { cls: 'dra-list' });
      for (const f of this.googleFiles) {
        const li = ul.createEl('li');
        const a = li.createEl('a', { cls: 'dra-link', text: f.name || '(untitled)', href: '#' });
        a.onclick = ev => { ev.preventDefault(); if (/^https:\/\/[a-z]+\.google\.com\//.test(f.webViewLink || '')) window.open(f.webViewLink); };
        const when = ((viewed ? f.viewedByMeTime : f.modifiedTime) || '').slice(0, 10);
        const owner = (f.owners || []).find(o => !o.me);
        li.createDiv({ cls: 'dra-muted dra-small', text: [driveKind(f.mimeType, f.name), when, owner && owner.displayName].filter(Boolean).join(' · ') });
      }
    }

    async refreshZotero() {
      op('refreshZotero');
      try {
        this.zoteroItems = await this.plugin.fetchZotero();
        this.zoteroError = null;
        this.zoteroAt = new Date();
      } catch (e) {
        this.zoteroError = e.message;
      }
      this.renderZotero();
    }

    renderZotero() {
      const el = this.zoteroEl;
      el.empty();
      const sort = this.plugin.settings.zoteroSort === 'dateModified' ? 'modified' : 'added';
      el.headEl.empty();
      el.headEl.createSpan({ text: `Zotero — recently ${sort}` });
      const r = el.headEl.createEl('a', { cls: 'dra-muted', text: '↻', href: '#' });
      r.onclick = ev => { ev.preventDefault(); this.refreshZotero(); };
      if (this.zoteroError) {
        el.createDiv({ cls: 'dra-muted', text: `Zotero not reachable (${this.zoteroError}).` + (this.zoteroItems ? ' Showing the last list.' : '') });
      }
      if (!this.zoteroItems) return;
      const ul = el.createEl('ul', { cls: 'dra-list' });
      for (const it of this.zoteroItems) {
        const d = it.data || {};
        const li = ul.createEl('li');
        const a = li.createEl('a', { cls: 'dra-link', text: d.title || '(untitled)', href: '#' });
        a.onclick = ev => { ev.preventDefault(); window.open('zotero://select/library/items/' + it.key); };
        const cr = d.creators || [];
        const who = cr.length ? (cr[0].lastName || cr[0].name || '') + (cr.length > 2 ? ' et al.' : cr.length === 2 ? ' & ' + (cr[1].lastName || cr[1].name || '') : '') : '';
        const year = (d.date || '').match(/\d{4}/);
        const when = (sort === 'added' ? d.dateAdded : d.dateModified) || '';
        li.createDiv({ cls: 'dra-muted dra-small', text: [who, year && year[0], d.itemType, when.slice(0, 10)].filter(Boolean).join(' · ') });
      }
    }
  }

  /* ---------------------------------------------------------------- */

  class AtlasSettingTab extends PluginSettingTab {
    constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

    display() {
      op('settings display');
      const { containerEl } = this;
      const s = this.plugin.settings;
      const save = () => { op('settings change'); return this.plugin.saveSettings(); };
      containerEl.empty();
      new Setting(containerEl).setName('Cartography folder (computer)')
        .setDesc('Read in place; every .geojson, .json and .shp below it becomes a layer. An absolute path, a ~/ path, or a folder inside the vault. Reopen the atlas after changing.' + (IS_MOBILE ? ' Not used on this device.' : ''))
        .addText(t => t.setValue(s.cartoRoot).onChange(v => { s.cartoRoot = v.trim(); save(); }));
      new Setting(containerEl).setName('Cartography folder (iOS / Android)')
        .setDesc('A folder inside the vault, e.g. "Cartography". On iOS and Android the plugin reads only files inside the vault, so the layers used there must be copied into it, with the same subfolders as on the computer.' + (IS_MOBILE ? '' : ' Not used on this device.'))
        .addText(t => t.setValue(s.cartoRootMobile).onChange(v => { s.cartoRootMobile = v.trim().replace(/^\/+|\/+$/g, ''); save(); }));
      new Setting(containerEl).setName('Skipped subfolders')
        .setDesc('Comma-separated folder names to leave out of the layer list.')
        .addText(t => t.setValue(s.skipDirs.join(', ')).onChange(v => { s.skipDirs = v.split(',').map(x => x.trim()).filter(Boolean); save(); }));
      new Setting(containerEl).setName('Country base layer')
        .setDesc('Path relative to the cartography folder. Needs ISO_A2 / ISO_A2_EH attributes.')
        .addText(t => t.setValue(s.baseLayer).onChange(v => { s.baseLayer = v.trim(); save(); }));
      new Setting(containerEl).setName('Vault folder to index')
        .setDesc('ASN mentions are collected from notes under this folder.')
        .addText(t => t.setValue(s.vaultFolder).onChange(v => { s.vaultFolder = v.trim(); save(); }));
      new Setting(containerEl).setName('Registry refresh interval (days)')
        .addText(t => t.setValue(String(s.registryMaxAgeDays)).onChange(v => { const n = Number(v); if (n > 0) { s.registryMaxAgeDays = n; save(); } }))
        .addButton(b => b.setButtonText('Refresh now').onClick(() => this.plugin.refreshRegistry(true)));
      new Setting(containerEl).setName('Zotero panel order')
        .addDropdown(d => d.addOption('dateAdded', 'Recently added').addOption('dateModified', 'Recently modified')
          .setValue(s.zoteroSort).onChange(v => { s.zoteroSort = v; save(); }));
      new Setting(containerEl).setName('Zotero items shown')
        .addText(t => t.setValue(String(s.zoteroLimit)).onChange(v => { const n = Number(v); if (n > 0) { s.zoteroLimit = n; save(); } }));

      containerEl.createEl('h3', { text: 'Zotero web API' });
      containerEl.createEl('p', { cls: 'setting-item-description', text:
        'Used on iOS and Android, and on a computer when Zotero desktop isn\'t running. Only item metadata is read; PDFs stay where they are (WebDAV). Create a read-only key at zotero.org/settings/keys, where your user ID is also shown.' });
      new Setting(containerEl).setName('Zotero user ID')
        .setDesc('The number shown as "Your user ID for use in API calls".')
        .addText(t => t.setPlaceholder('1234567').setValue(s.zoteroUserId)
          .onChange(v => { s.zoteroUserId = v.trim(); save(); }));
      const keySetting = new Setting(containerEl).setName('Zotero API key');
      const keyWhere = () => this.plugin.hasKeychain()
        ? 'Stored in Obsidian\'s keychain on this device only; enter it once on each device.'
        : 'This Obsidian has no keychain, so the key is kept in the plugin\'s data.json, which syncs with the vault.';
      keySetting.setDesc(this.plugin.secretGet('zoteroApiKey') ? 'Set. ' + keyWhere() + ' Type a new one to replace it.' : 'Not set. ' + keyWhere());
      keySetting.addText(t => {
        t.inputEl.addClass('dra-secret');
        t.inputEl.setAttr('autocomplete', 'off');
        t.inputEl.setAttr('spellcheck', 'false');
        t.setPlaceholder('read-only key');
        t.inputEl.addEventListener('change', async () => {
          const v = t.getValue().trim();
          if (!v) return;
          try {
            await this.plugin.secretSet('zoteroApiKey', v);
            t.setValue('');
            keySetting.setDesc('Set. ' + keyWhere() + ' Type a new one to replace it.');
            this.plugin.views().forEach(x => x.refreshZotero());
          } catch (e) { new Notice('Could not store the Zotero key: ' + e.message); }
        });
      });
      keySetting.addButton(b => b.setButtonText('Clear').onClick(() => {
        this.plugin.secretDelete('zoteroApiKey');
        keySetting.setDesc('Not set. ' + keyWhere());
      }));

      if (IS_MOBILE) return; // Google Drive sign-in is desktop-only.

      containerEl.createEl('h3', { text: 'Google Drive' });
      containerEl.createEl('p', { cls: 'setting-item-description', text:
        'Read-only access to file names and dates (scope drive.metadata.readonly). The client secret and the Google token are kept in Obsidian\'s keychain (Settings → Keychain), not in the vault.' });
      new Setting(containerEl).setName('OAuth client ID')
        .setDesc('From Google Cloud Console → Credentials → OAuth client ID (type: Desktop app).')
        .addText(t => t.setPlaceholder('…apps.googleusercontent.com').setValue(s.googleClientId)
          .onChange(v => { s.googleClientId = v.trim(); save(); }));
      const secretSetting = new Setting(containerEl).setName('OAuth client secret');
      secretSetting.setDesc(this.plugin.secretGet('clientSecret') ? 'Stored in Obsidian\'s keychain (Settings → Keychain). Type a new one to replace it.' : 'Not stored yet.');
      op('settings: secret field');
      secretSetting.addText(t => {
        // Not type=password: a native password field froze Obsidian's renderer on macOS.
        // A plain field masked with CSS keeps the characters hidden without it.
        t.inputEl.addClass('dra-secret');
        t.inputEl.setAttr('autocomplete', 'off');
        t.inputEl.setAttr('spellcheck', 'false');
        t.setPlaceholder('GOCSPX-…');
        t.inputEl.addEventListener('change', async () => {
          const v = t.getValue().trim();
          if (!v) return;
          try {
            this.plugin.secretSet('clientSecret', v);
            t.setValue('');
            secretSetting.setDesc('Stored in Obsidian\'s keychain (Settings → Keychain). Type a new one to replace it.');
          } catch (e) { new Notice('Could not store the secret: ' + e.message); }
        });
      });
      op('settings: connection');
      new Setting(containerEl).setName('Connection')
        .setDesc(s.googleConnected ? 'Connected.' : 'Not connected.')
        .addButton(b => b.setButtonText(s.googleConnected ? 'Disconnect' : 'Connect')
          .setCta()
          .onClick(async () => {
            if (s.googleConnected) await this.plugin.googleDisconnect();
            else await this.plugin.googleConnect();
            this.display();
          }));
      new Setting(containerEl).setName('Order')
        .addDropdown(d => d.addOption('viewedByMeTime', 'Recently opened by me').addOption('modifiedTime', 'Recently modified')
          .setValue(s.googleOrder).onChange(v => { s.googleOrder = v; save(); this.plugin.views().forEach(x => x.refreshFiles()); }));
      op('settings: files shown');
      new Setting(containerEl).setName('Files shown')
        .addText(t => t.setValue(String(s.googleLimit)).onChange(v => { const n = Number(v); if (n > 0) { s.googleLimit = n; save(); } }));
    }
  }

  DataroutesAtlasPlugin.internals = internals;
  module.exports = DataroutesAtlasPlugin;
}
