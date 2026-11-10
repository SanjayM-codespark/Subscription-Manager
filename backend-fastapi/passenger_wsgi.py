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

from app.main import app  # noqa: E402

application = ASGIMiddleware(app)
