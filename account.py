"""Вход по Face ID / отпечатку, сброс пароля по почте, «удалить у себя»."""
import base64
import hashlib
import json
import os
import re
import secrets
import threading
import time
from urllib.parse import urlparse

import requests
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, padding
from cryptography.hazmat.primitives.serialization import load_der_public_key
from flask import jsonify, request
from itsdangerous import BadData, URLSafeTimedSerializer


def unb64(text) -> bytes:
    text = str(text or "")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def setup(g: dict) -> None:
    app, require_auth, get_db, db_lock = g["app"], g["require_auth"], g["get_db"], g["_db_lock"]
    challenges: dict[str, float] = {}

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

    # ---------- почта и сброс пароля ----------
    api_key = os.environ.get("BREVO_API_KEY", "").strip()
    sender = os.environ.get("MAIL_FROM", "").strip()
    site = os.environ.get("RENDER_EXTERNAL_URL", "").rstrip("/")  # из запроса адрес брать нельзя: его можно подделать
    ready = bool(api_key and sender and site)
    pending: dict[str, list] = {}  # user_id -> [почта, код, до какого времени, осталось попыток]
    sent_at: dict[str, float] = {}
    query("CREATE TABLE IF NOT EXISTS emails (user_id TEXT PRIMARY KEY, email TEXT)")
    signer = URLSafeTimedSerializer(query("SELECT value FROM secret")[0]["value"], salt="reset")

    def send_mail(to, subject, text):
        try:
            res = requests.post("https://api.brevo.com/v3/smtp/email", timeout=20, headers={"api-key": api_key}, json={
                "sender": {"name": "Мур", "email": sender}, "to": [{"email": to}], "subject": subject, "textContent": text,
            })
            res.raise_for_status()
            return True
        except Exception as err:
            print("mail:", err, getattr(getattr(err, "response", None), "text", "")[:300])
            return False

    def too_often(key):
        now = time.time()
        if now - sent_at.get(key, 0) < 90:
            return True
        sent_at[key] = now
        return False

    @app.route("/api/email", methods=["GET", "POST"])
    @require_auth
    def email_setup(user):
        if request.method == "GET":
            rows = query("SELECT email FROM emails WHERE user_id = ?", (user["id"],))
            return jsonify({"email": rows[0]["email"] if rows else "", "ready": ready})
        data = request.get_json(silent=True) or {}
        if data.get("code"):
            entry = pending.get(user["id"])
            if not entry or entry[2] < time.time() or entry[3] <= 0:
                return jsonify({"error": "Код устарел, отправьте новый"}), 400
            entry[3] -= 1
            if not secrets.compare_digest(entry[1].encode(), str(data["code"]).strip().encode()):
                return jsonify({"error": "Код неверный"}), 400
            query("INSERT OR REPLACE INTO emails VALUES (?, ?)", (user["id"], entry[0]))
            pending.pop(user["id"], None)
            return jsonify({"ok": True})
        if not password_ok(user, data):
            return jsonify({"error": "Пароль неверный"}), 400
        email = str(data.get("email") or "").strip()[:120]
        if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
            return jsonify({"error": "Проверьте адрес почты"}), 400
        if not ready:
            return jsonify({"error": "Отправка писем ещё не настроена на сервере"}), 501
        if too_often("confirm:" + user["id"]):
            return jsonify({"error": "Подождите пару минут"}), 429
        code = f"{secrets.randbelow(10**6):06d}"
        pending[user["id"]] = [email, code, time.time() + 900, 5]
        if not send_mail(email, "Код подтверждения Мур", f"Ваш код: {code}\nОн действует 15 минут."):
            return jsonify({"error": "Письмо не отправилось"}), 502
        return jsonify({"ok": True})

    @app.route("/api/recovery/email", methods=["POST"])
    def recovery_email():
        data = request.get_json(silent=True) or {}
        if not ready:
            return jsonify({"error": "Отправка писем ещё не настроена на сервере"}), 501
        username = g["normalize_username"](str(data.get("username", "")))
        rows = query("""SELECT u.id, u.password_hash, e.email FROM users u JOIN emails e ON e.user_id = u.id
                        WHERE u.username = ?""", (username,))
        if rows and not too_often("reset:" + rows[0]["id"]):
            token = signer.dumps([rows[0]["id"], rows[0]["password_hash"][:16]])
            text = f"Чтобы задать новый пароль, откройте ссылку (действует 30 минут):\n{site}/?reset={token}\n\nЕсли это не вы, просто удалите письмо."
            threading.Thread(target=send_mail, args=(rows[0]["email"], "Сброс пароля Мур", text), daemon=True).start()
        # одинаковый ответ, чтобы нельзя было узнать, у кого привязана почта
        return jsonify({"ok": True})

    @app.route("/api/recovery/reset", methods=["POST"])
    def recovery_reset():
        data = request.get_json(silent=True) or {}
        password = str(data.get("password") or "")
        if len(password) < 4:
            return jsonify({"error": "Пароль должен быть не короче 4 символов"}), 400
        try:
            user_id, mark = signer.loads(str(data.get("token")), max_age=1800)
        except BadData:
            return jsonify({"error": "Ссылка устарела. Запросите новую"}), 400
        rows = query("SELECT password_hash FROM users WHERE id = ?", (user_id,))
        if not rows or rows[0]["password_hash"][:16] != mark:
            return jsonify({"error": "Ссылка уже использована"}), 400
        pw_hash, salt = g["hash_password"](password)
        query("UPDATE users SET password_hash = ?, salt = ? WHERE id = ?", (pw_hash, salt, user_id))
        query("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        query("DELETE FROM passkeys WHERE user_id = ?", (user_id,))
        return new_session(user_id)

    # ---------- удалить у себя ----------
    @app.route("/api/messages/<msg_id>/hide", methods=["POST"])
    @require_auth
    def hide_message(user, msg_id):
        if not query("""SELECT 1 FROM messages x JOIN chat_members m ON m.chat_id = x.chat_id
                        WHERE x.id = ? AND m.user_id = ?""", (msg_id, user["id"])):
            return jsonify({"error": "Сообщение не найдено"}), 404
        query("INSERT OR IGNORE INTO hidden VALUES (?, ?)", (user["id"], msg_id))
        return jsonify({"ok": True})
