import logging
import sys

from app.core.config import env

logger = logging.getLogger("subscription_manager")
if not logger.handlers:
    _h = logging.StreamHandler(sys.stdout)
    _h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(_h)
logger.setLevel(logging.CRITICAL if env.NODE_ENV == "test" else logging.INFO)
