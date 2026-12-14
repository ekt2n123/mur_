# Мур

## Запуск на компьютере
    pip install -r requirements.txt
    python app.py
Откройте http://localhost:5000

## Render
New → Web Service → ваш репозиторий.
Build: `pip install -r requirements.txt`
Start: `gunicorn app:app --workers 1 --threads 100 --timeout 0`
Воркер должен быть один: события реального времени хранятся в памяти процесса.

**Важно:** на бесплатном тарифе диск не сохраняется — после перезапуска или нового деплоя
аккаунты, переписка и файлы пропадают. Для постоянного хранения нужен Persistent Disk (платно),
а пути задаются переменными MUR_DB_PATH и MUR_UPLOAD_DIR.
