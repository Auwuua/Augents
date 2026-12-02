"""Back up or restore a stopped SQLite deployment using the same Framework commit."""

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path

MANIFEST = "augents-snapshot.json"


def checked_component(value):
    if not value or value in (".", "..") or "/" in value or "\\" in value:
        raise ValueError(f"Invalid state path component: {value!r}")
    return value


def require_directory(directory):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError(f"Expected a deployment directory at {directory}")


def stopped(root):
    for name in ("cli.sock", "ncl.sock"):
        if os.path.lexists(root / "data" / name):
            raise ValueError(f"{name} still exists. Stop the Host and its runners before taking a snapshot.")


def deployment_manifest(root, framework):
    require_directory(root / "data")
    require_directory(root / "groups")
    stopped(root)
    db_path = root / "data/v2.db"
    if db_path.is_symlink():
        raise ValueError("The central database must be a local file.")
    with closing(sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)] or db.execute("PRAGMA foreign_key_check").fetchall():
            raise ValueError("Deployment SQLite integrity check failed.")
        schema = list(db.execute("SELECT version, name FROM schema_version ORDER BY version"))
        if "managed-state" not in {name for _, name in schema}:
            raise ValueError("This backup format requires the managed-state migration.")
        groups = list(db.execute("SELECT id, folder FROM agent_groups ORDER BY id"))
        for group, folder in groups:
            checked_component(group)
            require_directory(root / "groups" / checked_component(folder))
        sessions = list(db.execute(
            "SELECT id, agent_group_id, messaging_group_id, thread_id FROM sessions ORDER BY id"
        ))
        for session, group, _, _ in sessions:
            checked_component(session)
            checked_component(group)
    return {
        "format": 1,
        "framework": framework,
        "schema": [list(row) for row in schema],
        "groups": [list(row) for row in groups],
        "sessions": [list(row) for row in sessions],
    }


def copy_deployment(source, target):
    for name in ("data", "groups", "store"):
        directory = source / name
        if directory.exists():
            require_directory(directory)
            shutil.copytree(directory, target / name, symlinks=True)
    env = source / ".env"
    if env.exists():
        if env.is_symlink() or not env.is_file():
            raise ValueError("Expected a regular .env file.")
        shutil.copy2(env, target / ".env")


def snapshot(action, source, target, framework):
    source = source.resolve(strict=True)
    target = target.resolve()
    if target.exists() or source in target.parents:
        raise ValueError("The destination must be an unused directory outside the source.")
    marker = json.loads((source / "data/upgrade-state.json").read_text())
    if marker.get("commit") != framework:
        raise ValueError("Use the exact source commit recorded by the deployment upgrade marker.")
    expected = deployment_manifest(source, framework)
    if action == "restore":
        saved = json.loads((source / MANIFEST).read_text())
        if saved != expected:
            raise ValueError("The snapshot manifest does not match its database and group mapping.")
    with tempfile.TemporaryDirectory(prefix=".augents-snapshot-", dir=target.parent) as staging:
        payload = Path(staging) / "deployment"
        payload.mkdir(mode=0o700)
        copy_deployment(source, payload)
        if deployment_manifest(payload, framework) != expected:
            raise ValueError("The staged copy does not match the source.")
        if action == "backup":
            (payload / MANIFEST).write_text(json.dumps(expected, indent=2) + "\n")
        payload.rename(target)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("backup", "restore"))
    parser.add_argument("framework", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    commit = subprocess.check_output(["git", "-C", args.framework, "rev-parse", "HEAD"], text=True).strip()
    snapshot(args.action, args.source, args.target, commit)
