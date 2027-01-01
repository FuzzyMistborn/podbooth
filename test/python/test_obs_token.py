"""The OBS browser source's LiveKit token: a hidden, receive-only participant."""
import jwt
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import settings
from app.routers import sessions as sessions_router


def test_obs_token_is_hidden_and_receive_only(session):
    app = FastAPI()
    app.include_router(sessions_router.router)

    r = TestClient(app).get(
        f"/api/session/{session.id}/obs-token", headers={"X-Host-Token": "host-secret"}
    )

    assert r.status_code == 200
    grants = jwt.decode(r.json()["token"], settings.livekit_api_secret, algorithms=["HS256"])["video"]
    assert grants["hidden"] is True
    assert grants["canPublish"] is False
    assert grants["canPublishData"] is False
