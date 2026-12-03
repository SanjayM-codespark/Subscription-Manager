import sys
sys.path.insert(0, r'C:\Users\Administrator\Desktop\renewmanage\backend-fastapi')

from app.database.session import engine, pool
from sqlalchemy import text

# Test engine connection
try:
    with engine.begin() as conn:
        result = conn.exec_driver_sql("SELECT 1")
        print("Engine connection OK, result:", result)
except Exception as e:
    print("Engine connection failed:", e)

# Test pool query
try:
    result = pool.query("SELECT 1")
    print("Pool query OK, rows:", result.rows)
except Exception as e:
    print("Pool query failed:", e)