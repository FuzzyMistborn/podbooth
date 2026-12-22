from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from contextlib import asynccontextmanager
import asyncio
import logging
import os

from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded

from app.routers import sessions, upload, dashboard, login, export, transcribe, cloudsync, localupload, s3upload, outline
from app.routers.upload import recover_orphaned_chunks
from app.config import settings, insecure_defaults
from app.limiter import limiter
from app import models
from app.maintenance import maintenance_loop

_log_level = getattr(logging, os.getenv("LOG_LEVEL", "INFO").upper(), logging.INFO)
logging.basicConfig(
    level=_log_level,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
for _uvicorn_logger in ("uvicorn", "uvicorn.error", "uvicorn.access"):
    logging.getLogger(_uvicorn_logger).setLevel(_log_level)


@asynccontextmanager
async def lifespan(app: FastAPI):
    for warning in insecure_defaults(settings):
        logging.getLogger("podbooth.config").warning("INSECURE CONFIG: %s", warning)
    os.makedirs(settings.recordings_dir, exist_ok=True)
    models.load()
    await models.purge_expired()
    await models.purge_expired_r2()
    # Recover any chunks that were never finalized before the last shutdown
    # (e.g. a client crashed mid-recording). Assembly runs as background tasks.
    for session in models.list_sessions():
        await recover_orphaned_chunks(session)
    maintenance = asyncio.create_task(maintenance_loop())
    try:
        yield
    finally:
        maintenance.cancel()


app = FastAPI(title="PodBooth", lifespan=lifespan)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.mount("/static", StaticFiles(directory="app/static"), name="static")

app.include_router(login.router)
app.include_router(sessions.router)
app.include_router(upload.router)
app.include_router(dashboard.router)
app.include_router(export.router)
app.include_router(transcribe.router)
app.include_router(cloudsync.router)
app.include_router(localupload.router)
app.include_router(s3upload.router)
app.include_router(outline.router)
