#!/bin/bash
source /home/spidercr/virtualenv/subscription_backend/3.12/bin/activate
cd /home/spidercr/subscription_backend
pkill -f "uvicorn app.main:app"
nohup uvicorn app.main:app --host 127.0.0.1 --port 8080 > uvicorn.log 2>&1 &