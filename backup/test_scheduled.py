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
