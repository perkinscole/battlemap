import Globe from 'globe.gl';
import * as THREE from 'three';

const $ = (s) => document.querySelector(s);
const statusEl = $('#status');
const tooltip = $('#tooltip');
const detail = $('#detail');
const detailBody = $('#detail-body');

const setStatus = (txt, isError = false) => {
  statusEl.textContent = txt;
  statusEl.classList.toggle('error', isError);
};

// resolve a public/ asset against Vite's base URL so it works under a
// sub-path deploy (e.g. GitHub Pages at /battlemap/) as well as at root.
const asset = (p) => import.meta.env.BASE_URL + String(p).replace(/^\//, '');

async function loadJSON(path) {
  const res = await fetch(asset(path));
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

// ---------- boot ----------
const globe = Globe()(document.getElementById('globe'))
  .backgroundImageUrl(asset('textures/night-sky.png'))
  .globeImageUrl(asset('textures/earth-dark.jpg'))
  .bumpImageUrl(asset('textures/earth-topology.png'))
  .showAtmosphere(true)
  .atmosphereColor('#2f6fff')
  .atmosphereAltitude(0.18)
  .pointOfView({ lat: 25, lng: 20, altitude: 2.6 }, 0);

// tactical tint: dim the globe material and add a faint emissive rim
const globeMat = globe.globeMaterial();
globeMat.color = new THREE.Color('#14202f');
globeMat.emissive = new THREE.Color('#0a1626');
globeMat.emissiveIntensity = 0.45;
globeMat.shininess = 6;

// gentle auto-rotate until the user grabs the globe
const controls = globe.controls();
controls.autoRotate = true;
controls.autoRotateSpeed = 0.35;
controls.minDistance = 130;
controls.maxDistance = 600;
controls.addEventListener('start', () => { controls.autoRotate = false; });

window.addEventListener('resize', () => {
  globe.width(window.innerWidth).height(window.innerHeight);
});
globe.width(window.innerWidth).height(window.innerHeight);

// ---------- tooltip helpers ----------
function showTooltip(html, evt) {
  tooltip.innerHTML = html;
  tooltip.classList.add('show');
  tooltip.setAttribute('aria-hidden', 'false');
  moveTooltip(evt);
}
function moveTooltip(evt) {
  if (!evt) return;
  const pad = 16;
  const w = tooltip.offsetWidth || 320;
  const h = tooltip.offsetHeight || 120;
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  if (x + w > window.innerWidth - 8) x = evt.clientX - w - pad;
  if (y + h > window.innerHeight - 8) y = evt.clientY - h - pad;
  tooltip.style.left = `${Math.max(8, x)}px`;
  tooltip.style.top = `${Math.max(8, y)}px`;
}
function hideTooltip() {
  tooltip.classList.remove('show');
  tooltip.setAttribute('aria-hidden', 'true');
}
window.addEventListener('mousemove', (e) => {
  if (tooltip.classList.contains('show')) moveTooltip(e);
});

// ---------- detail drawer ----------
function openDetail(html) {
  detailBody.innerHTML = html;
  detail.classList.add('show');
  detail.setAttribute('aria-hidden', 'false');
}
function closeDetail() {
  detail.classList.remove('show');
  detail.setAttribute('aria-hidden', 'true');
}
$('#detail-close').addEventListener('click', closeDetail);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });

const esc = (s = '') => String(s).replace(/[&<>"]/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
));
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
function flyTo(d) {
  controls.autoRotate = false;
  globe.pointOfView({ lat: d.lat, lng: d.lng, altitude: 1.4 }, 900);
}

// ---------- intensity color ramp (yellow -> red) ----------
function battleColor(w) {
  const c = new THREE.Color();
  c.setHSL(0.13 - 0.13 * w, 1, 0.55 - 0.1 * w); // 0 -> amber, 1 -> red
  return `#${c.getHexString()}`;
}

// ======================================================
//  LOAD DATA + WIRE LAYERS
// ======================================================
const layerState = {
  battles: true, groups: true, spheres: true, manufacturers: true, bases: true, space: true,
  th_ukraine: true, th_syria: true, th_gaza: true, 'th_ukraine-isw': false,
};
let battles = [], groups = [], blocs = { blocs: {}, countries: {} };
let militaries = {}, manufacturers = [], bases = [], launchSites = [], spacePowers = {}, arsenal = [];
let frontline = { areas: [], asOf: null }, fronts = { theaters: [] };
let theaters = [], frontPaths = [];
let polyFeaturesAll = [];

(async function init() {
  try {
    setStatus('LOADING FEEDS…');
    const [b, g, bl, countries, mil, mfr, bs, sp, ars, fl, fr] = await Promise.all([
      loadJSON('/data/battles.json').catch(() => ({ events: [], generated: null })),
      loadJSON('/data/groups.json'),
      loadJSON('/data/blocs.json'),
      loadJSON('/data/countries.geojson'),
      loadJSON('/data/militaries.json').catch(() => ({ countries: {} })),
      loadJSON('/data/manufacturers.json').catch(() => ({ manufacturers: [] })),
      loadJSON('/data/bases.json').catch(() => ({ bases: [] })),
      loadJSON('/data/space.json').catch(() => ({ powers: {}, launch_sites: [] })),
      loadJSON('/data/arsenal.json').catch(() => ({ systems: [] })),
      loadJSON('/data/frontline.json').catch(() => ({ areas: [], asOf: null })),
      loadJSON('/data/fronts.json').catch(() => ({ theaters: [] })),
    ]);

    battles = b.events || [];
    groups = g.groups || [];
    blocs = bl;
    militaries = mil.countries || {};
    manufacturers = mfr.manufacturers || [];
    bases = bs.bases || [];
    spacePowers = sp.powers || {};
    launchSites = sp.launch_sites || [];
    arsenal = ars.systems || [];
    frontline = fl;
    fronts = fr || { theaters: [] };
    theaters = buildTheaters();

    groups.forEach((d) => { d._kind = 'group'; });
    manufacturers.forEach((d) => { d._kind = 'mfr'; });
    bases.forEach((d) => { d._kind = 'base'; });
    launchSites.forEach((d) => { d._kind = 'launch'; });

    // ---- SPHERES OF INFLUENCE (country polygons) ----
    const blocOf = (feat) => blocs.countries[feat.properties.ADMIN] || null;
    const blocColor = (id) => (blocs.blocs[id] ? blocs.blocs[id].color : '#8a93a6');
    polyFeaturesAll = countries.features.filter((f) => f.properties.ADMIN !== 'Antarctica');

    globe
      .polygonsData(layerState.spheres ? polyFeaturesAll : [])
      .polygonAltitude(0.01)
      .polygonCapColor((f) => {
        const id = blocOf(f);
        return id ? hexA(blocColor(id), 0.32) : 'rgba(120,130,150,0.05)';
      })
      .polygonSideColor((f) => {
        const id = blocOf(f);
        return id ? hexA(blocColor(id), 0.15) : 'rgba(120,130,150,0.04)';
      })
      .polygonStrokeColor((f) => {
        const id = blocOf(f);
        return id ? hexA(blocColor(id), 0.85) : 'rgba(120,130,150,0.25)';
      })
      .onPolygonHover((f) => {
        if (!f) { if (hoverKind === 'poly') { hideTooltip(); hoverKind = null; } return; }
        hoverKind = 'poly';
        const id = blocOf(f);
        const bloc = id ? blocs.blocs[id] : null;
        showTooltip(`
          <div class="tt-kicker" style="color:${bloc ? bloc.color : '#8a93a6'}">SPHERE OF INFLUENCE</div>
          <div class="tt-title">${esc(f.properties.ADMIN)}</div>
          <div class="tt-meta">${bloc ? esc(bloc.label) : 'Contested / Non-aligned'}</div>
          <div class="tt-cta">CLICK TO LEARN MORE</div>`, lastEvt);
      })
      .onPolygonClick((f) => {
        const name = f.properties.ADMIN;
        const th = theaters.find((t) => (t.countries || []).includes(name) && t.areas.length);
        if (th) {
          focusTheater(th);
          openDetail(buildTheaterDossier(th));
        } else {
          openDetail(buildCountryDossier(f));
        }
      });

    // ---- BATTLES (points + pulsing rings on the hottest) ----
    refreshBattles();
    globe
      .pointLat('lat').pointLng('lng')
      .pointColor((d) => battleColor(d.weight))
      .pointAltitude((d) => 0.02 + d.weight * 0.32)
      .pointRadius((d) => 0.18 + d.weight * 0.55)
      .pointResolution(8)
      .pointsMerge(false)
      .onPointHover((d) => {
        if (!d) { if (hoverKind === 'point') { hideTooltip(); hoverKind = null; } return; }
        hoverKind = 'point';
        document.getElementById('globe').style.cursor = 'pointer';
        const isAcled = d.feed === 'acled';
        const kicker = isAcled ? 'ARMED CONFLICT EVENT' : 'LIVE CONFLICT EVENT';
        const meta = isAcled
          ? `${esc(d.place)}<br>${d.fatalities > 0 ? `<b style="color:${battleColor(d.weight)}">${d.fatalities} killed</b> · ` : ''}${esc(d.category || '')}`
          : `${esc(d.place)}<br>${d.reports} reports · intensity ${d.intensity}`;
        showTooltip(`
          <div class="tt-kicker" style="color:${battleColor(d.weight)}">${kicker}</div>
          <div class="tt-title">${esc(d.type)}</div>
          <div class="tt-meta">${meta}</div>
          ${isAcled && d.actors ? `<div class="tt-meta" style="margin-top:6px;opacity:.85">${esc(d.actors)}</div>` : ''}
          <div class="tt-bar"><i style="width:${Math.round(d.weight * 100)}%;background:${battleColor(d.weight)}"></i></div>
          <div class="tt-cta">CLICK FOR ${isAcled ? 'DETAILS' : 'SOURCES'}</div>`, lastEvt);
      })
      .onPointClick((d) => {
        flyTo(d);
        openDetail(d.feed === 'acled' ? buildAcledDetail(d) : buildGdeltDetail(d, b.windowHours || 24));
      });

    // pulsing rings for the top battles
    globe
      .ringColor((d) => (t) => `rgba(255,${Math.round(80 - 60 * t)},${Math.round(60 - 60 * t)},${1 - t})`)
      .ringMaxRadius((d) => 2 + d.weight * 4)
      .ringPropagationSpeed(1.4)
      .ringRepeatPeriod((d) => 900 - d.weight * 400);

    // ---- FRONT LINES (multi-theater control-area outlines via paths) ----
    buildFrontPaths();
    globe
      .pathPoints('pts')
      .pathPointLat((p) => p[0])
      .pathPointLng((p) => p[1])
      .pathPointAlt(0.012)
      .pathColor((d) => d.color)
      .pathStroke((d) => d.stroke)
      .pathDashLength((d) => (d.dashed ? 0.4 : 1))
      .pathDashGap((d) => (d.dashed ? 0.2 : 0))
      .pathTransitionDuration(0)
      .onPathHover((d) => {
        if (!d) { if (hoverKind === 'front') { hideTooltip(); hoverKind = null; } return; }
        hoverKind = 'front';
        showTooltip(`
          <div class="tt-kicker" style="color:${d.color}">${esc(d.label)}</div>
          <div class="tt-title">${esc(d.theaterName)}</div>
          <div class="tt-meta">${esc(d.name && d.name !== d.label ? d.name + ' · ' : '')}as of ${esc(fmtAsOf(d.asOf))}</div>
          <div class="tt-cta">CLICK THE COUNTRY FOR THE FULL PICTURE</div>`, lastEvt);
      });
    updateFrontline();

    // ---- HTML MARKERS (groups, manufacturers, bases, launch sites) ----
    globe
      .htmlLat('lat').htmlLng('lng').htmlAltitude(0.04)
      .htmlElement((d) => {
        if (d._kind === 'mfr') return makeMfrMarker(d);
        if (d._kind === 'base') return makeBaseMarker(d);
        if (d._kind === 'launch') return makeLaunchMarker(d);
        return makeGroupMarker(d);
      });
    updateHtmlMarkers();

    // counts + meta
    $('#count-battles').textContent = battles.length;
    $('#count-groups').textContent = groups.length;
    $('#count-spheres').textContent = Object.keys(blocs.countries).length;
    $('#count-manufacturers').textContent = manufacturers.length;
    $('#count-bases').textContent = bases.length;
    $('#count-space').textContent = launchSites.length;
    const thById = (id) => theaters.find((t) => t.id === id);
    $('#count-ukraine').textContent = thById('ukraine')?.areas.length || '—';
    if ($('#count-syria')) $('#count-syria').textContent = thById('syria')?.areas.length || '—';
    if ($('#count-gaza')) $('#count-gaza').textContent = thById('gaza')?.areas.length || '—';
    if ($('#count-ukraine-isw')) $('#count-ukraine-isw').textContent = thById('ukraine-isw')?.areas.length || '—';
    const when = b.generated ? new Date(b.generated) : null;
    $('#data-age').textContent = when
      ? `BATTLE FEED: ${when.toUTCString().replace('GMT', 'UTC')}`
      : 'BATTLE FEED: run `npm run data`';
    setStatus(`ONLINE · ${battles.length} EVENTS`);
  } catch (err) {
    console.error(err);
    setStatus('FEED ERROR — see console', true);
  }
})();

// transparency helper: hex -> rgba string
function hexA(hex, a) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function refreshBattles() {
  globe.pointsData(layerState.battles ? battles : []);
  // rings only on the strongest events to avoid clutter
  const hot = layerState.battles ? battles.filter((d) => d.weight > 0.45).slice(0, 25) : [];
  globe.ringsData(hot).ringLat('lat').ringLng('lng');
}

// ---------- active fronts (multi-theater control-area outlines) ----------
// DeepStateMap's Ukraine feed (frontline.json) classifies by control STATUS;
// the ArcGIS theaters (fronts.json) classify by FACTION. We normalise both into
// one theater model: { id, name, label, source, attribution, focus, countries,
// asOf, legend:[{faction,label,color,status,count}], areas:[{faction,label,color,status,name,ring}] }.

const DEEPSTATE_FACTIONS = {
  occupied: { label: 'Russian-occupied', color: '#ff3b3b' },
  contested: { label: 'Contested / unknown', color: '#c9b8a8' },
  liberated: { label: 'Liberated by Ukraine', color: '#3ddc84' },
};
const THEATER_SUMMARY = {
  ukraine: 'Red outlines trace the boundary of Russian-occupied territory — its western edge is the active front. Contested sectors are dashed. Source: DeepStateMap (community OSINT).',
  syria: 'Post-Assad Syria is partitioned between the HTS-led interim government (teal), the Kurdish-led SDF in the northeast (gold), Turkish-backed factions (orange) and an Israeli buffer in the south (blue). Govt–SDF contested zones are dashed.',
  gaza: 'Red dashed areas are cumulative IDF evacuation orders; blue is the Al-Mawasi designated humanitarian zone. Zones overlap and shift frequently — this is displacement geography, not a front line.',
  'ukraine-isw': 'A second-opinion overlay: ISW’s independently assessed Russian control (pink, dashed) and recently assessed gains (amber), for cross-checking the DeepStateMap front. Off by default.',
};

function deepStateTheater(fl) {
  const counts = fl.counts || {};
  const order = ['occupied', 'contested', 'liberated'];
  return {
    id: 'ukraine',
    name: 'Ukraine — Russian Invasion',
    label: 'Front line / control of terrain',
    source: fl.source || 'DeepStateMap (deepstatemap.live) — OSINT, community-sourced',
    attribution: fl.attribution || 'Control data © DeepStateMap contributors',
    focus: { lat: 48.3, lng: 36.5, altitude: 0.62 },
    countries: ['Ukraine', 'Russia'],
    asOf: fl.asOf || null,
    primary: true,
    legend: order.filter((s) => counts[s]).map((s) => ({
      faction: s, label: DEEPSTATE_FACTIONS[s].label, color: DEEPSTATE_FACTIONS[s].color, status: s, count: counts[s],
    })),
    areas: (fl.areas || []).map((a) => ({
      faction: a.status,
      label: DEEPSTATE_FACTIONS[a.status]?.label || a.status,
      color: DEEPSTATE_FACTIONS[a.status]?.color || '#ffffff',
      status: a.status,
      name: a.name,
      ring: a.ring,
    })),
  };
}

function buildTheaters() {
  const list = [];
  if ((frontline.areas || []).length) list.push(deepStateTheater(frontline));
  for (const t of fronts.theaters || []) list.push(t);
  return list;
}

// flatten every theater's areas into globe paths (built once; visibility filtered on toggle)
function buildFrontPaths() {
  frontPaths = [];
  for (const th of theaters) {
    for (const a of th.areas) {
      if (!a.ring || a.ring.length < 2) continue;
      const dashed = a.status === 'contested' || th.id === 'ukraine-isw';
      const stroke = a.status === 'occupied' ? 2.2 : a.status === 'control' ? 1.6 : 1.3;
      frontPaths.push({
        theaterId: th.id,
        theaterName: th.name,
        asOf: th.asOf,
        faction: a.faction,
        label: a.label,
        color: a.color,
        status: a.status,
        name: a.name,
        dashed,
        stroke,
        // path points want [lat, lng]; feeds store rings as [lng, lat]
        pts: a.ring.map(([lng, lat]) => [lat, lng]),
      });
    }
  }
}

function updateFrontline() {
  globe.pathsData(frontPaths.filter((p) => layerState['th_' + p.theaterId]));
}

function focusTheater(th) {
  controls.autoRotate = false;
  globe.pointOfView(th.focus || { lat: 30, lng: 35, altitude: 0.6 }, 1100);
}

// DeepStateMap stamps a localized "01.06 o 21:55" string; ArcGIS gives ISO.
function fmtAsOf(s) {
  if (!s) return '—';
  const d = new Date(s);
  if (!Number.isNaN(d.getTime()) && /^\d{4}-\d{2}-\d{2}/.test(String(s))) {
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }
  return String(s);
}

function shortLabel(l) {
  const m = String(l).match(/\(([^)]+)\)/);
  if (m) return m[1];
  return String(l).split(/[/—–]/)[0].trim().split(/\s+/).slice(0, 2).join(' ');
}

function buildTheaterDossier(th) {
  const stats = (th.legend || []).map((l) => `
    <div class="stat"><div class="stat-n" style="color:${l.color}">${esc(l.count ?? '—')}</div><div class="stat-l">${esc(shortLabel(l.label))}</div></div>`).join('');
  const chips = (th.legend || []).map((l) => `
    <span class="chip" style="border-color:${hexA(l.color, 0.6)}"><span style="color:${l.color}">●</span> ${esc(l.label)}</span>`).join('');
  const kColor = th.legend?.[0]?.color || '#ff3b3b';
  return `
    <div class="d-kicker" style="color:${kColor}">ACTIVE FRONT · ${th.primary ? 'LIVE OSINT' : 'OSINT / ASSESSED'}</div>
    <div class="d-title">${esc(th.name)}</div>
    <div class="d-row"><span class="k">Theater</span><span class="v">${esc(th.label)}</span></div>
    <div class="d-row"><span class="k">As of</span><span class="v">${esc(fmtAsOf(th.asOf))}</span></div>
    <div class="stat-grid">${stats}</div>
    <div class="chips">${chips}</div>
    <div class="d-summary">${esc(THEATER_SUMMARY[th.id] || '')}</div>
    <div class="panel-foot" style="margin-top:18px">${esc(th.source)}. OSINT / assessed and approximate — not an official order of battle. Updated via <code>npm run data</code>.</div>`;
}

function makeGroupMarker(d) {
  const el = document.createElement('div');
  el.style.cssText = 'width:16px;height:16px;cursor:pointer;pointer-events:auto;';
  el.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16"
      style="filter:drop-shadow(0 0 6px #ffae35);transition:transform .15s">
      <path d="M12 2 L22 20 L2 20 Z" fill="rgba(255,174,53,0.18)"
        stroke="#ffae35" stroke-width="1.6" stroke-linejoin="round"/>
      <circle cx="12" cy="16" r="1.4" fill="#ffae35"/>
      <rect x="11.1" y="8.5" width="1.8" height="5.4" rx="0.9" fill="#ffae35"/>
    </svg>`;
  el.addEventListener('mouseenter', () => {
    el.firstElementChild.style.transform = 'scale(1.35)';
    hoverKind = 'group';
    showTooltip(`
      <div class="tt-kicker" style="color:#ffae35">DANGEROUS GROUP</div>
      <div class="tt-title">${esc(d.name)}</div>
      <div class="tt-meta">${esc(d.type)}<br>${esc(d.region)}</div>
      <div class="tt-cta">CLICK FOR DOSSIER</div>`, lastEvt);
  });
  el.addEventListener('mouseleave', () => {
    el.firstElementChild.style.transform = 'scale(1)';
    if (hoverKind === 'group') { hideTooltip(); hoverKind = null; }
  });
  el.addEventListener('click', () => {
    flyTo(d);
    openDetail(`
      <div class="d-kicker" style="color:#ffae35">DANGEROUS GROUP · DOSSIER</div>
      <div class="d-title">${esc(d.name)}</div>
      <div class="d-row"><span class="k">Type</span><span class="v">${esc(d.type)}</span></div>
      <div class="d-row"><span class="k">Region</span><span class="v">${esc(d.region)}</span></div>
      <div class="d-row"><span class="k">Founded</span><span class="v">${esc(d.founded)}</span></div>
      <div class="d-row"><span class="k">Status</span><span class="v">${esc(d.status)}</span></div>
      <div class="d-row"><span class="k">Designations</span><span class="v">${esc(d.designations)}</span></div>
      <div class="d-summary">${esc(d.summary)}</div>
      <div class="panel-foot" style="margin-top:18px">Compiled from publicly available reporting. Coordinates mark a primary area of operations, not an exact location.</div>`);
  });
  return el;
}

// ======================================================
//  ARMS-RACE LAYERS
// ======================================================
const MFR = '#ff5db1', BASE = '#4fd08a', SPACE = '#b388ff';

function updateHtmlMarkers() {
  const items = [];
  if (layerState.groups) items.push(...groups);
  if (layerState.manufacturers) items.push(...manufacturers);
  if (layerState.bases) items.push(...bases);
  if (layerState.space) items.push(...launchSites);
  globe.htmlElementsData(items);
}

const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
const fmtB = (n) => (n == null ? '—' : `$${Number(n).toLocaleString('en-US')}B`);

// generic glyph marker factory
function makeGlyph(color, svgInner, size = 15) {
  const el = document.createElement('div');
  el.style.cssText = `width:${size}px;height:${size}px;cursor:pointer;pointer-events:auto;`;
  el.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}"
      style="filter:drop-shadow(0 0 5px ${color});transition:transform .15s">${svgInner}</svg>`;
  return el;
}

function makeMfrMarker(d) {
  const el = makeGlyph(MFR, `<rect x="3" y="3" width="18" height="18" rx="3"
      fill="${hexA(MFR,0.16)}" stroke="${MFR}" stroke-width="1.6"/>
    <path d="M7 16 L7 11 L10 13 L10 9 L13 11 L13 8 L17 8 L17 16 Z" fill="${MFR}"/>`);
  el.addEventListener('mouseenter', () => {
    el.firstElementChild.style.transform = 'scale(1.3)';
    hoverKind = 'mfr';
    showTooltip(`
      <div class="tt-kicker" style="color:${MFR}">ARMS MANUFACTURER</div>
      <div class="tt-title">${esc(d.name)}</div>
      <div class="tt-meta">${esc(d.specialty)}<br>${esc(d.hq)} · ${fmtB(d.arms_revenue_usd_b)} arms revenue</div>
      <div class="tt-cta">CLICK FOR PROFILE</div>`, lastEvt);
  });
  el.addEventListener('mouseleave', () => {
    el.firstElementChild.style.transform = 'scale(1)';
    if (hoverKind === 'mfr') { hideTooltip(); hoverKind = null; }
  });
  el.addEventListener('click', () => {
    flyTo(d);
    openDetail(`
      <div class="d-kicker" style="color:${MFR}">ARMS MANUFACTURER</div>
      <div class="d-title">${esc(d.name)}</div>
      <div class="d-row"><span class="k">HQ</span><span class="v">${esc(d.hq)}</span></div>
      <div class="d-row"><span class="k">Nation</span><span class="v">${esc(d.country)}</span></div>
      <div class="d-row"><span class="k">Specialty</span><span class="v">${esc(d.specialty)}</span></div>
      <div class="d-row"><span class="k">Arms revenue</span><span class="v" style="color:${MFR}">${fmtB(d.arms_revenue_usd_b)} / yr</span></div>
      <div class="d-kicker" style="margin-top:18px">KEY PRODUCTS</div>
      <div class="chips">${(d.products || []).map((p) => `<span class="chip">${esc(p)}</span>`).join('')}</div>
      <div class="panel-foot" style="margin-top:18px">Arms-revenue figures are approximate (SIPRI Top 100 / company reports).</div>`);
  });
  return el;
}

function makeBaseMarker(d) {
  const el = makeGlyph(BASE, `<path d="M12 2 L20 5 V11 C20 16 16.5 20 12 22 C7.5 20 4 16 4 11 V5 Z"
      fill="${hexA(BASE,0.16)}" stroke="${BASE}" stroke-width="1.6" stroke-linejoin="round"/>
    <path d="M9.5 12 l1.8 1.8 L15 9.5" fill="none" stroke="${BASE}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`);
  el.addEventListener('mouseenter', () => {
    el.firstElementChild.style.transform = 'scale(1.3)';
    hoverKind = 'base';
    showTooltip(`
      <div class="tt-kicker" style="color:${BASE}">MILITARY BASE</div>
      <div class="tt-title">${esc(d.name)}</div>
      <div class="tt-meta">${esc(d.operator)} · ${esc(d.type)}<br>Host: ${esc(d.host)}</div>
      <div class="tt-cta">CLICK FOR DETAILS</div>`, lastEvt);
  });
  el.addEventListener('mouseleave', () => {
    el.firstElementChild.style.transform = 'scale(1)';
    if (hoverKind === 'base') { hideTooltip(); hoverKind = null; }
  });
  el.addEventListener('click', () => {
    flyTo(d);
    openDetail(`
      <div class="d-kicker" style="color:${BASE}">MILITARY BASE</div>
      <div class="d-title">${esc(d.name)}</div>
      <div class="d-row"><span class="k">Operator</span><span class="v" style="color:${BASE}">${esc(d.operator)}</span></div>
      <div class="d-row"><span class="k">Host</span><span class="v">${esc(d.host)}</span></div>
      <div class="d-row"><span class="k">Type</span><span class="v">${esc(d.type)}</span></div>
      <div class="d-summary">${esc(d.note)}</div>
      <div class="panel-foot" style="margin-top:18px">Selected major/overseas installations from public reporting. Coordinates approximate.</div>`);
  });
  return el;
}

function makeLaunchMarker(d) {
  const el = makeGlyph(SPACE, `<path d="M12 2 C15 5 16 9 16 12 L8 12 C8 9 9 5 12 2 Z"
      fill="${hexA(SPACE,0.18)}" stroke="${SPACE}" stroke-width="1.5" stroke-linejoin="round"/>
    <circle cx="12" cy="8.5" r="1.4" fill="${SPACE}"/>
    <path d="M8 12 L6 16 L9 14 M16 12 L18 16 L15 14" fill="none" stroke="${SPACE}" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M11 16 q1 3 1 5 q0-2 1-5" fill="${SPACE}"/>`);
  el.addEventListener('mouseenter', () => {
    el.firstElementChild.style.transform = 'scale(1.3)';
    hoverKind = 'launch';
    showTooltip(`
      <div class="tt-kicker" style="color:${SPACE}">SPACEPORT</div>
      <div class="tt-title">${esc(d.name)}</div>
      <div class="tt-meta">${esc(d.country)}</div>
      <div class="tt-cta">CLICK FOR DETAILS</div>`, lastEvt);
  });
  el.addEventListener('mouseleave', () => {
    el.firstElementChild.style.transform = 'scale(1)';
    if (hoverKind === 'launch') { hideTooltip(); hoverKind = null; }
  });
  el.addEventListener('click', () => {
    flyTo(d);
    openDetail(`
      <div class="d-kicker" style="color:${SPACE}">SPACEPORT</div>
      <div class="d-title">${esc(d.name)}</div>
      <div class="d-row"><span class="k">Nation</span><span class="v" style="color:${SPACE}">${esc(d.country)}</span></div>
      <div class="d-summary">${esc(d.note)}</div>
      <div class="panel-foot" style="margin-top:18px">Launch-site coordinates are approximate, from public sources.</div>`);
  });
  return el;
}

// ---------- country military dossier ----------
function buildCountryDossier(f) {
  const country = f.properties.ADMIN;
  const id = blocs.countries[country] || null;
  const bloc = id ? blocs.blocs[id] : blocs.blocs.nonaligned;
  const m = militaries[country];
  const mfrs = manufacturers.filter((x) => x.country === country);
  const sys = arsenal.filter((x) => (x.operators || []).includes(country) || x.origin === country)
    .sort((a, b) => (a.origin === country ? -1 : 0) - (b.origin === country ? -1 : 0))
    .slice(0, 8);
  const space = spacePowers[country];

  let html = `
    <div class="d-kicker" style="color:${bloc.color}">MILITARY DOSSIER</div>
    <div class="d-title">${esc(country)}</div>
    <div class="d-row"><span class="k">Alignment</span><span class="v" style="color:${bloc.color}">${esc(bloc.label)}</span></div>
    <div class="d-row"><span class="k">Region</span><span class="v">${esc(f.properties.CONTINENT || '—')}</span></div>`;

  if (m) {
    const maxBranch = Math.max(...m.branches.map((br) => br.personnel), 1);
    html += `
      <div class="d-row"><span class="k">Defense budget</span><span class="v">${fmtB(m.budget_usd_b)} / yr</span></div>
      <div class="d-row"><span class="k">Active</span><span class="v">${fmt(m.active)} personnel</span></div>
      <div class="d-row"><span class="k">Reserve</span><span class="v">${fmt(m.reserve)}</span></div>
      ${m.paramilitary ? `<div class="d-row"><span class="k">Paramilitary</span><span class="v">${fmt(m.paramilitary)}</span></div>` : ''}
      <div class="d-row"><span class="k">Nuclear</span><span class="v">${esc(m.nuclear)}</span></div>
      <div class="d-summary">${esc(m.summary)}</div>

      <div class="d-kicker" style="color:${bloc.color}">FORCE STRUCTURE</div>
      <div class="branches">
        ${m.branches.map((br) => `
          <div class="branch">
            <div class="branch-head"><span class="branch-name">${esc(br.name)}</span><span class="branch-num">${fmt(br.personnel)}</span></div>
            <div class="branch-bar"><i style="width:${Math.max(4, Math.round((br.personnel / maxBranch) * 100))}%;background:${bloc.color}"></i></div>
            <div class="branch-note">${esc(br.note)}</div>
          </div>`).join('')}
      </div>

      <div class="d-kicker" style="color:${bloc.color}">HEADLINE ARSENAL</div>
      <div class="stat-grid">
        <div class="stat"><div class="stat-n">${fmt(m.arsenal.tanks)}</div><div class="stat-l">Tanks</div></div>
        <div class="stat"><div class="stat-n">${fmt(m.arsenal.combat_aircraft)}</div><div class="stat-l">Combat aircraft</div></div>
        <div class="stat"><div class="stat-n">${fmt(m.arsenal.naval)}</div><div class="stat-l">Naval vessels</div></div>
        <div class="stat"><div class="stat-n">${fmt(m.arsenal.submarines)}</div><div class="stat-l">Submarines</div></div>
        <div class="stat"><div class="stat-n">${fmt(m.arsenal.carriers)}</div><div class="stat-l">Carriers</div></div>
      </div>`;
  } else {
    html += `<div class="d-summary">No detailed force-structure dossier for this country yet. The arms-race tracker currently covers the world's ~40 largest militaries in depth.</div>`;
  }

  if (mfrs.length) {
    html += `
      <div class="d-kicker" style="color:${MFR}">DEFENSE INDUSTRY</div>
      <div class="chips">${mfrs.map((x) => `<span class="chip" style="border-color:${hexA(MFR,0.5)}">${esc(x.name)}</span>`).join('')}</div>`;
  }

  if (space) {
    html += `
      <div class="d-kicker" style="color:${SPACE}">SPACE CAPABILITY</div>
      <div class="d-row"><span class="k">Agency</span><span class="v">${esc(space.agency)}</span></div>
      <div class="d-row"><span class="k">Mil. branch</span><span class="v">${esc(space.military_branch)}</span></div>
      <div class="d-row"><span class="k">Satellites</span><span class="v" style="color:${SPACE}">~${fmt(space.satellites)} active</span></div>
      <div class="d-summary" style="margin-top:10px">${esc(space.summary)}</div>
      <div class="chips">${(space.capabilities || []).map((c) => `<span class="chip" style="border-color:${hexA(SPACE,0.5)}">${esc(c)}</span>`).join('')}</div>`;
  }

  if (sys.length) {
    html += `
      <div class="d-kicker" style="color:${bloc.color}">ARSENAL HIGHLIGHTS</div>
      <div class="ars-list">
        ${sys.map((w) => {
          const role = w.role.toLowerCase().includes(w.category.toLowerCase()) ? w.role : `${w.category} · ${w.role}`;
          const stats = Object.entries(w.stats || {}).map(([k, v]) => `<span><b>${esc(k)}</b> ${esc(v)}</span>`).join('');
          return `
          <div class="ars-card">
            <img class="ars-img" src="${esc(w.img)}" alt="${esc(w.name)}" loading="lazy"
                 onerror="this.closest('.ars-card').classList.add('no-img')" />
            <div class="ars-info">
              <div class="ars-name">${esc(w.name)}${w.origin === country ? ' <span class="ars-flag">DOMESTIC</span>' : ''}</div>
              <div class="ars-role">${esc(role)}</div>
              ${stats ? `<div class="ars-stats">${stats}</div>` : ''}
              <div class="ars-desc">${esc(w.description)}</div>
            </div>
          </div>`;
        }).join('')}
      </div>`;
  }

  html += `<div class="panel-foot" style="margin-top:18px">Figures are approximate, compiled from public open sources (IISS, SIPRI, Global Firepower, UCS) ~2024-2025. Imagery via Wikimedia Commons. For visualization only.</div>`;
  return html;
}

// ---------- conflict-event detail (two feed shapes) ----------
function buildGdeltDetail(d, windowHours) {
  return `
    <div class="d-kicker" style="color:${battleColor(d.weight)}">LIVE CONFLICT EVENT</div>
    <div class="d-title">${esc(d.type)}</div>
    <div class="d-row"><span class="k">Location</span><span class="v">${esc(d.place)}</span></div>
    <div class="d-row"><span class="k">Intensity</span><span class="v">${d.intensity} (Goldstein ${d.goldstein})</span></div>
    <div class="d-row"><span class="k">Reports</span><span class="v">${d.reports} articles</span></div>
    <div class="d-summary">Aggregated from global news coverage in the last ${windowHours}h. Intensity blends reporting volume with how conflictual the event is on the CAMEO/Goldstein scale.</div>
    <div class="d-sources">
      <div class="d-kicker">SOURCE COVERAGE</div>
      ${(d.sources || []).length
        ? d.sources.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(hostOf(u))}</a>`).join('')
        : '<div class="tt-meta">No direct source links.</div>'}
    </div>`;
}

function buildAcledDetail(d) {
  const color = battleColor(d.weight);
  return `
    <div class="d-kicker" style="color:${color}">ARMED CONFLICT EVENT</div>
    <div class="d-title">${esc(d.type)}</div>
    ${d.fatalities > 0
      ? `<div class="stat-grid"><div class="stat"><div class="stat-n" style="color:${color}">${fmt(d.fatalities)}</div><div class="stat-l">Reported fatalities</div></div></div>`
      : '<div class="d-row"><span class="k">Fatalities</span><span class="v">None reported</span></div>'}
    <div class="d-row"><span class="k">Location</span><span class="v">${esc(d.place)}</span></div>
    ${d.category ? `<div class="d-row"><span class="k">Event type</span><span class="v">${esc(d.category)}</span></div>` : ''}
    ${d.actors ? `<div class="d-row"><span class="k">Actors</span><span class="v">${esc(d.actors)}</span></div>` : ''}
    ${d.date ? `<div class="d-row"><span class="k">Date</span><span class="v">${esc(d.date)}</span></div>` : ''}
    ${d.notes ? `<div class="d-summary">${esc(d.notes)}</div>` : ''}
    <div class="d-sources">
      <div class="d-kicker">SOURCE</div>
      ${(d.sources || []).length
        ? d.sources.map((s) => `<span class="chip">${esc(s)}</span>`).join('')
        : '<div class="tt-meta">ACLED-coded event.</div>'}
    </div>
    <div class="panel-foot" style="margin-top:18px">Source: ACLED (Armed Conflict Location &amp; Event Data). Fatalities are conservative reported estimates, not confirmed counts.</div>`;
}

// ---------- shared hover bookkeeping ----------
let hoverKind = null;
let lastEvt = null;
window.addEventListener('mousemove', (e) => { lastEvt = e; }, true);

// ---------- collapse / expand the LAYERS panel ----------
(() => {
  const panel = document.getElementById('layers');
  const btn = document.getElementById('layers-toggle');
  if (!panel || !btn) return;
  btn.addEventListener('click', () => {
    const collapsed = panel.classList.toggle('collapsed');
    btn.setAttribute('aria-expanded', String(!collapsed));
  });
})();

// ---------- layer toggles ----------
document.querySelectorAll('.layer-toggle').forEach((label) => {
  const layer = label.dataset.layer;
  const input = label.querySelector('input');
  input.addEventListener('change', () => {
    layerState[layer] = input.checked;
    if (layer === 'battles') refreshBattles();
    if (layer === 'spheres') globe.polygonsData(input.checked ? polyFeaturesAll : []);
    if (layer === 'groups' || layer === 'manufacturers' || layer === 'bases' || layer === 'space') updateHtmlMarkers();
    if (layer.startsWith('th_')) updateFrontline();
  });
});
