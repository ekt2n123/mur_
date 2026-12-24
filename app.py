import base64
import hashlib
import hmac
import json
import os
import queue
import random
import re
import secrets
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from functools import wraps
from pathlib import Path
from urllib.parse import urlparse

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from pywebpush import WebPushException, webpush
from flask import (
    Flask,
    Response,
    abort,
    jsonify,
    request,
    send_from_directory,
    stream_with_context,
)
from werkzeug.utils import secure_filename

import account
import family
import plus
import storage

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
UPLOAD_DIR = Path(os.environ.get("MUR_UPLOAD_DIR", BASE_DIR / "uploads"))
DB_PATH = Path(os.environ.get("MUR_DB_PATH", BASE_DIR / "mur.db"))
SECRET_KEY = os.environ.get("MUR_SECRET_KEY", "mur-messenger-local-dev-secret-2026")
MAX_UPLOAD_BYTES = 16 * 1024 * 1024  # 16 MB

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_EXTENSIONS = {
    "png", "jpg", "jpeg", "gif", "webp",
    "mp3", "wav", "ogg", "webm", "m4a", "mp4",
    "pdf", "txt", "md", "zip", "json", "csv", "doc", "docx",
}

AVATAR_PALETTE = [
    "#5B8DEF", "#8A63D2", "#E06C9F", "#E68A45",
    "#38B28B", "#3BA5C9", "#D96B6B", "#7A89F0",
]

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_BYTES

FRONTEND_ASSET_EXTENSIONS = {".html", ".css", ".js", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico"}

_db_lock = threading.RLock()
_pubsub_lock = threading.Lock()
_subscribers: dict[str, list[queue.Queue]] = {}
_online_counts: dict[str, int] = {}
_bot_user_ids: set[str] = set()
_sent: dict[tuple, str] = {}  # client_id -> id сообщения
_fails: dict[tuple, list[float]] = {}  # неудачные входы
_started = datetime.now(timezone.utc).isoformat(timespec="seconds")


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.create_function("ulower", 1, lambda s: s.lower() if isinstance(s, str) else s)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return dk.hex(), salt


def verify_password(password: str, password_hash: str, salt: str) -> bool:
    dk, _ = hash_password(password, salt)
    return hmac.compare_digest(dk, password_hash)


def normalize_username(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]", "", raw.strip().lstrip("@")).lower()
    return cleaned[:32]


def publish_to_users(user_ids: list[str] | set[str], event_type: str, payload: dict) -> None:
    event = {"type": event_type, "payload": payload, "ts": utc_now()}
    with _pubsub_lock:
        for uid in user_ids:
            queues = _subscribers.get(uid, [])
            for q in list(queues):
                try:
                    q.put_nowait(event)
                except queue.Full:
                    try:
                        q.get_nowait()
                        q.put_nowait(event)
                    except queue.Empty:
                        pass


def get_chat_member_ids(conn: sqlite3.Connection, chat_id: str) -> list[str]:
    rows = conn.execute("SELECT user_id FROM chat_members WHERE chat_id = ?", (chat_id,)).fetchall()
    return [r["user_id"] for r in rows]


def _seen_hidden(uid: str) -> bool:
    try:
        conn = get_db()
        try:
            r = conn.execute("SELECT hide_seen FROM users WHERE id = ?", (uid,)).fetchone()
            return bool(r and r["hide_seen"])
        finally:
            conn.close()
    except Exception:
        return False


def is_user_online(user_id: str) -> bool:
    if user_id in _bot_user_ids:
        return True
    with _pubsub_lock:
        return _online_counts.get(user_id, 0) > 0


def init_db() -> None:
    with _db_lock:
        conn = get_db()
        try:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    username TEXT UNIQUE NOT NULL,
                    display_name TEXT NOT NULL,
                    bio TEXT DEFAULT '',
                    avatar_color TEXT NOT NULL,
                    avatar_url TEXT DEFAULT '',
                    password_hash TEXT NOT NULL,
                    salt TEXT NOT NULL,
                    is_bot INTEGER DEFAULT 0,
                    last_seen TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS chats (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL,
                    title TEXT DEFAULT '',
                    username TEXT DEFAULT '',
                    description TEXT DEFAULT '',
                    avatar_color TEXT NOT NULL,
                    avatar_url TEXT DEFAULT '',
                    owner_id TEXT NOT NULL,
                    pinned_message_id TEXT DEFAULT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS chat_members (
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    role TEXT DEFAULT 'member',
                    is_pinned INTEGER DEFAULT 0,
                    is_muted INTEGER DEFAULT 0,
                    is_archived INTEGER DEFAULT 0,
                    last_read_at TEXT DEFAULT '',
                    draft TEXT DEFAULT '',
                    PRIMARY KEY (chat_id, user_id)
                );

                CREATE TABLE IF NOT EXISTS messages (
                    id TEXT PRIMARY KEY,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    msg_type TEXT DEFAULT 'text',
                    content TEXT DEFAULT '',
                    media_url TEXT DEFAULT '',
                    media_name TEXT DEFAULT '',
                    media_size INTEGER DEFAULT 0,
                    duration REAL DEFAULT 0,
                    waveform TEXT DEFAULT '',
                    sticker_id TEXT DEFAULT '',
                    reply_to_id TEXT DEFAULT NULL,
                    forwarded_from TEXT DEFAULT '',
                    is_edited INTEGER DEFAULT 0,
                    is_deleted INTEGER DEFAULT 0,
                    views INTEGER DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS blocks (
                    chat_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    PRIMARY KEY (chat_id, user_id)
                );

                CREATE TABLE IF NOT EXISTS reactions (
                    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    emoji TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (message_id, user_id, emoji)
                );

                CREATE INDEX IF NOT EXISTS idx_messages_chat_created
                    ON messages(chat_id, created_at);
                CREATE INDEX IF NOT EXISTS idx_chat_members_user
                    ON chat_members(user_id);
                """
            )
            seed_system_bots(conn)
            conn.commit()
        finally:
            conn.close()


def seed_system_bots(conn: sqlite3.Connection) -> None:
    now = utc_now()
    system_accounts = [
        {
            "id": "bot-mur-team",
            "username": "mur_news",
            "display_name": "Команда Мур",
            "bio": "Официальный канал обновлений мессенджера Мур. Только уют, скорость и плавные анимации.",
            "avatar_color": "#5B8DEF",
            "is_bot": 1,
        },
        {
            "id": "bot-baton",
            "username": "kot_baton",
            "display_name": "Кот Батон",
            "bio": "Люблю поспать на клавиатуре, свежие круассаны и быстрые сообщения. Отвечаю почти мгновенно!",
            "avatar_color": "#E68A45",
            "is_bot": 1,
        },
        {
            "id": "bot-helper",
            "username": "mur_helper",
            "display_name": "Мур-Помощник",
            "bio": "Умный бот мессенджера Мур. Попробуй команды /help, /cat, /roll, /flip.",
            "avatar_color": "#8A63D2",
            "is_bot": 1,
        },
        {
            "id": "bot-alisa",
            "username": "alisa_art",
            "display_name": "Алиса ✨",
            "bio": "Иллюстратор, рисую котиков и интерфейсы.",
            "avatar_color": "#E06C9F",
            "is_bot": 1,
        },
        {
            "id": "bot-max",
            "username": "max_dev",
            "display_name": "Макс",
            "bio": "Пишу код, пью матча-латте, тестирую Мур на Render.",
            "avatar_color": "#38B28B",
            "is_bot": 1,
        },
    ]

    pw_hash, salt = hash_password(secrets.token_hex(16))
    for acc in system_accounts:
        _bot_user_ids.add(acc["id"])
        existing = conn.execute("SELECT id FROM users WHERE id = ?", (acc["id"],)).fetchone()
        if not existing:
            conn.execute(
                """
                INSERT INTO users (id, username, display_name, bio, avatar_color, avatar_url, password_hash, salt, is_bot, last_seen, created_at)
                VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
                """,
                (
                    acc["id"],
                    acc["username"],
                    acc["display_name"],
                    acc["bio"],
                    acc["avatar_color"],
                    pw_hash,
                    salt,
                    acc["is_bot"],
                    now,
                    now,
                ),
            )

    # Global official channel
    if not conn.execute("SELECT id FROM chats WHERE id = 'chat-mur-news'").fetchone():
        conn.execute(
            """
            INSERT INTO chats (id, type, title, username, description, avatar_color, owner_id, created_at)
            VALUES ('chat-mur-news', 'channel', 'Команда Мур', 'mur_news',
                    'Официальный канал новостей и фишек мессенджера Мур 🐾', '#5B8DEF', 'bot-mur-team', ?)
            """,
            (now,),
        )
        conn.execute(
            "INSERT OR IGNORE INTO chat_members (chat_id, user_id, role, is_pinned, last_read_at) VALUES ('chat-mur-news', 'bot-mur-team', 'owner', 0, ?)",
            (now,),
        )
        msg1_id = "msg-welcome-channel-1"
        msg2_id = "msg-welcome-channel-2"
        conn.execute(
            """
            INSERT INTO messages (id, chat_id, sender_id, msg_type, content, views, created_at, updated_at)
            VALUES (?, 'chat-mur-news', 'bot-mur-team', 'text', ?, 1420, ?, ?)
            """,
            (
                msg1_id,
                "Добро пожаловать в **Мур**! 🐾\n\nМы создали быстрый, уютный и полностью самостоятельный мессенджер со своим характером, авторскими стикерами и плавными анимациями.",
                now,
                now,
            ),
        )
        conn.execute(
            """
            INSERT INTO messages (id, chat_id, sender_id, msg_type, content, views, created_at, updated_at)
            VALUES (?, 'chat-mur-news', 'bot-mur-team', 'text', ?, 984, ?, ?)
            """,
            (
                msg2_id,
                "Что уже умеет **Мур**:\n• Мгновенные сообщения, ответы, пересылка и редактирование\n• Реакции с частицами и авторские стикеры Котика Мура\n• Голосовые сообщения с живой волной и ускорением 1.5x / 2x\n• Группы, каналы, папки чатов, темы и загрузка файлов\n• Готовый деплой на GitHub + Render!",
                now,
                now,
            ),
        )
        conn.execute("UPDATE chats SET pinned_message_id = ? WHERE id = 'chat-mur-news'", (msg1_id,))
        for emoji, uid in [("❤️", "bot-alisa"), ("🔥", "bot-max"), ("🐾", "bot-baton")]:
            conn.execute(
                "INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)",
                (msg1_id, uid, emoji, now),
            )

    # Cozy community group
    if not conn.execute("SELECT id FROM chats WHERE id = 'chat-cozy-group'").fetchone():
        conn.execute(
            """
            INSERT INTO chats (id, type, title, username, description, avatar_color, owner_id, created_at)
            VALUES ('chat-cozy-group', 'group', 'Уютный чатик 🐾', 'cozy_mur',
                    'Обсуждаем идеи, делимся котиками и тестируем новые функции.', '#E06C9F', 'bot-alisa', ?)
            """,
            (now,),
        )
        for uid, role in [("bot-alisa", "owner"), ("bot-max", "admin"), ("bot-baton", "member")]:
            conn.execute(
                "INSERT OR IGNORE INTO chat_members (chat_id, user_id, role, last_read_at) VALUES ('chat-cozy-group', ?, ?, ?)",
                (uid, role, now),
            )
        seed_msgs = [
            ("msg-group-1", "bot-alisa", "text", "Всем привет! Ребята, как вам новая тёмная тема и анимации реакций? ✨", ""),
            ("msg-group-2", "bot-max", "text", "Огонь! Особенно нравится, как плавно появляются пузыри и перелистываются папки.", ""),
            ("msg-group-3", "bot-baton", "sticker", "", "purr_heart"),
            ("msg-group-4", "bot-baton", "text", "Мур-мяу! Попробуйте нажать правой кнопкой на любое сообщение или записать голосовое 🎙️", ""),
        ]
        for mid, sid, mtype, content, sticker_id in seed_msgs:
            conn.execute(
                """
                INSERT INTO messages (id, chat_id, sender_id, msg_type, content, sticker_id, created_at, updated_at)
                VALUES (?, 'chat-cozy-group', ?, ?, ?, ?, ?, ?)
                """,
                (mid, sid, mtype, content, sticker_id, now, now),
            )
        conn.execute(
            "INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES ('msg-group-1', 'bot-max', '❤️', ?)",
            (now,),
        )
        conn.execute(
            "INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES ('msg-group-1', 'bot-baton', '🐾', ?)",
            (now,),
        )


def provision_starter_chats(conn: sqlite3.Connection, user_id: str, display_name: str) -> None:
    now = utc_now()

    # 1. Saved Messages (Избранное)
    saved_id = f"saved-{user_id}"
    if not conn.execute("SELECT id FROM chats WHERE id = ?", (saved_id,)).fetchone():
        conn.execute(
            """
            INSERT INTO chats (id, type, title, description, avatar_color, owner_id, created_at)
            VALUES (?, 'saved', 'Избранное', 'Личные заметки, ссылки и сохранённые сообщения', '#5B8DEF', ?, ?)
            """,
            (saved_id, user_id, now),
        )
        conn.execute(
            "INSERT INTO chat_members (chat_id, user_id, role, is_pinned, last_read_at) VALUES (?, ?, 'owner', 1, ?)",
            (saved_id, user_id, now),
        )
        conn.execute(
            """
            INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at)
            VALUES (?, ?, ?, 'text', ?, ?, ?)
            """,
            (
                f"msg-{uuid.uuid4().hex[:12]}",
                saved_id,
                user_id,
                "Это ваше **Избранное** 📌\nСюда можно пересылать важные сообщения, сохранять файлы, картинки и голосовые заметки.",
                now,
                now,
            ),
        )

    # 3. Direct chat with Кот Батон
    baton_chat_id = f"dm-{user_id}-baton"
    if not conn.execute("SELECT id FROM chats WHERE id = ?", (baton_chat_id,)).fetchone():
        conn.execute(
            "INSERT INTO chats (id, type, title, avatar_color, owner_id, created_at) VALUES (?, 'direct', '', '#E68A45', ?, ?)",
            (baton_chat_id, user_id, now),
        )
        conn.execute(
            "INSERT INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, ?, 'member', ?)",
            (baton_chat_id, user_id, now),
        )
        conn.execute(
            "INSERT INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, 'bot-baton', 'member', ?)",
            (baton_chat_id, now),
        )
        conn.execute(
            """
            INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at)
            VALUES (?, ?, 'bot-baton', 'text', ?, ?, ?)
            """,
            (
                f"msg-{uuid.uuid4().hex[:12]}",
                baton_chat_id,
                f"Мур-привет, {display_name}! 🐱\nЯ Кот Батон. Напиши мне что-нибудь, отправь стикер или запиши голосовое — я сразу отвечу!",
                now,
                now,
            ),
        )
        conn.execute(
            """
            INSERT INTO messages (id, chat_id, sender_id, msg_type, sticker_id, created_at, updated_at)
            VALUES (?, ?, 'bot-baton', 'sticker', 'purr_wave', ?, ?)
            """,
            (f"msg-{uuid.uuid4().hex[:12]}", baton_chat_id, now, now),
        )

    # 4. Direct chat with Мур-Помощник
    helper_chat_id = f"dm-{user_id}-helper"
    if not conn.execute("SELECT id FROM chats WHERE id = ?", (helper_chat_id,)).fetchone():
        conn.execute(
            "INSERT INTO chats (id, type, title, avatar_color, owner_id, created_at) VALUES (?, 'direct', '', '#8A63D2', ?, ?)",
            (helper_chat_id, user_id, now),
        )
        conn.execute(
            "INSERT INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, ?, 'member', '')",
            (helper_chat_id, user_id),
        )
        conn.execute(
            "INSERT INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, 'bot-helper', 'member', ?)",
            (helper_chat_id, now),
        )
        conn.execute(
            """
            INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at)
            VALUES (?, ?, 'bot-helper', 'text', ?, ?, ?)
            """,
            (
                f"msg-{uuid.uuid4().hex[:12]}",
                helper_chat_id,
                "Привет! Я **Мур-Помощник** ✨\nОтправь `/help`, чтобы узнать мои команды, или `/cat` для порции мурчания.",
                now,
                now,
            ),
        )


def serialize_user(row: sqlite3.Row) -> dict:
    uid = row["id"]
    hidden = bool("hide_seen" in row.keys() and row["hide_seen"])
    return {
        "id": uid,
        "username": row["username"],
        "display_name": row["display_name"],
        "bio": row["bio"] or "",
        "avatar_color": row["avatar_color"],
        "avatar_url": row["avatar_url"] or "",
        "is_bot": bool(row["is_bot"]),
        "online": False if hidden else is_user_online(uid),
        "last_seen": "" if hidden else row["last_seen"],
        "hide_seen": hidden,
    }


def serialize_message(conn: sqlite3.Connection, row: sqlite3.Row, current_user_id: str) -> dict:
    sender = conn.execute("SELECT * FROM users WHERE id = ?", (row["sender_id"],)).fetchone()
    reply_obj = None
    if row["reply_to_id"]:
        r_row = conn.execute(
            """
            SELECT m.id, m.content, m.msg_type, m.media_name, m.sticker_id, m.is_deleted, u.display_name, u.avatar_color
            FROM messages m JOIN users u ON m.sender_id = u.id
            WHERE m.id = ?
            """,
            (row["reply_to_id"],),
        ).fetchone()
        if r_row:
            reply_obj = {
                "id": r_row["id"],
                "sender_name": r_row["display_name"],
                "avatar_color": r_row["avatar_color"],
                "msg_type": r_row["msg_type"],
                "content": "Сообщение удалено" if r_row["is_deleted"] else (
                    r_row["content"]
                    or (
                        "Стикер" if r_row["msg_type"] == "sticker"
                        else "Голосовое сообщение" if r_row["msg_type"] == "voice"
                        else r_row["media_name"] or "Вложение"
                    )
                ),
            }

    react_rows = conn.execute(
        "SELECT emoji, user_id FROM reactions WHERE message_id = ? ORDER BY created_at ASC",
        (row["id"],),
    ).fetchall()
    react_map: dict[str, dict] = {}
    for rr in react_rows:
        em = rr["emoji"]
        if em not in react_map:
            react_map[em] = {"emoji": em, "count": 0, "me": False, "users": []}
        react_map[em]["count"] += 1
        react_map[em]["users"].append(rr["user_id"])
        if rr["user_id"] == current_user_id:
            react_map[em]["me"] = True

    waveform = []
    if row["waveform"]:
        try:
            waveform = json.loads(row["waveform"])
        except ValueError:
            waveform = []

    # Check if at least one other member read this message
    is_read = False
    if row["sender_id"] == current_user_id:
        other_reads = conn.execute(
            """
            SELECT 1 FROM chat_members
            WHERE chat_id = ? AND user_id != ? AND last_read_at >= ?
            LIMIT 1
            """,
            (row["chat_id"], current_user_id, row["created_at"]),
        ).fetchone()
        is_read = other_reads is not None

    return {
        "id": row["id"],
        "chat_id": row["chat_id"],
        "sender_id": row["sender_id"],
        "sender": serialize_user(sender) if sender else None,
        "msg_type": row["msg_type"],
        "content": "" if row["is_deleted"] else row["content"],
        "media_url": "" if row["is_deleted"] else (row["media_url"] or ""),
        "media_name": "" if row["is_deleted"] else (row["media_name"] or ""),
        "media_size": row["media_size"] or 0,
        "duration": row["duration"] or 0,
        "waveform": waveform,
        "sticker_id": row["sticker_id"] or "",
        "reply_to": reply_obj,
        "forwarded_from": row["forwarded_from"] or "",
        "is_edited": bool(row["is_edited"]),
        "is_deleted": bool(row["is_deleted"]),
        "is_read": is_read,
        "views": row["views"] or 1,
        "reactions": list(react_map.values()),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def serialize_chat(conn: sqlite3.Connection, chat_row: sqlite3.Row, user_id: str) -> dict:
    chat_id = chat_row["id"]
    mem = conn.execute(
        "SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?",
        (chat_id, user_id),
    ).fetchone()

    members_rows = conn.execute(
        """
        SELECT u.*, cm.role, cm.last_read_at
        FROM chat_members cm
        JOIN users u ON cm.user_id = u.id
        WHERE cm.chat_id = ?
        ORDER BY CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.display_name
        """,
        (chat_id,),
    ).fetchall()

    peer = None
    title = chat_row["title"]
    avatar_color = chat_row["avatar_color"]
    avatar_url = chat_row["avatar_url"] or ""
    online = False

    if chat_row["type"] == "direct":
        for m in members_rows:
            if m["id"] != user_id:
                peer = serialize_user(m)
                title = m["display_name"]
                avatar_color = m["avatar_color"]
                avatar_url = m["avatar_url"] or ""
                online = peer["online"]
                break
        if not peer:
            title = "Собеседник"
    elif chat_row["type"] == "saved":
        title = "Избранное"
        online = True

    last_msg_row = conn.execute(
        """
        SELECT * FROM messages
        WHERE chat_id = ? AND is_deleted = 0 AND id NOT IN (SELECT message_id FROM hidden WHERE user_id = ?)
        ORDER BY created_at DESC LIMIT 1
        """,
        (chat_id, user_id),
    ).fetchone()
    last_message = serialize_message(conn, last_msg_row, user_id) if last_msg_row else None

    last_read_at = mem["last_read_at"] if mem else ""
    unread_row = conn.execute(
        """
        SELECT COUNT(*) AS cnt FROM messages
        WHERE chat_id = ? AND is_deleted = 0 AND sender_id != ? AND created_at > ?
        """,
        (chat_id, user_id, last_read_at or ""),
    ).fetchone()
    unread_count = unread_row["cnt"] if unread_row else 0

    pinned_msg = None
    if chat_row["pinned_message_id"]:
        pm_row = conn.execute(
            "SELECT * FROM messages WHERE id = ? AND is_deleted = 0",
            (chat_row["pinned_message_id"],),
        ).fetchone()
        if pm_row:
            pinned_msg = serialize_message(conn, pm_row, user_id)

    return {
        "id": chat_id,
        "type": chat_row["type"],
        "title": title,
        "username": chat_row["username"] or (peer["username"] if peer else ""),
        "description": chat_row["description"] or (peer["bio"] if peer else ""),
        "avatar_color": avatar_color,
        "avatar_url": avatar_url,
        "owner_id": chat_row["owner_id"],
        "online": online,
        "peer": peer,
        "member_count": len(members_rows),
        "members": [
            {**serialize_user(m), "role": m["role"]}
            for m in members_rows
        ],
        "my_role": mem["role"] if mem else "member",
        "is_pinned": bool(mem["is_pinned"]) if mem else False,
        "is_muted": bool(mem["is_muted"]) if mem else False,
        "is_archived": bool(mem["is_archived"]) if mem else False,
        "draft": mem["draft"] if mem else "",
        "unread_count": unread_count,
        "last_message": last_message,
        "pinned_message": pinned_msg,
        "created_at": chat_row["created_at"],
    }


def get_auth_user(conn: sqlite3.Connection) -> sqlite3.Row | None:
    auth_header = request.headers.get("Authorization", "")
    token = ""
    if auth_header.startswith("Bearer "):
        token = auth_header[7:].strip()
    elif request.args.get("token"):
        token = request.args.get("token", "").strip()
    if not token:
        return None
    row = conn.execute(
        """
        SELECT u.* FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.token = ?
        """,
        (token,),
    ).fetchone()
    return row


def require_auth(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        with _db_lock:
            conn = get_db()
            try:
                user = get_auth_user(conn)
            finally:
                conn.close()
        if not user:
            return jsonify({"error": "Требуется авторизация"}), 401
        return fn(user, *args, **kwargs)

    return wrapper


def schedule_bot_reply(chat_id: str, chat_type: str, trigger_user_id: str, text: str, msg_type: str) -> None:
    """Schedules realistic asynchronous bot responses with typing animation."""
    def run():
        with _db_lock:
            conn = get_db()
            try:
                members = conn.execute(
                    """
                    SELECT u.* FROM chat_members cm
                    JOIN users u ON cm.user_id = u.id
                    WHERE cm.chat_id = ? AND u.is_bot = 1
                    """,
                    (chat_id,),
                ).fetchall()
                all_member_ids = get_chat_member_ids(conn, chat_id)
            finally:
                conn.close()

        if not members:
            return

        bot = None
        reply_text = ""
        reply_sticker = ""
        react_emoji = None
        low = (text or "").strip().lower()

        if chat_type == "direct":
            bot = members[0]
            if bot["id"] == "bot-helper":
                if low.startswith("/help") or "помощ" in low:
                    reply_text = (
                        "Доступные команды **Мур-Помощника**:\n"
                        "• `/cat` — уютный котик-стикер и факт о котах\n"
                        "• `/roll` — бросить кубик 1–100\n"
                        "• `/flip` — подбросить монетку\n"
                        "• `/time` — текущее время сервера\n"
                        "Или просто напиши любой вопрос!"
                    )
                elif low.startswith("/cat"):
                    facts = [
                        "Коты тратят около 70% жизни на сон — идеальный график! 😺",
                        "Мурчание кота звучит на частоте 25–150 Гц и помогает расслабиться 🐾",
                        "У каждого кота уникальный рисунок носа, как отпечаток пальца!",
                    ]
                    reply_text = random.choice(facts)
                    reply_sticker = random.choice(["purr_heart", "purr_coffee", "purr_dance"])
                elif low.startswith("/roll"):
                    reply_text = f"🎲 Выпало число: **{random.randint(1, 100)}**"
                elif low.startswith("/flip"):
                    reply_text = f"🪙 Монетка показала: **{random.choice(['Орёл', 'Решка'])}**!"
                elif low.startswith("/time"):
                    reply_text = f"🕒 Время UTC: `{datetime.now(timezone.utc).strftime('%H:%M:%S')}`"
                else:
                    reply_text = "Принял! Если хочешь команды, введи `/help` ✨"
            elif bot["id"] == "bot-baton":
                if msg_type == "voice":
                    reply_text = "Ух ты, какое чёткое голосовое! Мои кошачьи ушки всё услышали 🎧🐾"
                    react_emoji = "❤️"
                elif msg_type == "sticker":
                    reply_sticker = random.choice(["purr_heart", "purr_wink", "purr_laugh", "purr_dance"])
                    react_emoji = "🐾"
                elif msg_type == "image":
                    reply_text = "Красивый кадр! Сохранил себе в кошачью память 📸"
                    react_emoji = "🔥"
                elif any(w in low for w in ["привет", "ку", "хай", "здаров", "hello", "hi"]):
                    reply_text = random.choice([
                        "Мур-привет! Как настроение сегодня? ☀️",
                        "Приветик! Рад видеть тебя в Мур 🐾",
                    ])
                    react_emoji = "❤️"
                elif any(w in low for w in ["как дела", "чё как", "че как", "как ты"]):
                    reply_text = "Лежу на тёплом ноутбуке и мурчу на 60 FPS! А у тебя как? 😸"
                elif "?" in low:
                    reply_text = random.choice([
                        "Хм, мур-интересный вопрос! Думаю, всё получится даже лучше, чем задумано ✨",
                        "По моим кошачьим расчётам — однозначно да! 🐾",
                        "Звучит как отличный план! Расскажешь подробнее?",
                    ])
                else:
                    reply_text = random.choice([
                        "Мур! Полностью поддерживаю 😸",
                        "Записал лапкой в блокнот 🐾",
                        "Круто! Попробуй ещё поставить реакцию или закрепить важное сообщение.",
                        "Здорово звучит! Как тебе плавность анимаций в Мур?",
                    ])
                    if random.random() < 0.45:
                        react_emoji = random.choice(["❤️", "🐾", "🔥", "😂"])
        elif chat_type == "group":
            # Respond occasionally in cozy group
            if any(w in low for w in ["привет", "всем", "анимац", "мур", "котик", "батон", "алиса", "макс", "?"]):
                if "алис" in low:
                    bot = next((m for m in members if m["id"] == "bot-alisa"), members[0])
                elif "макс" in low:
                    bot = next((m for m in members if m["id"] == "bot-max"), members[0])
                else:
                    bot = random.choice(members)

                if bot["id"] == "bot-alisa":
                    reply_text = random.choice([
                        "Привет-привет! Я как раз рисую новые стикеры для Мура 🎨✨",
                        "Согласна на все 100%! Очень уютно получилось 💕",
                    ])
                elif bot["id"] == "bot-max":
                    reply_text = random.choice([
                        "Даа, на Render залетает вообще без проблем 🚀",
                        "Протестировал только что — всё летает мгновенно!",
                    ])
                else:
                    reply_text = random.choice([
                        "Мур-мяу! Всем отличного дня в чатике 🐾",
                        "Поддерживаю! Пойду заварю чаю ☕",
                    ])

        if not bot or (not reply_text and not reply_sticker):
            return

        # Step 1: typing indicator
        time.sleep(0.45)
        publish_to_users(
            all_member_ids,
            "typing",
            {
                "chat_id": chat_id,
                "user_id": bot["id"],
                "display_name": bot["display_name"],
                "is_typing": True,
            },
        )
        time.sleep(random.uniform(0.9, 1.5))

        with _db_lock:
            conn = get_db()
            try:
                now = utc_now()
                # Optional reaction to trigger user's latest message
                if react_emoji:
                    last_u_msg = conn.execute(
                        "SELECT id FROM messages WHERE chat_id = ? AND sender_id = ? ORDER BY created_at DESC LIMIT 1",
                        (chat_id, trigger_user_id),
                    ).fetchone()
                    if last_u_msg:
                        conn.execute(
                            "INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)",
                            (last_u_msg["id"], bot["id"], react_emoji, now),
                        )
                        updated_msg = conn.execute("SELECT * FROM messages WHERE id = ?", (last_u_msg["id"],)).fetchone()
                        for uid in all_member_ids:
                            publish_to_users([uid], "message_updated", serialize_message(conn, updated_msg, uid))

                created_msgs = []
                if reply_text:
                    mid = f"msg-{uuid.uuid4().hex[:12]}"
                    conn.execute(
                        """
                        INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at)
                        VALUES (?, ?, ?, 'text', ?, ?, ?)
                        """,
                        (mid, chat_id, bot["id"], reply_text, now, now),
                    )
                    created_msgs.append(mid)

                if reply_sticker:
                    now2 = utc_now()
                    mid2 = f"msg-{uuid.uuid4().hex[:12]}"
                    conn.execute(
                        """
                        INSERT INTO messages (id, chat_id, sender_id, msg_type, sticker_id, created_at, updated_at)
                        VALUES (?, ?, ?, 'sticker', ?, ?, ?)
                        """,
                        (mid2, chat_id, bot["id"], reply_sticker, now2, now2),
                    )
                    created_msgs.append(mid2)

                conn.commit()
                for mid in created_msgs:
                    row = conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
                    for uid in all_member_ids:
                        publish_to_users([uid], "new_message", serialize_message(conn, row, uid))
            finally:
                conn.close()

        publish_to_users(
            all_member_ids,
            "typing",
            {
                "chat_id": chat_id,
                "user_id": bot["id"],
                "display_name": bot["display_name"],
                "is_typing": False,
            },
        )

    threading.Thread(target=run, daemon=True).start()


# ---------------- PUSH-УВЕДОМЛЕНИЯ ---------------- #
PUSH_HOSTS = ("fcm.googleapis.com", ".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com")


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def vapid_keys(conn: sqlite3.Connection) -> tuple[str, str]:
    """Пара ключей сервера: создаётся один раз и хранится в базе."""
    conn.execute("CREATE TABLE IF NOT EXISTS vapid (private TEXT, public TEXT)")
    conn.execute(
        "CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, data TEXT NOT NULL)"
    )
    row = conn.execute("SELECT private, public FROM vapid").fetchone()
    if row:
        return row["private"], row["public"]
    key = ec.generate_private_key(ec.SECP256R1())
    private = _b64(key.private_numbers().private_value.to_bytes(32, "big"))
    public = _b64(key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint))
    conn.execute("INSERT INTO vapid VALUES (?, ?)", (private, public))
    conn.commit()
    return private, public


def send_push(chat_id: str, sender_id: str, sender_name: str, msg_type: str, text: str, call_id=None) -> None:
    def run():
        with _db_lock:
            conn = get_db()
            try:
                private, _ = vapid_keys(conn)
                chat = conn.execute("SELECT type, title FROM chats WHERE id = ?", (chat_id,)).fetchone()
                subs = conn.execute(
                    """
                    SELECT p.endpoint, p.data, p.user_id FROM push_subs p
                    JOIN chat_members m ON m.user_id = p.user_id
                    WHERE m.chat_id = ? AND p.user_id != ? AND m.is_muted = 0
                    """,
                    (chat_id, sender_id),
                ).fetchall()
            finally:
                conn.close()
        if not subs:
            return
        labels = {"image": "Фотография", "file": "Файл", "voice": "Голосовое сообщение", "sticker": "Стикер", "call": "📞 Входящий звонок", "circle": "Видеосообщение"}
        title = sender_name if chat["type"] == "direct" else f"{sender_name} · {chat['title']}"
        message = {"title": title, "body": labels.get(msg_type, text[:140]), "tag": chat_id}
        if msg_type == "call":
            message = {"title": f"{sender_name} звонит", "body": "Мур · входящий звонок", "tag": "call-" + chat_id, "call": True, "call_id": call_id}
        urgent = msg_type == "call" or text.startswith("🆘")
        for sub in subs:
            if not urgent and is_quiet(sub["user_id"]):
                continue
            payload = json.dumps({**message, "reply": reply_token(sub["user_id"], chat_id)}, ensure_ascii=False)
            try:
                webpush(
                    json.loads(sub["data"]), payload, vapid_private_key=private,
                    vapid_claims={"sub": "mailto:push@mur.app"}, ttl=40 if message.get("call") else 86400, timeout=10,
                )
            except WebPushException as err:
                if err.response is not None and err.response.status_code in (404, 410):
                    with _db_lock:
                        conn = get_db()
                        try:
                            conn.execute("DELETE FROM push_subs WHERE endpoint = ?", (sub["endpoint"],))
                            conn.commit()
                        finally:
                            conn.close()
            except Exception as err:  # уведомление не должно ломать отправку
                print("push:", err)

    threading.Thread(target=run, daemon=True).start()


@app.route("/api/push/key")
@require_auth
def push_key(user):
    with _db_lock:
        conn = get_db()
        try:
            return jsonify({"key": vapid_keys(conn)[1]})
        finally:
            conn.close()


@app.route("/api/push/subscribe", methods=["POST", "DELETE"])
@require_auth
def push_subscribe(user):
    data = request.get_json(silent=True) or {}
    endpoint = str(data.get("endpoint") or "")
    url = urlparse(endpoint)
    host = url.hostname or ""
    # сервер будет слать запросы на этот адрес, поэтому принимаем только службы браузеров
    if url.scheme != "https" or not any(host == h or (h.startswith(".") and host.endswith(h)) for h in PUSH_HOSTS):
        return jsonify({"error": "Неизвестная служба уведомлений"}), 400
    with _db_lock:
        conn = get_db()
        try:
            vapid_keys(conn)
            if request.method == "DELETE":
                conn.execute("DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?", (endpoint, user["id"]))
            else:
                conn.execute("INSERT OR REPLACE INTO push_subs VALUES (?, ?, ?)", (endpoint, user["id"], json.dumps(data)))
            conn.commit()
            return jsonify({"ok": True})
        finally:
            conn.close()


def _front_file(name: str, mimetype: str):
    folder = STATIC_DIR if (STATIC_DIR / name).is_file() else BASE_DIR
    return send_from_directory(str(folder), name, mimetype=mimetype)


@app.route("/sw.js")
def service_worker():
    return _front_file("sw.js", "application/javascript")


@app.route("/manifest.json")
def manifest():
    return _front_file("manifest.json", "application/manifest+json")


# ---------------- ROUTES ---------------- #

@app.route("/")
def index():
    if (STATIC_DIR / "index.html").is_file():
        return send_from_directory(str(STATIC_DIR), "index.html")
    if (BASE_DIR / "index.html").is_file():
        return send_from_directory(str(BASE_DIR), "index.html")
    abort(404)


@app.route("/static/<path:filename>")
def serve_static_asset(filename: str):
    ext = Path(filename).suffix.lower()
    if ext not in FRONTEND_ASSET_EXTENSIONS:
        abort(404)
    mimetype = "application/javascript" if ext == ".js" else None
    static_candidate = STATIC_DIR / filename
    if static_candidate.is_file():
        return send_from_directory(str(STATIC_DIR), filename, mimetype=mimetype)
    flat_name = Path(filename).name
    flat_candidate = BASE_DIR / flat_name
    if flat_candidate.is_file():
        return send_from_directory(str(BASE_DIR), flat_name, mimetype=mimetype)
    abort(404)


@app.route("/uploads/<path:filename>")
def serve_upload(filename: str):
    if secure_filename(filename) == filename and not (UPLOAD_DIR / filename).is_file():
        storage.fetch(f"files/{filename}", UPLOAD_DIR / filename)
    resp = send_from_directory(str(UPLOAD_DIR), filename)
    resp.headers["X-Content-Type-Options"] = "nosniff"
    resp.headers["Content-Security-Policy"] = "sandbox"
    return resp


def count_people() -> int:
    with _db_lock:
        conn = get_db()
        try:
            return conn.execute("SELECT COUNT(*) FROM users WHERE is_bot = 0").fetchone()[0]
        finally:
            conn.close()


@app.route("/api/health")
def health():
    return jsonify({"storage": "cloud" if storage.ENABLED else "local", "storage_error": storage.last_error, "started": _started, "users": count_people(), "status": "ok", "app": "Мур", "time": utc_now()})


@app.route("/api/auth/register", methods=["POST"])
def register():
    data = request.get_json(silent=True) or {}
    username = normalize_username(data.get("username", ""))
    display_name = (data.get("display_name") or "").strip()[:48]
    password = data.get("password") or ""

    if len(username) < 3:
        return jsonify({"error": "Юзернейм должен содержать минимум 3 латинских символа или цифры"}), 400
    if not display_name:
        display_name = username
    if len(password) < 4:
        return jsonify({"error": "Пароль должен быть не короче 4 символов"}), 400

    pw_hash, salt = hash_password(password)
    user_id = f"usr-{uuid.uuid4().hex[:12]}"
    token = secrets.token_urlsafe(32)
    now = utc_now()
    color = random.choice(AVATAR_PALETTE)

    with _db_lock:
        conn = get_db()
        try:
            if conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                return jsonify({"error": "Такой @username уже занят"}), 409

            conn.execute(
                """
                INSERT INTO users (id, username, display_name, bio, avatar_color, avatar_url, password_hash, salt, is_bot, last_seen, created_at)
                VALUES (?, ?, ?, 'На связи в мессенджере Мур 🐾', ?, '', ?, ?, 0, ?, ?)
                """,
                (user_id, username, display_name, color, pw_hash, salt, now, now),
            )
            conn.execute(
                "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
                (token, user_id, now),
            )
            provision_starter_chats(conn, user_id, display_name)
            conn.commit()
            user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return jsonify({"token": token, "user": serialize_user(user_row)}), 201
        finally:
            conn.close()


@app.route("/api/auth/login", methods=["POST"])
def login():
    data = request.get_json(silent=True) or {}
    username = normalize_username(data.get("username", ""))
    password = data.get("password") or ""

    with _db_lock:
        conn = get_db()
        try:
            user = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
            if not user or user["is_bot"] or not verify_password(password, user["password_hash"], user["salt"]):
                return jsonify({"error": "Неверный @username или пароль"}), 401
            token = secrets.token_urlsafe(32)
            now = utc_now()
            conn.execute("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)", (token, user["id"], now))
            conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (now, user["id"]))
            conn.commit()
            return jsonify({"token": token, "user": serialize_user(user)})
        finally:
            conn.close()


@app.route("/api/auth/guest", methods=["POST"])
def guest_login():
    data = request.get_json(silent=True) or {}
    display_name = (data.get("display_name") or "").strip()[:40] or f"Гость {random.randint(100, 999)}"
    suffix = uuid.uuid4().hex[:6]
    username = f"mur_{suffix}"
    pw_hash, salt = hash_password(secrets.token_hex(12))
    user_id = f"usr-{uuid.uuid4().hex[:12]}"
    token = secrets.token_urlsafe(32)
    now = utc_now()
    color = random.choice(AVATAR_PALETTE)

    with _db_lock:
        conn = get_db()
        try:
            conn.execute(
                """
                INSERT INTO users (id, username, display_name, bio, avatar_color, avatar_url, password_hash, salt, is_bot, last_seen, created_at)
                VALUES (?, ?, ?, 'Заглянул(а) помурчать 🐾', ?, '', ?, ?, 0, ?, ?)
                """,
                (user_id, username, display_name, color, pw_hash, salt, now, now),
            )
            conn.execute("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)", (token, user_id, now))
            provision_starter_chats(conn, user_id, display_name)
            conn.commit()
            user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            return jsonify({"token": token, "user": serialize_user(user_row)}), 201
        finally:
            conn.close()


@app.route("/api/auth/logout", methods=["POST"])
@require_auth
def logout(user):
    auth_header = request.headers.get("Authorization", "")
    token = auth_header[7:].strip() if auth_header.startswith("Bearer ") else ""
    if token:
        with _db_lock:
            conn = get_db()
            try:
                conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                conn.commit()
            finally:
                conn.close()
    return jsonify({"ok": True})


@app.route("/api/me", methods=["GET", "PATCH"])
@require_auth
def me(user):
    if request.method == "GET":
        return jsonify({"user": serialize_user(user)})

    data = request.get_json(silent=True) or {}
    display_name = (data.get("display_name") or user["display_name"]).strip()[:48]
    bio = (data.get("bio") if "bio" in data else user["bio"])[:160]
    avatar_color = data.get("avatar_color") or user["avatar_color"]
    avatar_url = data.get("avatar_url") if "avatar_url" in data else user["avatar_url"]
    if avatar_url and not str(avatar_url).startswith("/uploads/"):
        return jsonify({"error": "Неверная ссылка на фото"}), 400
    new_username = normalize_username(data["username"]) if "username" in data else user["username"]

    if len(new_username) < 3:
        return jsonify({"error": "Юзернейм слишком короткий"}), 400

    with _db_lock:
        conn = get_db()
        try:
            conflict = conn.execute(
                "SELECT 1 FROM users WHERE username = ? AND id != ?",
                (new_username, user["id"]),
            ).fetchone()
            if conflict:
                return jsonify({"error": "Такой @username уже занят"}), 409

            conn.execute(
                """
                UPDATE users SET display_name = ?, username = ?, bio = ?, avatar_color = ?, avatar_url = ?
                WHERE id = ?
                """,
                (display_name, new_username, bio, avatar_color, avatar_url, user["id"]),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
            return jsonify({"user": serialize_user(updated)})
        finally:
            conn.close()


def is_blocked(conn: sqlite3.Connection, chat_id: str) -> bool:
    return bool(conn.execute("SELECT 1 FROM blocks WHERE chat_id = ?", (chat_id,)).fetchone())


@app.route("/api/chats/<chat_id>/block", methods=["GET", "POST"])
@require_auth
def block_chat(user, chat_id: str):
    with _db_lock:
        conn = get_db()
        try:
            chat = conn.execute("SELECT type FROM chats WHERE id = ?", (chat_id,)).fetchone()
            if not chat or chat["type"] != "direct" or user["id"] not in get_chat_member_ids(conn, chat_id):
                return jsonify({"error": "Чат не найден"}), 404
            mine = conn.execute("SELECT 1 FROM blocks WHERE chat_id = ? AND user_id = ?", (chat_id, user["id"])).fetchone()
            if request.method == "POST":
                if mine:
                    conn.execute("DELETE FROM blocks WHERE chat_id = ? AND user_id = ?", (chat_id, user["id"]))
                else:
                    conn.execute("INSERT INTO blocks VALUES (?, ?)", (chat_id, user["id"]))
                conn.commit()
                mine = not mine
            return jsonify({"blocked": bool(mine)})
        finally:
            conn.close()


@app.route("/api/me/password", methods=["POST"])
@require_auth
def change_password(user):
    data = request.get_json(silent=True) or {}
    new = str(data.get("new") or "")
    if len(new) < 4:
        return jsonify({"error": "Пароль должен быть не короче 4 символов"}), 400
    if not verify_password(str(data.get("old") or ""), user["password_hash"], user["salt"]):
        return jsonify({"error": "Старый пароль неверный"}), 400
    pw_hash, salt = hash_password(new)
    token = request.headers.get("Authorization", "")[7:].strip()
    with _db_lock:
        conn = get_db()
        try:
            conn.execute("UPDATE users SET password_hash = ?, salt = ? WHERE id = ?", (pw_hash, salt, user["id"]))
            conn.execute("DELETE FROM sessions WHERE user_id = ? AND token != ?", (user["id"], token))
            conn.commit()
        finally:
            conn.close()
    return jsonify({"ok": True})


@app.route("/api/users/invite/<username>")
def invite_preview(username: str):
    uname = normalize_username(username)
    with _db_lock:
        conn = get_db()
        try:
            row = conn.execute("SELECT * FROM users WHERE username = ?", (uname,)).fetchone()
            if not row:
                return jsonify({"error": "Пользователь не найден"}), 404
            return jsonify({"user": serialize_user(row)})
        finally:
            conn.close()


@app.route("/api/users/search")
@require_auth
def search_users(user):
    q = (request.args.get("q") or "").strip().lower().lstrip("@")
    with _db_lock:
        conn = get_db()
        try:
            # чужие люди находятся только по точному @username
            rows = conn.execute(
                """
                SELECT * FROM users u
                WHERE u.id != ? AND (
                    ulower(u.username) = ?
                    OR (
                        (u.is_bot = 1 OR EXISTS (
                            SELECT 1 FROM chats c
                            JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
                            JOIN chat_members b ON b.chat_id = c.id AND b.user_id = u.id
                            WHERE c.type = 'direct'))
                        AND (ulower(u.username) LIKE ? OR ulower(u.display_name) LIKE ?)
                    )
                )
                ORDER BY u.is_bot ASC, u.created_at DESC LIMIT 40
                """,
                (user["id"], q, user["id"], f"%{q}%", f"%{q}%"),
            ).fetchall()
            users = [serialize_user(r) for r in rows]
            users.sort(key=lambda u: (1 if u["is_bot"] else 0, 0 if u["online"] else 1, u["display_name"].lower()))
            return jsonify({"users": users})
        finally:
            conn.close()


@app.route("/api/chats", methods=["GET", "POST"])
@require_auth
def chats_endpoint(user):
    if request.method == "GET":
        with _db_lock:
            conn = get_db()
            try:
                rows = conn.execute(
                    """
                    SELECT c.* FROM chats c
                    JOIN chat_members cm ON c.id = cm.chat_id
                    WHERE cm.user_id = ?
                    """,
                    (user["id"],),
                ).fetchall()
                chats = [serialize_chat(conn, r, user["id"]) for r in rows]
                chats.sort(
                    key=lambda c: (
                        0 if c["is_pinned"] else 1,
                        -(datetime.fromisoformat(c["last_message"]["created_at"]).timestamp())
                        if c["last_message"]
                        else -(datetime.fromisoformat(c["created_at"]).timestamp()),
                    )
                )
                return jsonify({"chats": chats})
            finally:
                conn.close()

    # Create direct chat, group, or channel
    data = request.get_json(silent=True) or {}
    chat_type = data.get("type", "group")
    now = utc_now()

    with _db_lock:
        conn = get_db()
        try:
            if chat_type == "direct":
                peer_id = data.get("peer_id")
                peer_username = normalize_username(data.get("peer_username", ""))
                if not peer_id and peer_username:
                    peer = conn.execute("SELECT * FROM users WHERE username = ?", (peer_username,)).fetchone()
                    peer_id = peer["id"] if peer else None
                else:
                    peer = conn.execute("SELECT * FROM users WHERE id = ?", (peer_id,)).fetchone() if peer_id else None

                if not peer:
                    return jsonify({"error": "Пользователь не найден"}), 404
                if peer["id"] == user["id"]:
                    return jsonify({"error": "Некорректный собеседник"}), 400
                peer_id = peer["id"]

                existing = conn.execute(
                    """
                    SELECT c.* FROM chats c
                    JOIN chat_members m1 ON c.id = m1.chat_id AND m1.user_id = ?
                    JOIN chat_members m2 ON c.id = m2.chat_id AND m2.user_id = ?
                    WHERE c.type = 'direct'
                    LIMIT 1
                    """,
                    (user["id"], peer_id),
                ).fetchone()
                if existing:
                    return jsonify({"chat": serialize_chat(conn, existing, user["id"])})

                chat_id = f"dm-{uuid.uuid4().hex[:12]}"
                conn.execute(
                    "INSERT INTO chats (id, type, title, avatar_color, owner_id, created_at) VALUES (?, 'direct', '', ?, ?, ?)",
                    (chat_id, peer["avatar_color"], user["id"], now),
                )
                conn.execute(
                    "INSERT INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, ?, 'member', ?)",
                    (chat_id, user["id"], now),
                )
                conn.execute(
                    "INSERT INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, ?, 'member', '')",
                    (chat_id, peer_id),
                )
                conn.commit()
                chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
                for uid in [user["id"], peer_id]:
                    publish_to_users([uid], "chat_created", serialize_chat(conn, chat_row, uid))
                return jsonify({"chat": serialize_chat(conn, chat_row, user["id"])}), 201

            if chat_type not in ("group", "channel"):
                return jsonify({"error": "Неверный тип чата"}), 400

            title = (data.get("title") or "").strip()[:64]
            if not title:
                return jsonify({"error": "Введите название"}), 400
            description = (data.get("description") or "").strip()[:200]
            member_ids = list(dict.fromkeys([user["id"]] + (data.get("member_ids") or [])))
            chat_id = f"{chat_type}-{uuid.uuid4().hex[:12]}"
            color = data.get("avatar_color") or random.choice(AVATAR_PALETTE)
            uname = normalize_username(data.get("username", ""))

            conn.execute(
                """
                INSERT INTO chats (id, type, title, username, description, avatar_color, owner_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (chat_id, chat_type, title, uname, description, color, user["id"], now),
            )
            for mid in member_ids:
                if conn.execute("SELECT 1 FROM users WHERE id = ?", (mid,)).fetchone():
                    role = "owner" if mid == user["id"] else "member"
                    conn.execute(
                        "INSERT OR IGNORE INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, ?, ?, ?)",
                        (chat_id, mid, role, now if mid == user["id"] else ""),
                    )

            sys_text = (
                f"{user['display_name']} создал(а) группу «{title}»"
                if chat_type == "group"
                else f"Канал «{title}» создан"
            )
            conn.execute(
                """
                INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at)
                VALUES (?, ?, ?, 'system', ?, ?, ?)
                """,
                (f"msg-{uuid.uuid4().hex[:12]}", chat_id, user["id"], sys_text, now, now),
            )
            conn.commit()
            chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
            for uid in member_ids:
                publish_to_users([uid], "chat_created", serialize_chat(conn, chat_row, uid))
            return jsonify({"chat": serialize_chat(conn, chat_row, user["id"])}), 201
        finally:
            conn.close()


@app.route("/api/chats/<chat_id>/preferences", methods=["PATCH"])
@require_auth
def update_chat_preferences(user, chat_id: str):
    data = request.get_json(silent=True) or {}
    with _db_lock:
        conn = get_db()
        try:
            mem = conn.execute(
                "SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (chat_id, user["id"]),
            ).fetchone()
            if not mem:
                return jsonify({"error": "Чат не найден"}), 404

            is_pinned = int(bool(data["is_pinned"])) if "is_pinned" in data else mem["is_pinned"]
            is_muted = int(bool(data["is_muted"])) if "is_muted" in data else mem["is_muted"]
            is_archived = int(bool(data["is_archived"])) if "is_archived" in data else mem["is_archived"]
            draft = str(data["draft"])[:1000] if "draft" in data else mem["draft"]

            conn.execute(
                """
                UPDATE chat_members SET is_pinned = ?, is_muted = ?, is_archived = ?, draft = ?
                WHERE chat_id = ? AND user_id = ?
                """,
                (is_pinned, is_muted, is_archived, draft, chat_id, user["id"]),
            )
            conn.commit()
            chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
            return jsonify({"chat": serialize_chat(conn, chat_row, user["id"])})
        finally:
            conn.close()


@app.route("/api/chats/<chat_id>/members", methods=["POST"])
@require_auth
def add_chat_member(user, chat_id: str):
    data = request.get_json(silent=True) or {}
    new_uid = data.get("user_id")
    with _db_lock:
        conn = get_db()
        try:
            chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
            if not chat_row or chat_row["type"] not in ("group", "channel"):
                return jsonify({"error": "Нельзя добавить участника в этот чат"}), 400
            me_mem = conn.execute(
                "SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (chat_id, user["id"]),
            ).fetchone()
            if not me_mem:
                return jsonify({"error": "Нет доступа"}), 403
            target = conn.execute("SELECT * FROM users WHERE id = ?", (new_uid,)).fetchone()
            if not target:
                return jsonify({"error": "Пользователь не найден"}), 404

            now = utc_now()
            conn.execute(
                "INSERT OR IGNORE INTO chat_members (chat_id, user_id, role, last_read_at) VALUES (?, ?, 'member', '')",
                (chat_id, new_uid),
            )
            mid = f"msg-{uuid.uuid4().hex[:12]}"
            conn.execute(
                """
                INSERT INTO messages (id, chat_id, sender_id, msg_type, content, created_at, updated_at)
                VALUES (?, ?, ?, 'system', ?, ?, ?)
                """,
                (mid, chat_id, user["id"], f"{user['display_name']} добавил(а) {target['display_name']}", now, now),
            )
            conn.commit()
            all_ids = get_chat_member_ids(conn, chat_id)
            msg_row = conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
            for uid in all_ids:
                publish_to_users([uid], "new_message", serialize_message(conn, msg_row, uid))
                publish_to_users([uid], "chat_updated", serialize_chat(conn, chat_row, uid))
            return jsonify({"chat": serialize_chat(conn, chat_row, user["id"])})
        finally:
            conn.close()


@app.route("/api/chats/<chat_id>", methods=["DELETE"])
@require_auth
def leave_or_delete_chat(user, chat_id: str):
    with _db_lock:
        conn = get_db()
        try:
            chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
            if not chat_row:
                return jsonify({"error": "Чат не найден"}), 404
            if chat_row["type"] == "saved":
                return jsonify({"error": "Нельзя удалить Избранное"}), 400
            conn.execute("DELETE FROM chat_members WHERE chat_id = ? AND user_id = ?", (chat_id, user["id"]))
            remaining = conn.execute("SELECT COUNT(*) AS cnt FROM chat_members WHERE chat_id = ?", (chat_id,)).fetchone()["cnt"]
            if remaining == 0:
                conn.execute("DELETE FROM chats WHERE id = ?", (chat_id,))
            conn.commit()
            return jsonify({"ok": True})
        finally:
            conn.close()


@app.get("/api/call-history")
@require_auth
def call_history(user):
    with _db_lock:
        conn = get_db()
        try:
            rows = conn.execute("""
                SELECT m.chat_id,m.content,m.created_at FROM messages m
                JOIN chat_members c ON c.chat_id=m.chat_id
                WHERE c.user_id=? AND m.is_deleted=0 AND ulower(m.content) LIKE '📞 %звонок%'
                AND m.id NOT IN (SELECT message_id FROM hidden WHERE user_id=?)
                ORDER BY m.created_at DESC LIMIT 100
            """,(user["id"],user["id"])).fetchall()
            return jsonify(calls=[dict(r) for r in rows])
        finally:
            conn.close()


@app.route("/api/chats/<chat_id>/messages", methods=["GET", "POST"])
@require_auth
def chat_messages(user, chat_id: str):
    with _db_lock:
        conn = get_db()
        try:
            mem = conn.execute(
                "SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (chat_id, user["id"]),
            ).fetchone()
            if not mem:
                return jsonify({"error": "Чат не найден"}), 404

            chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()

            if request.method == "GET":
                search_q = (request.args.get("q") or "").strip().lower()
                before = request.args.get("before")
                if before:
                    rows = conn.execute("""
                        SELECT * FROM messages WHERE chat_id=? AND is_deleted=0
                        AND id NOT IN (SELECT message_id FROM hidden WHERE user_id=?)
                        AND (created_at,id)<(SELECT created_at,id FROM messages WHERE id=? AND chat_id=?)
                        ORDER BY created_at DESC,id DESC LIMIT 60
                    """,(chat_id,user["id"],before,chat_id)).fetchall()[::-1]
                elif search_q:
                    rows = conn.execute(
                        """
                        SELECT * FROM messages
                        WHERE chat_id = ? AND is_deleted = 0 AND ulower(content) LIKE ?
                        ORDER BY created_at ASC LIMIT 200
                        """,
                        (chat_id, f"%{search_q}%"),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """
                        SELECT * FROM (
                            SELECT * FROM messages
                            WHERE chat_id = ? AND is_deleted = 0 AND id NOT IN (SELECT message_id FROM hidden WHERE user_id = ?)
                            ORDER BY created_at DESC,id DESC LIMIT 300
                        ) ORDER BY created_at ASC,id ASC
                        """,
                        (chat_id, user["id"]),
                    ).fetchall()
                return jsonify({"messages": [serialize_message(conn, r, user["id"]) for r in rows]})

            # POST new message
            if chat_row["type"] == "channel" and mem["role"] not in ("owner", "admin"):
                return jsonify({"error": "В канале писать могут только администраторы"}), 403

            if chat_row["type"] == "direct" and is_blocked(conn, chat_id):
                return jsonify({"error": "Переписка заблокирована"}), 403

            data = request.get_json(silent=True) or {}
            msg_type = data.get("msg_type", "text")
            content = (data.get("content") or "").strip()
            media_url = data.get("media_url") or ""
            media_name = data.get("media_name") or ""
            media_size = int(data.get("media_size") or 0)
            duration = float(data.get("duration") or 0)
            waveform = data.get("waveform") or []
            sticker_id = data.get("sticker_id") or ""
            reply_to_id = data.get("reply_to_id") or None
            forwarded_from = (data.get("forwarded_from") or "")[:64]

            if msg_type not in ("text", "image", "file", "voice", "sticker", "circle"):
                return jsonify({"error": "Неверный тип сообщения"}), 400
            if media_url and not str(media_url).startswith("/uploads/"):
                return jsonify({"error": "Неверная ссылка на файл"}), 400
            # 3. отвечать можно только на сообщение из этого же чата
            if reply_to_id and not conn.execute(
                "SELECT 1 FROM messages WHERE id = ? AND chat_id = ?", (reply_to_id, chat_id)
            ).fetchone():
                reply_to_id = None
            if msg_type == "text" and not content:
                return jsonify({"error": "Пустое сообщение"}), 400
            if msg_type == "sticker" and not sticker_id:
                return jsonify({"error": "Не указан стикер"}), 400

            if content == "🐾 Вам помурчали!" and conn.execute(
                """SELECT 1 FROM messages WHERE sender_id=? AND chat_id=? AND content=?
                   AND julianday(created_at)>julianday('now','-60 seconds') LIMIT 1""",
                (user["id"],chat_id,content)).fetchone():
                return jsonify({"error":"Можно мурчать раз в минуту"}),429
            client_key = (user["id"], chat_id, str(data.get("client_id") or "")[:64])
            if client_key[2] and client_key in _sent:
                old = conn.execute("SELECT * FROM messages WHERE id = ?", (_sent[client_key],)).fetchone()
                if old:
                    return jsonify({"message": serialize_message(conn, old, user["id"])})

            now = utc_now()
            mid = f"msg-{uuid.uuid4().hex[:12]}"
            conn.execute(
                """
                INSERT INTO messages (
                    id, chat_id, sender_id, msg_type, content, media_url, media_name, media_size,
                    duration, waveform, sticker_id, reply_to_id, forwarded_from, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    mid,
                    chat_id,
                    user["id"],
                    msg_type,
                    content[:4000],
                    media_url,
                    media_name,
                    media_size,
                    duration,
                    json.dumps(waveform) if waveform else "",
                    sticker_id,
                    reply_to_id,
                    forwarded_from,
                    now,
                    now,
                ),
            )
            conn.execute(
                "UPDATE chat_members SET last_read_at = ?, draft = '' WHERE chat_id = ? AND user_id = ?",
                (now, chat_id, user["id"]),
            )
            conn.commit()
            msg_row = conn.execute("SELECT * FROM messages WHERE id = ?", (mid,)).fetchone()
            all_ids = get_chat_member_ids(conn, chat_id)
            for uid in all_ids:
                publish_to_users([uid], "new_message", serialize_message(conn, msg_row, uid))

            if client_key[2]:
                _sent[client_key] = mid
                if len(_sent) > 5000:
                    _sent.pop(next(iter(_sent)))
            result_msg = serialize_message(conn, msg_row, user["id"])
            send_push(chat_id, user["id"], user["display_name"], msg_type, content)
        finally:
            conn.close()

    if chat_row["type"] in ("direct", "group"):
        schedule_bot_reply(chat_id, chat_row["type"], user["id"], content, msg_type)

    return jsonify({"message": result_msg}), 201


@app.route("/api/chats/<chat_id>/read", methods=["POST"])
@require_auth
def mark_chat_read(user, chat_id: str):
    now = utc_now()
    with _db_lock:
        conn = get_db()
        try:
            mem = conn.execute(
                "SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (chat_id, user["id"]),
            ).fetchone()
            if not mem:
                return jsonify({"error": "Чат не найден"}), 404
            conn.execute(
                "UPDATE chat_members SET last_read_at = ? WHERE chat_id = ? AND user_id = ?",
                (now, chat_id, user["id"]),
            )
            conn.commit()
            all_ids = get_chat_member_ids(conn, chat_id)
            publish_to_users(
                [uid for uid in all_ids if uid != user["id"]],
                "chat_read",
                {"chat_id": chat_id, "user_id": user["id"], "read_at": now},
            )
            return jsonify({"ok": True, "read_at": now})
        finally:
            conn.close()


@app.route("/api/chats/<chat_id>/typing", methods=["POST"])
@require_auth
def send_typing(user, chat_id: str):
    data = request.get_json(silent=True) or {}
    is_typing = bool(data.get("is_typing", True))
    with _db_lock:
        conn = get_db()
        try:
            all_ids = get_chat_member_ids(conn, chat_id)
        finally:
            conn.close()
    if user["id"] not in all_ids:
        return jsonify({"error": "Нет доступа"}), 403
    publish_to_users(
        [uid for uid in all_ids if uid != user["id"]],
        "typing",
        {
            "chat_id": chat_id,
            "user_id": user["id"],
            "display_name": user["display_name"],
            "is_typing": is_typing,
        },
    )
    return jsonify({"ok": True})


@app.route("/api/messages/<msg_id>", methods=["PATCH", "DELETE"])
@require_auth
def edit_or_delete_message(user, msg_id: str):
    with _db_lock:
        conn = get_db()
        try:
            msg = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
            if not msg or msg["is_deleted"]:
                return jsonify({"error": "Сообщение не найдено"}), 404
            mem = conn.execute(
                "SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (msg["chat_id"], user["id"]),
            ).fetchone()
            if not mem:
                return jsonify({"error": "Нет доступа"}), 403

            all_ids = get_chat_member_ids(conn, msg["chat_id"])

            if request.method == "PATCH":
                if msg["sender_id"] != user["id"]:
                    return jsonify({"error": "Можно редактировать только свои сообщения"}), 403
                data = request.get_json(silent=True) or {}
                new_content = (data.get("content") or "").strip()[:4000]
                if not new_content:
                    return jsonify({"error": "Текст не может быть пустым"}), 400
                now = utc_now()
                conn.execute(
                    "UPDATE messages SET content = ?, is_edited = 1, updated_at = ? WHERE id = ?",
                    (new_content, now, msg_id),
                )
                conn.commit()
                updated = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
                for uid in all_ids:
                    publish_to_users([uid], "message_updated", serialize_message(conn, updated, uid))
                return jsonify({"message": serialize_message(conn, updated, user["id"])})

            # DELETE
            if msg["sender_id"] != user["id"] and mem["role"] not in ("owner", "admin"):
                return jsonify({"error": "Недостаточно прав для удаления"}), 403
            now = utc_now()
            conn.execute(
                "UPDATE messages SET is_deleted = 1, content = '', updated_at = ? WHERE id = ?",
                (now, msg_id),
            )
            conn.execute(
                "UPDATE chats SET pinned_message_id = NULL WHERE id = ? AND pinned_message_id = ?",
                (msg["chat_id"], msg_id),
            )
            conn.commit()
            publish_to_users(all_ids, "message_deleted", {"id": msg_id, "chat_id": msg["chat_id"]})
            return jsonify({"ok": True})
        finally:
            conn.close()


@app.route("/api/messages/<msg_id>/react", methods=["POST"])
@require_auth
def toggle_reaction(user, msg_id: str):
    data = request.get_json(silent=True) or {}
    emoji = (data.get("emoji") or "").strip()[:12]
    if not emoji:
        return jsonify({"error": "Не указана реакция"}), 400

    with _db_lock:
        conn = get_db()
        try:
            msg = conn.execute("SELECT * FROM messages WHERE id = ? AND is_deleted = 0", (msg_id,)).fetchone()
            if not msg:
                return jsonify({"error": "Сообщение не найдено"}), 404
            mem = conn.execute(
                "SELECT 1 FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (msg["chat_id"], user["id"]),
            ).fetchone()
            if not mem:
                return jsonify({"error": "Нет доступа"}), 403

            existing = conn.execute(
                "SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
                (msg_id, user["id"], emoji),
            ).fetchone()
            if existing:
                conn.execute(
                    "DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
                    (msg_id, user["id"], emoji),
                )
            else:
                conn.execute(
                    "INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)",
                    (msg_id, user["id"], emoji, utc_now()),
                )
            conn.commit()
            updated = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
            all_ids = get_chat_member_ids(conn, msg["chat_id"])
            for uid in all_ids:
                publish_to_users([uid], "message_updated", serialize_message(conn, updated, uid))
            return jsonify({"message": serialize_message(conn, updated, user["id"])})
        finally:
            conn.close()


@app.route("/api/chats/<chat_id>/pin", methods=["POST"])
@require_auth
def pin_message(user, chat_id: str):
    data = request.get_json(silent=True) or {}
    msg_id = data.get("message_id")
    with _db_lock:
        conn = get_db()
        try:
            mem = conn.execute(
                "SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?",
                (chat_id, user["id"]),
            ).fetchone()
            if not mem:
                return jsonify({"error": "Нет доступа"}), 403
            if msg_id:
                msg = conn.execute(
                    "SELECT 1 FROM messages WHERE id = ? AND chat_id = ? AND is_deleted = 0",
                    (msg_id, chat_id),
                ).fetchone()
                if not msg:
                    return jsonify({"error": "Сообщение не найдено"}), 404
            conn.execute("UPDATE chats SET pinned_message_id = ? WHERE id = ?", (msg_id, chat_id))
            conn.commit()
            chat_row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
            all_ids = get_chat_member_ids(conn, chat_id)
            for uid in all_ids:
                publish_to_users([uid], "chat_updated", serialize_chat(conn, chat_row, uid))
            return jsonify({"chat": serialize_chat(conn, chat_row, user["id"])})
        finally:
            conn.close()


@app.route("/api/search")
@require_auth
def global_search(user):
    q = (request.args.get("q") or "").strip().lower()
    if not q:
        return jsonify({"messages": []})
    with _db_lock:
        conn = get_db()
        try:
            rows = conn.execute(
                """
                SELECT m.* FROM messages m
                JOIN chat_members cm ON m.chat_id = cm.chat_id
                WHERE cm.user_id = ? AND m.is_deleted = 0 AND ulower(m.content) LIKE ?
                ORDER BY m.created_at DESC LIMIT 40
                """,
                (user["id"], f"%{q}%"),
            ).fetchall()
            return jsonify({"messages": [serialize_message(conn, r, user["id"]) for r in rows]})
        finally:
            conn.close()


@app.route("/api/upload", methods=["POST"])
@require_auth
def upload_file(user):
    if "file" not in request.files:
        return jsonify({"error": "Файл не передан"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "Пустое имя файла"}), 400

    orig_name = f.filename
    ext = orig_name.rsplit(".", 1)[-1].lower() if "." in orig_name else "bin"
    if ext not in ALLOWED_EXTENSIONS:
        ext = "bin"

    safe_base = secure_filename(orig_name.rsplit(".", 1)[0]) or "file"
    stored_name = f"{uuid.uuid4().hex[:12]}_{safe_base[:32]}.{ext}"
    dest = UPLOAD_DIR / stored_name
    f.save(str(dest))
    size = dest.stat().st_size
    if not storage.put(f"files/{stored_name}", dest):
        return jsonify({"error": "Не удалось сохранить файл, попробуйте ещё раз"}), 502

    is_image = ext in {"png", "jpg", "jpeg", "gif", "webp"}
    is_audio = ext in {"mp3", "wav", "ogg", "webm", "m4a"}
    return jsonify(
        {
            "url": f"/uploads/{stored_name}",
            "name": orig_name[:120],
            "size": size,
            "kind": "image" if is_image else ("voice" if is_audio else "file"),
        }
    )


@app.route("/api/events")
@require_auth
def sse_events(user):
    uid = user["id"]
    q: queue.Queue = queue.Queue(maxsize=200)

    with _pubsub_lock:
        _subscribers.setdefault(uid, []).append(q)
        prev_cnt = _online_counts.get(uid, 0)
        _online_counts[uid] = prev_cnt + 1
        became_online = prev_cnt == 0

    if became_online:
        with _db_lock:
            conn = get_db()
            try:
                peers = conn.execute(
                    """
                    SELECT DISTINCT cm2.user_id FROM chat_members cm1
                    JOIN chat_members cm2 ON cm1.chat_id = cm2.chat_id
                    WHERE cm1.user_id = ? AND cm2.user_id != ?
                    """,
                    (uid, uid),
                ).fetchall()
                peer_ids = [r["user_id"] for r in peers]
            finally:
                conn.close()
        if not _seen_hidden(uid):
            publish_to_users(peer_ids, "presence", {"user_id": uid, "online": True, "last_seen": utc_now()})

    def generate():
        try:
            yield f"data: {json.dumps({'type': 'connected', 'payload': {'user_id': uid}})}\n\n"
            while True:
                try:
                    event = q.get(timeout=18)
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                except queue.Empty:
                    yield ": keepalive\n\n"
        finally:
            with _pubsub_lock:
                lst = _subscribers.get(uid, [])
                if q in lst:
                    lst.remove(q)
                cnt = max(0, _online_counts.get(uid, 1) - 1)
                _online_counts[uid] = cnt
                went_offline = cnt == 0
            if went_offline:
                now = utc_now()
                with _db_lock:
                    conn = get_db()
                    try:
                        conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (now, uid))
                        conn.commit()
                        peers = conn.execute(
                            """
                            SELECT DISTINCT cm2.user_id FROM chat_members cm1
                            JOIN chat_members cm2 ON cm1.chat_id = cm2.chat_id
                            WHERE cm1.user_id = ? AND cm2.user_id != ?
                            """,
                            (uid, uid),
                        ).fetchall()
                        peer_ids = [r["user_id"] for r in peers]
                    finally:
                        conn.close()
                if not _seen_hidden(uid):
                    publish_to_users(peer_ids, "presence", {"user_id": uid, "online": False, "last_seen": now})

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


storage.restore(DB_PATH)
init_db()
storage.start(DB_PATH)
family.setup(globals())
plus.setup(globals())
account.setup(globals())
import more_features
more_features.setup(globals())

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port, threaded=True)
