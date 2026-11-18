"""Admin search configuration, evidence preview and world-event operations."""
from __future__ import annotations

import asyncio
import json
from fastapi import APIRouter, Body, HTTPException, Request
from app.admin.api import deps
from app.websearch import config, service
from app.v3 import world_events,world_collection,content_budget

router=APIRouter(prefix="/world-search")


def database(request):
    db=deps.db(request)
    if db is None: raise HTTPException(503,"数据库未就绪")
    return db


def model(request):
    return getattr(getattr(deps.services(request),"engines",None),"llm",None)


def audit(request,action,target):
    request.state.audit_action=action
    request.state.audit_target=target
    request.state.audit_summary=action  # Never log search queries or key payloads.


@router.get("/config")
async def get_config(request:Request):
    return await asyncio.to_thread(config.load,database(request))


@router.put("/config")
async def save_config(request:Request,payload:dict=Body(...)):
    try: value=await asyncio.to_thread(config.save,database(request),payload)
    except ValueError as exc: raise HTTPException(400,str(exc)) from None
    audit(request,"world-search.config","world-search/config")
    return value


@router.post("/test")
async def test_search(request:Request,payload:dict=Body(default={})):
    query=str(payload.get("query") or "current public news").strip()[:250]
    try:
        with content_budget.scope(database(request)):
            result=await service.search(database(request),model(request),query,scope="admin:search-test",force=True)
    except content_budget.BudgetExhausted:
        result={"status":"budget_exhausted","sources":[]}
    audit(request,"world-search.test","world-search/test")
    return {"ok":result["status"]=="ok",**result}


@router.get("/events")
async def events(request:Request):
    return {"items":await asyncio.to_thread(world_events.list_events,database(request))}


@router.get('/collection')
async def collection_status(request:Request):
    result=await asyncio.to_thread(world_collection.status,database(request))
    queue=deps.queue(request)
    result['job']=None
    if queue is not None:
        def read():
            with queue.lock:
                row=queue.conn.execute("SELECT id,status,run_after,created_at,updated_at,result,last_error FROM background_jobs WHERE kind='content_generate' AND dedupe_key LIKE 'content_collect:%' ORDER BY (status IN ('queued','running','retry')) DESC,created_at DESC LIMIT 1").fetchone()
            if not row:return None
            value=dict(row);value['result']=queue._public_result(json.loads(value['result'] or '{}'))
            value['last_error']=str(value['last_error']).split(':',1)[0][:80]
            return value
        result['job']=await asyncio.to_thread(read)
    return result


@router.get('/news-sources')
async def news_sources(request:Request):
    from app.v3 import news_feeds
    db=database(request)
    return {'settings':await asyncio.to_thread(news_feeds.settings,db),'health':await asyncio.to_thread(news_feeds.status,db)}


@router.put('/news-sources')
async def save_news_sources(request:Request,payload:dict=Body(...)):
    from app.v3 import news_feeds
    try:value=await asyncio.to_thread(news_feeds.configure,database(request),payload)
    except ValueError as exc:raise HTTPException(400,str(exc)) from None
    audit(request,'world-news.sources','world-search/news-sources')
    return {'ok':True,'settings':value}


@router.put('/collection')
async def collection_config(request:Request,payload:dict=Body(...)):
    try:value=await asyncio.to_thread(world_collection.configure,database(request),payload)
    except ValueError as exc:raise HTTPException(400,str(exc)) from None
    audit(request,'world-collection.config','world-search/collection')
    return {'ok':True,'settings':value}


@router.post('/collect')
async def collect_now(request:Request):
    import time,uuid
    queue=deps.queue(request)
    if queue is None:raise HTTPException(503,'后台任务队列未就绪')
    def enqueue():
        with queue.lock:
            prior=queue.conn.execute("SELECT id FROM background_jobs WHERE kind='content_generate' AND dedupe_key LIKE 'content_collect:%' AND status IN ('queued','running','retry') ORDER BY created_at DESC LIMIT 1").fetchone()
            if prior:return prior[0]
            return queue.enqueue('content_generate',{'source':'collect','manual_key':uuid.uuid4().hex},dedupe_key=f'content_collect:{time.time_ns()}',priority=50)
    job_id=await asyncio.to_thread(enqueue)
    audit(request,'world-collection.run',job_id)
    return {'ok':True,'job_id':job_id}


@router.post("/events")
async def create_event(request:Request,payload:dict=Body(...)):
    try: value=await asyncio.to_thread(world_events.save_event,database(request),payload)
    except ValueError as exc: raise HTTPException(400,str(exc)) from None
    audit(request,"world-event.create","world-events/"+value["id"])
    return {"ok":True,"event":value}


@router.patch("/events/{event_id}")
async def update_event(request:Request,event_id:str,payload:dict=Body(...)):
    try: value=await asyncio.to_thread(world_events.save_event,database(request),payload,event_id=event_id)
    except ValueError as exc: raise HTTPException(400,str(exc)) from None
    audit(request,"world-event.update","world-events/"+event_id)
    return {"ok":True,"event":value}


@router.get("/events/{event_id}")
async def event_detail(request:Request,event_id:str):
    db=database(request)
    event=await asyncio.to_thread(world_events.get_event,db,event_id)
    if not event: raise HTTPException(404,"世界事件不存在")
    def read():
        matches=world_events.preview_matches(db,event_id)
        with db._lock:
            awareness=[dict(r) for r in db.conn.execute("SELECT * FROM world_event_awareness WHERE event_id=?",(event_id,))]
            publications=[dict(r) for r in db.conn.execute("SELECT * FROM world_event_publications WHERE event_id=? ORDER BY updated_at DESC LIMIT 100",(event_id,))]
            from app.v3 import publisher
            publisher.ensure(db)
            drafts=[publisher._row(row) for row in db.conn.execute("SELECT * FROM post_queue WHERE source_type='world' AND source_event_id LIKE ?",('world:'+event_id+':%',))]
            states={(row['persona_id'],row['payload'].get('world_evidence_key')):row for row in drafts}
            for publication in publications:
                queued=states.get((publication['persona_id'],publication['evidence_key']))
                if queued:
                    publication.update(status=queued['status'],reason=queued.get('reason') or '',post_id=queued['published_post_id'],updated_at=queued.get('updated_at') or queued['created_at'],queue_id=queued['id'])
        for item in awareness:item["reasons"]=json.loads(item["reasons"])
        return {"event":event,"matches":matches,"awareness":awareness,"publications":publications}
    return await asyncio.to_thread(read)


@router.post('/events/{event_id}/organize')
async def organize_event(request:Request,event_id:str):
    import time
    event=await asyncio.to_thread(world_events.get_event,database(request),event_id)
    if not event:raise HTTPException(404,'世界事件不存在')
    if (event.get('snapshot') or {}).get('provider')!='free_news':raise HTTPException(400,'此操作用于整理订阅新闻')
    queue=deps.queue(request)
    if queue is None:raise HTTPException(503,'后台任务队列未就绪')
    key=f'news_organize:{event_id}:{event["revision"]}'
    def enqueue():
        with queue.lock:
            prior=queue.conn.execute("SELECT id FROM background_jobs WHERE dedupe_key LIKE ? AND status IN ('queued','running','retry') LIMIT 1",(key+':%',)).fetchone()
            return prior[0] if prior else queue.enqueue('content_generate',{'source':'organize_news','event_ids':[event_id]},dedupe_key=key+':'+str(time.time_ns()),priority=70)
    job_id=await asyncio.to_thread(enqueue)
    audit(request,'world-news.organize',event_id)
    return {'ok':True,'job_id':job_id}


@router.post("/events/{event_id}/refresh")
async def refresh_event(request:Request,event_id:str):
    db=database(request)
    event=await asyncio.to_thread(world_events.get_event,db,event_id)
    if not event: raise HTTPException(404,"世界事件不存在")
    await asyncio.to_thread(world_events.refresh_matches,db,event_id)
    try:
        with content_budget.scope(db):result=await world_events.refresh_evidence(db,model(request),event)
    except content_budget.BudgetExhausted:raise HTTPException(429,'后台搜索预算已用完，保留待处理状态') from None
    audit(request,"world-event.refresh","world-events/"+event_id)
    return {"ok":True,"event":result}
