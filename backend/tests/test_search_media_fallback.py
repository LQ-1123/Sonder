import pytest


@pytest.mark.asyncio
async def test_standard_tavily_unlicensed_hit_falls_back_to_verified_commons_metadata(tmp_path,monkeypatch):
    from app.v2.db import DB
    from app.v3.schema import ensure_schema
    from app.v3 import media,world_events
    from app.websearch import transports
    db=DB(str(tmp_path/'licensed.db'));db.init();ensure_schema(db,seed=False)
    event=world_events.save_event(db,{'title':'coffee discovery','description':'coffee research'})
    async def search(*args,**kwargs):return [{'url':'https://images.example.org/normal.jpg','description':'coffee discovery'}]
    async def metadata(client,url,params,**kwargs):
        assert 'commons.wikimedia.org' in url
        return {'query':{'pages':{'1':{'pageid':1,'title':'File:Coffee discovery.jpg','imageinfo':[{'url':'https://upload.wikimedia.org/a.jpg','descriptionurl':'https://commons.wikimedia.org/wiki/File:Coffee.jpg','extmetadata':{'LicenseShortName':{'value':'CC BY-SA 4.0'},'Artist':{'value':'Photographer'}}}]}}}}
    async def download(client,item,directory):
        assert item.license=='CC BY-SA 4.0' and item.author=='Photographer'
        return '/media/licensed.webp'
    monkeypatch.setattr(transports,'search_pool',lambda llm:True);monkeypatch.setattr(transports,'pooled_search',search)
    monkeypatch.setattr(media,'_get_json',metadata);monkeypatch.setattr(media,'download_image',download)
    paths=await media.resolve_world_media(db,None,event,str(tmp_path))
    assert paths==['/media/licensed.webp']
    record=db.conn.execute('SELECT source,license,source_url FROM media_library').fetchone()
    assert tuple(record)==('Wikimedia Commons','CC BY-SA 4.0','https://commons.wikimedia.org/wiki/File:Coffee.jpg')
    db.close()
