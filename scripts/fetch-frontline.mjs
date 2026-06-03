#!/usr/bin/env node
// Pulls the latest control-of-terrain map for the Ukraine theater from
// DeepStateMap (https://deepstatemap.live) — an OSINT, community-sourced
// project that updates roughly daily — and writes a compact frontline.json
// the globe consumes. Run via `npm run data`.
//
// The feed is a GeoJSON FeatureCollection. Control status is encoded by the
// polygon fill color, which we decode into three classes:
//   occupied  (reds  #a52714 / #ff5252 / #880e4f) — Russian-controlled
//   contested (greys #bcaaa4 / #bdbdbd)            — unknown / disputed
//   liberated (green #0f9d58)                      — retaken by Ukraine
// Point features (unit markers / notes) are dropped for now.
//
// Rings are simplified with Douglas-Peucker to keep the payload light while
// preserving the shape of the front line. This is unofficial OSINT data —
// the UI labels it as such and attributes DeepStateMap.

import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT = join(__dirname, '..', 'public', 'data', 'frontline.json');
const API = 'https://deepstatemap.live/api/history/last';
const EPSILON = Number(process.env.FRONT_EPSILON || 0.004); // ~400m

// --- color -> control class -------------------------------------------------
const RED = new Set(['#a52714', '#ff5252', '#880e4f', '#d50000', '#b71c1c', '#e53935']);
const GREEN = new Set(['#0f9d58', '#1b5e20', '#2e7d32']);
const GREY = new Set(['#bcaaa4', '#bdbdbd', '#9e9e9e', '#a1887f']);

function classify(fill) {
  const f = String(fill || '').toLowerCase();
  if (RED.has(f)) return 'occupied';
  if (GREEN.has(f)) return 'liberated';
  if (GREY.has(f)) return 'contested';
  return null; // skip blues / naval annotations
}

// English label out of the trilingual "UA /// EN /// geoJSON.key" name
function cleanName(name) {
  const parts = String(name || '').split('///').map((s) => s.trim()).filter(Boolean);
  const en = parts.find((p) => !p.startsWith('geoJSON.') && /[a-z]/i.test(p) && !/[Ѐ-ӿ]/.test(p));
  return en || '';
}

// --- Douglas-Peucker on [lng,lat] rings ------------------------------------
function perpDist(p, a, b) {
  const [x, y] = p, [x1, y1] = a, [x2, y2] = b;
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(x - x1, y - y1);
  let t = ((x - x1) * dx + (y - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

function simplify(points, eps) {
  if (points.length < 4) return points;
  let maxD = 0, idx = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpDist(points[i], points[0], points[points.length - 1]);
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > eps) {
    const left = simplify(points.slice(0, idx + 1), eps);
    const right = simplify(points.slice(idx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [points[0], points[points.length - 1]];
}

function ringsOf(geom) {
  if (!geom) return [];
  if (geom.type === 'Polygon') return geom.coordinates;
  if (geom.type === 'MultiPolygon') return geom.coordinates.flat();
  return [];
}

async function main() {
  console.log('[battlemap] frontline: fetching Ukraine control map from DeepStateMap…');
  const res = await fetch(API, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const fc = json.map || json;
  const feats = fc.features || [];

  const areas = [];
  let pointsIn = 0, pointsOut = 0;

  for (const f of feats) {
    if (f.geometry?.type !== 'Polygon' && f.geometry?.type !== 'MultiPolygon') continue;
    const status = classify(f.properties?.fill);
    if (!status) continue;
    for (const ring of ringsOf(f.geometry)) {
      if (!Array.isArray(ring) || ring.length < 4) continue;
      const clean = ring.map(([lng, lat]) => [lng, lat]);
      pointsIn += clean.length;
      const simp = simplify(clean, EPSILON);
      pointsOut += simp.length;
      areas.push({ status, name: cleanName(f.properties?.name), ring: simp });
    }
  }

  // largest occupied blobs first so they draw underneath the detail edges
  const order = { occupied: 0, contested: 1, liberated: 2 };
  areas.sort((a, b) => (order[a.status] - order[b.status]) || (b.ring.length - a.ring.length));

  const counts = areas.reduce((m, a) => ((m[a.status] = (m[a.status] || 0) + 1), m), {});
  const payload = {
    theater: 'ukraine',
    source: 'DeepStateMap (deepstatemap.live) — OSINT, community-sourced',
    attribution: 'Control data © DeepStateMap contributors',
    asOf: json.datetime || null,
    generated: new Date().toISOString(),
    counts,
    areas,
  };

  await writeFile(OUT, JSON.stringify(payload));
  console.log(
    `[battlemap] frontline: wrote ${areas.length} areas ` +
    `(${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}) ` +
    `· ${pointsIn}->${pointsOut} pts · as of ${payload.asOf} -> ${OUT}`
  );
}

main().catch((err) => {
  console.error('[battlemap] frontline unavailable:', err.message);
  process.exit(1);
});
