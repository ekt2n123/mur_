"""Ответ из уведомления, тихие часы, «прочитано кем», поиск по дате, копилка, погода, Кот Батон с ИИ."""
import json
import os
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

import requests
from flask import jsonify, request
from itsdangerous import BadData, URLSafeTimedSerializer

MODELS = ("openai/gpt-oss-120b", "llama-3.3-70b-versatile")


def setup(g: dict) -> None:
    app, require_auth, get_db, db_lock = g["app"], g["require_auth"], g["get_db"], g["_db_lock"]

    def query(sql, args=()):
        with db_lock:
            conn = get_db()
            try:
                rows = conn.execute(sql, args).fetchall()
                conn.commit()
                return rows
            finally:
                conn.close()

    for sql in (
        "CREATE TABLE IF NOT EXISTS quiet (user_id TEXT PRIMARY KEY, start INTEGER, stop INTEGER, offset INTEGER)",
        "CREATE TABLE IF NOT EXISTS places (user_id TEXT PRIMARY KEY, offset INTEGER, lat REAL, lon REAL)",
        "CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, chat_id TEXT, title TEXT, target INTEGER)",
        "CREATE TABLE IF NOT EXISTS gifts (goal_id TEXT, user_id TEXT, amount INTEGER, at TEXT)",
        "CREATE TABLE IF NOT EXISTS secret (value TEXT)",
    ):
        query(sql)
    if not query("SELECT 1 FROM secret"):
        query("INSERT INTO secret VALUES (?)", (secrets.token_urlsafe(32),))
    signer = URLSafeTimedSerializer(query("SELECT value FROM secret")[0]["value"], salt="reply")

    def member(chat_id, user_id):
        rows = query(
            "SELECT c.*, m.role FROM chats c JOIN chat_members m ON m.chat_id = c.id WHERE c.id = ? AND m.user_id = ?",
            (chat_id, user_id),
        )
        return rows[0] if rows else None

    def post(chat_id, sender_id, content):
        """Сохранить текстовое сообщение и разослать участникам."""
        now, mid = g["utc_now"](), f"msg-{uuid.uuid4().hex[:12]}"
        query(
            "INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at) VALUES (?, ?, ?, 'text', ?, ?, ?)",
            (mid, chat_id, sender_id, content[:4000], now, now),
        )
        with db_lock:
            conn = get_db()
            try:
                row = conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
                for uid in g["get_chat_member_ids"](conn, chat_id):
                    g["publish_to_users"]([uid], "new_message", g["serialize_message"](conn, row, uid))
            finally:
                conn.close()

    g["post_text"] = post
    g["reply_loads"] = lambda token: signer.loads(str(token), max_age=86400)

    # ---------- уведомления: тихие часы и ответ ----------
    def is_quiet(user_id):
        rows = query("SELECT * FROM quiet WHERE user_id = ?", (user_id,))
        if not rows:
            return False
        q = rows[0]
        now = datetime.now(timezone.utc) + timedelta(minutes=q["offset"])
        minute = now.hour * 60 + now.minute
        if q["start"] <= q["stop"]:
            return q["start"] <= minute < q["stop"]
        return minute >= q["start"] or minute < q["stop"]

    g["is_quiet"] = is_quiet
    g["reply_token"] = lambda user_id, chat_id: signer.dumps([user_id, chat_id])

    @app.route("/api/push/reply", methods=["POST"])
    def push_reply():
        data = request.get_json(silent=True) or {}
        try:
            user_id, chat_id = signer.loads(str(data.get("token")), max_age=86400)
        except BadData:
            return jsonify({"error": "Ссылка устарела"}), 403
        text = str(data.get("text") or "").strip()
        chat = member(chat_id, user_id)
        if not text or not chat or (chat["type"] == "channel" and chat["role"] not in ("owner", "admin")):
            return jsonify({"error": "Нельзя отправить"}), 400
        if chat["type"] == "direct" and query("SELECT 1 FROM blocks WHERE chat_id = ?", (chat_id,)):
            return jsonify({"error": "Переписка заблокирована"}), 403
        post(chat_id, user_id, text)
        query("UPDATE chat_members SET last_read_at = ? WHERE chat_id = ? AND user_id = ?", (g["utc_now"](), chat_id, user_id))
        name = query("SELECT display_name FROM users WHERE id = ?", (user_id,))[0]["display_name"]
        g["send_push"](chat_id, user_id, name, "text", text[:4000])
        return jsonify({"ok": True})

    @app.route("/api/quiet", methods=["GET", "POST"])
    @require_auth
    def quiet(user):
        if request.method == "GET":
            rows = query("SELECT start, stop FROM quiet WHERE user_id = ?", (user["id"],))
            return jsonify({"quiet": dict(rows[0]) if rows else None})
        data = request.get_json(silent=True) or {}
        if not data.get("on"):
            query("DELETE FROM quiet WHERE user_id = ?", (user["id"],))
        else:
            values = [int(data.get(k) or 0) for k in ("start", "stop", "offset")]
            query("INSERT OR REPLACE INTO quiet VALUES (?, ?, ?, ?)", (user["id"], *values))
        return jsonify({"ok": True})

    # ---------- прочитано кем, поиск по дате ----------
    @app.route("/api/messages/<msg_id>/readers")
    @require_auth
    def readers(user, msg_id):
        rows = query("SELECT * FROM messages WHERE id = ?", (msg_id,))
        if not rows or not member(rows[0]["chat_id"], user["id"]):
            return jsonify({"error": "Не найдено"}), 404
        names = query(
            """SELECT u.display_name AS name FROM chat_members m JOIN users u ON u.id = m.user_id
               WHERE m.chat_id = ? AND m.user_id != ? AND u.is_bot = 0 AND m.last_read_at >= ?""",
            (rows[0]["chat_id"], rows[0]["sender_id"], rows[0]["created_at"]),
        )
        return jsonify({"names": [r["name"] for r in names]})

    @app.route("/api/chats/<chat_id>/date")
    @require_auth
    def by_date(user, chat_id):
        if not member(chat_id, user["id"]):
            return jsonify({"error": "Чат не найден"}), 404
        try:
            start = datetime.fromisoformat(request.args["from"].replace("Z", "+00:00")).astimezone(timezone.utc)
        except (KeyError, ValueError):
            return jsonify({"error": "Выберите дату"}), 400
        rows = query(
            """SELECT u.display_name AS name, x.content, x.msg_type, x.created_at AS at FROM messages x
               JOIN users u ON u.id = x.sender_id
               WHERE x.chat_id = ? AND x.is_deleted = 0 AND x.created_at >= ? AND x.created_at < ? ORDER BY x.created_at LIMIT 300""",
            (chat_id, start.isoformat(), (start + timedelta(days=1)).isoformat()),
        )
        return jsonify({"messages": [dict(r) for r in rows]})

    # ---------- время и погода собеседника ----------
    @app.route("/api/place", methods=["POST"])
    @require_auth
    def place(user):
        data = request.get_json(silent=True) or {}
        old = query("SELECT lat, lon FROM places WHERE user_id = ?", (user["id"],))
        lat, lon = (old[0]["lat"], old[0]["lon"]) if old else (None, None)
        if "lat" in data:  # координаты округляем: это примерно 10 км
            lat = None if data["lat"] is None else round(float(data["lat"]), 1)
            lon = None if data["lat"] is None else round(float(data["lon"]), 1)
        query("INSERT OR REPLACE INTO places VALUES (?, ?, ?, ?)", (user["id"], int(data.get("offset") or 0), lat, lon))
        return jsonify({"ok": True})

    @app.route("/api/chats/<chat_id>/peer")
    @require_auth
    def peer(user, chat_id):
        chat = member(chat_id, user["id"])
        rows = chat and chat["type"] == "direct" and query(
            """SELECT p.* FROM places p JOIN chat_members m ON m.user_id = p.user_id
               WHERE m.chat_id = ? AND m.user_id != ?""",
            (chat_id, user["id"]),
        )
        if not rows:
            return jsonify({"offset": None, "temp": None})
        temp = None
        if rows[0]["lat"] is not None:
            try:
                temp = requests.get("https://api.open-meteo.com/v1/forecast", timeout=8, params={
                    "latitude": rows[0]["lat"], "longitude": rows[0]["lon"], "current": "temperature_2m",
                }).json()["current"]["temperature_2m"]
            except Exception as err:
                print("weather:", err)
        return jsonify({"offset": rows[0]["offset"], "temp": temp})

    # ---------- копилка (только учёт) ----------
    @app.route("/api/chats/<chat_id>/goals", methods=["GET", "POST"])
    @require_auth
    def goals(user, chat_id):
        if not member(chat_id, user["id"]):
            return jsonify({"error": "Чат не найден"}), 404
        if request.method == "POST":
            data = request.get_json(silent=True) or {}
            try:
                amount = int(data.get("amount") or 0)
            except ValueError:
                amount = 0
            if not 0 < amount <= 10**9:
                return jsonify({"error": "Укажите сумму целым числом"}), 400
            if data.get("goal_id"):
                if not query("SELECT 1 FROM goals WHERE id = ? AND chat_id = ?", (data["goal_id"], chat_id)):
                    return jsonify({"error": "Цель не найдена"}), 404
                query("INSERT INTO gifts VALUES (?, ?, ?, ?)", (data["goal_id"], user["id"], amount, g["utc_now"]()))
            else:
                title = str(data.get("title") or "").strip()[:80]
                if not title:
                    return jsonify({"error": "Напишите, на что копим"}), 400
                query("INSERT INTO goals VALUES (?, ?, ?, ?)", (uuid.uuid4().hex, chat_id, title, amount))
        result = []
        for goal in query("SELECT * FROM goals WHERE chat_id = ?", (chat_id,)):
            parts = query(
                """SELECT u.display_name AS name, SUM(x.amount) AS amount FROM gifts x JOIN users u ON u.id = x.user_id
                   WHERE x.goal_id = ? GROUP BY x.user_id""",
                (goal["id"],),
            )
            result.append({**dict(goal), "parts": [dict(p) for p in parts]})
        return jsonify({"goals": result})

    # ---------- Кот Батон с ИИ ----------
    scripted = g["schedule_bot_reply"]

    def ai_reply(chat_id, chat_type, user_id, text, msg_type):
        key = os.environ.get("GROQ_API_KEY", "").strip()
        is_baton = chat_type == "direct" and query(
            "SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = 'bot-baton'", (chat_id,))
        if not (key and is_baton and msg_type == "text"):
            return scripted(chat_id, chat_type, user_id, text, msg_type)

        def run():
            history = query(
                """SELECT sender_id, content FROM messages WHERE chat_id = ? AND msg_type = 'text' AND is_deleted = 0
                   ORDER BY created_at DESC LIMIT 10""",
                (chat_id,),
            )
            chat = [{"role": "system", "content": "Ты Кот Батон, добрый кот-помощник в мессенджере Мур. Отвечай по-русски, коротко и по делу, иногда мурлыкай. Если не знаешь точно, так и скажи."}]
            chat += [{"role": "assistant" if r["sender_id"] == "bot-baton" else "user", "content": r["content"][:1500]}
                     for r in reversed(history)]
            for model in MODELS:
                try:
                    res = requests.post("https://api.groq.com/openai/v1/chat/completions", timeout=40,
                                        headers={"Authorization": f"Bearer {key}"},
                                        json={"model": model, "messages": chat, "max_tokens": 1200})
                    res.raise_for_status()
                    answer = res.json()["choices"][0]["message"]["content"].strip()
                    if answer:
                        return post(chat_id, "bot-baton", answer)
                except Exception as err:
                    print("baton:", model, err)
            post(chat_id, "bot-baton", "Мрр… сейчас не могу придумать ответ. Напиши чуть позже 🐾")

        threading.Thread(target=run, daemon=True).start()

    g["schedule_bot_reply"] = ai_reply

    # ---------- не больше 8 неверных паролей за 10 минут ----------
    def login_key():
        data = request.get_json(silent=True) or {}
        ip = request.headers.get("X-Forwarded-For", request.remote_addr or "").split(",")[0].strip()
        return str(data.get("username", "")).strip().lower().lstrip("@"), ip

    @app.before_request
    def limit_login():
        if request.path != "/api/auth/login" or request.method != "POST":
            return None
        key = login_key()
        fails = [t for t in g["_fails"].get(key, []) if time.time() - t < 600]
        g["_fails"][key] = fails
        if len(fails) >= 8:
            return jsonify({"error": "Слишком много попыток. Подождите 10 минут"}), 429
        return None

    @app.after_request
    def count_fail(res):
        if request.path == "/api/auth/login" and res.status_code == 401:
            g["_fails"].setdefault(login_key(), []).append(time.time())
        return res

    # ---------- не даём бесплатному Render заснуть ----------
    url = os.environ.get("RENDER_EXTERNAL_URL", "").rstrip("/")

    def awake():
        while True:
            time.sleep(600)
            try:
                requests.get(f"{url}/api/health", timeout=20)
            except Exception as err:
                print("awake:", err)

    if url:
        threading.Thread(target=awake, daemon=True).start()
