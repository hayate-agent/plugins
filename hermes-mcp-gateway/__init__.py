"""Hermes CLI plugin: start the MCP adapter, not another agent or gateway."""


def _setup(parser):
    parser.add_argument("--server", required=True, help="Absolute path to hermes-mcp-gateway/main.mjs in the trusted plugin checkout")


def _serve(args):
    import fcntl
    import os
    import shutil
    import stat
    from pathlib import Path
    from hermes_constants import get_hermes_home

    server = Path(args.server)
    node = shutil.which("node")
    if not node or not server.is_absolute() or not server.is_file() or server.name != "main.mjs":
        raise SystemExit("Node and the trusted absolute path to the MCP adapter are required")
    directory = get_hermes_home() / "mcp-gateway"
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise SystemExit("Hermes MCP state directory must be private and operator-owned")
    fd = os.open(directory / "adapter.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise SystemExit("Invalid Hermes MCP lock file")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Hermes MCP is already running for this profile") from None
        os.set_inheritable(fd, True)
        os.execv(node, [node, str(server), str(directory)])
    finally:
        os.close(fd)


def _owner_command(args, *, source=None, platform=None):
    """Owner controls are local, never forwarded through messaging platforms."""
    import http.client
    from contextlib import closing
    import json
    import os
    import socket
    import stat
    from hermes_constants import get_hermes_home

    if source is not None and platform == 'local':
        # The canonical TUI owner authenticates the local session before dispatch.
        from gateway.config import Platform
        from gateway.session import SessionSource
        if isinstance(source, SessionSource) and source.platform is Platform.LOCAL:
            platform, source = 'tui', None
    if source is not None:
        return 'Hermes MCP owner controls are available only in the local Hermes TUI/CLI.'
    if platform is None:
        # Older Hermes TUI dispatchers call handler(args) but bind the session source.
        # A gateway platform binding is not a local terminal, even for a TUI-tagged session.
        from gateway.session_context import get_session_env
        if not (os.environ.get('HERMES_PLATFORM') or get_session_env('HERMES_SESSION_PLATFORM')):
            platform = get_session_env('HERMES_SESSION_SOURCE')
    if platform not in ('cli', 'tui'):
        return 'Hermes MCP owner controls are available only in the local Hermes TUI/CLI.'
    action = args.strip() or 'status'
    if action not in ('status', 'enable', 'disable', 'setup'):
        return 'Usage: /mcp-server [status|enable|disable|setup]'
    directory = get_hermes_home() / 'mcp-gateway'
    address = directory / 'owner.sock'

    class OwnerConnection(http.client.HTTPConnection):
        def connect(self):
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                sock.settimeout(self.timeout)
                sock.connect(str(address))
            except BaseException:
                sock.close()
                raise
            self.sock = sock

    try:
        parent, info = directory.lstat(), address.lstat()
        if (not stat.S_ISDIR(parent.st_mode) or not stat.S_ISSOCK(info.st_mode)
                or any(item.st_uid != os.getuid() or item.st_mode & 0o077 for item in (parent, info))):
            return 'Hermes MCP owner socket is not private.'
        with closing(OwnerConnection('localhost', timeout=5)) as conn:
            conn.request('GET' if action == 'status' else 'POST', '/' + action)
            response = conn.getresponse()
            data = json.loads(response.read(4096))
            if response.status >= 400:
                return 'Hermes MCP: ' + data.get('error', 'owner operation failed')
    except (OSError, ValueError, http.client.HTTPException):
        return 'Hermes MCP owner control is unavailable for this profile. Check the installed gateway service status before retrying.'
    if action == 'setup':
        return 'Open this one-time account setup link in your browser (expires in 5 minutes): ' + data['url']
    return 'Hermes MCP server is ' + ('enabled' if data['enabled'] else 'disabled') + ' for this profile.'


def register(ctx):
    ctx.register_command('mcp-server', handler=_owner_command, description='Manage the MCP server for this Hermes profile')
    ctx.register_cli_command("mcp-gateway", "Serve OAuth-authenticated MCP order tools for this Hermes profile", _setup, _serve)
