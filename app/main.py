from __future__ import annotations

import logging
from contextlib import asynccontextmanager

import anyio.to_thread
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from app.api.routes import router
from app.config import Settings
from app.container import Container
from app.errors import DomainError, IdempotencyInProgress
from app.services.payments.provider import PaymentProvider
from app.workers import BackgroundWorkers

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s [%(threadName)s] %(name)s: %(message)s")


def create_app(settings: Settings | None = None, payments: PaymentProvider | None = None) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # Sync handlers run in a thread pool; size it to roughly the DB pool.
        anyio.to_thread.current_default_thread_limiter().total_tokens = settings.db_pool_size + settings.db_max_overflow
        container = Container.build(settings, payments)
        app.state.container = container
        workers = BackgroundWorkers(container)
        if settings.workers_enabled:
            workers.start()
        yield
        workers.stop()
        container.engine.dispose()

    app = FastAPI(title="Omnichannel Inventory Reservation", lifespan=lifespan)
    app.include_router(router)

    @app.exception_handler(DomainError)
    async def domain_error(_: Request, exc: DomainError):
        headers = {"Retry-After": "1"} if isinstance(exc, IdempotencyInProgress) else None
        return JSONResponse(status_code=exc.http_status, content=exc.to_body(), headers=headers)

    return app


app = create_app()
