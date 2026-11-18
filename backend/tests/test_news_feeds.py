import asyncio
import json
import socket

import httpx
import pytest

from app.v2.db import DB


@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/'news.db'));value.init()
    yield value
    value.close()


RSS=b'''<rss xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Science</title><item>
<title>New telescope results</title><link>https://publisher.example/news/result?utm_source=rss</link>
<description><![CDATA[<p>Researchers published <b>new results</b>.</p><script>bad()</script>]]></description>
<pubDate>Tue, 17 Nov 2026 07:00:00 GMT</pubDate><media:thumbnail url="https://publisher.example/image.jpg" />
</item></channel></rss>'''


def test_rss_has_plain_text_evidence_time_tags_and_unlicensed_image_reference():
    from app.v3 import news_feeds
    rows=news_feeds.parse_feed(RSS,{'id':'science','name':'Science','url':'https://publisher.example/rss','field':'science'},now='2026-11-17T08:00:00Z')
    assert len(rows)==1
    row=rows[0]
    assert row['title']=='New telescope results'
    assert row['description']=='Researchers published new results.'
    assert row['published_at']=='2026-11-17T07:00:00+00:00'
    assert row['start_at'] is None and row['facts']=={}
    assert row['tags']==['science']
    assert row['source_images']==[{'url':'https://publisher.example/image.jpg','source_url':row['url'],'license':'unverified'}]


def test_atom_relative_urls_and_unknown_or_future_dates_do_not_invent_event_time():
    from app.v3 import news_feeds
    raw=b'''<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Fresh development</title>
    <link href="/news/one"/><summary>Short report.</summary><published>2026-11-17T07:00:00Z</published></entry>
    <entry><title>Future</title><link href="/future"/><published>2099-01-01T00:00:00Z</published></entry>
    </feed>'''
    rows=news_feeds.parse_feed(raw,{'id':'tech','name':'Tech','field':'technology','url':'https://publisher.example/feed'},now='2026-11-17T08:00:00Z')
    assert len(rows)==1 and rows[0]['url']=='https://publisher.example/news/one'
    assert rows[0]['start_at'] is None


def test_xml_entities_and_nonfeed_documents_are_rejected():
    from app.v3 import news_feeds
    for raw in (b'<!DOCTYPE rss [<!ENTITY local SYSTEM "file:///etc/passwd">]><rss>&local;</rss>',b'<html><body>upstream error</body></html>'):
        with pytest.raises(ValueError):news_feeds.parse_feed(raw,{'url':'https://publisher.example/rss'},now='2026-11-17T08:00:00Z')


def test_source_configuration_validates_and_persists(db):
    from app.v3 import news_feeds
    assert len(news_feeds.settings(db)['sources'])>=6
    result=news_feeds.configure(db,{'gdelt_enabled':False,'sources':[{'id':'one','name':'One','field':'science','url':'https://publisher.example/rss','enabled':True}]})
    assert result==news_feeds.settings(db)
    for url in ('http://127.0.0.1/feed','https://localhost/rss','https://10.0.0.1/rss','https://name:secret@publisher.example/rss'):
        with pytest.raises(ValueError):news_feeds.configure(db,{'sources':[{'id':'one','name':'One','field':'science','url':url,'enabled':True}]})


async def test_dns_private_resolution_is_blocked_before_http(monkeypatch):
    from app.v3 import news_feeds
    monkeypatch.setattr(socket,'getaddrinfo',lambda *a,**k:[(socket.AF_INET,socket.SOCK_STREAM,6,'',('127.0.0.1',443))])
    with pytest.raises(ValueError):await news_feeds.fetch_public('https://publisher.example/rss')


async def test_partial_source_failure_keeps_success_and_reuses_cache_without_model(db,monkeypatch):
    from app.v3 import news_feeds
    news_feeds.configure(db,{'gdelt_enabled':False,'sources':[
        {'id':'good','name':'Good','field':'science','url':'https://publisher.example/good','enabled':True},
        {'id':'bad','name':'Bad','field':'sport','url':'https://publisher.example/bad','enabled':True}]})
    calls=[]
    async def fetch(url,**kwargs):
        calls.append(url)
        if url.endswith('bad'):raise TimeoutError()
        return 200,RSS,{'etag':'v1'}
    monkeypatch.setattr(news_feeds,'fetch_public',fetch)
    first=await news_feeds.collect(db,limit=10,weights={'science':1,'sport':1},now='2026-11-17T08:00:00Z')
    second=await news_feeds.collect(db,limit=10,weights={'science':1,'sport':1},now='2026-11-17T08:01:00Z')
    assert len(first['items'])==len(second['items'])==1
    assert len(calls)==2
    state=news_feeds.status(db)
    assert {source['id']:source['status'] for source in state['sources']}=={'good':'ok','bad':'unavailable'}


async def test_gdelt_is_supplemental_and_rate_limited_with_backoff(db,monkeypatch):
    from app.v3 import news_feeds
    news_feeds.configure(db,{'sources':[],'gdelt_enabled':True})
    calls=[]
    async def fetch(url,**kwargs):calls.append(url);return 429,b'',{'retry-after':'300'}
    monkeypatch.setattr(news_feeds,'fetch_public',fetch)
    await news_feeds.collect(db,limit=10,weights={'science':1},now='2026-11-17T08:00:00Z')
    await news_feeds.collect(db,limit=10,weights={'science':1},now='2026-11-17T08:01:00Z')
    assert len(calls)==1
    assert news_feeds.status(db)['gdelt']['status']=='rate_limited'


async def test_seen_rss_items_do_not_suppress_gdelt_shortfall(db,monkeypatch):
    from app.v3 import news_feeds,world_collection
    world_collection.ensure(db)
    with db._lock,db.conn:db.conn.execute('INSERT INTO world_collection_seen VALUES(?,?,?)',(world_collection._source_key('https://publisher.example/news/result?utm_source=rss'),'prior','2026-11-17T07:00:00Z'))
    news_feeds.configure(db,{'gdelt_enabled':True,'sources':[{'id':'good','name':'Good','field':'science','url':'https://publisher.example/rss','enabled':True}]})
    calls=[]
    async def fetch(url,**kwargs):
        calls.append(url)
        if 'gdeltproject' in url:return 200,json.dumps({'articles':[{'title':'Another science report','url':'https://another.example/new','seendate':'20261117T070000Z'}]}).encode(),{}
        return 200,RSS,{}
    monkeypatch.setattr(news_feeds,'fetch_public',fetch)
    result=await news_feeds.collect(db,limit=1,weights={'science':1},now='2026-11-17T08:00:00Z')
    assert len(calls)==2
    assert [row['title'] for row in result['items']]==['Another science report']


async def test_source_metadata_edit_applies_to_cached_articles(db,monkeypatch):
    from app.v3 import news_feeds
    source={'id':'one','name':'Original','field':'science','url':'https://publisher.example/rss','enabled':True}
    news_feeds.configure(db,{'sources':[source],'gdelt_enabled':False})
    calls=[]
    async def fetch(*args,**kwargs):
        calls.append(1)
        return (200,RSS,{'etag':'v1'}) if len(calls)==1 else (304,b'',{})
    monkeypatch.setattr(news_feeds,'fetch_public',fetch)
    await news_feeds.collect(db,limit=1,weights={'science':1},now='2026-11-17T08:00:00Z')
    news_feeds.configure(db,{'sources':[dict(source,name='Changed',field='technology')]})
    for stamp in ('08:01:00','08:16:00'):
        result=await news_feeds.collect(db,limit=1,weights={'technology':1},now='2026-11-17T'+stamp+'Z')
        assert result['items'][0]['tags']==['technology'] and result['items'][0]['source_name']=='Changed'


async def test_optional_organizer_failure_keeps_original_news_and_marks_pending(db,monkeypatch):
    from app.v3 import world_events,news_organize
    from app.v3.schema import ensure_schema
    ensure_schema(db,seed=False)
    event=world_events.save_event(db,{'title':'Source title','description':'A report with explicit source text.','sources':[{'url':'https://publisher.example/article','content':'Source text.'}]})
    with db._lock,db.conn:db.conn.execute('UPDATE world_events SET snapshot=? WHERE id=?',(json.dumps({'provider':'free_news','status':'ok','sources':event['sources'],'source_images':[],'fetched_at':'2026-11-17T08:00:00Z'}),event['id']))
    class Model:
        uses_mock=False
        calls=0
        async def complete_json(self,*args,**kwargs):self.calls+=1;return 'broken JSON'
    model=Model();result=await news_organize.run(db,model,event['id'])
    current=world_events.get_event(db,event['id'])
    assert result['status']=='failed' and current['title']=='Source title'
    assert current['snapshot']['processing_state']=='pending'
    assert model.calls==1


async def test_optional_organizer_updates_one_event_preserving_sources_and_review(db):
    from app.v3 import world_events,news_organize
    from app.v3.schema import ensure_schema
    ensure_schema(db,seed=False)
    event=world_events.save_event(db,{'title':'Source title','description':'Source summary','sources':[{'url':'https://publisher.example/article','content':'Researchers reported a signal.'}]})
    original={'provider':'free_news','status':'ok','sources':event['sources'],'source_images':[{'url':'https://publisher.example/image.jpg','license':'unverified'}],'fetched_at':'2026-11-17T08:00:00Z'}
    with db._lock,db.conn:db.conn.execute('UPDATE world_events SET snapshot=? WHERE id=?',(json.dumps(original),event['id']))
    class Model:
        uses_mock=False
        async def complete_json(self,*args,**kwargs):return {'title':'New title','description':'Translated summary','tags':['science'],'facts':{'subjects':'Researchers','result':'invented victory'}}
    result=await news_organize.run(db,Model(),event['id'])
    current=world_events.get_event(db,event['id'])
    assert result['status']=='done' and current['title']=='New title'
    assert current['sources']==original['sources'] and current['source_images']==original['source_images']
    assert current['facts']['subjects']=='Researchers' and current['facts']['result'] is None
    assert current['risk_state']=='high_risk' and current['snapshot']['processing_state']=='organized'


async def test_dns_pinning_and_redirect_private_target_are_verified(monkeypatch):
    from app.v3 import news_http
    def resolve(host,*args,**kwargs):return [(socket.AF_INET,socket.SOCK_STREAM,6,'',('8.8.8.8' if host=='publisher.example' else '127.0.0.1',443))]
    monkeypatch.setattr(socket,'getaddrinfo',resolve)
    calls=[]
    def respond(request):
        calls.append(request)
        assert request.url.host=='8.8.8.8' and request.headers['Host']=='publisher.example'
        assert request.extensions['sni_hostname']=='publisher.example'
        return httpx.Response(302,headers={'location':'https://internal.example/rss'})
    original=httpx.AsyncClient
    monkeypatch.setattr(news_http.httpx,'AsyncClient',lambda **kwargs:original(transport=httpx.MockTransport(respond),**kwargs))
    with pytest.raises(ValueError):await news_http.fetch_public('https://publisher.example/rss')
    assert len(calls)==1


def test_article_identity_query_parameters_are_retained_but_tracking_is_removed():
    from app.v3.world_collection import _source_key
    assert _source_key('https://site.example/?p=1')!=_source_key('https://site.example/?p=2')
    assert _source_key('https://site.example/?p=1&utm_source=rss')==_source_key('https://site.example/?p=1')
