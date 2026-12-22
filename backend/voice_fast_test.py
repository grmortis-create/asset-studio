"""The fast local voice engine: which clips it takes, which it hands to Whisper, and a safe download.

No model is needed: the worker's answers are faked.   Run: .venv/Scripts/python.exe voice_fast_test.py
"""
import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from asset_studio import voice, voice_fast as vf


def heard(by_language):
    """A worker that answers by the language it was asked for."""
    return patch.object(vf, "_ask", side_effect=lambda path, language: {"text": by_language[language]})


class Routing(unittest.TestCase):
    def test_as_spoken_pins_the_language(self):
        with heard({"el": "Καλημέρα"}) as ask:
            self.assertEqual(vf.transcribe(b"x", "a.webm", "transcribe", "el"), {"text": "Καλημέρα", "language": "el"})
            self.assertEqual(ask.call_count, 1)

    def test_english_needs_no_translation(self):
        with heard({"": "Hello their", "en": "Hello there"}):
            self.assertEqual(vf.transcribe(b"x", "a.webm", "translate", "en")["text"], "Hello there")

    def test_greek_speech_goes_to_whisper_for_english(self):
        with heard({"": "Καλημέρα σε όλους", "en": "nonsense"}):
            self.assertIsNone(vf.transcribe(b"x", "a.webm", "translate", "en"))
        with patch.object(vf, "_ask") as ask:
            for lang in ("el", ""):
                self.assertIsNone(vf.transcribe(b"x", "a.webm", "translate", lang))
            ask.assert_not_called()

    def test_a_language_it_does_not_know_goes_to_whisper(self):
        self.assertIsNone(vf.transcribe(b"x", "a.webm", "transcribe", "bg"))

    def test_the_temporary_recording_is_removed(self):
        seen = []
        with patch.object(vf, "_ask", side_effect=lambda p, l: seen.append(Path(p)) or {"error": "broken"}):
            self.assertIn("error", vf.transcribe(b"x", "a.webm", "transcribe", "en"))
        self.assertFalse(seen[0].exists())

    def test_is_greek(self):
        self.assertTrue(vf.is_greek("Άνοιξε το API, παρακαλώ"))
        self.assertFalse(vf.is_greek("Open the API, please (π)"))
        self.assertFalse(vf.is_greek("123"))


class InVoice(unittest.TestCase):
    def test_fast_engine_answers(self):
        with patch.object(voice, "settings", {"voice_engine": "fast"}), \
                patch.object(vf, "ensure_installed", return_value=True), heard({"en": "ok"}):
            self.assertEqual(voice.transcribe(b"x", task="transcribe")["text"], "ok")

    def test_cloud_engines_still_get_the_final_recording(self):
        with patch.object(voice, "settings", {"voice_engine": "groq"}), patch.object(vf, "transcribe") as fast, \
                patch.object(voice, "_groq_transcribe", return_value={"text": "cloud"}):
            self.assertEqual(voice.transcribe(b"x")["text"], "cloud")
            fast.assert_not_called()

    def test_whisper_users_keep_whisper(self):
        with patch.object(voice, "settings", {"voice_engine": "local"}), patch.object(vf, "transcribe") as fast, \
                patch.object(voice, "is_installed", return_value=False), patch.object(voice, "ensure_installed"):
            self.assertIn("installing", voice.transcribe(b"x")["error"])
            fast.assert_not_called()

    def test_silence_says_so(self):
        with patch.object(voice, "settings", {"voice_engine": "fast"}), \
                patch.object(vf, "ensure_installed", return_value=True), heard({"en": ""}):
            self.assertEqual(voice.transcribe(b"x", task="transcribe")["error"], "No speech detected.")


class Download(unittest.TestCase):
    def fetch(self, body, spec):
        class Reply:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def raise_for_status(self): pass
            def iter_bytes(self, n): yield body
        with patch("httpx.stream", return_value=Reply()):
            vf._download(spec)

    def test_only_the_right_file_gets_its_name(self):
        good = b"model"
        with tempfile.TemporaryDirectory() as d, patch.object(vf, "_MODEL_DIR", Path(d)):
            spec = ("m.gguf", "r/m", "rev", len(good), hashlib.sha256(good).hexdigest())
            for bad in (b"modem", b"mod", b"model and more"):
                with self.assertRaises(RuntimeError):
                    self.fetch(bad, spec)
                self.assertEqual(list(Path(d).iterdir()), [])
            self.fetch(good, spec)
            self.assertEqual((Path(d) / "m.gguf").read_bytes(), good)


if __name__ == "__main__":
    unittest.main()
