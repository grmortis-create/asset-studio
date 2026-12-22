"""A new Claude model reaches the picker, the meter and the price by itself.

Run from backend/:  .venv/Scripts/python.exe model_picker_test.py
"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from asset_studio import agent_profiles as ap, cc_session, mission, pricing


def model(mid, name, section="main", **more):
    return {"id": mid, "name": name, "section": section,
            "runtime": {"effort_levels": ["low", "high"], "max_input_tokens": 1_000_000}, **more}


CATALOG = [model("claude-opus-5-7", "Opus 5.7"), model("claude-saga-1", "Saga 1"),
           model("claude-haiku-5-5", "Haiku 5.5"), model("claude-sonnet-5-6", "Sonnet 5.6"),
           model("claude-opus-5-5", "Opus 5.5", "overflow", fast_mode={"type": "toggle"}),
           model("claude-haiku-4-5-20251001", "Haiku 4.5", "overflow"),
           model("claude-opus-4-6", "Opus 4.6", "overflow"),
           model("claude-opus-5", "Opus 5", "deprecated"), model("claude-fable-5-2", "Fable 5.2", disabled=True)]


class Picker(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.file = Path(d.name) / "cache" / "model-catalog" / "org-1-cc.json"
        self.file.parent.mkdir(parents=True)
        saved = dict(ap._ACCT)
        self.addCleanup(lambda: ap._ACCT.update(saved))
        for p in (patch.object(ap, "_config_dir", return_value=Path(d.name)),
                  patch.object(ap, "_account_org", return_value="org")):
            p.start()
            self.addCleanup(p.stop)
        self.write(CATALOG)

    def write(self, models):
        self.file.write_text(json.dumps({"catalog": {"config": {"models": models}}}), encoding="utf-8")

    def rows(self):
        return ap.picker(cc_session.MODELS)

    def test_the_account_decides_the_list(self):
        self.assertEqual([r["id"] for r in self.rows()],
                         ["default", "claude-opus-5-7", "claude-opus-5-5", "opus", "claude-sonnet-5-6", "sonnet",
                          "claude-haiku-5-5", "claude-haiku-4-5", "haiku", "claude-saga-1"])

    def test_a_new_model_appears_while_running(self):
        self.assertNotIn("Opus 6", [r["name"] for r in self.rows()])
        self.write([model("claude-opus-6", "Opus 6"), *CATALOG])
        self.assertEqual(self.rows()[1], {"id": "claude-opus-6", "name": "Opus 6", "fast": False})

    def test_fast_mode_comes_from_the_catalog(self):
        fast = {r["id"]: r["fast"] for r in self.rows()}
        self.assertTrue(fast["claude-opus-5-5"])
        self.assertFalse(fast["claude-opus-5-7"] or fast["opus"] or fast["default"])

    def test_no_catalog_or_a_broken_one_means_the_built_in_list(self):
        self.file.write_text("{", encoding="utf-8")
        self.assertEqual(self.rows(), [])
        self.file.unlink()
        self.assertEqual(self.rows(), [])

    def test_the_meter_knows_a_new_model(self):
        with patch.object(mission, "settings", {}), patch.object(mission, "_provider_window", return_value=0):
            self.assertEqual(mission.model_window("claude-saga-1"), 1_000_000)
            self.assertEqual(mission.model_window("claude-haiku-4-5-20251001"), 200_000)
            self.assertEqual(mission.model_window("claude-nobody-9"), 200_000)


class Price(unittest.TestCase):
    def test_a_newer_model_costs_like_the_newest_of_its_family(self):
        self.assertEqual(pricing.tier_for("claude-opus-5-7[1m]"), pricing.tier_for("claude-opus-5-6"))
        self.assertEqual(pricing.tier_for("claude-opus-6"), pricing.tier_for("claude-opus-5-6"))
        self.assertEqual(pricing.tier_for("claude-haiku-6-20270101"), "haiku_55")

    def test_known_models_keep_their_price(self):
        for prefix, tier in pricing._MODEL_TIER:
            self.assertEqual(pricing.tier_for(prefix), tier, prefix)
            self.assertEqual(pricing.tier_for(prefix + "-20260601"), tier, prefix)

    def test_an_unknown_family_has_no_price(self):
        self.assertEqual(pricing.tier_for("claude-saga-1"), "")


if __name__ == "__main__":
    unittest.main()
