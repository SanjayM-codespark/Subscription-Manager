"""WSGI entry for hosts that run Python apps through Passenger (cPanel "Setup Python App").

FastAPI is an ASGI application and Passenger speaks WSGI, so a2wsgi adapts one to the other.
cPanel settings:  Application startup file = passenger_wsgi.py   Application Entry point = application
(Elsewhere, run the app directly:  uvicorn app.main:app --host 0.0.0.0 --port 4300)
"""
import os
import sys

# make `import app` work wherever Passenger starts the process from
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from a2wsgi import ASGIMiddleware  # noqa: E402

from app.core.config import env  # noqa: E402
from app.main import app  # noqa: E402

# LiteSpeed loads this file once and then forks its workers. ASGIMiddleware runs the app on a background thread,
# and threads do not survive a fork, so each worker process builds its own adapter on its first request.
_adapters = {}


def application(environ, start_response):
    # The app's routes already include BASE_PATH, but Passenger sends the mount prefix separately in SCRIPT_NAME.
    # Starlette would strip it again and match nothing, so pass the full path with an empty SCRIPT_NAME.
    base = env.BASE_PATH
    if base:
        path = environ.get("PATH_INFO", "")
        if path != base and not path.startswith(base + "/"):
            path = base + path
        environ = {**environ, "SCRIPT_NAME": "", "PATH_INFO": path}
    pid = os.getpid()
    adapter = _adapters.get(pid)
    if adapter is None:
        adapter = _adapters.setdefault(pid, ASGIMiddleware(app))
    return adapter(environ, start_response)
