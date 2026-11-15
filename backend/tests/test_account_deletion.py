"""Account erasure is purpose-bound, durable and fences late user writes."""
import importlib
import sqlite3

import pytest

from app.v2.db import DB
from app.v3 import accounts
from app.v3.schema import ensure_schema


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.setenv("SE_INVITE_REQUIRED", "0")
    monkeypatch.setenv("SE_EMAIL_CODE_SECRET", "test-code-secret-" + "x" * 32)
    db = DB(str(tmp_path / "deletion.db")); db.init(); ensure_schema(db, seed=False)
    accounts.ensure_accounts_schema(db)
    mail = []
    monkeypatch.setattr(accounts, "_send_mail", lambda email, subject, text: mail.append(text) or True)
    account = accounts.register_email(db, "erase@example.com", "password123")
    yield db, account, mail, tmp_path
    db.close()


def challenge(db, account, mail):
    module = importlib.import_module("app.v3.account_deletion")
    requested = module.request_code(db, account["user_id"])
    code = mail[-1].split("验证码：", 1)[1].split()[0]
    verified = module.verify_code(db, account["user_id"], requested["challenge_id"], code)
    return module, requested, verified


def test_verification_is_single_use_and_cannot_confirm_other_account(setup):
    db, account, mail, _ = setup
    module, requested, verified = challenge(db, account, mail)
    with pytest.raises(ValueError):
        module.verify_code(db, account["user_id"], requested["challenge_id"], "000000")
    with pytest.raises(ValueError):
        module.confirm(db, "someone_else", verified["confirmation_token"])
    assert accounts.authenticate_session(db, account["session_token"]) is not None


def test_confirmation_immediately_revokes_and_erases_durably(setup):
    db, account, mail, root = setup
    uid = account["user_id"]
    db.update_profile(nickname="Secret profile", user_id=uid)
    module, requested, verified = challenge(db, account, mail)
    result = module.confirm(db, uid, verified["confirmation_token"])
    assert accounts.authenticate_session(db, account["session_token"]) is None
    with pytest.raises(sqlite3.IntegrityError, match="account_deleted"):
        db.conn.execute("INSERT INTO user_profiles(user_id,nickname) VALUES (?,?)", (uid, "late write"))
    db.conn.rollback()
    module.cleanup(db, root)
    assert db.conn.execute("SELECT 1 FROM v3_accounts WHERE user_id=?", (uid,)).fetchone() is None
    assert db.conn.execute("SELECT 1 FROM user_profiles WHERE user_id=?", (uid,)).fetchone() is None
    assert module.status(db, result["receipt"])["status"] == "complete"
    module.cleanup(db, root)
    with pytest.raises(ValueError):
        module.confirm(db, uid, verified["confirmation_token"])


def test_bad_codes_have_persistent_attempt_limit(setup):
    db, account, _mail, _ = setup
    module = importlib.import_module("app.v3.account_deletion")
    request = module.request_code(db, account["user_id"])
    for _ in range(6):
        with pytest.raises(ValueError):
            module.verify_code(db, account["user_id"], request["challenge_id"], "wrong")
    row = db.conn.execute("SELECT attempts FROM account_deletion_challenges WHERE id=?", (request["challenge_id"],)).fetchone()
    assert row[0] == 5


def test_erase_keeps_shared_roles_and_blocks_late_friend_memory(setup):
    db, account, mail, root = setup
    uid = account["user_id"]
    db.conn.execute("INSERT INTO personas(id,nickname,created_at) VALUES ('shared','Public role','today')")
    db.conn.commit()
    friend = db.create_friend({"id": "private_friend", "name": "Friend", "owner_user_id": uid})
    module, _, verified = challenge(db, account, mail)
    module.confirm(db, uid, verified["confirmation_token"])
    module.cleanup(db, root)
    assert db.conn.execute("SELECT nickname FROM personas WHERE id='shared'").fetchone()[0] == "Public role"
    with pytest.raises(sqlite3.IntegrityError):
        db.conn.execute("INSERT INTO messages(id,friend_id,sender,transcript,created_at) VALUES ('late',?,'friend','secret','today')", (friend["id"],))
    db.conn.rollback()


def test_late_background_history_is_rejected_after_erasure(setup):
    from app.jobs import DurableJobQueue
    db, account, mail, root = setup
    queue = DurableJobQueue(db.conn, lock=db._lock)
    module, _, verified = challenge(db, account, mail)
    module.confirm(db, account["user_id"], verified["confirmation_token"])
    module.cleanup(db, root)
    with pytest.raises(sqlite3.IntegrityError, match="account_deleted"):
        queue.enqueue("call_memory", {"user_id": account["user_id"], "history": ["private"]}, dedupe_key="late-call")
    db.conn.rollback()


def test_shared_audio_survives_another_accounts_erasure(setup):
    db, account, mail, root = setup
    first = db.create_friend({"name": "A", "owner_user_id": account["user_id"]})
    second = db.create_friend({"name": "B", "owner_user_id": "other_user"})
    audio = root / "audio/shared.wav"; audio.parent.mkdir(); audio.write_bytes(b"shared-audio")
    db.add_message(first["id"], "friend", "Hello", audio_path="shared.wav")
    db.add_message(second["id"], "friend", "Hello", audio_path="shared.wav")
    module, _, verified = challenge(db, account, mail)
    module.confirm(db, account["user_id"], verified["confirmation_token"])
    assert module.cleanup(db, root)["pending"] == 0
    assert audio.read_bytes() == b"shared-audio"
    assert db.conn.execute("SELECT 1 FROM messages WHERE friend_id=?", (second["id"],)).fetchone()


def test_private_call_directory_is_durable_before_shutdown(setup):
    db, account, mail, root = setup
    folder = root / "private_call_audio/call_test"; folder.mkdir(parents=True); (folder / "reply.mp3").write_bytes(b"private")
    module, _, verified = challenge(db, account, mail)
    module.confirm(db, account["user_id"], verified["confirmation_token"], private_call_ids=["call_test"])
    module.cleanup(db, root)
    assert not folder.exists()


def test_active_email_ban_survives_account_erasure(setup):
    from app.v3 import email_guard
    db, account, mail, root = setup
    with db._lock, db.conn:
        email_guard.ban(db.conn, account["email"], "reviewed-case")
    module, _, verified = challenge(db, account, mail)
    module.confirm(db, account["user_id"], verified["confirmation_token"]); module.cleanup(db, root)
    assert email_guard.is_banned(db.conn, "ERASE@example.com")
    with pytest.raises(PermissionError):
        accounts.register_email(db, account["email"], "password123")


def test_http_erasure_receipt_is_available_after_session_revocation(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from app.v3.accounts_router import router
    db, account, mail, root = setup
    app = FastAPI(); app.state.v2 = SimpleNamespace(db=db); app.include_router(router)
    headers = {"X-Session-Token": account["session_token"]}
    with TestClient(app) as client:
        requested = client.post("/api/v3/auth/deletion/request", headers=headers).json()
        code = mail[-1].split("验证码：",1)[1].split()[0]
        verified = client.post("/api/v3/auth/deletion/verify", headers=headers,
                               json={"challenge_id": requested["challenge_id"], "code": code})
        assert verified.status_code == 200
        confirm_body = {"confirmation_token": verified.json()["confirmation_token"], "confirm": False}
        assert client.post("/api/v3/auth/deletion/confirm", headers=headers, json=confirm_body).status_code == 400
        confirm_body["confirm"] = True
        confirmed = client.post("/api/v3/auth/deletion/confirm", headers=headers, json=confirm_body)
        assert confirmed.status_code == 200
        assert client.get("/api/v3/auth/identity", headers=headers).status_code == 401
        receipt = confirmed.json()["receipt"]
        response = client.post("/api/v3/auth/deletion/status", json={"receipt": receipt})
        assert response.status_code == 200 and response.json()["status"] == "pending"
        assert "user_id" not in response.json()


def test_restore_replay_removes_pre_deletion_backup_and_checks_signature(setup):
    import json
    db, account, mail, root = setup
    db.update_profile(nickname="Private backup", user_id=account["user_id"])
    backup_path = root / "restored.db"
    backup = sqlite3.connect(backup_path); db.conn.backup(backup); backup.close()
    module, _, verified = challenge(db, account, mail)
    module.confirm(db, account["user_id"], verified["confirmation_token"])
    module.cleanup(db,root)
    ledger = root / "deletion-ledger.json"
    module.export_ledger(db, ledger)
    restored = DB(str(backup_path)); restored.init()
    try:
        assert module.replay_ledger(restored, ledger, root)["complete"] == 1
        assert restored.conn.execute("SELECT 1 FROM user_profiles WHERE user_id=?", (account["user_id"],)).fetchone() is None
        assert accounts.authenticate_session(restored, account["session_token"]) is None
        assert module.replay_ledger(restored, ledger, root)["complete"] == 1
        damaged = json.loads(ledger.read_text()); damaged["payload"]["deletions"][0]["user_id"] = "other_user"
        ledger.write_text(json.dumps(damaged))
        with pytest.raises(ValueError, match="签名"):
            module.replay_ledger(restored, ledger, root)
    finally:
        restored.close()


def test_failed_old_deletions_do_not_starve_later_valid_requests(setup):
    db,account,mail,root=setup
    module,_,verified=challenge(db,account,mail)
    with db._lock,db.conn:
        for index in range(5):
            uid=f"failed_{index}"
            db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES (?,?,0)",(uid,uid))
            db.conn.execute("INSERT INTO account_deletion_files VALUES (?,?)",(uid,"../../outside"))
    receipt=module.confirm(db,account["user_id"],verified["confirmation_token"])["receipt"]
    assert module.cleanup(db,root,limit=5)["pending"] == 6
    assert module.cleanup(db,root,limit=5)["complete"] == 1
    assert module.status(db,receipt)["status"] == "complete"


def test_banned_account_can_delete_with_email_proof_without_restoring_session(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from app.v3.accounts_router import router
    db,account,mail,_root=setup
    with db._lock,db.conn:
        db.conn.execute("UPDATE v3_accounts SET status='banned' WHERE user_id=?",(account["user_id"],))
        db.conn.execute("UPDATE v3_sessions SET revoked_at='revoked' WHERE user_id=?",(account["user_id"],))
    app=FastAPI();app.state.v2=SimpleNamespace(db=db);app.include_router(router)
    with TestClient(app) as client:
        request=client.post('/api/v3/auth/deletion/restricted/request',json={'email':account['email']})
        assert request.status_code == 200
        code=mail[-1].split('验证码：',1)[1].split()[0]
        verified=client.post('/api/v3/auth/deletion/restricted/verify',json={'challenge_id':request.json()['challenge_id'],'code':code})
        assert verified.status_code == 200
        confirmed=client.post('/api/v3/auth/deletion/restricted/confirm',json={'confirmation_token':verified.json()['confirmation_token'],'confirm':True})
        assert confirmed.status_code == 200
        assert accounts.authenticate_session(db,account['session_token']) is None


def test_signed_ban_replay_rejects_a_session_from_before_the_ban(setup):
    from app.v3 import email_guard
    db,account,_mail,root=setup
    module=importlib.import_module('app.v3.account_deletion')
    backup_path=root/'before-ban.db';conn=sqlite3.connect(backup_path);db.conn.backup(conn);conn.close()
    with db._lock,db.conn:email_guard.ban(db.conn,account['email'],'case_after_backup')
    ledger=root/'latest-bans.json';module.ensure_schema(db);module.export_ledger(db,ledger)
    restored=DB(str(backup_path));restored.init()
    try:
        module.replay_ledger(restored,ledger,root)
        assert accounts.authenticate_session(restored,account['session_token']) is None
        assert accounts.account_for_user(restored,account['user_id'])['status']=='banned'
    finally:restored.close()


def test_restricted_request_cooldown_and_unknown_email_have_same_public_shape(setup):
    db,account,_mail,_root=setup
    module=importlib.import_module('app.v3.account_deletion')
    with db._lock,db.conn:db.conn.execute("UPDATE v3_accounts SET status='banned' WHERE user_id=?",(account['user_id'],))
    first=module.request_restricted_code(db,account['email'],'ip-one')
    second=module.request_restricted_code(db,account['email'],'ip-one')
    missing=module.request_restricted_code(db,'missing@example.com','ip-one')
    assert first.keys()==second.keys()==missing.keys()


def test_latest_ledger_removes_a_digest_backed_ban_from_restored_account(setup):
    from app.v3 import email_guard
    db,account,_mail,root=setup;module=importlib.import_module('app.v3.account_deletion');module.ensure_schema(db)
    with db._lock,db.conn:
        email_guard.ban(db.conn,account['email'],'case')
        db.conn.execute("UPDATE v3_accounts SET status='banned' WHERE user_id=?",(account['user_id'],))
    backup_path=root/'old-ban.db';conn=sqlite3.connect(backup_path);db.conn.backup(conn);conn.close()
    with db._lock,db.conn:email_guard.unban(db.conn,account['email'])
    ledger=root/'unban-ledger.json';module.export_ledger(db,ledger)
    restored=DB(str(backup_path));restored.init()
    try:
        module.replay_ledger(restored,ledger,root)
        assert accounts.account_for_user(restored,account['user_id'])['status']=='active'
        assert accounts.authenticate_session(restored,account['session_token']) is None
    finally:restored.close()


def test_deleted_accounts_email_ban_can_be_reviewed_and_removed_without_restoring_data(setup):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from app.admin.api.reports import router
    from app.v3 import email_guard
    db,account,mail,root=setup
    with db._lock,db.conn:email_guard.ban(db.conn,account['email'],'case')
    module,_,verified=challenge(db,account,mail)
    module.confirm(db,account['user_id'],verified['confirmation_token']);module.cleanup(db,root)
    app=FastAPI();app.state.v2=SimpleNamespace(db=db);app.include_router(router)
    with TestClient(app) as client:
        response=client.post('/reports/moderation/email-unban',json={'email':account['email'],'reason':'Appeal evidence checked'})
        assert response.status_code==200 and response.json()['ok']
    assert not email_guard.is_banned(db.conn,account['email'])
    assert db.conn.execute('SELECT 1 FROM v3_accounts WHERE user_id=?',(account['user_id'],)).fetchone() is None


def test_concurrent_exports_cannot_replace_newer_receipt_with_stale_snapshot(setup,monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    db,account,mail,root=setup
    module=importlib.import_module('app.v3.account_deletion');module.ensure_schema(db)
    path=root/'concurrent-ledger.json'
    first_at_replace=threading.Event();release_first=threading.Event();second_started=threading.Event()
    original=module.os.replace;calls=[]
    def replace(source,target):
        calls.append(str(source))
        if len(calls)==1:
            first_at_replace.set();assert release_first.wait(3)
        original(source,target)
    monkeypatch.setattr(module.os,'replace',replace)
    def second():
        second_started.set();module.export_ledger(db,path)
    with ThreadPoolExecutor(max_workers=2) as workers:
        first=workers.submit(module.export_ledger,db,path)
        assert first_at_replace.wait(3)
        with db._lock,db.conn:db.conn.execute("INSERT INTO account_deletions(user_id,receipt_hash,requested_at) VALUES ('latest','latest-receipt',1)")
        newer=workers.submit(second);assert second_started.wait(3)
        # A second exporter may not finish while the old snapshot is blocked at replace.
        assert not newer.done()
        release_first.set();first.result(timeout=3);newer.result(timeout=3)
    assert module.read_ledger(path)['deletions'][0]['user_id']=='latest'
