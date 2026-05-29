# Lindy2API

OpenAI-совместимый прокси для Lindy.ai chat.

Lindy2API предоставляет минимальный OpenAI-подобный API поверх внутренних
браузерных API Lindy, чтобы такие клиенты, как OpenCode, OmniRoute, Continue,
Cline, Roo Code, OpenWebUI и LibreChat, могли использовать подписку Lindy как
провайдера.

```http
GET  /v1/models
POST /v1/chat/completions
```

## Требования

- Node.js 22 или новее.
- Действующая браузерная сессия `chat.lindy.ai`.

Зависимости npm не требуются.

## Установка

Скопируйте пример файла окружения:

```bash
cp .env.example .env
```

В Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Заполните как минимум куки:

```env
LINDY_COOKIE=lsid=...
```

Взять можно со страницы chat.lindy.ai -> F12 -> Хранилище ->  Куки -> https://chat.lindy.ai -> запись с именем lsid
Можно вставить полный заголовок `Cookie` или только значение `lsid`.


### Base URL

По умолчанию сервер доступен по адресу:

```
http://localhost:3000/v1
```

Порт можно изменить через переменную `PORT` в `.env`:

```env
PORT=3000
```


### Модели

Доступные модели выводятся после запуска скрипта, на данный момент:

```
auto
gemini_3_5_flash_no_thinking
gemini_3_1_pro
gpt5_5
claude4_7_opus
claude4_6_sonnet
claude4_5_haiku
atlascloud_deepseek_v4_flash
atlascloud_deepseek_v4_flash_max
atlascloud_deepseek_v4_pro
```

Модель по умолчанию задаётся переменной `LINDY_DEFAULT_MODEL` (значение `auto`
рекомендуется).

### Важные моменты `.env`

**`LINDY_COOKIE`** — самое главное. Это ваша браузерная сессия Lindy.
Скопируйте полный Cookie-заголовок или значение `lsid=...` из браузера после
входа на chat.lindy.ai.

**`LINDY_WORKSPACE_URL`** — слага (slug) рабочего пространства из URL Lindy.
Например, для:

```text
https://chat.lindy.ai/gregs-workspace-36/lindy/...
```

используйте:

```env
LINDY_WORKSPACE_URL=gregs-workspace-36
```

Если не указан, Lindy2API попытается определить рабочее пространство и агента
Chief of Staff автоматически.

**`LINDY_AGENT_DEFINITION_ID`** — ID агента Lindy. Опционально. Если не указан,
используется Chief of Staff.

**`LINDY2API_KEY`** — опциональный ключ доступа к прокси. Если задан, клиенты
должны передавать `Authorization: Bearer <ключ>`. Если не задан, поле API key в
клиентах может быть любым.


## Запуск

```bash
node --no-warnings src/server.js
```

Сервер выводит base URL, порт, настройки таймаутов, бэкенд состояния и
доступные модели Lindy.

Или через npm:

```bash
npm start
```

## Настройка клиентов

Для OpenCode, OmniRoute, Continue, Cline, Roo Code, OpenWebUI или любого
OpenAI-совместимого клиента:

```text
Base URL: http://localhost:3000/v1
API key: любое значение, если не задан LINDY2API_KEY
Модель: доступные ID выводятся после запуска скрипта.
```


## Статус

Проект использует недокументированные API веб-приложения Lindy. Это
экспериментальный мост, а не официальная интеграция. Lindy может изменить эти
API в любой момент.

Проверенные возможности:

- OpenAI-совместимый список моделей и чат-завершения.
- Потоковые ответы через SSE-чанки в стиле OpenAI.
- Создание задач Lindy и повторное использование сессий на клиент.
- Постоянное сопоставление сессий через SQLite.
- Поддержка `tools` / `tool_calls` через адаптер промптов для клиентов вроде
  OpenCode.
- Локальные admin-endpoints для просмотра и очистки сопоставлений сессий.

Известные ограничения:

- Вызов инструментов адаптируется через промпты, так как Lindy не поддерживает
  нативный OpenAI-вызов инструментов.
- Удаление разговора сейчас удаляет только локальное сопоставление Lindy2API,
  но не чат в Lindy.ai.
- Серверная отмена выполняющейся задачи Lindy пока не реализована.
- Синхронизация заголовков зависит от порядка запроса заголовка клиентом и
  переименования задачи Lindy.

## Как это работает

Lindy2API взаимодействует с теми же внутренними сервисами, что и
`chat.lindy.ai`:

```text
OpenAI клиент
  -> Lindy2API
    -> GraphQL createTaskFromUserMessage / sendUserMessageToSubTask
    -> SocketCluster sub-task$$<subTaskId>
    -> OpenAI-совместимый ответ
```

Прокси использует:

- `https://api.lindy.ai/graphql`
- `wss://ws.lindy.ai/socketcluster/`
- SocketCluster события в реальном времени: `streamEventText`,
  `TaskEventMessageSent`, `subTaskUpdated`


## Переменные окружения

Общие настройки:

```env
LINDY_DEFAULT_MODEL=auto
LINDY_TIME_ZONE=Australia/Sydney
LINDY_INCLUDE_SYSTEM_MESSAGES=false
LINDY_MAX_MESSAGES=20
```

Таймауты:

```env
LINDY_COMPLETION_TIMEOUT_MS=120000
LINDY_TOOL_COMPLETION_TIMEOUT_MS=900000
LINDY_COMPLETION_SETTLE_MS=1500
LINDY_STREAM_HEARTBEAT_MS=5000
```

Синхронизация заголовков:

```env
LINDY_TITLE_WAIT_MS=30000
LINDY_TITLE_POLL_MS=1000
```

Состояние:

```env
LINDY_STATE_BACKEND=sqlite
LINDY_STATE_DB_FILE=.lindy2api-state.sqlite
LINDY_STATE_FILE=.lindy2api-state.json
LINDY_MAX_CONVERSATIONS=100
```

SQLite используется по умолчанию. Если `node:sqlite` недоступен, Lindy2API
автоматически переключается на JSON-хранилище. Существующее JSON-состояние
импортируется в SQLite при первом запуске.

## Сопоставление сессий

Lindy2API хранит одну задачу Lindy на один обнаруженный клиентский разговор.
Это позволяет продолжить чат в OpenCode в том же чате Lindy после перезапуска
прокси или компьютера.

Ключи сессии определяются в следующем порядке:

- Заголовки: `X-Session-ID`, `X-OpenCode-Session-ID`, `Session_id`,
  `Session-ID`, `X-Amp-Thread-Id`, `X-Client-Request-Id`
- Поля тела: `metadata.user_id`, `metadata.session_id`,
  `metadata.conversation_id`, `metadata.thread_id`, `session_id`,
  `conversation_id`, `thread_id`
- Запасной вариант: хеш первого реального сообщения пользователя

Запасной вариант работает по принципу "best effort". Если ваш клиент может
отправлять стабильный явный ID сессии, это надёжнее.

## Admin Endpoints

Эти endpoints управляют только локальной базой сопоставлений Lindy2API.

```http
GET    /v1/lindy/conversations
DELETE /v1/lindy/conversations/{id-or-subTaskId}
DELETE /v1/lindy/conversations?all=1
```

Примеры:

```powershell
Invoke-RestMethod http://localhost:3000/v1/lindy/conversations
Invoke-RestMethod -Method Delete http://localhost:3000/v1/lindy/conversations/6a...
Invoke-RestMethod -Method Delete "http://localhost:3000/v1/lindy/conversations?all=1"
```

## Вызов инструментов (Tool Calling)

Когда клиент отправляет OpenAI `tools`, Lindy2API просит Lindy вернуть
компактный JSON-конверт:

```json
{"type":"tool_call","tool_calls":[{"name":"read","arguments":{"filePath":"..."}}]}
```

или:

```json
{"type":"final","content":"Готово."}
```

Lindy2API преобразует валидные конверты инструментов в OpenAI-совместимые
`tool_calls`. Локальный клиент, а не Lindy2API, выполняет эти инструменты.

Для дополнительных подсказок по инструментам опубликуйте
`docs/opencode-tools.md` как raw GitHub URL и установите:

```env
LINDY_TOOL_DOCS_URL=https://raw.githubusercontent.com/YOUR_NAME/lindy2api/main/docs/opencode-tools.md
```

Если Lindy возвращает текст вместо JSON, Lindy2API отправляет repair-промпт и
пытается преобразовать ответ в валидный конверт инструмента.

## Безопасность

Относитесь к материалам браузерной сессии как к секретным:

- `.env`
- `lsid` куки
- токены аутентификации WebSocket
- HAR-файлы
- идентификаторы Lindy, агентов и задач
- файлы состояния SQLite / JSON

Перед публикацией репозитория смените браузерную сессию Lindy,
использовавшуюся при разработке, и убедитесь, что HAR-файлы и файлы состояния
не попали в коммит.

`.gitignore` настроен на исключение локальных секретов, HAR-файлов, логов,
файлов состояния и папок зависимостей.

## Разработка

Проверка синтаксиса:

```bash
npm run check
```

Запуск:

```bash
npm start
```

или:

```bash
node --no-warnings src/server.js
```

## Структура проекта

```text
src/env.js             Парсинг переменных окружения
src/server.js          HTTP API и SSE-стриминг
src/lindy.js           GraphQL, WebSocket, состояние сессий
src/socketcluster.js   Минимальный SocketCluster клиент
src/openai.js          OpenAI-совместимые хелперы ответов
src/tool_adapter.js    Адаптер промптов / вызова инструментов
docs/opencode-tools.md Опциональная публичная документация инструментов
```
