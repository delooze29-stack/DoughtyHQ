"""Netflix's own weekly UK Top 10 (films and series), from the data file Netflix publishes every Tuesday.
Writes tv/netflix-top10.json. If the download fails, the old file is left as it is."""
import csv, io, json, os, sys, urllib.request

URL = 'https://www.netflix.com/tudum/top10/data/all-weeks-countries.tsv'
OUT = os.path.join(os.path.dirname(__file__), '..', 'tv', 'netflix-top10.json')

def main():
    try:
        req = urllib.request.Request(URL, headers={'User-Agent': 'Mozilla/5.0 (Doughty HQ family app)'})
        raw = urllib.request.urlopen(req, timeout=120).read().decode('utf-8-sig')
    except Exception as e:
        print('Netflix Top 10 download failed:', e); return
    rows = [r for r in csv.DictReader(io.StringIO(raw), delimiter='\t') if r.get('country_iso2') == 'GB']
    if not rows: print('No UK rows found'); return
    week = max(r['week'] for r in rows)
    out = {'week': week, 'films': [], 'tv': []}
    for r in sorted((r for r in rows if r['week'] == week), key=lambda r: int(r['weekly_rank'])):
        item = {'rank': int(r['weekly_rank']), 'title': r['show_title'], 'season': r.get('season_title') or '',
                'weeks': int(r.get('cumulative_weeks_in_top_10') or 0)}
        (out['films'] if r['category'].lower().startswith('film') else out['tv']).append(item)
    with open(OUT, 'w') as f: json.dump(out, f, separators=(',', ':'), ensure_ascii=False)
    print('Netflix UK Top 10 for week ending', week, len(out['films']), 'films', len(out['tv']), 'series')

if __name__ == '__main__':
    main()
