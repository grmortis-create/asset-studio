"""Updater regression tests. No network, installed packages or live chats needed."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch, Mock

from asset_studio import codex_app as cx


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for obj in [patch.object(cx, "_managed_root", return_value=self.root),
                    patch.object(cx, "_VERSIONS", {}), patch.object(cx, "_INSTALL", {}),
                    patch.object(cx.settings, "get", return_value=str(self.root / "old.exe")),
                    patch.object(cx.subprocess, "run", return_value=SimpleNamespace(
                        stdout="0.177.4", stderr="", returncode=0))]:
            obj.start()
            self.addCleanup(obj.stop)

    def test_npm_success_with_wrong_binary_keeps_previous_selection(self):
        marker = self.root / "active-version"
        marker.write_text("0.177.1")
        with patch.object(cx, "_managed_exe", return_value=self.root / "wrong.exe"), \
                patch.object(cx, "_version_of", return_value="0.177.1"):
            with self.assertRaisesRegex(RuntimeError, "verify"):
                cx._install_windows("npm", "0.177.1")
        self.assertEqual(marker.read_text(), "0.177.1")

    def test_verified_binary_selected(self):
        with patch.object(cx, "_managed_exe", return_value=self.root / "new.exe"), \
                patch.object(cx, "_version_of", return_value="0.177.4"):
            self.assertEqual(cx._install_windows("npm", "0.177.1"), "0.177.4")
        self.assertEqual((self.root / "active-version").read_text(), "0.177.4")

    def test_resume_failure_never_silently_opens_a_blank_chat(self):
        conv = cx._Conv("test")
        srv = Mock(loaded=set())
        with patch.object(cx, "_index", return_value={"active":"existing"}), \
                patch.object(cx, "_OWNER", {}), patch.object(cx, "_thread_params", return_value={}), \
                patch.object(cx, "fit_model", return_value=("", "")), \
                patch.object(cx, "_open_thread", side_effect=cx.RpcError(1,"retry")) as opened:
            result = cx._start_turn(conv, srv, [], {}, "", "", "full", False)
        self.assertFalse(result["ok"])
        self.assertEqual(opened.call_count, 1)
        self.assertEqual(opened.call_args.args[1], "thread/resume")

    def test_dispatch_is_busy(self):
        conv = cx._Conv("test")
        conv.dispatching = 1
        with patch.object(cx, "_CONVS", {"test":conv}):
            self.assertTrue(cx._busy())


if __name__ == "__main__":
    unittest.main()
