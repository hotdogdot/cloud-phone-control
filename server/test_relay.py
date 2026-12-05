import base64
import hashlib
import io
import unittest
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer

import relay


VIEWER = {"Authorization": "Bearer viewer-test"}
JPEG = b"\xff\xd8demo\xff\xd9"


class RelayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = TestClient(TestServer(relay.app_for("viewer-test")))
        await self.client.start_server()

    async def asyncTearDown(self):
        await self.client.close()

    async def pair(self, capabilities=None):
        response = await self.client.post("/api/pairing", headers=VIEWER)
        self.assertEqual(response.status, 200)
        code = (await response.json())["code"]
        payload = {"name": "Test Android", "code": code}
        if capabilities is not None:
            payload["capabilities"] = capabilities
        response = await self.client.post("/api/device/pair", json=payload)
        self.assertEqual(response.status, 200)
        token = (await response.json())["token"]
        return payload, {"Authorization": f"Bearer {token}", "Content-Type": "image/jpeg"}

    async def sharing(self, capabilities):
        _, device = await self.pair(capabilities)
        sent = await self.client.post("/api/device/frame", headers=device, data=JPEG)
        self.assertEqual(sent.status, 204)
        response = await self.client.get("/api/sessions", headers=VIEWER)
        return device, (await response.json())["sessions"][-1]

    @staticmethod
    def get_headers(device):
        return {"Authorization": device["Authorization"]}

    async def test_frame_access_and_revocation(self):
        denied = await self.client.get("/api/session")
        self.assertEqual(denied.status, 401)
        denied = await self.client.post("/api/pairing")
        self.assertEqual(denied.status, 401)
        payload, device = await self.pair()
        reused = await self.client.post("/api/device/pair", json=payload)
        self.assertEqual(reused.status, 401)

        response = await self.client.get("/api/session", headers=VIEWER)
        state = await response.json()
        self.assertEqual(state["status"], "connected")
        path = f"/api/frame?session={state['session']}"
        unauthorized = await self.client.post("/api/device/frame", headers=VIEWER, data=JPEG)
        self.assertEqual(unauthorized.status, 401)
        sent = await self.client.post("/api/device/frame", headers=device, data=JPEG)
        self.assertEqual(sent.status, 204)
        duplicate = await self.client.post("/api/device/frame", headers=device, data=JPEG)
        self.assertEqual(duplicate.status, 204)
        denied = await self.client.get(path)
        self.assertEqual(denied.status, 401)
        received = await self.client.get(path, headers=VIEWER)
        self.assertEqual(await received.read(), JPEG)
        self.assertEqual(received.headers["X-Frame-Sequence"], "1")
        self.assertEqual(received.headers["Cache-Control"], "no-store")
        wrong_session = await self.client.get("/api/frame?session=other", headers=VIEWER)
        self.assertEqual(wrong_session.status, 204)

        stopped = await self.client.delete("/api/session", headers=VIEWER)
        self.assertEqual(stopped.status, 204)
        cleared = await self.client.get(path, headers=VIEWER)
        self.assertEqual(cleared.status, 204)
        rejected = await self.client.post("/api/device/frame", headers=device, data=JPEG)
        self.assertEqual(rejected.status, 401)

    async def test_stale_frames_are_hidden_and_device_can_stop(self):
        _, device = await self.pair()
        sent = await self.client.post("/api/device/frame", headers=device, data=JPEG)
        self.assertEqual(sent.status, 204)
        with patch.object(relay, "FRAME_FRESH_SECONDS", -1):
            response = await self.client.get("/api/session", headers=VIEWER)
            state = await response.json()
            self.assertEqual(state["status"], "stale")
            stale = await self.client.get(f"/api/frame?session={state['session']}", headers=VIEWER)
            self.assertEqual(stale.status, 204)
        stopped = await self.client.delete("/api/device/session", headers=device)
        self.assertEqual(stopped.status, 204)
        response = await self.client.get("/api/session", headers=VIEWER)
        self.assertEqual((await response.json())["status"], "waiting")

    async def test_frame_size_and_file_type_are_bounded(self):
        _, device = await self.pair()
        large = await self.client.post("/api/device/frame", headers=device, data=b"a" * (relay.MAX_FRAME_BYTES + 1))
        self.assertEqual(large.status, 413)
        invalid = await self.client.post("/api/device/frame", headers=device, data=b"invalid")
        self.assertEqual(invalid.status, 400)

    async def test_start_status_stop_round_trip_and_one_delivery_per_command(self):
        device, current = await self.sharing({"termux": True})
        path = f"/api/task?session={current['session']}"
        for kind, program in (
            ("program-start", "starting"), ("program-status", "running"), ("program-stop", "stopped"),
        ):
            issued = await self.client.post(path, headers=VIEWER, json={"kind": kind})
            self.assertEqual(issued.status, 202)
            duplicate = await self.client.post(path, headers=VIEWER, json={"kind": kind})
            self.assertEqual(duplicate.status, 409)
            delivered = await self.client.get("/api/device/task", headers=device)
            task = await delivered.json()
            self.assertEqual(task["kind"], kind)
            self.assertEqual(task["id"], (await issued.json())["id"])
            repeated = await self.client.get("/api/device/task", headers=device)
            self.assertEqual(repeated.status, 204)
            response = await self.client.post("/api/device/result", headers=self.get_headers(device),
                json={"id": task["id"], "ok": True, "result": program, "program": program})
            self.assertEqual(response.status, 204)
            response = await self.client.get("/api/session", headers=VIEWER)
            observed = await response.json()
            self.assertEqual(observed["program"], program)
            self.assertEqual(observed["task"]["status"], "done")

    async def test_gestures_are_opt_in_and_require_current_geometry_and_frame(self):
        device, current = await self.sharing({"control": False})
        swipe = {"kind": "swipe", "sequence": current["sequence"], "imageWidth": 360, "imageHeight": 640,
                 "x": 2500, "y": 7500, "toX": 2500, "toY": 2500}
        path = f"/api/task?session={current['session']}"
        denied = await self.client.post(path, headers=VIEWER, json=swipe)
        self.assertEqual(denied.status, 403)
        self.assertEqual((await self.client.delete("/api/device/session", headers=device)).status, 204)
        device, current = await self.sharing({"control": True})
        path = f"/api/task?session={current['session']}"
        bad = await self.client.post(path, headers=VIEWER, json={**swipe, "toY": 20_000})
        self.assertEqual(bad.status, 400)
        bad = await self.client.post(path, headers=VIEWER, json={**swipe, "imageWidth": 0})
        self.assertEqual(bad.status, 400)
        stale = await self.client.post(path, headers=VIEWER, json={**swipe, "sequence": 0})
        self.assertEqual(stale.status, 409)
        ready = await self.client.post(path, headers=VIEWER, json=swipe)
        self.assertEqual(ready.status, 202)
        received = await self.client.get("/api/device/task", headers=device)
        task = await received.json()
        self.assertEqual(task["kind"], "swipe")
        self.assertEqual(task["toY"], 2500)
        self.assertEqual(task["imageHeight"], 640)

    async def test_file_is_private_until_device_acknowledges_and_stops_on_end(self):
        device, current = await self.sharing({"files": True})
        endpoint = f"/api/file?session={current['session']}"
        invalid = await self.client.post(endpoint, params={"name": "../bad.apk"}, headers=VIEWER, data=b"test")
        self.assertEqual(invalid.status, 400)
        raw = b"Android file\x00\xff"
        uploaded = await self.client.post(endpoint, params={"name": "test-file.apk"}, headers=VIEWER, data=raw)
        self.assertEqual(uploaded.status, 202)
        issued = await uploaded.json()
        file = f"/api/device/file?id={issued['id']}"
        blocked = await self.client.get(file, headers=VIEWER)
        self.assertEqual(blocked.status, 401)
        delivered = await self.client.get("/api/device/task", headers=device)
        task = await delivered.json()
        self.assertEqual(task["name"], "test-file.apk")
        self.assertEqual(task["size"], len(raw))
        download = await self.client.get(file, headers=device)
        self.assertEqual(await download.read(), raw)
        saved = await self.client.post("/api/device/result", headers=self.get_headers(device), json={
            "id": task["id"], "ok": True, "result": "test-file (1).apk",
        })
        self.assertEqual(saved.status, 204)
        expired = await self.client.get(file, headers=device)
        self.assertEqual(expired.status, 404)
        status = await self.client.get("/api/session", headers=VIEWER)
        self.assertEqual((await status.json())["task"]["result"], "test-file (1).apk")
        await self.client.delete("/api/session", headers=VIEWER)
        gone = await self.client.get("/api/device/task", headers=device)
        self.assertEqual(gone.status, 401)

    async def test_multiple_pairing_codes_can_be_used_independently(self):
        unauthenticated = await self.client.get("/api/sessions")
        self.assertEqual(unauthenticated.status, 401)
        pending = []
        for _ in range(3):
            response = await self.client.post("/api/pairing", headers=VIEWER)
            self.assertEqual(response.status, 200)
            pending.append(await response.json())
        cancelled = await self.client.delete("/api/pairing", headers=VIEWER, json={"code": pending[1]["code"]})
        self.assertEqual(cancelled.status, 204)
        for index, code in enumerate(pending):
            response = await self.client.post("/api/device/pair", json={"name": f"Phone {index}", "code": code["code"]})
            self.assertEqual(response.status, 401 if index == 1 else 200)
        response = await self.client.get("/api/sessions", headers=VIEWER)
        sessions = (await response.json())["sessions"]
        self.assertEqual([entry["name"] for entry in sessions], ["Phone 0", "Phone 2"])
        self.assertEqual([entry["pairing"] for entry in sessions], [pending[0]["id"], pending[2]["id"]])
        response = await self.client.delete("/api/session", headers=VIEWER)
        self.assertEqual(response.status, 409)

    async def test_frames_files_commands_and_stop_are_scoped_to_each_device(self):
        first, a = await self.sharing({"termux": True, "files": True})
        _, second = await self.pair({"files": True})
        jpeg2 = b"\xff\xd8another screen\xff\xd9"
        response = await self.client.post("/api/device/frame", headers=second, data=jpeg2)
        self.assertEqual(response.status, 204)
        response = await self.client.get("/api/sessions", headers=VIEWER)
        _, b = (await response.json())["sessions"]

        for entry, jpeg in ((a, JPEG), (b, jpeg2)):
            response = await self.client.get("/api/frame", params={"session": entry["session"]}, headers=VIEWER)
            self.assertEqual(await response.read(), jpeg)

        command = await self.client.post("/api/task", params={"session": a["session"]}, headers=VIEWER,
                                         json={"kind": "program-start"})
        self.assertEqual(command.status, 202)
        contents = b"only for second device"
        upload = await self.client.post("/api/file", params={"session": b["session"], "name": "b.txt"},
                                        headers=VIEWER, data=contents)
        self.assertEqual(upload.status, 202)
        first_task = await self.client.get("/api/device/task", headers=first)
        second_task = await self.client.get("/api/device/task", headers=second)
        self.assertEqual((await first_task.json())["id"], (await command.json())["id"])
        file_id = (await second_task.json())["id"]
        self.assertEqual(file_id, (await upload.json())["id"])
        blocked = await self.client.get("/api/device/file", params={"id": file_id}, headers=first)
        self.assertEqual(blocked.status, 404)
        received = await self.client.get("/api/device/file", params={"id": file_id}, headers=second)
        self.assertEqual(await received.read(), contents)

        stopped = await self.client.delete("/api/session", params={"session": a["session"]}, headers=VIEWER)
        self.assertEqual(stopped.status, 204)
        revoked = await self.client.get("/api/device/task", headers=first)
        self.assertEqual(revoked.status, 401)
        kept = await self.client.get("/api/device/file", params={"id": file_id}, headers=second)
        self.assertEqual(await kept.read(), contents)
        response = await self.client.get("/api/sessions", headers=VIEWER)
        self.assertEqual([entry["session"] for entry in (await response.json())["sessions"]], [b["session"]])

    async def test_chunked_upload_retries_and_verifies_device_delivery(self):
        device, share = await self.sharing({"files": True, "largeFiles": True})
        upload = {"id": "a" * 32, "name": "test.bin", "size": 13}
        session = {"session": share["session"]}
        address = {**session, "id": upload["id"]}
        with patch.object(relay, "CHUNK_BYTES", 8):
            for _ in range(2):
                begun = await self.client.post("/api/upload", params=session, headers=VIEWER, json=upload)
                self.assertEqual(begun.status, 202)
                self.assertEqual((await begun.json())["transfer"]["received"], 0)
            response = await self.client.get("/api/device/task", headers=device)
            self.assertEqual(response.status, 204)

            async def put(offset, data):
                return await self.client.put("/api/upload", params={**address, "offset": str(offset)},
                                             headers=VIEWER, data=data)

            self.assertEqual((await put(8, b"12345")).status, 409)
            self.assertEqual((await put(0, b"short")).status, 400)
            self.assertEqual((await put(0, b"abcdefgh")).status, 200)
            self.assertEqual((await put(0, b"abcdefgh")).status, 200)
            self.assertEqual((await put(0, b"ABCDEFGH")).status, 409)
            completed = await put(8, b"12345")
            self.assertEqual((await completed.json())["status"], "queued")
            response = await self.client.get("/api/device/task", headers=device)
            task = await response.json()
            self.assertEqual((task["id"], task["chunkSize"]), (upload["id"], 8))
            result = {"id": task["id"], "ok": True, "result": "test.bin"}
            premature = await self.client.post("/api/device/result", headers=self.get_headers(device), json=result)
            self.assertEqual(premature.status, 409)
            for offset, data in ((0, b"abcdefgh"), (0, b"abcdefgh"), (8, b"12345")):
                response = await self.client.get("/api/device/file", headers=device,
                                                 params={"id": task["id"], "offset": str(offset)})
                self.assertEqual(await response.read(), data)
                expected = base64.b64encode(hashlib.sha256(data).digest()).decode()
                self.assertEqual(response.headers["X-Chunk-SHA256"], expected)
            saved = await self.client.post("/api/device/result", headers=self.get_headers(device), json=result)
            self.assertEqual(saved.status, 204)
            retry = await put(8, b"12345")
            self.assertEqual((await retry.json())["status"], "done")

    async def test_upload_size_permission_and_cleanup(self):
        _, legacy = await self.sharing({"files": True})
        device, modern = await self.sharing({"files": True, "largeFiles": True})
        data = {"id": "b" * 32, "name": "file.bin", "size": relay.MAX_LARGE_FILE_BYTES}
        response = await self.client.post("/api/upload", headers=VIEWER, params={"session": legacy["session"]}, json=data)
        self.assertEqual(response.status, 403)
        session = {"session": modern["session"]}
        response = await self.client.post("/api/upload", headers=VIEWER, params=session,
                                          json={**data, "size": relay.MAX_LARGE_FILE_BYTES + 1})
        self.assertEqual(response.status, 413)
        spool = io.BytesIO()
        with patch.object(relay.tempfile, "TemporaryFile", return_value=spool):
            response = await self.client.post("/api/upload", headers=VIEWER, params=session, json=data)
            self.assertEqual(response.status, 202)
            cancelled = await self.client.delete("/api/upload", headers=VIEWER, params={**session, "id": data["id"]})
            self.assertEqual(cancelled.status, 204)
            self.assertTrue(spool.closed)
        self.assertEqual((await self.client.get("/api/device/task", headers=device)).status, 204)


if __name__ == "__main__":
    unittest.main()
