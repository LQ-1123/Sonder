"""APK 发布 + 在线更新元数据（公网只读接口 + 管理员发布）。

数据都在 ``data/`` 下：

    data/app_release.json      # 当前版本 + 历史（可回滚）
    data/releases/*.apk        # 安装包（Range 下载，支持断点续传）

公网接口（不需要登录）：

    GET /api/app/latest?platform=android&channel=release
    GET /api/app/download/<filename>

管理接口在 ``app.admin.router``（口令/回环守卫）。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse

from app.logging_utils import get_logger
from app.apk_validation import inspect_apk

log = get_logger(__name__)
router = APIRouter(tags=["app-release"])

MAX_HISTORY = 8
_SAFE_NAME = re.compile(r"^[A-Za-z0-9._-]+\.apk$")
_RELEASE_LOCK = threading.RLock()


def _root() -> Path:
    from app.config import get_settings  # noqa: PLC0415

    return Path(str(get_settings().data_path or "data"))


def _meta_path() -> Path:
    return _root() / "app_release.json"


def apk_dir() -> Path:
    path = _root() / "releases"
    path.mkdir(parents=True, exist_ok=True)
    return path


def load_meta() -> dict[str, Any]:
    path = _meta_path()
    if not path.exists():
        return {"current": None, "history": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        log.warning("app_release.json 读取失败: %s", exc)
        return {"current": None, "history": []}
    if not isinstance(data, dict):
        return {"current": None, "history": []}
    data.setdefault("current", None)
    data.setdefault("history", [])
    return data


def save_meta(meta: dict[str, Any]) -> None:
    path = _meta_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, suffix=".tmp", delete=False) as stream:
        tmp = Path(stream.name)
        json.dump(meta, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        if path.exists():
            shutil.copy2(path, path.with_suffix(".bak.json"))
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _public_view(entry: dict[str, Any] | None) -> dict[str, Any]:
    if not entry:
        return {"available": False, "versionCode": 0}
    filename = str(entry.get("filename") or "")
    return {
        "available": True,
        "platform": entry.get("platform", "android"),
        "channel": entry.get("channel", "release"),
        "versionCode": int(entry.get("version_code") or 0),
        "versionName": str(entry.get("version_name") or ""),
        "apkUrl": f"/api/app/download/{filename}",
        "sha256": str(entry.get("sha256") or ""),
        "size": int(entry.get("size") or 0),
        "changelog": str(entry.get("changelog") or ""),
        "force": bool(entry.get("force")),
        "minVersionCode": int(entry.get("min_version_code") or 0),
        "publishedAt": str(entry.get("published_at") or ""),
    }


def latest_info(platform: str = "android", channel: str = "release") -> dict[str, Any]:
    entry = load_meta().get("current")
    if not entry:
        return {"available": False, "versionCode": 0}
    if not _SAFE_NAME.fullmatch(str(entry.get("filename") or "")) or not (apk_dir() / entry["filename"]).is_file():
        return {"available": False, "versionCode": 0}
    if str(entry.get("platform") or "android") != platform:
        return {"available": False, "versionCode": 0}
    if str(entry.get("channel") or "release") != channel:
        return {"available": False, "versionCode": 0}
    return _public_view(entry)


# --------------------------------------------------------------------------- #
# 公网只读
# --------------------------------------------------------------------------- #
@router.get("/api/app/latest")
async def app_latest(platform: str = "android", channel: str = "release") -> dict[str, Any]:
    return latest_info(platform=platform, channel=channel)


@router.get("/api/app/download/{filename}")
async def app_download(filename: str, request: Request) -> FileResponse:
    if not _SAFE_NAME.match(filename or ""):
        raise HTTPException(status_code=404, detail="文件不存在")
    path = apk_dir() / filename
    if not path.is_file():
        raise HTTPException(status_code=404, detail="文件不存在")
    return FileResponse(
        path,
        media_type="application/vnd.android.package-archive",
        filename=filename,
        headers={"Cache-Control": "no-cache", "Accept-Ranges": "bytes"},
    )


# --------------------------------------------------------------------------- #
# 管理端（被 app.admin.router 调用）
# --------------------------------------------------------------------------- #
def status() -> dict[str, Any]:
    meta = load_meta()
    files = sorted(
        [
            {
                "filename": p.name,
                "size": p.stat().st_size,
                "modified": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(p.stat().st_mtime)),
            }
            for p in apk_dir().glob("*.apk")
        ],
        key=lambda item: item["modified"],
        reverse=True,
    )
    return {
        "current": _public_view(meta.get("current")),
        "raw": meta.get("current"),
        "history": [_public_view(item) for item in (meta.get("history") or [])],
        "files": files,
        "trusted_package": os.getenv("SE_APK_PACKAGE", "com.speakeasy.app"),
        "signing_baseline_configured": bool(os.getenv("SE_APK_CERT_SHA256") or meta.get("trusted_certificate_sha256") or meta.get("current")),
    }


def _high_watermark(meta: dict) -> int:
    return max([int(meta.get("max_version_code") or 0), int((meta.get("current") or {}).get("version_code") or 0),
                *[int(item.get("version_code") or 0) for item in meta.get("history", [])]])


def _trusted_certificate(meta: dict) -> str:
    configured = str(os.getenv("SE_APK_CERT_SHA256") or meta.get("trusted_certificate_sha256") or "").replace(":", "").lower()
    if configured:
        return configured
    package = os.getenv("SE_APK_PACKAGE", "com.speakeasy.app").strip()
    for entry in [meta.get("current"), *meta.get("history", [])]:
        if not entry:
            continue
        filename = str(entry.get("filename") or "")
        if not _SAFE_NAME.fullmatch(filename):
            continue
        path = apk_dir() / filename
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != entry.get("sha256"):
            continue
        try:
            inspected = inspect_apk(path)
        except ValueError:
            continue
        if (inspected.get("package_name") == package and inspected.get("version_code") == int(entry.get("version_code") or 0)
                and inspected.get("version_name") == entry.get("version_name")):
            return str(inspected.get("certificate_sha256") or "")
    return ""


def publish(*args, **kwargs) -> dict[str, Any]:
    with _RELEASE_LOCK:
        return _publish(*args, **kwargs)


def _publish(
    filename: str,
    data: bytes,
    *,
    version_code: int,
    version_name: str,
    changelog: str = "",
    force: bool = False,
    min_version_code: int = 0,
    platform: str = "android",
    channel: str = "release",
) -> dict[str, Any]:
    """保存 APK + 发布新版本（旧版本进历史，可回滚）。"""
    version_code = int(version_code or 0)
    if version_code <= 0:
        return {"ok": False, "issues": ["versionCode 必须是正整数（且要比上一版大）"]}
    version_name = str(version_name or "").strip()
    if not version_name:
        return {"ok": False, "issues": ["versionName 不能为空"]}
    if not data or len(data) < 1024:
        return {"ok": False, "issues": ["APK 文件为空或过小"]}
    platform = str(platform or "android").strip().lower() or "android"
    channel = str(channel or "release").strip().lower() or "release"

    meta = load_meta()
    current = meta.get("current")
    high_watermark = _high_watermark(meta)
    if version_code <= high_watermark:
        return {"ok": False, "issues": ["此版本或更高 versionCode 已经发布过，请使用更高版本号"]}
    if platform != "android" or channel != "release" or version_code > 2147483647:
        return {"ok": False, "issues": ["仅支持 Android release 渠道和有效的 versionCode"]}
    if not 0 <= min_version_code <= version_code:
        return {"ok": False, "issues": ["最低版本必须位于 0 与新版本之间"]}

    with tempfile.NamedTemporaryFile(dir=apk_dir(), suffix=".apk", prefix=".validate-", delete=False) as stream:
        staged = Path(stream.name)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        inspected = inspect_apk(staged)
        package = os.getenv("SE_APK_PACKAGE", "com.speakeasy.app").strip()
        trust = _trusted_certificate(meta)
        if not re.fullmatch(r"[0-9a-f]{64}", trust):
            return {"ok": False, "issues": ["请先从已批准发行包设置 SE_APK_CERT_SHA256 信任指纹"]}
        if (inspected.get("package_name") != package or inspected.get("version_code") != version_code
                or inspected.get("version_name") != version_name or inspected.get("certificate_sha256") != trust):
            return {"ok": False, "issues": ["APK 包名、版本或签名与发行配置不一致"]}
    except ValueError as exc:
        return {"ok": False, "issues": [str(exc)]}
    finally:
        staged.unlink(missing_ok=True)

    sha = hashlib.sha256(data).hexdigest()
    safe_name = f"speakeasy-{re.sub(r'[^0-9A-Za-z._-]', '_', version_name)}-{version_code}.apk"
    target = apk_dir() / safe_name
    tmp = target.with_suffix(".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, target)

    entry = {
        "platform": platform,
        "channel": channel,
        "version_code": version_code,
        "version_name": version_name,
        "filename": safe_name,
        "sha256": sha,
        "size": len(data),
        "changelog": str(changelog or "").strip(),
        "force": bool(force),
        "min_version_code": int(min_version_code or 0),
        "published_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "source_filename": filename,
        "package_name": package,
        "certificate_sha256": trust,
    }
    history = list(meta.get("history") or [])
    if current:
        history.insert(0, current)
    meta["current"] = entry
    meta["history"] = history[:MAX_HISTORY]
    meta["max_version_code"] = version_code
    meta["trusted_certificate_sha256"] = trust
    try:
        save_meta(meta)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    log.info("APK 已发布: %s (%s) sha256=%s", safe_name, version_name, sha[:12])
    return {"ok": True, "current": _public_view(entry)}


def rollback() -> dict[str, Any]:
    with _RELEASE_LOCK:
        return _rollback()


def _rollback() -> dict[str, Any]:
    meta = load_meta()
    meta["max_version_code"] = _high_watermark(meta)
    history = list(meta.get("history") or [])
    current = meta.get("current")
    if not history:
        return {"ok": False, "issues": ["没有可回滚的历史版本"]}
    restored = history.pop(0)
    filename = str(restored.get("filename") or "")
    path = apk_dir() / filename
    if not _SAFE_NAME.fullmatch(filename) or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != restored.get("sha256"):
        return {"ok": False, "issues": ["历史安装包缺失或校验失败，不能恢复推荐"]}
    try:
        inspected = inspect_apk(path)
        trust = _trusted_certificate(meta)
        if (not re.fullmatch(r"[0-9a-f]{64}", trust) or inspected.get("certificate_sha256") != trust
                or inspected.get("package_name") != os.getenv("SE_APK_PACKAGE", "com.speakeasy.app").strip()
                or inspected.get("version_code") != int(restored.get("version_code") or 0)
                or inspected.get("version_name") != restored.get("version_name")):
            return {"ok": False, "issues": ["历史安装包签名或版本不符合发行基准"]}
        meta["trusted_certificate_sha256"] = trust
    except ValueError as exc:
        return {"ok": False, "issues": [str(exc)]}
    if current:
        history.insert(0, current)
    meta["current"] = restored
    meta["history"] = history[:MAX_HISTORY]
    save_meta(meta)
    return {"ok": True, "current": _public_view(restored)}


def withdraw() -> dict[str, Any]:
    with _RELEASE_LOCK:
        meta = load_meta()
        meta["max_version_code"] = _high_watermark(meta)
        trust = _trusted_certificate(meta)
        if trust:
            meta["trusted_certificate_sha256"] = trust
        current = meta.get("current")
        if current:
            meta["history"] = [current, *meta.get("history", [])][:MAX_HISTORY]
        meta["current"] = None
        save_meta(meta)
        return {"ok": True, "current": _public_view(None)}


def set_update_policy(*, force: bool, min_version_code: int = 0) -> dict[str, Any]:
    with _RELEASE_LOCK:
        meta = load_meta()
        current = meta.get("current")
        if not current:
            return {"ok": False, "issues": ["尚无推荐版本"]}
        if not 0 <= min_version_code <= int(current["version_code"]):
            return {"ok": False, "issues": ["最低版本超出范围"]}
        current.update(force=bool(force), min_version_code=int(min_version_code))
        save_meta(meta)
        return {"ok": True, "current": _public_view(current)}


__all__ = [
    "apk_dir",
    "latest_info",
    "load_meta",
    "publish",
    "rollback",
    "router",
    "status",
]
