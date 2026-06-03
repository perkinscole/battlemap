#!/usr/bin/env node
// Pulls geocoded political-violence events from ACLED and writes battles.json
// with REAL fatality counts, weapon/tactic types, curated actors, and an
// event description. ACLED is the authoritative source for casualties + arms.
//
// Auth (ACLED migrated to OAuth2 — confirmed live June 2026):
//   POST https://acleddata.com/oauth/token   (form-urlencoded)
//     grant_type=password client_id=acled scope=authenticated
//     username=<myACLED email> password=<myACLED password>
//   -> { access_token, refresh_token, ... }  (token valid 24h)
//   GET https://acleddata.com/api/acled/read  with  Authorization: Bearer <token>
//
// Set credentials in a .env file at the project root (see .env.example):
//   ACLED_USERNAME=you@example.com
//   ACLED_PASSWORD=your-myacled-password
//   # or, if you already minted one:  ACLED_ACCESS_TOKEN=...
//
// Run via:  npm run data   (falls back to GDELT if ACLED isn't configured)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT = join(ROOT, 'public', 'data', 'battles.json');

const DAYS = Number(process.env.DAYS || 14);     // ACLED refreshes weekly
const MAX_OUT = Number(process.env.MAX_OUT || 500);
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

const TOKEN_URL = 'https://acleddata.com/oauth/token';
const READ_URL = 'https://acleddata.com/api/acled/read';

// minimal .env loader (no dependency)
async function loadEnv() {
  const p = join(ROOT, '.env');
  if (!existsSync(p)) return;
  const txt = await readFile(p, 'utf8');
  for (const line of txt.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let v = m[2].trim().replace(/^["']|["']$/g, '');
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}

async function getToken() {
  if (process.env.ACLED_ACCESS_TOKEN) return process.env.ACLED_ACCESS_TOKEN;
  const username = process.env.ACLED_USERNAME;
  const password = process.env.ACLED_PASSWORD;
  if (!username || !password) {
    throw new Error(
      'NO_CREDS: set ACLED_USERNAME + ACLED_PASSWORD (or ACLED_ACCESS_TOKEN) in .env. ' +
      'Register free at https://acleddata.com/register/');
  }
  const body = new URLSearchParams({
    grant_type: 'password', client_id: 'acled', scope: 'authenticated',
    username, password,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`AUTH_FAILED: ${json.error_description || json.error || res.status}`);
  }
  return json.access_token;
}

function isoDaysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.toISOString().slice(0, 10);
}

const FIELDS = [
  'event_id_cnty', 'event_date', 'disorder_type', 'event_type', 'sub_event_type',
  'actor1', 'actor2', 'fatalities', 'country', 'admin1', 'location',
  'latitude', 'longitude', 'notes', 'source',
].join('|');

async function fetchPage(token, page) {
  const params = new URLSearchParams({
    _format: 'json',
    fields: FIELDS,
    disorder_type: 'Political violence',
    event_date: `${isoDaysAgo(DAYS)}|${isoDaysAgo(0)}`,
    event_date_where: 'BETWEEN',
    limit: String(PAGE_SIZE),
    page: String(page),
  });
  const res = await fetch(`${READ_URL}?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`READ_FAILED page ${page}: HTTP ${res.status} ${t.slice(0, 120)}`);
  }
  const json = await res.json();
  // ACLED returns { success, count, data: [...] } (or sometimes a bare array)
  return Array.isArray(json) ? json : (json.data || []);
}

const titleCase = (s) => (s || '').toString();

async function main() {
  await loadEnv();
  console.log(`[battlemap] ACLED: fetching ${DAYS}d of political-violence events…`);
  const token = await getToken();

  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await fetchPage(token, page);
    rows.push(...batch);
    process.stdout.write(`\r[battlemap] ACLED: page ${page}, ${rows.length} events…`);
    if (batch.length < PAGE_SIZE) break;
  }
  process.stdout.write('\n');

  let events = rows
    .map((r) => {
      const lat = parseFloat(r.latitude);
      const lng = parseFloat(r.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const fatalities = parseInt(r.fatalities, 10) || 0;
      const place = [r.location, r.admin1, r.country].filter(Boolean).join(', ');
      const actors = [r.actor1, r.actor2].filter((a) => a && a.trim());
      return {
        id: r.event_id_cnty,
        lat: +lat.toFixed(3),
        lng: +lng.toFixed(3),
        place,
        country: r.country || '',
        feed: 'acled',
        category: r.event_type,            // Battles / Explosions / Violence against civilians
        type: r.sub_event_type,            // weapon / tactic
        actors: actors.length === 2 ? `${titleCase(actors[0])} vs ${titleCase(actors[1])}`
              : actors.length === 1 ? titleCase(actors[0]) : '',
        fatalities,
        notes: (r.notes || '').slice(0, 600),
        date: r.event_date,
        sources: (r.source || '').split(';').map((s) => s.trim()).filter(Boolean).slice(0, 5),
      };
    })
    .filter(Boolean);

  // rank: fatalities dominate, then recency
  const now = Date.now();
  for (const e of events) {
    const ageDays = Math.max(0, (now - Date.parse(e.date)) / 86400000);
    e._score = e.fatalities * 10 + Math.max(0, DAYS - ageDays);
  }
  events.sort((a, b) => b._score - a._score);
  events = events.slice(0, MAX_OUT);

  // weight 0..1 on a log scale of fatalities (so a 200-death event isn't 200x a 1-death one)
  const maxFat = Math.max(1, ...events.map((e) => e.fatalities));
  for (const e of events) {
    e.weight = +(Math.log1p(e.fatalities) / Math.log1p(maxFat)).toFixed(3);
    if (e.weight < 0.08) e.weight = 0.08; // keep zero-fatality events visible
    delete e._score;
  }

  const totalFatalities = events.reduce((s, e) => s + e.fatalities, 0);
  const payload = {
    generated: new Date().toISOString(),
    source: 'ACLED — Armed Conflict Location & Event Data (political violence)',
    feed: 'acled',
    windowDays: DAYS,
    count: events.length,
    totalFatalities,
    events,
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(payload, null, 0));
  console.log(`[battlemap] ACLED: wrote ${events.length} events (${totalFatalities} fatalities) -> ${OUT}`);
}

main().catch((e) => {
  console.error(`[battlemap] ACLED unavailable: ${e.message}`);
  process.exit(1); // non-zero -> `npm run data` falls back to GDELT
});
