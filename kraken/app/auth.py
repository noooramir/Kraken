"""
Login for the Kraken security dashboard.

One security-team account. The default username and password are below and can
be changed without touching code by setting KRAKEN_USERNAME / KRAKEN_PASSWORD in
kraken/.env (see .env.example).

How it works
- POST /api/auth/login checks the username and password and sets an HttpOnly
  session cookie. Sessions live in memory, so restarting Kraken logs everyone out.
- Every page and every /api/ route needs that cookie, EXCEPT:
    /login, /static/*, /api/auth/*   (needed to show and submit the login form)
    /api/inspect                     (MarketFlow calls this machine-to-machine for its
                                      inline checks; it has no browser session)
- Five wrong passwords from the same address lock that address out for 60 seconds.
"""
import os
import secrets
import time

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel

DEFAULT_USERNAME = "security"
DEFAULT_PASSWORD = "Kraken@2026"

SESSION_COOKIE = "kraken_session"
SESSION_TTL = 8 * 60 * 60          # 8 hours
MAX_FAILS, LOCK_SECONDS = 5, 60

PUBLIC_PATHS = {"/login", "/api/auth/login", "/api/auth/logout", "/api/auth/me", "/api/inspect", "/favicon.ico"}
PUBLIC_PREFIXES = ("/static/",)

_SESSIONS = {}      # token -> {"user", "created", "expires"}
_FAILS = {}         # client ip -> {"count", "until"}
LOGIN_LOG = []      # last 50 sign-in attempts, shown to the security team

router = APIRouter()


def _creds():
    return (os.environ.get("KRAKEN_USERNAME") or DEFAULT_USERNAME,
            os.environ.get("KRAKEN_PASSWORD") or DEFAULT_PASSWORD)


def _ip(request):
    return request.client.host if request.client else "unknown"


def session_for(request):
    tok = request.cookies.get(SESSION_COOKIE)
    s = _SESSIONS.get(tok) if tok else None
    if not s:
        return None
    if s["expires"] < time.time():
        _SESSIONS.pop(tok, None)
        return None
    return s


def _log(user, ip, ok, note=""):
    LOGIN_LOG.insert(0, {"ts": time.strftime("%Y-%m-%d %H:%M:%S"), "user": user, "ip": ip, "ok": ok, "note": note})
    del LOGIN_LOG[50:]


def is_public(path):
    return path in PUBLIC_PATHS or path.startswith(PUBLIC_PREFIXES)


async def require_login(request: Request, call_next):
    """HTTP middleware: lets public paths through, otherwise needs a valid session."""
    path = request.url.path
    if path == "/static/index.html":                 # the dashboard page itself is never public
        return RedirectResponse("/" if session_for(request) else "/login", status_code=302)
    if is_public(path) or session_for(request):
        return await call_next(request)
    if path.startswith("/api/"):
        return JSONResponse({"error": "not signed in"}, status_code=401)
    return RedirectResponse("/login", status_code=302)


class LoginReq(BaseModel):
    username: str
    password: str


@router.post("/api/auth/login")
def login(req: LoginReq, request: Request):
    ip = _ip(request)
    f = _FAILS.get(ip)
    if f and f["until"] > time.time():
        wait = int(f["until"] - time.time()) + 1
        return JSONResponse({"ok": False, "error": f"Too many wrong attempts. Try again in {wait} seconds."}, status_code=429)

    user, pw = _creds()
    good = secrets.compare_digest(req.username.strip().encode(), user.encode()) and \
        secrets.compare_digest(req.password.encode(), pw.encode())
    if not good:
        f = _FAILS.setdefault(ip, {"count": 0, "until": 0})
        f["count"] += 1
        if f["count"] >= MAX_FAILS:
            f.update(count=0, until=time.time() + LOCK_SECONDS)
        _log(req.username.strip()[:40], ip, False, "wrong username or password")
        return JSONResponse({"ok": False, "error": "Wrong username or password."}, status_code=401)

    _FAILS.pop(ip, None)
    tok = secrets.token_urlsafe(32)
    now = time.time()
    _SESSIONS[tok] = {"user": user, "created": now, "expires": now + SESSION_TTL}
    _log(user, ip, True)
    resp = JSONResponse({"ok": True, "user": user})
    resp.set_cookie(SESSION_COOKIE, tok, max_age=SESSION_TTL, httponly=True, samesite="lax", path="/")
    return resp


@router.post("/api/auth/logout")
def logout(request: Request):
    tok = request.cookies.get(SESSION_COOKIE)
    s = _SESSIONS.pop(tok, None) if tok else None
    if s:
        _log(s["user"], _ip(request), True, "signed out")
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


@router.get("/api/auth/me")
def me(request: Request):
    s = session_for(request)
    if not s:
        return JSONResponse({"signed_in": False}, status_code=401)
    return {"signed_in": True, "user": s["user"],
            "since": time.strftime("%H:%M", time.localtime(s["created"])),
            "expires": time.strftime("%H:%M", time.localtime(s["expires"]))}


@router.get("/api/auth/log")
def login_log():
    """Recent sign-in attempts (protected: only a signed-in user can read it)."""
    return LOGIN_LOG
