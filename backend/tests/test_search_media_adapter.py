import pytest
from types import SimpleNamespace


@pytest.mark.asyncio
async def test_websearch_images_require_explicit_license_and_source(monkeypatch):
    from app.v3.media import WebSearchImageAdapter
    from app.websearch import transports
    async def fake(*args,**kwargs):
        assert kwargs['images'] is True
        return [
            {'url':'https://images.example.org/a.jpg','description':'coffee cup','license':'CC0','source_url':'https://example.org/a'},
            {'url':'https://images.example.org/unlicensed.jpg','description':'coffee cup'},
            {'url':'http://127.0.0.1/a.jpg','license':'CC0','source_url':'https://example.org/a'},
        ]
    monkeypatch.setattr(transports,'pooled_search',fake)
    monkeypatch.setattr(transports,'search_pool',lambda llm:True)
    monkeypatch.setattr(__import__('app.websearch.config',fromlist=['load']),'load',lambda db:{'enabled':True,'timeout_seconds':5})
    rows=await WebSearchImageAdapter(SimpleNamespace(),SimpleNamespace()).search(None,'coffee cup')
    assert len(rows)==1
    assert rows[0].license=='CC0'
    assert rows[0].page_url=='https://example.org/a'


@pytest.mark.asyncio
async def test_world_media_resolver_downloads_and_registers_evidence_in_existing_library(tmp_path,monkeypatch):
    from app.v2.db import DB
    from app.v3.schema import ensure_schema
    from app.v3 import media,world_events
    db=DB(str(tmp_path/'images.db'));db.init();ensure_schema(db,seed=False)
    event=world_events.save_event(db,{'title':'coffee discovery','description':'new coffee research','tags':['coffee']})
    async def search(*args,**kwargs):
        return [media.MediaItem('search:a','WebSearch','coffee cup',license='CC0',page_url='https://example.org/a',image_url='https://images.example.org/a.jpg')]
    async def download(*args,**kwargs):return '/media/test.webp'
    monkeypatch.setattr(media.WebSearchImageAdapter,'search',search)
    monkeypatch.setattr(media,'download_image',download)
    paths=await media.resolve_world_media(db,None,event,str(tmp_path))
    assert paths==['/media/test.webp']
    assert world_events.get_event(db,event['id'])['media']==paths
    assert db.conn.execute('SELECT license,source_url FROM media_library WHERE path=?',(paths[0],)).fetchone()[:]==('CC0','https://example.org/a')
    db.close()
