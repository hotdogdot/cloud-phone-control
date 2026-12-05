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

    async def pair(self):
        response = await self.client.post("/api/pairing", headers=VIEWER)
        self.assertEqual(response.status, 200)
        code = (await response.json())["code"]
        payload = {"name": "Test Android", "code": code}
        response = await self.client.post("/api/device/pair", json=payload)
        self.assertEqual(response.status, 200)
        token = (await response.json())["token"]
        return payload, {"Authorization": f"Bearer {token}", "Content-Type": "image/jpeg"}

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


if __name__ == "__main__":
    unittest.main()
