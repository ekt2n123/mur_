"""Вход по Face ID / отпечатку, «удалить у себя»."""
import base64
import hashlib
import json
import secrets
import time
from urllib.parse import urlparse

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, padding
from cryptography.hazmat.primitives.serialization import load_der_public_key
from flask import jsonify, request


def unb64(text) -> bytes:
    text = str(text or "")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def setup(g: dict) -> None:
    app, require_auth, get_db, db_lock = g["app"], g["require_auth"], g["get_db"], g["_db_lock"]
    challenges: dict[str, float] = {}

    with db_lock:
        _c = get_db()
        try:
            _c.execute("ALTER TABLE users ADD COLUMN hide_seen INTEGER DEFAULT 0")
            _c.commit()
        except Exception:
            pass
        finally:
            _c.close()

    @app.route("/api/privacy", methods=["POST"])
    @require_auth
    def set_privacy(user):
        on = int(bool((request.get_json(silent=True) or {}).get("hide_seen")))
        with db_lock:
            c = get_db()
            try:
                c.execute("UPDATE users SET hide_seen = ? WHERE id = ?", (on, user["id"]))
                c.commit()
            finally:
                c.close()
        return jsonify({"hide_seen": bool(on)})

    def query(sql, args=()):
        with db_lock:
            conn = get_db()
            try:
                rows = conn.execute(sql, args).fetchall()
                conn.commit()
                return rows
            finally:
                conn.close()

    query("CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, user_id TEXT, pubkey TEXT)")
    query("CREATE TABLE IF NOT EXISTS hidden (user_id TEXT, message_id TEXT, PRIMARY KEY (user_id, message_id))")

    def password_ok(user, data):
        return g["verify_password"](str(data.get("password") or ""), user["password_hash"], user["salt"])

    def new_session(user_id):
        token, now = secrets.token_urlsafe(32), g["utc_now"]()
        query("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)", (token, user_id, now))
        row = query("SELECT * FROM users WHERE id = ?", (user_id,))[0]
        return jsonify({"token": token, "user": g["serialize_user"](row)})

    # ---------- ключ входа (WebAuthn) ----------
    @app.route("/api/passkey/challenge")
    def passkey_challenge():
        now = time.time()
        for key in [k for k, until in list(challenges.items()) if until < now]:
            challenges.pop(key, None)
        if len(challenges) > 2000:
            challenges.clear()
        value = secrets.token_urlsafe(32)
        challenges[value] = now + 300
        return jsonify({"challenge": value})

    def client_data(data, kind):
        raw = unb64(data.get("clientData"))
        info = json.loads(raw)
        auth = unb64(data.get("authData"))
        origin = urlparse(info.get("origin", ""))
        ok = (
            info.get("type") == kind
            and challenges.pop(info.get("challenge"), 0) > time.time()
            and origin.netloc == request.host
            and (origin.scheme == "https" or origin.hostname in ("localhost", "127.0.0.1"))
            and auth[:32] == hashlib.sha256(origin.hostname.encode()).digest()
            and len(auth) > 32 and auth[32] & 0x05 == 0x05  # человек рядом и подтвердил лицом или пальцем
        )
        if not ok:
            raise ValueError("bad client data")
        return raw, auth

    @app.route("/api/passkey/register", methods=["POST"])
    @require_auth
    def passkey_register(user):
        data = request.get_json(silent=True) or {}
        if not password_ok(user, data):
            return jsonify({"error": "Пароль неверный"}), 400
        try:
            client_data(data, "webauthn.create")
            load_der_public_key(unb64(data.get("publicKey")))
        except Exception:
            return jsonify({"error": "Не получилось включить вход по лицу или отпечатку"}), 400
        query("INSERT OR REPLACE INTO passkeys VALUES (?, ?, ?)", (str(data.get("id"))[:500], user["id"], data["publicKey"]))
        return jsonify({"ok": True})

    @app.route("/api/passkey/login", methods=["POST"])
    def passkey_login():
        data = request.get_json(silent=True) or {}
        rows = query("SELECT * FROM passkeys WHERE id = ?", (str(data.get("id")),))
        if not rows:
            return jsonify({"error": "Этот ключ входа не найден. Войдите по паролю"}), 401
        try:
            raw, auth = client_data(data, "webauthn.get")
            key = load_der_public_key(unb64(rows[0]["pubkey"]))
            signed = auth + hashlib.sha256(raw).digest()
            if isinstance(key, ec.EllipticCurvePublicKey):
                key.verify(unb64(data.get("signature")), signed, ec.ECDSA(hashes.SHA256()))
            else:
                key.verify(unb64(data.get("signature")), signed, padding.PKCS1v15(), hashes.SHA256())
        except (InvalidSignature, ValueError, TypeError):
            return jsonify({"error": "Не получилось войти. Войдите по паролю"}), 401
        return new_session(rows[0]["user_id"])

    # ---------- удалить у себя ----------
    @app.route("/api/messages/<msg_id>/hide", methods=["POST"])
    @require_auth
    def hide_message(user, msg_id):
        if not query("""SELECT 1 FROM messages x JOIN chat_members m ON m.chat_id = x.chat_id
                        WHERE x.id = ? AND m.user_id = ?""", (msg_id, user["id"])):
            return jsonify({"error": "Сообщение не найдено"}), 404
        query("INSERT OR IGNORE INTO hidden VALUES (?, ?)", (user["id"], msg_id))
        return jsonify({"ok": True})
