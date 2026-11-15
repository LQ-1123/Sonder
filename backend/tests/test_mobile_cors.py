"""The packaged WebView origin can read credentialed API responses."""
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("CORS_ORIGINS", "https://47-104-24-236.sslip.io")
    from app.main import create_app

    app = create_app()

    @app.get("/_test_cors_failure")
    def failure():
        raise HTTPException(503, "Temporarily unavailable", headers={"Retry-After": "3"})

    # create_app mounts the exported site at '/', so register the test API ahead
    # of that catch-all instead of accidentally testing a static-file 404.
    app.router.routes.insert(0, app.router.routes.pop())

    return TestClient(app)


def test_packaged_app_can_read_credentialed_startup_response(client):
    response = client.get("/api/v3/auth/config", headers={"Origin": "https://localhost"})
    assert response.status_code == 200
    assert response.headers["Access-Control-Allow-Origin"] == "https://localhost"
    assert response.headers.get("Access-Control-Allow-Credentials") == "true"


def test_native_session_and_csrf_preflight_allows_credentials(client):
    response = client.options("/api/v3/client/bootstrap", headers={
        "Origin": "https://localhost", "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-session-token,x-csrf-token",
    })
    assert response.status_code == 200
    assert response.headers.get("Access-Control-Allow-Credentials") == "true"
    allowed = response.headers["Access-Control-Allow-Headers"].lower()
    assert "x-session-token" in allowed and "x-csrf-token" in allowed


def test_allowed_app_reads_http_error_instead_of_failed_to_fetch(client):
    response = client.get("/_test_cors_failure", headers={"Origin": "https://localhost"})
    assert response.status_code == 503
    assert response.headers.get("Access-Control-Allow-Credentials") == "true"
    exposed = response.headers.get("Access-Control-Expose-Headers", "").lower()
    assert "retry-after" in exposed


def test_credentialed_cors_never_uses_a_wildcard_allowlist(monkeypatch):
    monkeypatch.setenv("CORS_ORIGINS", "*,https://47-104-24-236.sslip.io")
    from app.main import create_app

    client = TestClient(create_app())
    response = client.options("/api/v3/auth/config", headers={
        "Origin": "https://untrusted.example", "Access-Control-Request-Method": "GET",
    })
    assert response.status_code == 400
    assert "Access-Control-Allow-Origin" not in response.headers
    allowed = client.get("/api/v3/auth/config", headers={"Origin": "https://47-104-24-236.sslip.io"})
    assert allowed.headers["Access-Control-Allow-Origin"] == "https://47-104-24-236.sslip.io"
