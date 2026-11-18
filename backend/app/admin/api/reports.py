"""管理台 · 举报处理（``/api/admin/reports*``）。

- ``GET /api/admin/reports``：按状态/对象类型筛选举报；
- ``POST /api/admin/reports/{id}/status``：处理（reviewing/resolved/rejected，写结论）；
- ``GET /api/admin/reports/stats``：按状态汇总。

写操作沿用管理台统一鉴权与审计；本模块只做参数校验与响应组装。
"""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Body, HTTPException, Query, Request
from pydantic import BaseModel, Field

from app.admin.api import deps
from app.v3 import reports

router = APIRouter(prefix="/reports")


@router.get('/moderation/automatic')
async def automatic_moderation_queue(request: Request,user_id: str='') -> dict:
    from app.v3 import automatic_moderation
    from app.jobs import run_db_thread
    return await run_db_thread(automatic_moderation.queue_summary,_db(request),user_id)


@router.post('/moderation/automatic/{input_id}/retry')
async def retry_automatic_moderation(request: Request,input_id: str) -> dict:
    from app.v3.automatic_moderation import retry_input
    from app.jobs import run_db_thread
    try:await run_db_thread(retry_input,_db(request),input_id)
    except ValueError as exc:raise HTTPException(409,str(exc)) from None
    request.state.audit_action='moderation.automatic.retry'
    request.state.audit_target=input_id
    return {'ok':True}


@router.get("/moderation/cases")
async def moderation_cases(request: Request, status: str = "", user_id: str = "") -> dict:
    from app.v3 import moderation
    return {"items": moderation.list_cases(_db(request), status=status, user_id=user_id)}


@router.post("/moderation/email-unban")
async def unban_deleted_email(request:Request,body:dict=Body(...))->dict:
    from app.v3 import accounts,email_guard,moderation
    from app.v3.account_deletion import export_ledger
    from pathlib import Path
    db=_db(request);moderation.ensure_schema(db)
    try:email=accounts.validate_email(body.get("email",""))
    except ValueError as exc:raise HTTPException(status_code=400,detail=str(exc)) from None
    reason=str(body.get("reason","")).strip()
    if not reason:raise HTTPException(status_code=400,detail="必须填写复核解封依据")
    with db._lock,db.conn:
        email_guard.unban(db.conn,email)
        row=db.conn.execute("SELECT user_id,status FROM v3_accounts WHERE email=?",(email,)).fetchone()
        if row and row['status']=='banned':
            db.conn.execute("UPDATE v3_accounts SET status='active' WHERE user_id=?",(row['user_id'],))
        # Retain only digest and review action, never re-create an erased account/case.
        import secrets,time
        digest=(email_guard.digests(email) or [""])[0]
        db.conn.execute("INSERT INTO moderation_actions VALUES (?,?,?,?,?,?,?)",(secrets.token_hex(12),'','email:'+digest,'email_unban',reason[:500],'admin',time.time()))
    export_ledger(db,Path(db.path).resolve().parent/'account-deletion-ledger.json')
    request.state.audit_action="moderation.email-unban";request.state.audit_target="reviewed-email-digest"
    return {"ok":True,"message":"已移除邮箱封禁；已注销数据不会恢复，重新注册仍须符合准入规则"}


@router.get("/moderation/risk")
async def moderation_risk(request: Request, user_id: str) -> dict:
    from app.v3 import moderation
    return moderation.user_risk(_db(request), user_id)


@router.post("/moderation/cases")
async def new_moderation_case(request: Request, body: dict = Body(...)) -> dict:
    from app.v3 import moderation
    try:
        result = moderation.create_case(_db(request), str(body.get("user_id", "")), category=str(body.get("category", "other")),
                                        evidence_type=str(body.get("evidence_type", "")), evidence_ref=str(body.get("evidence_ref", "")),
                                        evidence=body.get("evidence") if isinstance(body.get("evidence"), dict) else {})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    request.state.audit_action = "moderation.case.create"
    request.state.audit_target = result["id"]
    return {"ok": True, "case": result}


@router.post("/moderation/cases/{case_id}/review")
async def review_moderation_case(case_id: str, request: Request, body: dict = Body(...)) -> dict:
    from app.v3 import moderation
    try:
        result = moderation.review_case(_db(request), case_id, str(body.get("action", "")), reason=str(body.get("reason", "")), actor="admin")
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    request.state.audit_action = "moderation.case." + str(body.get("action", ""))
    request.state.audit_target = case_id
    return {"ok": True, "case": result}


@router.get("/moderation/appeals")
async def list_appeals(request: Request) -> dict:
    from app.v3 import moderation
    db = _db(request); moderation.ensure_schema(db)
    with db._lock:
        items = [dict(row) for row in db.conn.execute("SELECT * FROM moderation_appeals ORDER BY created_at DESC LIMIT 100")]
    return {"items": items}


@router.post("/moderation/appeals/{appeal_id}/reply")
async def reply_appeal(appeal_id: str, request: Request, body: dict = Body(...)) -> dict:
    from app.v3 import moderation, system_notices
    db = _db(request); moderation.ensure_schema(db)
    resolution = str(body.get("resolution", "")).strip()[:500]
    if not resolution:
        raise HTTPException(status_code=400, detail="请填写申诉处理说明")
    with db._lock, db.conn:
        row = db.conn.execute("SELECT * FROM moderation_appeals WHERE id=?", (appeal_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="申诉不存在")
        if row["status"] == "pending":
            db.conn.execute("UPDATE moderation_appeals SET status='resolved',resolution=? WHERE id=?", (resolution,appeal_id))
            system_notices.create(db.conn,row["user_id"],key="appeal:"+appeal_id,title="申诉处理结果",message=resolution,reference=row["case_id"])
            db.conn.execute("INSERT OR IGNORE INTO moderation_mail_outbox(id,user_id,case_id) VALUES (?,?,?)",("appeal:"+appeal_id,row["user_id"],row["case_id"]))
    request.state.audit_action = "moderation.appeal.reply"; request.state.audit_target = appeal_id
    return {"ok": True}


def _db(request: Request) -> Any:
    db = deps.db(request)
    if db is None:
        raise HTTPException(status_code=503, detail="数据库未就绪")
    reports.ensure_reports_schema(db)
    return db


class StatusIn(BaseModel):
    status: Literal["reviewing", "resolved", "rejected", "open"]
    resolution: str = Field(default="", max_length=500)


@router.get("")
async def list_reports(
    request: Request, status: str = "", target_type: str = "",
    limit: int = Query(default=100, ge=1, le=500),
) -> dict:
    return {
        "items": reports.list_reports(_db(request), status=status, target_type=target_type, limit=limit)
    }


@router.get("/stats")
async def report_stats(request: Request) -> dict:
    return reports.stats(_db(request))


@router.post("/{report_id}/status")
async def update_status(report_id: str, body: StatusIn, request: Request) -> dict:
    try:
        row = reports.update_status(
            _db(request), report_id, body.status,
            resolution=body.resolution, handled_by="admin",
        )
    except ValueError as exc:
        detail = str(exc)
        code = 404 if detail == "举报不存在" else 400
        raise HTTPException(status_code=code, detail=detail) from None
    request.state.audit_action = "report.reply"
    request.state.audit_target = report_id
    return {"ok": True, "report": row}


__all__ = ["router"]
