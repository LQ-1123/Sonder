"""Authenticated server telemetry; never trusts supplied account IDs or topics."""
from __future__ import annotations
import time
from typing import Any


def ensure_schema(db: Any) -> None:
    with db._lock,db.conn:
        db.conn.execute('CREATE TABLE IF NOT EXISTS moderation_technical_windows ('
                        'user_id TEXT NOT NULL,window_start INTEGER NOT NULL,requests INTEGER NOT NULL DEFAULT 0,'
                        'denials INTEGER NOT NULL DEFAULT 0,invalid_requests INTEGER NOT NULL DEFAULT 0,'
                        'PRIMARY KEY(user_id,window_start))')
    from app.v3.account_deletion import ensure_schema as fences
    fences(db)


def observe(db: Any,user_id: str,status: int,*,now: float | None=None) -> None:
    if not user_id or user_id=='local':return
    from app.v3 import accounts,automatic_moderation
    from app.v3.account_deletion import is_deleted
    if is_deleted(db,user_id) or not accounts.account_for_user(db,user_id):return
    ensure_schema(db)
    start=int((time.time() if now is None else now)//60)*60
    # Capacity/provider 429/503 and permission denial are not attack evidence.
    invalid=int(status in {404,405,422})
    with db._lock,db.conn:
        db.conn.execute('DELETE FROM moderation_technical_windows WHERE window_start<?',(start-86400,))
        db.conn.execute('INSERT INTO moderation_technical_windows VALUES(?,?,1,?,?) '
                        'ON CONFLICT(user_id,window_start) DO UPDATE SET requests=requests+1,denials=denials+?,invalid_requests=invalid_requests+?',
                        (user_id,start,invalid,invalid,invalid,invalid))
        row=db.conn.execute('SELECT requests,denials,invalid_requests FROM moderation_technical_windows WHERE user_id=? AND window_start=?',(user_id,start)).fetchone()
    if row[0]>=500 and row[1]>=400:
        automatic_moderation.enqueue(db,user_id,'technical',f'request-window:{start}',
                                     'Authenticated server observed malformed requests; assess telemetry, not topic.',
                                     context={'telemetry':{'requests':row[0],'denials':row[1],
                                                          'invalid_requests':row[2],'window_seconds':60}})


class TechnicalAbuseMiddleware:
    def __init__(self,app):self.app=app

    async def __call__(self,scope,receive,send):
        if scope['type']!='http' or not scope.get('path','').startswith('/api/'):
            return await self.app(scope,receive,send)
        status=0
        async def capture(message):
            nonlocal status
            if message['type']=='http.response.start':status=message['status']
            await send(message)
        await self.app(scope,receive,capture)
        uid=scope.get('state',{}).get('authenticated_user_id','')
        db=getattr(getattr(getattr(scope.get('app'),'state',None),'v2',None),'db',None)
        if uid and db:
            from app.jobs import run_db_thread
            import sqlite3
            try:
                await run_db_thread(observe,db,uid,status)
            except sqlite3.IntegrityError:
                # Erasure may fence a write after the response was sent.
                from app.v3.account_deletion import is_deleted
                if not is_deleted(db,uid):raise
