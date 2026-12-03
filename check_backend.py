import sys
sys.path.insert(0, r'C:\Users\Administrator\Desktop\renewmanage\backend-fastapi')

from app.core.config import env

print("DATABASE_URL:", env.DATABASE_URL)
print("BASE_PATH:", env.BASE_PATH)
print("APP_URL:", env.APP_URL)
print("STATIC_DIR:", env.STATIC_DIR)
print("Successfully loaded config!")