"""Free source-backed news discovery. RSS/Atom first, GDELT for shortfalls.

No model or paid search participates in fetching/parsing/initial storage. Feed
excerpts are untrusted reports; publication dates are never event occurrence dates.
"""
from __future__ import annotations

import asyncio
import copy
import json
import re
import xml.etree.ElementTree as ET
from datetime import timedelta
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from urllib.parse import urlencode, urljoin

from app.v3.news_http import fetch_public,feed_url
from app.websearch.service import utc,iso,public_url
from app.jobs import run_db_thread

FIELDS=('technology','science','sport','arts','culture','food_travel')
DEFAULT_SOURCES=[
    {'id':'nasa','name':'NASA 新闻','url':'https://www.nasa.gov/news-release/feed/','field':'science','enabled':True},
    {'id':'science-daily','name':'ScienceDaily 科学','url':'https://www.sciencedaily.com/rss/all.xml','field':'science','enabled':True},
    {'id':'ithome','name':'IT之家','url':'https://www.ithome.com/rss/','field':'technology','enabled':True},
    {'id':'ars-tech','name':'Ars Technica','url':'https://feeds.arstechnica.com/arstechnica/index','field':'technology','enabled':True},
    {'id':'npr-sport','name':'NPR 体育','url':'https://feeds.npr.org/1055/rss.xml','field':'sport','enabled':True},
    {'id':'npr-arts','name':'NPR 艺术','url':'https://feeds.npr.org/1008/rss.xml','field':'arts','enabled':True},
    {'id':'npr-culture','name':'NPR 文化','url':'https://feeds.npr.org/1048/rss.xml','field':'culture','enabled':True},
    {'id':'npr-food','name':'NPR 饮食','url':'https://feeds.npr.org/1053/rss.xml','field':'food_travel','enabled':True},
]
_MEDIA='http://search.yahoo.com/mrss/'


def ensure(db):
    if getattr(db,'_news_feeds_ready',False):return
    with db._lock,db.conn:
        db.conn.execute('CREATE TABLE IF NOT EXISTS news_source_config(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL)')
        db.conn.execute("CREATE TABLE IF NOT EXISTS news_source_state(id TEXT PRIMARY KEY,url TEXT NOT NULL,status TEXT NOT NULL,checked_at TEXT NOT NULL,next_at TEXT NOT NULL,etag TEXT NOT NULL DEFAULT '',modified TEXT NOT NULL DEFAULT '',items TEXT NOT NULL DEFAULT '[]',reason TEXT NOT NULL DEFAULT '')")
    db._news_feeds_ready=True


def settings(db):
    ensure(db)
    with db._lock:row=db.conn.execute('SELECT value FROM news_source_config WHERE id=1').fetchone()
    return json.loads(row[0]) if row else {'sources':copy.deepcopy(DEFAULT_SOURCES),'gdelt_enabled':True}


def configure(db,values):
    policy=settings(db)
    if set(values)-{'sources','gdelt_enabled'}:raise ValueError('未知新闻源设置')
    if 'gdelt_enabled' in values:
        if type(values['gdelt_enabled']) is not bool:raise ValueError('GDELT 开关必须是布尔值')
        policy['gdelt_enabled']=values['gdelt_enabled']
    if 'sources' in values:
        sources=values['sources'];clean=[];seen=set()
        if not isinstance(sources,list) or len(sources)>24:raise ValueError('最多配置24个新闻源')
        for source in sources:
            if not isinstance(source,dict):raise ValueError('新闻源格式无效')
            key=source.get('id');name=source.get('name');field=source.get('field');enabled=source.get('enabled',True)
            if not isinstance(key,str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,60}',key) or key in seen or key=='gdelt':raise ValueError('新闻源 ID 必须唯一且只含字母、数字、下划线和连字符')
            if not isinstance(name,str) or not 1<=len(name.strip())<=100 or field not in FIELDS or type(enabled) is not bool:raise ValueError('请填写新闻源名称、有效领域和开关')
            url=feed_url(source.get('url'));seen.add(key)
            clean.append({'id':key,'name':name.strip(),'url':url,'field':field,'enabled':enabled})
        policy['sources']=clean
    with db._lock,db.conn:db.conn.execute('INSERT INTO news_source_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',(json.dumps(policy,ensure_ascii=False),))
    return policy


class _Plain(HTMLParser):
    def __init__(self):super().__init__(convert_charrefs=True);self.parts=[];self.images=[];self.skip=0
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style'):self.skip+=1
        if tag in ('p','div','br','li'):self.parts.append(' ')
        if tag=='img':self.images.extend(v for k,v in attrs if k=='src' and v)
    def handle_endtag(self,tag):
        if tag in ('script','style') and self.skip:self.skip-=1
    def handle_data(self,data):
        if not self.skip:self.parts.append(data)


def plain(value,maximum=1600):
    parser=_Plain();parser.feed(value or '')
    return re.sub(r'\s+',' ',''.join(parser.parts)).strip()[:maximum],parser.images


def _stamp(value):
    if not value:return ''
    try:return iso(utc(value))
    except (ValueError,TypeError):
        try:return iso(utc(parsedate_to_datetime(value)))
        except (ValueError,TypeError,OverflowError):return ''


def _get(node,names):
    for child in node:
        if child.tag.split('}')[-1] in names:
            text=''.join(child.itertext()).strip()
            if text:return text
    return ''


def parse_feed(raw,source,*,now=None):
    moment=utc(now)
    if len(raw)>2_000_000 or re.search(br'<!\s*(DOCTYPE|ENTITY)',raw.replace(b'\x00',b''),re.I):raise ValueError('unsafe_feed_xml')
    root=ET.fromstring(raw)
    if root.tag.split('}')[-1] not in ('rss','feed','RDF'):raise ValueError('not_a_news_feed')
    rows=[];seen=set()
    for entry in root.iter():
        if entry.tag.split('}')[-1] not in ('item','entry'):continue
        title,_=plain(_get(entry,{'title'}),160)
        link=_get(entry,{'link'})
        if not link:
            link=next((el.attrib.get('href','') for el in entry if el.tag.split('}')[-1]=='link' and el.attrib.get('rel','alternate')=='alternate'),'')
        link=public_url(urljoin(source['url'],link)) if link else ''
        if not title or not link or link in seen:continue
        stamp=_stamp(_get(entry,{'pubDate','published','date','updated'}))
        if stamp and (utc(stamp)>moment+timedelta(minutes=5) or utc(stamp)<moment-timedelta(days=7)):continue
        description,inline_images=plain(_get(entry,{'description','summary','encoded','content'}))
        images=[]
        for el in entry.iter():
            name=el.tag.split('}')[-1]
            if el.tag.startswith('{'+_MEDIA+'}') and name in ('thumbnail','content'):
                images.append(el.attrib.get('url',''))
            elif name=='enclosure' and el.attrib.get('type','').startswith('image/'):
                images.append(el.attrib.get('url',''))
        images.extend(inline_images)
        image_rows=[]
        for image in images:
            url=public_url(urljoin(link,image)) if image else ''
            if url and url not in [r['url'] for r in image_rows]:image_rows.append({'url':url,'source_url':link,'license':'unverified'})
        seen.add(link)
        rows.append({'title':title,'description':description or title,'url':link,'published_at':stamp,
            'tags':[source.get('field','culture')],'facts':{},'start_at':None,'end_at':None,
            'risk_state':'high_risk',
            'source_urls':[link],'source_name':source.get('name',''),'source_images':image_rows[:3],
            'evidence_kind':'publisher_feed_excerpt','field':source.get('field','culture')})
        if len(rows)>=40:break
    return rows


def _state(db,key,url):
    with db._lock:row=db.conn.execute('SELECT * FROM news_source_state WHERE id=? AND url=?',(key,url)).fetchone()
    return dict(row) if row else None


def _save(db,key,url,status,moment,items,*,headers=None,reason='',delay=900,prior=None):
    from app.jobs import check_job_cancelled
    check_job_cancelled();headers=headers or {};prior=prior or {}
    with db._lock,db.conn:
        db.conn.execute('INSERT OR REPLACE INTO news_source_state VALUES(?,?,?,?,?,?,?,?,?)',
            (key,url,status,iso(moment),iso(moment+timedelta(seconds=delay)),headers.get('etag',prior.get('etag',''))[:300],
             headers.get('last-modified',prior.get('modified',''))[:300],json.dumps(items,ensure_ascii=False),reason))


def _fresh(items,moment):
    return [item for item in items if not item.get('published_at') or moment-timedelta(days=7)<=utc(item['published_at'])<=moment+timedelta(minutes=5)]


def _rebind(items,source,moment):
    return [dict(item,tags=[source['field']],field=source['field'],source_name=source['name']) for item in _fresh(items,moment)]


async def _read_source(db,source,moment):
    from app.jobs import wait_for_background_capacity,check_job_cancelled,JobCancelled
    prior=await asyncio.to_thread(_state,db,source['id'],source['url'])
    if prior and utc(prior['next_at'])>moment:
        return _rebind(json.loads(prior['items']),source,moment) if prior['status']=='ok' else []
    headers={}
    if prior:
        if prior['etag']:headers['If-None-Match']=prior['etag']
        if prior['modified']:headers['If-Modified-Since']=prior['modified']
    try:
        await wait_for_background_capacity()
        code,body,response_headers=await fetch_public(source['url'],headers=headers)
        check_job_cancelled()
        if code==304 and prior:items=_rebind(json.loads(prior['items']),source,moment)
        elif code==200:items=parse_feed(body,source,now=moment)
        else:raise ValueError('http_'+str(code))
        await run_db_thread(_save,db,source['id'],source['url'],'ok',moment,items,headers=response_headers,prior=prior)
        return items
    except (asyncio.CancelledError,JobCancelled):raise
    except Exception as exc:
        reason='invalid_feed' if isinstance(exc,(ValueError,ET.ParseError)) else 'request_failed'
        await run_db_thread(_save,db,source['id'],source['url'],'unavailable',moment,[],reason=reason,delay=300)
        return []


async def _gdelt(db,weights,moment,limit):
    from app.jobs import wait_for_background_capacity,check_job_cancelled,JobCancelled
    endpoint='https://api.gdeltproject.org/api/v2/doc/doc'
    prior=await asyncio.to_thread(_state,db,'gdelt',endpoint)
    if prior and utc(prior['next_at'])>moment:return _fresh(json.loads(prior['items']),moment) if prior['status']=='ok' else []
    # Reserve before I/O so concurrent/manual jobs cannot bypass rate/backoff.
    await run_db_thread(_save,db,'gdelt',endpoint,'fetching',moment,[],delay=60)
    terms={'technology':'technology','science':'science','sport':'sport','arts':'arts','culture':'culture','food_travel':'travel'}
    fields=[k for k,v in weights.items() if v>0 and k in terms]
    query='('+' OR '.join(terms[k] for k in fields)+')' if fields else 'science'
    url=endpoint+'?'+urlencode({'query':query,'mode':'artlist','format':'json','maxrecords':min(50,max(5,limit)),'timespan':'24h','sort':'datedesc'})
    try:
        await wait_for_background_capacity()
        code,body,headers=await fetch_public(url,timeout=8)
        check_job_cancelled()
        if code==429:
            retry=headers.get('retry-after','300');delay=max(300,min(3600,int(retry))) if retry.isdigit() else 300
            await run_db_thread(_save,db,'gdelt',endpoint,'rate_limited',moment,[],reason='rate_limited',delay=delay)
            return []
        if code!=200:raise ValueError('gdelt_unavailable')
        data=json.loads(body);items=[]
        for row in data.get('articles',[])[:50]:
            title,_=plain(str(row.get('title') or ''),160);link=public_url(row.get('url'))
            if not title or not link:continue
            stamp=str(row.get('seendate') or '')
            try:stamp=iso(__import__('datetime').datetime.strptime(stamp,'%Y%m%dT%H%M%SZ').replace(tzinfo=__import__('datetime').timezone.utc))
            except ValueError:stamp=''
            image=public_url(row.get('socialimage'))
            tags=[field for field in fields if re.search(r'\b'+re.escape(terms[field])+r'\b',title,re.I)]
            items.append({'title':title,'description':title,'url':link,'published_at':'','observed_at':stamp,
                'risk_state':'high_risk',
                'tags':tags,'facts':{},'start_at':None,'end_at':None,'source_urls':[link],
                'source_name':str(row.get('domain') or 'GDELT')[:100],'field':tags[0] if tags else '',
                'evidence_kind':'news_index_headline','source_images':[{'url':image,'source_url':link,'license':'unverified'}] if image else []})
        await run_db_thread(_save,db,'gdelt',endpoint,'ok',moment,items,delay=900)
        return items
    except (asyncio.CancelledError,JobCancelled):raise
    except Exception:
        await run_db_thread(_save,db,'gdelt',endpoint,'unavailable',moment,[],reason='request_failed',delay=300)
        return []


def status(db):
    policy=settings(db)
    with db._lock:states={row['id']:dict(row) for row in db.conn.execute('SELECT * FROM news_source_state')}
    rows=[]
    for source in policy['sources']:
        value={k:v for k,v in states.get(source['id'],{}).items() if k in ('status','checked_at','next_at','reason')}
        if states.get(source['id'],{}).get('url')!=source['url']:value={}
        rows.append({**source,'status':'not_checked',**value})
    gdelt=states.get('gdelt',{})
    return {'sources':rows,'gdelt':{'enabled':policy['gdelt_enabled'],**{k:v for k,v in gdelt.items() if k in ('status','checked_at','next_at','reason')}}}


async def collect(db,*,limit,weights,now=None):
    ensure(db);policy=settings(db);moment=utc(now)
    sources=[s for s in policy['sources'] if s['enabled'] and weights.get(s['field'],0)>0]
    semaphore=asyncio.Semaphore(3)
    async def read(source):
        async with semaphore:return await _read_source(db,source,moment)
    groups=await asyncio.gather(*(read(source) for source in sources))
    items=[item for group in groups for item in group]
    def unseen(rows):
        from app.v3 import world_collection
        world_collection.ensure(db)
        with db._lock:
            identities={row[0] for row in db.conn.execute('SELECT identity FROM world_collection_seen')}
            titles={world_collection._identity(row[0]) for row in db.conn.execute('SELECT title FROM world_events')}
        return [row for row in rows if world_collection._source_key(row['url']) not in identities and world_collection._identity(row['title']) not in identities|titles]
    items=await asyncio.to_thread(unseen,items)
    if policy['gdelt_enabled'] and len({item['url'] for item in items})<limit:
        items.extend(await asyncio.to_thread(unseen,await _gdelt(db,weights,moment,limit)))
    # Weighted fair interleave; one prolific feed cannot consume all daily slots.
    by_field={field:[] for field in weights if weights[field]>0}
    for item in sorted(items,key=lambda item:item.get('published_at') or '',reverse=True):
        by_field.setdefault(item.get('field',''),[]).append(item)
    chosen=[];seen=set();counts={field:0 for field in by_field}
    while any(by_field.values()) and len(chosen)<200:
        field=min((field for field in by_field if by_field[field]),key=lambda field:counts[field]/max(.1,weights.get(field,1)))
        item=by_field[field].pop(0)
        if item['url'] in seen:continue
        seen.add(item['url']);counts[field]+=1;chosen.append(item)
    evidence=[{'url':item['url'],'title':item['title'],'content':item['description'],'published_at':item['published_at'],
               'source_name':item['source_name'],'evidence_kind':item['evidence_kind'],'source_images':item['source_images']} for item in chosen]
    health=status(db)
    successes=sum(s['status']=='ok' for s in health['sources'] if s['enabled'])+int(health['gdelt'].get('status')=='ok')
    return {'status':'ok' if chosen or successes else 'unavailable','items':chosen,
        'sources':evidence,'provider':'free_news','fetched_at':iso(moment),'cached':False,
        'source_counts':{'ok':successes,'failed':sum(s['status']=='unavailable' for s in health['sources'] if s['enabled'])},
        'attribution':'GDELT Project — https://www.gdeltproject.org/ (supplemental index)'}
