#!/usr/bin/env bash
# M3.5 T1: measure the pre-built venue pipeline on North Carolina, then the five US
# sub-regions one at a time (deleted after use, as the real build will). Writes a Markdown
# report to $GITHUB_STEP_SUMMARY (or stdout). Measurement only; not the production build.
set -euo pipefail
WORK="${WORK:-$RUNNER_TEMP/m35}"
OUT="$WORK/tiles"
REPORT="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$WORK" "$OUT"
BASE=https://download.geofabrik.de/north-america
REGIONS=(us/north-carolina us-northeast us-south us-midwest us-west us-pacific)

used_gb() { df --output=used -B1 / | tail -1 | awk '{printf "%.1f", $1/1e9}'; }
peak=$(used_gb)
note_peak() { local u; u=$(used_gb); awk -v a="$u" -v b="$peak" 'BEGIN{exit !(a>b)}' && peak=$u || true; }
start_used=$(used_gb)

{
	echo "## M3.5 T1 measurements"
	echo
	echo "osmium $(osmium --version | head -1 | awk '{print $3}'), runner disk free at start: $(df -h --output=avail / | tail -1 | tr -d ' ')"
	echo
	echo "| Region | Extract | Download | Filter + export | Convert | Features | Venues kept | Tiles touched |"
	echo "|---|---|---|---|---|---|---|---|"
} >> "$REPORT"

total_start=$(date +%s)
for r in "${REGIONS[@]}"; do
	pbf="$WORK/region.osm.pbf"
	t0=$(date +%s)
	curl -sSfL --retry 3 -o "$pbf" "$BASE/$r-latest.osm.pbf"
	t1=$(date +%s); note_peak
	size=$(du -h "$pbf" | cut -f1)
	osmium tags-filter -O -o "$WORK/f.osm.pbf" "$pbf" \
		nwr/amenity=bar,pub,biergarten nwr/craft=brewery,cider,winery,meadery \
		nwr/microbrewery=yes nwr/shop=alcohol,beverages
	osmium export -O -o "$WORK/f.geojsonseq" -f geojsonseq -a type,id \
		--geometry-types=point,linestring,polygon "$WORK/f.osm.pbf"
	t2=$(date +%s); note_peak
	stats=$(node "$HERE/convert.mjs" "$OUT" < "$WORK/f.geojsonseq")
	t3=$(date +%s); note_peak
	rm -f "$pbf" "$WORK/f.osm.pbf" "$WORK/f.geojsonseq"
	read_n=$(echo "$stats" | node -e 'const s=JSON.parse(require("fs").readFileSync(0));console.log(s.read)')
	kept_n=$(echo "$stats" | node -e 'const s=JSON.parse(require("fs").readFileSync(0));console.log(s.kept)')
	tiles_n=$(echo "$stats" | node -e 'const s=JSON.parse(require("fs").readFileSync(0));console.log(s.tilesTouched)')
	echo "| $r | $size | $((t1-t0)) s | $((t2-t1)) s | $((t3-t2)) s | $read_n | $kept_n | $tiles_n |" >> "$REPORT"
	echo "$r: $stats" >&2
	# North Carolina was the warm-up; the US totals start fresh.
	if [ "$r" = us/north-carolina ]; then
		nc_tiles=$(find "$OUT" -name '*.json' | wc -l)
		nc_bytes=$(du -sb "$OUT" | cut -f1)
		nc_gz=$(find "$OUT" -name '*.json' -exec gzip -9 -c {} \; | wc -c)
		rm -rf "$OUT"; mkdir -p "$OUT"
	fi
done
total=$(( $(date +%s) - total_start ))

files=$(find "$OUT" -name '*.json' | wc -l)
bytes=$(du -sb "$OUT" | cut -f1)
gz=$(find "$OUT" -name '*.json' -exec gzip -9 -c {} \; | wc -c)
venues=$(node -e '
const fs=require("fs"),path=require("path");let n=0,max=0,maxName="";
for(const d of fs.readdirSync(process.argv[1]))for(const f of fs.readdirSync(path.join(process.argv[1],d))){
 const p=path.join(process.argv[1],d,f),s=fs.statSync(p).size;if(s>max){max=s;maxName=d+"/"+f}
 for(const l of Object.values(JSON.parse(fs.readFileSync(p,"utf8")).cells))n+=l.length}
console.log(n+" "+max+" "+maxName)' "$OUT")
read -r vcount maxbytes maxtile <<< "$venues"
{
	echo
	echo "**North Carolina alone:** $nc_tiles tiles, $((nc_bytes/1024)) KB raw, $((nc_gz/1024)) KB gzipped."
	echo
	echo "**US total (5 sub-regions, deduplicated at borders):** $vcount venues in $files tiles;"
	echo "$((bytes/1024/1024)) MB raw, $((gz/1024/1024)) MB gzipped; largest tile $maxtile at $((maxbytes/1024)) KB raw."
	echo
	echo "**Runtime:** ${total} s total for all six downloads and builds."
	echo "**Disk:** peak used $peak GB vs $start_used GB at start (+$(awk -v a="$peak" -v b="$start_used" 'BEGIN{printf "%.1f", a-b}') GB)."
} >> "$REPORT"
