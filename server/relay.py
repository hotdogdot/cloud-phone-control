"""Single-device development relay for consent-based Android screen sharing."""

import argparse
import ipaddress
import secrets
import ssl
import time
from dataclasses import dataclass, field
from pathlib import Path

from aiohttp import web


WEB_DIR = Path(__file__).resolve().parents[1] / "web" / "hotdog"
MAX_FRAME_BYTES = 384 * 1024
MAX_FILE_BYTES = 4 * 1024 * 1024
PAIRING_SECONDS = 120
FRAME_FRESH_SECONDS = 5
SESSION_IDLE_SECONDS = 30
TASK_SECONDS = 24
PROGRAM_STATES = {"running", "stopped", "starting", "stopping", "unavailable", "unknown"}
TASK_CAPABILITIES = {
    "tap": "control", "swipe": "control", "program-status": "termux",
    "program-start": "termux", "program-stop": "termux", "save-file": "files",
}


@dataclass
class Task:
    id: str
    kind: str
    payload: dict
    deadline: float
    state: str = "queued"
    result: str = ""
    file: bytes = b""

    def summary(self):
        return {"id": self.id, "kind": self.kind, "status": self.state, "result": self.result}


@dataclass
class Share:
    name: str
    last_seen: float
    id: str
    token: str
    sequence: int = 0
    jpeg: bytes = b""
    capabilities: dict = field(default_factory=dict)
    program: str = "unknown"
    task: Task | None = None


def app_for(viewer_key):
    pairing = None
    share = None

    def has_secret(supplied, expected):
        return isinstance(supplied, str) and secrets.compare_digest(
            supplied.encode("utf-8"), expected.encode("utf-8"),
        )

    def authorize(request, key):
        if not has_secret(request.headers.get("Authorization"), "Bearer " + key):
            raise web.HTTPUnauthorized()

    def get_share():
        nonlocal share
        if share and time.monotonic() - share.last_seen > SESSION_IDLE_SECONDS:
            share = None
        return share

    def device_share(request):
        current = get_share()
        if current is None:
            raise web.HTTPUnauthorized()
        authorize(request, current.token)
        return current

    def is_fresh(current):
        return bool(current.jpeg) and time.monotonic() - current.last_seen <= FRAME_FRESH_SECONDS

    def current_task(current):
        task = current.task
        if task and task.state in ("queued", "working") and time.monotonic() >= task.deadline:
            task.state, task.result, task.file = "failed", "timeout", b""
        return task

    def put_task(current, kind, payload, filename_contents=b""):
        if not current.capabilities.get(TASK_CAPABILITIES[kind]):
            raise web.HTTPForbidden(text="Not approved on Android.")
        task = current_task(current)
        if task and task.state in ("queued", "working"):
            raise web.HTTPConflict(text="A request is already in progress.")
        task = Task(secrets.token_urlsafe(12), kind, payload, time.monotonic() + TASK_SECONDS,
                    file=filename_contents)
        current.task = task
        return web.json_response(task.summary(), status=202)

    def viewer_share(request):
        authorize(request, viewer_key)
        current = get_share()
        if current is None or current.id != request.query.get("session") or not is_fresh(current):
            raise web.HTTPConflict(text="No active screen session.")
        return current

    async def json_object(request, limit):
        raw = await request.read()
        if len(raw) > limit:
            raise web.HTTPRequestEntityTooLarge(max_size=limit, actual_size=len(raw))
        try:
            data = await request.json()
        except (ValueError, UnicodeError) as error:
            raise web.HTTPBadRequest() from error
        if not isinstance(data, dict):
            raise web.HTTPBadRequest()
        return data

    async def new_code(request):
        nonlocal pairing
        authorize(request, viewer_key)
        if get_share() is not None:
            raise web.HTTPConflict(text="End the current session first.")
        code = secrets.token_urlsafe(9)
        pairing = code, time.monotonic() + PAIRING_SECONDS
        return web.json_response({"code": code, "expires_in": PAIRING_SECONDS})

    async def pair(request):
        nonlocal pairing, share
        data = await json_object(request, 2048)
        name = data.get("name")
        if not isinstance(name, str) or not name.strip() or len(name) > 60:
            raise web.HTTPBadRequest(text="Expected a device name of 1–60 characters.")
        if not pairing or time.monotonic() >= pairing[1] or not has_secret(data.get("code"), pairing[0]):
            raise web.HTTPUnauthorized(text="Pairing code is invalid or expired.")
        if get_share() is not None:
            raise web.HTTPConflict()
        pairing = None
        share = Share(name.strip(), time.monotonic(), secrets.token_urlsafe(12), secrets.token_urlsafe(32))
        caps = data.get("capabilities")
        if isinstance(caps, dict):
            share.capabilities = {
                cap: caps.get(cap) is True for cap in ("control", "termux", "files")
            }
        return web.json_response({"token": share.token})

    async def upload_frame(request):
        current = device_share(request)
        if request.content_type != "image/jpeg":
            raise web.HTTPUnsupportedMediaType()
        jpeg = await request.read()
        # A request may finish after the viewer has ended the session.
        if device_share(request) is not current:
            raise web.HTTPUnauthorized()
        if len(jpeg) > MAX_FRAME_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_FRAME_BYTES, actual_size=len(jpeg))
        if not jpeg.startswith(b"\xff\xd8") or not jpeg.endswith(b"\xff\xd9"):
            raise web.HTTPBadRequest(text="Expected a JPEG image.")
        if jpeg != current.jpeg:
            current.jpeg = jpeg
            current.sequence += 1
        current.last_seen = time.monotonic()
        return web.Response(status=204)

    async def viewer_task(request):
        authorize(request, viewer_key)
        data = await json_object(request, 2048)
        current = viewer_share(request)
        kind = data.get("kind")
        if kind in ("program-status", "program-start", "program-stop"):
            return put_task(current, kind, {})
        if kind not in ("tap", "swipe"):
            raise web.HTTPBadRequest()
        # A gesture must refer to a recent frame from this session.
        seq = data.get("sequence")
        if type(seq) is not int or seq < current.sequence - 4 or not 0 < seq <= current.sequence:
            raise web.HTTPConflict(text="Screen frame changed.")
        fields = ("x", "y", "toX", "toY") if kind == "swipe" else ("x", "y")
        payload = {name: data.get(name) for name in fields}
        if any(type(value) is not int or not 0 <= value <= 10_000 for value in payload.values()):
            raise web.HTTPBadRequest(text="Coordinates are out of range.")
        dimensions = {name: data.get(name) for name in ("imageWidth", "imageHeight")}
        if any(type(value) is not int or not 1 <= value <= 640 for value in dimensions.values()):
            raise web.HTTPBadRequest(text="Invalid image geometry.")
        payload.update(dimensions)
        return put_task(current, kind, payload)

    async def viewer_file(request):
        current = viewer_share(request)
        if not current.capabilities.get("files"):
            raise web.HTTPForbidden()
        name = request.query.get("name", "").strip()
        if (not name or name in (".", "..") or len(name.encode()) > 150
            or any(char in '/\\:*?"<>|' or ord(char) < 32 or ord(char) == 127 for char in name)):
            raise web.HTTPBadRequest(text="Invalid file name.")
        data = await request.read()
        if viewer_share(request) is not current:
            raise web.HTTPConflict()
        if not data:
            raise web.HTTPBadRequest(text="Empty file.")
        if len(data) > MAX_FILE_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_FILE_BYTES, actual_size=len(data))
        return put_task(current, "save-file", {"name": name, "size": len(data)}, data)

    async def device_task(request):
        current = device_share(request)
        task = current_task(current)
        if not task or task.state != "queued":
            return web.Response(status=204)
        task.state = "working"
        return web.json_response({"id": task.id, "kind": task.kind, **task.payload})

    async def device_file(request):
        current = device_share(request)
        task = current_task(current)
        if not task or task.id != request.query.get("id") or task.kind != "save-file" or task.state != "working":
            raise web.HTTPNotFound()
        return web.Response(body=task.file, content_type="application/octet-stream")

    async def device_result(request):
        device_share(request)
        data = await json_object(request, 2048)
        current = device_share(request)
        task = current_task(current)
        if not task or task.id != data.get("id") or task.state != "working":
            raise web.HTTPConflict()
        result = data.get("result")
        if not isinstance(result, str) or len(result) > 160:
            raise web.HTTPBadRequest()
        program = data.get("program")
        if isinstance(program, str) and program in PROGRAM_STATES:
            current.program = program
        task.state = "done" if data.get("ok") is True else "failed"
        task.result, task.file = result, b""
        return web.Response(status=204)

    async def stop_device(request):
        nonlocal share
        device_share(request)
        share = None
        return web.Response(status=204)

    async def status(request):
        authorize(request, viewer_key)
        current = get_share()
        if current is None:
            return web.json_response({"status": "waiting"})
        fresh = is_fresh(current)
        phase = "sharing" if fresh else "stale" if current.jpeg else "connected"
        task = current_task(current)
        return web.json_response({
            "status": phase, "session": current.id, "name": current.name,
            "sequence": current.sequence if fresh else 0,
            "capabilities": current.capabilities, "program": current.program if fresh else "unknown",
            "task": task.summary() if task else None,
        })

    async def get_frame(request):
        authorize(request, viewer_key)
        current = get_share()
        if current is None or current.id != request.query.get("session") or not is_fresh(current):
            return web.Response(status=204)
        return web.Response(body=current.jpeg, content_type="image/jpeg", headers={
            "X-Frame-Sequence": str(current.sequence),
        })

    async def stop_viewer(request):
        nonlocal share, pairing
        authorize(request, viewer_key)
        share = pairing = None
        return web.Response(status=204)

    @web.middleware
    async def security_headers(request, handler):
        headers = {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": (
                "default-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'"
            ),
        }
        try:
            response = await handler(request)
        except web.HTTPException as error:
            error.headers.update(headers)
            raise
        response.headers.update(headers)
        return response

    def asset(filename):
        async def handler(_request):
            return web.FileResponse(WEB_DIR / filename)
        return handler

    app = web.Application(client_max_size=MAX_FILE_BYTES + 1, middlewares=[security_headers])
    app.add_routes([
        web.get("/", asset("live.html")),
        web.get("/live.js", asset("live.js")),
        web.get("/live.css", asset("live.css")),
        web.get("/styles.css", asset("styles.css")),
        web.get("/downloads/hotdog.apk", asset("downloads/hotdog.apk")),
        web.post("/api/pairing", new_code),
        web.get("/api/session", status),
        web.get("/api/frame", get_frame),
        web.post("/api/task", viewer_task),
        web.post("/api/file", viewer_file),
        web.delete("/api/session", stop_viewer),
        web.post("/api/device/pair", pair),
        web.post("/api/device/frame", upload_frame),
        web.get("/api/device/task", device_task),
        web.get("/api/device/file", device_file),
        web.post("/api/device/result", device_result),
        web.delete("/api/device/session", stop_device),
    ])
    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", type=ipaddress.IPv4Address)
    parser.add_argument("--port", default=8787, type=int)
    parser.add_argument("--cert", help="TLS certificate chain (PEM)")
    parser.add_argument("--key", help="TLS private key (PEM)")
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key) or (not args.host.is_loopback and not args.cert):
        parser.error("Provide --cert and --key when binding outside loopback.")
    context = None
    if args.cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.cert, args.key)
    key = secrets.token_urlsafe(32)
    print(f"Viewer key (valid until the relay restarts): {key}", flush=True)
    web.run_app(app_for(key), host=str(args.host), port=args.port, ssl_context=context, access_log=None)


if __name__ == "__main__":
    main()
