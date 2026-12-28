"""Limits for public requests that cost money or start Docker containers.

Counts live in this process's memory, so run exactly one app process (threads
are fine). Each extra process would get its own separate allowance.
"""

import math
import threading
import time
from collections import deque
from contextlib import contextmanager

from flask import request
from werkzeug.exceptions import TooManyRequests


WINDOW_SECONDS = 3600


class CostLimit:
    """Cap simultaneous runs, plus hourly starts per client and for all clients."""

    def __init__(self, slots, per_client, overall):
        self.slots = slots
        self.per_client = per_client
        self.overall = overall
        self.starts = deque()  # (time, client), oldest first; at most `overall` entries
        self.lock = threading.Lock()

    @contextmanager
    def run(self):
        """Hold one slot for the block, or raise a 429 before any work starts."""
        if not self.slots.acquire(blocking=False):
            raise TooManyRequests("Replay is busy with other requests. Try again shortly.", retry_after=10)
        try:
            self._count_start(request.remote_addr)
            yield
        finally:
            self.slots.release()

    def _count_start(self, client):
        with self.lock:
            now = time.monotonic()
            while self.starts and now - self.starts[0][0] >= WINDOW_SECONDS:
                self.starts.popleft()
            own = [started for started, who in self.starts if who == client]
            if len(own) >= self.per_client:
                oldest = own[0]
            elif len(self.starts) >= self.overall:
                oldest = self.starts[0][0]
            else:
                self.starts.append((now, client))
                return
        raise TooManyRequests("Hourly request limit reached. Try again later.",
                              retry_after=math.ceil(oldest + WINDOW_SECONDS - now))


# Every route that starts a container shares these slots.
docker_slots = threading.BoundedSemaphore(2)

generation = CostLimit(threading.BoundedSemaphore(2), per_client=10, overall=60)
# Retesting saved cases sends one check per case, so this allowance is larger.
rule_checks = CostLimit(docker_slots, per_client=300, overall=1500)
historical_runs = CostLimit(docker_slots, per_client=30, overall=200)
