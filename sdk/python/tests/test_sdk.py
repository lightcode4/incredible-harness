import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from lightcode4 import LightCodeClient, LightCodeError


class TestLightCode4PythonSdk(unittest.TestCase):
    def setUp(self) -> None:
        self.base_url = os.environ.get("LIGHTCODE_URL", "http://127.0.0.1:4310")
        self.client = LightCodeClient(self.base_url, timeout=30.0)

    def test_chat_and_identity(self) -> None:
        reply = self.client.chat("Hi!", provider="mock")
        self.assertIn("LightCode", reply)

    def test_mission_control_lifecycle(self) -> None:
        m = self.client.launch_mission(
            "Inspect project files via Python SDK",
            role="architect",
            autonomy="ask",
            provider="mock",
        )
        try:
            done = self.client.wait_for_mission(m["id"], timeout=20.0)
            self.assertEqual(done["status"], "completed")
        finally:
            self.client.delete_mission(m["id"])

    def test_artifact_inline_comments_and_feedback(self) -> None:
        art = self.client.create_artifact(
            "SDK Plan",
            "markdown",
            "# SDK Plan\n## Auth\nAdd token check.",
        )
        mission_id = None
        try:
            c1 = self.client.comment_artifact(art["id"], "Looks solid", anchor="SDK Plan")
            self.client.comment_artifact(art["id"], "Support refresh tokens", anchor="Auth")
            self.client.resolve_comment(art["id"], c1["id"], True)

            fb_chat = self.client.dispatch_artifact_feedback(art["id"], target="chat")
            self.assertTrue(fb_chat["ok"])
            self.assertEqual(fb_chat["unresolvedCount"], 1)
            self.assertIn('[On "Auth"]', fb_chat["prompt"])

            fb_mission = self.client.dispatch_artifact_feedback(
                art["id"], target="mission", role="architect", autonomy="ask", provider="mock"
            )
            mission_id = fb_mission["mission"]["id"]
            done = self.client.wait_for_mission(mission_id, timeout=20.0)
            self.assertEqual(done["status"], "completed")
        finally:
            if mission_id:
                self.client.delete_mission(mission_id)
            self.client.delete_artifact(art["id"])

    def test_models_and_security_scanners(self) -> None:
        models = self.client.list_models()
        self.assertIn("files", models)
        scanners = self.client.security_scanners()
        self.assertGreaterEqual(len(scanners), 13)

    def test_error_handling(self) -> None:
        bad = LightCodeClient("http://127.0.0.1:1", timeout=2.0)
        with self.assertRaises(LightCodeError):
            bad.list_missions()


if __name__ == "__main__":
    unittest.main(verbosity=2)
