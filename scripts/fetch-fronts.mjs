#!/usr/bin/env node
// Pulls assessed control-of-terrain layers for SECONDARY theaters (Syria,
// Gaza, plus an ISW cross-check overlay for Ukraine) from the public ArcGIS
// org that the Institute for the Study of War (ISW) and the Carter Center
// publish their daily conflict maps on. Writes a compact, multi-theater
// public/data/fronts.json the globe consumes alongside frontline.json
// (which remains the DeepStateMap-sourced Ukraine flagship). Run via `npm run data`.
//
// No API key is required — these are public ArcGIS FeatureServers. Each LAYER
// corresponds to one faction / zone type (control is encoded by *which layer*
// a polygon lives in, not a fill color), so we tag every ring with the
// faction + display color from the config below. Rings are Douglas-Peucker
// simplified to keep the payload light. This is OSINT / assessed data and the
// UI labels it as such, attributing ISW / the Carter Center.

import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT = join(__dirname, '..', 'public', 'data', 'fronts.json');
const ARC = 'https://services5.arcgis.com/SaBe5HMtmnbqSWlu/arcgis/rest/services';

const q = (svc, lid) =>
  `${ARC}/${svc}/FeatureServer/${lid}/query?where=1%3D1&outFields=*&outSR=4326&f=geojson&resultRecordCount=4000`;
const meta = (svc, lid) => `${ARC}/${svc}/FeatureServer/${lid}?f=json`;

// status drives stroke weight + dashing in the UI; faction drives color/label.
const THEATERS = [
  {
    id: 'syria',
    name: 'Syria',
    label: 'Assessed control of terrain',
    source: 'The Carter Center / ISW — Syria Conflict Mapping',
    attribution: 'Assessed control © The Carter Center / Institute for the Study of War',
    focus: { lat: 35.0, lng: 38.6, altitude: 0.52 },
    countries: ['Syria'],
    epsilon: 0.005,
    layers: [
      { svc: 'HTS_led_Interim_Government_MDS_view', lid: 1, faction: 'gov', label: 'Interim Government (HTS-led)', color: '#2ec4b6', status: 'control' },
      { svc: 'Syrian_Democratic_Forces__SDF_MDS_V5_view', lid: 0, faction: 'sdf', label: 'Syrian Democratic Forces (SDF)', color: '#f5c518', status: 'control' },
      { svc: 'Syria_Turkish_backed_Syrian_National_Army_MDS_view', lid: 1, faction: 'sna', label: 'Turkish-backed SNA', color: '#ff8c42', status: 'control' },
      { svc: 'Israel_Defense_Forces_Syria_MDS_view', lid: 1, faction: 'idf', label: 'IDF presence (south)', color: '#46b4ff', status: 'control' },
      { svc: 'HTS_SDF_Contested_Layer_MDS_view', lid: 1, faction: 'contested', label: 'Contested (Govt–SDF)', color: '#c9b8a8', status: 'contested' },
    ],
  },
  {
    id: 'gaza',
    name: 'Gaza',
    label: 'Evacuation orders & humanitarian zones',
    source: 'ISW / AEI Critical Threats Project — Gaza',
    attribution: 'Zones © Institute for the Study of War / AEI Critical Threats Project',
    focus: { lat: 31.42, lng: 34.4, altitude: 0.16 },
    countries: ['Palestine'],
    epsilon: 0.002,
    layers: [
      { svc: 'IDF_EvacZones', lid: 0, faction: 'evac', label: 'IDF evacuation orders', color: '#ff3b3b', status: 'contested' },
      { svc: 'AlMawasi_Humanitarian_Zone', lid: 2337, faction: 'humanitarian', label: 'Al-Mawasi humanitarian zone', color: '#46b4ff', status: 'control' },
    ],
  },
  {
    id: 'ukraine-isw',
    name: 'Ukraine — ISW overlay',
    label: 'ISW assessed control (cross-check)',
    source: 'Institute for the Study of War & AEI Critical Threats Project',
    attribution: 'Assessed control © ISW / AEI Critical Threats Project',
    focus: { lat: 48.3, lng: 36.5, altitude: 0.62 },
    countries: [], // DeepStateMap theater owns the Ukraine/Russia click
    epsilon: 0.01,
    layers: [
      { svc: 'VIEW_RussiaCoTinUkraine_V3', lid: 49, faction: 'isw-control', label: 'ISW: assessed Russian control', color: '#ff5db1', status: 'occupied' },
      { svc: 'AssessedRussianAdvanceInUkraine_V2_view', lid: 0, faction: 'isw-advance', label: 'ISW: Russian gains (recent)', color: '#ffae35', status: 'control' },
    ],
  },
];

// --- Douglas-Peucker on [lng,lat] rings (shared with fetch-frontline.mjs) ---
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

async function fetchJSON(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function buildTheater(t) {
  const areas = [];
  let pointsIn = 0, pointsOut = 0;
  let lastEdit = 0;

  for (const layer of t.layers) {
    try {
      const [g, m] = await Promise.all([
        fetchJSON(q(layer.svc, layer.lid)),
        fetchJSON(meta(layer.svc, layer.lid)).catch(() => ({})),
      ]);
      const led = m?.editingInfo?.lastEditDate;
      if (led && led > lastEdit) lastEdit = led;

      const feats = g.features || [];
      let kept = 0;
      for (const f of feats) {
        for (const ring of ringsOf(f.geometry)) {
          if (!Array.isArray(ring) || ring.length < 4) continue;
          const clean = ring.map(([lng, lat]) => [lng, lat]);
          pointsIn += clean.length;
          const simp = simplify(clean, t.epsilon);
          pointsOut += simp.length;
          areas.push({
            faction: layer.faction,
            label: layer.label,
            color: layer.color,
            status: layer.status,
            name: layer.label,
            ring: simp,
          });
          kept++;
        }
      }
      console.log(`[battlemap] fronts: ${t.id}/${layer.faction} — ${feats.length} feats, ${kept} rings`);
    } catch (err) {
      console.warn(`[battlemap] fronts: ${t.id}/${layer.faction} skipped (${err.message})`);
    }
  }

  // largest rings first so big control blobs draw underneath detail edges
  areas.sort((a, b) => b.ring.length - a.ring.length);

  const counts = areas.reduce((m, a) => ((m[a.faction] = (m[a.faction] || 0) + 1), m), {});
  // legend = one entry per distinct faction present, preserving config order
  const seen = new Set();
  const legend = [];
  for (const layer of t.layers) {
    if (counts[layer.faction] && !seen.has(layer.faction)) {
      seen.add(layer.faction);
      legend.push({ faction: layer.faction, label: layer.label, color: layer.color, status: layer.status, count: counts[layer.faction] });
    }
  }

  return {
    id: t.id,
    name: t.name,
    label: t.label,
    source: t.source,
    attribution: t.attribution,
    focus: t.focus,
    countries: t.countries,
    asOf: lastEdit ? new Date(lastEdit).toISOString() : null,
    counts,
    legend,
    areas,
    _pts: [pointsIn, pointsOut],
  };
}

async function main() {
  console.log('[battlemap] fronts: fetching Syria + Gaza + ISW-Ukraine control layers (ISW / Carter Center ArcGIS)…');
  const theaters = [];
  for (const t of THEATERS) {
    const built = await buildTheater(t);
    if (built.areas.length) theaters.push(built);
    else console.warn(`[battlemap] fronts: ${t.id} produced no areas — dropped`);
  }

  if (!theaters.length) throw new Error('no theaters produced any data');

  const payload = {
    generated: new Date().toISOString(),
    theaters: theaters.map(({ _pts, ...rest }) => rest),
  };
  await writeFile(OUT, JSON.stringify(payload));

  console.log(
    `[battlemap] fronts: wrote ${theaters.length} theaters -> ${OUT}\n` +
    theaters
      .map((t) => `  · ${t.id}: ${t.areas.length} areas (${t._pts[0]}->${t._pts[1]} pts) as of ${t.asOf?.slice(0, 10) || '—'}`)
      .join('\n')
  );
}

main().catch((err) => {
  console.error('[battlemap] fronts unavailable:', err.message);
  process.exit(1);
});
