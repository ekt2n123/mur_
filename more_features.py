"""Опросы и отправка сообщений по времени."""
import threading
import time
import uuid
from datetime import datetime, timezone

from flask import jsonify, request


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

    query("CREATE TABLE IF NOT EXISTS votes (message_id TEXT, user_id TEXT, opt INTEGER, PRIMARY KEY (message_id, user_id))")
    query("CREATE TABLE IF NOT EXISTS scheduled (id TEXT PRIMARY KEY, chat_id TEXT, user_id TEXT, text TEXT, at TEXT)")

    def member(chat_id, user_id):
        return query("SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?", (chat_id, user_id))

    def tally(mid, uid):
        rows = query("SELECT opt, user_id FROM votes WHERE message_id = ?", (mid,))
        counts: dict[int, int] = {}
        mine = None
        for r in rows:
            counts[r["opt"]] = counts.get(r["opt"], 0) + 1
            if r["user_id"] == uid:
                mine = r["opt"]
        return {"message_id": mid, "counts": counts, "mine": mine}

    @app.route("/api/polls/<mid>", methods=["GET", "POST"])
    @require_auth
    def poll(user, mid):
        msg = query("SELECT chat_id, content FROM messages WHERE id = ?", (mid,))
        if not msg or not member(msg[0]["chat_id"], user["id"]) or not msg[0]["content"].startswith("📊 "):
            return jsonify({"error": "Опрос не найден"}), 404
        if request.method == "POST":
            opt = int((request.get_json(silent=True) or {}).get("opt", -1))
            if not 0 <= opt < len(msg[0]["content"].split("\n")) - 1:
                return jsonify({"error": "Нет такого варианта"}), 400
            query("INSERT OR REPLACE INTO votes VALUES (?, ?, ?)", (mid, user["id"], opt))
            with db_lock:
                conn = get_db()
                try:
                    ids = g["get_chat_member_ids"](conn, msg[0]["chat_id"])
                finally:
                    conn.close()
            for uid in ids:
                g["publish_to_users"]([uid], "poll", tally(mid, uid))
        return jsonify(tally(mid, user["id"]))

    @app.route("/api/scheduled", methods=["GET", "POST", "DELETE"])
    @require_auth
    def scheduled(user):
        if request.method == "GET":
            rows = query("SELECT id, chat_id, text, at FROM scheduled WHERE user_id = ? ORDER BY at", (user["id"],))
            return jsonify({"items": [dict(r) for r in rows]})
        data = request.get_json(silent=True) or {}
        if request.method == "DELETE":
            query("DELETE FROM scheduled WHERE id = ? AND user_id = ?", (str(data.get("id")), user["id"]))
            return jsonify({"ok": True})
        text = str(data.get("text") or "").strip()[:4000]
        try:
            at = datetime.fromisoformat(str(data.get("at")).replace("Z", "+00:00")).astimezone(timezone.utc)
        except ValueError:
            return jsonify({"error": "Укажите дату и время"}), 400
        if not text or not member(str(data.get("chat_id")), user["id"]):
            return jsonify({"error": "Напишите текст"}), 400
        query("INSERT INTO scheduled VALUES (?, ?, ?, ?, ?)", (uuid.uuid4().hex, data["chat_id"], user["id"], text, at.isoformat()))
        return jsonify({"ok": True})

    def loop():
        while True:
            time.sleep(15)
            try:
                now = datetime.now(timezone.utc).isoformat()
                for r in query("SELECT * FROM scheduled WHERE at <= ?", (now,)):
                    query("DELETE FROM scheduled WHERE id = ?", (r["id"],))
                    if not member(r["chat_id"], r["user_id"]):
                        continue
                    g["post_text"](r["chat_id"], r["user_id"], r["text"])
                    name = query("SELECT display_name FROM users WHERE id = ?", (r["user_id"],))[0]["display_name"]
                    g["send_push"](r["chat_id"], r["user_id"], name, "text", r["text"])
            except Exception as err:
                print("scheduled:", err)

    threading.Thread(target=loop, daemon=True).start()
