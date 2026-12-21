import json, sqlite3, tempfile, unittest, subprocess, sys, threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from compression import zstd
import rescue

def events(version):
    return [dict(type="session",id="id",version=version),dict(type="session/title",data={"title":"sensitive-title"}),dict(type="turn/end",seq=7)]

def line(v):
    return json.dumps(v).encode()+b"\n"

class TestRescue(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        self.src=root/"source"
        self.dst=root/"safe"
        self.log=self.src/"sessions"/"test"/"session.v4.jsonl.zstd"
        self.log.parent.mkdir(parents=True)
        self.log.write_bytes(b"".join(zstd.compress(line(v)) for v in events(4)))
        self.plain=self.src/"sessions"/"session.jsonl"
        self.plain.write_bytes(b"".join(map(line,events(1))))
        (self.src/".credentials.yaml").write_text("do not copy")
        (self.src/"storages").mkdir()

    def save(self):
        return rescue.backup(self.src,self.dst)

    def test_racing_first_publications(self):
        other=self.src.parent/"other"
        (other/"sessions").mkdir(parents=True)
        (other/"sessions/session.jsonl").write_bytes(self.plain.read_bytes())
        barrier=threading.Barrier(2,timeout=10)
        bind=rescue.bind_source
        def synchronize(src,dest,*,publish=False):
            if publish:
                barrier.wait()
            return bind(src,dest,publish=publish)
        with patch.object(rescue,"bind_source",synchronize), ThreadPoolExecutor(2) as pool:
            jobs={pool.submit(rescue.backup,src,self.dst):src for src in (self.src,other)}
        winner,=[job for job in jobs if job.exception() is None]
        loser,=[job for job in jobs if job is not winner]
        self.assertIsInstance(loser.exception(),ValueError)
        snap,=self.dst.glob("ok-*")
        self.assertEqual(Path(rescue.verify(snap)["source"]),jobs[winner].resolve())
        self.assertEqual(rescue.backup(jobs[winner],self.dst)[0],snap)
        self.assertFalse(list(self.dst.glob(".pending-*")))

    def test_exit_after_binding_before_snapshot_rename(self):
        script="""
import os, rescue, sys
original=rescue.bind_source
def interrupted(src,dest,*,publish=False):
    original(src,dest,publish=publish)
    if publish:
        os._exit(47)
rescue.bind_source=interrupted
rescue.backup(*sys.argv[1:])
"""
        proc=subprocess.run([sys.executable,"-B","-c",script,self.src,self.dst],
                            cwd=Path(rescue.__file__).parent,timeout=20)
        self.assertEqual(proc.returncode,47)
        pending,=self.dst.glob(".pending-*")
        self.assertFalse(list(self.dst.glob("ok-*")))
        other=self.src.parent/"other"
        (other/"sessions").mkdir(parents=True)
        with self.assertRaises(ValueError):
            rescue.backup(other,self.dst)
        self.plain.write_bytes(self.plain.read_bytes()+line({"type":"turn/end"}))
        snap,warnings=self.save()
        self.assertFalse(warnings)
        self.assertTrue(pending.exists())
        restored=rescue.restore(snap)
        self.assertEqual((restored/"data/sessions/session.jsonl").read_bytes(),self.plain.read_bytes())

    def test_marker_flush_failure_aborts_publication(self):
        with patch("rescue.os.fsync",side_effect=OSError("flush failed")):
            with self.assertRaises(OSError):
                self.save()
        self.assertFalse(list(self.dst.iterdir()))
        rescue.verify(self.save()[0])

    def test_multiframe_restore(self):
        out,w=self.save()
        self.assertFalse(w)
        self.assertEqual(self.save()[0],out)
        m=rescue.verify(out)
        self.assertNotIn("sensitive-title",json.dumps(m))
        self.assertIn(".credentials.yaml",m["skipped"])
        self.assertFalse((out/"data"/".credentials.yaml").exists())
        self.assertEqual([r["session"]["records"] for r in m["files"]],[3,3])
        self.assertEqual({r["session"]["version"] for r in m["files"]},{1,4})
        self.assertTrue(all(r["session"]["title"] for r in m["files"]))
        a,b=rescue.restore(out),rescue.restore(out)
        self.assertNotEqual(a,b)
        self.assertEqual(rescue.verify(a),m)
        self.assertEqual(rescue.verify(b),m)

    def test_wal_consistency(self):
        p=self.src/"storages"/"data.sqlite"
        db=sqlite3.connect(p)
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA wal_autocheckpoint=0")
            db.execute("create table test(n)")
            db.execute("insert into test values (42)")
            db.commit()
            db.execute("insert into test values (43)")
            first=rescue.inventory(self.src)
            out,w=self.save()
            self.assertFalse(w)
            self.assertEqual(rescue.inventory(self.src),first)
            replay=rescue.restore(out)/"data"/"storages"
            self.assertEqual([v.name for v in replay.iterdir()],["data.sqlite"])
            with rescue.closing(sqlite3.connect(replay/"data.sqlite")) as rd:
                self.assertEqual(rd.execute("select * from test").fetchall(),[(42,)])
        finally:
            db.close()

    def test_alert_keeps_previous(self):
        good,_=self.save()
        self.plain.unlink()
        self.log.write_bytes(zstd.compress(line(events(4)[0])))
        alert,w=self.save()
        self.assertIn("SESSION_SHRANK",w)
        self.assertIn("SESSION_MISSING",w)
        self.assertIn("FILE_COUNT_DROP",w)
        self.assertTrue(alert.name.startswith("alert-"))
        rescue.verify(good)
        self.assertEqual(len(list(self.dst.glob("ok-*"))),1)

    def test_bad_frame(self):
        good,_=self.save()
        self.log.write_bytes(self.log.read_bytes()[:-1])
        out,w=self.save()
        self.assertIn("SESSION_UNREADABLE",w)
        self.assertEqual((out/"data"/self.log.relative_to(self.src)).read_bytes(),self.log.read_bytes())
        rescue.verify(good)

    def test_integrity(self):
        good,_=self.save()
        (good/"data"/"sessions"/"session.jsonl").write_text("{}")
        with self.assertRaises(ValueError):
            rescue.restore(good)

    def test_unsafe_backup_destination(self):
        with self.assertRaises(ValueError):
            rescue.backup(self.src,self.src/"self")

    def test_change_mid_copy(self):
        original=rescue.shutil.copy2
        def changing(src,dst,*args,**kw):
            result=original(src,dst,*args,**kw)
            if src==self.plain:
                self.plain.write_bytes(self.plain.read_bytes()+line(events(1)[2]))
            return result
        with patch.object(rescue.shutil,"copy2",side_effect=changing),self.assertRaises(rescue.Unstable):
            self.save()
        self.assertFalse(list(self.dst.iterdir()))

if __name__=="__main__":
    unittest.main()
