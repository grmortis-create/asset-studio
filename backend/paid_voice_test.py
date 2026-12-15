import unittest
from unittest.mock import patch, Mock
from asset_studio import voice


class PaidVoice(unittest.TestCase):
    def test_selected_model_and_translation(self):
        with patch.object(voice,"settings",{"voice_engine":"openai","voice_openai_model":"test-model"}), patch.object(voice,"openai_key",return_value="test"), patch("httpx.post") as post:
            post.return_value = Mock(status_code=200,json=lambda:{"text":"ready"})
            self.assertEqual(voice.transcribe(b"clip",task="transcribe")["text"],"ready")
            self.assertEqual(post.call_args.kwargs["data"]["model"],"test-model")
            voice.transcribe(b"clip",task="translate")
            self.assertEqual(post.call_args.kwargs["data"]["model"],"whisper-1")
            self.assertTrue(post.call_args.args[0].endswith("/translations"))

    def test_preview_stays_local(self):
        with patch.object(voice,"settings",{"voice_engine":"openai"}), patch.object(voice,"is_installed",return_value=False), patch.object(voice,"ensure_installed"), patch("httpx.post") as post:
            voice.transcribe(b"draft",preview=True)
            post.assert_not_called()

    def test_no_key(self):
        with patch.object(voice,"settings",{"voice_engine":"openai"}), patch.object(voice,"openai_key",return_value=""), patch("httpx.post") as post:
            self.assertIn("error",voice.transcribe(b"clip"))
            post.assert_not_called()


if __name__=="__main__":
    unittest.main()
