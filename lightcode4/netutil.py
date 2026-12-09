"""Transport layer: rate-limited, session-aware HTTP plus DNS, TCP and TLS probes."""
from __future__ import annotations

import asyncio
import ssl
import tempfile
import time
from dataclasses import dataclass, field

import httpx

from .ratelimit import RateLimiter as SyncRateLimiter, RateLimitConfig, TokenBucket


class AsyncRateLimiter:
    """Async wrapper around the sync RateLimiter for use in async contexts."""
    def __init__(self, config: RateLimitConfig | None = None):
        self._sync = SyncRateLimiter(config)

    async def acquire(self, host: str = "default", tokens: int = 1) -> float:
        return await asyncio.get_event_loop().run_in_executor(None, self._sync.acquire, host, tokens)

    async def try_acquire(self, host: str = "default", tokens: int = 1) -> bool:
        return await asyncio.get_event_loop().run_in_executor(None, self._sync.try_acquire, host, tokens)


@dataclass
class Resp:
    status: int = 0
    headers: dict = field(default_factory=dict)
    text: str = ""
    elapsed: float = 0.0
    url: str = ""
    error: str | None = None
    request_dump: str = ""

    @property
    def ok(self) -> bool:
        return self.error is None

    def body(self, limit: int = 4000) -> str:
        return self.text[:limit]

    def header(self, name: str) -> str:
        lowered = name.lower()
        for key, value in self.headers.items():
            if key.lower() == lowered:
                return value
        return ""

    def dump(self, limit: int = 4000) -> str:
        head = "\n".join(f"{k}: {v}" for k, v in list(self.headers.items())[:25])
        return f"{self.request_dump}\n--- response {self.status} in {self.elapsed*1000:.0f}ms ---\n{head}\n\n{self.body(limit)}"


class Net:
    def __init__(self, cfg, limiter: AsyncRateLimiter, session=None) -> None:
        self.cfg = cfg
        self.limiter = limiter
        self.session = session
        self._client: httpx.AsyncClient | None = None

    async def __aenter__(self) -> "Net":
        cookies = self.session.jar if self.session else None
        self._client = httpx.AsyncClient(
            follow_redirects=self.cfg.follow_redirects,
            verify=self.cfg.verify_tls,
            timeout=httpx.Timeout(self.cfg.timeout),
            headers={"User-Agent": self.cfg.user_agent, "Accept": "*/*"},
            proxy=self.cfg.proxy,
            cookies=cookies,
        )
        if self.session:
            await self.session.prepare(self)
        return self

    async def __aexit__(self, *exc) -> None:
        if self._client:
            await self._client.aclose()

    async def request(
        self,
        method: str,
        url: str,
        *,
        params: dict | None = None,
        data: dict | None = None,
        headers: dict | None = None,
        read_body: bool = True,
        auth: bool = True,
    ) -> Resp:
        assert self._client is not None, "Net must be used as an async context manager"

        await self.limiter.acquire()

        final_headers = dict(headers or {})
        if auth and self.session:
            final_headers.update(await self.session.prepare(self))
            final_headers.update(self.session.csrf_headers())
            data = self.session.csrf_body(data)

        dump = f"{method} {url}"
        if params:
            dump += f"\nparams: {params}"
        if data:
            dump += f"\nbody: {data}"

        last = Resp(url=url, request_dump=dump)
        attempts = self.cfg.retries + 1
        relogin_used = False

        for attempt in range(attempts):
            started = time.perf_counter()
            try:
                r = await self._client.request(method, url, params=params, data=data, headers=final_headers)
                if self.session:
                    self.session.observe(r.status_code, r.cookies, r.headers)
                if (
                    auth and self.session and self.session.can_relogin
                    and r.status_code in (401, 403) and not relogin_used
                ):
                    relogin_used = True
                    await self.session.login(self)
                    final_headers.update(self.session.headers)
                    continue
                return Resp(
                    status=r.status_code,
                    headers=dict(r.headers),
                    text=r.text if read_body else "",
                    elapsed=time.perf_counter() - started,
                    url=str(r.url),
                    request_dump=dump,
                )
            except Exception as exc:  # noqa: BLE001
                last = Resp(url=url, error=f"{type(exc).__name__}: {exc}", request_dump=dump)
                await asyncio.sleep(0.2 * (attempt + 1))
        return last

    async def get(self, url: str, **kw) -> Resp:
        return await self.request("GET", url, **kw)

    async def post(self, url: str, **kw) -> Resp:
        return await self.request("POST", url, **kw)


# ------------------------------------------------------------ DNS / TCP / TLS

async def resolve(host: str, rtype: str = "A") -> list[str]:
    try:
        import dns.resolver
    except ImportError:
        return []
    try:
        answers = await asyncio.get_event_loop().run_in_executor(
            None, lambda: dns.resolver.resolve(host, rtype, lifetime=4.0)
        )
        return [str(r).rstrip(".") for r in answers]
    except Exception:
        return []


async def tcp_probe(host: str, port: int, timeout: float = 3.0) -> dict | None:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=timeout)
        banner = b""
        try:
            writer.write(b"\r\n")
            await asyncio.sleep(0.1)
            banner = await asyncio.wait_for(writer.read(256), timeout=0.5)
        except Exception:
            pass
        writer.close()
        await writer.wait_closed()
        return {"port": port, "banner": banner.decode(errors="replace").strip()}
    except Exception:
        return None


async def tls_meta(host: str, port: int = 443) -> dict:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        sock = await asyncio.wait_for(asyncio.open_connection(host, port, ssl=ctx), timeout=4.0)
        _, writer = sock
        ssl_obj = writer.get_extra_info("ssl_object")
        cert = ssl_obj.getpeercert()
        cipher = ssl_obj.cipher()
        version = ssl_obj.version()
        writer.close()
        await writer.wait_closed()
        return {
            "version": version,
            "cipher": cipher[0] if cipher else "",
            "cipher_bits": cipher[2] if cipher else 0,
            "subject": dict(x[0] for x in cert.get("subject", [])),
            "issuer": dict(x[0] for x in cert.get("issuer", [])),
            "san": [x[1] for x in cert.get("subjectAltName", [])],
            "not_after": cert.get("notAfter", ""),
        }
    except Exception as exc:
        return {"error": str(exc)}


async def zone_transfer(host: str) -> list[str]:
    try:
        import dns.resolver, dns.query, dns.zone
    except ImportError:
        return []
    try:
        ns_answers = await asyncio.get_event_loop().run_in_executor(
            None, lambda: dns.resolver.resolve(host, "NS", lifetime=4.0)
        )
    except Exception:
        return []
    for ns in ns_answers:
        try:
            ns_ip = await asyncio.get_event_loop().run_in_executor(
                None, lambda: dns.resolver.resolve(str(ns).rstrip("."), "A", lifetime=4.0)
            )
            for ip in ns_ip:
                try:
                    z = await asyncio.get_event_loop().run_in_executor(
                        None, lambda: dns.query.xfr(str(ip), host, timeout=5.0)
                    )
                    zone = dns.zone.from_xfr(z)
                    return [f"{name}.{host}" for name in zone.iterate_rdatas()]
                except Exception:
                    continue
        except Exception:
            continue
    return []


# ------------------------------------------------------------ payload helpers

def mask_secret_value(text: str) -> str:
    import re
    text = re.sub(r"Bearer\s+[\w\-.]+", "Bearer <REDACTED>", text, flags=re.I)
    text = re.sub(r"Basic\s+[\w=]+", "Basic <REDACTED>", text, flags=re.I)
    text = re.sub(r"(password|secret|token|api[_-]?key|access[_-]?token)[\s=:]+[\w\-.]+", r"\1=<REDACTED>", text, flags=re.I)
    return text