#!/usr/bin/env node
// Download the latest timezone-boundary-builder comprehensive GeoJSON build,
// filter it to Indonesia's four IANA zones, and write dist/.
//
// Zero runtime dependencies. The unzipped build is a ~170 MB single-line JSON
// document, so run this with a raised heap: `node --max-old-space-size=8192`.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const GEOJSON_NAME = 'indonesia-timezones.geojson';
const GEOJSON_PATH = path.join(DIST, GEOJSON_NAME);
const METADATA_PATH = path.join(DIST, 'metadata.json');

const UPSTREAM_REPO = 'evansiroky/timezone-boundary-builder';
const ASSET_NAME = 'timezones.geojson.zip';

// The four Indonesian zones. Asia/Jakarta and Asia/Pontianak share an offset
// today but are distinct identifiers, so all four are listed explicitly.
const ZONES = [
  { tzid: 'Asia/Jakarta', abbreviation: 'WIB', utc_offset: '+07:00' },
  { tzid: 'Asia/Jayapura', abbreviation: 'WIT', utc_offset: '+09:00' },
  { tzid: 'Asia/Makassar', abbreviation: 'WITA', utc_offset: '+08:00' },
  { tzid: 'Asia/Pontianak', abbreviation: 'WIB', utc_offset: '+07:00' },
];
const WANTED = new Set(ZONES.map((z) => z.tzid));

const ATTRIBUTION =
  'Timezone boundaries from timezone-boundary-builder ' +
  '(https://github.com/evansiroky/timezone-boundary-builder), ' +
  'derived from OpenStreetMap data, © OpenStreetMap contributors, ODbL 1.0.';

const args = process.argv.slice(2);
const force = args.includes('--force') || process.env.FORCE === 'true';
const localArchive = readOption('--archive') ?? process.env.TZBB_ARCHIVE ?? null;

function readOption(name) {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : null;
}

function log(msg) {
  console.log(msg);
}

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

async function ghOutput(pairs) {
  if (!process.env.GITHUB_OUTPUT) return;
  const body = Object.entries(pairs)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  await fs.appendFile(process.env.GITHUB_OUTPUT, `${body}\n`);
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function fetchLatestRelease() {
  const headers = { 'user-agent': 'timezone-indonesia-sync', accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const url = `https://api.github.com/repos/${UPSTREAM_REPO}/releases/latest`;
  const res = await fetch(url, { headers });
  if (!res.ok) fail(`GitHub API returned ${res.status} for ${url}`);
  return res.json();
}

// 51 MB over a connection GitHub sometimes drops mid-handshake, so this goes
// through curl for its retry and resume handling rather than fetch, which has
// neither. An authenticated request uses the API asset endpoint; without a
// token it falls back to the public browser download URL.
async function download(asset, dest) {
  // Upstream is a public repository, so this needs no credentials.
  const url = asset.browser_download_url;
  const args = [
    '--fail',
    '--location',
    '--silent',
    '--show-error',
    '--retry', '5',
    '--retry-delay', '2',
    '--retry-all-errors',
    '--connect-timeout', '30',
    '--continue-at', '-',
    '--user-agent', 'timezone-indonesia-sync',
    '--output', dest,
    url,
  ];

  try {
    execFileSync('curl', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  } catch {
    fail(`download failed: ${url}`);
  }

  const bytes = (await fs.stat(dest)).size;
  if (asset.size && bytes !== asset.size) {
    fail(`downloaded ${bytes} bytes, release asset is ${asset.size}`);
  }
}

async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

// The archive filename differs per upstream variant (combined.json for the
// comprehensive build, combined-1970.json for the 1970 build), so discover it.
async function findJson(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  const hits = entries
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => path.join(e.parentPath ?? dir, e.name));
  if (hits.length !== 1) fail(`expected exactly one .json in the archive, found ${hits.length}`);
  return hits[0];
}

function eachPosition(geometry, visit) {
  const walk = (node) => {
    if (typeof node[0] === 'number') visit(node);
    else for (const child of node) walk(child);
  };
  walk(geometry.coordinates);
}

function bboxOf(geometry) {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  eachPosition(geometry, ([lon, lat]) => {
    if (lon < minLon) minLon = lon;
    if (lat < minLat) minLat = lat;
    if (lon > maxLon) maxLon = lon;
    if (lat > maxLat) maxLat = lat;
  });
  return [minLon, minLat, maxLon, maxLat];
}

// One line per feature: small enough to keep the file at upstream precision,
// coarse enough that a moved boundary is visible in a diff.
function serialize(collection) {
  const { features, ...head } = collection;
  const lines = Object.entries(head).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return [
    '{',
    ...lines,
    '"features": [',
    features.map((f) => JSON.stringify(f)).join(',\n'),
    ']',
    '}',
    '',
  ].join('\n');
}

async function main() {
  const release = await fetchLatestRelease();
  const tag = release.tag_name;
  if (!tag) fail('release response has no tag_name');
  log(`upstream latest release: ${tag}`);

  const asset = (release.assets ?? []).find((a) => a.name === ASSET_NAME);
  if (!asset) fail(`release ${tag} has no asset named ${ASSET_NAME}`);

  const current = await readJson(METADATA_PATH);
  const distExists = await fs
    .access(GEOJSON_PATH)
    .then(() => true)
    .catch(() => false);

  if (current?.upstream_release === tag && distExists && !force) {
    log(`dist/ already built from ${tag}, nothing to do`);
    await ghOutput({ changed: 'false', tag });
    return;
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tzbb-'));
  try {
    const zip = path.join(tmp, ASSET_NAME);
    if (localArchive) {
      log(`using local archive ${localArchive}`);
      await fs.copyFile(localArchive, zip);
    } else {
      log(`downloading ${ASSET_NAME} (${(asset.size / 1e6).toFixed(0)} MB)`);
      await download(asset, zip);
    }

    // Whatever the source, the bytes must be the ones this release published.
    const expected = asset.digest?.replace(/^sha256:/, '');
    const actual = await sha256(zip);
    if (expected && expected !== actual) {
      fail(`archive sha256 ${actual} does not match asset ${expected}`);
    }

    execFileSync('unzip', ['-o', '-q', zip, '-d', path.join(tmp, 'unzipped')]);
    const jsonPath = await findJson(path.join(tmp, 'unzipped'));
    log(`parsing ${path.basename(jsonPath)}`);

    const source = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
    if (source.type !== 'FeatureCollection' || !Array.isArray(source.features)) {
      fail('upstream build is not a FeatureCollection');
    }
    if (!source.features.every((f) => typeof f?.properties?.tzid === 'string')) {
      fail('upstream features no longer all carry properties.tzid');
    }

    const features = source.features
      .filter((f) => WANTED.has(f.properties.tzid))
      .map((f) => ({
        type: 'Feature',
        properties: { tzid: f.properties.tzid },
        geometry: f.geometry,
      }))
      .sort((a, b) => a.properties.tzid.localeCompare(b.properties.tzid));

    // A count mismatch means upstream restructured Indonesia: stop and let a
    // human look rather than publishing a partial country.
    if (features.length !== WANTED.size) {
      fail(`expected ${WANTED.size} features, kept ${features.length}`);
    }
    const kept = features.map((f) => f.properties.tzid);
    for (const tzid of WANTED) {
      if (!kept.includes(tzid)) fail(`zone ${tzid} is missing from the filtered output`);
    }

    const collection = {
      type: 'FeatureCollection',
      upstream_release: tag,
      source: `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`,
      license: 'ODbL-1.0',
      attribution: ATTRIBUTION,
      features,
    };

    await fs.mkdir(DIST, { recursive: true });
    await fs.writeFile(GEOJSON_PATH, serialize(collection));

    const digest = await sha256(GEOJSON_PATH);

    // A forced rebuild of an unchanged release produces identical bytes. Keep
    // the original timestamp in that case, so generated_at records when the
    // data was produced rather than when the script last ran, and a forced run
    // leaves nothing for the workflow to open a pull request about.
    const rebuiltIdentical =
      current?.upstream_release === tag && current?.sha256?.[GEOJSON_NAME] === digest;

    const byTzid = new Map(features.map((f) => [f.properties.tzid, f]));
    const metadata = {
      upstream_release: tag,
      upstream_asset: ASSET_NAME,
      upstream_url: `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`,
      generated_at: rebuiltIdentical
        ? current.generated_at
        : new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      license: 'ODbL-1.0',
      attribution: ATTRIBUTION,
      zones: ZONES.map((zone) => ({
        ...zone,
        bbox: bboxOf(byTzid.get(zone.tzid).geometry),
      })),
      sha256: {
        [GEOJSON_NAME]: digest,
      },
    };
    await fs.writeFile(METADATA_PATH, `${JSON.stringify(metadata, null, 2)}\n`);

    const bytes = (await fs.stat(GEOJSON_PATH)).size;
    log(`wrote dist/indonesia-timezones.geojson (${(bytes / 1024).toFixed(0)} KB, 4 zones)`);
    log(rebuiltIdentical ? 'rebuild is identical to the committed data' : 'wrote dist/metadata.json');
    await ghOutput({ changed: 'true', tag });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

await main();
