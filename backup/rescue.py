"""Offline DSH rescue. No write is made to the source tree."""
from __future__ import annotations
import argparse, datetime, hashlib, json, os, shutil, sqlite3, sys, tempfile, uuid
from compression import zstd
from pathlib import Path
from contextlib import closing

ROOTS = ("sessions", "storages", "profiles", "neuro-memory", "neuro-memory-codex")
OMIT = {"node_modules", ".git", ".env", "dsh-runtimes", ".credentials.yaml", ".anonymous-user-id"}
class Unstable(Exception): pass

def digest(p):
    with p.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def linked(p):
    return p.is_symlink() or p.is_junction()

def inventory(src):
    files, skipped = {}, []
    def collect(p):
        rel = p.relative_to(src).as_posix()
        name = p.name.lower()
        if linked(p) or name in OMIT or name.startswith((".env.", "credentials.", ".credentials.")) or name.endswith((".pem",".key",".dpapi")):
            skipped.append(rel)
        elif p.is_dir():
            for child in sorted(p.iterdir()):
                collect(child)
        elif name.endswith("-shm") and p.with_name(p.name[:-4]).is_file() and not linked(p.with_name(p.name[:-4])) and database(p.with_name(p.name[:-4])):
            skipped.append(rel)
        elif p.is_file():
            st = p.stat()
            files[rel] = (st.st_size, st.st_mtime_ns, digest(p))
        else:
            skipped.append(rel)
    for child in sorted(src.iterdir()):
        if child.name in ROOTS:
            collect(child)
        else:
            skipped.append(child.name)
    return files, skipped

def database(p):
    with p.open("rb") as f:
        return f.read(16)==b"SQLite format 3\x00"

def sqlitecheck(p):
    with closing(sqlite3.connect(p.as_uri()+"?mode=ro&immutable=1", uri=True)) as db:
        if db.execute("pragma quick_check").fetchall()!=[("ok",)]:
            raise ValueError("sqlite check failed")

def loginfo(p):
    # decompress() consumes all concatenated frames and rejects truncated tails.
    raw=p.read_bytes()
    if p.suffix in (".zstd", ".zst"):
        raw=zstd.decompress(raw)
    n=0
    title=None
    for line in raw.splitlines():
        if not line.strip():
            continue
        v=json.loads(line)
        if not isinstance(v,dict):
            raise ValueError("non-object event")
        if n==0:
            head=v
        n+=1
        if v.get("type") in ("session/title","title","session"):
            data=v.get("data") or v
            if isinstance(data,dict) and data.get("title"):
                title=data["title"]
    if not n or not isinstance(head.get("type"),str) or not isinstance(v.get("type"),str):
        raise ValueError("missing header or last event")
    h=lambda x:hashlib.sha256(json.dumps(x,ensure_ascii=False,sort_keys=True).encode()).hexdigest()
    return dict(records=n,version=head.get("version"),identity=h(head.get("id")),title=h(title) if title else None,last=h(v))

def attributes(p,rel):
    st=p.stat()
    row=dict(path=rel,size=st.st_size,mtime_ns=st.st_mtime_ns,sha256=digest(p))
    if database(p):
        sqlitecheck(p)
        row["sqlite"]=True
    elif rel.startswith("sessions/") and p.name.endswith((".jsonl",".jsonl.zstd",".jsonl.zst")):
        try:
            row["session"]=loginfo(p)
        except (ValueError, zstd.ZstdError, EOFError):
            row["unreadable"]=True
    return row

def read_manifest(folder):
    mf=folder/"manifest.json"
    if linked(folder) or linked(mf) or linked(folder/"manifest.sha256"):
        raise ValueError("linked manifest")
    if digest(mf)!=(folder/"manifest.sha256").read_text().strip():
        raise ValueError("manifest checksum mismatch")
    return json.loads(mf.read_text(encoding="utf-8"))

def bind_source(src,dest,*,publish=False):
    marker=dest/".source.sha256"
    expected=hashlib.sha256(os.fsencode(os.path.normcase(str(src)))).hexdigest()
    if not marker.exists():
        history=sorted([*dest.glob("ok-*"),*dest.glob("alert-*")],
                       key=lambda p:p.name.partition("-")[2],reverse=True)
        for entry in history:
            try:
                origin=read_manifest(entry)["source"]
            except (ValueError,FileNotFoundError,KeyError,TypeError):
                continue
            if Path(origin)!=src:
                raise ValueError("use a separate destination per source")
            break
        else:
            if history:
                raise ValueError("cannot establish historical source")
            if not publish:
                return
        # Publish a complete marker without replacing a concurrent first writer.
        with tempfile.NamedTemporaryFile(dir=dest,delete_on_close=False) as temp:
            temp.write(expected.encode("ascii"))
            temp.flush()
            os.fsync(temp.fileno())
            temp.close()
            try:
                if os.name=="nt":
                    os.rename(temp.name,marker)
                else:
                    os.link(temp.name,marker)
            except FileExistsError:
                pass
    if linked(marker) or marker.read_bytes()!=expected.encode("ascii"):
        raise ValueError("destination source mismatch")

def verify(folder):
    folder=Path(folder).absolute()
    manifest=read_manifest(folder)
    base=folder/"data"
    if linked(base) or not base.is_dir():
        raise ValueError("bad data directory")
    paths=set()
    for p in base.rglob("*"):
        if linked(p):
            raise ValueError("linked entry")
        if p.is_file():
            paths.add(p.relative_to(base).as_posix())
    for row in manifest["files"]:
        rel=row["path"]
        if rel not in paths or attributes(base/rel,rel)!=row:
            raise ValueError("entry verification failed")
        paths.remove(rel)
    if paths:
        raise ValueError("unlisted data")
    return manifest

def restore(folder):
    folder=Path(folder).resolve()
    verify(folder)
    # No destination argument. Never merge with a running profile.
    out=Path(tempfile.mkdtemp(prefix="restore-",dir=folder.parent))
    shutil.copytree(folder,out,dirs_exist_ok=True,symlinks=True)
    verify(out)
    return out

def alerts(rows,prev):
    sessions={v["path"]:v for v in rows if "session" in v}
    warnings=["SESSION_UNREADABLE"] if any(v.get("unreadable") for v in rows) else []
    if not sessions:
        warnings.append("NO_SESSION_LOG")
    if prev:
        if len(rows)<len(prev["files"])*0.8:
            warnings.append("FILE_COUNT_DROP")
        for old in prev["files"]:
            if "session" not in old:
                continue
            new=sessions.get(old["path"])
            if new is None:
                warnings.append("SESSION_MISSING")
            elif new["size"]<old["size"] or new["session"]["records"]<old["session"]["records"]:
                warnings.append("SESSION_SHRANK")
            elif old["session"]["identity"]!=new["session"]["identity"]:
                warnings.append("SESSION_REPLACED")
    return sorted(set(warnings))

def capture(src,work,before):
    raw=work/"raw"
    raw.mkdir()
    for rel,(size,mtime,checksum) in before.items():
        target=raw/rel
        target.parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(src/rel,target)
        if target.stat().st_size!=size or digest(target)!=checksum:
            raise Unstable()
    if before!=inventory(src)[0]:
        raise Unstable()
    out=work/"data"
    out.mkdir()
    dbs={r for r in before if database(raw/r)}
    rows=[]
    for rel in before:
        if any(rel.endswith(t) and rel[:-len(t)] in dbs for t in ("-wal","-shm","-journal")):
            continue
        p=out/rel
        p.parent.mkdir(parents=True,exist_ok=True)
        if rel in dbs:
            # Only open a stable private copy. SQLite can modify its own WAL index.
            with closing(sqlite3.connect(raw/rel)) as source, closing(sqlite3.connect(p)) as dest:
                source.backup(dest)
                dest.execute("pragma journal_mode=delete").fetchall()
            os.utime(p,ns=(before[rel][1],before[rel][1]))
        else:
            shutil.copy2(raw/rel,p)
        row=attributes(p,rel)
        if rel in dbs:
            row["sqlite"]=True
        elif row["sha256"]!=before[rel][2]:
            raise Unstable()
        rows.append(row)
    shutil.rmtree(raw)
    return rows

def backup(source,destination,attempts=3,*,capture_warnings=()):
    src=Path(source).resolve(strict=True)
    dest=Path(destination).resolve()
    if not (src/"sessions").is_dir() or linked(src/"sessions"):
        raise ValueError("missing or linked session directory")
    if dest.is_relative_to(src) or src.is_relative_to(dest) or dest.is_relative_to(Path(__file__).resolve().parent.parent):
        raise ValueError("destination overlaps source or workspace")
    dest.mkdir(parents=True,exist_ok=True)
    bind_source(src,dest)
    tag=datetime.datetime.now(datetime.UTC).strftime("%Y%m%dT%H%M%S%fZ")+"-"+uuid.uuid4().hex[:8]
    previous=sorted(dest.glob("ok-*"))
    # A damaged snapshot must never prevent capture of the next stable source.
    # Keep suspect backups intact. Never promote a degraded capture to ok-*.
    problems=set(capture_warnings)
    prev=None
    for candidate in reversed(previous):
        try:
            prev=verify(candidate)
            break
        except (ValueError,FileNotFoundError,sqlite3.DatabaseError):
            problems.add("BASELINE_DAMAGED")
    if prev and prev["source"]!=str(src):
        raise ValueError("use a separate destination per source")
    for attempt in range(attempts):
        work=Path(tempfile.mkdtemp(prefix=".pending-",dir=dest))
        try:
            before,skipped=inventory(src)
            if not problems and prev and prev["inputs"]=={k:list(v) for k,v in before.items()} and prev["skipped"]==skipped:
                return previous[-1],[]
            rows=capture(src,work,before)
            if inventory(src)!=(before,skipped):
                raise Unstable()
            warnings=sorted(problems.union(alerts(rows,prev)))
            mf=work/"manifest.json"
            mf.write_text(json.dumps(dict(source=str(src),created=tag,inputs=before,skipped=skipped,files=rows,alerts=warnings),ensure_ascii=False,indent=2),encoding="utf-8")
            (work/"manifest.sha256").write_text(digest(mf))
            verify(work)
            bind_source(src,dest,publish=True)
            final=dest/(("alert-" if warnings else "ok-")+tag)
            work.rename(final)
            return final,warnings
        except (Unstable,FileNotFoundError):
            if attempt+1==attempts:
                raise Unstable("snapshot remained unstable")
        finally:
            if work.exists():
                shutil.rmtree(work)

def main():
    cli=argparse.ArgumentParser()
    cli.add_argument("action",choices=("backup","verify","restore"))
    cli.add_argument("path",type=Path)
    cli.add_argument("--source",type=Path,default=Path(os.environ.get("DSH_HOME") or Path.home()/".dsh"))
    args=cli.parse_args()
    try:
        if args.action=="backup":
            out,warnings=backup(args.source,args.path)
            print(out,*warnings)
            return 2 if warnings else 0
        if args.action=="restore":
            print(restore(args.path))
        else:
            manifest=verify(args.path)
            print("verified",len(manifest["files"]),"files",*manifest["alerts"])
        return 0
    except Exception as exc:
        # Do not print event content, user commands or credentials.
        print("FAILED",type(exc).__name__,file=sys.stderr)
        return 1

if __name__=="__main__":
    sys.exit(main())
