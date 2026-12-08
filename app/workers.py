"""Background loops that run inside every replica.

* reservation-expiry: releases holds whose 5 minutes are up (no API call needed)
* saga-recovery: resumes sagas whose owner died, and reconciles PAYMENT_UNKNOWN

Both replicas run both loops. They never step on each other because work is
claimed with SELECT ... FOR UPDATE SKIP LOCKED and every saga step re-checks
the order status under a row lock. Killing one replica just means the other
picks up the work when the lease expires.
"""
from __future__ import annotations

import logging
import random
import threading
from typing import Callable

from app.container import Container
from app.services.reservation_service import ReservationService

log = logging.getLogger(__name__)


class BackgroundWorkers:
    def __init__(self, container: Container):
        self._c = container
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    def start(self) -> None:
        loops: dict[str, Callable[[], int]] = {
            "reservation-expiry": lambda: ReservationService.expire_due(self._c.session_factory),
            "saga-recovery": self._c.checkout.recover_once,
        }
        for name, fn in loops.items():
            t = threading.Thread(target=self._loop, args=(name, fn), name=name, daemon=True)
            t.start()
            self._threads.append(t)

    def stop(self) -> None:
        self._stop.set()
        for t in self._threads:
            t.join(timeout=5)

    def _loop(self, name: str, fn: Callable[[], int]) -> None:
        interval = self._c.settings.worker_interval_seconds
        while not self._stop.is_set():
            try:
                busy = fn()
            except Exception:
                log.exception("%s tick failed", name)
                busy = 0
            # Full batch? go again immediately. Otherwise sleep with jitter so the
            # two replicas don't poll in lock-step.
            if not busy:
                self._stop.wait(interval * random.uniform(0.5, 1.5))
