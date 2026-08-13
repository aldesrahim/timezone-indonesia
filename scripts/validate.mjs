#!/usr/bin/env node
// Assertions over dist/. Run after every sync; never publish unvalidated data.

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GEOJSON_PATH = path.join(ROOT, 'dist', 'indonesia-timezones.geojson');
const METADATA_PATH = path.join(ROOT, 'dist', 'metadata.json');

const EXPECTED_ZONES = ['Asia/Jakarta', 'Asia/Jayapura', 'Asia/Makassar', 'Asia/Pontianak'];

// [name, latitude, longitude, expected tzid]
const INSIDE = [
  ['Jakarta', -6.2088, 106.8456, 'Asia/Jakarta'],
  ['Medan', 3.5952, 98.6722, 'Asia/Jakarta'],
  ['Sabang, Aceh', 5.8933, 95.3238, 'Asia/Jakarta'],
  ['Batam', 1.0456, 104.0305, 'Asia/Jakarta'],
  ['Natuna', 3.95, 108.2, 'Asia/Jakarta'],
  ['Pontianak', -0.0263, 109.3425, 'Asia/Pontianak'],
  ['Makassar', -5.1477, 119.4327, 'Asia/Makassar'],
  ['Denpasar', -8.6705, 115.2126, 'Asia/Makassar'],
  ['Kupang', -10.1772, 123.607, 'Asia/Makassar'],
  ['Nunukan', 4.1333, 117.6667, 'Asia/Makassar'],
  ['Jayapura', -2.5337, 140.7181, 'Asia/Jayapura'],
  ['Merauke', -8.4932, 140.402, 'Asia/Jayapura'],
  ['Java Sea', -5.0, 110.0, 'Asia/Jakarta'],
  ['Makassar Strait', -2.0, 118.0, 'Asia/Makassar'],
  ['Banda Sea', -6.0, 128.0, 'Asia/Jayapura'],
];

// [name, latitude, longitude, why it matters]
const OUTSIDE = [
  ['Kota Kinabalu, MY', 5.9804, 116.0735, 'catches a merged-variant regression'],
  ['Kuching, MY', 1.5533, 110.3592, 'land border with Kalimantan'],
  ['Tawau, MY', 4.2448, 117.8894, 'land border with North Kalimantan'],
  ['Dili, Timor-Leste', -8.5569, 125.5603, 'land border on Timor'],
  ['Oecusse, Timor-Leste', -9.1976, 124.3436, 'interior ring must be subtracted'],
  ['Vanimo, PNG', -2.6741, 141.3028, 'land border with Papua'],
  ['Singapore', 1.3521, 103.8198, 'narrow strait'],
  ['Christmas Island, AU', -10.4475, 105.6904, 'catches a merged-variant regression'],
  ['Indian Ocean SW', -15.0, 100.0, 'open ocean excluded'],
  ['Pacific north of Papua', 5.0, 140.0, 'open ocean excluded'],
];

const failures = [];

function check(ok, message) {
  if (!ok) failures.push(message);
  return ok;
}

// Even-odd ray casting. Rings are closed, so walking i/j over the raw ring
// covers every edge exactly once.
function inRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

// A polygon is its outer ring minus every interior ring (holes).
function inPolygon(lon, lat, rings) {
  if (!inRing(lon, lat, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (inRing(lon, lat, rings[i])) return false;
  }
  return true;
}

function inGeometry(lon, lat, geometry) {
  if (geometry.type === 'Polygon') return inPolygon(lon, lat, geometry.coordinates);
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((rings) => inPolygon(lon, lat, rings));
  }
  return false;
}

function resolve(features, lat, lon) {
  const hits = features.filter((f) => inGeometry(lon, lat, f.geometry));
  return hits.map((f) => f.properties.tzid);
}

function eachRing(geometry, visit) {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  for (const rings of polygons) for (const ring of rings) visit(ring);
}

function bboxOf(geometry) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  eachRing(geometry, (ring) => {
    for (const [lon, lat] of ring) {
      box[0] = Math.min(box[0], lon);
      box[1] = Math.min(box[1], lat);
      box[2] = Math.max(box[2], lon);
      box[3] = Math.max(box[3], lat);
    }
  });
  return box;
}

const raw = await fs.readFile(GEOJSON_PATH, 'utf8');
const collection = JSON.parse(raw);
const metadata = JSON.parse(await fs.readFile(METADATA_PATH, 'utf8'));
const features = collection.features ?? [];

// Structure
check(collection.type === 'FeatureCollection', 'root is not a FeatureCollection');
check(features.length === 4, `expected 4 features, found ${features.length}`);
const tzids = features.map((f) => f.properties?.tzid).sort();
check(
  JSON.stringify(tzids) === JSON.stringify(EXPECTED_ZONES),
  `unexpected zone set: ${tzids.join(', ')}`,
);
check(typeof collection.attribution === 'string', 'collection carries no attribution');

// Geometry
for (const feature of features) {
  const tzid = feature.properties?.tzid;
  const geometry = feature.geometry;
  if (!check(geometry, `${tzid}: no geometry`)) continue;
  if (
    !check(
      geometry.type === 'Polygon' || geometry.type === 'MultiPolygon',
      `${tzid}: geometry type ${geometry.type} is neither Polygon nor MultiPolygon`,
    )
  ) {
    continue;
  }
  eachRing(geometry, (ring) => {
    check(ring.length >= 4, `${tzid}: ring has only ${ring.length} positions`);
    const first = ring[0];
    const last = ring[ring.length - 1];
    check(first[0] === last[0] && first[1] === last[1], `${tzid}: ring is not closed`);
    check(
      ring.every(
        (p) => Array.isArray(p) && p.length >= 2 && p.every((n) => Number.isFinite(n)),
      ),
      `${tzid}: ring holds a malformed position`,
    );
  });
}

// The interior-ring test itself must be honest, otherwise the Oecusse
// assertion below would pass for the wrong reason.
const makassar = features.find((f) => f.properties?.tzid === 'Asia/Makassar');
if (makassar) {
  let ringCount = 0;
  eachRing(makassar.geometry, () => ringCount++);
  check(ringCount > 1, 'Asia/Makassar has no interior ring; the Oecusse hole is gone');
}

// Point assertions
for (const [name, lat, lon, expected] of INSIDE) {
  const hits = resolve(features, lat, lon);
  check(
    hits.length === 1 && hits[0] === expected,
    `${name} (${lat}, ${lon}) resolved to [${hits.join(', ') || 'nothing'}], expected ${expected}`,
  );
}
for (const [name, lat, lon, why] of OUTSIDE) {
  const hits = resolve(features, lat, lon);
  check(hits.length === 0, `${name} (${lat}, ${lon}) resolved to [${hits.join(', ')}] — ${why}`);
}

// Metadata agrees with the data it describes
check(
  metadata.upstream_release === collection.upstream_release,
  `metadata release ${metadata.upstream_release} does not match geojson ${collection.upstream_release}`,
);
const digest = createHash('sha256').update(raw).digest('hex');
check(
  metadata.sha256?.['indonesia-timezones.geojson'] === digest,
  'metadata sha256 does not match the geojson on disk',
);
for (const zone of metadata.zones ?? []) {
  const feature = features.find((f) => f.properties?.tzid === zone.tzid);
  if (!check(feature, `metadata lists unknown zone ${zone.tzid}`)) continue;
  check(
    JSON.stringify(bboxOf(feature.geometry)) === JSON.stringify(zone.bbox),
    `${zone.tzid}: metadata bbox does not match the geometry`,
  );
}

if (failures.length) {
  console.error(`validation failed (${failures.length}):`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(
  `validation passed: 4 zones, ${INSIDE.length} inside points, ${OUTSIDE.length} outside points`,
);
