"""Bounded administrator-requested provider metadata discovery, no automatic probes."""
from __future__ import annotations

import asyncio
import re
from urllib.parse import urlsplit

import httpx


async def models(base_url: str, api_key: str, *, transport=None) -> dict:
    base = str(base_url).strip().rstrip("/")
    parsed = urlsplit(base)
    if parsed.scheme not in {"http","https"} or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        return {"models":[],"manual_allowed":True,"message":"请输入不含凭据和查询参数的有效 API 地址"}
    if not api_key or len(api_key)>8192:
        return {"models":[],"manual_allowed":True,"message":"请先填写 API Key"}
    try:
        async with httpx.AsyncClient(transport=transport,timeout=12,follow_redirects=False,limits=httpx.Limits(max_connections=1)) as client:
            async with client.stream("GET",base+"/models",headers={"Authorization":"Bearer "+api_key}) as response:
                if response.status_code != 200:
                    return {"models":[],"manual_allowed":True,"message": "服务未提供可用模型列表，请手动填写并测试"}
                body=bytearray()
                async for chunk in response.aiter_bytes():
                    body.extend(chunk)
                    if len(body)>1024*1024:
                        raise ValueError("response_limit")
                import json
                payload=json.loads(body)
        rows=payload.get("data",payload.get("models",[])) if isinstance(payload,dict) else payload
        output=[]
        for row in rows[:2000] if isinstance(rows,list) else []:
            ident=row.get("id") if isinstance(row,dict) else row
            if isinstance(ident,str) and 0<len(ident)<=200 and ident not in output:
                output.append(ident)
        return {"models":output,"manual_allowed":True,"message":"选择模型后仍需测试实际能力" if output else "列表为空，可手动填写模型"}
    except asyncio.CancelledError:
        raise
    except Exception:
        return {"models":[],"manual_allowed":True,"message":"无法获取模型列表，可手动填写并测试连接"}


def voice_metadata(row: dict) -> dict:
    def strings(raw):
        return list(dict.fromkeys(str(value).strip()[:80] for value in (raw if isinstance(raw,list) else []) if isinstance(value,str) and value.strip()))[:50]
    tags=strings(row.get("tags"))
    gender=str(row.get("gender","")).lower()
    source="provider" if gender in {"male","female"} else "unknown"
    if source=="unknown":
        lowered={tag.lower() for tag in tags}
        female=bool(lowered & {"female","woman","女","女性"}); male=bool(lowered & {"male","man","男","男性"})
        gender="female" if female and not male else "male" if male and not female else ""
        source="inferred_from_tags" if gender else "unknown"
    languages=strings(row.get("languages"))
    return {"name":str(row.get("title") or row.get("name") or "").strip()[:120],"gender":gender if source!="unknown" else "",
            "gender_source":source,"languages":languages,"language":languages[0] if languages else "","tags":tags,
            "metadata_status":"available" if any((tags,languages,row.get("title"),row.get("name"))) else "incomplete"}
