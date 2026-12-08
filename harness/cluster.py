"""Runs the real topology as OS processes: a mock payment provider and two
uvicorn replicas on one Postgres. Used by the crash tests (they really SIGKILL
a replica) and reusable from the harness."""
from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent  # project root


def _wait_healthy(url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            if httpx.get(f"{url}/health", timeout=0.5).status_code == 200:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.1)
    raise RuntimeError(f"{url} did not become healthy")


class Cluster:
    def __init__(self, database_url: str, log_dir: Path, replica_ports=(18001, 18002), provider_port=19000,
                 extra_env: dict | None = None):
        self.database_url = database_url
        self.log_dir = log_dir
        self.replica_ports = list(replica_ports)
        self.provider_port = provider_port
        self.extra_env = extra_env or {}
        self.procs: dict[str, subprocess.Popen] = {}

    @property
    def provider_url(self) -> str:
        return f"http://127.0.0.1:{self.provider_port}"

    def replica_url(self, i: int) -> str:
        return f"http://127.0.0.1:{self.replica_ports[i]}"

    def _spawn(self, name: str, module: str, port: int, env: dict) -> None:
        log = open(self.log_dir / f"{name}.log", "ab")
        self.procs[name] = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", module, "--host", "127.0.0.1", "--port", str(port),
             "--log-level", "warning"],
            cwd=ROOT, env={**os.environ, **env}, stdout=log, stderr=subprocess.STDOUT,
        )

    def start(self) -> "Cluster":
        self._spawn("provider", "harness.mock_payment_provider:app", self.provider_port,
                    {"PAYMENT_TIMEOUT_DELAY": "2.0", "APPROVE_RATE": "1.0", "DECLINE_RATE": "0.0"})
        _wait_healthy(self.provider_url)
        for i in range(len(self.replica_ports)):
            self.start_replica(i)
        return self

    def start_replica(self, i: int) -> None:
        env = {
            "DATABASE_URL": self.database_url,
            "REPLICA_ID": f"replica-{i + 1}",
            "PAYMENT_PROVIDER_URL": self.provider_url,
            "PAYMENT_TIMEOUT_SECONDS": "1.0",
            "SAGA_LEASE_SECONDS": "2",
            "RECONCILE_DELAY_SECONDS": "0.5",
            "IDEMPOTENCY_LEASE_SECONDS": "2",
            "WORKER_INTERVAL_SECONDS": "0.2",
            "FAULT_INJECTION_ENABLED": "true",
            "DB_POOL_SIZE": "10",
            "DB_MAX_OVERFLOW": "10",
            **self.extra_env,
        }
        self._spawn(f"replica-{i + 1}", "app.main:app", self.replica_ports[i], env)
        _wait_healthy(self.replica_url(i))

    def alive(self, i: int) -> bool:
        return self.procs[f"replica-{i + 1}"].poll() is None

    def kill9(self, i: int) -> None:
        os.kill(self.procs[f"replica-{i + 1}"].pid, signal.SIGKILL)
        self.procs[f"replica-{i + 1}"].wait()

    def ensure_up(self) -> None:
        for i in range(len(self.replica_ports)):
            if not self.alive(i):
                self.start_replica(i)

    def provider(self, **control) -> dict:
        return httpx.post(f"{self.provider_url}/_control", json=control, timeout=5).json()

    def ledger(self) -> dict:
        return httpx.get(f"{self.provider_url}/_ledger", timeout=5).json()

    def stop(self) -> None:
        for p in self.procs.values():
            if p.poll() is None:
                p.terminate()
        for p in self.procs.values():
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
