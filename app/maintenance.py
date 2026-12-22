"""Periodic housekeeping.

These used to run once, at startup, so a long-lived container never retried a
track that went quiet mid-session until someone opened the Files panel (or the
server restarted), and retention / R2-expiry purges only fired on a restart.
"""
import asyncio
import logging

from app import models
from app.routers.upload import recover_orphaned_chunks

logger = logging.getLogger(__name__)

RECOVERY_INTERVAL_S = 5 * 60
PURGE_INTERVAL_S = 60 * 60


async def sweep_orphans() -> int:
    """Queue assembly for abandoned chunk groups in every session."""
    queued = 0
    for session in models.list_sessions():
        try:
            queued += await recover_orphaned_chunks(session)
        except Exception:
            logger.exception("maintenance: orphan recovery failed for session %s", session.id)
        await asyncio.sleep(0)  # the directory scans are synchronous — let requests in between sessions
    return queued


async def purge() -> None:
    for fn in (models.purge_expired, models.purge_expired_r2):
        try:
            await fn()
        except Exception:
            logger.exception("maintenance: %s failed", fn.__name__)


async def maintenance_loop(recovery_interval_s: float = RECOVERY_INTERVAL_S,
                           purge_interval_s: float = PURGE_INTERVAL_S) -> None:
    """Runs until cancelled. The startup pass has already happened, so each
    sleep comes first."""
    since_purge = 0.0
    while True:
        await asyncio.sleep(recovery_interval_s)
        await sweep_orphans()
        since_purge += recovery_interval_s
        if since_purge >= purge_interval_s:
            since_purge = 0.0
            await purge()
