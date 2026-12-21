"""Run a single scheduled backup. Only paths and outcome codes leave the vault."""
import os, sys, json, shutil, datetime, uuid, sqlite3
from pathlib import Path
from contextlib import contextmanager
import rescue

class LowSpace(Exception): pass
class Busy(Exception): pass

@contextmanager
def exclusive(folder):
    with (folder / ".backup.lock").open("a+b") as lock:
        try:
            if sys.platform == "win32":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            raise Busy from error
        yield

def report(folder, status, codes, name=None):
    data=dict(at=datetime.datetime.now(datetime.UTC).isoformat(), status=status,
              alerts=codes, snapshot=name)
    tmp=folder / (".status-"+uuid.uuid4().hex)
    tmp.write_text(json.dumps(data, ensure_ascii=True),encoding="ascii")
    tmp.replace(folder / "backup-status.json")
    if codes:
        with (folder / "backup-alerts.jsonl").open("a",encoding="ascii") as stream:
            stream.write(json.dumps(data)+"\n")

def cycle(source, dest):
    source=Path(source).resolve()
    dest=Path(dest).resolve()
    if dest.is_relative_to(source) or source.is_relative_to(dest) or dest.is_relative_to(Path(__file__).resolve().parent.parent):
        raise ValueError("invalid destination")
    dest.mkdir(parents=True,exist_ok=True)
    try:
        with exclusive(dest):
            try:
                if not source.is_dir():
                    raise FileNotFoundError
                files,skipped=rescue.inventory(source)
                needed=3*sum(v[0] for v in files.values()) + (5 << 30)
                if shutil.disk_usage(dest).free < needed:
                    raise LowSpace
                rescue.bind_source(source,dest)
                prior=sorted(dest.glob("alert-*"))
                warnings=[]
                if prior and not any(p.name[3:] > prior[-1].name[6:] for p in dest.glob("ok-*")):
                    try:
                        last=rescue.verify(prior[-1])
                    except (ValueError,FileNotFoundError,sqlite3.DatabaseError):
                        last=None
                        warnings.append("ALERT_DAMAGED")
                    if (last and last["source"]==str(source) and last["inputs"]=={k:list(v) for k,v in files.items()}
                        and last["skipped"]==skipped and last["alerts"]):
                        report(dest,"alert",last["alerts"],prior[-1].name)
                        return 2
                snapshot,alerts=rescue.backup(source,dest,capture_warnings=warnings)
                report(dest,"alert" if alerts else "ok",alerts,snapshot.name)
                return 2 if alerts else 0
            except Exception as error:
                report(dest,"error",[type(error).__name__])
                return 1
    except Busy:
        return 3

if __name__=="__main__":
    sys.exit(cycle(sys.argv[1],sys.argv[2]))
