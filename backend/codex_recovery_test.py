import json,time,tempfile,unittest,os
from pathlib import Path
from unittest.mock import patch
tmp=tempfile.TemporaryDirectory()
os.environ["ASSET_STUDIO_DATA"]=tmp.name
from asset_studio import codex_app as api, codex_recovery as recovery,skills

class TestRecovery(unittest.TestCase):
 def setUp(self):
    self.pid="demo"
    self.tid="thread-test"
    api._CONVS.clear()
    self.cwd=tmp.name
    api._DIR.mkdir(exist_ok=True,parents=True)
    (api._DIR/"auto-continue.json").write_text(json.dumps(dict(project=self.pid,cwd=self.cwd,since=time.time()-60)))
    api._index_update(self.pid,lambda d:d.update(active=self.tid,threads={self.tid:dict(cwd=self.cwd)}))
    api._log(self.tid,dict(t="user",text="finish the edit"))
    self.start=dict(t="turn_start",turn="one",mode="ask",model="model",effort="medium")
    api._log(self.tid,self.start)
 def test_once(self):
    with patch.object(api,"server",return_value=object()),patch.object(api,"_read_account",return_value={}),patch.object(api,"ready_to_chat",return_value=True),patch.object(skills,"agent_note",return_value=""),patch.object(api,"_start_turn",return_value=dict(ok=True)) as start:
        recovery.resume(api,self.pid)
        recovery.resume(api,self.pid)
        start.assert_called_once()
        self.assertEqual(start.call_args.kwargs["session"],self.tid)
        self.assertEqual(start.call_args.args[6],"ask")
        self.assertTrue(start.call_args.args[3]["recovery"])
        api._log(self.tid,start.call_args.args[3])
        api._log(self.tid,dict(self.start,turn="two"))
        self.assertIsNone(recovery.pending(api,self.pid))
 def test_stop(self):
    with patch.object(api,'server',return_value=None):
        api.cancel(self.pid)
    self.assertIsNone(recovery.pending(api,self.pid))
 def test_blockers(self):
    now=time.time()
    for tail in [dict(t=k) for k in ("user","turn_end","error","ask","recovery_stop","recovery_claim")]+[dict(t="item",item={"phase":"final_answer"})]:
        self.assertIsNone(recovery.eligible([self.start,dict(tail,at=now)],now,0))
    self.assertIsNone(recovery.eligible([self.start],now+1000,0))
    self.assertIsNone(recovery.pending(api,"other"))
    self.assertIsNone(recovery.eligible([self.start],now,now+1))
 def test_busy(self):
    api._conv(self.pid).working=True
    with patch.object(api,"server") as srv:
        recovery.resume(api,self.pid)
        srv.assert_not_called()
 def test_worker_exit(self):
    c=api._conv(self.pid)
    c.working=True
    c.thread_id=self.tid
    with patch.object(recovery,"schedule") as schedule,patch.object(api,"_publish"):
        api._on_note(None,"__exit__",{})
        schedule.assert_called_once_with(self.pid)
    self.assertTrue(recovery.pending(api,self.pid))
if __name__=="__main__":unittest.main()
