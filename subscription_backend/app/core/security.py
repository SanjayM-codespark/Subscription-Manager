import base64
import hashlib
import secrets

from argon2 import PasswordHasher, Type

# same parameters as the Node backend, so existing hashes verify and new ones are equivalent
_ph = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1, type=Type.ID)


def random_token(nbytes: int = 32) -> str:
    return base64.urlsafe_b64encode(secrets.token_bytes(nbytes)).rstrip(b"=").decode()


def sha256(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def hash_password(pw: str) -> str:
    return _ph.hash(pw)


def verify_password(hash_: str, pw: str) -> bool:
    try:
        return bool(_ph.verify(hash_, pw))
    except Exception:
        return False
