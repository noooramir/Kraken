"""
Login for the Kraken security dashboard.

Who can sign in
- Staff accounts from MarketFlow (AeroMart): role "employee" or "admin". Kraken asks
  MarketFlow's /api/auth/verify (with the service key) whether the password is right
  and what the role is. Customer accounts are refused.
- If MarketFlow is not running, the built-in break-glass account below still works
  (role admin). Change it with KRAKEN_USERNAME / KRAKEN_PASSWORD in kraken/.env.
- Only admins can read the sign-in log (/api/auth/log).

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

import httpx

from . import payloads

KRAKEN_ROLES = ("employee", "admin")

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

    name = req.username.strip()
    user, role, error = None, None, None
    try:
        r = httpx.post(f"{payloads.MARKETFLOW_URL}/api/auth/verify", timeout=3.0,
                       json={"username": name, "password": req.password},
                       headers={**payloads.MARKETFLOW_HEADERS, "X-Forwarded-For": ip}).json()
        if r.get("ok"):
            acct = r["user"]
            if acct["role"] not in KRAKEN_ROLES:
                _log(name[:40], ip, False, f"{acct['role']} account refused")
                return JSONResponse({"ok": False, "error": "Customer accounts cannot open the Kraken console. "
                                     "Sign in with an employee or admin account."}, status_code=403)
            user, role = acct["username"], acct["role"]
        else:
            error = r.get("error")
    except Exception:
        pass                                     # MarketFlow offline: only the break-glass account can sign in

    if not user:
        bu, bp = _creds()
        if secrets.compare_digest(name.encode(), bu.encode()) and secrets.compare_digest(req.password.encode(), bp.encode()):
            user, role = bu, "admin"
    if not user:
        f = _FAILS.setdefault(ip, {"count": 0, "until": 0})
        f["count"] += 1
        if f["count"] >= MAX_FAILS:
            f.update(count=0, until=time.time() + LOCK_SECONDS)
        msg = error if error and error.startswith(("Too many", "This account")) else "Wrong username or password."
        _log(name[:40], ip, False, msg)
        return JSONResponse({"ok": False, "error": msg}, status_code=401)

    _FAILS.pop(ip, None)
    tok = secrets.token_urlsafe(32)
    now = time.time()
    _SESSIONS[tok] = {"user": user, "role": role, "created": now, "expires": now + SESSION_TTL}
    _log(user, ip, True, role)
    resp = JSONResponse({"ok": True, "user": user, "role": role})
    resp.set_cookie(SESSION_COOKIE, tok, max_age=SESSION_TTL, httponly=True, samesite="strict", path="/")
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
    return {"signed_in": True, "user": s["user"], "role": s.get("role", "admin"),
            "since": time.strftime("%H:%M", time.localtime(s["created"])),
            "expires": time.strftime("%H:%M", time.localtime(s["expires"]))}


@router.get("/api/auth/log")
def login_log(request: Request):
    """Recent sign-in attempts. Admins only."""
    s = session_for(request)
    if not s or s.get("role") != "admin":
        return JSONResponse({"error": "Only admins can read the sign-in log."}, status_code=403)
    return LOGIN_LOG
