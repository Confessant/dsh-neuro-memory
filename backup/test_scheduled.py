from pathlib import Path
from types import SimpleNamespace
import tempfile, unittest, json
from unittest.mock import patch
import scheduled

class ScheduleTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest=Path(tmp.name)/"out"
        self.source=Path(tmp.name)/"dsh"
        self.file=self.source/"sessions"/"session.jsonl"
        self.file.parent.mkdir(parents=True)
        self.file.write_text('{"type":"session","id":"example"}\n')
    def run_cycle(self):
        return scheduled.cycle(self.source,self.dest)
    def test_lock_and_reuse(self):
        self.assertEqual(self.run_cycle(),0)
        with scheduled.exclusive(self.dest):
            self.assertEqual(self.run_cycle(),3)
        self.assertEqual(self.run_cycle(),0)
        self.assertEqual(len(list(self.dest.glob("ok-*"))),1)
    def test_space(self):
        with patch('scheduled.shutil.disk_usage',return_value=SimpleNamespace(free=100)):
            self.assertEqual(self.run_cycle(),1)
        self.assertFalse(list(self.dest.glob("ok-*")))
        self.assertIn("LowSpace",(self.dest/"backup-alerts.jsonl").read_text())
    def test_repeat_alert(self):
        self.assertEqual(self.run_cycle(),0)
        self.file.unlink()
        self.assertEqual(self.run_cycle(),2)
        self.assertEqual(self.run_cycle(),2)
        self.assertEqual(len(list(self.dest.glob("alert-*"))),1)
        self.assertEqual(len(list(self.dest.glob("ok-*"))),1)
        self.assertEqual(json.loads((self.dest/"backup-status.json").read_text())["status"],"alert")
    def test_overlap(self):
        self.dest=self.source/"invalid"
        with self.assertRaises(ValueError):
            self.run_cycle()
        self.assertFalse(self.dest.exists())
    def test_missing_source_reports(self):
        self.source=self.source/"missing"
        self.assertEqual(self.run_cycle(),1)
        self.assertIn("FileNotFoundError",(self.dest/"backup-alerts.jsonl").read_text())
    def test_corrupt_baseline_retains_new_data_and_last_verified_history(self):
        self.assertEqual(self.run_cycle(),0)
        self.file.write_text(self.file.read_text()+'{"type":"turn/end"}\n')
        self.assertEqual(self.run_cycle(),0)
        first,latest=sorted(self.dest.glob("ok-*"))
        bad=latest/"data/sessions/session.jsonl"
        bad.write_bytes(b"broken")
        self.file.write_text(self.file.read_text()+'{"type":"user/message"}\n')
        self.assertEqual(self.run_cycle(),2)
        alert,=self.dest.glob("alert-*")
        self.assertIn("BASELINE_DAMAGED",scheduled.rescue.verify(alert)["alerts"])
        isolated=scheduled.rescue.restore(alert)
        self.assertEqual((isolated/"data/sessions/session.jsonl").read_bytes(),self.file.read_bytes())
        self.assertEqual(self.run_cycle(),2)
        self.assertEqual(len(list(self.dest.glob("alert-*"))),1)
        self.assertEqual(bad.read_bytes(),b"broken")
        scheduled.rescue.verify(first)

    def test_corrupt_alert_does_not_block_new_capture(self):
        self.assertEqual(self.run_cycle(),0)
        self.file.write_bytes(b"bad")
        self.assertEqual(self.run_cycle(),2)
        first,=self.dest.glob("alert-*")
        (first/"manifest.sha256").unlink()
        self.file.write_text('{"type":"session","id":"example"}\n{"type":"turn/end"}\n')
        self.assertEqual(self.run_cycle(),2)
        entry=json.loads((self.dest/"backup-status.json").read_text())
        self.assertIn("ALERT_DAMAGED",entry["alerts"])
        self.assertNotEqual(first.name,entry["snapshot"])
        scheduled.rescue.verify(self.dest/entry["snapshot"])

    def test_source_change_after_total_damage_and_low_space(self):
        self.assertEqual(self.run_cycle(),0)
        first,=self.dest.glob("ok-*")
        (first/"manifest.sha256").unlink()
        other=self.source.parent/"other"
        (other/"sessions").mkdir(parents=True)
        (other/"sessions/session.jsonl").write_bytes(self.file.read_bytes())
        with patch('scheduled.shutil.disk_usage',return_value=SimpleNamespace(free=100)):
            self.assertEqual(scheduled.cycle(other,self.dest),1)
        self.assertEqual(scheduled.cycle(other,self.dest),1)
        self.assertFalse(list(self.dest.glob("alert-*")))
        self.assertEqual(self.run_cycle(),2)
        alert,=self.dest.glob("alert-*")
        self.assertIn("BASELINE_DAMAGED",scheduled.rescue.verify(alert)["alerts"])

    def test_legacy_alert_only_destination(self):
        self.file.write_bytes(b"bad")
        self.assertEqual(self.run_cycle(),2)
        (self.dest/".source.sha256").unlink(missing_ok=True)
        other=self.source.parent/"other"
        (other/"sessions").mkdir(parents=True)
        (other/"sessions/session.jsonl").write_text('{"type":"session"}')
        self.assertEqual(scheduled.cycle(other,self.dest),1)
        self.assertFalse(list(self.dest.glob("ok-*")))

    def test_legacy_unknown_origin_keeps_history_untouched(self):
        self.assertEqual(self.run_cycle(),0)
        first,=self.dest.glob("ok-*")
        (self.dest/".source.sha256").unlink()
        (first/"manifest.sha256").unlink()
        self.assertEqual(self.run_cycle(),1)
        self.assertFalse((self.dest/".source.sha256").exists())
        self.assertEqual(list(self.dest.glob("ok-*")),[first])
        self.assertFalse(list(self.dest.glob("alert-*")))
