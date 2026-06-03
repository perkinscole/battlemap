#!/usr/bin/env node
// Pulls recent geocoded conflict events from the GDELT 2.0 Event feed
// (free, no API key, refreshed every 15 minutes) and writes a compact
// battles.json the globe consumes. Run via `npm run data`.
//
// Quality controls:
//   - SOURCE ALLOWLIST: only keep events reported by reputable international
//     outlets / wire services / institutions. This also strips the local US
//     TV affiliates and tabloids that cause "Washington / London" false
//     hotspots (their stories get geocoded to a city even when there's no
//     actual fighting there).
//   - LOCATION DENYLIST: drop diplomacy/reporting hubs that aren't warzones.
//   - Cluster-aware actors: pick the most common actor pairing per location,
//     not whatever row happened to land first.
//
// GDELT Event export schema (tab-separated, 61 cols, 0-indexed):
//   6  Actor1Name      16 Actor2Name      28 EventRootCode
//   29 QuadClass       30 GoldsteinScale  31 NumMentions
//   33 NumArticles     34 AvgTone         52 ActionGeo_FullName
//   53 ActionGeo_CountryCode  56 Lat  57 Long  59 DATEADDED  60 SOURCEURL

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT = join(__dirname, '..', 'public', 'data', 'battles.json');

const HOURS = Number(process.env.HOURS || 24);
const MAX_OUT = Number(process.env.MAX_OUT || 400);
const CONCURRENCY = 6;

// --- Reputable sources only. Edit this list to taste. -------------------
// International wires, public broadcasters, papers of record, institutions,
// and credible conflict-research outfits. Matched as a suffix on the host,
// so "reuters.com" also matches "uk.reuters.com".
const REPUTABLE = [
  // wire services & institutions
  'reuters.com', 'apnews.com', 'afp.com', 'un.org', 'reliefweb.int',
  'icrc.org', 'unhcr.org', 'who.int', 'crisisgroup.org', 'acleddata.com',
  'understandingwar.org',
  // international broadcasters / papers
  'aljazeera.com', 'aljazeera.net', 'bbc.com', 'bbc.co.uk', 'theguardian.com',
  'nytimes.com', 'washingtonpost.com', 'wsj.com', 'ft.com', 'economist.com',
  'bloomberg.com', 'npr.org', 'pbs.org', 'dw.com', 'france24.com',
  'theintercept.com', 'rferl.org', 'voanews.com', 'propublica.org',
  'cnn.com', 'cbsnews.com', 'nbcnews.com', 'abcnews.go.com', 'time.com',
  'theatlantic.com', 'newyorker.com', 'politico.com', 'politico.eu', 'axios.com',
  'foreignpolicy.com', 'csmonitor.com',
  // defense / security specialist
  'defenseone.com', 'militarytimes.com', 'defensenews.com', 'janes.com',
  'thewarzone.com', 'breakingdefense.com',
  // regional, reputable
  'kyivindependent.com', 'pravda.com.ua', 'haaretz.com', 'timesofisrael.com',
  'middleeasteye.net', 'arabnews.com', 'thenationalnews.com', 'scmp.com',
  'thehindu.com', 'indianexpress.com', 'dawn.com', 'africanews.com',
  'mg.co.za', 'dailymaverick.co.za', 'nation.africa', 'premiumtimesng.com',
  'abc.net.au', 'theconversation.com', 'japantimes.co.jp', 'koreaherald.com',
  'kyodonews.net', 'tass.com', 'themoscowtimes.com',
];

// Cities that are diplomacy/reporting hubs or stable Western metros — not
// active conflict zones. GDELT routinely geocodes wire stories and
// metaphorical "clashes" (newsroom rows, policing, sports) to these. Matched
// against the CITY segment (first comma field) of the ActionGeo full name.
const DENY_CITIES = new Set([
  'washington', 'new york', 'new york city', 'manhattan', 'brooklyn', 'the bronx',
  'london', 'city of london', 'brussels', 'geneva', 'the hague', 'strasbourg',
  'vienna', 'ottawa', 'canberra', 'united nations',
  'los angeles', 'chicago', 'san francisco', 'boston', 'atlanta', 'houston',
  'miami', 'seattle', 'philadelphia', 'dallas', 'denver', 'phoenix', 'detroit',
  'louisville', 'portland', 'minneapolis', 'las vegas', 'austin', 'nashville',
  'toronto', 'paris', 'berlin', 'madrid', 'rome', 'amsterdam',
  'white house', 'capitol hill', 'the pentagon', 'pentagon', 'downing street',
]);

// generic words that aren't useful as a named conflict actor
const ACTOR_STOPWORDS = new Set([
  'police', 'government', 'official', 'employee', 'editor', 'company',
  'resident', 'protester', 'man', 'woman', 'people', 'media', 'news',
]);

// CAMEO root codes treated as "battles": 18 Assault, 19 Fight, 20 Mass violence
const CONFLICT_ROOTS = new Set(['18', '19', '20']);
const ROOT_LABEL = { '18': 'Assault', '19': 'Armed clash / fighting', '20': 'Mass violence' };
const CODE_LABEL = {
  '190': 'Use of force', '193': 'Armed combat', '195': 'Air/missile strike',
  '196': 'Occupation by force', '194': 'Coordinated attack', '1951': 'Aerial bombing',
  '180': 'Unconventional violence', '183': 'Bombing/IED', '186': 'Assassination',
  '200': 'Mass violence', '202': 'Ethnic cleansing', '203': 'Mass killings',
};

const repSet = new Set(REPUTABLE);
function reputableHost(url) {
  let host;
  try { host = new URL(url).hostname.replace(/^www\./, '').toLowerCase(); }
  catch { return null; }
  if (repSet.has(host)) return host;
  // suffix match (e.g. uk.reuters.com -> reuters.com)
  for (const d of REPUTABLE) if (host === d || host.endsWith('.' + d)) return d;
  return null;
}
const deniedLocation = (full) => {
  const city = (full || '').split(',')[0].trim().toLowerCase();
  return DENY_CITIES.has(city);
};
const titleCase = (s) => (s || '').toLowerCase()
  .replace(/\b([a-z])/g, (m) => m.toUpperCase())
  .replace(/\bAnd\b/g, 'and');

async function latestStamp() {
  const r = await fetch('http://data.gdeltproject.org/gdeltv2/lastupdate.txt');
  const txt = await r.text();
  const m = txt.match(/(\d{14})\.export\.CSV\.zip/);
  if (!m) throw new Error('could not parse lastupdate.txt');
  return m[1];
}

function stepBack(stamp, mins) {
  const d = new Date(Date.UTC(
    +stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8),
    +stamp.slice(8, 10), +stamp.slice(10, 12), 0,
  ));
  d.setUTCMinutes(d.getUTCMinutes() - mins);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
         `${p(d.getUTCHours())}${p(d.getUTCMinutes())}00`;
}

async function fetchCsv(stamp) {
  const url = `http://data.gdeltproject.org/gdeltv2/${stamp}.export.CSV.zip`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = join(tmpdir(), `gdelt-${stamp}.zip`);
  await writeFile(tmp, buf);
  try {
    const { stdout } = await execFileP('unzip', ['-p', tmp], {
      maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
    });
    return stdout;
  } finally {
    rm(tmp).catch(() => {});
  }
}

function parse(csv, agg) {
  for (const line of csv.split('\n')) {
    if (!line) continue;
    const c = line.split('\t');
    if (c.length < 61) continue;
    if (c[29] !== '4') continue;                 // QuadClass: Material Conflict
    if (!CONFLICT_ROOTS.has(c[28])) continue;

    const host = reputableHost(c[60]);
    if (!host) continue;                          // reputable sources only

    const lat = parseFloat(c[56]);
    const lng = parseFloat(c[57]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (lat === 0 && lng === 0) continue;

    // ActionGeo_Type: 1 country, 2 US state, 3 US city, 4 world city, 5 world ADM1.
    // Require city/landmark/province granularity so dots are real places, not
    // a whole country smeared to its centroid.
    if (!['3', '4', '5'].includes(c[51])) continue;

    const place = c[52] || c[53] || 'Unknown location';
    if (deniedLocation(place)) continue;          // skip diplomacy/reporting hubs

    const articles = parseInt(c[33], 10) || 1;
    const goldstein = parseFloat(c[30]) || 0;
    const tone = parseFloat(c[34]) || 0;
    const key = `${c[28]}:${lat.toFixed(1)}:${lng.toFixed(1)}`;
    const a1 = (c[6] || '').trim();
    const a2 = (c[16] || '').trim();

    let cur = agg.get(key);
    if (!cur) {
      cur = {
        lat, lng, place, country: c[53] || '',
        root: c[28], type: CODE_LABEL[c[26]] || ROOT_LABEL[c[28]] || 'Conflict event',
        goldstein, tone, articles: 0, count: 0,
        sources: [], hosts: new Set(), pairs: new Map(), date: c[59],
      };
      agg.set(key, cur);
    }
    cur.articles += articles;
    cur.count += 1;
    if (goldstein < cur.goldstein) cur.goldstein = goldstein;
    if (!cur.hosts.has(host) && cur.sources.length < 5) {
      cur.hosts.add(host);
      cur.sources.push(c[60]);
    }
    // tally actor pairings so we can pick the dominant one
    if (a1 && a2 && a1 !== a2) {
      const pk = `${a1}|${a2}`;
      cur.pairs.set(pk, (cur.pairs.get(pk) || 0) + articles);
    }
  }
}

function dominantActors(pairs, place) {
  const placeWords = new Set((place || '').toLowerCase().split(/[\s,]+/).filter(Boolean));
  const bad = (a) => {
    const w = a.toLowerCase();
    return !a || ACTOR_STOPWORDS.has(w) || placeWords.has(w) || a.length < 3;
  };
  // pick the most-reported actor pair where both sides are meaningful
  const ranked = [...pairs.entries()].sort((x, y) => y[1] - x[1]);
  for (const [pk] of ranked) {
    const [a, b] = pk.split('|');
    if (!bad(a) && !bad(b)) return `${titleCase(a)} vs ${titleCase(b)}`;
  }
  return '';
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (i < items.length) await fn(items[i++]).catch(() => {});
  });
  await Promise.all(workers);
}

async function main() {
  console.log(`[battlemap] fetching ~${HOURS}h of GDELT conflict events (reputable sources only)…`);
  const latest = await latestStamp();
  const fileCount = Math.max(1, Math.round((HOURS * 60) / 15));
  const stamps = Array.from({ length: fileCount }, (_, i) => stepBack(latest, i * 15));

  const agg = new Map();
  let ok = 0;
  await mapLimit(stamps, CONCURRENCY, async (s) => {
    const csv = await fetchCsv(s);
    if (csv) { parse(csv, agg); ok++; }
  });

  let events = [...agg.values()];
  for (const e of events) {
    e.intensity = e.articles + e.count * 2 + Math.max(0, -e.goldstein) * 1.5;
  }
  events.sort((a, b) => b.intensity - a.intensity);
  events = events.slice(0, MAX_OUT).map((e, idx) => ({
    id: `b${idx}`,
    lat: +e.lat.toFixed(3),
    lng: +e.lng.toFixed(3),
    place: e.place,
    country: e.country,
    feed: 'gdelt',
    type: e.type,
    actors: dominantActors(e.pairs, e.place),
    intensity: +e.intensity.toFixed(1),
    goldstein: +e.goldstein.toFixed(1),
    reports: e.articles,
    sources: e.sources.slice(0, 4),
  }));

  const max = events.reduce((m, e) => Math.max(m, e.intensity), 1);
  for (const e of events) e.weight = +(e.intensity / max).toFixed(3);

  const payload = {
    generated: new Date().toISOString(),
    source: 'GDELT 2.0 Event DB · QuadClass=4 · reputable sources only',
    feed: 'gdelt',
    windowHours: HOURS,
    filesScanned: ok,
    count: events.length,
    events,
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(payload, null, 0));
  console.log(`[battlemap] wrote ${events.length} battle markers from ${ok} files -> ${OUT}`);
}

main().catch((e) => { console.error('[battlemap] FAILED:', e.message); process.exit(1); });
