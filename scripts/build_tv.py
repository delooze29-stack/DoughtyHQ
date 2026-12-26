"""Builds the Doughty HQ TV guide: trims the free Freeview EPG (github.com/dp247/Freeview-EPG)
down to the main channels and writes one small JSON file per day into tv/."""
import json, os, sys, urllib.request, xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

SRC = 'https://raw.githubusercontent.com/dp247/Freeview-EPG/master/epg.xml'
UK = ZoneInfo('Europe/London')
# (id in the EPG, name shown in the app, main channel?)  Regions picked for Buxton
CHANNELS = [
    ('BBCOneNorthWest.uk', 'BBC One', 1), ('BBCTwoHD.uk', 'BBC Two', 1), ('ITV1Granada.uk', 'ITV1', 1), ('Channel4North.uk', 'Channel 4', 1), ('5.uk', '5', 1),
    ('BBCThreeHD.uk', 'BBC Three', 0), ('BBCFourHD.uk', 'BBC Four', 0), ('ITV2.uk', 'ITV2', 0), ('ITV3.uk', 'ITV3', 0), ('ITV4.uk', 'ITV4', 0),
    ('E4.uk', 'E4', 0), ('More4.uk', 'More4', 0), ('Film4.uk', 'Film4', 0), ('SkyMix.uk', 'Sky Mix', 0), ('UAndDave.uk', 'U&Dave', 0),
    ('UAndDrama.uk', 'U&Drama', 0), ('UAndW.uk', 'U&W', 0), ('UAndYesterday.uk', 'U&Yesterday', 0), ('UAndEden.uk', 'U&Eden', 0), ('5USA.uk', '5USA', 0),
    ('5Star.uk', '5Star', 0), ('5Action.uk', '5Action', 0), ('5Drama.uk', '5Drama', 0), ('QuestHD.uk', 'Quest', 0), ('Really.uk', 'Really', 0),
    ('SkyArts.uk', 'Sky Arts', 0), ('GreatMystery.uk', 'GREAT! Mystery', 0), ('GreatTV.uk', 'GREAT! tv', 0), ('CBBC.uk', 'CBBC', 0), ('CBeebies.uk', 'CBeebies', 0),
    ('BBCNews.uk', 'BBC News', 0), ('SkyNews.uk', 'Sky News', 0),
]
IDX = {cid: i for i, (cid, _, _) in enumerate(CHANNELS)}

def when(s):
    return datetime.strptime(s, '%Y%m%d%H%M%S %z').astimezone(UK)

def main(out='tv', src=None):
    data = open(src, 'rb').read() if src else urllib.request.urlopen(SRC, timeout=120).read()
    root = ET.fromstring(data)
    logos = {c.get('id'): (c.find('icon').get('src') if c.find('icon') is not None else '') for c in root.findall('channel')}
    days = {}
    for p in root.findall('programme'):
        ci = IDX.get(p.get('channel'))
        if ci is None: continue
        a, b = when(p.get('start')), when(p.get('stop'))
        icon = p.find('icon')
        row = {'c': ci, 's': a.strftime('%H:%M'), 'e': b.strftime('%H:%M'), 'm': int((b - a).total_seconds() // 60), 't': (p.findtext('title') or '').strip()}
        d = (p.findtext('desc') or '').strip()
        if d: row['d'] = d[:220]
        sub = (p.findtext('sub-title') or '').strip()
        if sub: row['u'] = sub[:80]
        if icon is not None and icon.get('src'): row['i'] = icon.get('src')
        days.setdefault(a.strftime('%Y-%m-%d'), []).append(row)
    os.makedirs(out, exist_ok=True)
    chans = [{'n': n, 'main': m, 'logo': logos.get(cid, '')} for cid, n, m in CHANNELS]
    today = datetime.now(UK).strftime('%Y-%m-%d')
    for f in os.listdir(out):   # tidy away old days
        if f.endswith('.json') and f[:10] < today and f != 'index.json': os.remove(os.path.join(out, f))
    for day, rows in days.items():
        if day < today: continue
        rows.sort(key=lambda r: (r['c'], r['s']))
        with open(os.path.join(out, day + '.json'), 'w') as fh:
            json.dump({'day': day, 'built': datetime.now(UK).isoformat(timespec='minutes'), 'channels': chans, 'p': rows}, fh, separators=(',', ':'), ensure_ascii=False)
    with open(os.path.join(out, 'index.json'), 'w') as fh:
        json.dump({'built': datetime.now(UK).isoformat(timespec='minutes'), 'days': sorted(d for d in days if d >= today)}, fh)
    print('days', sorted(d for d in days if d >= today), 'rows', sum(len(v) for k, v in days.items() if k >= today))

if __name__ == '__main__':
    main(src=sys.argv[1] if len(sys.argv) > 1 else None)
