# WortNetz — Linie 1 Beruf B1

Лексический граф с «туманом войны», 5-минутные контекстные забеги (3 игровых режима), босс-рейд и словарь без счётчиков «просроченных долгов» по учебнику **Linie 1 Beruf B1**.

## Что внутри
- **Глава 1 (`Neu am Arbeitsplatz`)** — все 72 слова со стр. 22 (*Lernwortschatz*), 6 биомов, 120 связей в графе, 114 заданий (*Конструктор слов*, *Контекстный снайпер*, *Поиск бага*) и 4-сценовый босс-рейд *«Первый день в SPARPUNKTE»*.
- **Дорожная карта кампании** (`data/campaign.json`) на все 8 глав учебника.
- **Local-First PWA** (`index.html`, `manifest.webmanifest`, `sw.js`, `src/`): работает офлайн, сохраняет прогресс в IndexedDB с фолбэком на `localStorage`, поддерживает светлую/тёмную тему, Web Audio и немецкий TTS.

## Команды
```bash
# Валидация пака главы (связность графа, покрытие слов, чистота от PDF-ударений)
npm run validate

# Юнит-тесты движка подбора и мягкого затухания
npm test

# Сборка автономного однофайлового HTML (dist/wortnetz_kapitel_1.html)
npm run build:artifact
```

## Извлечение следующих глав из PDF
```bash
uv run --with pymupdf python3 scripts/extract_kapitel.py 2 /path/to/kursbuch.pdf
```
