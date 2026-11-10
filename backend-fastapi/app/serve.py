"""Starts the API with uvicorn on PORT (default 4300):  python -m app.serve"""
import uvicorn

from app.core.config import env

if __name__ == "__main__":
    uvicorn.run("app.main:app", host="0.0.0.0", port=env.PORT, proxy_headers=True, forwarded_allow_ips="*")
