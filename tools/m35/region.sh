#!/usr/bin/env bash
# M3.5: build one Geofabrik region's venue tiles. Usage: region.sh <region> <outDir>
# e.g. region.sh us-northeast "$RUNNER_TEMP/tiles". Appends a timing row to
# $GITHUB_STEP_SUMMARY (or stdout) and writes <outDir>/stats.json.
set -euo pipefail
r="$1"
OUT="$2"
WORK="${WORK:-${RUNNER_TEMP:-/tmp}/m35-work}"
REPORT="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE="${GEOFABRIK_BASE:-https://download.geofabrik.de/north-america}"
mkdir -p "$WORK" "$OUT"
used_gb() { df --output=used -B1 / | tail -1 | awk '{printf "%.1f", $1/1e9}'; }
start_used=$(used_gb)

pbf="$WORK/region.osm.pbf"
t0=$(date +%s)
# Geofabrik transfers can stop part-way (curl exit 18), and the server refuses connections
# when too many arrive at once (curl exit 7). Resume rather than start over, backing off
# 1, 2, 4 and 8 minutes between attempts.
rm -f "$pbf"
wait_s=60
for attempt in 1 2 3 4 5; do
	curl -sSfL --retry 3 -C - -o "$pbf" "$BASE/$r-latest.osm.pbf" && break
	[ "$attempt" = 5 ] && { echo "download of $r failed after $attempt attempts" >&2; exit 1; }
	echo "download of $r failed (attempt $attempt); trying again in $wait_s s" >&2
	sleep "$wait_s"
	wait_s=$((wait_s * 2))
done
t1=$(date +%s)
size=$(du -h "$pbf" | cut -f1)
osmium tags-filter -O -o "$WORK/f.osm.pbf" "$pbf" \
	nwr/amenity=bar,pub,biergarten nwr/craft=brewery,cider,winery,meadery \
	nwr/microbrewery=yes nwr/shop=alcohol,beverages
osmium export -O -o "$WORK/f.geojsonseq" -f geojsonseq -a type,id \
	--geometry-types=point,linestring,polygon "$WORK/f.osm.pbf"
t2=$(date +%s)
peak=$(used_gb)
stats=$(node "$HERE/convert.mjs" "$OUT" < "$WORK/f.geojsonseq")
t3=$(date +%s)
rm -f "$pbf" "$WORK/f.osm.pbf" "$WORK/f.geojsonseq"
echo "$stats" > "$OUT/stats.json"
row=$(node -e '
const s=JSON.parse(process.argv[1]);
console.log([s.read,s.kept,s.tilesTouched].join(" | "))' "$stats")
{
	echo "| Region | Extract | Download | Filter + export | Convert | Disk used during build | Features | Venues kept | Tiles |"
	echo "|---|---|---|---|---|---|---|---|---|"
	echo "| $r | $size | $((t1-t0)) s | $((t2-t1)) s | $((t3-t2)) s | +$(awk -v a="$peak" -v b="$start_used" 'BEGIN{printf "%.1f", a-b}') GB | $row |"
} >> "$REPORT"
echo "$r: $stats" >&2
