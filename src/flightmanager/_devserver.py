"""Dev server entry point for `uvicorn flightmanager._devserver:app`."""

from pathlib import Path
from dotenv import load_dotenv

load_dotenv()
from flightmanager.config import load_config
from flightmanager.web.server import create_app

_CONFIG_PATH = Path("config.toml").resolve()
_cfg = load_config(_CONFIG_PATH)
# config_path must be passed, exactly as `flightmanager serve` does it. Without it
# _st.config_path is None, save_config is never called, and every Settings save on
# the dev server is silently memory-only -- lost on the next restart while the UI
# reports a clean success.
app = create_app(_cfg, config_path=str(_CONFIG_PATH))
