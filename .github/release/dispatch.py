"""Stage a public archive or dispatch an owner-approved connector release."""
import argparse
import json
import subprocess
import base64
import re
from pathlib import Path

from guard import NAME, REPO, REPOSITORY, check, digest, history, package, previous, require, url, version
from ship import MODES, OWNER, REPO_ID, get, snapshot


def gh(*args, body=None):
    return subprocess.check_output(["gh", *args], input=body, timeout=120)


def remote_main():
    require(gh("api", "user", "--jq", ".id").decode().strip() == OWNER, "wrong GitHub owner")
    info = json.loads(gh("api", "repos/" + REPO))
    require(str(info["id"]) == REPO_ID and not info["private"] and info["default_branch"] == "main", "wrong repository")
    return gh("api", f"repos/{REPO}/commits/main", "--jq", ".sha").decode().strip()


def stage_public(data, target, sha):
    """Create one public archive commit with no source checkout or repository credentials."""
    version(target)
    require(digest(data) == sha, "handoff differs from review")
    repo = "repos/" + REPO + "/git/"
    branch = "heads/codex/npm-handoff"
    name = f"dshos-link-connector-{target}.tgz"

    def api(path, method="GET", **values):
        args = ["api", repo + path, "--method", method]
        if values:
            args.extend(["--input", "-"])
        return json.loads(gh(*args, body=json.dumps(values).encode() if values else None))

    def tip():
        refs = [r for r in api("matching-refs/" + branch) if r["ref"] == "refs/" + branch]
        require(len(refs) <= 1, "ambiguous handoff branch")
        return refs[0]["object"]["sha"] if refs else None

    parent = tip()
    if parent:
        last = api("trees/" + parent)["tree"]
        require(len(last) == 1 and last[0]["type"] == "blob", "unexpected handoff tree")
        match = re.fullmatch(r"dshos-link-connector-([0-9.]+)\.tgz", last[0]["path"])
        require(match and version(match[1]) <= version(target), "unexpected handoff version")
        if match[1] == target:
            from ship import public_archive
            require(public_archive(parent, target, sha) == data, "same version, different archive")
            return parent
    blob = api("blobs", "POST", content=base64.b64encode(data).decode(), encoding="base64")
    tree = api("trees", "POST", tree=[dict(path=name, mode="100644", type="blob", sha=blob["sha"])])
    commit = api("commits", "POST", message=f"Stage reviewed {NAME} {target} for release\\n\\nSHA-256 {sha}",
                 tree=tree["sha"], parents=[parent] if parent else [])
    require(tip() == parent, "handoff branch moved")
    if parent:
        api("refs/" + branch, "PATCH", sha=commit["sha"], force=False)
    else:
        api("refs", "POST", ref="refs/" + branch, sha=commit["sha"])
    require(tip() == commit["sha"], "handoff ref mismatch")
    return commit["sha"]


def dispatch(args):
    doc = snapshot()
    target = args.version
    version(target)
    historic = args.mode in {"identity", "rehearse"}
    base = previous(doc, target)[-1]
    prior = history(doc, target)
    require(prior == args.history and base == args.previous, "registry drift from reviewed baseline")
    if historic:
        raw = get(url(target))
        sha = digest(raw)
        require(sha == args.sha256, "unexpected live hash")
    else:
        require(args.archive is not None and args.sha256, "approved tgz and its separate SHA-256 required")
        raw = args.archive.read_bytes()
        sha = args.sha256
    package(raw, target, sha, historic=historic)
    phase = "latest" if historic else "next" if args.mode == "resume" else "before"
    check(doc, target, base, prior, phase, raw)
    inputs = dict(mode=args.mode, version=target, previous=base, history=prior, sha256=sha, handoff=args.revision)
    if not args.run:
        print(json.dumps(inputs))
        return
    head = remote_main()
    require(head == args.main, "specify the reviewed main SHA")
    inputs["reviewed"] = head
    if args.handoff:
        require(args.revision == "0" and args.mode in ("publish", "rehearse"), "unexpected handoff mode")
        inputs["handoff"] = stage_public(raw, target, sha)
    if inputs["handoff"] != "0":
        from ship import public_archive
        require(public_archive(inputs["handoff"], target, sha) == raw, "handoff not verified")
    require(historic or inputs["handoff"] != "0", "provide reviewed public handoff commit")
    require(remote_main() == head, "main changed before dispatch")
    print(json.dumps(inputs), flush=True)
    result = gh("workflow", "run", "npm-release.yml", "--repo", REPO, "--ref", "main", "--json",
                body=json.dumps(inputs).encode())
    print(result.decode().strip())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=MODES)
    parser.add_argument("version")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--sha256", required=True, help="independently reviewed archive SHA-256")
    parser.add_argument("--history", required=True, help="reviewed digest of all previous version integrities")
    parser.add_argument("--previous", required=True, help="reviewed base version")
    parser.add_argument("--revision", default="0", help="existing public handoff commit")
    parser.add_argument("--main", help="reviewed full workflow commit")
    parser.add_argument("--handoff", action="store_true", help="make the approved tgz public on codex/npm-handoff")
    parser.add_argument("--run", action="store_true", help="submit once, otherwise check only")
    dispatch(parser.parse_args())
