> **⚠️ Важно / Disclaimer (AS IS):** ПО предоставляется «КАК ЕСТЬ» (AS IS) без каких-либо гарантий. Авторы не несут ответственности за сбои, потерю данных или работу оборудования — все действия выполняются на ваш страх и риск. Полный текст — в окне **Disclaimer / As-Is Waiver** на вкладке «Настройки».

# dsh-local-node-llm

Локальный LLM-провайдер для DeepSeek Harness: модели `.gguf` исполняются
**внутри процесса DSH** через `node-llama-cpp` в `worker_thread`. Внешний
сервер, Ollama и localhost-эндпоинты не используются.

## Что делает плагин

- Регистрирует провайдер `local-node-llm` в `ctx.llm`: найденные `.gguf`-модели
  появляются в обычном списке моделей чата.
- Добавляет карточку «Локальные GGUF» в настройки DSH: железо и пресеты,
  каталоги, параметры загрузки и генерации, каталог моделей, поиск на
  Hugging Face.
- Содержит встроенный установщик **CUDA Runtime** для Windows x64: наборы
  CUDA 13 (`cudart64_13`, `cublas64_13`, `cublasLt64_13`), CUDA 12
  (`cudart64_12`, `cublas64_12`, `cublasLt64_12`) или оба сразу — wheel
  скачиваются с PyPI и распаковываются без pip, cmake и Visual Studio.
- Показывает вкладку **Документация** с руководством на ru / en / zh / es.
- Держит настройки в локальном `.state/settings.json` рядом с плагином.

## Быстрый старт

1. Откройте **Настройки → Локальные GGUF**.
2. Примите **Disclaimer / As-Is Waiver** — до подтверждения скачивание и запуск
   моделей заблокированы и в интерфейсе, и на сервере.
3. Укажите каталог моделей на диске данных (например `F:\models`).
4. Скачайте нужный квант через поиск на Hugging Face или положите `.gguf` файл
   в каталог вручную.
5. Нажмите **Выбрать** на карточке модели: она станет доступна в чате.

Если `nvidia-smi` видит GPU, а CUDA-бэкенд не поднимается, установите runtime
в блоке **CUDA Runtime**: для RTX 50xx и новых драйверов выбирайте CUDA 13,
для совместимости — CUDA 12.

## Сборка

```powershell
npm install
npm run build      # tsc -p tsconfig.json -> lib/
npm run typecheck  # tsc --noEmit
```

## Документация

- [docs/DETAIL.md](docs/DETAIL.md) — полное руководство (ru)
- [docs/DETAIL.en.md](docs/DETAIL.en.md) — English guide
- [docs/DETAIL.zh.md](docs/DETAIL.zh.md) — 中文指南
- [docs/DETAIL.es.md](docs/DETAIL.es.md) — guía en español
