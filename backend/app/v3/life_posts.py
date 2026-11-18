"""每天给游客人物生成「生活图文 + 纯文字」动态（人设强约束）。

- 图：按兴趣/职业从 Openverse / Wikimedia 检索静物与场景，硬过滤掉人物图与
  女性服饰（男性人设），下载压缩到 data/media，登记 media_library 授权信息。
- 文案：LLM 读人物事实卡 + 图片元数据，用人物母语分享「看到的图片」，不冒充亲历。
- 纯文字：基于人物事实与最近发言选择是否发；没有可说内容或生成失败时不发占位文案。
"""

from __future__ import annotations

import json
import re
import sqlite3
import uuid
from contextlib import nullcontext
from typing import Any

import httpx

from app.logging_utils import get_logger
from app.v3.daily_world import iso, now_local
from app.v3 import social_writing as writing
from app.v3.social_writing import (
    duplicate_post, post_text, recent_posts,
)
from app.v3.media import (
    MediaItem,
    OpenverseAdapter,
    WikimediaAdapter,
    credit_text,
    download_image,
    is_life_safe,
    queries_for,
    relevant_to_query,
)

log = get_logger(__name__)

_PHOTO_OWNERSHIP = re.compile(
    r"\b(?:i|we)\s+(?:took|shot|photographed|visited|cooked|baked|bought)\b"
    r"|\bmy\s+(?:photo|selfie|camera|kitchen|garden|balcony)\b"
    r"|我(?:自己)?拍的|我(?:刚刚|刚|今天|昨天)?(?:拍了|拍到|去了|做的|买的)"
    r"|自分で撮|私が撮|제가\s*찍|내가\s*찍"
    r"|\b(?:j'ai pris|ho scattato|eu tirei|ich habe.{0,20}fotografiert)\b",
    re.IGNORECASE,
)


def _claims_photo_ownership(text: str) -> bool:
    """Conservative backstop; source grounding still primarily lives in the prompt."""
    return bool(_PHOTO_OWNERSHIP.search(text))


async def image_caption(
    llm: Any, persona: dict, *, title: str, tags: list[str], recent: list[str],
    db: Any = None, image_path: str = "",
) -> dict:
    """Share a licensed source, using visual evidence only when it is verified."""
    observation = {"status": "metadata_only", "facts": [], "alt": title or "Shared image"}
    if image_path:
        from app.v3.vision import inspect_image

        observation = await inspect_image(llm, image_path, metadata={"title": title, "tags": tags[:8]})
    trigger = {"kind": "external_image", "id": image_path, "title": title, "tags": tags[:8],
               "ownership": "someone else's licensed image; never personal attendance or photography",
               "observation": observation}
    result = await writing.generate_public(db, llm, persona, trigger=trigger, recent=recent,
                                          allow_new_details=False)
    content = post_text(result.text) if result.status == "accepted" else ""
    if not content or duplicate_post(content, recent) or _claims_photo_ownership(content):
        return {}
    return {"content": content, "alt": str(observation.get("alt") or title or "Shared image"),
            "tags": tags[:3], "_generation": result, "observation": observation}


async def _pick_image(
    client: httpx.AsyncClient,
    adapters: list[Any],
    persona: dict,
    db: Any,
    used: set[str],
) -> MediaItem | None:
    for query in queries_for(persona):
        for adapter in adapters:
            try:
                results = await adapter.search(client, query, limit=8)
            except (__import__('app.v3.content_budget',fromlist=['BudgetExhausted']).BudgetExhausted,__import__('app.jobs',fromlist=['JobCancelled']).JobCancelled): raise
            except Exception:
                continue
            for item in results:
                if item.external_id in used:
                    continue
                if not is_life_safe(item, persona):
                    continue
                if not relevant_to_query(item, query):
                    continue
                if _recently_used(db, item.external_id):
                    continue
                return item
    return None


def _recently_used(db: Any, external_id: str) -> bool:
    with db._lock, db.conn:  # noqa: SLF001
        row = db.conn.execute(
            "SELECT external_id FROM media_library WHERE external_id=?", (external_id,)
        ).fetchone()
    return row is not None


def _record_media(db: Any, item: MediaItem, path: str, alt: str) -> None:
    with db._lock, db.conn:  # noqa: SLF001
        db.conn.execute(
            "INSERT INTO media_library (external_id, source, path, title, tags, license, author,"
            " source_url, fetched_at, used_count) VALUES (?,?,?,?,?,?,?,?,?,1)"
            " ON CONFLICT(external_id) DO UPDATE SET used_count=used_count+1",
            (
                item.external_id, item.source, path, item.title,
                json.dumps(item.tags, ensure_ascii=False),
                item.license, item.author, item.page_url, iso(now_local()),
            ),
        )


def _insert_post(
    db: Any,
    *,
    persona_id: str,
    content: str,
    language: str,
    expires_at: str,
    media: list[str] | None = None,
    alt: str = "",
    tags: list[str] | None = None,
    source_ref: dict | None = None,
    kind: str = "life_text",
    minutes_ago: int = 20,
    source_event_id: str = "",
    generation: Any = None,
    commit: bool = True,
) -> str:
    from app.v3 import publisher
    if not post_text(content): raise ValueError("invalid public post length")
    row=publisher.enqueue(db,persona_id=persona_id,content=content,media=media,source_type="life",
        source_event_id=source_event_id,payload={"post_kind":kind,"tags":tags or [],"alt":alt,
        "source_ref":source_ref or {},"expires_at":expires_at},generation=generation)
    result=publisher.publish_one(db,row["id"])
    return result.get("post_id","") if result.get("published") else ""


def _publish_result(db: Any, persona: dict, result: Any, **fields: Any) -> str:
    post_id=_insert_post(db,persona_id=persona["id"],content=result.text,generation=result,**fields)
    if not post_id:
        from app.v3 import publisher
        from app.v3.quality_engine import GenerationResult
        with db._lock:
            failed=db.conn.execute("SELECT 1 FROM post_queue WHERE persona_id=? AND source_event_id=? AND status='failed'",(persona['id'],fields.get('source_event_id',''))).fetchone()
        if failed:writing.generation_record(db,fields.get('source_event_id',''),persona['id'],GenerationResult('unavailable',reason='delivery_failed'))
    return post_id


async def generate_life_posts(
    db: Any,
    llm: Any,
    personas: list[dict],
    *,
    media_dir: str,
    expires_at: str,
) -> dict:
    """Publish optional source-based updates; ceilings never imply a daily quota."""
    import os
    from pathlib import Path

    media_enabled = os.getenv("SE_MEDIA_ENABLED", "1").strip().lower() not in ("0", "false", "no", "off")
    if llm is None or getattr(llm, "uses_mock", False):
        return {"image_posts": 0, "text_posts": 0, "skipped_images": len(personas) if media_enabled else 0}
    from app.v3.media import WebSearchImageAdapter
    adapters = [WebSearchImageAdapter(db,llm), WikimediaAdapter(), OpenverseAdapter()] if media_enabled else []
    used: set[str] = set()
    images = texts = skipped = 0
    async with httpx.AsyncClient(timeout=35.0, follow_redirects=True) as client:
        for original in personas:
            persona = dict(original)
            with db._lock:
                stored = db.conn.execute("SELECT * FROM personas WHERE id=?", (str(persona.get("id") or ""),)).fetchone()
            if stored is not None:
                persona = {**persona, **dict(stored)}
            pid = str(persona.get("id") or "")
            language = str(persona.get("language") or "en")
            history = recent_posts(db, pid)
            if media_enabled:
                item = await _pick_image(client, adapters, persona, db, used)
                path = await download_image(client, item, media_dir) if item else ""
                if path and item:
                    used.add(item.external_id)
                    local_image = str(Path(media_dir) / Path(path).name)
                    data = await image_caption(llm, persona, title=item.title or "", tags=item.tags,
                                               recent=history, db=db, image_path=local_image)
                    if data:
                        result = data["_generation"]
                        post_id = _publish_result(
                            db, persona, result, language=language,
                            expires_at=expires_at, media=[path], alt=data["alt"], tags=data["tags"],
                            source_ref={"kind": "stock_photo", "experience": "shared_source_not_personal_experience",
                                        "credit": credit_text(item), "license": item.license, "url": item.page_url,
                                        "observation": data["observation"]},
                            kind="life_photo", minutes_ago=0,
                        )
                        if not post_id:
                            skipped += 1
                            continue
                        _record_media(db, item, path, data["alt"])
                        writing.record_public_trace(db, result, post_id, persona)
                        images += 1
                        history.insert(0, data["content"])
                    else:
                        skipped += 1
                else:
                    skipped += 1
            trigger = writing.pending_public_event(db, pid)
            if not trigger:
                continue
            result = await writing.generate_public(db, llm, persona, trigger=trigger, recent=history)
            if result.status != "accepted":
                writing.generation_record(db, str(trigger.get("id") or ""), pid, result)
            text = post_text(result.text) if result.status == "accepted" else ""
            if not text or duplicate_post(text, history):
                continue
            post_id = _publish_result(db, persona, result, language=language,
                                   expires_at=expires_at, kind="life_text", minutes_ago=0,
                                   source_event_id=str(trigger.get("id") or ""))
            if not post_id:
                continue
            writing.generation_record(db, str(trigger.get("id") or ""), pid, result)
            writing.record_public_trace(db, result, post_id, persona)
            texts += 1
    return {"image_posts": images, "text_posts": texts, "skipped_images": skipped}


__all__ = ["generate_life_posts"]


async def run_morning(db, llm, *, now=None, persona_ids=None, limit=3, force=False, media_dir=None):
    """Draft once per current local morning using that day's persisted public plan.

    A plan is a plan. Future blocks never become completed personal memories.
    Budget or technical failures leave the day's record retryable.
    """
    from datetime import datetime, timezone
    from zoneinfo import ZoneInfo
    from app.v3 import daily_schedules, publisher, content_budget
    from app.jobs import wait_for_background_capacity, check_job_cancelled, JobCancelled
    moment=publisher.utc(now)
    daily_schedules.ensure_schema(db);publisher.ensure(db)
    with db._lock,db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS morning_life_runs(persona_id TEXT NOT NULL,local_date TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,queue_id TEXT,reason TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(persona_id,local_date))")
        people=[dict(r) for r in db.conn.execute("SELECT * FROM personas WHERE status='active' ORDER BY id")]
    stats={'drafts':0,'posts':0,'paused':False,'items':[]}
    def outcome(pid,status,reason=''):
        stats['items'].append({'persona_id':pid,'status':status,'reason':reason})
    if llm is None or getattr(llm,'uses_mock',False):
        for pid in persona_ids or []:outcome(pid,'skipped','model_unavailable')
        return stats
    selected=set(persona_ids or [])
    with content_budget.scope(db):
        for person in people:
            if stats['drafts']>=limit:break
            pid=person['id']
            if selected and pid not in selected:continue
            check_job_cancelled()
            local=moment.astimezone(ZoneInfo(daily_schedules._zone(person)))
            day=local.date().isoformat()
            if not force and not 7<=local.hour<12:outcome(pid,'skipped','outside_morning');continue
            with db._lock,db.conn:
                prior=db.conn.execute('SELECT * FROM morning_life_runs WHERE persona_id=? AND local_date=?',(pid,day)).fetchone()
                if prior and prior['status']=='done':outcome(pid,'skipped','already_generated');continue
                if prior and not force and (prior['attempts']>=3 or publisher.utc(prior['updated_at'])>moment-__import__('datetime').timedelta(minutes=5)):outcome(pid,'skipped','retry_limited');continue
                plan=db.conn.execute('SELECT entries FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(pid,day)).fetchone()
                if not plan:outcome(pid,'skipped','schedule_unavailable');continue
                entries=json.loads(plan[0])
                entry=next((e for e in entries if e['kind']!='sleep' and publisher.utc(e['start_at'])<=moment<publisher.utc(e['end_at'])),None)
                if not entry:entry=next((e for e in entries if e['kind']!='sleep' and publisher.utc(e['start_at'])>moment),None)
                if not entry:outcome(pid,'skipped','no_public_activity');continue
                db.conn.execute("INSERT INTO morning_life_runs VALUES(?,?,'pending',1,NULL,'',?) ON CONFLICT(persona_id,local_date) DO UPDATE SET attempts=attempts+1,updated_at=excluded.updated_at",(pid,day,publisher.iso(moment)))
            trigger={'kind':'public_daily_plan','id':f'morning:{pid}:{day}','title':entry['title'],
                     'schedule':entry,'local_date':day,'now':publisher.iso(moment),
                     'rules':'This is a public plan, not evidence of completed experience. Speak of intentions for future blocks; only the current block can be described as current. Never claim a future task already happened or fabricate an encounter, purchase, travel, result or personal image.'}
            try:
                await wait_for_background_capacity()
                result=await writing.generate_public(db,llm,person,trigger=trigger,allow_new_details=False)
                check_job_cancelled()
                if result.status in ('accepted','declined'):
                    queue_id=''
                    if result.status=='accepted':
                        media=[];source_ref={}
                        if media_dir and __import__('os').getenv('SE_MEDIA_ENABLED','1').strip().lower() not in ('0','false','no','off'):
                            from app.v3.media import resolve_life_media
                            try:
                                async with __import__('asyncio').timeout(30):
                                    media,source_ref=await resolve_life_media(db,llm,person,media_dir)
                            except (content_budget.BudgetExhausted,JobCancelled):raise
                            except Exception:pass
                        check_job_cancelled()
                        row=publisher.enqueue(db,persona_id=pid,content=result.text,media=media,source_type='life',source_event_id=trigger['id'],source_version=day,
                            payload={'local_date':day,'schedule_entry':entry,'post_kind':'life_photo' if media else 'life_text','source_ref':source_ref},generation=result,
                            publish_at=max(moment,publisher.utc(entry['start_at'])),now=moment)
                        queue_id=row['id'];stats['drafts']+=1
                        if not force and publisher.publish_one(db,queue_id,now=moment).get('published'):stats['posts']+=1
                        outcome(pid,publisher.get(db,queue_id)['status'])
                    else:outcome(pid,'skipped',result.reason or 'chooses_not_to_share')
                    with db._lock,db.conn:db.conn.execute("UPDATE morning_life_runs SET status='done',queue_id=?,reason=?,updated_at=? WHERE persona_id=? AND local_date=?",(queue_id,result.reason,publisher.iso(moment),pid,day))
                else:
                    outcome(pid,'error',result.reason or result.status)
                    with db._lock,db.conn:db.conn.execute('UPDATE morning_life_runs SET reason=? WHERE persona_id=? AND local_date=?',(result.reason or result.status,pid,day))
            except content_budget.BudgetExhausted:
                with db._lock,db.conn:db.conn.execute("UPDATE morning_life_runs SET reason='budget_exhausted',attempts=MAX(0,attempts-1) WHERE persona_id=? AND local_date=?",(pid,day))
                stats['paused']=True;break
            except (__import__('asyncio').CancelledError,JobCancelled):raise
            except Exception:
                outcome(pid,'error','generation_failed')
                with db._lock,db.conn:db.conn.execute("UPDATE morning_life_runs SET reason='generation_failed' WHERE persona_id=? AND local_date=?",(pid,day))
    covered={item['persona_id'] for item in stats['items']}
    for pid in persona_ids or []:
        if pid not in covered:outcome(pid,'skipped','budget_exhausted' if stats['paused'] else 'role_unavailable')
    return stats
