"""Relay for consent-based Android screen sharing and device commands."""

import argparse
import asyncio
import base64
import hashlib
import ipaddress
import os
import re
import secrets
import shutil
import ssl
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO

from aiohttp import web


WEB_DIR = Path(__file__).resolve().parents[1] / "web" / "hotdog"
DASHBOARD_DIR = WEB_DIR / "dist"
MAX_FRAME_BYTES = 384 * 1024
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_LARGE_FILE_BYTES = 500 * 1024 * 1024
MAX_SPOOL_BYTES = 2 * 1024 * 1024 * 1024
CHUNK_BYTES = MAX_FILE_BYTES
TRANSFER_IDLE_SECONDS = 180
MAX_SESSIONS = 16
PAIRING_SECONDS = 120
FRAME_FRESH_SECONDS = 5
SESSION_IDLE_SECONDS = 30
TASK_SECONDS = 24
PROGRAM_STATES = {"running", "stopped", "starting", "stopping", "unavailable", "unknown"}
TASK_CAPABILITIES = {
    "tap": "control", "swipe": "control", "program-status": "termux",
    "program-start": "termux", "program-stop": "termux", "save-file": "files",
}
PENDING_STATES = {"uploading", "queued", "working"}


@dataclass
class Transfer:
    stream: BinaryIO
    size: int
    received: int = 0
    delivered: int = 0


@dataclass
class Task:
    id: str
    kind: str
    payload: dict
    deadline: float
    state: str = "queued"
    result: str = ""
    file: bytes = b""
    transfer: Transfer | None = None

    def summary(self):
        data = {"id": self.id, "kind": self.kind, "status": self.state, "result": self.result}
        if self.transfer:
            data["transfer"] = {
                "size": self.transfer.size, "received": self.transfer.received,
                "delivered": self.transfer.delivered,
            }
        return data

    def release(self):
        self.file = b""
        if self.transfer:
            self.transfer.stream.close()


@dataclass
class Share:
    name: str
    last_seen: float
    id: str
    token: str
    pairing_id: str
    sequence: int = 0
    jpeg: bytes = b""
    capabilities: dict = field(default_factory=dict)
    program: str = "unknown"
    task: Task | None = None


def app_for(viewer_key):
    pairings: dict[str, tuple[str, float]] = {}
    shares: dict[str, Share] = {}

    def has_secret(supplied, expected):
        return isinstance(supplied, str) and secrets.compare_digest(
            supplied.encode("utf-8"), expected.encode("utf-8"),
        )

    def authorize(request, key):
        if not has_secret(request.headers.get("Authorization"), "Bearer " + key):
            raise web.HTTPUnauthorized()

    def live_shares():
        now = time.monotonic()
        for session, share in tuple(shares.items()):
            if now - share.last_seen > SESSION_IDLE_SECONDS:
                remove_share(session)
            else:
                current_task(share)
        return shares

    def remove_share(session):
        share = shares.pop(session, None)
        if share and share.task:
            share.task.release()

    def live_pairings():
        now = time.monotonic()
        for code, (_, deadline) in tuple(pairings.items()):
            if now >= deadline:
                del pairings[code]
        return pairings

    def device_share(request):
        supplied = request.headers.get("Authorization")
        for current in live_shares().values():
            if has_secret(supplied, "Bearer " + current.token):
                return current
        raise web.HTTPUnauthorized()

    def is_fresh(current):
        return bool(current.jpeg) and time.monotonic() - current.last_seen <= FRAME_FRESH_SECONDS

    def current_task(current):
        task = current.task
        if task and task.state in PENDING_STATES and time.monotonic() >= task.deadline:
            task.state, task.result = "failed", "timeout"
            task.release()
        return task

    def require_available(current, kind):
        if not current.capabilities.get(TASK_CAPABILITIES[kind]):
            raise web.HTTPForbidden(text="Not approved on Android.")
        task = current_task(current)
        if task and task.state in PENDING_STATES:
            raise web.HTTPConflict(text="A request is already in progress.")

    def put_task(current, kind, payload, filename_contents=b""):
        require_available(current, kind)
        task = Task(secrets.token_urlsafe(12), kind, payload, time.monotonic() + TASK_SECONDS,
                    file=filename_contents)
        current.task = task
        return web.json_response(task.summary(), status=202)

    def viewer_share(request):
        authorize(request, viewer_key)
        current = live_shares().get(request.query.get("session"))
        if current is None or not is_fresh(current):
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
        authorize(request, viewer_key)
        if len(live_shares()) + len(live_pairings()) >= MAX_SESSIONS:
            raise web.HTTPConflict(text="All session slots are in use.")
        code = secrets.token_urlsafe(9)
        pairing_id = secrets.token_urlsafe(12)
        pairings[code] = pairing_id, time.monotonic() + PAIRING_SECONDS
        return web.json_response({"id": pairing_id, "code": code, "expires_in": PAIRING_SECONDS})

    async def cancel_code(request):
        authorize(request, viewer_key)
        data = await json_object(request, 2048)
        code = data.get("code")
        if not isinstance(code, str):
            raise web.HTTPBadRequest()
        live_pairings().pop(code, None)
        return web.Response(status=204)

    async def pair(request):
        data = await json_object(request, 2048)
        name = data.get("name")
        if not isinstance(name, str) or not name.strip() or len(name) > 60:
            raise web.HTTPBadRequest(text="Expected a device name of 1–60 characters.")
        code = data.get("code")
        if not isinstance(code, str) or code not in live_pairings():
            raise web.HTTPUnauthorized(text="Pairing code is invalid or expired.")
        pairing_id, _ = pairings.pop(code)
        share = Share(name.strip(), time.monotonic(), secrets.token_urlsafe(12), secrets.token_urlsafe(32), pairing_id)
        caps = data.get("capabilities")
        if isinstance(caps, dict):
            share.capabilities = {
                cap: caps.get(cap) is True for cap in ("control", "termux", "files")
            }
            if caps.get("largeFiles") is True:
                share.capabilities["largeFiles"] = True
        shares[share.id] = share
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

    def file_name(value):
        if not isinstance(value, str):
            raise web.HTTPBadRequest(text="Invalid file name.")
        name = value.strip()
        try:
            length = len(name.encode())
        except UnicodeError as error:
            raise web.HTTPBadRequest(text="Invalid file name.") from error
        if (not name or name in (".", "..") or length > 150
                or any(char in '/\\:*?"<>|' or ord(char) < 32 or ord(char) == 127 for char in name)):
            raise web.HTTPBadRequest(text="Invalid file name.")
        return name

    async def viewer_file(request):
        current = viewer_share(request)
        require_available(current, "save-file")
        name = file_name(request.query.get("name"))
        data = await request.read()
        if viewer_share(request) is not current:
            raise web.HTTPConflict()
        if not data:
            raise web.HTTPBadRequest(text="Empty file.")
        if len(data) > MAX_FILE_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_FILE_BYTES, actual_size=len(data))
        return put_task(current, "save-file", {"name": name, "size": len(data)}, data)

    async def begin_upload(request):
        current = viewer_share(request)
        if not current.capabilities.get("files") or not current.capabilities.get("largeFiles"):
            raise web.HTTPForbidden(text="Update hotdog. on Android to receive large files.")
        data = await json_object(request, 2048)
        if viewer_share(request) is not current:
            raise web.HTTPConflict()
        upload_id = data.get("id")
        if not isinstance(upload_id, str) or not re.fullmatch(r"[a-f0-9]{32}", upload_id):
            raise web.HTTPBadRequest(text="Invalid upload ID.")
        name, size = file_name(data.get("name")), data.get("size")
        if type(size) is not int or size < 1:
            raise web.HTTPBadRequest(text="Invalid file size.")
        if size > MAX_LARGE_FILE_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_LARGE_FILE_BYTES, actual_size=size)
        previous = current_task(current)
        if previous and previous.id == upload_id and previous.transfer:
            if previous.payload["name"] != name or previous.transfer.size != size:
                raise web.HTTPConflict()
            return web.json_response(previous.summary(), status=202)
        require_available(current, "save-file")
        transfers = [share.task.transfer for share in live_shares().values()
                     if share.task and share.task.transfer and not share.task.transfer.stream.closed]
        reserved = sum(transfer.size for transfer in transfers)
        unfilled = sum(transfer.size - transfer.received for transfer in transfers)
        try:
            if reserved + size > MAX_SPOOL_BYTES or unfilled + size > shutil.disk_usage(tempfile.gettempdir()).free:
                raise web.HTTPInsufficientStorage(text="Relay file storage is full.")
            stream = tempfile.TemporaryFile(buffering=0)
        except OSError as error:
            raise web.HTTPInsufficientStorage() from error
        task = Task(upload_id, "save-file", {"name": name, "size": size, "chunkSize": CHUNK_BYTES},
                    time.monotonic() + TRANSFER_IDLE_SECONDS, state="uploading", transfer=Transfer(stream, size))
        current.task = task
        return web.json_response(task.summary(), status=202)

    def transfer_offset(request, size):
        raw = request.query.get("offset", "")
        if not re.fullmatch(r"[0-9]{1,9}", raw):
            raise web.HTTPBadRequest(text="Missing or invalid file offset.")
        offset = int(raw)
        if offset >= size or offset % CHUNK_BYTES:
            raise web.HTTPBadRequest(text="Invalid file offset.")
        return offset

    def get_upload(current, request):
        task = current_task(current)
        if not task or task.id != request.query.get("id") or not task.transfer:
            raise web.HTTPNotFound()
        return task

    async def upload_chunk(request):
        authorize(request, viewer_key)
        session = request.query.get("session")
        current = live_shares().get(session)
        if current is None:
            raise web.HTTPConflict()
        task = get_upload(current, request)
        transfer = task.transfer
        offset = transfer_offset(request, transfer.size)
        length = min(CHUNK_BYTES, transfer.size - offset)
        data = await request.read()
        if len(data) != length:
            raise web.HTTPBadRequest(text="Incorrect chunk length.")
        if live_shares().get(session) is not current or get_upload(current, request) is not task:
            raise web.HTTPConflict()
        if task.state == "failed" or offset > transfer.received:
            raise web.HTTPConflict(text="Upload failed or expected a different chunk.")
        if task.state == "done":
            return web.json_response(task.summary())
        try:
            transfer.stream.seek(offset)
            if offset < transfer.received:
                if transfer.stream.read(length) != data:
                    raise web.HTTPConflict(text="A different chunk was already stored.")
            elif transfer.stream.write(data) != length:
                raise OSError("Incomplete relay write")
        except OSError as error:
            task.state, task.result = "failed", "relay_storage_failed"
            task.release()
            raise web.HTTPInsufficientStorage() from error
        if offset == transfer.received:
            transfer.received += length
            if transfer.received == transfer.size:
                task.state = "queued"
        task.deadline = time.monotonic() + TRANSFER_IDLE_SECONDS
        return web.json_response(task.summary())

    async def cancel_upload(request):
        authorize(request, viewer_key)
        current = live_shares().get(request.query.get("session"))
        if current:
            task = get_upload(current, request)
            if task.state == "uploading":
                task.state, task.result = "failed", "cancelled"
                task.release()
            elif task.state != "failed":
                raise web.HTTPConflict(text="Android is already receiving the file.")
        return web.Response(status=204)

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
        if task.transfer:
            transfer = task.transfer
            offset = transfer_offset(request, transfer.size)
            if offset > transfer.delivered:
                raise web.HTTPConflict(text="Request the preceding chunk first.")
            transfer.stream.seek(offset)
            chunk = transfer.stream.read(min(CHUNK_BYTES, transfer.size - offset))
            transfer.delivered = max(transfer.delivered, offset + len(chunk))
            task.deadline = time.monotonic() + TRANSFER_IDLE_SECONDS
            digest = base64.b64encode(hashlib.sha256(chunk).digest()).decode("ascii")
            return web.Response(body=chunk, content_type="application/octet-stream", headers={"X-Chunk-SHA256": digest})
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
        succeeded = data.get("ok") is True
        if succeeded and task.transfer and task.transfer.delivered != task.transfer.size:
            raise web.HTTPConflict(text="Android has not received the entire file.")
        task.state = "done" if succeeded else "failed"
        task.result = result
        task.release()
        return web.Response(status=204)

    async def stop_device(request):
        current = device_share(request)
        remove_share(current.id)
        return web.Response(status=204)

    def describe_share(current):
        fresh = is_fresh(current)
        phase = "sharing" if fresh else "stale" if current.jpeg else "connected"
        task = current_task(current)
        return {
            "status": phase, "session": current.id, "name": current.name, "pairing": current.pairing_id,
            "sequence": current.sequence if fresh else 0,
            "capabilities": current.capabilities, "program": current.program if fresh else "unknown",
            "task": task.summary() if task else None,
        }

    async def list_sessions(request):
        authorize(request, viewer_key)
        return web.json_response({"sessions": [describe_share(current) for current in live_shares().values()]})

    async def status(request):
        authorize(request, viewer_key)
        active = live_shares()
        session = request.query.get("session")
        current = next(iter(active.values()), None) if session is None else active.get(session)
        return web.json_response(describe_share(current) if current else {"status": "waiting"})

    async def get_frame(request):
        authorize(request, viewer_key)
        current = live_shares().get(request.query.get("session"))
        if current is None or not is_fresh(current):
            return web.Response(status=204)
        return web.Response(body=current.jpeg, content_type="image/jpeg", headers={
            "X-Frame-Sequence": str(current.sequence),
        })

    async def stop_viewer(request):
        authorize(request, viewer_key)
        active = live_shares()
        session = request.query.get("session")
        if session is None:
            # The original viewer can end a single share, with no ambiguity.
            if len(active) > 1:
                raise web.HTTPConflict(text="Select the session to stop.")
            session = next(iter(active), None)
            if session is None and len(live_pairings()) == 1:
                pairings.clear()
        if session is not None:
            remove_share(session)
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

    async def dashboard(_request):
        page = DASHBOARD_DIR / "index.html"
        if not page.is_file():
            raise web.HTTPServiceUnavailable(text="Run npm ci and npm run build to build the dashboard.")
        return web.FileResponse(page)

    async def old_dashboard(_request):
        raise web.HTTPPermanentRedirect("/")

    async def dashboard_asset(request):
        return web.FileResponse(DASHBOARD_DIR / "assets" / request.match_info["name"])

    async def favicon(_request):
        return web.FileResponse(DASHBOARD_DIR / "favicon.svg")

    async def download_apk(_request):
        return web.FileResponse(WEB_DIR / "downloads" / "hotdog.apk", headers={
            "Content-Type": "application/vnd.android.package-archive",
            "Content-Disposition": 'attachment; filename="hotdog.apk"',
        })

    async def clean_expired(_app):
        async def reap():
            while True:
                await asyncio.sleep(15)
                live_pairings()
                live_shares()

        sweeper = asyncio.create_task(reap())
        try:
            yield
        finally:
            sweeper.cancel()
            await asyncio.gather(sweeper, return_exceptions=True)
            for session in tuple(shares):
                remove_share(session)

    app = web.Application(client_max_size=MAX_FILE_BYTES + 1, middlewares=[security_headers])
    app.cleanup_ctx.append(clean_expired)
    app.add_routes([
        web.get("/", dashboard),
        web.get("/live.html", old_dashboard),
        web.get("/favicon.svg", favicon),
        web.get(r"/assets/{name:dashboard-[A-Z0-9]+\.(?:js|css)}", dashboard_asset),
        web.get("/downloads/hotdog.apk", download_apk),
        web.post("/api/pairing", new_code),
        web.delete("/api/pairing", cancel_code),
        web.get("/api/sessions", list_sessions),
        web.get("/api/session", status),
        web.get("/api/frame", get_frame),
        web.post("/api/task", viewer_task),
        web.post("/api/file", viewer_file),
        web.post("/api/upload", begin_upload),
        web.put("/api/upload", upload_chunk),
        web.delete("/api/upload", cancel_upload),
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
    key = os.environ.get("HOTDOG_VIEWER_KEY") or secrets.token_urlsafe(32)
    if not re.fullmatch(r"[A-Za-z0-9_-]{43,128}", key):
        parser.error("HOTDOG_VIEWER_KEY must be a strong URL-safe token (43–128 characters).")
    print(f"Viewer key (valid until the relay restarts): {key}", flush=True)
    web.run_app(app_for(key), host=str(args.host), port=args.port, ssl_context=context, access_log=None)


if __name__ == "__main__":
    main()
