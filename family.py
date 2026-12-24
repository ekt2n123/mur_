"""Звонки (в том числе групповые), календарь, альбом, SOS, перевод и расшифровка голосовых."""
import os
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

import requests
from flask import jsonify, request

import storage

MAX_IN_CALL = 4
_rooms: dict[str, dict] = {}  # chat_id -> идущий звонок
_lock = threading.Lock()


def setup(g: dict) -> None:
    app, require_auth, get_db, db_lock = g["app"], g["require_auth"], g["get_db"], g["_db_lock"]
    publish, members_of, send_push = g["publish_to_users"], g["get_chat_member_ids"], g["send_push"]

    def query(sql, args=()):
        with db_lock:
            conn = get_db()
            try:
                rows = conn.execute(sql, args).fetchall()
                conn.commit()
                return rows
            finally:
                conn.close()

    def my_chat(user, chat_id):
        rows = query(
            "SELECT c.* FROM chats c JOIN chat_members m ON m.chat_id = c.id WHERE c.id = ? AND m.user_id = ?",
            (chat_id, user["id"]),
        )
        return rows[0] if rows else None

    def members(chat_id):
        with db_lock:
            conn = get_db()
            try:
                return members_of(conn, chat_id)
            finally:
                conn.close()

    def blocked(chat_id):
        return bool(query("SELECT 1 FROM blocks WHERE chat_id = ?", (chat_id,)))

    def log_call(chat_id, room):
        """Запись в чате: пропущенный звонок или длительность разговора."""
        try:
            if room.get("logged"):
                return
            room["logged"] = True
            if room.get("answered"):
                sec = int(time.time() - room["answered"])
                text = f"📞 Звонок · {sec // 60}:{sec % 60:02d}"
            else:
                text = "📞 Пропущенный звонок"
            g["post_text"](chat_id, room["caller"], text)
        except Exception as err:
            print("call log:", err)

    @app.route("/api/push/decline", methods=["POST"])
    def push_decline():
        try:
            data = request.get_json(silent=True) or {}
            user_id, chat_id = g["reply_loads"](data.get("token"))
        except Exception:
            return jsonify({"error": "Ссылка устарела"}), 403
        with _lock:
            room = _rooms.get(chat_id)
            direct = bool(query("SELECT 1 FROM chats WHERE id = ? AND type = 'direct'", (chat_id,)))
            if not room or data.get("call_id") != room["id"] or not direct or user_id in room["users"]:
                return jsonify({"ok": True})
            _rooms.pop(chat_id, None)
        log_call(chat_id, room)
        publish(members(chat_id), "call", {"type": "end", "call_id": room["id"], "chat_id": chat_id, "from": user_id})
        return jsonify({"ok": True})

    def room_of(chat_id):
        room = _rooms.get(chat_id)
        if room:
            age = time.time() - room["at"]
            if (len(room["users"]) < 2 and age > 50) or age > 7200:
                del _rooms[chat_id]
                return None
        return room

    # ---------- звонки ----------
    @app.route("/api/ice")
    @require_auth
    def ice(user):
        servers = [{"urls": "stun:stun.l.google.com:19302"}]
        urls = [u.strip() for u in os.environ.get("TURN_URLS", "").split(",") if u.strip()]
        if urls:
            servers.append({"urls": urls, "username": os.environ.get("TURN_USER", ""), "credential": os.environ.get("TURN_PASS", "")})
        else:  # общий бесплатный ретранслятор, чтобы звонок шёл через мобильный интернет
            servers.append({"urls": ["turn:openrelay.metered.ca:80", "turn:openrelay.metered.ca:443", "turn:openrelay.metered.ca:443?transport=tcp"],
                            "username": "openrelayproject", "credential": "openrelayproject"})
        response = jsonify({"servers": servers})
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.route("/api/calls", methods=["GET", "POST"])
    @require_auth
    def calls(user):
        uid = user["id"]
        if request.method == "GET":
            for chat_id in list(_rooms):
                with _lock:
                    room = room_of(chat_id)
                chat = my_chat(user, chat_id)
                if room and chat and uid not in room["users"]:
                    return jsonify({"call": room["ring"]})
            return jsonify({"call": None})

        data = request.get_json(silent=True) or {}
        action, chat_id = data.get("action"), str(data.get("chat_id"))
        chat = my_chat(user, chat_id)
        if not chat or chat["type"] not in ("direct", "group"):
            return jsonify({"error": "Звонить можно в личном чате или группе"}), 403
        ids = members(chat_id)
        others = [i for i in ids if i != uid]

        if action == "join":
            if chat["type"] == "direct":
                if blocked(chat_id):
                    return jsonify({"error": "Переписка заблокирована"}), 403
                if not others or others[0].startswith("bot-"):
                    return jsonify({"error": "Боту позвонить нельзя"}), 400
            with _lock:
                room = room_of(chat_id)
                if data.get("call_id") and (not room or room["id"] != data["call_id"]):
                    return jsonify({"error": "Звонок уже завершён"}), 409
                new = room is None
                if new:
                    title = user["display_name"] if chat["type"] == "direct" else chat["title"]
                    call_id = str(uuid.uuid4())
                    video = bool(data.get("video"))
                    room = _rooms[chat_id] = {
                        "id": call_id, "at": time.time(), "users": {}, "video": video, "answered": 0,
                        "caller": uid, "signals": {}, "sequence": 0,
                        "ring": {"type": "ring", "chat_id": chat_id, "call_id": call_id, "video": video,
                                 "name": title, "group": chat["type"] == "group", "from": uid},
                    }
                if uid not in room["users"] and len(room["users"]) >= MAX_IN_CALL:
                    return jsonify({"error": f"В звонке уже {MAX_IN_CALL} человека"}), 409
                peers = [{"id": i, "name": n} for i, n in room["users"].items() if i != uid]
                room["users"][uid] = user["display_name"]
                if len(room["users"]) >= 2 and not room["answered"]:
                    room["answered"] = time.time()
            publish([uid], "call", {"type": "taken", "call_id": room["id"]})
            if new:
                publish(others, "call", room["ring"])
                send_push(chat_id, uid, user["display_name"], "call", "", call_id=room["id"])
            return jsonify({"call_id": room["id"], "video": room["video"], "peers": peers})

        with _lock:
            room = room_of(chat_id)
            if action == "sync":
                if not room or room["id"] != data.get("call_id") or uid not in room["users"]:
                    return jsonify({"ended": True})
                # Keep only the latest offer/answer per pair, briefly, for interrupted SSE.
                now = time.time()
                room["signals"] = {pair: entry for pair, entry in room["signals"].items()
                                   if now - entry[0] < 45}
                signals = [entry[1] for (_, target), entry in room["signals"].items() if target == uid]
                return jsonify({"signals": signals, "peers": list(room["users"])})
        if not room or room["id"] != data.get("call_id"):
            if action == "signal":
                return jsonify({"error": "Звонок уже завершён"}), 409
            return jsonify({"ok": True})
        base = {"call_id": room["id"], "chat_id": chat_id, "from": uid, "name": user["display_name"]}
        if action == "signal":
            kind, to = data.get("kind"), data.get("to")
            if kind not in ("offer", "answer") or not isinstance(to, str) or to == uid:
                return jsonify({"error": "Неизвестный сигнал"}), 400
            with _lock:
                if _rooms.get(chat_id) is not room or uid not in room["users"] or to not in room["users"]:
                    return jsonify({"error": "Звонок уже завершён"}), 409
                room["sequence"] += 1
                event = {**base, "type": kind, "sdp": str(data.get("sdp") or "")[:40000],
                         "seq": room["sequence"]}
                room["signals"][uid, to] = (time.time(), event)
            publish([to], "call", event)
        elif action == "leave":
            with _lock:
                if _rooms.get(chat_id) is not room:
                    return jsonify({"ok": True})
                room["signals"] = {pair: v for pair, v in room["signals"].items() if uid not in pair}
                room["users"].pop(uid, None)
                over = chat["type"] == "direct" or not room["users"]
                if over:
                    _rooms.pop(chat_id, None)
            if over:
                log_call(chat_id, room)
            publish(ids if over else list(room["users"]), "call", {**base, "type": "end" if over else "left"})
        return jsonify({"ok": True})

    # ---------- календарь ----------
    query("CREATE TABLE IF NOT EXISTS calendar (id TEXT PRIMARY KEY, chat_id TEXT, author_id TEXT, title TEXT, at TEXT, notified INTEGER DEFAULT 0)")

    @app.route("/api/calendar", methods=["GET", "POST"])
    @require_auth
    def calendar(user):
        if request.method == "GET":
            since = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
            rows = query(
                """SELECT e.id, e.chat_id, e.title, e.at, u.display_name AS author FROM calendar e
                   JOIN chat_members m ON m.chat_id = e.chat_id AND m.user_id = ?
                   JOIN users u ON u.id = e.author_id WHERE e.at >= ? ORDER BY e.at LIMIT 200""",
                (user["id"], since),
            )
            return jsonify({"events": [dict(r) for r in rows]})
        data = request.get_json(silent=True) or {}
        title = str(data.get("title") or "").strip()[:120]
        try:
            at = datetime.fromisoformat(str(data.get("at")).replace("Z", "+00:00")).astimezone(timezone.utc)
        except ValueError:
            return jsonify({"error": "Укажите дату и время"}), 400
        if not title or not my_chat(user, str(data.get("chat_id"))):
            return jsonify({"error": "Напишите название и выберите чат"}), 400
        query("INSERT INTO calendar VALUES (?, ?, ?, ?, ?, 0)",
              (uuid.uuid4().hex, data["chat_id"], user["id"], title, at.isoformat()))
        return jsonify({"ok": True})

    @app.route("/api/calendar/<event_id>", methods=["DELETE"])
    @require_auth
    def calendar_delete(user, event_id):
        query("DELETE FROM calendar WHERE id = ? AND chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = ?)",
              (event_id, user["id"]))
        return jsonify({"ok": True})

    def reminders():
        while True:
            time.sleep(30)
            try:
                now = datetime.now(timezone.utc)
                for e in query("SELECT * FROM calendar WHERE notified = 0 AND at <= ?", (now.isoformat(),)):
                    query("UPDATE calendar SET notified = 1 WHERE id = ?", (e["id"],))
                    if e["at"] >= (now - timedelta(days=1)).isoformat():
                        send_push(e["chat_id"], "", "Календарь", "text", "📅 " + e["title"])
            except Exception as err:
                print("calendar:", err)

    threading.Thread(target=reminders, daemon=True).start()

    # ---------- альбом и SOS ----------
    @app.route("/api/album")
    @require_auth
    def album(user):
        rows = query(
            """SELECT x.media_url AS url, x.created_at AS at FROM messages x
               JOIN chat_members m ON m.chat_id = x.chat_id AND m.user_id = ?
               WHERE x.msg_type = 'image' AND x.is_deleted = 0 ORDER BY x.created_at DESC LIMIT 300""",
            (user["id"],),
        )
        return jsonify({"photos": [dict(r) for r in rows]})

    @app.route("/api/sos")
    @require_auth
    def sos_targets(user):
        rows = query(
            """SELECT c.id AS chat_id, u.display_name AS name FROM chats c
               JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
               JOIN chat_members b ON b.chat_id = c.id AND b.user_id != ?
               JOIN users u ON u.id = b.user_id
               WHERE c.type = 'direct' AND u.is_bot = 0 AND c.id NOT IN (SELECT chat_id FROM blocks)""",
            (user["id"], user["id"]),
        )
        return jsonify({"targets": [dict(r) for r in rows]})

    # ---------- перевод и расшифровка ----------
    def my_message(user):
        msg_id = str((request.get_json(silent=True) or {}).get("message_id"))
        rows = query(
            """SELECT x.* FROM messages x JOIN chat_members m ON m.chat_id = x.chat_id AND m.user_id = ?
               WHERE x.id = ? AND x.is_deleted = 0""",
            (user["id"], msg_id),
        )
        return rows[0] if rows else None

    @app.route("/api/translate", methods=["POST"])
    @require_auth
    def translate(user):
        msg = my_message(user)
        if not msg or not msg["content"]:
            return jsonify({"error": "Нечего переводить"}), 404
        text = msg["content"][:450]
        russian = len(re.findall("[а-яё]", text, re.I)) > len(re.findall("[a-z]", text, re.I))
        try:
            res = requests.get("https://api.mymemory.translated.net/get", timeout=15,
                               params={"q": text, "langpair": "ru|en" if russian else "Autodetect|ru"}).json()
            if int(res.get("responseStatus", 0)) != 200:
                raise ValueError(res.get("responseDetails"))
            return jsonify({"text": res["responseData"]["translatedText"]})
        except Exception as err:
            print("translate:", err)
            return jsonify({"error": "Переводчик сейчас недоступен"}), 502

    @app.route("/api/transcribe", methods=["POST"])
    @require_auth
    def transcribe(user):
        key = os.environ.get("GROQ_API_KEY", "").strip()
        if not key:
            return jsonify({"error": "Расшифровка не настроена: добавьте GROQ_API_KEY на Render"}), 501
        msg = my_message(user)
        name = (msg["media_url"] or "").rsplit("/", 1)[-1] if msg else ""
        if not name or name != g["secure_filename"](name):
            return jsonify({"error": "Нет записи"}), 404
        path = g["UPLOAD_DIR"] / name
        try:
            if not path.is_file():
                storage.fetch(f"files/{name}", path)
            audio = path.read_bytes()
            ext = "m4a" if audio[4:8] == b"ftyp" else name.rsplit(".", 1)[-1]
            res = requests.post("https://api.groq.com/openai/v1/audio/transcriptions", timeout=60,
                                headers={"Authorization": f"Bearer {key}"},
                                data={"model": "whisper-large-v3-turbo"}, files={"file": (f"voice.{ext}", audio)})
            res.raise_for_status()
            return jsonify({"text": res.json().get("text", "").strip() or "Слов не слышно"})
        except Exception as err:
            print("transcribe:", err)
            return jsonify({"error": "Не получилось расшифровать"}), 502
