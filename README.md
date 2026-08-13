# timezone-indonesia

Indonesia's four IANA timezone boundaries as a single GeoJSON file, filtered from
[timezone-boundary-builder](https://github.com/evansiroky/timezone-boundary-builder) and refreshed
when upstream publishes a new release.

This repository ships **data, not a library**. There is no point-in-polygon code, no API, and no
runtime. You vendor the file and do the lookup yourself.

Because the union of the four zones is Indonesia, the data answers two questions at once: which
Indonesian timezone applies at a coordinate, and whether that coordinate is in Indonesia at all.

## The data

| tzid | Abbreviation | Offset | Covers |
| --- | --- | --- | --- |
| `Asia/Jakarta` | WIB | UTC+7 | Java, Sumatra |
| `Asia/Pontianak` | WIB | UTC+7 | West and Central Kalimantan |
| `Asia/Makassar` | WITA | UTC+8 | South/East/North Kalimantan, Sulawesi, Bali, NTB, NTT |
| `Asia/Jayapura` | WIT | UTC+9 | Maluku, Papua |

`dist/indonesia-timezones.geojson` — a `FeatureCollection` of exactly four features, each with a
single `properties.tzid`. Geometry is upstream's, unmodified and unsimplified. About 817 KB and
36,700 coordinate pairs, small enough to vendor directly and to ray-cast per lookup.

`dist/metadata.json` — provenance: the upstream release tag, the asset it came from, generation
timestamp, per-zone bounding boxes, and the SHA-256 of the GeoJSON.

Both files are checked in, so cloning is enough. They are also attached to every release.

## Getting it

Pin a release rather than tracking `main`. Release tags mirror the upstream release they were built
from (`2026c`, and so on).

```sh
curl -LO https://github.com/aldesrahim/timezone-indonesia/releases/download/2026c/indonesia-timezones.geojson
curl -LO https://github.com/aldesrahim/timezone-indonesia/releases/download/2026c/metadata.json
```

Vendor the file into your application and read it from disk. Do not fetch it at runtime.

## Using it

Four things will bite you if you write the lookup from memory:

**Interior rings are holes.** `Asia/Makassar` has a second ring: the Oecusse exclave of Timor-Leste
inside Indonesian West Timor. A point inside a hole is *outside* the zone. Test the outer ring, then
subtract every ring after it.

**Handle both geometry types.** The comprehensive build gives four `Polygon`s today, but upstream
variants emit `MultiPolygon` and that can change between releases. Treat `Polygon` as a
`MultiPolygon` of one.

**A bbox is a reject filter, never a selector.** The bboxes in `metadata.json` overlap heavily —
Jakarta's reaches 116.5°E, well past where Pontianak and Makassar begin. Use them to discard
out-of-country points in four float comparisons, then ray-cast the survivors.

**Normalize legacy aliases first.** Identifiers like `Asia/Ujung_Pandang` do not appear in this data.
If you store an alias, map it to the canonical identifier before matching.

A complete lookup, in JavaScript:

```js
const inRing = (lon, lat, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
};

// Outer ring minus every hole.
const inPolygon = (lon, lat, rings) =>
  inRing(lon, lat, rings[0]) && !rings.slice(1).some((hole) => inRing(lon, lat, hole));

export function resolveTimezone(collection, lat, lon) {
  for (const { properties, geometry } of collection.features) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    if (polygons.some((rings) => inPolygon(lon, lat, rings))) return properties.tzid;
  }
  return null; // outside Indonesia
}
```

## What is and is not covered

Internal seas are inside a zone; open ocean is not. The polygons are regional envelopes drawn around
the archipelago rather than per-island coastline tracings — which is why `Asia/Jakarta` covers both
Java and Sumatra in 481 points. Upstream uses territorial waters and not Exclusive Economic Zones,
and in an archipelagic state that puts the water between the islands inside.

| Point | Resolves to |
| --- | --- |
| Java Sea, mid-water | `Asia/Jakarta` |
| Makassar Strait | `Asia/Makassar` |
| Banda Sea | `Asia/Jayapura` |
| Indian Ocean, southwest of Java | nothing |
| Pacific, north of Papua | nothing |

So a coordinate from a coastal site, a pier, or a ferry between islands still lands in a named zone,
and GPS drift near water does not produce a spurious "outside Indonesia" result. Neighbouring
countries are still excluded correctly: Singapore, Kuching, Tawau, Kota Kinabalu, Dili, Oecusse and
Vanimo all resolve to nothing.

## Why the comprehensive build

Upstream publishes several GeoJSON variants. Only `timezones.geojson.zip` is usable here.

| Asset | Merging | Verdict |
| --- | --- | --- |
| `timezones.geojson.zip` | none — every zone identifier kept separate | **This one.** |
| `timezones-1970.geojson.zip` | merges zones agreeing since 1970 | Broken for this use case |
| `timezones-now.geojson.zip` | merges zones agreeing as of the release date | Worse |
| `timezones-with-oceans-*.geojson.zip` | as above, plus `Etc/GMT±N` over open ocean | Useless here |

The merged variants are not a smaller version of the same thing — **they merge across national
borders**, which destroys the property everything above rests on. Filtering `-1970` to the same four
identifiers gives: `Asia/Jayapura` absent entirely, Kota Kinabalu in Malaysia resolving to
`Asia/Makassar`, and an `Asia/Jakarta` polygon that reaches 23.4°N and swallows Christmas Island.
Under `-1970` the union of the four is neither Indonesia nor a superset of it.

The with-oceans variants add only `Etc/GMT±N` polygons over open ocean, which cannot tell Indonesian
waters from international waters. They would make "is this point in Indonesia?" undecidable rather
than more accurate.

## Updating

`.github/workflows/sync.yml` runs on the first of each month and on manual dispatch. It compares the
upstream `tag_name` against `dist/metadata.json`, and on a new release downloads the asset, filters
it, validates the result, and opens a pull request titled `data: sync tzbb <tag>`. Merging that pull
request triggers `.github/workflows/release.yml`, which publishes a release tagged with the same
upstream tag and attaches both files.

Syncs are rare and the diff is the only chance to notice that a boundary actually moved, so it is a
pull request rather than a push to `main`. Monthly is deliberate: upstream ships a handful of
releases a year and Indonesia's four boundaries have not moved in the dataset's lifetime, so a daily
schedule would mean hundreds of no-op runs, each pulling a 51 MB download, for the same result. Use
the manual dispatch — with `force` to rebuild even on an unchanged tag — when a tzdb announcement
warrants an immediate pull.

Running it locally needs nothing but Node 20+, `curl` and `unzip`; there are no packages to install.

```sh
npm run sync                                        # download, filter, write dist/
npm run sync -- --force                             # rebuild even if the tag is unchanged
npm run sync -- --archive ./timezones.geojson.zip   # reuse an already-downloaded asset
npm run validate                                    # assertions over dist/
```

The unzipped upstream build is a ~170 MB single-line JSON document, so `npm run sync` raises the
Node heap. Whatever the source of the archive, its SHA-256 is checked against the release asset
before anything is parsed. Forcing a rebuild of a release that is already committed is a no-op: the
output is byte-identical, `generated_at` is left alone, and nothing shows up as a change.

## Validation

`scripts/validate.mjs` runs after every sync and again before every release. Publishing unvalidated
data fails the workflow. It asserts:

- Exactly four features, with exactly the four expected `tzid` values.
- Every geometry is a `Polygon` or `MultiPolygon` with closed, well-formed rings.
- `Asia/Makassar` still has its interior ring — otherwise the Oecusse assertion below would pass for
  the wrong reason.
- 15 points resolve to their expected zone: Jakarta, Medan, Sabang, Batam, Natuna, Pontianak,
  Makassar, Denpasar, Kupang, Nunukan, Jayapura, Merauke, and three mid-sea points.
- 10 points resolve to nothing: Kota Kinabalu, Kuching, Tawau, Dili, Oecusse, Vanimo, Singapore,
  Christmas Island, and two open-ocean points.
- `metadata.json` agrees with the data it describes — matching release tag, per-zone bboxes
  recomputed from the geometry, and the file's SHA-256.

Kota Kinabalu and Christmas Island are the load-bearing assertions. Both pass on the comprehensive
build and both fail on `-1970`, which is what stops a future maintainer from "simplifying" the
download to a smaller asset and quietly shipping Malaysian territory as Indonesian.

## No simplification

There is no mapshaper step and no second minified artifact. Simplifying an archipelago is exactly
where small islands silently vanish and land borders bleed across; not simplifying means the shipped
geometry is byte-for-byte upstream's. At 817 KB that trade is free. Revisit only if a future release
pushes the file past a few megabytes.

## Licensing

The code in this repository is MIT ([LICENSE](LICENSE)). Everything under `dist/` is Open Database
License 1.0 ([DATA-LICENSE](DATA-LICENSE)), because it derives from OpenStreetMap.

> Timezone boundaries from
> [timezone-boundary-builder](https://github.com/evansiroky/timezone-boundary-builder), derived from
> OpenStreetMap data, © OpenStreetMap contributors, ODbL 1.0.

Keep that attribution with any copy you distribute. It is also carried inside the GeoJSON file in the
top-level `attribution` property, so it survives being copied out of this repository.

Serving results computed from the data — returning a timezone for a coordinate in an API response —
produces a Produced Work, which requires attribution only. Redistributing the database itself
triggers share-alike, satisfied here by the repository being public under ODbL.
