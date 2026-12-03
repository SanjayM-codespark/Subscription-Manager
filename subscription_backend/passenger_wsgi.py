import os
import sys
sys.path.insert(0, os.path.dirname(__file__))

from a2wsgi import ASGIMiddleware
from app.main import app

_mw = {"pid": None, "app": None}

def application(environ, start_response):
    # Create a separate adapter for each worker process
    if _mw["pid"] != os.getpid():
        _mw["pid"] = os.getpid()
        _mw["app"] = ASGIMiddleware(app)
    return _mw["app"](environ, start_response)