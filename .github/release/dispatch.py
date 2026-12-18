"""Create a draft handoff or dispatch an owner-approved connector release."""
import argparse
import json
import subprocess
import tempfile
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
    inputs = dict(mode=args.mode, version=target, previous=base, history=prior, sha256=sha, draft=str(args.draft))
    if not args.run:
        print(json.dumps(inputs))
        return
    head = remote_main()
    require(head == args.main, "specify the reviewed main SHA")
    inputs["reviewed"] = head
    if args.handoff:
        require(args.draft == 0 and args.mode in ("publish", "rehearse"), "unexpected handoff mode")
        label = f"npm-handoff-{target}-{sha[:12]}"
        # No public tag or release. Never replace or delete an earlier draft.
        with tempfile.TemporaryDirectory() as out:
            tgz = Path(out) / f"dshos-link-connector-{target}.tgz"
            tgz.write_bytes(raw)
            gh("release", "create", label, str(tgz), "--repo", REPO, "--target", head,
               "--draft", "--title", label, "--notes", f"{NAME} {target}\nSHA-256 {sha}")
        draft = json.loads(gh("release", "view", label, "--repo", REPO, "--json", "databaseId,isDraft,tagName"))
        require(draft["isDraft"] and draft["tagName"] == label, "draft not confirmed")
        inputs["draft"] = str(draft["databaseId"])
        print("Draft", inputs["draft"], flush=True)
    require(historic or int(inputs["draft"]) > 0, "provide approved draft ID")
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
    parser.add_argument("--draft", type=int, default=0)
    parser.add_argument("--main", help="reviewed full workflow commit")
    parser.add_argument("--handoff", action="store_true", help="create a new draft containing only the approved archive")
    parser.add_argument("--run", action="store_true", help="submit once, otherwise check only")
    dispatch(parser.parse_args())
