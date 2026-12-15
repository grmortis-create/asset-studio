"""Exercise the actual workspace picker using independent loopback servers."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from asset_studio import agent_url, codex_app, dev_server, workspace

SERVER = """
import http.server, socket
import sys
class Server(http.server.ThreadingHTTPServer):
    address_family=socket.AF_INET6 if sys.argv[1]=="::1" else socket.AF_INET
s=Server((sys.argv[1],0),http.server.SimpleHTTPRequestHandler)
print(s.server_port,flush=True)
s.serve_forever()
"""


class LocalPreview(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name).resolve()

    def launch(self, name, host="127.0.0.1"):
        path=self.root/name
        path.mkdir(exist_ok=True)
        (path/"index.html").write_text("<title>"+name+"</title>")
        # Avoid the Windows virtualenv redirector so terminate owns just this listener.
        proc=subprocess.Popen([sys._base_executable,"-u","-c",SERVER,host],cwd=path,
                              stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                              creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        def stop():
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=5)
            proc.stdout.close()
        self.addCleanup(stop)
        return path,int(proc.stdout.readline()),stop

    def test_isolation_and_restart(self):
        a,pa,stop=self.launch("project")
        b,pb,_=self.launch("project2")
        self.assertEqual([x["port"] for x in dev_server.running_servers(a)],[pa])
        self.assertEqual(dev_server.running_servers(b)[0]["title"],"project2")
        log=self.root/"codex.jsonl"
        def say(port):
            return json.dumps({"t":"item","item":{"type":"agentMessage","text":f"http://localhost:{port}/app?q=1"}})
        log.write_text(say(pa)+"\n"+say(pb))
        with patch.object(codex_app,"_active_thread",return_value="test"),patch.object(codex_app,"_log_path",return_value=log):
            self.assertEqual(workspace.find_entries(a,project_id="codex--demo")[0]["path"],f"http://127.0.0.1:{pa}/app?q=1")
        from asset_studio.routers.workspace import entries
        with patch.object(workspace,"_browse_roots",return_value=[a,b]):
            live=entries(str(a),live_only=True)["entries"]
            self.assertEqual(len(live),1)
            self.assertEqual(live[0]["dev"]["url"],f"http://127.0.0.1:{pa}/")
        stop()
        self.assertFalse(dev_server.running_servers(a))
        _,new,_=self.launch("project")
        self.assertEqual(dev_server.running_url(a),f"http://127.0.0.1:{new}/")

    def test_explicit_folder_and_ipv6(self):
        self.assertEqual(dev_server._serving_root(str(self.root),["python","-m","http.server","-d","dist"]),self.root/"dist")
        self.assertEqual(agent_url.port_of("http://[::1]:5173/foo"),5173)
        a,port,_=self.launch("ipv6","::1")
        self.assertEqual(dev_server.running_url(a),f"http://[::1]:{port}/")


if __name__=="__main__":
    unittest.main()
