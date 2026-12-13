import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from asset_studio import cc_session, codex_app, config, connectors


class ConnectorTests(unittest.TestCase):
    def test_connector_formats(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(config, "DATA_DIR", Path(tmp)), \
                patch.object(cc_session, "_MCP_DIR", Path(tmp)/"mcp"), \
                patch.object(cc_session, "_mcp_on", return_value=False), \
                patch.object(cc_session, "_blender_mcp_server", return_value=None), \
                patch.object(codex_app, "_mcp_config", return_value=None), \
                patch.object(codex_app, "_developer_notes", return_value=""), \
                patch("asset_studio.team.note", return_value=""):
            sig = connectors.signature()
            local = {"type":"stdio","command":"example","args":["run"],"env":{"MODE":"test"}}
            remote = {"type":"http","url":"https://example.org/mcp"}
            file = Path(tmp)/"connectors.json"
            file.write_text(json.dumps({
                "local":{"enabled":True,"server":local},
                "remote":{"enabled":True,"server":remote},
                "studio":{"enabled":True,"server":local},
                "off":{"enabled":False,"server":local},
                "invalid":{"enabled":True,"server":{}},
            }))
            self.assertNotEqual(sig, connectors.signature())
            claude = json.loads(cc_session._mcp_config_file("demo",tmp).read_text())
            self.assertEqual(claude["mcpServers"], {"local":local,"remote":remote})
            codex = codex_app._thread_params(tmp,"read-only","","demo")["config"]["mcp_servers"]
            self.assertEqual(codex["local"], {k:v for k,v in local.items() if k != "type"})
            self.assertEqual(codex["remote"], {"url":remote["url"]})
            self.assertNotIn("config",codex_app._thread_params(tmp,"read-only",""))
            file.write_text("invalid")
            self.assertEqual(connectors.active(), {})


if __name__ == "__main__":
    unittest.main()
