"""Read binary manifest metadata and verify APK signatures using Android apksigner."""
from __future__ import annotations

import os
import re
import shutil
import struct
import subprocess
import zipfile
from pathlib import Path
from typing import Any


def _tool() -> list[str]:
    explicit = os.getenv("SE_APKSIGNER", "").strip()
    found = explicit or shutil.which("apksigner") or shutil.which("apksigner.bat")
    if not found:
        roots = [os.getenv("ANDROID_SDK_ROOT", ""), os.getenv("ANDROID_HOME", "")]
        if os.name == "nt":
            roots.append(str(Path(os.getenv("LOCALAPPDATA", "")) / "Android/Sdk"))
        for root in filter(None, roots):
            candidates = sorted((Path(root) / "build-tools").glob("*/lib/apksigner.jar"), reverse=True)
            if candidates:
                found = str(candidates[0])
                break
    if not found:
        raise ValueError("未配置 APK 验签工具，请安装 apksigner 并设置 SE_APKSIGNER")
    path = Path(found)
    # Avoid invoking Windows batch through a shell with an uploaded filename.
    if path.suffix.lower() in {".bat", ".cmd"}:
        path = path.parent / "lib/apksigner.jar"
    if path.suffix.lower() == ".jar":
        java = shutil.which("java")
        if not java or not path.is_file():
            raise ValueError("APK 验签需要可用的 Java 与 apksigner.jar")
        return [java, "-jar", str(path)]
    return [str(path)]


def _strings(data: bytes, start: int, size: int, header: int) -> list[str]:
    if header < 28:
        raise ValueError("AndroidManifest 字符串池损坏")
    count, _styles, flags, strings_start, _styles_start = struct.unpack_from("<5I", data, start + 8)
    if count > 100000 or start + header + count * 4 > start + size:
        raise ValueError("AndroidManifest 字符串池超出范围")
    end = start + size

    def length(pos: int, utf8: bool) -> tuple[int, int]:
        if utf8:
            first = data[pos]
            return (((first & 127) << 8) | data[pos + 1], pos + 2) if first & 128 else (first, pos + 1)
        first = struct.unpack_from("<H", data, pos)[0]
        return (((first & 32767) << 16) | struct.unpack_from("<H", data, pos + 2)[0], pos + 4) if first & 32768 else (first, pos + 2)

    result = []
    for index in range(count):
        offset = struct.unpack_from("<I", data, start + header + index * 4)[0]
        pos = start + strings_start + offset
        if not start <= pos < end:
            raise ValueError("AndroidManifest 字符串索引损坏")
        if flags & 256:
            _, pos = length(pos, True)
            size_chars, pos = length(pos, True)
            stop = pos + size_chars
            encoding = "utf-8"
        else:
            size_chars, pos = length(pos, False)
            stop = pos + size_chars * 2
            encoding = "utf-16-le"
        if stop > end:
            raise ValueError("AndroidManifest 字符串越界")
        result.append(data[pos:stop].decode(encoding))
    return result


def manifest_metadata(data: bytes) -> dict[str, Any]:
    """Parse only the manifest root attributes; no XML entity or resource execution."""
    try:
        kind, header, total = struct.unpack_from("<HHI", data)
        if kind != 3 or header < 8 or total != len(data):
            raise ValueError("APK 缺少有效的二进制 AndroidManifest")
        pos, strings = header, []
        while pos + 8 <= total:
            kind, chunk_header, size = struct.unpack_from("<HHI", data, pos)
            if size < chunk_header or chunk_header < 8 or pos + size > total:
                raise ValueError("AndroidManifest 数据块损坏")
            if kind == 1:
                strings = _strings(data, pos, size, chunk_header)
            elif kind == 0x102:
                ext = pos + chunk_header
                name = struct.unpack_from("<I", data, ext + 4)[0]
                if strings[name] == "manifest":
                    attr_start, attr_size, count = struct.unpack_from("<HHH", data, ext + 8)
                    if attr_size < 20 or ext + attr_start + attr_size * count > pos + size:
                        raise ValueError("AndroidManifest 属性越界")
                    values = {}
                    for index in range(count):
                        at = ext + attr_start + attr_size * index
                        ns, key, raw, _value_size, _zero, value_type, value = struct.unpack_from("<IIIHBBI", data, at)
                        key_name = strings[key]
                        namespace = strings[ns] if ns != 0xFFFFFFFF else ""
                        if key_name == "package" and namespace:
                            continue
                        if key_name in {"versionCode", "versionName"} and namespace != "http://schemas.android.com/apk/res/android":
                            continue
                        values[key_name] = strings[raw] if raw != 0xFFFFFFFF else strings[value] if value_type == 3 else value
                    return {"package_name": str(values.get("package", "")),
                            "version_code": int(values.get("versionCode", 0)),
                            "version_name": str(values.get("versionName", ""))}
            pos += size
    except (IndexError, struct.error, UnicodeError, OverflowError) as exc:
        raise ValueError("AndroidManifest 无法解析") from exc
    raise ValueError("APK 缺少 manifest 根元素")


def inspect_apk(path: Path) -> dict[str, Any]:
    try:
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
            if names.count("AndroidManifest.xml") != 1:
                raise ValueError("APK 缺少唯一 AndroidManifest.xml")
            info = archive.getinfo("AndroidManifest.xml")
            if info.file_size > 1024 * 1024:
                raise ValueError("AndroidManifest 过大")
            metadata = manifest_metadata(archive.read(info))
    except zipfile.BadZipFile as exc:
        raise ValueError("文件不是有效 APK") from exc
    try:
        result = subprocess.run([*_tool(), "verify", "--print-certs", str(path.resolve())],
                                capture_output=True, text=True, timeout=30, encoding="utf-8", errors="replace")
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError("APK 验签工具执行失败或超时") from exc
    if result.returncode != 0:
        raise ValueError("APK 签名验证失败")
    certs = set(re.findall(r"(?:Signer #\d+|V\d+ Signer):? certificate SHA-256 digest:\s*([a-fA-F0-9:]+)", result.stdout))
    if len(certs) != 1:
        raise ValueError("APK 必须具有一个有效发行签名")
    fingerprint = next(iter(certs)).replace(":", "").lower()
    if not re.fullmatch(r"[0-9a-f]{64}", fingerprint):
        raise ValueError("APK 证书指纹无效")
    return {**metadata, "certificate_sha256": fingerprint}
