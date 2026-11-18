"""Deterministic residence timezone resolution; never infer a US/Brazil zone from nationality."""
from __future__ import annotations
import json
import unicodedata
from datetime import datetime,timedelta,timezone
from functools import lru_cache
from zoneinfo import ZoneInfo,available_timezones

def _key(value):
    return ''.join(char for char in unicodedata.normalize('NFKD',str(value or '')).casefold() if char.isalnum() and not unicodedata.combining(char))

_CITY_GROUPS={
 'Asia/Tokyo':'Tokyo|Osaka|Kyoto|Nagoya|Yokohama|東京|东京|大阪|京都|名古屋|横滨',
 'Asia/Seoul':'Seoul|Busan|Incheon|首尔|釜山|仁川',
 'Europe/Berlin':'Berlin|Leipzig|Munich|München|Hamburg|Frankfurt|柏林|莱比锡|慕尼黑|汉堡|法兰克福',
 'Europe/London':'London|Manchester|Birmingham|Edinburgh|Glasgow|伦敦|曼彻斯特|伯明翰|爱丁堡|格拉斯哥',
 'Europe/Dublin':'Dublin|Cork|Galway|都柏林|科克|戈尔韦',
 'America/Sao_Paulo':'São Paulo|Sao Paulo|Curitiba|Rio de Janeiro|Brasilia|Brasília|圣保罗|库里蒂巴|里约热内卢|巴西利亚',
 'Australia/Sydney':'Sydney|Canberra|悉尼|堪培拉',
 'Australia/Melbourne':'Melbourne|墨尔本', 'Australia/Brisbane':'Brisbane|布里斯班',
 'Australia/Perth':'Perth|珀斯','Australia/Adelaide':'Adelaide|阿德莱德','Australia/Darwin':'Darwin|达尔文',
 'America/Chicago':'Chicago|Austin|Dallas|Houston|芝加哥|奥斯汀|达拉斯|休斯敦',
 'America/Los_Angeles':'Los Angeles|San Francisco|Seattle|洛杉矶|旧金山|西雅图',
 'America/New_York':'New York|New York City|Boston|Miami|Washington DC|纽约|波士顿|迈阿密|华盛顿',
 'America/Denver':'Denver|丹佛','America/Phoenix':'Phoenix|菲尼克斯',
 'America/Toronto':'Toronto|Montreal|多伦多|蒙特利尔','America/Vancouver':'Vancouver|温哥华',
 'Asia/Shanghai':'Shanghai|Beijing|Guangzhou|Shenzhen|Chengdu|上海|北京|广州|深圳|成都',
 'Asia/Hong_Kong':'Hong Kong|香港','Asia/Taipei':'Taipei|台北','Asia/Singapore':'Singapore|新加坡',
 'Europe/Paris':'Paris|Lyon|巴黎|里昂','Europe/Rome':'Rome|Milan|Roma|Milano|罗马|米兰',
 'Europe/Madrid':'Madrid|Barcelona|马德里|巴塞罗那','Atlantic/Canary':'Las Palmas|拉斯帕尔马斯',
 'Europe/Lisbon':'Lisbon|Porto|Lisboa|里斯本|波尔图',
 'Asia/Kolkata':'Mumbai|New Delhi|Delhi|Kolkata|孟买|新德里|德里|加尔各答',
 'Asia/Dubai':'Dubai|Abu Dhabi|迪拜|阿布扎比','Pacific/Auckland':'Auckland|Wellington|奥克兰|惠灵顿',
}
_CITY_ZONES={_key(city):zone for zone,names in _CITY_GROUPS.items() for city in names.split('|')}
_COUNTRY_GROUPS={'Asia/Tokyo':'Japan|JP|日本','Asia/Seoul':'Korea|South Korea|KR|韩国','Europe/Berlin':'Germany|DE|德国',
 'Europe/London':'United Kingdom|UK|GB|英国','Europe/Dublin':'Ireland|IE|爱尔兰','Asia/Shanghai':'China|CN|中国',
 'Asia/Singapore':'Singapore|SG|新加坡','Europe/Paris':'France|FR|法国','Europe/Rome':'Italy|IT|意大利'}
_COUNTRY_ZONES={_key(name):zone for zone,names in _COUNTRY_GROUPS.items() for name in names.split('|')}
_DEFAULT_ZONES={'','utc','etc/utc','etc/gmt','gmt','z'}

@lru_cache(maxsize=1)
def _iana_cities():
    names={}
    for zone in sorted(available_timezones()):
        if '/' in zone and not zone.startswith(('Etc/','SystemV/','US/','Canada/')):
            names.setdefault(_key(zone.rsplit('/',1)[-1]),set()).add(zone)
    return {name:next(iter(zones)) for name,zones in names.items() if len(zones)==1}

def location_timezone(city,country=''):
    key=_key(str(city or '').split(',')[0])
    if key in _CITY_ZONES:return _CITY_ZONES[key]
    if key and key in _iana_cities():return _iana_cities()[key]
    # Only supported single modern civil zones; multi-zone countries need a city.
    return _COUNTRY_ZONES.get(_key(country)) if not key else None

def effective_timezone(persona,*,prefer_location=False):
    value=str(persona.get('timezone') or '').strip()
    inferred=location_timezone(persona.get('city'),persona.get('country'))
    if inferred and (prefer_location or value.casefold() in _DEFAULT_ZONES):return inferred
    try:ZoneInfo(value);return value
    except (KeyError,ValueError):return inferred or 'UTC'

def _safe_rebased_plan(person,day,entries,now):
    from app.v3 import daily_schedules as schedules
    try:return schedules.validate_entries(person,entries)
    except ValueError:pass
    # DST can make a previously valid 9h sleep last 10h. Keep safe authored
    # daytime activities within newly validated sleep bounds, filling any gaps.
    baseline=schedules.template(person,day,now=now)
    first,last=baseline[0],baseline[-1]
    wake=datetime.fromisoformat(first['end_at']);bed=datetime.fromisoformat(last['start_at'])
    cursor=wake;result=[first]
    for entry in sorted((e for e in entries if e['kind']!='sleep'),key=lambda e:e['start_at']):
        start=max(cursor,datetime.fromisoformat(entry['start_at']),wake)
        end=min(bed,datetime.fromisoformat(entry['end_at']))
        if end<=start:continue
        if start>cursor:result.append({'kind':'daily','title':'日常安排','start_at':cursor.isoformat(),'end_at':start.isoformat()})
        result.append({**entry,'start_at':start.isoformat(),'end_at':end.isoformat()});cursor=end
    if cursor<bed:result.append({'kind':'leisure','title':'兴趣与放松','start_at':cursor.isoformat(),'end_at':bed.isoformat()})
    result.append(last)
    return schedules.validate_entries(person,result)

def repair_legacy_timezones(db,*,now=None):
    """Archive and rebase only current/future plans; never touch conversations or historical days."""
    from app.v3 import daily_schedules as schedules
    schedules.ensure_schema(db)
    now=now or datetime.now(timezone.utc)
    changes=[];rewritten=0
    with db._lock,db.conn:
        db.conn.execute('CREATE TABLE IF NOT EXISTS role_timezone_repairs(persona_id TEXT PRIMARY KEY,old_timezone TEXT NOT NULL,new_timezone TEXT NOT NULL,snapshot TEXT NOT NULL,repaired_at TEXT NOT NULL)')
        tables={row[0] for row in db.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        roles=[dict(row) for row in db.conn.execute('SELECT * FROM personas')]
        for role in roles:
            old=str(role.get('timezone') or '')
            new=effective_timezone(role)
            if old==new:continue
            day=now.astimezone(ZoneInfo(new)).date().isoformat()
            rows=[dict(row) for row in db.conn.execute('SELECT * FROM role_daily_schedules WHERE persona_id=? AND local_date>=?',(role['id'],day))
                  if row['timezone']==old or str(row['timezone']).casefold() in _DEFAULT_ZONES]
            db.conn.execute('INSERT OR REPLACE INTO role_timezone_repairs VALUES(?,?,?,?,?)',(role['id'],old,new,json.dumps(rows,ensure_ascii=False),now.isoformat()))
            db.conn.execute('UPDATE personas SET timezone=? WHERE id=?',(new,role['id']))
            live=" AND owner_user_id NOT IN (SELECT user_id FROM account_deletions)" if 'account_deletions' in tables else ''
            if 'account_deleted_friends' in tables:live+=" AND id NOT IN (SELECT friend_id FROM account_deleted_friends)"
            db.conn.execute('UPDATE friends SET timezone=? WHERE persona_id=?'+live,(new,role['id']))
            if 'persona_schedules' in tables:db.conn.execute('UPDATE persona_schedules SET timezone=? WHERE persona_id=?',(new,role['id']))
            person={**role,'timezone':new}
            for row in rows:
                if row['source']=='template':entries=schedules.template(person,row['local_date'],now=now)
                else:
                    entries=[]
                    for entry in json.loads(row['entries']):
                        item={key:value for key,value in entry.items() if key!='id'}
                        for field in ('start_at','end_at'):
                            try:previous_zone=ZoneInfo(row['timezone'] or 'UTC')
                            except (KeyError,ValueError):previous_zone=timezone.utc
                            local=datetime.fromisoformat(entry[field].replace('Z','+00:00')).astimezone(previous_zone)
                            item[field]=(schedules.local_time(local.date().isoformat(),local.strftime('%H:%M'),new)+timedelta(seconds=local.second,microseconds=local.microsecond)).isoformat()
                        entries.append(item)
                    entries=_safe_rebased_plan(person,row['local_date'],entries,now)
                db.conn.execute('UPDATE role_daily_schedules SET timezone=?,entries=?,revision=revision+1,generated_at=? WHERE persona_id=? AND local_date=?',(new,json.dumps(schedules.stable_entries(role['id'],entries),ensure_ascii=False),now.isoformat(),role['id'],row['local_date']))
                rewritten+=1
            if not db.conn.execute('SELECT 1 FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(role['id'],day)).fetchone():
                entries=schedules.stable_entries(role['id'],schedules.template(person,day,now=now))
                db.conn.execute('INSERT INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at) VALUES(?,?,?,?,?,?)',(role['id'],day,new,json.dumps(entries,ensure_ascii=False),'template',now.isoformat()))
                rewritten+=1
            changes.append({'persona_id':role['id'],'old_timezone':old,'timezone':new})
        if 'workshop_drafts' in tables:
            for row in db.conn.execute("SELECT id,payload FROM workshop_drafts WHERE status='draft'").fetchall():
                payload=json.loads(row['payload'])
                old=str(payload.get('timezone') or '')
                new=location_timezone(payload.get('city'),payload.get('country'))
                if new and old.casefold() in _DEFAULT_ZONES and old!=new:
                    payload['timezone']=new
                    payload.pop('schedule_entries',None)
                    db.conn.execute("UPDATE workshop_drafts SET payload=?,revision=revision+1,preview_revision=-1,preview='{}' WHERE id=?",(json.dumps(payload,ensure_ascii=False),row['id']))
    return {'updated':len(changes),'schedules_rewritten':rewritten,'changes':changes}
