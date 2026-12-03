import sys
sys.path.insert(0, r'C:\Users\Administrator\Desktop\renewmanage\backend-fastapi')

from fastapi import FastAPI
from app.main import app

# Test the health endpoint by making a request
import httpx

try:
    response = httpx.get("http://localhost:8000/health", timeout=5.0)
    print(f"Status: {response.status_code}")
    print(f"Body: {response.json()}")
except Exception as e:
    print(f"Health check failed: {e}")