"""Small bounded public HTTPS reader for administrator-configured news sources."""
from __future__ import annotations

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit, urljoin

import httpx

from app.websearch.service import public_url


def feed_url(value):
    url=public_url(value)
    try:
        parsed=urlsplit(url)
        if parsed.scheme!='https' or parsed.port not in (None,443):raise ValueError()
    except ValueError:
        raise ValueError('新闻源须为公开 HTTPS 地址，不能使用内网、账号密码或非标准端口') from None
    return url


async def fetch_public(url,*,headers=None,maximum=2_000_000,timeout=8):
    """Resolve/check/pin every hop; a redirect cannot reach a private address."""
    from app.jobs import check_job_cancelled
    async with asyncio.timeout(timeout):
        for _ in range(4):
            check_job_cancelled()
            url=feed_url(url);parsed=httpx.URL(url);host=parsed.host
            answers=await asyncio.to_thread(socket.getaddrinfo,host,443,type=socket.SOCK_STREAM)
            addresses=list(dict.fromkeys(row[4][0] for row in answers))
            if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
                raise ValueError('non_public_news_address')
            # Connect to the checked numeric address. TLS still verifies the
            # original host, eliminating a second unvalidated DNS lookup.
            addresses.sort(key=lambda address:ipaddress.ip_address(address).version)
            pinned=parsed.copy_with(host=addresses[0])
            request_headers={'User-Agent':'Sonder-News/1.0 (RSS reader)','Accept':'application/rss+xml, application/atom+xml, application/json, application/xml, text/xml;q=0.9',
                             **(headers or {}),'Host':host}
            async with httpx.AsyncClient(timeout=timeout,follow_redirects=False,trust_env=False) as client:
                async with client.stream('GET',pinned,headers=request_headers,extensions={'sni_hostname':host}) as response:
                    if response.status_code in (301,302,303,307,308):
                        location=response.headers.get('location')
                        if not location:raise ValueError('invalid_news_redirect')
                        url=urljoin(url,location);continue
                    if int(response.headers.get('content-length') or 0)>maximum:raise ValueError('news_response_too_large')
                    body=bytearray()
                    async for block in response.aiter_bytes():
                        if len(body)+len(block)>maximum:raise ValueError('news_response_too_large')
                        body.extend(block)
                    check_job_cancelled()
                    return response.status_code,bytes(body),dict(response.headers)
        raise ValueError('too_many_news_redirects')
