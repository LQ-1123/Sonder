"""Reviewed cases count once; private hints never authorize punishment."""
import importlib
import json

import pytest

from app.v2.db import DB
from app.v3 import accounts, reports
from app.v3.schema import ensure_schema


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_INVITE_REQUIRED", "0")
    monkeypatch.setenv("SE_EMAIL_CODE_SECRET", "moderation-test-secret-" + "x" * 32)
    monkeypatch.setattr(accounts, "_send_mail", lambda *args: True)
    db = DB(str(tmp_path / "moderation.db")); db.init(); ensure_schema(db, seed=False)
    accounts.ensure_accounts_schema(db); reports.ensure_reports_schema(db)
    user = accounts.register_email(db, "moderated@example.com", "password123")
    yield db, user
    db.close()


def case(module, db, uid, key):
    return module.create_case(db, uid, category="endpoint_abuse", evidence_type="technical",
                              evidence_ref=key, evidence={"requests": 500, "window_seconds": 60, "denials": 490})


def test_three_reviewed_independent_cases_ban_email_and_retry_is_idempotent(setup):
    db, user = setup
    module = importlib.import_module("app.v3.moderation")
    uid = user["user_id"]
    for index in range(1, 4):
        created = case(module, db, uid, f"technical-window-{index}")
        result = module.review_case(db, created["id"], "confirm", reason="Confirmed technical attack", actor="admin")
        assert result["strike"] == index
        assert module.review_case(db, created["id"], "confirm", reason="Retry", actor="admin")["strike"] == index
    assert accounts.authenticate_session(db, user["session_token"]) is None
    from app.v3.email_guard import is_banned
    assert is_banned(db.conn, user["email"])
    assert db.conn.execute("SELECT COUNT(*) FROM moderation_mail_outbox").fetchone()[0] == 1


def test_private_risk_hint_cannot_be_confirmed_as_evidence(setup):
    db, user = setup
    module = importlib.import_module("app.v3.moderation")
    module.record_signal(db, user["user_id"], "violence", "private-message-1")
    with pytest.raises(ValueError):
        module.create_case(db, user["user_id"], category="violence", evidence_type="private_hint", evidence_ref="private-message-1", evidence={"text": "secret"})
    summary = module.user_risk(db, user["user_id"])
    assert summary["confirmed_cases"] == 0
    assert "secret" not in json.dumps(summary)


def test_reversal_unbans_and_invalidates_old_sessions(setup):
    db, user = setup
    module = importlib.import_module("app.v3.moderation")
    ids=[]
    for index in range(3):
        item = case(module, db, user["user_id"], str(index)); ids.append(item["id"])
        module.review_case(db, item["id"], "confirm", reason="Confirmed", actor="admin")
    module.review_case(db, ids[-1], "reverse", reason="Appeal accepted", actor="admin")
    from app.v3.email_guard import is_banned
    assert not is_banned(db.conn, user["email"])
    assert accounts.account_for_user(db, user["user_id"])["status"] == "active"
    assert accounts.authenticate_session(db, user["session_token"]) is None


def test_report_reply_creates_one_system_notification(setup):
    db, user = setup
    report = reports.create_report(db, reporter_user_id=user["user_id"], target_type="persona", target_id="p_test", category="other")
    reports.update_status(db, report["id"], "resolved", resolution="已处理，谢谢反馈", handled_by="admin")
    events = db.conn.execute("SELECT event_type,payload FROM social_events WHERE user_id=?", (user["user_id"],)).fetchall()
    assert len(events) == 1
    assert events[0]["event_type"] == "system"
    assert "已处理" in events[0]["payload"]


def test_banned_user_can_submit_purpose_bound_email_appeal_without_login(setup, monkeypatch):
    db,user=setup
    module=importlib.import_module("app.v3.moderation")
    created=case(module,db,user["user_id"],"window")
    module.review_case(db,created["id"],"confirm",reason="reviewed",actor="admin")
    mail=[]
    monkeypatch.setattr(accounts,"_send_mail",lambda email,subject,body: mail.append(body) or True)
    with db._lock,db.conn:
        db.conn.execute("UPDATE v3_accounts SET status='banned' WHERE user_id=?",(user["user_id"],))
    module.request_appeal_proof(db,user["email"],"127.0.0.1")
    token=mail[-1].split("申诉凭据：",1)[1].split()[0]
    assert accounts.consume_email_token(db,token,"reset_password") is None
    result=module.submit_appeal(db,token,"Please review the decision")
    assert result["appeal_id"]
    with pytest.raises(ValueError):
        module.submit_appeal(db,token,"Repeated")
    assert accounts.account_for_user(db,user["user_id"])["status"] == "banned"


def test_multiple_user_reports_of_one_incident_do_not_add_multiple_strikes(setup):
    db,user=setup;module=importlib.import_module("app.v3.moderation")
    first=reports.create_report(db,reporter_user_id="reporter_one",target_type="user",target_id=user["user_id"],category="harassment",detail="Voluntary evidence")
    second=reports.create_report(db,reporter_user_id="reporter_two",target_type="user",target_id=user["user_id"],category="harassment",detail="Same incident")
    left=module.create_case(db,user["user_id"],category="harassment",evidence_type="report",evidence_ref=first["id"],evidence={"incident_ref":"incident-one"})
    right=module.create_case(db,user["user_id"],category="harassment",evidence_type="report",evidence_ref=second["id"],evidence={"incident_ref":"incident-one"})
    assert left["id"]==right["id"]
    module.review_case(db,left["id"],"confirm",reason="Verified",actor="admin")
    assert module.user_risk(db,user["user_id"])["confirmed_cases"] == 1


def test_appeal_response_is_emailed_even_when_user_remains_banned(setup,monkeypatch):
    db,user=setup;module=importlib.import_module("app.v3.moderation")
    item=case(module,db,user["user_id"],"incident")
    module.review_case(db,item["id"],"confirm",reason="Verified",actor="admin")
    with db._lock,db.conn:
        db.conn.execute("UPDATE v3_accounts SET status='banned' WHERE user_id=?",(user["user_id"],))
        db.conn.execute("INSERT INTO moderation_appeals(id,user_id,case_id,message,status,resolution,created_at) VALUES('appeal_test',?,?,?,'resolved',?,0)",(user["user_id"],item["id"],"Please review","复核后维持原处理"))
        db.conn.execute("INSERT INTO moderation_mail_outbox(id,user_id,case_id) VALUES('appeal:appeal_test',?,?)",(user["user_id"],item["id"]))
    mail=[];monkeypatch.setattr(accounts,"_send_mail",lambda email,subject,body:mail.append(body) or True)
    assert module.deliver_one_mail(db)
    assert "复核后维持原处理" in mail[0]
