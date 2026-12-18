"""Handle one reviewed Windows connector archive. Never rebuild it in CI."""
import base64
import concurrent.futures
import functools
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

from guard import (API, MAX_ARCHIVE, NAME, REGISTRY, REPO, check, digest, entries,
                   history, package, previous, require, sri, url, verify_metadata, version)

CLI = "11.21.3"
CLI_INTEGRITY = "sha512-5Cf+jE+XctbhH/zjOOqXC+ity7eec/Tkk4Ql38tf6w+1htp2wYPHmE4c1R1Es3DY227Ac14+SLrlYJwkBicbTg=="
OWNER = "262731812"
REPO_ID = "1451167060"
WORKFLOW = REPO + "/.github/workflows/npm-release.yml@refs/heads/main"
STEPS = ("inspect", "next", "verify", "latest", "finish")
MODES = ("rehearse", "identity", "publish", "resume")
HERE = Path(__file__).resolve().parent


def get(address, limit=MAX_ARCHIVE):
    require(address.startswith(REGISTRY), "unexpected registry")
    with urlopen(address, timeout=60) as r:
        require(r.status == 200 and r.geturl() == address, "unexpected registry response")
        data = r.read(limit + 1)
    require(0 < len(data) <= limit, "response size")
    return data


def snapshot():
    return json.loads(get(API + "?verify=" + str(time.time_ns()), 16 * 1024 * 1024))


def context(e):
    require(re.fullmatch("[0-9a-f]{40}", e["REVIEWED"]) and
            e["REVIEWED"] == e["GITHUB_SHA"] == e["GITHUB_WORKFLOW_SHA"], "workflow revision mismatch")
    require(e["GITHUB_REPOSITORY"] == REPO and e["GITHUB_REPOSITORY_ID"] == REPO_ID, "wrong repository")
    require(e["GITHUB_ACTOR_ID"] == e["GITHUB_REPOSITORY_OWNER_ID"] == OWNER, "owner dispatch required")
    require(e["GITHUB_REF"] == "refs/heads/main" and e["GITHUB_WORKFLOW_REF"] == WORKFLOW, "main only")
    require(e["GITHUB_EVENT_NAME"] == "workflow_dispatch" and e["GITHUB_RUN_ATTEMPT"] == "1", "new manual run required")
    mode, target, base = e["MODE"], e["TARGET"], e["BASE"]
    require(mode in MODES and version(target) > version(base), "invalid release parameters")
    require(re.fullmatch("[a-f0-9]{64}", e["ARCHIVE_SHA"]), "missing SHA-256")
    require(re.fullmatch("[a-f0-9]{64}", e["PREVIOUS_HISTORY"]), "missing registry baseline")
    handoff = e["HANDOFF"]
    require(re.fullmatch(r"[a-f0-9]{40}", handoff) or (handoff == "0" and mode in ("rehearse", "identity")), "handoff required for publication")
    return mode, target, base


def current_main(e):
    head = subprocess.check_output(
        ["gh", "api", f"repos/{REPO}/git/ref/heads/main", "--jq", ".object.sha"],
        timeout=40, stderr=subprocess.DEVNULL).decode().strip()
    require(head == e["REVIEWED"], "main moved after review")


@functools.lru_cache(maxsize=None)
def npm_cli():
    folder = Path(os.environ["RUNNER_TEMP"]) / "pinned-release-cli"
    folder.mkdir()
    data = get(REGISTRY + "npm/-/npm-" + CLI + ".tgz")
    require(sri(data) == CLI_INTEGRITY, "unexpected npm CLI")
    archive = folder / "npm.tgz"
    archive.write_bytes(data)
    with tarfile.open(archive) as tf:
        tf.extractall(folder, filter="data")
    return str(folder / "package/bin/npm-cli.js")


def npm(args, cwd, *, oidc=False):
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("NPM_", "NODE_", "GH_", "GITHUB_TOKEN", "YARN_"))}
    if not oidc:
        env = {k:v for k,v in env.items() if not k.startswith("ACTIONS_")}
    options = ["--registry=" + REGISTRY, "--@dshos-link:registry=" + REGISTRY,
               "--userconfig=" + str(cwd / "empty-user.npmrc"), "--globalconfig=" + str(cwd / "empty-global.npmrc"),
               "--logs-max=0", "--fetch-retries=0", "--fetch-timeout=75000",
               "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
               "--strict-ssl=true", "--workspaces=false", "--cache=" + str(cwd / "cache"),
               "--loglevel=" + ("verbose" if oidc else "error")]
    for k in ("empty-user.npmrc", "empty-global.npmrc"):
        f = cwd / k
        f.touch()
        require(not f.is_symlink() and not f.read_bytes(), "unexpected npm configuration")
    result = subprocess.run(["node", npm_cli(), *args, *options], cwd=cwd, env=env,
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=360)
    if result.returncode:
        status = re.findall(rb"\bE(?:[A-Z]{3,}|[0-9]{3})\b", result.stderr)
        raise RuntimeError("npm " + args[0] + " failed " + ",".join(v.decode() for v in status[:3]))
    if oidc:
        require(b"oidc Successfully retrieved and set token" in result.stderr, "no confirmed npm OIDC exchange")
    return result.stdout


def public_archive(revision, v, sha):
    """Only the reviewed public package, read via an immutable Git revision."""
    require(re.fullmatch("[a-f0-9]{40}", revision), "handoff commit required")
    version(v)
    name = f"dshos-link-connector-{v}.tgz"
    def read(path):
        p = subprocess.run(["gh", "api", f"repos/{REPO}/git/{path}"],
                           capture_output=True, timeout=120)
        require(p.returncode == 0, "cannot read handoff " + path.split("/")[0])
        return json.loads(p.stdout)

    tree = read("trees/" + revision)
    require(tree["truncated"] is False and len(tree["tree"]) == 1, "unexpected archive tree")
    entry = tree["tree"][0]
    require(entry["path"] == name and entry["mode"] == "100644" and entry["type"] == "blob"
            and 0 < entry["size"] <= MAX_ARCHIVE and re.fullmatch("[a-f0-9]{40}", entry["sha"]),
            "unexpected archive entry")
    blob = read("blobs/" + entry["sha"])
    require(blob["sha"] == entry["sha"] and blob["encoding"] == "base64", "unexpected archive blob")
    data = base64.b64decode("".join(blob["content"].split()), validate=True)
    require(len(data) == blob["size"] == entry["size"] and digest(data) == sha, "archive mismatch")
    return data


def read_phase(target, base, sha, prior, phase, wait=False):
    deadline = time.monotonic() + (1800 if wait else 0)
    while True:
        try:
            doc = snapshot()
            tags = doc["dist-tags"]
            earlier = {"next": base if phase == "next" else target, "latest": base}
            if wait and tags == earlier:
                require(history(doc, target) == prior, "historical versions changed")
                if target in doc["versions"]:
                    require(doc["versions"][target]["dist"]["tarball"] == url(target), "archive address changed")
            else:
                raw = get(url(target))
                require(digest(raw) == sha, "public archive differs")
                check(doc, target, base, prior, phase, raw)
                verify_metadata(json.loads(get(API + "/" + target, 65536)), target, raw)
                meta = json.loads(get(API + "/" + phase, 65536))
                if meta["version"] == target:
                    verify_metadata(meta, target, raw)
                    return doc, raw
                require(wait and meta["version"] == base, "unexpected alias")
        except HTTPError as exc:
            if not wait or exc.code not in (404, 502, 503, 504):
                raise
        except (URLError, TimeoutError):
            if not wait:
                raise
        require(time.monotonic() < deadline, "registry pending, inspect before resuming")
        print("Waiting for registry propagation, read only", flush=True)
        time.sleep(35)


def consume(folder, origin, target, selector, archives):
    folder.mkdir()
    (folder / "package.json").write_text('{"name":"connector-check","version":"1.0.0","private":true}', encoding="ascii")
    marker = folder / "retained.json"
    for v in ([origin, target] if origin else [target]):
        spec = v if v == origin else selector
        npm(["install", NAME + "@" + spec, "--prefer-online", "--save-exact", "--package-lock=true"], folder)
        lock = json.loads((folder / "package-lock.json").read_bytes())["packages"]["node_modules/" + NAME]
        require((lock["version"], lock["integrity"], lock["resolved"]) ==
                (v, sri(archives[v]), url(v)), "wrong consumer lock")
        root = folder / "node_modules" / NAME
        expected = entries(archives[v])
        actual = {}
        for p in root.rglob("*"):
            rel = p.relative_to(root)
            if "node_modules" in rel.parts:
                continue
            require(not p.is_symlink() and root in p.resolve().parents, "unexpected link")
            if p.is_file():
                actual[rel.as_posix()] = p.read_bytes()
        require(actual == expected, "installed files differ")
        subprocess.run(["node", str(HERE / "png.cjs"), str(root)], cwd=folder, check=True, timeout=60)
        if origin and v == origin:
            marker.write_bytes(b'{"retained":true}')
    require(not origin or marker.read_bytes() == b'{"retained":true}', "upgrade marker lost")
    print(origin or "fresh", "->", target, len(actual), "files, PNG OK", flush=True)


def consumer_checks(doc, raw, target, phase, work, full):
    require(platform.system() == "Windows", "Windows runner required")
    origins = previous(doc, target) if full else []
    if version(target) <= (0, 3, 6):
        origins = origins[-3:]
    archives = {target:raw}
    for origin in origins:
        data = get(url(origin))
        verify_metadata(doc["versions"][origin], origin, data)
        verify_metadata(json.loads(get(API + "/" + origin, 65536)), origin, data)
        archives[origin] = data
    npm_cli()
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        tests = [pool.submit(consume, work / (v or "fresh"), v, target, phase, archives) for v in [None, *origins]]
        for test in tests:
            test.result()
    if full and phase == "next":
        from legacy import verify
        reports = verify(archives, target, phase)
        require(len(reports) == len(origins), "legacy discovery incomplete")
        print("Verified previous updater parsers", len(reports), flush=True)


def run(step, e, work):
    require(step in STEPS, "unexpected step")
    mode, target, base = context(e)
    sha, prior, handoff = e["ARCHIVE_SHA"], e["PREVIOUS_HISTORY"], e["HANDOFF"]
    historical = mode in ("rehearse", "identity")
    if step in ("verify", "finish"):
        phase = "latest" if historical or step == "finish" else "next"
        doc, raw = read_phase(target, base, sha, prior, phase, wait=not historical)
        consumer_checks(doc, raw, target, phase, work, step == "verify")
        check(snapshot(), target, base, prior, phase, raw)
        return
    if step == "inspect":
        current_main(e)
        raw = public_archive(handoff, target, sha) if handoff != "0" else get(url(target))
        files = package(raw, target, sha, historic=historical)
        phase = "latest" if historical else "before" if mode == "publish" else "next"
        check(snapshot(), target, base, prior, phase, raw)
        print("Approved archive", target, sha, len(files), "files")
        return
    require(mode != "rehearse" and e["GITHUB_JOB"] == step, "wrong privileged job")
    current_main(e)
    # A public dist-tag read alone can succeed anonymously. Require the CLI's OIDC success signal.
    npm(["dist-tag", "ls", NAME], work, oidc=True)
    print("Official npm CLI confirmed OIDC", flush=True)
    if mode == "identity":
        require(step == "next", "identity check cannot promote")
        return
    if step == "next":
        require(mode == "publish", "cannot submit twice")
        raw = public_archive(handoff, target, sha)
        package(raw, target, sha)
        path = work / "approved.tgz"
        path.write_bytes(raw)
        check(snapshot(), target, base, prior, "before")
        current_main(e)
        npm(["publish", str(path), "--access=public", "--tag=next", "--provenance"], work, oidc=True)
        print("next submitted, check registry before further action")
    else:
        require(step == "latest" and e["VERIFIED"] == "success", "anonymous tests required")
        _, raw = read_phase(target, base, sha, prior, "next")
        package(raw, target, sha)
        current_main(e)
        npm(["dist-tag", "add", NAME + "@" + target, "latest"], work, oidc=True)
        print("latest submitted, check registry before further action")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as tmp:
        run(sys.argv[1], os.environ, Path(tmp))
