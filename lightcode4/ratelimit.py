import time
import threading
from collections import deque
from dataclasses import dataclass
from typing import Dict, Optional

@dataclass
class RateLimitConfig:
    requests_per_second: float = 10.0
    burst: int = 20
    per_host: bool = True

class TokenBucket:
    def __init__(self, rate: float, burst: int):
        self.rate = rate
        self.burst = burst
        self.tokens = float(burst)
        self.last_update = time.monotonic()
        self._lock = threading.Lock()

    def consume(self, tokens: int = 1) -> float:
        with self._lock:
            now = time.monotonic()
            elapsed = now - self.last_update
            self.tokens = min(self.burst, self.tokens + elapsed * self.rate)
            self.last_update = now

            if self.tokens >= tokens:
                self.tokens -= tokens
                return 0.0

            needed = tokens - self.tokens
            wait_time = needed / self.rate
            self.tokens = 0.0
            return wait_time

    def try_consume(self, tokens: int = 1) -> bool:
        with self._lock:
            now = time.monotonic()
            elapsed = now - self.last_update
            self.tokens = min(self.burst, self.tokens + elapsed * self.rate)
            self.last_update = now

            if self.tokens >= tokens:
                self.tokens -= tokens
                return True
            return False

class RateLimiter:
    def __init__(self, config: Optional[RateLimitConfig] = None):
        self.config = config or RateLimitConfig()
        self.buckets: Dict[str, TokenBucket] = {}
        self._lock = threading.Lock()

    def _get_bucket(self, key: str) -> TokenBucket:
        with self._lock:
            if key not in self.buckets:
                self.buckets[key] = TokenBucket(self.config.requests_per_second, self.config.burst)
            return self.buckets[key]

    def acquire(self, host: str = "default", tokens: int = 1) -> float:
        if self.config.per_host:
            key = host
        else:
            key = "global"
        bucket = self._get_bucket(key)
        return bucket.consume(tokens)

    def try_acquire(self, host: str = "default", tokens: int = 1) -> bool:
        if self.config.per_host:
            key = host
        else:
            key = "global"
        bucket = self._get_bucket(key)
        return bucket.try_consume(tokens)

    def wait_if_needed(self, host: str = "default", tokens: int = 1):
        wait_time = self.acquire(host, tokens)
        if wait_time > 0:
            time.sleep(wait_time)

    def reset(self):
        with self._lock:
            self.buckets.clear()

DEFAULT_LIMITER = RateLimiter()
