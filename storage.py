"""Постоянное хранение в Supabase Storage: копия базы и все файлы переживают перезапуски Render."""
import os
import sqlite3
import tempfile
import threading
import time
from pathlib import Path

import requests

URL = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
KEY = os.environ.get("SUPABASE_KEY", "").strip()
BUCKET = "mur"
ENABLED = bool(URL and KEY)
last_error = ""


def _call(method: str, path: str, **kw):
    headers = {"apikey": KEY, "Authorization": f"Bearer {KEY}", **kw.pop("headers", {})}
    return requests.request(method, f"{URL}/storage/v1/{path}", headers=headers, timeout=60, **kw)


def _missing(res) -> bool:
    return res.status_code == 404 or (res.status_code == 400 and "not_found" in res.text.replace("Object not found", "not_found"))


def put(name: str, path: Path) -> bool:
    global last_error
    if not ENABLED:
        return True
    try:
        with open(path, "rb") as f:
            res = _call("POST", f"object/{BUCKET}/{name}", data=f.read(),
                        headers={"x-upsert": "true", "cache-control": "max-age=0", "Content-Type": "application/octet-stream"})
        res.raise_for_status()
        last_error = ""
        return True
    except Exception as err:
        last_error = str(err)[:200]
        print("storage:", last_error)
        return False


def fetch(name: str, path: Path) -> bool:
    """Скачать файл. False — такого нет; другая ошибка — исключение."""
    if not ENABLED:
        return False
    res = _call("GET", f"object/{BUCKET}/{name}", params={"t": time.time_ns()}, headers={"cache-control": "no-cache"})
    if _missing(res):
        return False
    res.raise_for_status()
    tmp = path.with_name(path.name + ".part")
    tmp.write_bytes(res.content)
    tmp.replace(path)
    return True


def restore(db_path: Path) -> None:
    """При запуске. Если облако недоступно, падаем: пустая база не должна затереть копию."""
    if not ENABLED:
        return
    for attempt in range(6):
        try:
            res = _call("POST", "bucket", json={"id": BUCKET, "name": BUCKET, "public": False})
            if not res.ok and "exist" not in res.text.lower():
                res.raise_for_status()
            fetch("db/mur.db", db_path)
            return
        except requests.RequestException as err:
            print("storage restore:", err)
            if attempt == 5:
                raise
            time.sleep(2 ** attempt)


def start(db_path: Path) -> None:
    """Раз в 4 секунды отправляет базу в облако, если она изменилась."""
    if not ENABLED:
        return

    def run():
        watch = sqlite3.connect(str(db_path), check_same_thread=False)
        saved = None
        while True:
            try:
                version = watch.execute("PRAGMA data_version").fetchone()[0]
                if version != saved:
                    with tempfile.TemporaryDirectory() as tmp:
                        copy = Path(tmp) / "mur.db"
                        dst = sqlite3.connect(str(copy))
                        watch.backup(dst)
                        dst.close()
                        if put("db/mur.db", copy):
                            saved = version
            except Exception as err:
                print("storage:", err)
            time.sleep(4)

    threading.Thread(target=run, daemon=True).start()
