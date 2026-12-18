"""Release invariants shared by the local packaging assistant and Actions."""
import base64
import hashlib
import io
import json
import re
import tarfile
# No tar member is extracted onto the runner by the verifier.

NAME = "@dshos-link/connector"
REPO = "laoju188/dshoslink-connector"
REPOSITORY = {"type": "git", "url": f"git+https://github.com/{REPO}.git"}
REGISTRY = "https://registry.npmjs.org/"
API = REGISTRY + "@dshos-link%2fconnector"
MAX_ARCHIVE = 32 * 1024 * 1024


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def version(v):
    require(isinstance(v, str) and re.fullmatch(r"(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}", v), "expected stable version")
    return tuple(map(int, v.split(".")))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sri(data):
    return "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode()


def url(v):
    version(v)
    return f"{REGISTRY}{NAME}/-/connector-{v}.tgz"


def fields(items):
    output = {}
    for key, value in items:
        require(key not in output, "duplicate manifest key")
        output[key] = value
    return output


def entries(data):
    require(0 < len(data) <= MAX_ARCHIVE, "invalid package size")
    seen, files, size = set(), {}, 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for m in archive:
            parts = m.name.split("/")
            require(m.isfile() and parts[0] == "package" and len(parts) > 1 and not m.sparse, "unexpected member")
            require(not any(not x or x in (".", "..") or x.rstrip(" .") != x for x in parts), "unsafe path")
            require(not re.search(r"[:\\\x00-\x1f]", m.name), "invalid path")
            key = "/".join(parts[1:])
            require(key.casefold() not in seen, "duplicate path")
            seen.add(key.casefold())
            size += m.size
            require(0 <= m.size and size <= 128 * 1024 * 1024 and len(seen) <= 12000, "package budget exceeded")
            require(not re.search(r"(^|/)(?:\.git|\.npmrc|\.env|\.ssh|id_rsa)(?:/|\.|$)|\.(?:jks|p12|pfx|key|pem)$", key, re.I), "unexpected sensitive file")
            files[key] = archive.extractfile(m).read()
    return files


def package(data, v, expected, *, historic=False):
    version(v)
    require(digest(data) == expected, "not the approved archive")
    files = entries(data)
    p = json.loads(files["package.json"], object_pairs_hook=fields)
    require(p["name"] == NAME and p["version"] == v and not p.get("private"), "wrong package")
    require(p["os"] == ["win32"] and p["publishConfig"] == {"access": "public"}, "unexpected target")
    scripts = p.get("scripts", {})
    build = "tsc -p tsconfig.json && node scripts/build-client.mjs && node scripts/build-image-prepare.mjs && node scripts/build-updater.mjs && node scripts/build-guarded-auto.mjs"
    require(scripts.get("prepare", build) == build, "unreviewed prepare script")
    require(not set(scripts).intersection({"preinstall", "install", "postinstall", "prepublishOnly", "prepublish", "publish", "postpublish"}), "unexpected hooks")
    require(p["main"] == "./dist/index.js" and {"dist/index.js", "dist/updater.tgz", "LICENSE", "scripts/npm-cli.mjs"} <= files.keys(), "incomplete connector")
    if not historic:
        require(p.get("repository") == REPOSITORY, "set public repository metadata before building the release candidate")
    return files


def previous(doc, target):
    candidates = [v for v in doc["versions"] if re.fullmatch(r"\d+\.\d+\.\d+", v) and version(v) < version(target)]
    return sorted(candidates, key=version)[-4:]


def verify_metadata(meta, v, data):
    require(meta["name"] == NAME and meta["version"] == v, "registry identity mismatch")
    require(meta["dist"]["tarball"] == url(v) and meta["dist"]["integrity"] == sri(data), "registry integrity mismatch")


def history(doc, target):
    rows = {v: info["dist"]["integrity"] for v, info in doc["versions"].items() if v != target}
    return digest(json.dumps(rows, sort_keys=True, separators=(",", ":")).encode())


def check(doc, target, base, expected_history, phase, data=None):
    require(phase in ("before", "next", "latest"), "unknown phase")
    require(doc["name"] == NAME and doc["versions"], "registry identity mismatch")
    require(history(doc, target) == expected_history, "published history changed")
    require(base in doc["versions"] and version(base) < version(target), "wrong prior version")
    require(previous(doc, target)[-1] == base, "unexpected prior release")
    require(not any(version(v) > version(target) for v in doc["versions"] if re.fullmatch(r"\d+\.\d+\.\d+", v)), "newer release exists")
    tags = {"next": base if phase == "before" else target, "latest": target if phase == "latest" else base}
    require(doc["dist-tags"] == tags, "unexpected next/latest state")
    if phase == "before":
        require(target not in doc["versions"] and target not in doc.get("time", {}), "version already used")
    else:
        verify_metadata(doc["versions"][target], target, data)
