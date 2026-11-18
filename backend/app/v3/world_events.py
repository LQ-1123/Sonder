"""Public events create awareness, never invented attendance or personal history."""
from __future__ import annotations

import asyncio
import hashlib
import json
import random
import re
import sqlite3
import uuid
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from app.websearch.service import utc, iso


def evidence_digest(snapshot):
    sources=sorted([[source.get('url'),source.get('content')] for source in snapshot.get('sources',[])],key=lambda item:(str(item[0]),str(item[1])))
    return hashlib.sha256(json.dumps(sources,ensure_ascii=False).encode()).hexdigest()[:20]

ALIASES = {
    "league_of_legends": ("league of legends", "英雄联盟", "lol", "电竞", "esports", "电子竞技"),
    "gaming": ("gaming", "video games", "游戏", "gamer"),
    "football": ("football", "soccer", "足球", "世界杯", "world cup"),
    "basketball": ("basketball", "nba", "篮球"),
    "technology": ("technology", "tech", "科技", "人工智能", "artificial intelligence"),
    "music": ("music", "音乐", "concert", "演唱会"),
    "film": ("cinema", "movies", "film", "电影"),
    "books": ("books", "reading", "literature", "阅读", "文学"),
    "food": ("food", "cooking", "baking", "美食", "烹饪"),
    "travel": ("travel", "旅行", "旅游"),
    "science": ("science", "科学", "astronomy", "天文"),
}


def ensure(db):
    if getattr(db, "_world_events_ready", False): return
    with db._lock, db.conn:
        db.conn.executescript("""
        CREATE TABLE IF NOT EXISTS world_events (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL,
            tags TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
            timezone TEXT NOT NULL, location TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
            minimum_score INTEGER NOT NULL DEFAULT 40, search_enabled INTEGER NOT NULL DEFAULT 1,
            revision INTEGER NOT NULL DEFAULT 1, snapshot TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS world_event_versions (
            event_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL,
            PRIMARY KEY(event_id,revision)
        );
        CREATE TABLE IF NOT EXISTS world_event_awareness (
            event_id TEXT NOT NULL, persona_id TEXT NOT NULL, score REAL NOT NULL,
            reasons TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'aware',
            known_at TEXT NOT NULL, PRIMARY KEY(event_id,persona_id)
        );
        CREATE TABLE IF NOT EXISTS world_event_publications (
            event_id TEXT NOT NULL, persona_id TEXT NOT NULL, evidence_key TEXT NOT NULL,
            status TEXT NOT NULL, post_id TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
            attempts INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
            PRIMARY KEY(event_id,persona_id,evidence_key)
        );
        CREATE TABLE IF NOT EXISTS world_event_scan_cursor(name TEXT PRIMARY KEY,event_id TEXT NOT NULL);
        """)
        existing={r[1] for r in db.conn.execute("PRAGMA table_info(world_events)")}
        for name,kind in {"facts":"TEXT","sources":"TEXT","canonical_key":"TEXT","risk_state":"TEXT","collected_at":"TEXT","media":"TEXT"}.items():
            if name not in existing: db.conn.execute(f"ALTER TABLE world_events ADD COLUMN {name} {kind}")
        db.conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS uq_world_event_canonical ON world_events(canonical_key) WHERE canonical_key IS NOT NULL AND canonical_key<>''")
        db._world_events_ready = True


def _item(row):
    data = dict(row)
    for key,default in (("tags",[]),("snapshot",{}),("facts",{}),("sources",[]),("media",[])):
        data[key] = json.loads(data.get(key) or json.dumps(default))
    data["starts_at"] = data["starts_at"] or None
    data["ends_at"] = data["ends_at"] or None
    data["search_enabled"] = bool(data["search_enabled"])
    data['source_images']=data['snapshot'].get('source_images',[])
    data['processing_state']=data['snapshot'].get('processing_state','')
    return data


def get_event(db, event_id):
    ensure(db)
    with db._lock: row = db.conn.execute("SELECT * FROM world_events WHERE id=?", (event_id,)).fetchone()
    return _item(row) if row else None


def list_events(db):
    ensure(db)
    with db._lock: rows = db.conn.execute("SELECT * FROM world_events ORDER BY COALESCE(NULLIF(starts_at,''),NULLIF(collected_at,''),created_at) DESC,created_at DESC,id DESC LIMIT 200").fetchall()
    return [_item(row) for row in rows]


def local_time(value, zone):
    stamp = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        z = ZoneInfo(zone)
        local = stamp.replace(tzinfo=z)
        if local.astimezone(timezone.utc).astimezone(z).replace(tzinfo=None) != stamp:
            raise ValueError("该当地时间不存在，请检查夏令时")
        if local.utcoffset() != stamp.replace(tzinfo=z, fold=1).utcoffset():
            raise ValueError("该时间有夏令时歧义，请显式填写 UTC 偏移")
        stamp = local
    return iso(stamp)


def save_event(db, payload, *, event_id=None, commit=True):
    ensure(db)
    if not isinstance(payload, dict): raise ValueError("事件必须是对象")
    old = get_event(db, event_id) if event_id else None
    if old:
        from app.v3 import publisher
        publisher.ensure(db)
    if event_id and old is None: raise ValueError("世界事件不存在")
    data = {**(old or {}), **payload}
    title, description = str(data.get("title") or "").strip(), str(data.get("description") or "").strip()
    if not title or len(title) > 160 or not description or len(description) > 1600:
        raise ValueError("标题必填且不超过160字；简述必填且不超过1600字")
    zone = str(data.get("timezone") or "Asia/Shanghai")
    try:
        ZoneInfo(zone)
        start_value=payload.get("start_at",data.get("starts_at"))
        end_value=payload.get("end_at",data.get("ends_at"))
        if start_value == "" or end_value == "": raise ValueError("empty explicit date")
        start=local_time(start_value,zone) if start_value else None
        end=local_time(end_value,zone) if end_value else None
    except Exception as exc:
        raise ValueError("开始和结束时间必须有效，并填写正确时区") from exc
    if start and end and utc(end) <= utc(start): raise ValueError("结束时间必须晚于开始时间")
    tags = data.get("tags") or []
    if not isinstance(tags, list) or len(tags) > 24 or any(not isinstance(x, str) or len(x) > 60 for x in tags):
        raise ValueError("标签必须是最多24项的文字数组")
    tags = list(dict.fromkeys(x.strip() for x in tags if x.strip()))
    if not old or any(key in payload for key in ('title','description','facts')):
        factual_text = _text([title, description, data.get('facts') or {}])
        inferred = sorted(topics(factual_text))
        # An edited subject must not inherit a previous subject's auto tags.
        if old and ('tags' not in payload or tags == old['tags']):
            previous = topics(_text([old['title'],old['description'],old.get('facts') or {}]))
            tags = [tag for tag in tags if not (topics(_text(tag)) & previous)]
        tags = list(dict.fromkeys([*tags,*inferred]))[:24]
    status = data.get("status", "active")
    if status not in {"active", "paused", "cancelled"}: raise ValueError("状态必须为 active、paused 或 cancelled")
    minimum = data.get("minimum_score", 40)
    if isinstance(minimum, bool) or not str(minimum).isdigit() or not 1 <= int(minimum) <= 100: raise ValueError("匹配门槛必须为1到100")
    if "search_enabled" in payload and not isinstance(payload["search_enabled"], bool): raise ValueError("search_enabled 必须为布尔值")
    now = iso(utc())
    revision = int(old["revision"])+1 if old else 1
    values = (event_id or "we_"+uuid.uuid4().hex[:12], title, description, json.dumps(tags, ensure_ascii=False),
              start or "", end or "", zone, str(data.get("location") or "")[:160], status, int(minimum),
              int(data.get("search_enabled", True)), revision, "{}", old["created_at"] if old else now, now)
    with db._lock, (db.conn if commit else nullcontext()):
        db.conn.execute("INSERT OR REPLACE INTO world_events(id,title,description,tags,starts_at,ends_at,timezone,location,status,minimum_score,search_enabled,revision,snapshot,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", values)
        facts=data.get("facts") if isinstance(data.get("facts"),dict) else {}
        facts={key:facts.get(key) for key in ("subjects","organizations","location","start_at","end_at","cause","process","result","developments")}
        sources=data.get("sources") if isinstance(data.get("sources"),list) else []
        from app.websearch.service import public_url
        sources=[source for source in sources if isinstance(source,dict) and public_url(source.get("url"))]
        risk=data.get("risk_state") or ("normal" if sources or not payload.get("collected_at") else "source_missing")
        if risk not in {"normal","conflict","high_risk","source_missing"}: raise ValueError("invalid_risk_state")
        media=data.get("media") if isinstance(data.get("media"),list) else []
        db.conn.execute("UPDATE world_events SET facts=?,sources=?,canonical_key=?,risk_state=?,collected_at=?,media=? WHERE id=?",
            (json.dumps(facts,ensure_ascii=False),json.dumps(sources,ensure_ascii=False),data.get("canonical_key"),risk,data.get("collected_at"),json.dumps(media),values[0]))
        record = get_event(db, values[0])
        db.conn.execute("INSERT INTO world_event_versions VALUES(?,?,?)", (values[0], revision, json.dumps(record, ensure_ascii=False)))
        if old and db.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='post_queue'").fetchone():
            db.conn.execute("UPDATE post_queue SET status='cancelled',reason='source_revised',updated_at=? WHERE status IN ('queued','review','waiting_media','failed') AND (source_type='world' AND source_event_id=? OR json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.world_event_id')=?)", (now,values[0],values[0]))
    refresh_matches(db, values[0],commit=commit)
    return get_event(db, values[0])


def _text(value):
    if isinstance(value, (list, dict)): return json.dumps(value, ensure_ascii=False).lower()
    return str(value or "").lower()


def _hit(term, text):
    term = term.lower().strip()
    if re.fullmatch(r"[a-z0-9 _-]+", term):
        return bool(re.search(r"(?<![a-z0-9])"+re.escape(term)+r"(?![a-z0-9])", text))
    return bool(term and term in text)


def topics(text):
    return {key for key, terms in ALIASES.items() if any(_hit(t, text) for t in (key,*terms))}


def match(event, persona):
    from app.v3.taxonomy import canonical_tags,label
    tags = event.get("tags") or []
    blob = _text([event["title"], event["description"], *tags])
    interests = _text(persona.get("interests"))
    occupation = _text(persona.get("occupation"))
    common = topics(blob) & topics(interests)
    explicit = [t for t in tags if _hit(t, interests)]
    raw_interests=persona.get("interests") or []
    if isinstance(raw_interests,str):
        try:raw_interests=json.loads(raw_interests)
        except ValueError:raw_interests=[raw_interests]
    if not isinstance(raw_interests,list):raw_interests=[]
    canonical=set(canonical_tags(tags)) & set(canonical_tags(raw_interests))
    canonical.discard("")
    score = 0
    reasons = []
    if common or explicit or canonical:
        score = min(95, 65+10*len(common)+5*len(explicit)+5*len(canonical))
        reasons.append("兴趣匹配："+", ".join(sorted(common) or explicit or [label(t) for t in sorted(canonical)]))
    if "league_of_legends" in topics(blob) and "gaming" in topics(interests) and not score:
        score=45
        reasons.append("相邻兴趣：游戏（尚未建立对这项赛事的专门兴趣）")
    # Job only counts when a concrete tag names it; personality and a venue
    # never turn an unrelated person into a fan or an attendee.
    job = [t for t in tags if _hit(t, occupation)]
    if job:
        score = max(score, 55)
        reasons.append("职业相关："+", ".join(job))
    return {"score": score, "reasons": reasons}


def refresh_matches(db, event_id, *, commit=True):
    event = get_event(db, event_id)
    if not event: return []
    with db._lock: people = [dict(r) for r in db.conn.execute("SELECT * FROM personas WHERE status='active'").fetchall()]
    candidates = []
    with db._lock, (db.conn if commit else nullcontext()):
        for person in people:
            result = match(event, person)
            qualifies = event["status"] == "active" and result["score"] >= event["minimum_score"]
            if qualifies:
                db.conn.execute("INSERT INTO world_event_awareness VALUES(?,?,?,?,?,'aware',?) "
                    "ON CONFLICT(event_id,persona_id) DO UPDATE SET score=excluded.score,reasons=excluded.reasons,revision=excluded.revision,state='aware'",
                    (event_id, person["id"], result["score"], json.dumps(result["reasons"], ensure_ascii=False), event["revision"], iso(utc())))
            else:
                db.conn.execute("UPDATE world_event_awareness SET state='inactive' WHERE event_id=? AND persona_id=?", (event_id, person["id"]))
            candidates.append({"persona_id": person["id"], "nickname": person.get("nickname"), **result, "matched": qualifies})
    return sorted(candidates, key=lambda r: (-r["score"], r["nickname"] or ""))


def preview_matches(db,event_id):
    event=get_event(db,event_id)
    if not event:return []
    with db._lock:people=[dict(r) for r in db.conn.execute("SELECT * FROM personas WHERE status='active'")]
    result=[]
    for person in people:
        score=match(event,person)
        result.append({"persona_id":person["id"],"nickname":person.get("nickname"),**score,
                       "matched":event["status"]=="active" and score["score"]>=event["minimum_score"]})
    return sorted(result,key=lambda r:(-r["score"],r["nickname"] or ""))


def relevant_event(db, query, *, now=None):
    """Explicit topic mentions can be answered even by a character who is not a fan."""
    text = _text(query)
    candidates = []
    for event in list_events(db):
        if event["status"] != "active": continue
        names = [event["title"], *(event.get("tags") or [])]
        hits = sum(1 for name in names if _hit(name, text))
        overlap = topics(_text([event["title"], event["description"], *event["tags"]])) & topics(text)
        if hits or overlap: candidates.append((hits, event))
    candidates.sort(key=lambda pair: (-pair[0], pair[1].get("starts_at") or "",pair[1]["id"]))
    return candidates[0][1] if candidates else None


def context_for(db, persona_id, *, query="", now=None):
    ensure(db)
    moment = utc(now)
    with db._lock:
        rows = db.conn.execute("SELECT w.*,a.score FROM world_events w JOIN world_event_awareness a ON a.event_id=w.id "
            "WHERE a.persona_id=? AND a.state='aware' AND w.status='active' AND a.revision=w.revision "
            "ORDER BY a.score DESC LIMIT 20", (persona_id,)).fetchall()
    out = []
    for row in rows:
        event = _item(row)
        if event["ends_at"] and utc(event["ends_at"]) < moment-timedelta(days=7): continue
        if event["starts_at"] and utc(event["starts_at"]) > moment+timedelta(days=7): continue
        out.append(evidence_context(event, now=moment))
    if query:
        named = relevant_event(db, query, now=moment)
        if named:
            out = [evidence_context(named, now=moment)]+[item for item in out if item["event_id"] != named["id"]]
    return out[:4]


def evidence_context(event, *, now=None):
    moment = utc(now)
    phase = "ended" if event.get("ends_at") and moment>utc(event['ends_at']) else "unknown" if not event.get("starts_at") else "upcoming" if moment < utc(event["starts_at"]) else "ongoing"
    return {"event_id": event["id"], "revision": event["revision"], "title": event["title"],
            "operator_brief": event["description"], "phase": phase, "starts_at": event["starts_at"], "ends_at": event["ends_at"],
            "event_venue_not_character_location": event["location"], "knowledge_type": "external_event_awareness",
            "web_evidence": event.get("snapshot") or {}, "structured_facts":event.get("facts") or {},
            "sources":event.get("sources") or [],
            "rules": "Public-world knowledge, not attendance, viewing or personal experience. An elapsed schedule does not establish a result. Only web evidence establishes new external developments."}


async def refresh_evidence(db, llm, event, *, now=None):
    from app.websearch import service
    from app.jobs import check_job_cancelled
    moment = utc(now)
    if (event.get('snapshot') or {}).get('provider')=='free_news':
        snapshot=event['snapshot']
        if snapshot.get('sources') and utc(snapshot['fetched_at'])>=moment-timedelta(days=7):return event
        return dict(event,snapshot=dict(snapshot,status='stale'))
    if event["status"] != "active" or not event["search_enabled"]: return event
    query = (event["title"]+" "+event["description"]+" latest updates")[:300]
    snapshot = await service.search(db, llm, query, scope=f"world:{event['id']}:{event['revision']}", now=moment,
                                    starts_at=event["starts_at"])
    check_job_cancelled()
    if snapshot.get("sources"):
        with db._lock, db.conn:
            db.conn.execute("UPDATE world_events SET snapshot=?,risk_state=CASE WHEN risk_state='source_missing' THEN 'normal' ELSE risk_state END WHERE id=? AND revision=? AND status='active'",
                (json.dumps(snapshot, ensure_ascii=False), event["id"], event["revision"]))
    elif snapshot.get('status') not in ('disabled','budget_exhausted'):
        with db._lock,db.conn:
            db.conn.execute("UPDATE world_events SET risk_state='source_missing' WHERE id=? AND revision=? AND status='active' AND COALESCE(risk_state,'normal')='normal'",(event['id'],event['revision']))
    return dict(event, snapshot=snapshot)


async def run_cycle(db, llm, *, now=None, max_posts=2, rng=None, event_ids=None, persona_ids=None, force=False, media_dir=None):
    """Generate grounded drafts; the local publisher owns all delivery and pacing."""
    from app.v3 import social_writing as writing, publisher, content_budget
    from app.websearch import config, transports
    from app.jobs import wait_for_background_capacity, check_job_cancelled, JobCancelled
    ensure(db); publisher.ensure(db)
    moment, randomizer = utc(now), rng or random.Random()
    stats={"events":0,"posts":0,"drafts":0,"paused":False,"items":[]}
    def outcome(pid,status,reason='',event_id=''):
        stats['items'].append({'persona_id':pid,'event_id':event_id,'status':status,'reason':reason})
    settings=await asyncio.to_thread(config.load,db)
    if llm is None or getattr(llm,"uses_mock",False):
        for pid in persona_ids or []:outcome(pid,'skipped','model_or_search_unavailable')
        return stats
    search_available=settings['enabled'] and (settings['has_fallback_key'] or transports.has_native(llm,settings) or transports.search_pool(llm))
    selected=set(event_ids or [])
    candidates=[event for event in list_events(db) if event['status']=='active'
        and (search_available or (event.get('snapshot') or {}).get('provider')=='free_news')
        and (not event.get('starts_at') or utc(event['starts_at'])<=moment)
        and (not event.get('ends_at') or utc(event['ends_at'])>=moment-timedelta(days=7))
        and (not selected or event['id'] in selected)]
    candidates.sort(key=lambda event:(event['created_at'],event['id']))
    if not selected:
        with db._lock:cursor=db.conn.execute("SELECT event_id FROM world_event_scan_cursor WHERE name='publication'").fetchone()
        if cursor:
            split=next((i+1 for i,event in enumerate(candidates) if event['id']==cursor[0]),0)
            candidates=candidates[split:]+candidates[:split]
    with content_budget.scope(db):
        for original in candidates:
            if stats["events"]>=max(3,len(selected)) or stats["drafts"]>=max_posts: break
            if not selected:
                with db._lock,db.conn:db.conn.execute("INSERT INTO world_event_scan_cursor VALUES('publication',?) ON CONFLICT(name) DO UPDATE SET event_id=excluded.event_id",(original['id'],))
            await wait_for_background_capacity()
            await asyncio.to_thread(refresh_matches,db,original["id"])
            check_job_cancelled()
            with db._lock:
                people=[dict(r) for r in db.conn.execute("SELECT p.*,a.score FROM world_event_awareness a JOIN personas p ON p.id=a.persona_id WHERE a.event_id=? AND a.state='aware' AND a.revision=? AND p.status='active' ORDER BY a.score DESC LIMIT 40",(original["id"],original["revision"]))]
            if persona_ids: people=[p for p in people if p["id"] in persona_ids]
            if not people:
                for pid in persona_ids or []:outcome(pid,'skipped','no_interest_match',original['id'])
                continue
            try: event=await refresh_evidence(db,llm,original,now=moment)
            except content_budget.BudgetExhausted: stats["paused"]=True; break
            stats["events"]+=1
            check_job_cancelled()
            snapshot=event.get("snapshot") or {}
            if snapshot.get("status")!="ok" or not snapshot.get("sources"):
                for person in people:outcome(person['id'],'skipped','source_unavailable',event['id'])
                continue
            if media_dir and not event.get('media') and __import__('os').getenv('SE_MEDIA_ENABLED','1').strip().lower() not in ('0','false','no','off'):
                from app.v3.media import resolve_world_media
                try:
                    async with asyncio.timeout(30):
                        event['media'] = await resolve_world_media(db,llm,event,media_dir)
                except TimeoutError:event['media']=[]
                check_job_cancelled()
            digest=evidence_digest(snapshot)
            evidence_key=f"{event['revision']}:{digest}"
            for person in people:
                if stats["drafts"]>=max_posts: break
                pid=person["id"]
                ref="world:"+event["id"]+":"+evidence_key+":"+pid
                with db._lock:
                    queued=db.conn.execute("SELECT id FROM post_queue WHERE persona_id=? AND source_event_id=?",(pid,ref)).fetchone()
                    record=db.conn.execute("SELECT * FROM world_event_publications WHERE event_id=? AND persona_id=? AND evidence_key=?",(event["id"],pid,evidence_key)).fetchone()
                if queued:outcome(pid,'skipped','already_generated',event['id']);continue
                if record and (record["status"] not in {"unavailable","processing"} or record["attempts"]>=3):outcome(pid,'skipped','retry_limited',event['id']);continue
                if record and utc(record["updated_at"])>moment-timedelta(minutes=5):outcome(pid,'skipped','retry_cooldown',event['id']);continue
                attempt=record["attempts"]+1 if record else 1
                try:
                    from app.v3.event_posts import dna_traits_for
                    probability=min(.85,person["score"]/100*(.25+.65*float(dna_traits_for(person).get("initiative",.5))))
                    if not force and not record and randomizer.random()>probability:
                        status,reason,post_id="declined","chooses_not_to_share",""
                    else:
                        await wait_for_background_capacity()
                        trigger={"kind":"world_event","id":ref,**evidence_context(event,now=moment)}
                        result=await writing.generate_public(db,llm,person,trigger=trigger,extra={"external_information":snapshot},allow_new_details=False)
                        check_job_cancelled()
                        status,reason,post_id=result.status,result.reason,""
                        if result.status=="accepted":
                            draft=publisher.enqueue(db,persona_id=pid,content=result.text,media=event.get("media") or [],source_type="world",source_event_id=ref,source_version=str(event["revision"]),
                                payload={"world_event_id":event["id"],"world_evidence_key":evidence_key,"revision":event["revision"],"evidence":snapshot},generation=result,
                                review=event.get("risk_state") not in (None,"normal"),now=moment)
                            delivery=publisher.publish_one(db,draft["id"],now=moment) if not force else {'published':False}
                            status=publisher.get(db,draft["id"])["status"];reason=publisher.get(db,draft["id"])["reason"] or ""
                            post_id=delivery.get("post_id","");stats["drafts"]+=1
                            if delivery.get("published"):stats["posts"]+=1
                except content_budget.BudgetExhausted:
                    stats["paused"]=True
                    return stats
                except (asyncio.CancelledError,JobCancelled): raise
                except Exception:
                    status,reason,post_id="unavailable","generation_failed",""
                with db._lock,db.conn:
                    db.conn.execute("INSERT INTO world_event_publications VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(event_id,persona_id,evidence_key) DO UPDATE SET status=excluded.status,post_id=excluded.post_id,reason=excluded.reason,attempts=excluded.attempts,updated_at=excluded.updated_at",(event["id"],pid,evidence_key,status,post_id,reason,attempt,iso(moment)))
                outcome(pid,'skipped' if status=='declined' else 'error' if status in {'unavailable','invalid'} else status,reason,event['id'])
    if not stats['items']:
        for pid in persona_ids or []:outcome(pid,'skipped','no_eligible_event')
    else:
        covered={item['persona_id'] for item in stats['items']}
        for pid in persona_ids or []:
            if pid not in covered:outcome(pid,'skipped','no_interest_match')
    return stats
