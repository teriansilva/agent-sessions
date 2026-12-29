"""``agent-sessions`` console entrypoint.

Server, maintenance and launch-bound helper commands. The installer calls ``serve`` from the
systemd unit; ``memory`` exposes shared retrieval through the stable installed executable.
"""

from __future__ import annotations

import argparse
import os
import sys

from . import __version__


def _brand_name(env_path) -> str:
    """The brand's name when this install is a renamed white-label deck, else "". The edition and
    pack come from the process environment or, for an operator's shell, the install's env file;
    any doubt (no edition, a pack that doesn't load) reads as "" and doctor speaks as before."""
    from collections import ChainMap

    from . import brand, envfile

    found: dict[str, str] = {}  # a lookup overlay, never a child environment
    for key in (brand.EDITION_ENV, brand.BRAND_DIR_ENV):
        if not os.environ.get(key):
            value = envfile.get(env_path, key)
            if value:
                found[key] = value
    try:
        b = brand.load(ChainMap(found, os.environ))
    except (brand.BrandError, OSError):
        return ""
    return b.name if b.renamed else ""


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="agent-sessions", description="agent-sessions server + tools")
    p.add_argument("--version", action="version", version=f"agent-sessions {__version__}")
    sub = p.add_subparsers(dest="cmd")

    serve = sub.add_parser("serve", help="Run the web server")
    serve.add_argument(
        "--desktop", action="store_true", help="Use the private desktop Unix socket only"
    )
    serve.add_argument(
        "--host",
        default=os.environ.get("AGENT_SESSIONS_HOST", "127.0.0.1"),
        help="Bind address (default: 127.0.0.1 — put a reverse proxy in front for TLS)",
    )
    serve.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("AGENT_SESSIONS_PORT", "8765")),
        help="Bind port (default: 8765, or $AGENT_SESSIONS_PORT)",
    )

    sub.add_parser("version", help="Print the version and exit")
    sub.add_parser("memory", help="Search/read this launch's shared memory (memory --help)")

    doc = sub.add_parser(
        "doctor",
        aliases=["discover-engines"],
        help="Discover installed agent CLIs and record their paths in the env",
    )
    doc.add_argument("--env", default=None, help="env file to update (default: <home>/env)")
    doc.add_argument("--dry-run", action="store_true", help="print findings without writing")

    rp = sub.add_parser("reset-password", help="Set a new admin password (hash) in the env")
    rp.add_argument("--env", default=None, help="env file to update (default: <home>/env)")
    # A new password is never accepted as an argv value (leaks via shell history / ps).
    # Default generates a random one and prints it once; --stdin reads it from stdin
    # (scriptable); --prompt asks interactively without echo.
    rp.add_argument("--stdin", action="store_true", help="read the new password from stdin")
    rp.add_argument("--prompt", action="store_true", help="prompt for the new password (no echo)")

    c2 = sub.add_parser(
        "clear-2fa",
        help="Disable TOTP 2FA from the host (lockout escape hatch): removes the 2FA secrets file",
    )
    c2.add_argument(
        "--file",
        default=None,
        help="2FA secrets file (default: AGENT_SESSIONS_2FA_FILE or <env-dir>/2fa.json)",
    )

    sub.add_parser("autoupdate", help="Check the channel and apply an update if available")

    # Calling HQ on this machine (#1397 P4): the call runtime + a local speech server.
    vo = sub.add_parser("voice", help="Set up calling HQ on this machine (runtime + speech server)")
    vsub = vo.add_subparsers(dest="voice_cmd")
    vs = vsub.add_parser("setup", help="Install the call runtime and the local speech server")
    only = vs.add_mutually_exclusive_group()
    only.add_argument("--runtime-only", action="store_true", help="only the call runtime")
    only.add_argument("--server-only", action="store_true", help="only the speech server")
    only.add_argument("--rollback", action="store_true", help="go back to the previous setup")
    only.add_argument("--rotate-token", action="store_true", help="new speech-server token")
    vs.add_argument("--stt", choices=["base", "small"], default="base",
                    help="speech recognition model: base (~145 MB, ~1.6 s per turn on 2 CPU "
                         "threads) or small (~480 MB, more accurate, ~4 s)")  # fmt: skip
    vs.add_argument("--yes", action="store_true", help="don't ask before downloading")
    vsub.add_parser("status", help="What is set up and running")
    vr = vsub.add_parser("remove", help="Remove the runtime, the speech server and its token")
    vr.add_argument("--models", action="store_true", help="also remove the downloaded models")
    vr.add_argument("--yes", action="store_true", help="don't ask")
    vsub.add_parser("serve", help="Run the speech server in the foreground (on its socket)")

    # The way back for the missions store (#1777): a build refuses a store newer than itself, so
    # rolling the app back past a schema bump needs the store stamped down first. Deletes nothing.
    ms = sub.add_parser("missions-schema", help="Inspect or roll back the missions store schema")
    msub = ms.add_subparsers(dest="missions_cmd")
    mst = msub.add_parser("status", help="The store's schema and this build's")
    mrb = msub.add_parser(
        "rollback",
        help="Stamp the store down for the previous build; deletes nothing",
    )
    for q in (mst, mrb):
        q.add_argument("--db", default=None, help="missions.db (default: the app's store path)")
    mrb.add_argument("--to", type=int, required=True, help="the schema the previous build reads")

    # …and for the specialists store (#1951 slice B added its grant ledger at schema 3).
    ss = sub.add_parser("specialists-schema", help="Roll back the specialists store schema")
    ssub = ss.add_subparsers(dest="specialists_cmd")
    srb = ssub.add_parser(
        "rollback",
        help="Stamp the store down for the previous build (stop the app first); deletes nothing",
    )
    srb.add_argument("--to", type=int, required=True, help="the schema the previous build reads")

    # …and for the automations store (#2614 T2 added the message columns at schema 10).
    aus = sub.add_parser("automations-schema", help="Roll back the automations store schema")
    ausub = aus.add_subparsers(dest="automations_cmd")
    arb = ausub.add_parser(
        "rollback",
        help="Stamp the store down for the previous build (stop the app first); deletes nothing",
    )
    arb.add_argument("--to", type=int, required=True, help="the schema the previous build reads")
    return p


def _automations_schema(args) -> int:
    from . import automations_store

    if args.automations_cmd != "rollback":
        print("usage: agent-sessions automations-schema rollback --to N")
        return 1
    try:
        out = automations_store.rollback_schema(args.to)
    except automations_store.StoreError as e:
        print(f"error: {e}")
        return 2
    print(f"automations store {automations_store.db_path()}: schema {out['from']} → {out['to']}")
    print("Nothing was deleted. Start the previous build now (this one must not be running).")
    print("Opening the store with this build again re-upgrades it.")
    return 0


def _specialists_schema(args) -> int:
    from . import specialists_store

    if args.specialists_cmd != "rollback":
        print("usage: agent-sessions specialists-schema rollback --to N")
        return 1
    try:
        out = specialists_store.rollback_schema(args.to)
    except specialists_store.StoreError as e:
        print(f"error: {e}")
        return 2
    print(f"specialists store {specialists_store.db_path()}: schema {out['from']} → {out['to']}")
    print("Nothing was deleted. Start the previous build now (this one must not be running).")
    print("Opening the store with this build again re-upgrades it.")
    return 0


def _missions_schema(args) -> int:
    import sqlite3
    from pathlib import Path

    from . import missions

    path = Path(args.db).expanduser() if args.db else missions._db_path()
    if args.missions_cmd == "status":
        if not path.exists():
            print(f"no missions store at {path}")
            return 1
        con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            version = con.execute("PRAGMA user_version").fetchone()[0]
        finally:
            con.close()
        print(f"{path}: schema {version}; this build reads {missions.SCHEMA_VERSION}")
        return 0
    if args.missions_cmd == "rollback":
        try:
            out = missions.rollback_schema(args.to, path=path)
        except missions.MissionError as e:
            print(f"error: {e}")
            return 2
        print(f"missions store {path}: schema {out['from']} → {out['to']}")
        print("Nothing was deleted. Stop the app before rolling it back.")
        print("Opening the store with this build again re-upgrades it.")
        return 0
    print("usage: agent-sessions missions-schema {status,rollback}")
    return 1


def _voice(args) -> int:
    import json

    from . import voice_setup as vs

    try:
        if args.voice_cmd == "setup":
            if args.rollback:
                return vs.rollback()
            if args.rotate_token:
                return vs.rotate_token()
            return vs.setup(stt=args.stt, runtime=not args.server_only,
                            server=not args.runtime_only, yes=args.yes)  # fmt: skip
        if args.voice_cmd == "status":
            print(json.dumps(vs.status(), indent=1))
            return 0
        if args.voice_cmd == "remove":
            return vs.remove(models=args.models, yes=args.yes)
        if args.voice_cmd == "serve":
            return vs.serve()
    except vs.SetupError as e:
        print(f"error: {e}")
        return 2
    print("usage: agent-sessions voice {setup,status,remove,serve}")
    return 1


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["memory"]:
        from .memory_client import cli

        return cli(argv[1:])
    args = _build_parser().parse_args(argv)

    if args.cmd == "version":
        print(__version__)
        return 0

    if args.cmd in ("doctor", "discover-engines"):
        from pathlib import Path

        from . import discover

        env_path = Path(args.env).expanduser() if args.env else discover.default_env_path()
        named = _brand_name(env_path)
        if named:  # a white-label deck says whose it is (#2551 W7); the stock output is unchanged
            print(f"{named}: the agent CLIs on this machine")
        found = discover.discover()
        for name in discover.engine_ids():
            path = found[name]
            print(f"  {name:9} {('→ ' + path) if path else '— not found'}")
        if not args.dry_run:
            if env_path.exists() or env_path.parent.is_dir():
                discover.write_env_bins(env_path, found)
                print(f"updated {env_path}")
            else:
                print(f"(no env file at {env_path} — skipped write)")
        return 0

    if args.cmd == "reset-password":
        from pathlib import Path

        from . import accounts, discover

        env_path = Path(args.env).expanduser() if args.env else discover.default_env_path()
        if not env_path.exists():
            print(f"error: env file not found at {env_path}")
            return 1
        generated = False
        if args.stdin:
            password = sys.stdin.readline().rstrip("\n")
            if not password:
                print("error: empty password on stdin")
                return 1
        elif args.prompt:
            import getpass

            password = getpass.getpass("New password: ")
            if not password:
                print("error: empty password")
                return 1
            if password != getpass.getpass("Confirm new password: "):
                print("error: passwords do not match")
                return 1
        else:
            password = accounts.random_password()
            generated = True
        accounts.set_password(env_path, password)
        print(f"password updated in {env_path}")
        if generated:  # show the generated value once; a chosen password is never echoed
            print(f"new password: {password}")
        return 0

    if args.cmd == "clear-2fa":
        from pathlib import Path

        from . import twofactor

        path = Path(args.file).expanduser() if args.file else twofactor.default_path()
        if twofactor.clear(path):
            print(f"2FA disabled — removed {path}")
        else:
            print(f"2FA was not enabled (no file at {path})")
        return 0

    if args.cmd == "voice":
        return _voice(args)

    if args.cmd == "missions-schema":
        return _missions_schema(args)
    if args.cmd == "specialists-schema":
        return _specialists_schema(args)
    if args.cmd == "automations-schema":
        return _automations_schema(args)

    if args.cmd == "autoupdate":
        from . import update

        print(update.autoupdate())
        return 0

    if args.cmd == "serve":
        import uvicorn

        from . import main as app_main
        from .desktop import desktop_mode, socket_path

        # Importing `main` already built the app when the environment names a login (or none
        # mode); building it again ran every start-up step twice: twice the start-up time, and a
        # brand pack loaded twice (#2551). Build it here only when the import did not.
        app = app_main.app or app_main.create_app()
        if desktop_mode() or args.desktop:
            if not desktop_mode():
                raise SystemExit("Desktop mode requires AGENT_SESSIONS_DESKTOP=1")
            uds = socket_path()
            uds.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            st = uds.parent.lstat()
            if uds.parent.is_symlink() or st.st_uid != os.getuid() or st.st_mode & 0o077:
                raise SystemExit("Desktop socket directory must be private")
            uvicorn.run(app, uds=str(uds))
        else:
            uvicorn.run(app, host=args.host, port=args.port)
        return 0

    _build_parser().print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
