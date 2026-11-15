"""Release pointer must only advance to a verified, matching, newer APK."""
from __future__ import annotations

import pytest

from app import app_release


@pytest.fixture
def release(tmp_path, monkeypatch):
    monkeypatch.setattr(app_release, "_root", lambda: tmp_path)
    monkeypatch.setenv("SE_APK_CERT_SHA256", "a" * 64)
    monkeypatch.setattr(app_release, "inspect_apk", lambda path: {
        "package_name": "com.speakeasy.app", "version_code": 450,
        "version_name": "4.5.0", "certificate_sha256": "a" * 64,
    }, raising=False)
    return tmp_path


def publish(code=450, name="4.5.0"):
    return app_release.publish("release.apk", b"PK" + b"x" * 2048,
                               version_code=code, version_name=name)


def test_unverified_package_cannot_become_current(release, monkeypatch):
    def invalid(_path):
        raise ValueError("APK signature verification failed")
    monkeypatch.setattr(app_release, "inspect_apk", invalid)
    assert publish()["ok"] is False
    assert app_release.latest_info()["available"] is False
    assert not list((release / "releases").glob("*.apk"))


@pytest.mark.parametrize("field,value", [
    ("package_name", "other.application"), ("version_code", 449),
    ("version_name", "4.4.9"), ("certificate_sha256", "b" * 64),
])
def test_package_metadata_must_match_form_and_trust(release, monkeypatch, field, value):
    info = {"package_name": "com.speakeasy.app", "version_code": 450,
            "version_name": "4.5.0", "certificate_sha256": "a" * 64}
    info[field] = value
    monkeypatch.setattr(app_release, "inspect_apk", lambda _path: info)
    assert publish()["ok"] is False
    assert app_release.latest_info()["available"] is False


def test_version_high_watermark_survives_recommendation_rollback(release, monkeypatch):
    assert publish()["ok"] is True
    monkeypatch.setattr(app_release, "inspect_apk", lambda _path: {
        "package_name": "com.speakeasy.app", "version_code": 451,
        "version_name": "4.5.1", "certificate_sha256": "a" * 64,
    })
    assert publish(451, "4.5.1")["ok"] is True
    monkeypatch.setattr(app_release, "inspect_apk", lambda path: {
        "package_name": "com.speakeasy.app", "version_code": 450 if "450.apk" in path.name else 451,
        "version_name": "4.5.0" if "450.apk" in path.name else "4.5.1", "certificate_sha256": "a" * 64,
    })
    assert app_release.rollback()["ok"] is True
    assert publish(451, "4.5.1")["ok"] is False
    assert app_release.latest_info()["versionCode"] == 450


def test_withdrawal_and_force_clear_do_not_delete_history(release):
    assert publish()["ok"] is True
    app_release.set_update_policy(force=True, min_version_code=450)
    assert app_release.latest_info()["force"] is True
    app_release.set_update_policy(force=False, min_version_code=0)
    assert app_release.latest_info()["force"] is False
    assert app_release.withdraw()["ok"] is True
    assert app_release.latest_info()["available"] is False
    assert app_release.status()["history"][0]["versionCode"] == 450


def test_pointer_failure_leaves_no_recommended_partial_file(release, monkeypatch):
    def fail(_meta):
        raise OSError("disk unavailable")
    monkeypatch.setattr(app_release, "save_meta", fail)
    with pytest.raises(OSError):
        publish()
    assert app_release.latest_info()["available"] is False
    assert not list((release / "releases").glob("*.apk"))


def test_legacy_unverified_history_cannot_be_restored(release, monkeypatch):
    import hashlib
    apk = app_release.apk_dir() / "legacy.apk"
    apk.write_bytes(b"not a signed APK")
    app_release.save_meta({"current": None, "history": [{"filename": apk.name,
                          "sha256": hashlib.sha256(apk.read_bytes()).hexdigest(), "version_code": 1}]})
    def invalid(_path):
        raise ValueError("invalid signature")
    monkeypatch.setattr(app_release, "inspect_apk", invalid)
    assert app_release.rollback()["ok"] is False
    assert app_release.latest_info()["available"] is False


def test_withdraw_materializes_legacy_high_watermark_before_truncating(release):
    app_release.save_meta({"current": {"version_code": 100},
                          "history": [{"version_code": code} for code in [99,98,97,96,95,94,93,1000]]})
    app_release.withdraw()
    assert app_release.load_meta()["max_version_code"] == 1000
    assert publish()["ok"] is False
