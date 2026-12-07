/**
 * Клиентская половина `dsh-local-node-llm`.
 *
 * Файл собирается как обычный скрипт: статических импортов нет, React берётся
 * из загрузчика модулей DSH, поэтому бандлер не требуется.
 *
 * Вся математика «поместится ли модель» живёт на сервере (`src/gguf.ts`) и
 * приходит готовой: клиент только рисует цифры, чтобы бейдж в карточке, панель
 * статуса и модальное окно никогда не расходились.
 *
 * Тексты лежат в `DICT` (ru / en / zh / es). Язык берётся из сервиса
 * `ctx.locale` (язык интерфейса DSH) и может быть переопределён в шапке.
 */
declare const window: any
declare const document: any

window.__ModuleLoader__.load({
  id: 'dsh-local-gguf',
  factory(require: any) {
    const React = require('react') as any
    const h = React.createElement

    const API = 'api/local-node-llm'
    const NS = 'local-node-llm'
    const MiB = 1024 * 1024
    const GiB = 1024 * MiB

    /* ------------------------------------------------------------ словари */

    const DICT: any = {
      ru: {
        'app.title': 'Локальные GGUF-модели',
        'nav.title': 'Локальные GGUF',
        'app.subtitle': 'Модели .gguf исполняются внутри процесса DSH через node-llama-cpp в worker_thread. Внешний сервер, Ollama и localhost-эндпоинты не используются. Провайдер в списке моделей: {provider}.',
        'common.loading': 'Загрузка настроек…',
        'common.yes': 'да',
        'common.no': 'нет',
        'common.hide': 'Скрыть',
        'common.cancel': 'Отмена',
        'common.close': 'Закрыть',
        'common.refresh': 'Обновить',
        'lang.label': 'Язык',
        'lang.auto': 'Авто (язык DSH)',
        'section.hardware': '1. Железо, режим вычислений и ресурсы',
        'section.dirs': '2. Каталоги',
        'section.params': '3. Параметры загрузки и генерации',
        'section.catalog': '4. Каталог моделей',
        'section.search': '5. Поиск моделей на Hugging Face',
        'section.installed': '6. Установленные модели ({count})',
        'field.computeMode': 'Режим вычислений',
        'field.preset': 'Пресет',
        'field.profile': 'Профиль',
        'field.quant': 'Квант',
        'field.modelsDir': 'Каталог моделей',
        'field.cacheDir': 'Каталог кеша',
        'field.context': 'Контекст, токенов',
        'field.gpuLayers': 'GPU-слои',
        'field.kvCache': 'KV-кеш',
        'field.vramReserve': 'Резерв VRAM, МБ',
        'field.vramReserve.hint': 'Столько VRAM оценщик оставляет ОС и другим приложениям.',
        'field.threads': 'Потоки CPU',
        'field.threads.hint': '0 — автоопределение',
        'field.temperature': 'Температура',
        'field.maxTokens': 'Максимум токенов',
        'field.repeatPenalty': 'Штраф за повторы',
        'field.repeatPenalty.hint': '1 — выключен; 1.12 борется с зацикливанием. Учитываются последние 64 токена.',
        'btn.detect': 'Определить железо',
        'btn.detecting': 'Определение…',
        'btn.browse': 'Обзор…',
        'btn.up': '↑ Вверх',
        'btn.pickFolder': 'Выбрать папку',
        'btn.download': 'Скачать',
        'btn.downloading': 'Загрузка {percent}%',
        'btn.select': 'Выбрать',
        'btn.selected': 'Выбрана',
        'btn.delete': 'Удалить',
        'btn.deleting': 'Удаляю…',
        'btn.rescan': 'Пересканировать',
        'btn.rescanning': 'Сканирование…',
        'btn.search': 'Найти',
        'btn.searching': 'Ищу…',
        'btn.autoFit': 'Подобрать авто-режим',
        'btn.planning': 'Подбираю…',
        'btn.forceDownload': 'Всё равно скачать',
        'btn.forceSelect': 'Всё равно выбрать',
        'preset.potato.label': 'Картошка (CPU)',
        'preset.potato.summary': 'Без GPU или ≤ 4 ГБ VRAM: CPU-инференс, короткий контекст, квант Q4_K_M.',
        'preset.vram8.label': '8 ГБ VRAM (RTX 5060 и подобные)',
        'preset.vram8.summary': 'Полное выгружение слоёв на GPU, flash attention, контекст 32k, резерв 1536 МБ VRAM.',
        'preset.vram12.label': '12+ ГБ VRAM',
        'preset.vram12.summary': 'Контекст 64k, кванты Q4_K_M / Q6_K, flash attention, резерв 1024 МБ VRAM.',
        'mode.auto.label': 'Auto',
        'mode.auto.hint': 'node-llama-cpp сам выбирает лучший доступный бэкенд (CUDA → Vulkan → CPU).',
        'mode.cuda.label': 'GPU (CUDA)',
        'mode.cuda.hint': 'CUDA первым. Если prebuilt-пакет @node-llama-cpp/win-x64-cuda несовместим, сборка не запускается (build: never), а движок сразу пробует Vulkan и только потом CPU.',
        'mode.vulkan.label': 'GPU (Vulkan)',
        'mode.vulkan.hint': 'Только Vulkan-бэкенд. Работает на NVIDIA, AMD и Intel, но обычно медленнее CUDA.',
        'mode.hybrid.label': 'Hybrid (GPU + CPU)',
        'mode.hybrid.hint': 'Часть слоёв на GPU, часть в RAM: спасает модели, которым не хватает VRAM.',
        'mode.cpu.label': 'Только CPU',
        'mode.cpu.hint': 'GPU не используется вообще. Модель целиком в RAM.',
        'status.ok': 'Подходит (ОК)',
        'status.tight': 'Влезет впритык / Hybrid GPU+RAM',
        'status.no': 'Не помещается',
        'est.noData': 'Расчёт ресурсов недоступен: нет данных о железе. Нажмите «Определить железо».',
        'est.meta': 'контекст {context} · KV-кеш {kv} · слоёв на GPU {layers}/{total}',
        'est.parts': 'Веса {weights} · KV-кеш {kv} · оверхед {overhead}',
        'est.vram': 'VRAM {need} / {avail} ГБ',
        'est.ram': 'RAM {need} / {avail} ГБ',
        'est.left': 'Останется: VRAM {vram} · RAM {ram}. Свободно сейчас: VRAM {freeVram} (резерв {reserve}), RAM {freeRam}.',
        'est.approximate': 'Архитектура модели неизвестна — KV-кеш посчитан по средним значениям, цифры приблизительные.',
        'est.kvDowngraded': 'KV-кеш считается как f16: квантование q8_0 работает только с включённым flash attention.',
        'est.reason.vram': 'VRAM: нужно {need}, доступно {avail} (свободно {free} минус резерв {reserve})',
        'est.reason.vramShort': 'VRAM: нужно {need}, доступно {avail}',
        'est.reason.ram': 'RAM: нужно {need}, доступно {avail}',
        'est.reason.tight': 'Запас меньше 10% по VRAM или 15% по RAM — возможны подгрузки и просадки скорости.',
        'modal.title': 'Модель не помещается',
        'modal.body': '{label}{quant} при контексте {context} не влезает в свободные ресурсы.',
        'modal.needVram': 'Нужно VRAM: {need} ГБ · доступно: {avail} ГБ',
        'modal.needRam': 'Нужно RAM: {need} ГБ · доступно: {avail} ГБ',
        'modal.parts': 'Веса {weights} + KV-кеш {kv} + оверхед {overhead}',
        'modal.planTitle': 'Предлагаемый авто-режим',
        'modal.planSummary': 'Итог: {quant} · контекст {context} · режим {mode} → VRAM {vram} ГБ, RAM {ram} ГБ',
        'plan.context': 'Контекст уменьшен: {from} → {to}',
        'plan.quant': 'Квант облегчён: {from} → {to}',
        'plan.mode.cpu': 'Включён режим «Только CPU» — вся модель в RAM',
        'plan.mode.hybrid': 'Включён Hybrid (GPU + CPU): часть слоёв остаётся в RAM',
        'plan.mode.other': 'Режим вычислений: {mode}',
        'plan.none': 'Текущая конфигурация уже помещается',
        'notice.auto': 'Авто-режим: {changes} → {quant}, контекст {context}, режим {mode}. VRAM {vram} ГБ, RAM {ram} ГБ.',
        'hw.notDetected': 'Железо ещё не определялось. Нажмите «Определить железо».',
        'hw.gpu': 'GPU',
        'hw.gpuNotFound': 'не найдено (только CPU)',
        'hw.backend': 'бэкенд: {active} · сборка: {build} · ускорение: {accelerated}',
        'hw.gpuFoundNoBackend': 'Видеокарта найдена через nvidia-smi, но GPU-бэкенд не поднялся: установите пакет @node-llama-cpp/win-x64-cuda или включите Vulkan.',
        'hw.vram': 'VRAM',
        'hw.totalFree': '{total} ГБ всего · {free} ГБ свободно',
        'hw.used': 'занято {used} ГБ',
        'hw.ram': 'RAM',
        'hw.osSees': 'ОС видит {total} ГБ',
        'hw.cpu': 'CPU',
        'hw.cpuCores': '{cores} ядер · {threads} потоков',
        'hw.cpuThreads': '{threads} потоков',
        'hw.cpuInference': 'потоков для инференса: {threads}',
        'hw.backends': 'Доступные бэкенды',
        'hw.noBackends': 'пакеты @node-llama-cpp/* не найдены',
        'hw.python': 'Python для вычислений',
        'hw.pythonFound': '{version} ({command}) · torch: {torch}',
        'hw.pythonTorch': '{version} · CUDA доступна',
        'hw.pythonNoTorch': 'нет',
        'hw.pythonCuda': ' · CUDA доступна',
        'hw.pythonNoCuda': ' · CUDA недоступна',
        'hw.pythonMissing': 'Python не найден в PATH — вычисления только через встроенные средства',
        'hw.gpuProcesses': 'Занимают GPU сейчас',
        'hw.noGpuProcesses': 'активных CUDA-процессов нет',
        'hw.nvidiaMissing': 'nvidia-smi недоступен',
        'hw.ramProcesses': 'Больше всего RAM',
        'hw.noProcesses': 'список процессов недоступен',
        'hw.devices': 'Устройства (nvidia-smi)',
        'hw.deviceLine': '{name} · свободно {free} из {total} ГБ',
        'hw.memoryLoaded': 'В памяти: {model} (занято ~{used} VRAM)',
        'hw.memoryNone': 'В памяти: нет активной модели (VRAM чиста)',
        'hw.memoryUnknown': 'В памяти: состояние неизвестно — движок ещё не запускался',
        'btn.unload': 'Выгрузить модель из VRAM',
        'btn.unloading': 'Выгружаю…',
        'notice.unloaded': 'Модель выгружена из памяти: VRAM и файл свободны. Следующая генерация загрузит её заново.',
        'notice.unloadIdle': 'Активной модели не было — память уже свободна.',
        'search.placeholder': 'Search models on HF — например qwen3 coder gguf',
        'search.empty': 'По запросу «{query}» ничего не найдено.',
        'search.empty.filtered': 'По запросу «{query}» в диапазоне {range} ничего не найдено. Нажмите «Все» или расширьте диапазон.',
        'search.summary': 'Найдено репозиториев с GGUF: {count}. Размеры взяты из ?blobs=true, mmproj и MTP-файлы отфильтрованы.',
        'search.stats': '{downloads} загрузок · {likes} ♥',
        'search.params': 'Параметры',
        'search.params.all': 'Все',
        'search.params.small': 'До 2B',
        'search.params.mid': '2B–5B',
        'search.params.midHint': 'Оптимально для 8 ГБ',
        'search.params.large': '6B–9B',
        'search.params.min': 'Мин., B',
        'search.params.max': 'Макс., B',
        'search.params.range': '{min}–{max}B',
        'search.params.upTo': 'до {max}B',
        'search.params.from': 'от {min}B',
        'search.sort': 'Сортировка',
        'search.sort.trending': 'Trending',
        'search.sort.downloads': 'Downloads',
        'search.filters.note': 'В запрос уходит filter=gguf: только GGUF-репозитории, без safetensors. Диапазон проверяется по num_parameters и по полю gguf.total из ответа API.',
        'models.none': 'Файлы .gguf не найдены. Скачайте модель выше или положите файл в каталог моделей.',
        'models.into': 'Скачивание идёт напрямую в каталог моделей: {dir}',
        'models.selected': 'Выбранная модель: {name}',
        'models.notSelected': 'Модель не выбрана. Выберите установленную модель в разделе 6 — здесь появится расчёт «поместится ли она».',
        'delete.title': 'Удалить модель?',
        'delete.body': 'Файл модели будет удалён с диска без возможности восстановления.',
        'delete.file': 'Файл: {file}',
        'delete.free': 'Освободится на диске: {size}',
        'delete.folder': 'Пустая папка тоже будет удалена: {dir}',
        'delete.selected': 'Эта модель выбрана для чата — выбор будет сброшен.',
        'delete.loaded': 'Если модель сейчас загружена, она сначала будет выгружена из памяти: VRAM освободится, файл разблокируется.',
        'delete.warn': 'Удаление необратимо: модель придётся скачивать заново.',
        'delete.confirm': 'Удалить файл',
        'delete.done': 'Модель удалена. Освобождено {size}.',
        'download.progress': '{received} из {total} ({percent}%)',
        'download.done': 'Готово',
        'download.cancelled': 'Отменено',
        'download.error': 'Ошибка: {error}',
        'dirs.envNote': 'HF_HOME, HUGGINGFACE_HUB_CACHE и LLAMA_CPP_CACHE_DIR выставляются внутрь каталога кеша: {dir}',
        'picker.reading': 'Чтение каталога…',
        'picker.noDirs': 'Подкаталогов нет',
        'picker.gguf': 'Файлов .gguf в этой папке: {count}',
        'checkbox.flash': 'Flash attention (меньше VRAM на KV-кеш и вычислительный буфер)',
        'checkbox.python': 'Добавлять в системный промпт подсказку «использовать Python в терминале для точных вычислений»',
        'checkbox.langLock': 'Отвечать строго на языке пользователя (без посторонних иероглифов)',
        'kv.q8': 'q8_0 (экономнее)',
        'kv.f16': 'f16 (точнее)',
        'gpuLayers.auto': 'auto',
        'gpuLayers.cpu': '0 (CPU)',
        'gpuLayers.all': 'все',
        'cuda.title': 'CUDA Runtime (12 / 13)',
        'cuda.subtitle': 'Встроенный установщик CUDA Runtime для Windows x64: выберите набор DLL — CUDA 13 (cudart64_13, cublas64_13, cublasLt64_13), CUDA 12 (cudart64_12, cublas64_12, cublasLt64_12) или оба. Wheel скачиваются с PyPI и распаковываются без pip, cmake и Visual Studio.',
        'cuda.status.label': 'Статус',
        'cuda.status.installed': 'установлен',
        'cuda.status.found': 'найден в папке',
        'cuda.status.partial': 'неполный набор DLL',
        'cuda.status.missing': 'не найден — используется Vulkan или CPU',
        'cuda.dlls': 'DLL: {present} из {total}',
        'cuda.missing': 'нет: {list}',
        'cuda.engineCuda': 'движок уже работает через CUDA',
        'cuda.gpuNoCuda': 'nvidia-smi видит GPU, но CUDA-бэкенд не поднялся — установите runtime ниже.',
        'cuda.mode.label': 'Размещение',
        'cuda.mode.plugin': 'В папку плагина (приоритет)',
        'cuda.mode.custom': 'Своя папка',
        'cuda.mode.plugin.hint': 'Изолированно: DLL видны только внутри DSH через process.env.PATH, системный PATH не меняется.',
        'cuda.mode.custom.hint': 'Любая папка на диске. При желании допишем её в пользовательский PATH Windows.',
        'cuda.dir': 'Папка CUDA',
        'cuda.free': 'Свободно на {drive}: {free}',
        'cuda.freeTight': 'Свободно на {drive}: {free} — нужно минимум {need}.',
        'cuda.freeSystemWarn': 'Диск C: и меньше 3 ГБ свободно: лучше выбрать F: или другой не-C-диск.',
        'cuda.download': 'Скачать CUDA 12 (~770 МБ)',
        'cuda.download.cuda13': 'Скачать CUDA 13 (~770 МБ)',
        'cuda.download.cuda12': 'Скачать CUDA 12 (~770 МБ)',
        'cuda.download.both': 'Скачать CUDA 12 + 13 (~1.5 ГБ)',
        'cuda.downloading': 'Загрузка {percent}%',
        'cuda.cancel': 'Отменить установку',
        'cuda.stage.resolve': 'Определяю пакеты на PyPI…',
        'cuda.stage.download': 'Скачивание {file} · {received} из {total}',
        'cuda.stage.extract': 'Распаковка DLL из wheel…',
        'cuda.stage.apply': 'Обновляю PATH и сбрасываю кэш движка…',
        'cuda.stage.detect': 'Повторно определяю GPU…',
        'cuda.done': 'CUDA Runtime установлен, статус GPU обновлён.',
        'cuda.cancelled': 'Установка отменена.',
        'cuda.error': 'Ошибка установки: {error}',
        'cuda.err.noSpace': 'Недостаточно места на {drive}: свободно {free}, нужно {need}. Выберите другой диск — лучше F: или любой не-C.',
        'cuda.err.systemDrive': 'Диск C: и меньше 3 ГБ свободно — установка может не удаться. Лучше выбрать F: или другой не-C-диск.',
        'cuda.err.busy': 'Установка CUDA уже идёт.',
        'cuda.scan': 'Найти существующие DLL',
        'cuda.scanning': 'Ищу DLL…',
        'cuda.scan.empty': 'Готовые DLL CUDA 12/13 (cudart64_*, cublas64_*, cublasLt64_*) не найдены. Укажите папку вручную.',
        'cuda.scan.found': 'Найдено папок с DLL: {count}',
        'cuda.scan.use': 'Использовать',
        'cuda.scan.active': 'активна',
        'cuda.scan.partial': 'неполный набор',
        'cuda.addUserPath': 'Добавить в пользовательский PATH Windows',
        'cuda.addUserPath.hint': 'Только для своей папки: [Environment]::SetEnvironmentVariable("Path", …, "User").',
        'cuda.set.label': 'Набор DLL для скачивания',
        'cuda.set.cuda13': 'CUDA 13 — RTX 50xx и новые драйверы',
        'cuda.set.cuda12': 'CUDA 12 — совместимость и запасной вариант',
        'cuda.set.both': 'CUDA 12 + 13 — оба набора (6 DLL)',
        'cuda.set.hint': 'CUDA 13 — основной быстрый движок под RTX 50xx и свежие драйверы; CUDA 12 — совместимость и fallback. «Оба» скачивают все шесть DLL: ~1.6 ГБ на набор, ~3.2 ГБ на оба.',
        'cuda.sets.label': 'Готовность наборов',
        'cuda.set.status': '{label}: {present}/{total}',
        'cuda.set.short13': 'CUDA 13',
        'cuda.set.short12': 'CUDA 12',
        'tabs.settings': 'Настройки',
        'tabs.docs': 'Документация',
        'docs.title': 'Руководство пользователя',
        'docs.subtitle': 'Пресеты, параметры KV-кеша, управление VRAM и поиск моделей — краткая выжимка из docs/DETAIL.md.',
        'docs.loading': 'Загружаю документацию…',
        'docs.reload': 'Обновить документ',
        'docs.error': 'Не удалось прочитать документацию: {error}',
        'docs.empty': 'Файл документации пуст.',
        'docs.source': 'Источник: {path}',
        'asis.strong': '⚠️ Важно / Disclaimer (AS IS):',
        'asis.short':
          'ПО предоставляется «КАК ЕСТЬ» (AS IS) без каких-либо гарантий. Авторы не несут ответственности за сбои, потерю данных или работу оборудования — все действия выполняются на ваш страх и риск.',
        'asis.more': 'Полное окно Waiver →',
        'asis.title': 'Открыть Disclaimer / As-Is Waiver',
        'disclaimer.title': 'Disclaimer / As-Is Waiver',
        'disclaimer.subtitle': 'Отказ от ответственности и подтверждение условий использования. Редакция {version}.',
        'disclaimer.body':
          'Данное программное обеспечение предоставляется по принципу "КАК ЕСТЬ" (AS IS), без каких-либо гарантий, явных или подразумеваемых. Разработчики и авторы ни при каких обстоятельствах не несут ответственности за любые прямые, косвенные, побочные, случайные или штрафные убытки (включая, но не ограничиваясь: потерю данных, сбои аппаратного обеспечения, перегрев компонентов, нестабильность системы или прерывание бизнес-процессов), возникающие в результате использования, установки или некорректной работы данного расширения, управления весами моделей или взаимодействия с подсистемами CUDA/Vulkan.\n\nВсе операции по распределению памяти, выгрузке контекста и работе с низкоуровневыми драйверами осуществляются на страх и риск пользователя (at your own risk). Мы провели внутреннее тестирование, в ходе которого деструктивных воздействий зафиксировано не было, тем не менее, вы принимаете на себя полную ответственность за любые возможные последствия.',
        'disclaimer.version': 'Редакция документа: {version}',
        'disclaimer.accept': 'Принять / Accept',
        'disclaimer.accepting': 'Принимаю…',
        'disclaimer.later': 'Позже',
        'disclaimer.gate': 'Скачивание и запуск моделей заблокированы: примите Disclaimer / As-Is Waiver.',
        'disclaimer.open': 'Прочитать и принять',
        'disclaimer.accepted': 'Условия приняты',
        'disclaimer.acceptedNotice': 'Disclaimer / As-Is Waiver принят. Скачивание и запуск моделей разблокированы.',
        'mm.title': 'Мультимодальность',
        'mm.subtitle': 'Локальный llama-server с проектором mmproj: изображения обрабатываются на вашем железе, без облачных сервисов',
        'mm.enabled': 'Мультимодальность',
        'mm.enabled.hint': 'Выключено — модели идут текстовым путём, проекторы не ищутся.',
        'mm.enabled.on': 'Включить Vision',
        'mm.resourceMode': 'Расчёт ресурсов',
        'mm.resourceMode.hint': 'Авто урезает контекст до безопасного, если VRAM или RAM не хватает.',
        'mm.resourceMode.auto': 'Авто (рекомендованный контекст)',
        'mm.resourceMode.manual': 'Ручной (как в настройках)',
        'mm.engine.build': 'Сборка движка',
        'mm.engine.build.hint': 'Какой llama-server скачивать из релизов llama.cpp.',
        'mm.engine.build.auto': 'Авто (по платформе и CUDA)',
        'mm.engine.build.cuda13': 'CUDA 13 — RTX 50xx',
        'mm.engine.build.cuda12': 'CUDA 12 — совместимость',
        'mm.engine.build.vulkan': 'Vulkan — NVIDIA / AMD / Intel',
        'mm.engine.build.cpu': 'CPU — без GPU',
        'mm.imagesMax': 'Изображений в запросе',
        'mm.imagesMax.hint': 'Сколько изображений резервировать в контексте на один запрос.',
        'mm.mmprojOnGpu': 'Проектор на GPU',
        'mm.mmprojOnGpu.hint': 'Выключите, если проектор не влезает в VRAM: он останется в RAM.',
        'mm.mmprojOnGpu.on': 'Держать проектор в VRAM',
        'mm.section.engine': 'Движок llama-server',
        'mm.section.projector': 'Проектор (mmproj)',
        'mm.section.resources': 'Ресурсы мультимодального запроса',
        'mm.engine.status.installed': 'Движок установлен',
        'mm.engine.status.missing': 'Движок не установлен',
        'mm.engine.status.installing': 'Устанавливается',
        'mm.engine.status.error': 'Ошибка установки',
        'mm.engine.status.cancelled': 'Установка отменена',
        'mm.engine.platform': 'Платформа: {platform}',
        'mm.engine.installedAt': 'Установлен: {variant} · архив {size}',
        'mm.engine.selected': 'Выбранная сборка: {variant}',
        'mm.engine.cudaDlls': 'Рядом с движком найдено DLL CUDA: {count}',
        'mm.engine.installing': 'Загрузка {percent}%',
        'mm.engine.install': 'Установить движок',
        'mm.engine.cancel': 'Отменить',
        'mm.engine.remove': 'Удалить',
        'mm.engine.removing': 'Удаляю…',
        'mm.engine.done': 'llama-server установлен.',
        'mm.engine.cancelled': 'Установка отменена.',
        'mm.engine.error': 'Ошибка установки: {error}',
        'mm.engine.stage.resolve': 'Определяю релиз llama.cpp…',
        'mm.engine.stage.download': 'Скачивание {file} · {received} из {total}',
        'mm.engine.stage.extract': 'Распаковка архива…',
        'mm.engine.stage.done': 'Готово',
        'mm.engine.removed': 'Движок удалён, место на диске освобождено.',
        'mm.engine.err.start': 'Не удалось запустить установку движка.',
        'mm.engine.err.cancel': 'Установка не идёт.',
        'mm.engine.err.remove': 'Не удалось удалить движок.',
        'mm.proj.found': 'Проектор найден',
        'mm.proj.none': 'Проектор не выбран',
        'mm.proj.meta': 'Размер {size} · {mode}',
        'mm.proj.manual': 'выбран вручную',
        'mm.proj.auto': 'найден автоматически',
        'mm.proj.hint': 'Файл mmproj-*.gguf рядом с моделью не найден: выберите его вручную или скачайте из репозитория.',
        'mm.proj.path': 'Путь к проектору',
        'mm.proj.path.hint': 'Полный путь к файлу mmproj-*.gguf. Пустое поле — автопоиск рядом с моделью.',
        'mm.proj.path.placeholder': 'Например, F:\\models\\gemma-4\\mmproj-F16.gguf',
        'mm.proj.check': 'Проверить',
        'mm.proj.checking': 'Проверяю…',
        'mm.proj.pick': 'Выбрать файл…',
        'mm.proj.pickFile': 'Выбрать этот файл',
        'mm.proj.choose': 'Выбрать',
        'mm.proj.reset': 'Сбросить',
        'mm.proj.checked': 'Проектор прочитан: {name} · {size}',
        'mm.proj.checkFailed': 'Проверка не удалась: {error}',
        'mm.proj.scan': 'Найти проекторы',
        'mm.proj.scanning': 'Ищу проекторы…',
        'mm.proj.candidates': 'Кандидаты: {count}',
        'mm.proj.noCandidates': 'Файлы mmproj-*.gguf рядом с моделью не найдены.',
        'mm.proj.compatible': 'совместим',
        'mm.proj.incompatible': 'не совместим',
        'mm.proj.score': 'совпадение {score}%',
        'mm.proj.selectedNotice': 'Проектор сохранён для этой модели.',
        'mm.proj.resetNotice': 'Ручной выбор проектора сброшен: снова работает автопоиск.',
        'mm.proj.noModel': 'Выберите модель, чтобы настроить проектор.',
        'mm.proj.download': 'Скачать проектор',
        'mm.proj.downloadNotice': 'Загрузка проектора начата: {file}',
        'mm.res.vram': 'VRAM {need} / {avail} ГБ',
        'mm.res.ram': 'RAM {need} / {avail} ГБ',
        'mm.res.parts': 'KV-кеш {kv} · проектор {proj} · буферы MTDA {media}',
        'mm.res.projSplit': 'Проектор: VRAM {vram} · RAM {ram}',
        'mm.res.mediaTokens': 'Медиа-токены: изображения {visual}',
        'mm.res.context': 'Контекст: занято {total} из {capacity} токенов',
        'mm.res.contextParts': 'system {system} · история {history} · текущий {current} · медиа {media} · ответ {reserved}',
        'mm.res.contextSizes': 'Запрошено {requested} · фактически {actual} · рекомендовано {recommended}',
        'mm.res.oom': 'Расчёт не помещает запрос в доступную память: возможен OOM при загрузке.',
        'mm.res.approximate': 'Архитектура модели неизвестна — часть цифр приблизительная.',
        'mm.res.applyRecommended': 'Применить рекомендованный контекст',
        'mm.res.applied': 'Контекст обновлён: {value} токенов.',
        'mm.res.load': 'Проверить загрузку',
        'mm.res.loading': 'Загружаю…',
        'mm.res.unload': 'Выгрузить',
        'mm.res.unloading': 'Выгружаю…',
        'mm.res.none': 'Расчёт ресурсов появится после выбора модели.',
        'mm.res.loaded': 'Модель загружена: {mode}, контекст {context}.',
        'mm.res.textMode': 'текстовый режим',
        'mm.res.serverMode': 'мультимодальный сервер',
        'mm.res.unloaded': 'llama-server остановлен, память освобождена.',
        'mm.server.title': 'Измерено сервером',
        'mm.server.running': 'Запущен: pid {pid} · порт {port}',
        'mm.server.variant': 'Сборка: {variant}',
        'mm.server.layers': 'Слои на GPU: {offloaded}/{total}',
        'mm.server.buffers': 'Буферы, МиБ: веса {model} · KV {kv} · compute {compute} · MTMD {media} · host {host}',
        'mm.server.vram': 'Занято VRAM по логам: {size}',
        'mm.server.stopped': 'Сервер не запущен: показаны только оценки.',
        'mm.vision.ready': 'Vision: готово',
        'mm.vision.projector': 'Vision: проектор найден',
        'mm.vision.missing': 'Vision: нет проектора',
        'mm.vision.mismatch': 'Vision: проектор несовместим',
        'mm.vision.unsupported': 'Vision: не поддерживается',
        'mm.vision.disabled': 'Vision: выключено',
        'mm.vision.noEngine': 'Vision: нет движка',
        'mm.vision.unknown': 'Vision: не проверено',
        'mm.audio.unsupported': 'Аудио не поддерживается',
        'mm.badge.vision': 'Vision',
        'mm.status.available': 'проектор подходит',
        'mm.status.missing': 'проектор не найден',
        'mm.status.mismatch': 'проектор несовместим',
        'mm.status.unsupported': 'модальность не поддерживается',
        'mm.status.disabled': 'мультимодальность выключена',
        'mm.pick.empty': 'В этой папке нет файлов .gguf.',
        'mm.res.limitsUnknown.short': 'Железо не определено',
        'mm.res.limitsUnknown': 'Определите железо, чтобы рассчитать VRAM/RAM: сейчас показан худший CPU-случай, а не ваша видеокарта.',
        'mm.res.insufficient': 'Недостаточно памяти',
        'mm.res.insufficient.hint': 'Даже минимальный контекст не помещается. Уменьшите квант, число GPU-слоёв или перенесите проектор в RAM (снимите «Проектор на GPU»).',
        'mm.server.measured': 'Занято VRAM: {used} из {total} · свободно {free}',
        'mm.server.mmproj': 'Проектор в VRAM: {size}',
        'mm.memory.engine': 'Движок: llama-server ({variant})',
        'footer': 'Плагин: {pkg} · настройки: {file}',
      },
      en: {
        'app.title': 'Local GGUF models',
        'nav.title': 'Local GGUF',
        'app.subtitle': 'GGUF models run inside the DSH process through node-llama-cpp in a worker thread. No external server, no Ollama, no localhost endpoints. Provider id in the model list: {provider}.',
        'common.loading': 'Loading settings…',
        'common.yes': 'yes',
        'common.no': 'no',
        'common.hide': 'Hide',
        'common.cancel': 'Cancel',
        'common.close': 'Close',
        'common.refresh': 'Refresh',
        'lang.label': 'Language',
        'lang.auto': 'Auto (DSH language)',
        'section.hardware': '1. Hardware, compute mode and resources',
        'section.dirs': '2. Directories',
        'section.params': '3. Loading and generation',
        'section.catalog': '4. Model catalog',
        'section.search': '5. Search models on Hugging Face',
        'section.installed': '6. Installed models ({count})',
        'field.computeMode': 'Compute mode',
        'field.preset': 'Preset',
        'field.profile': 'Profile',
        'field.quant': 'Quant',
        'field.modelsDir': 'Models directory',
        'field.cacheDir': 'Cache directory',
        'field.context': 'Context, tokens',
        'field.gpuLayers': 'GPU layers',
        'field.kvCache': 'KV cache',
        'field.vramReserve': 'VRAM reserve, MB',
        'field.vramReserve.hint': 'VRAM the estimator leaves to the OS and other apps.',
        'field.threads': 'CPU threads',
        'field.threads.hint': '0 — auto-detect',
        'field.temperature': 'Temperature',
        'field.maxTokens': 'Max tokens',
        'field.repeatPenalty': 'Repeat penalty',
        'field.repeatPenalty.hint': '1 — off; 1.12 fights repetition loops. The last 64 tokens are considered.',
        'btn.detect': 'Detect hardware',
        'btn.detecting': 'Detecting…',
        'btn.browse': 'Browse…',
        'btn.up': '↑ Up',
        'btn.pickFolder': 'Use this folder',
        'btn.download': 'Download',
        'btn.downloading': 'Downloading {percent}%',
        'btn.select': 'Select',
        'btn.selected': 'Selected',
        'btn.delete': 'Delete',
        'btn.deleting': 'Deleting…',
        'btn.rescan': 'Rescan',
        'btn.rescanning': 'Scanning…',
        'btn.search': 'Search',
        'btn.searching': 'Searching…',
        'btn.autoFit': 'Auto-fit settings',
        'btn.planning': 'Fitting…',
        'btn.forceDownload': 'Download anyway',
        'btn.forceSelect': 'Select anyway',
        'preset.potato.label': 'Potato (CPU)',
        'preset.potato.summary': 'No GPU or ≤ 4 GB VRAM: CPU inference, short context, Q4_K_M.',
        'preset.vram8.label': '8 GB VRAM (RTX 5060 and similar)',
        'preset.vram8.summary': 'All layers on GPU, flash attention, 32k context, 1536 MB VRAM reserve.',
        'preset.vram12.label': '12+ GB VRAM',
        'preset.vram12.summary': '64k context, Q4_K_M / Q6_K, flash attention, 1024 MB VRAM reserve.',
        'mode.auto.label': 'Auto',
        'mode.auto.hint': 'node-llama-cpp picks the best available backend (CUDA → Vulkan → CPU).',
        'mode.cuda.label': 'GPU (CUDA)',
        'mode.cuda.hint': 'CUDA first. If the @node-llama-cpp/win-x64-cuda prebuilt is incompatible, nothing is built (build: never) and the engine immediately tries Vulkan, then CPU.',
        'mode.vulkan.label': 'GPU (Vulkan)',
        'mode.vulkan.hint': 'Vulkan backend only. Works on NVIDIA, AMD and Intel, usually slower than CUDA.',
        'mode.hybrid.label': 'Hybrid (GPU + CPU)',
        'mode.hybrid.hint': 'Some layers on GPU, the rest in RAM: rescues models that do not fit VRAM.',
        'mode.cpu.label': 'CPU only',
        'mode.cpu.hint': 'The GPU is not used at all. The whole model lives in RAM.',
        'status.ok': 'Fits (OK)',
        'status.tight': 'Barely fits / Hybrid GPU+RAM',
        'status.no': 'Does not fit',
        'est.noData': 'Resource estimate unavailable: no hardware data. Press “Detect hardware”.',
        'est.meta': 'context {context} · KV cache {kv} · GPU layers {layers}/{total}',
        'est.parts': 'Weights {weights} · KV cache {kv} · overhead {overhead}',
        'est.vram': 'VRAM {need} / {avail} GB',
        'est.ram': 'RAM {need} / {avail} GB',
        'est.left': 'Left: VRAM {vram} · RAM {ram}. Free now: VRAM {freeVram} (reserve {reserve}), RAM {freeRam}.',
        'est.approximate': 'Model architecture unknown — KV cache is estimated from averages, numbers are approximate.',
        'est.kvDowngraded': 'KV cache is counted as f16: q8_0 quantization requires flash attention.',
        'est.reason.vram': 'VRAM: need {need}, available {avail} (free {free} minus reserve {reserve})',
        'est.reason.vramShort': 'VRAM: need {need}, available {avail}',
        'est.reason.ram': 'RAM: need {need}, available {avail}',
        'est.reason.tight': 'Less than 10% VRAM or 15% RAM headroom — expect swapping and slowdowns.',
        'modal.title': 'The model does not fit',
        'modal.body': '{label}{quant} at context {context} does not fit the free resources.',
        'modal.needVram': 'VRAM needed: {need} GB · available: {avail} GB',
        'modal.needRam': 'RAM needed: {need} GB · available: {avail} GB',
        'modal.parts': 'Weights {weights} + KV cache {kv} + overhead {overhead}',
        'modal.planTitle': 'Suggested auto-fit',
        'modal.planSummary': 'Result: {quant} · context {context} · mode {mode} → VRAM {vram} GB, RAM {ram} GB',
        'plan.context': 'Context reduced: {from} → {to}',
        'plan.quant': 'Quant switched to a lighter one: {from} → {to}',
        'plan.mode.cpu': 'Switched to “CPU only” — the whole model in RAM',
        'plan.mode.hybrid': 'Switched to Hybrid (GPU + CPU): some layers stay in RAM',
        'plan.mode.other': 'Compute mode: {mode}',
        'plan.none': 'The current configuration already fits',
        'notice.auto': 'Auto-fit: {changes} → {quant}, context {context}, mode {mode}. VRAM {vram} GB, RAM {ram} GB.',
        'hw.notDetected': 'Hardware has not been detected yet. Press “Detect hardware”.',
        'hw.gpu': 'GPU',
        'hw.gpuNotFound': 'not found (CPU only)',
        'hw.backend': 'backend: {active} · build: {build} · acceleration: {accelerated}',
        'hw.gpuFoundNoBackend': 'A GPU is visible through nvidia-smi, but the GPU backend did not start: install @node-llama-cpp/win-x64-cuda or enable Vulkan.',
        'hw.vram': 'VRAM',
        'hw.totalFree': '{total} GB total · {free} GB free',
        'hw.used': 'used {used} GB',
        'hw.ram': 'RAM',
        'hw.osSees': 'OS sees {total} GB',
        'hw.cpu': 'CPU',
        'hw.cpuCores': '{cores} cores · {threads} threads',
        'hw.cpuThreads': '{threads} threads',
        'hw.cpuInference': 'inference threads: {threads}',
        'hw.backends': 'Available backends',
        'hw.noBackends': '@node-llama-cpp/* packages not found',
        'hw.python': 'Python for compute',
        'hw.pythonFound': '{version} ({command}) · torch: {torch}',
        'hw.pythonTorch': '{version} · CUDA available',
        'hw.pythonNoTorch': 'not installed',
        'hw.pythonCuda': ' · CUDA available',
        'hw.pythonNoCuda': ' · CUDA unavailable',
        'hw.pythonMissing': 'Python not found in PATH — compute falls back to built-in tools',
        'hw.gpuProcesses': 'Using the GPU now',
        'hw.noGpuProcesses': 'no active CUDA processes',
        'hw.nvidiaMissing': 'nvidia-smi unavailable',
        'hw.ramProcesses': 'Top RAM consumers',
        'hw.noProcesses': 'process list unavailable',
        'hw.devices': 'Devices (nvidia-smi)',
        'hw.deviceLine': '{name} · {free} of {total} GB free',
        'hw.memoryLoaded': 'In memory: {model} (~{used} VRAM in use)',
        'hw.memoryNone': 'In memory: no active model (VRAM is clear)',
        'hw.memoryUnknown': 'In memory: unknown — the engine has not started yet',
        'btn.unload': 'Unload model from VRAM',
        'btn.unloading': 'Unloading…',
        'notice.unloaded': 'Model unloaded from memory: VRAM and the file are free. The next generation will load it again.',
        'notice.unloadIdle': 'There was no active model — memory is already free.',
        'search.placeholder': 'Search models on HF — e.g. qwen3 coder gguf',
        'search.empty': 'Nothing found for “{query}”.',
        'search.empty.filtered': 'Nothing found for “{query}” in {range}. Choose “All” or widen the range.',
        'search.summary': 'GGUF repositories found: {count}. Sizes come from ?blobs=true; mmproj and MTP files are filtered out.',
        'search.stats': '{downloads} downloads · {likes} ♥',
        'search.params': 'Parameters',
        'search.params.all': 'All',
        'search.params.small': 'Up to 2B',
        'search.params.mid': '2B–5B',
        'search.params.midHint': 'Best for 8 GB',
        'search.params.large': '6B–9B',
        'search.params.min': 'Min, B',
        'search.params.max': 'Max, B',
        'search.params.range': '{min}–{max}B',
        'search.params.upTo': 'up to {max}B',
        'search.params.from': 'from {min}B',
        'search.sort': 'Sort by',
        'search.sort.trending': 'Trending',
        'search.sort.downloads': 'Downloads',
        'search.filters.note': 'The request carries filter=gguf: GGUF repositories only, no safetensors. The range is checked with num_parameters and the gguf.total field of the API response.',
        'models.none': 'No .gguf files found. Download a model above or put a file into the models directory.',
        'models.into': 'Downloads go straight into the models directory: {dir}',
        'models.selected': 'Selected model: {name}',
        'models.notSelected': 'No model selected. Pick an installed model in section 6 — the “will it fit” estimate appears here.',
        'delete.title': 'Delete the model?',
        'delete.body': 'The model file will be removed from disk and cannot be restored.',
        'delete.file': 'File: {file}',
        'delete.free': 'Freed on disk: {size}',
        'delete.folder': 'The empty folder will be removed too: {dir}',
        'delete.selected': 'This model is selected for chat — the selection will be reset.',
        'delete.loaded': 'If the model is loaded right now, it is unloaded from memory first: VRAM is freed and the file is unlocked.',
        'delete.warn': 'Deletion is irreversible: the model will have to be downloaded again.',
        'delete.confirm': 'Delete file',
        'delete.done': 'Model deleted. Freed {size}.',
        'download.progress': '{received} of {total} ({percent}%)',
        'download.done': 'Done',
        'download.cancelled': 'Cancelled',
        'download.error': 'Error: {error}',
        'dirs.envNote': 'HF_HOME, HUGGINGFACE_HUB_CACHE and LLAMA_CPP_CACHE_DIR point inside the cache directory: {dir}',
        'picker.reading': 'Reading directory…',
        'picker.noDirs': 'No subdirectories',
        'picker.gguf': '.gguf files in this folder: {count}',
        'checkbox.flash': 'Flash attention (less VRAM for the KV cache and compute buffer)',
        'checkbox.python': 'Add the “use Python in the terminal for exact math” hint to the system prompt',
        'checkbox.langLock': 'Answer strictly in the user’s language (no foreign characters or hieroglyphs)',
        'kv.q8': 'q8_0 (smaller)',
        'kv.f16': 'f16 (more precise)',
        'gpuLayers.auto': 'auto',
        'gpuLayers.cpu': '0 (CPU)',
        'gpuLayers.all': 'all',
        'cuda.title': 'CUDA Runtime (12 / 13)',
        'cuda.subtitle': 'Built-in CUDA Runtime installer for Windows x64: pick the DLL set — CUDA 13 (cudart64_13, cublas64_13, cublasLt64_13), CUDA 12 (cudart64_12, cublas64_12, cublasLt64_12) or both. The wheels come from PyPI and are unpacked without pip, cmake or Visual Studio.',
        'cuda.status.label': 'Status',
        'cuda.status.installed': 'installed',
        'cuda.status.found': 'found in a folder',
        'cuda.status.partial': 'incomplete DLL set',
        'cuda.status.missing': 'not found — Vulkan or CPU is used',
        'cuda.dlls': 'DLLs: {present} of {total}',
        'cuda.missing': 'missing: {list}',
        'cuda.engineCuda': 'the engine already runs on CUDA',
        'cuda.gpuNoCuda': 'nvidia-smi sees a GPU, but the CUDA backend did not start — install the runtime below.',
        'cuda.mode.label': 'Location',
        'cuda.mode.plugin': 'Plugin folder (preferred)',
        'cuda.mode.custom': 'Custom folder',
        'cuda.mode.plugin.hint': 'Isolated: the DLLs are visible only inside DSH through process.env.PATH; the system PATH is untouched.',
        'cuda.mode.custom.hint': 'Any folder on disk. Optionally appended to the Windows user PATH.',
        'cuda.dir': 'CUDA folder',
        'cuda.free': 'Free on {drive}: {free}',
        'cuda.freeTight': 'Free on {drive}: {free} — at least {need} is required.',
        'cuda.freeSystemWarn': 'Drive C: with less than 3 GB free: pick F: or another non-C drive instead.',
        'cuda.download': 'Download CUDA 12 (~770 MB)',
        'cuda.download.cuda13': 'Download CUDA 13 (~770 MB)',
        'cuda.download.cuda12': 'Download CUDA 12 (~770 MB)',
        'cuda.download.both': 'Download CUDA 12 + 13 (~1.5 GB)',
        'cuda.downloading': 'Downloading {percent}%',
        'cuda.cancel': 'Cancel installation',
        'cuda.stage.resolve': 'Resolving PyPI packages…',
        'cuda.stage.download': 'Downloading {file} · {received} of {total}',
        'cuda.stage.extract': 'Unpacking DLLs from the wheel…',
        'cuda.stage.apply': 'Updating PATH and resetting the engine cache…',
        'cuda.stage.detect': 'Detecting the GPU again…',
        'cuda.done': 'CUDA Runtime installed, GPU status refreshed.',
        'cuda.cancelled': 'Installation cancelled.',
        'cuda.error': 'Installation failed: {error}',
        'cuda.err.noSpace': 'Not enough space on {drive}: {free} free, {need} required. Pick another drive — F: or any non-C drive is better.',
        'cuda.err.systemDrive': 'Drive C: with less than 3 GB free — the installation may fail. Pick F: or another non-C drive.',
        'cuda.err.busy': 'A CUDA installation is already running.',
        'cuda.scan': 'Find existing DLLs',
        'cuda.scanning': 'Looking for DLLs…',
        'cuda.scan.empty': 'No ready CUDA 12/13 DLLs (cudart64_*, cublas64_*, cublasLt64_*) found. Pick a folder manually.',
        'cuda.scan.found': 'Folders with DLLs: {count}',
        'cuda.scan.use': 'Use',
        'cuda.scan.active': 'active',
        'cuda.scan.partial': 'incomplete set',
        'cuda.addUserPath': 'Add to the Windows user PATH',
        'cuda.addUserPath.hint': 'Custom folder only: [Environment]::SetEnvironmentVariable("Path", …, "User").',
        'cuda.set.label': 'DLL set to download',
        'cuda.set.cuda13': 'CUDA 13 — RTX 50xx and new drivers',
        'cuda.set.cuda12': 'CUDA 12 — compatibility and fallback',
        'cuda.set.both': 'CUDA 12 + 13 — both sets (6 DLLs)',
        'cuda.set.hint': 'CUDA 13 is the primary fast engine for RTX 50xx and recent drivers; CUDA 12 is the compatibility fallback. “Both” downloads all six DLLs: ~1.6 GB per set, ~3.2 GB for both.',
        'cuda.sets.label': 'Set readiness',
        'cuda.set.status': '{label}: {present}/{total}',
        'cuda.set.short13': 'CUDA 13',
        'cuda.set.short12': 'CUDA 12',
        'tabs.settings': 'Settings',
        'tabs.docs': 'Documentation',
        'docs.title': 'User guide',
        'docs.subtitle': 'Presets, KV cache parameters, VRAM management and model search — a concise guide sourced from docs/DETAIL.md.',
        'docs.loading': 'Loading documentation…',
        'docs.reload': 'Reload document',
        'docs.error': 'Could not read the documentation: {error}',
        'docs.empty': 'The documentation file is empty.',
        'docs.source': 'Source: {path}',
        'asis.strong': '⚠️ Important / Disclaimer (AS IS):',
        'asis.short':
          'The software is provided “AS IS”, without warranties of any kind. The authors are not liable for failures, data loss or hardware issues — everything you do is at your own risk.',
        'asis.more': 'Open the full Waiver →',
        'asis.title': 'Open the Disclaimer / As-Is Waiver',
        'disclaimer.title': 'Disclaimer / As-Is Waiver',
        'disclaimer.subtitle': 'Disclaimer of liability and acceptance of terms. Revision {version}.',
        'disclaimer.body':
          'This software is provided on an "AS IS" basis, without any warranties, express or implied. The developers and authors shall under no circumstances be liable for any direct, indirect, incidental, consequential, special or punitive damages (including, but not limited to: loss of data, hardware failures, component overheating, system instability, or interruption of business processes) arising from the use, installation, or improper operation of this extension, the management of model weights, or interaction with CUDA/Vulkan subsystems.\n\nAll operations involving memory allocation, context unloading, and low-level driver interaction are performed at your own risk. We have conducted internal testing during which no destructive effects were observed; nevertheless, you assume full responsibility for any possible consequences.',
        'disclaimer.version': 'Document revision: {version}',
        'disclaimer.accept': 'Accept',
        'disclaimer.accepting': 'Accepting…',
        'disclaimer.later': 'Later',
        'disclaimer.gate': 'Model downloads and launches are blocked: accept the Disclaimer / As-Is Waiver.',
        'disclaimer.open': 'Read and accept',
        'disclaimer.accepted': 'Terms accepted',
        'disclaimer.acceptedNotice': 'Disclaimer / As-Is Waiver accepted. Model downloads and launches are now enabled.',
        'mm.title': 'Multimodality',
        'mm.subtitle': 'A local llama-server with an mmproj projector: images are processed on your own hardware, with no cloud services.',
        'mm.enabled': 'Multimodality',
        'mm.enabled.hint': 'Off — models take the text path and projectors are not searched.',
        'mm.enabled.on': 'Enable Vision',
        'mm.resourceMode': 'Resource estimate',
        'mm.resourceMode.hint': 'Auto trims the context to a safe size when VRAM or RAM is short.',
        'mm.resourceMode.auto': 'Auto (recommended context)',
        'mm.resourceMode.manual': 'Manual (as configured)',
        'mm.engine.build': 'Engine build',
        'mm.engine.build.hint': 'Which llama-server to download from the llama.cpp releases.',
        'mm.engine.build.auto': 'Auto (platform and CUDA)',
        'mm.engine.build.cuda13': 'CUDA 13 — RTX 50xx',
        'mm.engine.build.cuda12': 'CUDA 12 — compatibility',
        'mm.engine.build.vulkan': 'Vulkan — NVIDIA / AMD / Intel',
        'mm.engine.build.cpu': 'CPU — no GPU',
        'mm.imagesMax': 'Images per request',
        'mm.imagesMax.hint': 'How many images to reserve in the context for one request.',
        'mm.mmprojOnGpu': 'Projector on GPU',
        'mm.mmprojOnGpu.hint': 'Turn off if the projector does not fit VRAM: it stays in RAM.',
        'mm.mmprojOnGpu.on': 'Keep the projector in VRAM',
        'mm.section.engine': 'llama-server engine',
        'mm.section.projector': 'Projector (mmproj)',
        'mm.section.resources': 'Multimodal request resources',
        'mm.engine.status.installed': 'Engine installed',
        'mm.engine.status.missing': 'Engine not installed',
        'mm.engine.status.installing': 'Installing',
        'mm.engine.status.error': 'Install failed',
        'mm.engine.status.cancelled': 'Install cancelled',
        'mm.engine.platform': 'Platform: {platform}',
        'mm.engine.installedAt': 'Installed: {variant} · archive {size}',
        'mm.engine.selected': 'Selected build: {variant}',
        'mm.engine.cudaDlls': 'CUDA DLLs found next to the engine: {count}',
        'mm.engine.installing': 'Downloading {percent}%',
        'mm.engine.install': 'Install engine',
        'mm.engine.cancel': 'Cancel',
        'mm.engine.remove': 'Remove',
        'mm.engine.removing': 'Removing…',
        'mm.engine.done': 'llama-server is installed.',
        'mm.engine.cancelled': 'Installation cancelled.',
        'mm.engine.error': 'Install error: {error}',
        'mm.engine.stage.resolve': 'Resolving the llama.cpp release…',
        'mm.engine.stage.download': 'Downloading {file} · {received} of {total}',
        'mm.engine.stage.extract': 'Extracting the archive…',
        'mm.engine.stage.done': 'Done',
        'mm.engine.removed': 'Engine removed, disk space freed.',
        'mm.engine.err.start': 'Could not start the engine installation.',
        'mm.engine.err.cancel': 'No installation is running.',
        'mm.engine.err.remove': 'Could not remove the engine.',
        'mm.proj.found': 'Projector found',
        'mm.proj.none': 'No projector selected',
        'mm.proj.meta': 'Size {size} · {mode}',
        'mm.proj.manual': 'selected manually',
        'mm.proj.auto': 'found automatically',
        'mm.proj.hint': 'No mmproj-*.gguf next to the model: pick one manually or download it from the repository.',
        'mm.proj.path': 'Projector path',
        'mm.proj.path.hint': 'Full path to an mmproj-*.gguf file. Empty means auto-discovery next to the model.',
        'mm.proj.path.placeholder': 'For example, F:\\models\\gemma-4\\mmproj-F16.gguf',
        'mm.proj.check': 'Check',
        'mm.proj.checking': 'Checking…',
        'mm.proj.pick': 'Choose file…',
        'mm.proj.pickFile': 'Use this file',
        'mm.proj.choose': 'Select',
        'mm.proj.reset': 'Reset',
        'mm.proj.checked': 'Projector read: {name} · {size}',
        'mm.proj.checkFailed': 'Check failed: {error}',
        'mm.proj.scan': 'Find projectors',
        'mm.proj.scanning': 'Searching…',
        'mm.proj.candidates': 'Candidates: {count}',
        'mm.proj.noCandidates': 'No mmproj-*.gguf files found next to the model.',
        'mm.proj.compatible': 'compatible',
        'mm.proj.incompatible': 'incompatible',
        'mm.proj.score': 'match {score}%',
        'mm.proj.selectedNotice': 'Projector saved for this model.',
        'mm.proj.resetNotice': 'Manual projector selection reset: auto-discovery is active again.',
        'mm.proj.noModel': 'Select a model to configure the projector.',
        'mm.proj.download': 'Download projector',
        'mm.proj.downloadNotice': 'Projector download started: {file}',
        'mm.res.vram': 'VRAM {need} / {avail} GB',
        'mm.res.ram': 'RAM {need} / {avail} GB',
        'mm.res.parts': 'KV cache {kv} · projector {proj} · MTDA buffers {media}',
        'mm.res.projSplit': 'Projector: VRAM {vram} · RAM {ram}',
        'mm.res.mediaTokens': 'Media tokens: images {visual}',
        'mm.res.context': 'Context: {total} of {capacity} tokens used',
        'mm.res.contextParts': 'system {system} · history {history} · current {current} · media {media} · output {reserved}',
        'mm.res.contextSizes': 'Requested {requested} · actual {actual} · recommended {recommended}',
        'mm.res.oom': 'The estimate does not fit the request into available memory: OOM is possible on load.',
        'mm.res.approximate': 'The model architecture is unknown — some numbers are approximate.',
        'mm.res.applyRecommended': 'Apply recommended context',
        'mm.res.applied': 'Context updated: {value} tokens.',
        'mm.res.load': 'Test load',
        'mm.res.loading': 'Loading…',
        'mm.res.unload': 'Unload',
        'mm.res.unloading': 'Unloading…',
        'mm.res.none': 'Resource estimates appear once a model is selected.',
        'mm.res.loaded': 'Model loaded: {mode}, context {context}.',
        'mm.res.textMode': 'text mode',
        'mm.res.serverMode': 'multimodal server',
        'mm.res.unloaded': 'llama-server stopped, memory released.',
        'mm.server.title': 'Measured by the server',
        'mm.server.running': 'Running: pid {pid} · port {port}',
        'mm.server.variant': 'Build: {variant}',
        'mm.server.layers': 'Layers on GPU: {offloaded}/{total}',
        'mm.server.buffers': 'Buffers, MiB: weights {model} · KV {kv} · compute {compute} · MTMD {media} · host {host}',
        'mm.server.vram': 'VRAM used per logs: {size}',
        'mm.server.stopped': 'Server is not running: estimates only.',
        'mm.vision.ready': 'Vision: ready',
        'mm.vision.projector': 'Vision: projector found',
        'mm.vision.missing': 'Vision: no projector',
        'mm.vision.mismatch': 'Vision: projector mismatch',
        'mm.vision.unsupported': 'Vision: unsupported',
        'mm.vision.disabled': 'Vision: disabled',
        'mm.vision.noEngine': 'Vision: engine missing',
        'mm.vision.unknown': 'Vision: not verified',
        'mm.audio.unsupported': 'Audio not supported',
        'mm.badge.vision': 'Vision',
        'mm.status.available': 'projector fits',
        'mm.status.missing': 'projector not found',
        'mm.status.mismatch': 'projector mismatch',
        'mm.status.unsupported': 'modality unsupported',
        'mm.status.disabled': 'multimodality disabled',
        'mm.pick.empty': 'There are no .gguf files in this folder.',
        'mm.res.limitsUnknown.short': 'Hardware not detected',
        'mm.res.limitsUnknown': 'Detect the hardware to estimate VRAM/RAM: the numbers now describe a worst-case CPU setup, not your GPU.',
        'mm.res.insufficient': 'Insufficient VRAM',
        'mm.res.insufficient.hint': 'Even the minimal context does not fit. Use a smaller quant, fewer GPU layers, or keep the projector in RAM (turn off “Projector on GPU”).',
        'mm.server.measured': 'VRAM used: {used} of {total} · free {free}',
        'mm.server.mmproj': 'Projector in VRAM: {size}',
        'mm.memory.engine': 'Engine: llama-server ({variant})',
        'footer': 'Plugin: {pkg} · settings: {file}',
      },
      zh: {
        'app.title': '本地 GGUF 模型',
        'nav.title': '本地 GGUF',
        'app.subtitle': 'GGUF 模型通过 node-llama-cpp 在 worker 线程中于 DSH 进程内运行。不使用外部服务器、Ollama 或 localhost 端点。模型列表中的提供商：{provider}。',
        'common.loading': '正在加载设置…',
        'common.yes': '是',
        'common.no': '否',
        'common.hide': '隐藏',
        'common.cancel': '取消',
        'common.close': '关闭',
        'common.refresh': '刷新',
        'lang.label': '语言',
        'lang.auto': '自动（跟随 DSH）',
        'section.hardware': '1. 硬件、计算模式与资源',
        'section.dirs': '2. 目录',
        'section.params': '3. 加载与生成参数',
        'section.catalog': '4. 模型目录',
        'section.search': '5. 在 Hugging Face 上搜索模型',
        'section.installed': '6. 已安装模型（{count}）',
        'field.computeMode': '计算模式',
        'field.preset': '预设',
        'field.profile': '配置',
        'field.quant': '量化',
        'field.modelsDir': '模型目录',
        'field.cacheDir': '缓存目录',
        'field.context': '上下文（令牌）',
        'field.gpuLayers': 'GPU 层数',
        'field.kvCache': 'KV 缓存',
        'field.vramReserve': 'VRAM 预留（MB）',
        'field.vramReserve.hint': '估算时留给系统和其他程序的显存。',
        'field.threads': 'CPU 线程',
        'field.threads.hint': '0 — 自动检测',
        'field.temperature': '温度',
        'field.maxTokens': '最大令牌数',
        'field.repeatPenalty': '重复惩罚',
        'field.repeatPenalty.hint': '1 表示关闭；1.12 可抑制复读。只统计最近 64 个令牌。',
        'btn.detect': '检测硬件',
        'btn.detecting': '检测中…',
        'btn.browse': '浏览…',
        'btn.up': '↑ 上级',
        'btn.pickFolder': '选择此文件夹',
        'btn.download': '下载',
        'btn.downloading': '下载中 {percent}%',
        'btn.select': '选择',
        'btn.selected': '已选择',
        'btn.delete': '删除',
        'btn.deleting': '删除中…',
        'btn.rescan': '重新扫描',
        'btn.rescanning': '扫描中…',
        'btn.search': '搜索',
        'btn.searching': '搜索中…',
        'btn.autoFit': '自动匹配',
        'btn.planning': '匹配中…',
        'btn.forceDownload': '仍然下载',
        'btn.forceSelect': '仍然选择',
        'preset.potato.label': '低配（仅 CPU）',
        'preset.potato.summary': '无 GPU 或显存 ≤ 4 GB：CPU 推理、短上下文、Q4_K_M。',
        'preset.vram8.label': '8 GB 显存（RTX 5060 等）',
        'preset.vram8.summary': '全部层卸载到 GPU、flash attention、32k 上下文、预留 1536 MB 显存。',
        'preset.vram12.label': '12+ GB 显存',
        'preset.vram12.summary': '64k 上下文、Q4_K_M / Q6_K、flash attention、预留 1024 MB 显存。',
        'mode.auto.label': '自动',
        'mode.auto.hint': 'node-llama-cpp 自动选择最佳后端（CUDA → Vulkan → CPU）。',
        'mode.cuda.label': 'GPU（CUDA）',
        'mode.cuda.hint': '优先使用 CUDA。若 @node-llama-cpp/win-x64-cuda 预编译包不兼容，则不进行源码编译（build: never），引擎立即尝试 Vulkan，最后回退 CPU。',
        'mode.vulkan.label': 'GPU（Vulkan）',
        'mode.vulkan.hint': '仅使用 Vulkan 后端。支持 NVIDIA、AMD、Intel，通常比 CUDA 慢。',
        'mode.hybrid.label': '混合（GPU + CPU）',
        'mode.hybrid.hint': '部分层在 GPU、其余在内存：拯救显存不足的模型。',
        'mode.cpu.label': '仅 CPU',
        'mode.cpu.hint': '完全不使用 GPU，模型全部放在内存中。',
        'status.ok': '可以运行（OK）',
        'status.tight': '勉强放得下 / 混合 GPU+内存',
        'status.no': '放不下',
        'est.noData': '无法估算资源：缺少硬件数据。请点击“检测硬件”。',
        'est.meta': '上下文 {context} · KV 缓存 {kv} · GPU 层 {layers}/{total}',
        'est.parts': '权重 {weights} · KV 缓存 {kv} · 额外开销 {overhead}',
        'est.vram': '显存 {need} / {avail} GB',
        'est.ram': '内存 {need} / {avail} GB',
        'est.left': '剩余：显存 {vram} · 内存 {ram}。当前可用：显存 {freeVram}（预留 {reserve}）、内存 {freeRam}。',
        'est.approximate': '未知模型架构——KV 缓存按平均值估算，数字为近似值。',
        'est.kvDowngraded': 'KV 缓存按 f16 计算：q8_0 量化仅在启用 flash attention 时可用。',
        'est.reason.vram': '显存：需要 {need}，可用 {avail}（空闲 {free} 减去预留 {reserve}）',
        'est.reason.vramShort': '显存：需要 {need}，可用 {avail}',
        'est.reason.ram': '内存：需要 {need}，可用 {avail}',
        'est.reason.tight': '显存余量不足 10% 或内存余量不足 15%——可能出现换页与卡顿。',
        'modal.title': '模型放不下',
        'modal.body': '{label}{quant} 在上下文 {context} 下无法放入可用资源。',
        'modal.needVram': '需要显存：{need} GB · 可用：{avail} GB',
        'modal.needRam': '需要内存：{need} GB · 可用：{avail} GB',
        'modal.parts': '权重 {weights} + KV 缓存 {kv} + 额外开销 {overhead}',
        'modal.planTitle': '建议的自动匹配方案',
        'modal.planSummary': '结果：{quant} · 上下文 {context} · 模式 {mode} → 显存 {vram} GB，内存 {ram} GB',
        'plan.context': '上下文降低：{from} → {to}',
        'plan.quant': '改用更轻的量化：{from} → {to}',
        'plan.mode.cpu': '已切换到“仅 CPU”——模型全部在内存中',
        'plan.mode.hybrid': '已切换到混合（GPU + CPU）：部分层保留在内存中',
        'plan.mode.other': '计算模式：{mode}',
        'plan.none': '当前配置已经放得下',
        'notice.auto': '自动匹配：{changes} → {quant}，上下文 {context}，模式 {mode}。显存 {vram} GB，内存 {ram} GB。',
        'hw.notDetected': '尚未检测硬件。请点击“检测硬件”。',
        'hw.gpu': 'GPU',
        'hw.gpuNotFound': '未找到（仅 CPU）',
        'hw.backend': '后端：{active} · 构建：{build} · 加速：{accelerated}',
        'hw.gpuFoundNoBackend': 'nvidia-smi 检测到显卡，但 GPU 后端未启动：请安装 @node-llama-cpp/win-x64-cuda 或启用 Vulkan。',
        'hw.vram': '显存',
        'hw.totalFree': '共 {total} GB · 空闲 {free} GB',
        'hw.used': '已用 {used} GB',
        'hw.ram': '内存',
        'hw.osSees': '系统识别 {total} GB',
        'hw.cpu': 'CPU',
        'hw.cpuCores': '{cores} 核 · {threads} 线程',
        'hw.cpuThreads': '{threads} 线程',
        'hw.cpuInference': '推理线程：{threads}',
        'hw.backends': '可用后端',
        'hw.noBackends': '未找到 @node-llama-cpp/* 包',
        'hw.python': '计算用 Python',
        'hw.pythonFound': '{version}（{command}）· torch：{torch}',
        'hw.pythonTorch': '{version} · CUDA 可用',
        'hw.pythonNoTorch': '未安装',
        'hw.pythonCuda': ' · CUDA 可用',
        'hw.pythonNoCuda': ' · CUDA 不可用',
        'hw.pythonMissing': 'PATH 中未找到 Python——计算仅使用内置工具',
        'hw.gpuProcesses': '当前占用 GPU',
        'hw.noGpuProcesses': '没有活动的 CUDA 进程',
        'hw.nvidiaMissing': 'nvidia-smi 不可用',
        'hw.ramProcesses': '内存占用最高',
        'hw.noProcesses': '进程列表不可用',
        'hw.devices': '设备（nvidia-smi）',
        'hw.deviceLine': '{name} · 空闲 {free} / {total} GB',
        'hw.memoryLoaded': '内存中：{model}（占用约 {used} 显存）',
        'hw.memoryNone': '内存中：没有活动模型（显存已清空）',
        'hw.memoryUnknown': '内存中：状态未知 — 引擎尚未启动',
        'btn.unload': '从显存中卸载模型',
        'btn.unloading': '正在卸载…',
        'notice.unloaded': '模型已从内存卸载：显存与文件均已释放。下次生成时会重新加载。',
        'notice.unloadIdle': '没有活动模型 — 内存本来就空闲。',
        'search.placeholder': 'Search models on HF — 例如 qwen3 coder gguf',
        'search.empty': '未找到与“{query}”匹配的结果。',
        'search.empty.filtered': '在 {range} 范围内未找到与“{query}”匹配的结果。请选择“全部”或扩大范围。',
        'search.summary': '找到 GGUF 仓库：{count}。大小来自 ?blobs=true，已过滤 mmproj 与 MTP 文件。',
        'search.stats': '{downloads} 次下载 · {likes} ♥',
        'search.params': '参数量',
        'search.params.all': '全部',
        'search.params.small': '2B 以下',
        'search.params.mid': '2B–5B',
        'search.params.midHint': '8 GB 最佳',
        'search.params.large': '6B–9B',
        'search.params.min': '最小，B',
        'search.params.max': '最大，B',
        'search.params.range': '{min}–{max}B',
        'search.params.upTo': '{max}B 以下',
        'search.params.from': '{min}B 以上',
        'search.sort': '排序',
        'search.sort.trending': '趋势',
        'search.sort.downloads': '下载量',
        'search.filters.note': '请求会带上 filter=gguf：只返回 GGUF 仓库，不含 safetensors。范围同时用 num_parameters 与响应中的 gguf.total 校验。',
        'models.none': '未找到 .gguf 文件。请在上方下载模型，或将文件放入模型目录。',
        'models.into': '下载直接写入模型目录：{dir}',
        'models.selected': '已选模型：{name}',
        'models.notSelected': '未选择模型。在第 6 节选择一个已安装模型——这里会显示“是否放得下”的估算。',
        'delete.title': '删除模型？',
        'delete.body': '模型文件将从磁盘删除，且无法恢复。',
        'delete.file': '文件：{file}',
        'delete.free': '将释放磁盘空间：{size}',
        'delete.folder': '空文件夹也会一并删除：{dir}',
        'delete.selected': '该模型已被选用于聊天——选择将被重置。',
        'delete.loaded': '如果模型当前已加载，会先从内存中卸载：显存得到释放，文件也会解除占用。',
        'delete.warn': '删除不可撤销：模型需要重新下载。',
        'delete.confirm': '删除文件',
        'delete.done': '模型已删除，释放了 {size}。',
        'download.progress': '{received} / {total}（{percent}%）',
        'download.done': '完成',
        'download.cancelled': '已取消',
        'download.error': '错误：{error}',
        'dirs.envNote': 'HF_HOME、HUGGINGFACE_HUB_CACHE 与 LLAMA_CPP_CACHE_DIR 指向缓存目录：{dir}',
        'picker.reading': '正在读取目录…',
        'picker.noDirs': '没有子目录',
        'picker.gguf': '此文件夹中的 .gguf 文件数：{count}',
        'checkbox.flash': 'Flash attention（减少 KV 缓存与计算缓冲的显存占用）',
        'checkbox.python': '在系统提示中加入“精确计算请使用终端中的 Python”的提示',
        'checkbox.langLock': '严格用用户的语言回答（不混入其他文字或汉字）',
        'kv.q8': 'q8_0（更省内存）',
        'kv.f16': 'f16（更精确）',
        'gpuLayers.auto': '自动',
        'gpuLayers.cpu': '0（CPU）',
        'gpuLayers.all': '全部',
        'cuda.title': 'CUDA Runtime（12 / 13）',
        'cuda.subtitle': '内置 Windows x64 版 CUDA Runtime 安装器：请选择 DLL 集——CUDA 13（cudart64_13、cublas64_13、cublasLt64_13）、CUDA 12（cudart64_12、cublas64_12、cublasLt64_12）或两者。wheel 从 PyPI 下载，无需 pip、cmake 和 Visual Studio 即可解压。',
        'cuda.status.label': '状态',
        'cuda.status.installed': '已安装',
        'cuda.status.found': '已在文件夹中找到',
        'cuda.status.partial': 'DLL 不完整',
        'cuda.status.missing': '未找到 — 正在使用 Vulkan 或 CPU',
        'cuda.dlls': 'DLL：{present}/{total}',
        'cuda.missing': '缺少：{list}',
        'cuda.engineCuda': '引擎已通过 CUDA 运行',
        'cuda.gpuNoCuda': 'nvidia-smi 检测到显卡，但 CUDA 后端未启动——请在下方安装 runtime。',
        'cuda.mode.label': '存放位置',
        'cuda.mode.plugin': '插件目录（优先）',
        'cuda.mode.custom': '自定义文件夹',
        'cuda.mode.plugin.hint': '隔离运行：DLL 仅在 DSH 内通过 process.env.PATH 可见，不修改系统 PATH。',
        'cuda.mode.custom.hint': '磁盘上的任意文件夹，可选写入 Windows 用户 PATH。',
        'cuda.dir': 'CUDA 文件夹',
        'cuda.free': '{drive} 可用空间：{free}',
        'cuda.freeTight': '{drive} 可用空间：{free}——至少需要 {need}。',
        'cuda.freeSystemWarn': '已选择 C: 盘且可用空间小于 3 GB：建议改用 F: 或其他非 C 盘。',
        'cuda.download': '下载 CUDA 12（约 770 MB）',
        'cuda.download.cuda13': '下载 CUDA 13（约 770 MB）',
        'cuda.download.cuda12': '下载 CUDA 12（约 770 MB）',
        'cuda.download.both': '下载 CUDA 12 + 13（约 1.5 GB）',
        'cuda.downloading': '下载中 {percent}%',
        'cuda.cancel': '取消安装',
        'cuda.stage.resolve': '正在解析 PyPI 软件包…',
        'cuda.stage.download': '正在下载 {file} · {received}/{total}',
        'cuda.stage.extract': '正在从 wheel 解压 DLL…',
        'cuda.stage.apply': '正在更新 PATH 并重置引擎缓存…',
        'cuda.stage.detect': '正在重新检测 GPU…',
        'cuda.done': 'CUDA Runtime 已安装，GPU 状态已更新。',
        'cuda.cancelled': '安装已取消。',
        'cuda.error': '安装失败：{error}',
        'cuda.err.noSpace': '{drive} 空间不足：可用 {free}，需要 {need}。请选择其他磁盘——最好是 F: 或其他非 C 盘。',
        'cuda.err.systemDrive': '已选择 C: 盘且可用空间小于 3 GB——安装可能失败。建议改用 F: 或其他非 C 盘。',
        'cuda.err.busy': 'CUDA 安装已在进行中。',
        'cuda.scan': '查找现有 DLL',
        'cuda.scanning': '正在查找 DLL…',
        'cuda.scan.empty': '未找到现成的 CUDA 12/13 DLL（cudart64_*、cublas64_*、cublasLt64_*）。请手动选择文件夹。',
        'cuda.scan.found': '找到含 DLL 的文件夹：{count}',
        'cuda.scan.use': '使用',
        'cuda.scan.active': '当前使用',
        'cuda.scan.partial': 'DLL 不完整',
        'cuda.addUserPath': '添加到 Windows 用户 PATH',
        'cuda.addUserPath.hint': '仅限自定义文件夹：[Environment]::SetEnvironmentVariable("Path", …, "User")。',
        'cuda.set.label': '要下载的 DLL 集',
        'cuda.set.cuda13': 'CUDA 13 — RTX 50xx 与新驱动',
        'cuda.set.cuda12': 'CUDA 12 — 兼容与回退',
        'cuda.set.both': 'CUDA 12 + 13 — 两套（6 个 DLL）',
        'cuda.set.hint': 'CUDA 13 是面向 RTX 50xx 和新驱动的首选高速引擎；CUDA 12 用于兼容与回退。「两套」会下载全部 6 个 DLL：每套约 1.6 GB，两套约 3.2 GB。',
        'cuda.sets.label': '各套就绪状态',
        'cuda.set.status': '{label}：{present}/{total}',
        'cuda.set.short13': 'CUDA 13',
        'cuda.set.short12': 'CUDA 12',
        'tabs.settings': '设置',
        'tabs.docs': '文档',
        'docs.title': '使用指南',
        'docs.subtitle': '预设、KV 缓存参数、显存管理与模型搜索——摘自 docs/DETAIL.md 的精简指南。',
        'docs.loading': '正在加载文档…',
        'docs.reload': '重新加载文档',
        'docs.error': '无法读取文档：{error}',
        'docs.empty': '文档文件为空。',
        'docs.source': '来源：{path}',
        'asis.strong': '⚠️ 重要 / 免责声明（AS IS）：',
        'asis.short':
          '本软件按「原样」（AS IS）提供，不附带任何形式的担保。作者不对故障、数据丢失或硬件损坏承担责任——一切操作均由您自行承担风险。',
        'asis.more': '查看完整免责声明 →',
        'asis.title': '打开免责声明 / As-Is Waiver',
        'disclaimer.title': '免责声明 / As-Is Waiver',
        'disclaimer.subtitle': '责任免除与使用条款确认。版本 {version}。',
        'disclaimer.body':
          '本软件按“现状”（AS IS）提供，不附带任何明示或暗示的保证。开发者与作者在任何情况下均不对因使用、安装或本扩展运行异常、模型权重管理以及与 CUDA/Vulkan 子系统交互而产生的任何直接、间接、附带、偶然或惩罚性损害承担责任（包括但不限于：数据丢失、硬件故障、组件过热、系统不稳定或业务过程中断）。\n\n所有内存分配、上下文卸载及底层驱动交互操作均由用户自行承担风险（at your own risk）。我们已进行内部测试，未发现破坏性影响，但您仍需对任何可能的后果承担全部责任。',
        'disclaimer.version': '文档版本：{version}',
        'disclaimer.accept': '接受 / Accept',
        'disclaimer.accepting': '正在接受…',
        'disclaimer.later': '稍后',
        'disclaimer.gate': '模型下载与启动已被阻止：请接受免责声明（Disclaimer / As-Is Waiver）。',
        'disclaimer.open': '阅读并接受',
        'disclaimer.accepted': '条款已接受',
        'disclaimer.acceptedNotice': '免责声明已接受，模型下载与启动已解锁。',
        'mm.title': '多模态',
        'mm.subtitle': '带 mmproj 投影器的本地 llama-server：图像在您自己的硬件上处理，不经过云服务。',
        'mm.enabled': '多模态',
        'mm.enabled.hint': '关闭后模型走纯文本路径，不再查找投影器。',
        'mm.enabled.on': '启用 Vision',
        'mm.resourceMode': '资源计算',
        'mm.resourceMode.hint': '显存或内存不足时，自动模式会把上下文缩减到安全值。',
        'mm.resourceMode.auto': '自动（推荐上下文）',
        'mm.resourceMode.manual': '手动（按设置）',
        'mm.engine.build': '引擎构建版本',
        'mm.engine.build.hint': '从 llama.cpp 发布页下载哪种 llama-server。',
        'mm.engine.build.auto': '自动（按平台与 CUDA）',
        'mm.engine.build.cuda13': 'CUDA 13 — RTX 50xx',
        'mm.engine.build.cuda12': 'CUDA 12 — 兼容性',
        'mm.engine.build.vulkan': 'Vulkan — NVIDIA / AMD / Intel',
        'mm.engine.build.cpu': 'CPU — 不使用 GPU',
        'mm.imagesMax': '单次请求图像数',
        'mm.imagesMax.hint': '每次请求在上下文中预留多少张图像。',
        'mm.mmprojOnGpu': '投影器放在 GPU',
        'mm.mmprojOnGpu.hint': '如果投影器放不进显存，请关闭：它将留在内存中。',
        'mm.mmprojOnGpu.on': '将投影器保留在显存',
        'mm.section.engine': 'llama-server 引擎',
        'mm.section.projector': '投影器（mmproj）',
        'mm.section.resources': '多模态请求资源',
        'mm.engine.status.installed': '引擎已安装',
        'mm.engine.status.missing': '引擎未安装',
        'mm.engine.status.installing': '正在安装',
        'mm.engine.status.error': '安装失败',
        'mm.engine.status.cancelled': '安装已取消',
        'mm.engine.platform': '平台：{platform}',
        'mm.engine.installedAt': '已安装：{variant} · 压缩包 {size}',
        'mm.engine.selected': '已选构建：{variant}',
        'mm.engine.cudaDlls': '引擎目录中找到 CUDA DLL：{count} 个',
        'mm.engine.installing': '下载 {percent}%',
        'mm.engine.install': '安装引擎',
        'mm.engine.cancel': '取消',
        'mm.engine.remove': '删除',
        'mm.engine.removing': '正在删除…',
        'mm.engine.done': 'llama-server 已安装。',
        'mm.engine.cancelled': '安装已取消。',
        'mm.engine.error': '安装错误：{error}',
        'mm.engine.stage.resolve': '正在确定 llama.cpp 版本…',
        'mm.engine.stage.download': '正在下载 {file} · {received} / {total}',
        'mm.engine.stage.extract': '正在解压压缩包…',
        'mm.engine.stage.done': '完成',
        'mm.engine.removed': '引擎已删除，磁盘空间已释放。',
        'mm.engine.err.start': '无法启动引擎安装。',
        'mm.engine.err.cancel': '当前没有安装任务。',
        'mm.engine.err.remove': '无法删除引擎。',
        'mm.proj.found': '已找到投影器',
        'mm.proj.none': '未选择投影器',
        'mm.proj.meta': '大小 {size} · {mode}',
        'mm.proj.manual': '手动选择',
        'mm.proj.auto': '自动找到',
        'mm.proj.hint': '模型旁边没有 mmproj-*.gguf：请手动选择，或从仓库下载。',
        'mm.proj.path': '投影器路径',
        'mm.proj.path.hint': 'mmproj-*.gguf 文件的完整路径。留空则在模型旁自动查找。',
        'mm.proj.path.placeholder': '例如 F:\\models\\gemma-4\\mmproj-F16.gguf',
        'mm.proj.check': '检查',
        'mm.proj.checking': '正在检查…',
        'mm.proj.pick': '选择文件…',
        'mm.proj.pickFile': '使用此文件',
        'mm.proj.choose': '选择',
        'mm.proj.reset': '重置',
        'mm.proj.checked': '已读取投影器：{name} · {size}',
        'mm.proj.checkFailed': '检查失败：{error}',
        'mm.proj.scan': '查找投影器',
        'mm.proj.scanning': '正在查找…',
        'mm.proj.candidates': '候选：{count}',
        'mm.proj.noCandidates': '模型旁边没有找到 mmproj-*.gguf 文件。',
        'mm.proj.compatible': '兼容',
        'mm.proj.incompatible': '不兼容',
        'mm.proj.score': '匹配度 {score}%',
        'mm.proj.selectedNotice': '已为该模型保存投影器。',
        'mm.proj.resetNotice': '已重置手动选择，恢复自动查找。',
        'mm.proj.noModel': '请先选择模型，才能配置投影器。',
        'mm.proj.download': '下载投影器',
        'mm.proj.downloadNotice': '已开始下载投影器：{file}',
        'mm.res.vram': '显存 {need} / {avail} GB',
        'mm.res.ram': '内存 {need} / {avail} GB',
        'mm.res.parts': 'KV 缓存 {kv} · 投影器 {proj} · MTDA 缓冲 {media}',
        'mm.res.projSplit': '投影器：显存 {vram} · 内存 {ram}',
        'mm.res.mediaTokens': '媒体令牌：图像 {visual}',
        'mm.res.context': '上下文：已用 {total} / {capacity} 令牌',
        'mm.res.contextParts': 'system {system} · 历史 {history} · 当前 {current} · 媒体 {media} · 输出 {reserved}',
        'mm.res.contextSizes': '请求 {requested} · 实际 {actual} · 推荐 {recommended}',
        'mm.res.oom': '按当前计算，请求放不进可用内存：加载时可能 OOM。',
        'mm.res.approximate': '模型架构未知——部分数值为估算。',
        'mm.res.applyRecommended': '应用推荐上下文',
        'mm.res.applied': '上下文已更新：{value} 令牌。',
        'mm.res.load': '测试加载',
        'mm.res.loading': '正在加载…',
        'mm.res.unload': '卸载',
        'mm.res.unloading': '正在卸载…',
        'mm.res.none': '选择模型后会显示资源计算。',
        'mm.res.loaded': '模型已加载：{mode}，上下文 {context}。',
        'mm.res.textMode': '文本模式',
        'mm.res.serverMode': '多模态服务器',
        'mm.res.unloaded': 'llama-server 已停止，内存已释放。',
        'mm.server.title': '服务器实测数据',
        'mm.server.running': '运行中：pid {pid} · 端口 {port}',
        'mm.server.variant': '构建：{variant}',
        'mm.server.layers': 'GPU 层数：{offloaded}/{total}',
        'mm.server.buffers': '缓冲（MiB）：权重 {model} · KV {kv} · compute {compute} · MTMD {media} · host {host}',
        'mm.server.vram': '按日志统计的显存占用：{size}',
        'mm.server.stopped': '服务器未运行：仅显示估算值。',
        'mm.vision.ready': 'Vision：就绪',
        'mm.vision.projector': 'Vision：已找到投影器',
        'mm.vision.missing': 'Vision：缺少投影器',
        'mm.vision.mismatch': 'Vision：投影器不兼容',
        'mm.vision.unsupported': 'Vision：不支持',
        'mm.vision.disabled': 'Vision：已关闭',
        'mm.vision.noEngine': 'Vision：缺少引擎',
        'mm.vision.unknown': 'Vision：未验证',
        'mm.audio.unsupported': '不支持音频',
        'mm.badge.vision': 'Vision',
        'mm.status.available': '投影器可用',
        'mm.status.missing': '未找到投影器',
        'mm.status.mismatch': '投影器不兼容',
        'mm.status.unsupported': '不支持该模态',
        'mm.status.disabled': '多模态已关闭',
        'mm.pick.empty': '此文件夹中没有 .gguf 文件。',
        'mm.res.limitsUnknown.short': '硬件未检测',
        'mm.res.limitsUnknown': '请先检测硬件以计算显存/内存：当前数值是 CPU 最差情况，而不是您的显卡。',
        'mm.res.insufficient': '显存不足',
        'mm.res.insufficient.hint': '即使最小上下文也放不下。请改用更小的量化、减少 GPU 层数，或将投影器放到内存（关闭「投影器放在 GPU」）。',
        'mm.server.measured': '显存占用：{used} / {total} · 空闲 {free}',
        'mm.server.mmproj': '投影器占用显存：{size}',
        'mm.memory.engine': '引擎：llama-server（{variant}）',
        'footer': '插件：{pkg} · 设置：{file}',
      },
      es: {
        'app.title': 'Modelos GGUF locales',
        'nav.title': 'GGUF Local',
        'app.subtitle': 'Los modelos .gguf se ejecutan dentro del proceso de DSH mediante node-llama-cpp en un worker thread. Sin servidor externo, sin Ollama y sin endpoints localhost. Proveedor en la lista de modelos: {provider}.',
        'common.loading': 'Cargando ajustes…',
        'common.yes': 'sí',
        'common.no': 'no',
        'common.hide': 'Ocultar',
        'common.cancel': 'Cancelar',
        'common.close': 'Cerrar',
        'common.refresh': 'Actualizar',
        'lang.label': 'Idioma',
        'lang.auto': 'Auto (idioma de DSH)',
        'section.hardware': '1. Hardware, modo de cálculo y recursos',
        'section.dirs': '2. Directorios',
        'section.params': '3. Carga y generación',
        'section.catalog': '4. Catálogo de modelos',
        'section.search': '5. Buscar modelos en Hugging Face',
        'section.installed': '6. Modelos instalados ({count})',
        'field.computeMode': 'Modo de cálculo',
        'field.preset': 'Perfil',
        'field.profile': 'Configuración',
        'field.quant': 'Cuantización',
        'field.modelsDir': 'Directorio de modelos',
        'field.cacheDir': 'Directorio de caché',
        'field.context': 'Contexto, tokens',
        'field.gpuLayers': 'Capas en GPU',
        'field.kvCache': 'Caché KV',
        'field.vramReserve': 'Reserva de VRAM, MB',
        'field.vramReserve.hint': 'VRAM que el estimador deja al sistema y a otras aplicaciones.',
        'field.threads': 'Hilos de CPU',
        'field.threads.hint': '0 — detección automática',
        'field.temperature': 'Temperatura',
        'field.maxTokens': 'Máximo de tokens',
        'field.repeatPenalty': 'Penalización por repetición',
        'field.repeatPenalty.hint': '1 — desactivada; 1,12 evita los bucles de repetición. Se miran los últimos 64 tokens.',
        'btn.detect': 'Detectar hardware',
        'btn.detecting': 'Detectando…',
        'btn.browse': 'Examinar…',
        'btn.up': '↑ Subir',
        'btn.pickFolder': 'Usar esta carpeta',
        'btn.download': 'Descargar',
        'btn.downloading': 'Descargando {percent}%',
        'btn.select': 'Seleccionar',
        'btn.selected': 'Seleccionado',
        'btn.delete': 'Eliminar',
        'btn.deleting': 'Eliminando…',
        'btn.rescan': 'Reescanear',
        'btn.rescanning': 'Escaneando…',
        'btn.search': 'Buscar',
        'btn.searching': 'Buscando…',
        'btn.autoFit': 'Ajuste automático',
        'btn.planning': 'Ajustando…',
        'btn.forceDownload': 'Descargar igualmente',
        'btn.forceSelect': 'Seleccionar igualmente',
        'preset.potato.label': 'Básico (CPU)',
        'preset.potato.summary': 'Sin GPU o ≤ 4 GB de VRAM: inferencia en CPU, contexto corto, Q4_K_M.',
        'preset.vram8.label': '8 GB de VRAM (RTX 5060 y similares)',
        'preset.vram8.summary': 'Todas las capas en GPU, flash attention, contexto 32k, reserva de 1536 MB de VRAM.',
        'preset.vram12.label': '12+ GB de VRAM',
        'preset.vram12.summary': 'Contexto 64k, Q4_K_M / Q6_K, flash attention, reserva de 1024 MB de VRAM.',
        'mode.auto.label': 'Auto',
        'mode.auto.hint': 'node-llama-cpp elige el mejor backend disponible (CUDA → Vulkan → CPU).',
        'mode.cuda.label': 'GPU (CUDA)',
        'mode.cuda.hint': 'CUDA primero. Si el paquete precompilado @node-llama-cpp/win-x64-cuda es incompatible, no se compila nada (build: never) y el motor prueba Vulkan al instante y luego CPU.',
        'mode.vulkan.label': 'GPU (Vulkan)',
        'mode.vulkan.hint': 'Solo backend Vulkan. Funciona en NVIDIA, AMD e Intel, normalmente más lento que CUDA.',
        'mode.hybrid.label': 'Híbrido (GPU + CPU)',
        'mode.hybrid.hint': 'Parte de las capas en GPU y el resto en RAM: rescata modelos que no caben en VRAM.',
        'mode.cpu.label': 'Solo CPU',
        'mode.cpu.hint': 'La GPU no se usa en absoluto. El modelo completo vive en RAM.',
        'status.ok': 'Cabe (OK)',
        'status.tight': 'Cabe al límite / Híbrido GPU+RAM',
        'status.no': 'No cabe',
        'est.noData': 'Estimación no disponible: faltan datos del hardware. Pulse «Detectar hardware».',
        'est.meta': 'contexto {context} · caché KV {kv} · capas en GPU {layers}/{total}',
        'est.parts': 'Pesos {weights} · caché KV {kv} · sobrecoste {overhead}',
        'est.vram': 'VRAM {need} / {avail} GB',
        'est.ram': 'RAM {need} / {avail} GB',
        'est.left': 'Quedará: VRAM {vram} · RAM {ram}. Libre ahora: VRAM {freeVram} (reserva {reserve}), RAM {freeRam}.',
        'est.approximate': 'Arquitectura desconocida: la caché KV se estima con valores medios, las cifras son aproximadas.',
        'est.kvDowngraded': 'La caché KV se cuenta como f16: la cuantización q8_0 requiere flash attention.',
        'est.reason.vram': 'VRAM: se necesitan {need}, disponibles {avail} (libres {free} menos reserva {reserve})',
        'est.reason.vramShort': 'VRAM: se necesitan {need}, disponibles {avail}',
        'est.reason.ram': 'RAM: se necesitan {need}, disponibles {avail}',
        'est.reason.tight': 'Menos del 10% de VRAM o del 15% de RAM libres: habrá paginación y ralentizaciones.',
        'modal.title': 'El modelo no cabe',
        'modal.body': '{label}{quant} con contexto {context} no cabe en los recursos libres.',
        'modal.needVram': 'VRAM necesaria: {need} GB · disponible: {avail} GB',
        'modal.needRam': 'RAM necesaria: {need} GB · disponible: {avail} GB',
        'modal.parts': 'Pesos {weights} + caché KV {kv} + sobrecoste {overhead}',
        'modal.planTitle': 'Ajuste automático propuesto',
        'modal.planSummary': 'Resultado: {quant} · contexto {context} · modo {mode} → VRAM {vram} GB, RAM {ram} GB',
        'plan.context': 'Contexto reducido: {from} → {to}',
        'plan.quant': 'Cuantización más ligera: {from} → {to}',
        'plan.mode.cpu': 'Activado «Solo CPU»: el modelo completo en RAM',
        'plan.mode.hybrid': 'Activado Híbrido (GPU + CPU): parte de las capas quedan en RAM',
        'plan.mode.other': 'Modo de cálculo: {mode}',
        'plan.none': 'La configuración actual ya cabe',
        'notice.auto': 'Ajuste automático: {changes} → {quant}, contexto {context}, modo {mode}. VRAM {vram} GB, RAM {ram} GB.',
        'hw.notDetected': 'El hardware aún no se ha detectado. Pulse «Detectar hardware».',
        'hw.gpu': 'GPU',
        'hw.gpuNotFound': 'no encontrada (solo CPU)',
        'hw.backend': 'backend: {active} · compilación: {build} · aceleración: {accelerated}',
        'hw.gpuFoundNoBackend': 'nvidia-smi ve una GPU, pero el backend GPU no arrancó: instale @node-llama-cpp/win-x64-cuda o active Vulkan.',
        'hw.vram': 'VRAM',
        'hw.totalFree': '{total} GB en total · {free} GB libres',
        'hw.used': 'usados {used} GB',
        'hw.ram': 'RAM',
        'hw.osSees': 'el sistema ve {total} GB',
        'hw.cpu': 'CPU',
        'hw.cpuCores': '{cores} núcleos · {threads} hilos',
        'hw.cpuThreads': '{threads} hilos',
        'hw.cpuInference': 'hilos de inferencia: {threads}',
        'hw.backends': 'Backends disponibles',
        'hw.noBackends': 'no se encontraron paquetes @node-llama-cpp/*',
        'hw.python': 'Python para cálculo',
        'hw.pythonFound': '{version} ({command}) · torch: {torch}',
        'hw.pythonTorch': '{version} · CUDA disponible',
        'hw.pythonNoTorch': 'no instalado',
        'hw.pythonCuda': ' · CUDA disponible',
        'hw.pythonNoCuda': ' · CUDA no disponible',
        'hw.pythonMissing': 'Python no está en PATH: el cálculo usará solo herramientas internas',
        'hw.gpuProcesses': 'Usan la GPU ahora',
        'hw.noGpuProcesses': 'sin procesos CUDA activos',
        'hw.nvidiaMissing': 'nvidia-smi no disponible',
        'hw.ramProcesses': 'Mayor consumo de RAM',
        'hw.noProcesses': 'lista de procesos no disponible',
        'hw.devices': 'Dispositivos (nvidia-smi)',
        'hw.deviceLine': '{name} · {free} de {total} GB libres',
        'hw.memoryLoaded': 'En memoria: {model} (~{used} de VRAM ocupada)',
        'hw.memoryNone': 'En memoria: ninguna modelo activa (la VRAM está libre)',
        'hw.memoryUnknown': 'En memoria: desconocido — el motor aún no se inició',
        'btn.unload': 'Descargar modelo de la VRAM',
        'btn.unloading': 'Descargando…',
        'notice.unloaded': 'Modelo descargado de la memoria: la VRAM y el archivo quedan libres. La próxima generación lo cargará de nuevo.',
        'notice.unloadIdle': 'No había ninguna modelo activa — la memoria ya estaba libre.',
        'search.placeholder': 'Search models on HF — p. ej. qwen3 coder gguf',
        'search.empty': 'No se encontró nada para «{query}».',
        'search.empty.filtered': 'No se encontró nada para «{query}» en {range}. Pulse «Todos» o amplíe el rango.',
        'search.summary': 'Repositorios GGUF encontrados: {count}. Los tamaños vienen de ?blobs=true; se filtran mmproj y MTP.',
        'search.stats': '{downloads} descargas · {likes} ♥',
        'search.params': 'Parámetros',
        'search.params.all': 'Todos',
        'search.params.small': 'Hasta 2B',
        'search.params.mid': '2B–5B',
        'search.params.midHint': 'Óptimo para 8 GB',
        'search.params.large': '6B–9B',
        'search.params.min': 'Mín., B',
        'search.params.max': 'Máx., B',
        'search.params.range': '{min}–{max}B',
        'search.params.upTo': 'hasta {max}B',
        'search.params.from': 'desde {min}B',
        'search.sort': 'Ordenar por',
        'search.sort.trending': 'Tendencia',
        'search.sort.downloads': 'Descargas',
        'search.filters.note': 'La petición lleva filter=gguf: solo repositorios GGUF, sin safetensors. El rango se comprueba con num_parameters y con el campo gguf.total de la respuesta.',
        'models.none': 'No se encontraron archivos .gguf. Descargue un modelo arriba o coloque el archivo en el directorio de modelos.',
        'models.into': 'La descarga va directamente al directorio de modelos: {dir}',
        'models.selected': 'Modelo seleccionado: {name}',
        'models.notSelected': 'Ningún modelo seleccionado. Elija un modelo instalado en la sección 6: aquí aparecerá el cálculo de si cabe.',
        'delete.title': '¿Eliminar el modelo?',
        'delete.body': 'El archivo del modelo se borrará del disco y no se podrá recuperar.',
        'delete.file': 'Archivo: {file}',
        'delete.free': 'Se liberará en el disco: {size}',
        'delete.folder': 'La carpeta vacía también se eliminará: {dir}',
        'delete.selected': 'Este modelo está seleccionado para el chat: la selección se restablecerá.',
        'delete.loaded': 'Si el modelo está cargado ahora, primero se descarga de la memoria: la VRAM se libera y el archivo se desbloquea.',
        'delete.warn': 'La eliminación es irreversible: habrá que descargar el modelo de nuevo.',
        'delete.confirm': 'Eliminar archivo',
        'delete.done': 'Modelo eliminado. Liberados {size}.',
        'download.progress': '{received} de {total} ({percent}%)',
        'download.done': 'Listo',
        'download.cancelled': 'Cancelado',
        'download.error': 'Error: {error}',
        'dirs.envNote': 'HF_HOME, HUGGINGFACE_HUB_CACHE y LLAMA_CPP_CACHE_DIR apuntan al directorio de caché: {dir}',
        'picker.reading': 'Leyendo el directorio…',
        'picker.noDirs': 'Sin subdirectorios',
        'picker.gguf': 'Archivos .gguf en esta carpeta: {count}',
        'checkbox.flash': 'Flash attention (menos VRAM para la caché KV y el búfer de cálculo)',
        'checkbox.python': 'Añadir al prompt del sistema la sugerencia de usar Python en la terminal para cálculos exactos',
        'checkbox.langLock': 'Responder estrictamente en el idioma del usuario (sin caracteres ni ideogramas ajenos)',
        'kv.q8': 'q8_0 (más económico)',
        'kv.f16': 'f16 (más preciso)',
        'gpuLayers.auto': 'auto',
        'gpuLayers.cpu': '0 (CPU)',
        'gpuLayers.all': 'todas',
        'cuda.title': 'CUDA Runtime (12 / 13)',
        'cuda.subtitle': 'Instalador de CUDA Runtime para Windows x64 integrado: elija el conjunto de DLL — CUDA 13 (cudart64_13, cublas64_13, cublasLt64_13), CUDA 12 (cudart64_12, cublas64_12, cublasLt64_12) o ambos. Los wheels se descargan de PyPI y se extraen sin pip, cmake ni Visual Studio.',
        'cuda.status.label': 'Estado',
        'cuda.status.installed': 'instalado',
        'cuda.status.found': 'encontrado en una carpeta',
        'cuda.status.partial': 'conjunto de DLL incompleto',
        'cuda.status.missing': 'no encontrado — se usa Vulkan o CPU',
        'cuda.dlls': 'DLL: {present} de {total}',
        'cuda.missing': 'faltan: {list}',
        'cuda.engineCuda': 'el motor ya funciona con CUDA',
        'cuda.gpuNoCuda': 'nvidia-smi ve una GPU, pero el backend CUDA no arrancó: instale el runtime abajo.',
        'cuda.mode.label': 'Ubicación',
        'cuda.mode.plugin': 'Carpeta del plugin (prioridad)',
        'cuda.mode.custom': 'Carpeta propia',
        'cuda.mode.plugin.hint': 'Aislado: las DLL solo se ven dentro de DSH mediante process.env.PATH; el PATH del sistema no cambia.',
        'cuda.mode.custom.hint': 'Cualquier carpeta del disco. Opcionalmente se añade al PATH de usuario de Windows.',
        'cuda.dir': 'Carpeta de CUDA',
        'cuda.free': 'Libre en {drive}: {free}',
        'cuda.freeTight': 'Libre en {drive}: {free} — se necesitan al menos {need}.',
        'cuda.freeSystemWarn': 'Disco C: con menos de 3 GB libres: mejor elija F: u otro disco que no sea C.',
        'cuda.download': 'Descargar CUDA 12 (~770 MB)',
        'cuda.download.cuda13': 'Descargar CUDA 13 (~770 MB)',
        'cuda.download.cuda12': 'Descargar CUDA 12 (~770 MB)',
        'cuda.download.both': 'Descargar CUDA 12 + 13 (~1,5 GB)',
        'cuda.downloading': 'Descargando {percent}%',
        'cuda.cancel': 'Cancelar instalación',
        'cuda.stage.resolve': 'Resolviendo paquetes de PyPI…',
        'cuda.stage.download': 'Descargando {file} · {received} de {total}',
        'cuda.stage.extract': 'Extrayendo DLL del wheel…',
        'cuda.stage.apply': 'Actualizando PATH y reiniciando la caché del motor…',
        'cuda.stage.detect': 'Volviendo a detectar la GPU…',
        'cuda.done': 'CUDA Runtime instalado, estado de la GPU actualizado.',
        'cuda.cancelled': 'Instalación cancelada.',
        'cuda.error': 'Error de instalación: {error}',
        'cuda.err.noSpace': 'No hay espacio suficiente en {drive}: libre {free}, se necesitan {need}. Elija otro disco: mejor F: o cualquier disco que no sea C.',
        'cuda.err.systemDrive': 'Disco C: con menos de 3 GB libres: la instalación puede fallar. Mejor elija F: u otro disco que no sea C.',
        'cuda.err.busy': 'Ya hay una instalación de CUDA en curso.',
        'cuda.scan': 'Buscar DLL existentes',
        'cuda.scanning': 'Buscando DLL…',
        'cuda.scan.empty': 'No se encontraron DLL de CUDA 12/13 (cudart64_*, cublas64_*, cublasLt64_*) listas. Indique una carpeta manualmente.',
        'cuda.scan.found': 'Carpetas con DLL: {count}',
        'cuda.scan.use': 'Usar',
        'cuda.scan.active': 'activa',
        'cuda.scan.partial': 'conjunto incompleto',
        'cuda.addUserPath': 'Añadir al PATH de usuario de Windows',
        'cuda.addUserPath.hint': 'Solo para carpeta propia: [Environment]::SetEnvironmentVariable("Path", …, "User").',
        'cuda.set.label': 'Conjunto de DLL a descargar',
        'cuda.set.cuda13': 'CUDA 13 — RTX 50xx y drivers nuevos',
        'cuda.set.cuda12': 'CUDA 12 — compatibilidad y respaldo',
        'cuda.set.both': 'CUDA 12 + 13 — ambos conjuntos (6 DLL)',
        'cuda.set.hint': 'CUDA 13 es el motor rápido principal para RTX 50xx y drivers recientes; CUDA 12 es la compatibilidad de respaldo. «Ambos» descarga las seis DLL: ~1,6 GB por conjunto, ~3,2 GB para los dos.',
        'cuda.sets.label': 'Preparación de los conjuntos',
        'cuda.set.status': '{label}: {present}/{total}',
        'cuda.set.short13': 'CUDA 13',
        'cuda.set.short12': 'CUDA 12',
        'tabs.settings': 'Ajustes',
        'tabs.docs': 'Documentación',
        'docs.title': 'Guía de usuario',
        'docs.subtitle': 'Presets, parámetros de caché KV, gestión de VRAM y búsqueda de modelos: guía concisa basada en docs/DETAIL.md.',
        'docs.loading': 'Cargando documentación…',
        'docs.reload': 'Recargar documento',
        'docs.error': 'No se pudo leer la documentación: {error}',
        'docs.empty': 'El archivo de documentación está vacío.',
        'docs.source': 'Fuente: {path}',
        'asis.strong': '⚠️ Importante / Disclaimer (AS IS):',
        'asis.short':
          'El software se proporciona «TAL CUAL» (AS IS) sin garantías de ningún tipo. Los autores no se hacen responsables de fallos, pérdida de datos ni daños en el hardware: todo se hace bajo su propio riesgo.',
        'asis.more': 'Abrir el Waiver completo →',
        'asis.title': 'Abrir el Descargo de responsabilidad / As-Is Waiver',
        'disclaimer.title': 'Descargo de responsabilidad / As-Is Waiver',
        'disclaimer.subtitle': 'Exención de responsabilidad y aceptación de condiciones. Revisión {version}.',
        'disclaimer.body':
          'Este software se proporciona "TAL CUAL" (AS IS), sin garantías de ningún tipo, expresas o implícitas. Los desarrolladores y autores no serán responsables en ningún caso de los daños directos, indirectos, incidentales, consecuentes, especiales o punitivos (incluidos, entre otros: pérdida de datos, fallos de hardware, sobrecalentamiento de componentes, inestabilidad del sistema o interrupción de procesos de negocio) que se deriven del uso, la instalación o el funcionamiento incorrecto de esta extensión, de la gestión de pesos de modelos o de la interacción con los subsistemas CUDA/Vulkan.\n\nTodas las operaciones de asignación de memoria, descarga de contexto y trabajo con controladores de bajo nivel se realizan bajo su propio riesgo (at your own risk). Hemos realizado pruebas internas en las que no se observaron efectos destructivos; no obstante, usted asume la plena responsabilidad por cualquier consecuencia posible.',
        'disclaimer.version': 'Revisión del documento: {version}',
        'disclaimer.accept': 'Aceptar / Accept',
        'disclaimer.accepting': 'Aceptando…',
        'disclaimer.later': 'Más tarde',
        'disclaimer.gate': 'La descarga y el inicio de modelos están bloqueados: acepte el Descargo de responsabilidad / As-Is Waiver.',
        'disclaimer.open': 'Leer y aceptar',
        'disclaimer.accepted': 'Condiciones aceptadas',
        'disclaimer.acceptedNotice': 'Descargo de responsabilidad aceptado. La descarga y el inicio de modelos están habilitados.',
        'mm.title': 'Multimodalidad',
        'mm.subtitle': 'llama-server local con proyector mmproj: las imágenes se procesan en su propio hardware, sin servicios en la nube.',
        'mm.enabled': 'Multimodalidad',
        'mm.enabled.hint': 'Desactivado: los modelos usan la ruta de texto y los proyectores no se buscan.',
        'mm.enabled.on': 'Activar Vision',
        'mm.resourceMode': 'Cálculo de recursos',
        'mm.resourceMode.hint': 'El modo automático recorta el contexto a un valor seguro si falta VRAM o RAM.',
        'mm.resourceMode.auto': 'Automático (contexto recomendado)',
        'mm.resourceMode.manual': 'Manual (según los ajustes)',
        'mm.engine.build': 'Compilación del motor',
        'mm.engine.build.hint': 'Qué llama-server descargar de las versiones de llama.cpp.',
        'mm.engine.build.auto': 'Automático (plataforma y CUDA)',
        'mm.engine.build.cuda13': 'CUDA 13 — RTX 50xx',
        'mm.engine.build.cuda12': 'CUDA 12 — compatibilidad',
        'mm.engine.build.vulkan': 'Vulkan — NVIDIA / AMD / Intel',
        'mm.engine.build.cpu': 'CPU — sin GPU',
        'mm.imagesMax': 'Imágenes por petición',
        'mm.imagesMax.hint': 'Cuántas imágenes reservar en el contexto por petición.',
        'mm.mmprojOnGpu': 'Proyector en GPU',
        'mm.mmprojOnGpu.hint': 'Desactívelo si el proyector no cabe en la VRAM: se quedará en la RAM.',
        'mm.mmprojOnGpu.on': 'Mantener el proyector en VRAM',
        'mm.section.engine': 'Motor llama-server',
        'mm.section.projector': 'Proyector (mmproj)',
        'mm.section.resources': 'Recursos de la petición multimodal',
        'mm.engine.status.installed': 'Motor instalado',
        'mm.engine.status.missing': 'Motor no instalado',
        'mm.engine.status.installing': 'Instalando',
        'mm.engine.status.error': 'Error de instalación',
        'mm.engine.status.cancelled': 'Instalación cancelada',
        'mm.engine.platform': 'Plataforma: {platform}',
        'mm.engine.installedAt': 'Instalado: {variant} · archivo {size}',
        'mm.engine.selected': 'Compilación elegida: {variant}',
        'mm.engine.cudaDlls': 'DLL de CUDA junto al motor: {count}',
        'mm.engine.installing': 'Descargando {percent}%',
        'mm.engine.install': 'Instalar motor',
        'mm.engine.cancel': 'Cancelar',
        'mm.engine.remove': 'Eliminar',
        'mm.engine.removing': 'Eliminando…',
        'mm.engine.done': 'llama-server está instalado.',
        'mm.engine.cancelled': 'Instalación cancelada.',
        'mm.engine.error': 'Error de instalación: {error}',
        'mm.engine.stage.resolve': 'Determinando la versión de llama.cpp…',
        'mm.engine.stage.download': 'Descargando {file} · {received} de {total}',
        'mm.engine.stage.extract': 'Extrayendo el archivo…',
        'mm.engine.stage.done': 'Listo',
        'mm.engine.removed': 'Motor eliminado, espacio en disco liberado.',
        'mm.engine.err.start': 'No se pudo iniciar la instalación del motor.',
        'mm.engine.err.cancel': 'No hay ninguna instalación en curso.',
        'mm.engine.err.remove': 'No se pudo eliminar el motor.',
        'mm.proj.found': 'Proyector encontrado',
        'mm.proj.none': 'Proyector no seleccionado',
        'mm.proj.meta': 'Tamaño {size} · {mode}',
        'mm.proj.manual': 'elegido manualmente',
        'mm.proj.auto': 'encontrado automáticamente',
        'mm.proj.hint': 'No hay ningún mmproj-*.gguf junto al modelo: elíjalo manualmente o descárguelo del repositorio.',
        'mm.proj.path': 'Ruta del proyector',
        'mm.proj.path.hint': 'Ruta completa al archivo mmproj-*.gguf. Vacío significa búsqueda automática junto al modelo.',
        'mm.proj.path.placeholder': 'Por ejemplo, F:\\models\\gemma-4\\mmproj-F16.gguf',
        'mm.proj.check': 'Comprobar',
        'mm.proj.checking': 'Comprobando…',
        'mm.proj.pick': 'Elegir archivo…',
        'mm.proj.pickFile': 'Usar este archivo',
        'mm.proj.choose': 'Elegir',
        'mm.proj.reset': 'Restablecer',
        'mm.proj.checked': 'Proyector leído: {name} · {size}',
        'mm.proj.checkFailed': 'La comprobación falló: {error}',
        'mm.proj.scan': 'Buscar proyectores',
        'mm.proj.scanning': 'Buscando…',
        'mm.proj.candidates': 'Candidatos: {count}',
        'mm.proj.noCandidates': 'No se encontraron archivos mmproj-*.gguf junto al modelo.',
        'mm.proj.compatible': 'compatible',
        'mm.proj.incompatible': 'no compatible',
        'mm.proj.score': 'coincidencia {score}%',
        'mm.proj.selectedNotice': 'Proyector guardado para este modelo.',
        'mm.proj.resetNotice': 'Selección manual restablecida: vuelve la búsqueda automática.',
        'mm.proj.noModel': 'Elija un modelo para configurar el proyector.',
        'mm.proj.download': 'Descargar proyector',
        'mm.proj.downloadNotice': 'Descarga del proyector iniciada: {file}',
        'mm.res.vram': 'VRAM {need} / {avail} GB',
        'mm.res.ram': 'RAM {need} / {avail} GB',
        'mm.res.parts': 'Caché KV {kv} · proyector {proj} · búferes MTDA {media}',
        'mm.res.projSplit': 'Proyector: VRAM {vram} · RAM {ram}',
        'mm.res.mediaTokens': 'Tokens de medios: imágenes {visual}',
        'mm.res.context': 'Contexto: {total} de {capacity} tokens usados',
        'mm.res.contextParts': 'system {system} · historial {history} · actual {current} · medios {media} · salida {reserved}',
        'mm.res.contextSizes': 'Solicitado {requested} · real {actual} · recomendado {recommended}',
        'mm.res.oom': 'El cálculo no encaja la petición en la memoria disponible: puede haber OOM al cargar.',
        'mm.res.approximate': 'Se desconoce la arquitectura del modelo: algunas cifras son aproximadas.',
        'mm.res.applyRecommended': 'Aplicar contexto recomendado',
        'mm.res.applied': 'Contexto actualizado: {value} tokens.',
        'mm.res.load': 'Probar carga',
        'mm.res.loading': 'Cargando…',
        'mm.res.unload': 'Descargar',
        'mm.res.unloading': 'Descargando…',
        'mm.res.none': 'El cálculo de recursos aparece al elegir un modelo.',
        'mm.res.loaded': 'Modelo cargado: {mode}, contexto {context}.',
        'mm.res.textMode': 'modo texto',
        'mm.res.serverMode': 'servidor multimodal',
        'mm.res.unloaded': 'llama-server detenido, memoria liberada.',
        'mm.server.title': 'Medido por el servidor',
        'mm.server.running': 'En ejecución: pid {pid} · puerto {port}',
        'mm.server.variant': 'Compilación: {variant}',
        'mm.server.layers': 'Capas en GPU: {offloaded}/{total}',
        'mm.server.buffers': 'Búferes, MiB: pesos {model} · KV {kv} · compute {compute} · MTMD {media} · host {host}',
        'mm.server.vram': 'VRAM usada según los registros: {size}',
        'mm.server.stopped': 'El servidor no está en ejecución: solo estimaciones.',
        'mm.vision.ready': 'Vision: listo',
        'mm.vision.projector': 'Vision: proyector encontrado',
        'mm.vision.missing': 'Vision: sin proyector',
        'mm.vision.mismatch': 'Vision: proyector incompatible',
        'mm.vision.unsupported': 'Vision: no compatible',
        'mm.vision.disabled': 'Vision: desactivado',
        'mm.vision.noEngine': 'Vision: falta el motor',
        'mm.vision.unknown': 'Vision: sin verificar',
        'mm.audio.unsupported': 'Audio no compatible',
        'mm.badge.vision': 'Vision',
        'mm.status.available': 'el proyector encaja',
        'mm.status.missing': 'proyector no encontrado',
        'mm.status.mismatch': 'proyector incompatible',
        'mm.status.unsupported': 'modalidad no compatible',
        'mm.status.disabled': 'multimodalidad desactivada',
        'mm.pick.empty': 'No hay archivos .gguf en esta carpeta.',
        'mm.res.limitsUnknown.short': 'Hardware no detectado',
        'mm.res.limitsUnknown': 'Detecte el hardware para calcular la VRAM/RAM: ahora se muestra el peor caso de CPU, no su GPU.',
        'mm.res.insufficient': 'VRAM insuficiente',
        'mm.res.insufficient.hint': 'Ni siquiera el contexto mínimo cabe. Use un cuantizado menor, menos capas en GPU o deje el proyector en la RAM (desactive «Proyector en GPU»).',
        'mm.server.measured': 'VRAM usada: {used} de {total} · libre {free}',
        'mm.server.mmproj': 'Proyector en VRAM: {size}',
        'mm.memory.engine': 'Motor: llama-server ({variant})',
        'footer': 'Plugin: {pkg} · ajustes: {file}',
      },
    }

    const LANGS = [
      { id: 'ru', label: 'Русский' },
      { id: 'en', label: 'English' },
      { id: 'zh', label: '中文' },
      { id: 'es', label: 'Español' },
    ]

    function normalizeLang(value: any): string {
      const tag = String(value || '').toLowerCase()
      if (tag.startsWith('ru')) return 'ru'
      if (tag.startsWith('zh')) return 'zh'
      if (tag.startsWith('es')) return 'es'
      return 'en'
    }

    function resolveLang(uiLang: any, dshActive: any): string {
      if (uiLang === 'ru' || uiLang === 'en' || uiLang === 'zh' || uiLang === 'es') return uiLang
      return normalizeLang(dshActive)
    }

    function translate(lang: string, key: string, vars?: any): string {
      const table = DICT[lang] || DICT.en
      let template = table[key]
      if (template === undefined) template = DICT.en[key]
      if (template === undefined) template = key
      if (!vars) return template
      return String(template).replace(/\{(\w+)\}/g, (match: string, name: string) =>
        name in vars ? String(vars[name]) : match,
      )
    }

    /* ------------------------------------------------------------ утилиты */

    function urlFor(pathname: string): string {
      return new URL(`${API}/${pathname}`, document.baseURI).href
    }

    async function readJson(response: any): Promise<any> {
      const text = await response.text()
      if (!text) return null
      try {
        return JSON.parse(text)
      } catch {
        return { error: text }
      }
    }

    async function getJson(pathname: string): Promise<any> {
      // no-store: /state опрашивается ради живых счётчиков VRAM/RAM, и ответ
      // из кэша браузера показывал бы старую занятую память.
      const response = await fetch(urlFor(pathname), {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      const payload = await readJson(response)
      if (!response.ok) throw new Error((payload && payload.error) || `HTTP ${response.status}`)
      return payload
    }

    async function postJson(pathname: string, body: any): Promise<any> {
      const response = await fetch(urlFor(pathname), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      const payload = await readJson(response)
      if (!response.ok) throw new Error((payload && payload.error) || `HTTP ${response.status}`)
      return payload
    }

    /**
     * Единицы размера по активному языку карточки. Кириллица остаётся только
     * для русского: в английском, китайском и испанском интерфейсе карточка
     * показывает MB/GB. Язык выставляет SettingsCard при каждом рендере, до
     * того как отрисуются вложенные карточки.
     */
    const SIZE_UNITS: any = {
      ru: ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'],
      en: ['B', 'KB', 'MB', 'GB', 'TB'],
      zh: ['B', 'KB', 'MB', 'GB', 'TB'],
      es: ['B', 'KB', 'MB', 'GB', 'TB'],
    }
    let unitsLang = 'en'

    function formatBytes(value: any, digits = 1): string {
      const bytes = Number(value) || 0
      if (bytes <= 0) return '—'
      const units = SIZE_UNITS[unitsLang] || SIZE_UNITS.en
      let index = 0
      let size = bytes
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
      }
      const fixed = size >= 100 || index === 0 ? 0 : size >= 10 ? 1 : digits
      return `${size.toFixed(fixed)} ${units[index]}`
    }

    function formatGb(value: any): string {
      const bytes = Number(value) || 0
      if (bytes <= 0) return '0'
      const gb = bytes / GiB
      return gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)
    }

    function message(error: any): string {
      return String((error && error.message) || error || 'error')
    }

    /** Поле «млрд параметров» → число; пустое или мусор → null (без границы). */
    function billionsOf(value: any): number | null {
      const text = String(value == null ? '' : value).replace(',', '.').trim()
      if (!text) return null
      const parsed = Number(text)
      if (!Number.isFinite(parsed) || parsed <= 0) return null
      return Math.min(2000, Math.round(parsed * 100) / 100)
    }

    function keyOf(repo: any, file: any): string {
      return `${String(repo || '')}/${String(file || '')}`
    }

    /* --------------------------------------------------------------- тема */

    function readDark(): boolean {
      try {
        const bg = window.getComputedStyle(document.body).backgroundColor
        const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(String(bg || ''))
        if (match) {
          const luminance = (0.299 * Number(match[1]) + 0.587 * Number(match[2]) + 0.114 * Number(match[3])) / 255
          if (luminance < 0.5) return true
          if (luminance > 0.62) return false
        }
      } catch {
        /* тема недоступна — падаем на prefers-color-scheme */
      }
      try {
        return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
      } catch {
        return true
      }
    }

    function useDark(): boolean {
      const [dark, setDark] = React.useState(readDark)
      React.useEffect(() => {
        const update = (): void => setDark(readDark())
        let observer: any = null
        try {
          observer = window.MutationObserver ? new window.MutationObserver(update) : null
          if (observer) {
            observer.observe(document.documentElement, {
              attributes: true,
              attributeFilter: ['class', 'style', 'data-theme'],
            })
          }
        } catch {
          observer = null
        }
        let media: any = null
        try {
          media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
          if (media && media.addEventListener) media.addEventListener('change', update)
        } catch {
          media = null
        }
        const timer = setInterval(update, 4000)
        return () => {
          try {
            if (observer) observer.disconnect()
          } catch {
            /* уже отключён */
          }
          try {
            if (media && media.removeEventListener) media.removeEventListener('change', update)
          } catch {
            /* уже отписан */
          }
          clearInterval(timer)
        }
      }, [])
      return dark
    }

    /** Активный язык интерфейса DSH: сервис locale, иначе <html lang>. */
    function useDshLocale(getLocale: any): string {
      const read = (): string => {
        try {
          const runtime = getLocale ? getLocale() : null
          const snapshot = runtime && runtime.getLocale ? runtime.getLocale() : null
          if (snapshot && snapshot.active) return String(snapshot.active)
        } catch {
          /* сервис ещё не поднялся */
        }
        try {
          if (document.documentElement && document.documentElement.lang) return String(document.documentElement.lang)
        } catch {
          /* нет документа */
        }
        return 'en'
      }
      const [active, setActive] = React.useState(read)
      React.useEffect(() => {
        let runtime: any = null
        try {
          runtime = getLocale ? getLocale() : null
        } catch {
          runtime = null
        }
        const update = (): void => setActive(read())
        update()
        if (!runtime || !runtime.subscribe) return undefined
        let off: any = null
        try {
          off = runtime.subscribe(update)
        } catch {
          off = null
        }
        return () => {
          try {
            if (off) off()
          } catch {
            /* уже отписан */
          }
        }
      }, [getLocale])
      return active
    }

    function palette(dark: boolean): any {
      return {
        dark,
        text: dark ? '#e9e9ec' : '#16181d',
        muted: dark ? 'rgba(230,230,236,0.62)' : 'rgba(24,26,31,0.62)',
        faint: dark ? 'rgba(230,230,236,0.42)' : 'rgba(24,26,31,0.45)',
        line: dark ? '1px solid rgba(255,255,255,0.15)' : '1px solid rgba(0,0,0,0.13)',
        lineSoft: dark ? '1px solid rgba(255,255,255,0.08)' : '1px solid rgba(0,0,0,0.07)',
        soft: dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
        panel: dark ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.025)',
        field: dark ? '#1b1e24' : '#ffffff',
        fieldText: dark ? '#e9e9ec' : '#16181d',
        fieldBorder: dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.18)',
        accent: '#3b82f6',
        ok: dark ? '#34d399' : '#0f7b4f',
        warn: dark ? '#fbbf24' : '#a15c07',
        bad: dark ? '#f87171' : '#b91c1c',
      }
    }

    function makeStyles(c: any): any {
      const field = {
        padding: '6px 8px',
        fontSize: 12,
        lineHeight: 1.35,
        color: c.fieldText,
        background: c.field,
        border: `1px solid ${c.fieldBorder}`,
        borderRadius: 6,
        outline: 'none',
        colorScheme: c.dark ? 'dark' : 'light',
        fontFamily: 'inherit',
        width: '100%',
        boxSizing: 'border-box' as const,
      }
      return {
        field,
        root: { display: 'flex', flexDirection: 'column' as const, gap: 18, padding: '4px 2px 24px' },
        header: { display: 'flex', flexDirection: 'column' as const, gap: 4 },
        headerRow: { display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' as const },
        title: { fontSize: 16, fontWeight: 600, color: c.text },
        subtitle: { fontSize: 12, color: c.muted, lineHeight: 1.5 },
        section: { display: 'flex', flexDirection: 'column' as const, gap: 10 },
        sectionTitle: { fontSize: 13, fontWeight: 600, letterSpacing: 0.2, color: c.text },
        grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 },
        row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const },
        label: { fontSize: 11, fontWeight: 600, letterSpacing: 0.3, textTransform: 'uppercase' as const, color: c.muted },
        hint: { fontSize: 11, color: c.faint, lineHeight: 1.45 },
        button: {
          padding: '6px 10px',
          fontSize: 12,
          color: c.text,
          background: c.soft,
          border: `1px solid ${c.fieldBorder}`,
          borderRadius: 6,
          cursor: 'pointer',
          whiteSpace: 'nowrap' as const,
          fontFamily: 'inherit',
        },
        buttonPrimary: {
          padding: '6px 12px',
          fontSize: 12,
          fontWeight: 600,
          color: '#fff',
          background: c.accent,
          border: '1px solid transparent',
          borderRadius: 6,
          cursor: 'pointer',
          whiteSpace: 'nowrap' as const,
          fontFamily: 'inherit',
        },
        buttonGhost: {
          padding: '4px 8px',
          fontSize: 11,
          color: c.text,
          background: 'transparent',
          border: c.line,
          borderRadius: 6,
          cursor: 'pointer',
          whiteSpace: 'nowrap' as const,
          fontFamily: 'inherit',
        },
        /**
         * Опасное действие: сплошная красная кнопка для подтверждения в
         * модальном окне. Тёмно-красный фон держит белый текст читаемым и в
         * светлой, и в тёмной теме.
         */
        buttonDanger: {
          padding: '6px 12px',
          fontSize: 12,
          fontWeight: 600,
          color: '#fff',
          background: c.dark ? '#b91c1c' : '#dc2626',
          border: '1px solid transparent',
          borderRadius: 6,
          cursor: 'pointer',
          whiteSpace: 'nowrap' as const,
          fontFamily: 'inherit',
        },
        /** Красная рамка для кнопки на карточке: заметно, но не перекрывает «Выбрать». */
        buttonDangerGhost: {
          padding: '6px 10px',
          fontSize: 12,
          color: c.bad,
          background: 'transparent',
          border: `1px solid ${c.bad}`,
          borderRadius: 6,
          cursor: 'pointer',
          whiteSpace: 'nowrap' as const,
          fontFamily: 'inherit',
        },
        card: {
          border: c.line,
          borderRadius: 8,
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column' as const,
          gap: 8,
          background: c.panel,
        },
        cardTitle: { fontSize: 13, fontWeight: 600, color: c.text },
        cardMeta: { fontSize: 11, color: c.muted },
        /** Тег с числом параметров: «1.5B», «4B», «7B» — как бейдж на HF. */
        paramTag: {
          fontSize: 10,
          fontWeight: 700,
          lineHeight: 1.5,
          letterSpacing: 0.2,
          color: c.text,
          background: c.soft,
          border: c.lineSoft,
          borderRadius: 999,
          padding: '0 7px',
          whiteSpace: 'nowrap' as const,
        },
        mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, color: c.muted },
        progress: { height: 6, borderRadius: 3, background: c.soft, overflow: 'hidden' as const },
        progressBar: { height: '100%', background: c.accent, transition: 'width .2s linear' },
        meter: { height: 5, borderRadius: 3, background: c.soft, overflow: 'hidden' as const, minWidth: 90, flex: '1 1 90px' },
        error: {
          border: `1px solid ${c.bad}`,
          borderRadius: 6,
          padding: '8px 10px',
          fontSize: 12,
          color: c.bad,
          whiteSpace: 'pre-wrap' as const,
        },
        list: { display: 'flex', flexDirection: 'column' as const, gap: 6 },
        picker: {
          border: c.line,
          borderRadius: 8,
          padding: 10,
          display: 'flex',
          flexDirection: 'column' as const,
          gap: 8,
          background: c.soft,
        },
        checkboxLine: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          cursor: 'pointer',
          fontSize: 12,
          color: c.text,
        },
        overlay: {
          position: 'fixed' as const,
          inset: 0,
          background: 'rgba(0,0,0,0.55)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
          zIndex: 9999,
        },
        modal: {
          width: '100%',
          maxWidth: 560,
          maxHeight: '86vh',
          overflow: 'auto' as const,
          background: c.dark ? '#14161a' : '#ffffff',
          color: c.text,
          border: c.line,
          borderRadius: 12,
          padding: 16,
          display: 'flex',
          flexDirection: 'column' as const,
          gap: 12,
          boxShadow: '0 18px 48px rgba(0,0,0,0.45)',
        },
        /* ---- вкладки «Настройки» / «Документация» ---- */
        tabs: {
          display: 'flex',
          gap: 6,
          borderBottom: c.line,
          paddingBottom: 8,
          marginTop: 2,
        },
        tab: {
          padding: '6px 12px',
          fontSize: 12,
          fontWeight: 600,
          color: c.muted,
          background: 'transparent',
          border: '1px solid transparent',
          borderRadius: 6,
          cursor: 'pointer',
          fontFamily: 'inherit',
        },
        tabActive: {
          padding: '6px 12px',
          fontSize: 12,
          fontWeight: 600,
          color: c.text,
          background: c.soft,
          border: c.line,
          borderRadius: 6,
          cursor: 'pointer',
          fontFamily: 'inherit',
        },
        /* ---- отрендеренный markdown из docs/DETAIL.md ---- */
        docs: { display: 'flex', flexDirection: 'column' as const, gap: 10 },
        docsHeader: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' as const },
        docsTitle: { fontSize: 15, fontWeight: 600, color: c.text, flex: '1 1 220px' },
        docsMeta: { fontSize: 11, color: c.faint, lineHeight: 1.45 },
        docsBody: {
          border: c.line,
          borderRadius: 10,
          padding: '14px 16px',
          background: c.panel,
          display: 'flex',
          flexDirection: 'column' as const,
          gap: 10,
        },
        docsH1: { fontSize: 19, fontWeight: 700, color: c.text, margin: '2px 0 0', lineHeight: 1.3 },
        docsH2: { fontSize: 15, fontWeight: 700, color: c.text, margin: '8px 0 0', lineHeight: 1.35 },
        docsH3: { fontSize: 13, fontWeight: 700, color: c.text, margin: '4px 0 0', lineHeight: 1.4 },
        docsP: { fontSize: 12.5, lineHeight: 1.65, color: c.text, margin: 0 },
        docsList: {
          margin: 0,
          paddingLeft: 20,
          display: 'flex',
          flexDirection: 'column' as const,
          gap: 4,
        },
        docsLi: { fontSize: 12.5, lineHeight: 1.6, color: c.text },
        docsPre: {
          margin: 0,
          padding: 10,
          background: c.dark ? 'rgba(0,0,0,0.35)' : 'rgba(0,0,0,0.05)',
          border: c.lineSoft,
          borderRadius: 8,
          overflow: 'auto' as const,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 11.5,
          lineHeight: 1.5,
          color: c.text,
          whiteSpace: 'pre' as const,
        },
        docsInlineCode: {
          padding: '1px 5px',
          borderRadius: 4,
          background: c.soft,
          border: c.lineSoft,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 11.5,
        },
        docsTable: { borderCollapse: 'collapse' as const, width: '100%', fontSize: 12, color: c.text },
        docsTh: {
          textAlign: 'left' as const,
          padding: '6px 8px',
          borderBottom: `1px solid ${c.fieldBorder}`,
          background: c.soft,
          fontWeight: 600,
          verticalAlign: 'top' as const,
        },
        docsTd: {
          padding: '6px 8px',
          borderBottom: c.lineSoft,
          verticalAlign: 'top' as const,
          lineHeight: 1.5,
        },
        docsHr: { border: 'none', borderTop: c.line, margin: '4px 0', width: '100%' },
        docsQuote: {
          margin: 0,
          padding: '7px 10px',
          borderLeft: `3px solid ${c.accent}`,
          background: c.soft,
          borderRadius: 4,
          color: c.muted,
          fontSize: 12,
          lineHeight: 1.6,
        },
        /**
         * Янтарная цитата для предупреждения «AS IS» в начале руководств:
         * рендерер выбирает её, если в тексте цитаты есть ⚠️ или AS IS.
         */
        docsQuoteWarn: {
          margin: 0,
          padding: '9px 12px',
          borderLeft: `3px solid ${c.warn}`,
          background: c.dark ? 'rgba(251,191,36,0.12)' : 'rgba(180,120,7,0.10)',
          borderRadius: 6,
          color: c.text,
          fontSize: 12,
          lineHeight: 1.6,
        },
        docsLink: { color: c.accent, textDecoration: 'none' },
        /**
         * Постоянная плашка «AS IS» над шапкой аддона: тонкая янтарная обводка
         * и мягкий янтарный фон. Клик открывает полное окно Waiver.
         */
        asIsBanner: {
          display: 'flex',
          alignItems: 'flex-start',
          gap: 8,
          padding: '7px 10px',
          border: `1px solid ${c.dark ? 'rgba(251,191,36,0.55)' : 'rgba(180,120,7,0.45)'}`,
          background: c.dark ? 'rgba(251,191,36,0.12)' : 'rgba(180,120,7,0.10)',
          borderRadius: 8,
          color: c.dark ? '#fcd34d' : '#7c4a03',
          fontSize: 11.5,
          lineHeight: 1.5,
          cursor: 'pointer',
          boxSizing: 'border-box' as const,
        },
        asIsText: { flex: '1 1 260px' },
        asIsStrong: { fontWeight: 700 },
        asIsMore: {
          whiteSpace: 'nowrap' as const,
          textDecoration: 'underline',
          fontWeight: 600,
          fontSize: 11,
        },
        /* ---- юридический дисклеймер ---- */
        disclaimerBody: {
          fontSize: 12,
          lineHeight: 1.65,
          color: c.text,
          whiteSpace: 'pre-wrap' as const,
          border: c.line,
          borderRadius: 8,
          padding: '10px 12px',
          background: c.soft,
          maxHeight: '42vh',
          overflow: 'auto' as const,
        },
        disclaimerTitle: { fontSize: 15, fontWeight: 700, color: c.text },
        disclaimerWarn: {
          border: `1px solid ${c.warn}`,
          borderRadius: 6,
          padding: '8px 10px',
          fontSize: 12,
          lineHeight: 1.5,
          color: c.warn,
        },
      }
    }

    /* --------------------------------------------------------- примитивы */

    function Field(props: any): any {
      const s = props.s
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            flex: props.flex || '1 1 180px',
            minWidth: props.minWidth || 0,
          },
        },
        h('div', { style: s.label }, props.label),
        props.children,
        props.hint ? h('div', { style: s.hint }, props.hint) : null,
      )
    }

    function Select(props: any): any {
      const s = props.s
      const c = props.c
      return h(
        'select',
        {
          style: { ...s.field, ...(props.style || {}) },
          value: props.value,
          disabled: Boolean(props.disabled),
          onChange: (event: any) => props.onChange(event.target.value),
        },
        ...(props.options || []).map((option: any) =>
          h(
            'option',
            {
              key: String(option.value),
              value: String(option.value),
              style: { backgroundColor: c.field, color: c.fieldText },
            },
            option.label,
          ),
        ),
      )
    }

    function NumberField(props: any): any {
      const s = props.s
      const [draft, setDraft] = React.useState(String(props.value ?? ''))
      React.useEffect(() => {
        setDraft(String(props.value ?? ''))
      }, [props.value])
      const commit = (): void => {
        const parsed = Number(draft)
        if (Number.isFinite(parsed)) props.onCommit(parsed)
        else setDraft(String(props.value ?? ''))
      }
      return h('input', {
        type: 'number',
        min: props.min,
        max: props.max,
        step: props.step,
        value: draft,
        disabled: Boolean(props.disabled),
        style: { ...s.field, ...(props.style || {}) },
        onChange: (event: any) => setDraft(event.target.value),
        onBlur: commit,
        onKeyDown: (event: any) => {
          if (event.key === 'Enter') commit()
        },
      })
    }

    function CheckboxLine(props: any): any {
      const s = props.s
      return h(
        'label',
        { style: s.checkboxLine },
        h('input', {
          type: 'checkbox',
          checked: Boolean(props.checked),
          onChange: (event: any) => props.onChange(event.target.checked),
        }),
        h('span', null, props.text),
      )
    }

    function Badge(props: any): any {
      const c = props.c
      const color = props.status === 'ok' ? c.ok : props.status === 'tight' ? c.warn : props.status === 'no' ? c.bad : c.muted
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            fontWeight: 600,
            padding: '2px 8px',
            borderRadius: 999,
            color,
            border: `1px solid ${color}`,
            whiteSpace: 'nowrap' as const,
          },
        },
        props.label,
      )
    }

    function Meter(props: any): any {
      const c = props.c
      const total = Number(props.total) || 0
      const used = Math.max(0, Number(props.used) || 0)
      const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0
      const color = percent > 100 ? c.bad : percent > 85 ? c.warn : c.ok
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%' } },
        h('div', { style: props.s.meter }, h('div', { style: { height: '100%', width: `${Math.min(100, percent)}%`, background: color } })),
        h('div', { style: { ...props.s.cardMeta, minWidth: 118, textAlign: 'right' as const } }, props.caption),
      )
    }

    /* ------------------------------------------------------ блок расчёта */

    /** Причины отказа считаем на клиенте, чтобы они были на языке интерфейса. */
    function estimateReasons(t: any, estimate: any): string[] {
      const reasons: string[] = []
      if (estimate.vramBytes > estimate.vramAvailBytes) {
        reasons.push(
          estimate.vramReserveBytes > 0
            ? t('est.reason.vram', {
                need: formatGb(estimate.vramBytes),
                avail: formatGb(estimate.vramAvailBytes),
                free: formatGb(estimate.vramFreeBytes),
                reserve: formatGb(estimate.vramReserveBytes),
              })
            : t('est.reason.vramShort', {
                need: formatGb(estimate.vramBytes),
                avail: formatGb(estimate.vramAvailBytes),
              }),
        )
      }
      if (estimate.ramBytes > estimate.ramAvailBytes) {
        reasons.push(
          t('est.reason.ram', {
            need: formatGb(estimate.ramBytes),
            avail: formatGb(estimate.ramAvailBytes),
          }),
        )
      }
      if (estimate.status === 'tight' && !reasons.length) reasons.push(t('est.reason.tight'))
      return reasons
    }

    function EstimateView(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const estimate = props.estimate
      if (!estimate) return h('div', { style: s.cardMeta }, t('est.noData'))

      const vramLeft = Math.max(0, estimate.vramAvailBytes - estimate.vramBytes)
      const ramLeft = Math.max(0, estimate.ramAvailBytes - estimate.ramBytes)

      if (props.compact) {
        return h(
          'div',
          { style: { ...s.row, gap: 8 } },
          h(
            'div',
            { style: s.cardMeta },
            `${t('est.vram', { need: formatGb(estimate.vramBytes), avail: formatGb(estimate.vramAvailBytes) })} · ${t('est.ram', { need: formatGb(estimate.ramBytes), avail: formatGb(estimate.ramAvailBytes) })}`,
          ),
          h(Badge, { s, c, status: estimate.status, label: t(`status.${estimate.status}`) }),
        )
      }

      const reasons = estimateReasons(t, estimate)

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h(
          'div',
          { style: { ...s.row, gap: 8 } },
          h(Badge, { s, c, status: estimate.status, label: t(`status.${estimate.status}`) }),
          h(
            'div',
            { style: s.cardMeta },
            t('est.meta', {
              context: estimate.contextSize,
              kv: formatBytes(estimate.kvCacheBytes),
              layers: estimate.offloadLayers,
              total: estimate.totalLayers,
            }),
          ),
        ),
        h(
          'div',
          { style: s.cardMeta },
          t('est.parts', {
            weights: formatBytes(estimate.weightsBytes),
            kv: formatBytes(estimate.kvCacheBytes),
            overhead: formatBytes(estimate.overheadBytes),
          }),
        ),
        h(Meter, {
          s,
          c,
          total: estimate.vramAvailBytes,
          used: estimate.vramBytes,
          caption: t('est.vram', { need: formatGb(estimate.vramBytes), avail: formatGb(estimate.vramAvailBytes) }),
        }),
        h(Meter, {
          s,
          c,
          total: estimate.ramAvailBytes,
          used: estimate.ramBytes,
          caption: t('est.ram', { need: formatGb(estimate.ramBytes), avail: formatGb(estimate.ramAvailBytes) }),
        }),
        h(
          'div',
          { style: s.hint },
          t('est.left', {
            vram: formatBytes(vramLeft),
            ram: formatBytes(ramLeft),
            freeVram: formatBytes(estimate.vramFreeBytes),
            reserve: formatBytes(estimate.vramReserveBytes),
            freeRam: formatBytes(estimate.ramFreeBytes),
          }),
        ),
        estimate.approximate ? h('div', { style: s.hint }, t('est.approximate')) : null,
        estimate.kvCacheRequested === 'q8_0' && estimate.kvCacheEffective === 'f16'
          ? h('div', { style: s.hint }, t('est.kvDowngraded'))
          : null,
        reasons.length
          ? h(
              'div',
              { style: { ...s.hint, color: estimate.status === 'no' ? c.bad : c.warn } },
              ...reasons.map((reason: string, index: number) => h('div', { key: index }, reason)),
            )
          : null,
      )
    }

    function describeChange(t: any, change: any): string {
      if (!change) return ''
      if (change.code === 'context') return t('plan.context', { from: change.from, to: change.to })
      if (change.code === 'quant') return t('plan.quant', { from: change.from, to: change.to })
      if (change.code === 'mode') {
        if (change.to === 'cpu') return t('plan.mode.cpu')
        if (change.to === 'hybrid') return t('plan.mode.hybrid')
        return t('plan.mode.other', { mode: t(`mode.${change.to}.label`) })
      }
      return t('plan.none')
    }

    /* ------------------------------------------------------- модальное окно */

    function FitModal(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const modal = props.modal
      const estimate = modal.estimate
      const plan = props.plan

      return h(
        'div',
        { style: s.overlay, onClick: (event: any) => { if (event.target === event.currentTarget) props.onCancel() } },
        h(
          'div',
          { style: s.modal },
          h('div', { style: { fontSize: 15, fontWeight: 600 } }, t('modal.title')),
          h(
            'div',
            { style: s.subtitle },
            t('modal.body', {
              label: modal.label,
              quant: modal.quant ? ` · ${modal.quant}` : '',
              context: estimate.contextSize,
            }),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: s.cardMeta }, t('modal.needVram', { need: formatGb(estimate.vramBytes), avail: formatGb(estimate.vramAvailBytes) })),
            h('div', { style: s.cardMeta }, t('modal.needRam', { need: formatGb(estimate.ramBytes), avail: formatGb(estimate.ramAvailBytes) })),
            h('div', { style: s.cardMeta }, t('modal.parts', {
              weights: formatBytes(estimate.weightsBytes),
              kv: formatBytes(estimate.kvCacheBytes),
              overhead: formatBytes(estimate.overheadBytes),
            })),
            ...estimateReasons(t, estimate).map((reason: string, index: number) =>
              h('div', { key: index, style: { fontSize: 12, color: c.bad } }, reason),
            ),
          ),
          plan
            ? h(
                'div',
                { style: { ...s.picker, gap: 4 } },
                h('div', { style: s.label }, t('modal.planTitle')),
                ...(plan.changes || []).map((change: any, index: number) =>
                  h('div', { key: index, style: { fontSize: 12 } }, `• ${describeChange(t, change)}`),
                ),
                h(
                  'div',
                  { style: s.cardMeta },
                  t('modal.planSummary', {
                    quant: plan.quant,
                    context: plan.contextSize,
                    mode: t(`mode.${plan.computeMode}.label`),
                    vram: formatGb(plan.estimate.vramBytes),
                    ram: formatGb(plan.estimate.ramBytes),
                  }),
                ),
              )
            : null,
          h(
            'div',
            { style: { ...s.row, justifyContent: 'flex-end' } },
            h('button', { style: s.button, onClick: props.onCancel }, t('common.cancel')),
            h(
              'button',
              { style: s.button, onClick: props.onPlan, disabled: props.busy },
              props.busy === 'plan' ? t('btn.planning') : t('btn.autoFit'),
            ),
            h('button', { style: s.buttonPrimary, onClick: props.onForce }, modal.kind === 'select' ? t('btn.forceSelect') : t('btn.forceDownload')),
          ),
        ),
      )
    }

    /* -------------------------------------------- модальное окно удаления */

    /**
     * Подтверждение удаления установленной модели.
     *
     * Оформлено как окно предупреждения о нехватке VRAM: тот же оверлей, та же
     * рамка и те же строки с цифрами. Показываем имя файла и сколько места
     * освободится — этого достаточно, чтобы решение было осознанным.
     */
    function DeleteModal(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const model = props.model
      const relative = String(model.relative || model.name || '')
      // Подпапка внутри modelsDir: она тоже исчезнет, если опустеет.
      const folder = relative.replace(/[\\/][^\\/]*$/, '')
      const inSubfolder = Boolean(folder) && folder !== relative

      return h(
        'div',
        {
          style: s.overlay,
          onClick: (event: any) => {
            if (event.target === event.currentTarget && !props.busy) props.onCancel()
          },
        },
        h(
          'div',
          { style: s.modal },
          h('div', { style: { fontSize: 15, fontWeight: 600 } }, t('delete.title')),
          h('div', { style: s.subtitle }, t('delete.body')),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: s.cardMeta }, t('delete.file', { file: relative })),
            h('div', { style: s.cardMeta }, t('delete.free', { size: formatBytes(model.size) })),
            inSubfolder ? h('div', { style: s.cardMeta }, t('delete.folder', { dir: folder })) : null,
            props.selected ? h('div', { style: s.cardMeta }, t('delete.selected')) : null,
          ),
          h('div', { style: s.hint }, t('delete.loaded')),
          h('div', { style: { ...s.hint, color: c.bad } }, t('delete.warn')),
          props.error ? h('div', { style: s.error }, props.error) : null,
          h(
            'div',
            { style: { ...s.row, justifyContent: 'flex-end' } },
            h('button', { style: s.button, onClick: props.onCancel, disabled: Boolean(props.busy) }, t('common.cancel')),
            h(
              'button',
              { style: s.buttonDanger, onClick: props.onConfirm, disabled: Boolean(props.busy) },
              props.busy ? t('btn.deleting') : t('delete.confirm'),
            ),
          ),
        ),
      )
    }

    /* ------------------------------------------- документация и дисклеймер */

    /**
     * Инлайн-разметка markdown: **жирный**, `код` и [ссылки](url).
     *
     * Возвращаются React-элементы, а не HTML-строка: файл `docs/DETAIL.md`
     * читается с диска, но в DOM он попадает только через React, поэтому
     * произвольный HTML из документа не исполняется.
     */
    function renderInline(text: string, s: any, c: any, prefix: string): any[] {
      const nodes: any[] = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g
      let last = 0
      let index = 0
      let match: RegExpExecArray | null = null
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index))
        const token = match[0]
        const key = `${prefix}-${index}`
        index += 1
        if (token.startsWith('**') && token.endsWith('**')) {
          nodes.push(h('strong', { key }, token.slice(2, -2)))
        } else if (token.startsWith('`') && token.endsWith('`')) {
          nodes.push(h('code', { key, style: s.docsInlineCode }, token.slice(1, -1)))
        } else {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
          if (link) {
            nodes.push(
              h(
                'a',
                { key, href: link[2], target: '_blank', rel: 'noreferrer noopener', style: s.docsLink },
                link[1],
              ),
            )
          } else {
            nodes.push(token)
          }
        }
        last = pattern.lastIndex
      }
      if (last < text.length) nodes.push(text.slice(last))
      return nodes
    }

    /** Строка начинает новый блок markdown (заголовок, список, таблица…). */
    function isMarkdownBlockStart(line: string): boolean {
      return (
        /^\s*#{1,6}\s+/.test(line) ||
        /^\s*```/.test(line) ||
        /^\s*([-*]|\d+\.)\s+/.test(line) ||
        /^\s*\|/.test(line) ||
        /^\s*>/.test(line) ||
        /^\s*(-{3,}|\*{3,})\s*$/.test(line)
      )
    }

    /**
     * Минимальный markdown-рендерер без внешних зависимостей.
     *
     * Поддерживает то, что реально есть в `docs/DETAIL.md`: заголовки, списки,
     * таблицы, блоки кода, цитаты, горизонтальные линии и инлайн-разметку.
     */
    function renderMarkdown(markdown: string, s: any, c: any): any[] {
      const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
      const blocks: any[] = []
      let i = 0
      let key = 0
      const nextKey = (): string => `md-${key++}`

      while (i < lines.length) {
        const line = lines[i]
        if (!line.trim()) {
          i += 1
          continue
        }

        if (/^\s*```/.test(line)) {
          const code: string[] = []
          i += 1
          while (i < lines.length && !/^\s*```/.test(lines[i])) {
            code.push(lines[i])
            i += 1
          }
          if (i < lines.length) i += 1
          blocks.push(h('pre', { key: nextKey(), style: s.docsPre }, h('code', null, code.join('\n'))))
          continue
        }

        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading) {
          const level = Math.min(3, heading[1].length)
          const style = level === 1 ? s.docsH1 : level === 2 ? s.docsH2 : s.docsH3
          const tag = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3'
          blocks.push(h(tag, { key: nextKey(), style }, ...renderInline(heading[2].trim(), s, c, nextKey())))
          i += 1
          continue
        }

        if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
          blocks.push(h('hr', { key: nextKey(), style: s.docsHr }))
          i += 1
          continue
        }

        if (/^\s*\|/.test(line)) {
          const rows: string[] = []
          while (i < lines.length && /^\s*\|/.test(lines[i])) {
            rows.push(lines[i])
            i += 1
          }
          const cells = rows.map((row) =>
            row
              .trim()
              .replace(/^\|/, '')
              .replace(/\|$/, '')
              .split('|')
              .map((cell) => cell.trim()),
          )
          const header = cells[0] || []
          const body = cells.slice(1).filter((row) => !row.every((cell) => /^:?-{2,}:?$/.test(cell)))
          blocks.push(
            h(
              'table',
              { key: nextKey(), style: s.docsTable },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  ...header.map((cell, index) =>
                    h('th', { key: `th-${index}`, style: s.docsTh }, ...renderInline(cell, s, c, `th-${index}`)),
                  ),
                ),
              ),
              h(
                'tbody',
                null,
                ...body.map((row, rowIndex) =>
                  h(
                    'tr',
                    { key: `tr-${rowIndex}` },
                    ...row.map((cell, index) =>
                      h(
                        'td',
                        { key: `td-${rowIndex}-${index}`, style: s.docsTd },
                        ...renderInline(cell, s, c, `td-${rowIndex}-${index}`),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )
          continue
        }

        if (/^\s*[-*]\s+/.test(line)) {
          const items: string[] = []
          while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*[-*]\s+/, ''))
            i += 1
          }
          blocks.push(
            h(
              'ul',
              { key: nextKey(), style: s.docsList },
              ...items.map((item, index) =>
                h('li', { key: `li-${index}`, style: s.docsLi }, ...renderInline(item, s, c, `li-${index}`)),
              ),
            ),
          )
          continue
        }

        if (/^\s*\d+\.\s+/.test(line)) {
          const items: string[] = []
          while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
            i += 1
          }
          blocks.push(
            h(
              'ol',
              { key: nextKey(), style: s.docsList },
              ...items.map((item, index) =>
                h('li', { key: `li-${index}`, style: s.docsLi }, ...renderInline(item, s, c, `li-${index}`)),
              ),
            ),
          )
          continue
        }

        if (/^\s*>/.test(line)) {
          const quote: string[] = []
          while (i < lines.length && /^\s*>/.test(lines[i])) {
            quote.push(lines[i].replace(/^\s*>\s?/, ''))
            i += 1
          }
          const quoteText = quote.join(' ')
          // Плашка «AS IS» в начале руководств рисуется янтарной цитатой:
          // узнаём её по маркеру ⚠️ или по словам AS IS / КАК ЕСТЬ.
          const warn = /⚠️|AS IS|As-Is|As Is|КАК ЕСТЬ|原样|TAL CUAL/i.test(quoteText)
          blocks.push(
            h(
              'blockquote',
              { key: nextKey(), style: warn ? s.docsQuoteWarn : s.docsQuote },
              ...renderInline(quoteText, s, c, nextKey()),
            ),
          )
          continue
        }

        const paragraph: string[] = [line.trim()]
        i += 1
        while (i < lines.length && lines[i].trim() && !isMarkdownBlockStart(lines[i])) {
          paragraph.push(lines[i].trim())
          i += 1
        }
        blocks.push(
          h('p', { key: nextKey(), style: s.docsP }, ...renderInline(paragraph.join(' '), s, c, nextKey())),
        )
      }
      return blocks
    }

    function DocsPanel(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const docs = props.docs
      return h(
        'div',
        { style: s.docs },
        h(
          'div',
          { style: s.docsHeader },
          h('div', { style: s.docsTitle }, t('docs.title')),
          h(
            'button',
            { style: s.button, onClick: props.onReload, disabled: Boolean(docs.loading) },
            docs.loading ? t('docs.loading') : t('docs.reload'),
          ),
        ),
        h('div', { style: s.docsMeta }, t('docs.subtitle')),
        docs.loading ? h('div', { style: s.cardMeta }, t('docs.loading')) : null,
        docs.error ? h('div', { style: s.error }, t('docs.error', { error: docs.error })) : null,
        docs.path ? h('div', { style: s.docsMeta }, t('docs.source', { path: docs.path })) : null,
        docs.markdown ? h('div', { style: s.docsBody }, ...renderMarkdown(docs.markdown, s, c)) : null,
        !docs.loading && !docs.error && !docs.markdown ? h('div', { style: s.cardMeta }, t('docs.empty')) : null,
      )
    }

    /**
     * Постоянная плашка-дисклеймер «AS IS» над шапкой аддона.
     *
     * Видна всегда и на всех языках (ru/en/zh/es), клик открывает полное окно
     * Waiver с кнопками «Принять» и «Позже». Это краткая юридическая выжимка,
     * а не замена полному тексту: она не блокирует действия, а напоминает о
     * рисках рядом с заголовком.
     */
    function AsIsBanner(props: any): any {
      const s = props.s
      const t = props.t
      const open = (): void => {
        if (typeof props.onOpen === 'function') props.onOpen()
      }
      return h(
        'div',
        {
          style: s.asIsBanner,
          role: 'note',
          tabIndex: 0,
          title: t('asis.title'),
          onClick: open,
          onKeyDown: (event: any) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              open()
            }
          },
        },
        h('span', { style: { flex: '0 0 auto', fontSize: 13, lineHeight: 1.4 } }, '⚠️'),
        h(
          'div',
          { style: s.asIsText },
          h('span', { style: s.asIsStrong }, t('asis.strong')),
          ' ',
          h('span', null, t('asis.short')),
        ),
        h('span', { style: s.asIsMore }, t('asis.more')),
      )
    }

    function DisclaimerModal(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      return h(
        'div',
        { style: s.overlay },
        h(
          'div',
          { style: { ...s.modal, maxWidth: 680, borderColor: c.warn } },
          h('div', { style: s.disclaimerTitle }, t('disclaimer.title')),
          h('div', { style: s.subtitle }, t('disclaimer.subtitle', { version: props.version })),
          h('div', { style: s.disclaimerBody }, t('disclaimer.body')),
          h('div', { style: s.hint }, t('disclaimer.version', { version: props.version })),
          h(
            'div',
            { style: { ...s.row, justifyContent: 'flex-end' } },
            h(
              'button',
              { style: s.button, onClick: props.onLater, disabled: Boolean(props.busy) },
              t('disclaimer.later'),
            ),
            h(
              'button',
              { style: s.buttonPrimary, onClick: props.onAccept, disabled: Boolean(props.busy) },
              props.busy ? t('disclaimer.accepting') : t('disclaimer.accept'),
            ),
          ),
        ),
      )
    }

    /* ------------------------------------------------------- карточка модели */

    function ModelCard(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const item = props.item
      const quants = item.quants || []
      const option = quants.find((entry: any) => entry.quant === props.selectedQuant) || quants[0] || null
      const estimate = option ? option.estimate || props.estimates[keyOf(item.repo, option.file)] : null
      const job = option ? props.jobs.find((entry: any) => entry.file === option.file) : null
      const percent = job && job.total > 0 ? Math.min(100, Math.round((job.received / job.total) * 100)) : 0
      const installed = Boolean(option && (option.installed || props.installedFiles.indexOf(option.file) >= 0))

      return h(
        'div',
        { style: s.card },
        h(
          'div',
          { style: { ...s.row, alignItems: 'flex-end', gap: 10 } },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 190px', minWidth: 150 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const } },
              h('div', { style: s.cardTitle }, item.label),
              item.paramsBadge
                ? h('span', { style: s.paramTag, title: t('search.params') }, item.paramsBadge)
                : null,
            ),
            h('div', { style: s.cardMeta }, `${item.params || ''}${item.repo ? ` · ${item.repo}` : ''}`),
            /* Мультимодальность установленной модели: дополнительная строка,
               остальная вёрстка карточки не меняется. */
            h(MmBadges, { c, t, multimodal: item.multimodal }),
          ),
          h(
            'div',
            { style: { flex: '0 1 150px', minWidth: 130 } },
            h(Select, {
              s,
              c,
              value: option ? option.quant : '',
              options: quants.map((entry: any) => ({ value: entry.quant, label: entry.quant })),
              onChange: (value: string) => props.onQuantChange(value),
            }),
          ),
          h(
            'div',
            { style: { flex: '0 1 120px', minWidth: 96 } },
            h('div', { style: { ...s.cardMeta, ...s.mono, textAlign: 'right' as const } }, option ? formatBytes(option.size) : '—'),
          ),
          h(
            'div',
            { style: { flex: '0 1 auto' } },
            estimate ? h(Badge, { s, c, status: estimate.status, label: t(`status.${estimate.status}`) }) : h('span', { style: s.cardMeta }, '—'),
          ),
          installed
            ? h('button', { style: s.buttonPrimary, onClick: () => props.onSelect() }, t('btn.select'))
            : h(
                'button',
                {
                  style: s.buttonPrimary,
                  disabled: Boolean(job && job.status === 'running'),
                  onClick: () => props.onDownload(),
                },
                job && job.status === 'running' ? t('btn.downloading', { percent }) : t('btn.download'),
              ),
        ),

        /* Проекторы из того же репозитория HF: качаются общим механизмом
           загрузок, прогресс виден в списке загрузок и на карточке модели. */
        item.mmproj && item.mmproj.length && props.onDownloadProjector
          ? h(
              'div',
              { style: { ...s.row, gap: 6 } },
              h('div', { style: { ...s.label, flex: '0 0 auto' } }, t('mm.proj.download')),
              ...item.mmproj.map((entry: any) =>
                h(
                  'button',
                  {
                    key: entry.name,
                    style: s.button,
                    disabled: props.busy === 'mm-proj-download',
                    title: entry.name,
                    onClick: () => props.onDownloadProjector(item.repo, entry.name, entry.size),
                  },
                  `${entry.name} (${formatBytes(entry.size)})`,
                ),
              ),
            )
          : null,

        h(EstimateView, { s, c, t, estimate, compact: true }),

        item.note ? h('div', { style: s.cardMeta }, item.note) : null,

        job
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: s.progress }, h('div', { style: { ...s.progressBar, width: `${job.status === 'running' ? percent : 100}%` } })),
              h(
                'div',
                { style: s.cardMeta },
                job.status === 'running'
                  ? t('download.progress', {
                      received: formatBytes(job.received),
                      total: job.total ? formatBytes(job.total) : '—',
                      percent,
                    })
                  : job.status === 'done'
                    ? t('download.done')
                    : job.status === 'cancelled'
                      ? t('download.cancelled')
                      : t('download.error', { error: job.error || '—' }),
              ),
            )
          : null,
      )
    }

    /* ------------------------------------------------------ панель железа */

    function HardwarePanel(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const hardware = props.hardware
      const environment = props.environment
      if (!hardware) return h('div', { style: s.cardMeta }, t('hw.notDetected'))

      const gpuNames = hardware.gpuNames || []
      const backends = hardware.backends || []
      const python = environment && environment.python
      const processes = environment && environment.processes

      // Живой статус памяти: снимок приходит из /state, где он читается
      // напрямую из llama.getVramState()/getRamState(), а не из кэша железа.
      const memory = props.memory || null
      const memoryModel = memory && memory.modelPath ? String(memory.modelName || memory.modelPath) : ''
      const memoryUsed = memory ? Number(memory.modelVramBytes) || Number(memory.vramUsedBytes) || 0 : 0
      const memoryText = memory
        ? memoryModel
          ? t('hw.memoryLoaded', { model: memoryModel, used: formatBytes(memoryUsed) })
          : t('hw.memoryNone')
        : t('hw.memoryUnknown')

      const cores = Number(hardware.physicalCores) || 0
      const threads = Number(hardware.logicalCores) || Number(hardware.cpuCores) || 0
      const cpuLine = cores > 0 ? t('hw.cpuCores', { cores, threads }) : t('hw.cpuThreads', { threads })

      return h(
        'div',
        { style: s.card },
        // Бейдж активной модели: видно, что реально занимает VRAM прямо сейчас.
        h(
          'div',
          { style: s.row },
          h(Badge, { s, c, status: memoryModel ? 'ok' : memory ? 'no' : 'tight', label: memoryText }),
          memory && memory.backend
            ? h('span', { style: s.cardMeta }, t('hw.backend', {
                active: memory.backend,
                build: hardware.buildType || '—',
                accelerated: memory.backend !== 'cpu' ? t('common.yes') : t('common.no'),
              }))
            : null,
        ),
        hardware.gpuDetected && !hardware.gpuAccelerated
          ? h('div', { style: { ...s.hint, color: c.warn } }, t('hw.gpuFoundNoBackend'))
          : null,
        h(
          'div',
          { style: s.grid },
          h(
            'div',
            null,
            h('div', { style: s.label }, t('hw.gpu')),
            h('div', { style: { fontSize: 12 } }, gpuNames.length ? gpuNames.join(' · ') : hardware.gpu === 'cpu' ? t('hw.gpuNotFound') : String(hardware.gpu)),
            h('div', { style: s.cardMeta }, t('hw.backend', {
              active: hardware.backend || hardware.gpu || '—',
              build: hardware.buildType || '—',
              accelerated: hardware.gpuAccelerated ? t('common.yes') : t('common.no'),
            })),
          ),
          h(
            'div',
            null,
            h('div', { style: s.label }, t('hw.vram')),
            h('div', { style: { fontSize: 12 } }, t('hw.totalFree', {
              total: formatGb(hardware.vramTotalBytes),
              free: formatGb(hardware.vramFreeBytes),
            })),
            h('div', { style: s.cardMeta }, t('hw.used', { used: formatGb(hardware.vramUsedBytes) })),
          ),
          h(
            'div',
            null,
            h('div', { style: s.label }, t('hw.ram')),
            h('div', { style: { fontSize: 12 } }, t('hw.totalFree', {
              total: formatGb(hardware.ramTotalBytes),
              free: formatGb(hardware.ramFreeBytes),
            })),
            h('div', { style: s.cardMeta }, t('hw.osSees', { total: formatGb(hardware.totalMemory) })),
          ),
          h(
            'div',
            null,
            h('div', { style: s.label }, t('hw.cpu')),
            h('div', { style: { fontSize: 12 } }, cpuLine),
            h('div', { style: s.cardMeta }, String(hardware.cpuModel || '—')),
            hardware.threads
              ? h('div', { style: s.cardMeta }, t('hw.cpuInference', { threads: hardware.threads }))
              : null,
          ),
        ),

        h(
          'div',
          null,
          h('div', { style: s.label }, t('hw.backends')),
          h(
            'div',
            { style: { ...s.row, gap: 6, marginTop: 4 } },
            ...(backends.length
              ? backends.map((name: string) =>
                  h(
                    'span',
                    {
                      key: name,
                      style: {
                        fontSize: 11,
                        padding: '2px 8px',
                        borderRadius: 999,
                        border: `1px solid ${/cuda/i.test(name) ? c.ok : /vulkan/i.test(name) ? c.warn : c.fieldBorder}`,
                        color: /cuda/i.test(name) ? c.ok : /vulkan/i.test(name) ? c.warn : c.muted,
                      },
                    },
                    name,
                  ),
                )
              : [h('span', { key: 'none', style: s.cardMeta }, t('hw.noBackends'))]),
          ),
        ),

        python
          ? h(
              'div',
              null,
              h('div', { style: s.label }, t('hw.python')),
              h(
                'div',
                { style: { fontSize: 12, marginTop: 2 } },
                python.available
                  ? `${t('hw.pythonFound', {
                      version: python.version || 'Python',
                      command: python.command,
                      torch: python.torch ? python.torchVersion || t('hw.pythonTorch', { version: '' }) : t('hw.pythonNoTorch'),
                    })}${python.cudaAvailable === true ? t('hw.pythonCuda') : python.cudaAvailable === false ? t('hw.pythonNoCuda') : ''}`
                  : t('hw.pythonMissing'),
              ),
            )
          : null,

        processes && (processes.gpu.length || processes.ram.length || (processes.gpuDevices || []).length)
          ? h(
              'div',
              { style: s.grid },
              (processes.gpuDevices || []).length
                ? h(
                    'div',
                    null,
                    h('div', { style: s.label }, t('hw.devices')),
                    ...processes.gpuDevices.map((entry: any, index: number) =>
                      h(
                        'div',
                        { key: index, style: { fontSize: 12 } },
                        t('hw.deviceLine', {
                          name: entry.name,
                          free: formatGb(entry.freeBytes),
                          total: formatGb(entry.totalBytes),
                        }),
                      ),
                    ),
                  )
                : null,
              h(
                'div',
                null,
                h('div', { style: s.label }, t('hw.gpuProcesses')),
                ...(processes.gpu.length
                  ? processes.gpu.map((entry: any, index: number) =>
                      h('div', { key: index, style: { fontSize: 12 } }, `${entry.name} · ${formatBytes(entry.usedBytes)}`),
                    )
                  : [h('div', { key: 'none', style: s.cardMeta }, processes.nvidiaSmi ? t('hw.noGpuProcesses') : t('hw.nvidiaMissing'))]),
              ),
              h(
                'div',
                null,
                h('div', { style: s.label }, t('hw.ramProcesses')),
                ...(processes.ram.length
                  ? processes.ram.slice(0, 5).map((entry: any, index: number) =>
                      h('div', { key: index, style: { fontSize: 12 } }, `${entry.name} (pid ${entry.pid}) · ${formatBytes(entry.usedBytes)}`),
                    )
                  : [h('div', { key: 'none', style: s.cardMeta }, t('hw.noProcesses'))]),
              ),
            )
          : null,
      )
    }

    /* ---------------------------------------------------- CUDA Runtime */

    /**
     * Подсекция «CUDA Runtime (12 / 13)».
     *
     * Показывает, видит ли движок CUDA, сколько места на целевом диске, куда
     * ставить runtime, готовность наборов CUDA 13 и CUDA 12, а также прогресс
     * встроенного установщика. Скачивание идёт на сервере, поэтому карточка
     * только рисует состояние из `state`.
     */
    function CudaPanel(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const cuda = props.cuda
      if (!cuda) return null

      const job = props.job || cuda.job || null
      const running = Boolean(job && job.status === 'running')
      // Выбранный набор DLL: сервер хранит его в настройках, поэтому статус,
      // свободное место и подпись кнопки всегда согласованы между собой.
      const dllSet = cuda.dllSet === 'cuda13' || cuda.dllSet === 'both' ? cuda.dllSet : 'cuda12'
      const sets = cuda.sets || {}
      const setInfo = (key: string): any => {
        const value = sets[key]
        if (value && typeof value === 'object') return value
        return { present: 0, total: 3, complete: false }
      }
      const present = Number(cuda.present) || 0
      const total = Number(cuda.total) || (dllSet === 'both' ? 6 : 3)
      const complete = Boolean(cuda.complete)
      const missing: string[] = cuda.missing || []

      const statusKey = complete
        ? cuda.mode === 'custom'
          ? 'cuda.status.found'
          : 'cuda.status.installed'
        : present > 0
          ? 'cuda.status.partial'
          : 'cuda.status.missing'
      const statusTone = complete ? 'ok' : present > 0 ? 'tight' : 'no'

      const free = Number(cuda.freeBytes) || 0
      const required = Number(cuda.requiredBytes) || 0
      const enough = free <= 0 || free >= required

      const percent = job && job.total > 0 ? Math.min(100, Math.round((job.received / job.total) * 100)) : 0
      const stageText = !job
        ? ''
        : job.status === 'done'
          ? t('cuda.done')
          : job.status === 'cancelled'
            ? t('cuda.cancelled')
            : job.status === 'error'
              ? t('cuda.error', { error: job.error || '—' })
              : t(`cuda.stage.${job.stage}`, {
                  file: job.file || '…',
                  received: formatBytes(job.received),
                  total: job.total ? formatBytes(job.total) : '—',
                })

      const scan = props.scan
      const candidates = scan && scan.ok ? scan.candidates || [] : []

      return h(
        'div',
        { style: s.card },

        h(
          'div',
          { style: s.row },
          h('div', { style: { ...s.cardTitle, flex: '1 1 auto' } }, t('cuda.title')),
          h(Badge, { s, c, status: statusTone, label: t(statusKey) }),
        ),
        h('div', { style: s.hint }, t('cuda.subtitle')),

        h(
          'div',
          { style: s.row },
          h('div', { style: s.mono, flex: '1 1 260px', wordBreak: 'break-all' }, cuda.dir || '—'),
          h('div', { style: s.cardMeta }, t('cuda.dlls', { present, total })),
        ),

        /* --- статус раздельно по CUDA 13 и CUDA 12 --- */
        h(
          'div',
          { style: s.row },
          h('div', { style: { ...s.label, flex: '0 0 auto' } }, t('cuda.sets.label')),
          ...['cuda13', 'cuda12'].map((key: string) => {
            const info = setInfo(key)
            const have = Number(info.present) || 0
            const need = Number(info.total) || 3
            const ready = have >= need
            return h(
              'span',
              {
                key,
                style: {
                  fontSize: 11,
                  fontWeight: 700,
                  padding: '1px 8px',
                  borderRadius: 999,
                  border: `1px solid ${ready ? c.ok : have > 0 ? c.warn : c.fieldBorder}`,
                  color: ready ? c.ok : have > 0 ? c.warn : c.faint,
                  background: ready
                    ? c.dark
                      ? 'rgba(52,211,153,0.12)'
                      : 'rgba(15,123,79,0.08)'
                    : 'transparent',
                  whiteSpace: 'nowrap' as const,
                },
              },
              t('cuda.set.status', {
                label: t(key === 'cuda13' ? 'cuda.set.short13' : 'cuda.set.short12'),
                present: have,
                total: need,
              }),
            )
          }),
        ),
        missing.length
          ? h('div', { style: { ...s.hint, color: present > 0 ? c.warn : c.faint } }, t('cuda.missing', { list: missing.join(', ') }))
          : null,

        cuda.engineCuda ? h('div', { style: { ...s.hint, color: c.ok } }, t('cuda.engineCuda')) : null,
        cuda.gpuDetected && !cuda.engineCuda
          ? h('div', { style: { ...s.hint, color: c.warn } }, t('cuda.gpuNoCuda'))
          : null,
        props.warn ? h('div', { style: { ...s.hint, color: c.warn } }, props.warn) : null,

        h(
          'div',
          { style: s.row },
          h(
            'div',
            { style: { ...s.cardMeta, flex: '1 1 220px' } },
            enough
              ? t('cuda.free', { drive: cuda.drive || '—', free: formatBytes(free) })
              : t('cuda.freeTight', {
                  drive: cuda.drive || '—',
                  free: formatBytes(free),
                  need: formatBytes(required),
                }),
          ),
          cuda.systemDriveTight
            ? h('div', { style: { ...s.hint, color: c.warn, flex: '1 1 260px' } }, t('cuda.freeSystemWarn'))
            : null,
        ),

        h(
          Field,
          {
            s,
            label: t('cuda.mode.label'),
            hint: cuda.mode === 'custom' ? t('cuda.mode.custom.hint') : t('cuda.mode.plugin.hint'),
          },
          h(Select, {
            s,
            c,
            value: cuda.mode === 'custom' ? 'custom' : 'plugin',
            options: [
              { value: 'plugin', label: t('cuda.mode.plugin') },
              { value: 'custom', label: t('cuda.mode.custom') },
            ],
            onChange: (value: string) => props.onModeChange(value),
          }),
        ),

        cuda.mode === 'custom'
          ? h(
              Field,
              { s, label: t('cuda.dir') },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h(
                  'div',
                  { style: s.row },
                  h('input', {
                    style: s.field,
                    value: props.dirDraft,
                    spellCheck: false,
                    onChange: (event: any) => props.onDirChange(event.target.value),
                    onBlur: () => props.onDirCommit(),
                    onKeyDown: (event: any) => {
                      if (event.key === 'Enter') props.onDirCommit()
                    },
                  }),
                  h('button', { style: s.button, onClick: () => props.onBrowse() }, t('btn.browse')),
                ),
                h(CheckboxLine, {
                  s,
                  checked: Boolean(cuda.addToUserPath),
                  onChange: (value: boolean) => props.onToggleUserPath(value),
                  text: t('cuda.addUserPath'),
                }),
                h('div', { style: s.hint }, t('cuda.addUserPath.hint')),
              ),
            )
          : h(Field, { s, label: t('cuda.dir') }, h('div', { style: { ...s.mono, wordBreak: 'break-all' } }, cuda.pluginDir || cuda.dir || '—')),

        /* --- выбор набора DLL: CUDA 13, CUDA 12 или оба --- */
        h(
          Field,
          { s, label: t('cuda.set.label'), hint: t('cuda.set.hint') },
          h(Select, {
            s,
            c,
            value: dllSet,
            options: [
              { value: 'cuda13', label: t('cuda.set.cuda13') },
              { value: 'cuda12', label: t('cuda.set.cuda12') },
              { value: 'both', label: t('cuda.set.both') },
            ],
            onChange: (value: string) => props.onSetChange(value),
          }),
        ),

        h(
          'div',
          { style: s.row },
          h(
            'button',
            { style: s.buttonPrimary, disabled: running || props.busy === 'cuda', onClick: () => props.onInstall() },
            running ? t('cuda.downloading', { percent }) : t(`cuda.download.${dllSet}`),
          ),
          running ? h('button', { style: s.button, onClick: () => props.onCancel() }, t('cuda.cancel')) : null,
          h(
            'button',
            { style: s.button, disabled: running || props.busy === 'cuda-scan', onClick: () => props.onScan() },
            props.busy === 'cuda-scan' ? t('cuda.scanning') : t('cuda.scan'),
          ),
        ),

        job
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h(
                'div',
                { style: s.progress },
                h('div', {
                  style: {
                    ...s.progressBar,
                    width: `${job.status === 'running' ? percent : 100}%`,
                    background: job.status === 'error' ? c.bad : job.status === 'cancelled' ? c.warn : c.accent,
                  },
                }),
              ),
              h('div', { style: { ...s.cardMeta, color: job.status === 'error' ? c.bad : c.muted } }, stageText),
            )
          : null,

        candidates.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              h('div', { style: s.label }, t('cuda.scan.found', { count: candidates.length })),
              ...candidates.map((item: any) =>
                h(
                  'div',
                  { key: item.dir, style: s.row },
                  h(
                    'div',
                    { style: { ...s.mono, flex: '1 1 260px', wordBreak: 'break-all' } },
                    item.active ? `${item.dir} · ${t('cuda.scan.active')}` : item.dir,
                  ),
                  h(
                    'div',
                    { style: { ...s.cardMeta, flex: '0 1 130px' } },
                    `${Number(item.presentCount) || 0} / ${Number(item.total) || 3}`,
                  ),
                  h('button', { style: s.buttonPrimary, onClick: () => props.onUse(item.dir) }, t('cuda.scan.use')),
                ),
              ),
            )
          : scan && scan.ok
            ? h('div', { style: s.cardMeta }, t('cuda.scan.empty'))
            : null,
      )
    }

    /* ---------------------------------------------------- мультимодальность */

    /**
     * Склейка пути для инлайн-пикера.
     *
     * Сервер отдаёт каталог и список имён отдельно (`browse`), а маршрутам
     * `mmproj/select` и `mmproj/info` нужен полный путь. Разделитель берём из
     * самого каталога, чтобы не угадывать платформу.
     */
    function joinPath(dir: string, name: string): string {
      const base = String(dir || '')
      if (!base) return name
      if (/[\\/]$/.test(base)) return `${base}${name}`
      const separator = base.indexOf('\\') >= 0 ? '\\' : '/'
      return `${base}${separator}${name}`
    }

    /** МиБ из логов llama-server: число с одним знаком или «—». */
    function formatMiB(value: any): string {
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0) return '—'
      return `${number.toFixed(1)} MiB`
    }

    /**
     * Пилюля с заливкой для статуса Vision и движка.
     *
     * `Badge` рисует только обводку и знает три статуса оценки («ok/tight/no»),
     * а здесь нужны ещё «проектор найден», «нет движка» и «выключено», поэтому
     * тон задаётся отдельно, а фон — полупрозрачная заливка того же цвета.
     */
    function MmPill(props: any): any {
      const c = props.c
      const tone = String(props.tone || 'muted')
      const color = tone === 'ok' ? c.ok : tone === 'warn' ? c.warn : tone === 'bad' ? c.bad : tone === 'accent' ? c.accent : c.muted
      const filled = tone === 'ok' || tone === 'warn' || tone === 'bad' || tone === 'accent'
      return h(
        'span',
        {
          title: props.title || undefined,
          style: {
            fontSize: 11,
            fontWeight: 700,
            padding: '1px 8px',
            borderRadius: 999,
            border: `1px solid ${filled ? color : c.fieldBorder}`,
            color: filled ? color : c.faint,
            background: filled ? `${color}${c.dark ? '2b' : '18'}` : 'transparent',
            whiteSpace: 'nowrap' as const,
          },
        },
        props.label,
      )
    }

    /**
     * Статус Vision.
     *
     * `Ready` появляется только после того, как llama-server реально поднялся и
     * подтвердил модальность: найденный файл проектора даёт «Projector found».
     * Без установленного движка проектор бесполезен, поэтому «Engine not
     * installed» важнее «Projector found» — иначе панель обещала бы
     * работоспособный Vision при отсутствующем `llama-server`.
     */
    function mediaStatus(mm: any): any {
      const server = (mm && mm.server) || {}
      const resources = mm && mm.resources ? mm.resources : null
      const selection = resources && resources.multimodal ? resources.multimodal : null
      const status = String((selection && selection.status) || '')
      const engineInstalled = Boolean(mm && mm.engine && mm.engine.installed)
      const confirmed = Boolean(server.vision)
      if (!mm || !mm.enabled) return { key: 'mm.vision.disabled', tone: 'muted' }
      if (server.running && confirmed) return { key: 'mm.vision.ready', tone: 'ok' }
      if (!engineInstalled && selection && selection.path) return { key: 'mm.vision.noEngine', tone: 'warn' }
      if (!server.running && status === 'available') return { key: 'mm.vision.projector', tone: 'accent' }
      if (status === 'missing') return { key: 'mm.vision.missing', tone: 'muted' }
      if (status === 'mismatch') return { key: 'mm.vision.mismatch', tone: 'warn' }
      if (status === 'unsupported') return { key: 'mm.vision.unsupported', tone: 'warn' }
      if (!engineInstalled) return { key: 'mm.vision.noEngine', tone: 'muted' }
      if (status === 'available') return { key: 'mm.vision.projector', tone: 'accent' }
      return { key: 'mm.vision.unknown', tone: 'muted' }
    }

    /** Состояние установки `llama-server`: заголовок секции и кнопки. */
    function engineStatus(mm: any): any {
      const job = mm && mm.engine ? mm.engine.job : null
      if (job && job.status === 'running') return { key: 'mm.engine.status.installing', tone: 'warn', running: true }
      if (mm && mm.engine && mm.engine.installed) return { key: 'mm.engine.status.installed', tone: 'ok', running: false }
      if (job && job.status === 'error') return { key: 'mm.engine.status.error', tone: 'bad', running: false }
      if (job && job.status === 'cancelled') return { key: 'mm.engine.status.cancelled', tone: 'muted', running: false }
      return { key: 'mm.engine.status.missing', tone: 'muted', running: false }
    }

    /**
     * Маленькая пилюля Vision для карточки модели.
     *
     * `available` + флаг — проектор подходит и умеет эту модальность; `mismatch`
     * и `unsupported` — файл есть, но не подойдёт; `missing`/`disabled` —
     * модальность просто недоступна, поэтому пилюля приглушена.
     */
    function MmBadges(props: any): any {
      const c = props.c
      const t = props.t
      const multimodal = props.multimodal
      if (!multimodal) return null
      const status = String(multimodal.status || '')
      const tone = (flag: boolean): string => {
        if (status === 'available' && flag) return 'ok'
        if (status === 'mismatch' || status === 'unsupported') return 'warn'
        return 'muted'
      }
      const title = status ? t(`mm.status.${status}`) : undefined
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' as const } },
        h(MmPill, { c, tone: tone(Boolean(multimodal.vision)), label: t('mm.badge.vision'), title }),
      )
    }

    /**
     * Подсекция «Мультимодальность».
     *
     * Показывает и настраивает локальный `llama-server` с проектором `mmproj`:
     * готовность Vision, установку движка, выбор проектора и расчёт
     * ресурсов под медиа-запрос. Все цифры приходят из `/state`; клиент только
     * рисует их и отправляет действия.
     */
    function MultimodalPanel(props: any): any {
      const s = props.s
      const c = props.c
      const t = props.t
      const mm = props.mm
      if (!mm) return null

      const settings = props.settings || {}
      const engine = mm.engine || {}
      const server = mm.server || {}
      const resources = mm.resources || null
      const estimate = resources ? resources.estimate || null : null
      const selection = resources ? resources.multimodal || null : null
      const job = engine.job || null
      const state = engineStatus(mm)
      const engineRunning = Boolean(state.running)
      const vision = mediaStatus(mm)
      const percent = job && job.total > 0 ? Math.min(100, Math.round((job.received / job.total) * 100)) : 0
      const stageText = !job
        ? ''
        : job.status === 'done'
          ? t('mm.engine.done')
          : job.status === 'cancelled'
            ? t('mm.engine.cancelled')
            : job.status === 'error'
              ? t('mm.engine.error', { error: job.error || '—' })
              : t(`mm.engine.stage.${job.stage}`, {
                  file: job.file || '…',
                  received: formatBytes(job.received),
                  total: job.total ? formatBytes(job.total) : '—',
                })
      const manifest = engine.manifest || null
      const projectors = props.projectors || null
      const candidates = (projectors && projectors.candidates) || []
      const projectorPath = (selection && selection.path) || (projectors && projectors.path) || ''
      const projectorSize = Number((estimate && estimate.mmprojBytes) || 0)
      const manualPath = settings.mmprojMap && props.modelId ? settings.mmprojMap[props.modelId] : ''
      const context = estimate ? estimate.context || null : null
      const checked = props.checked || null
      const picker = props.picker || null
      // Скачивание проектора идёт общим механизмом загрузок: показываем живую
      // полосу прямо в блоке проектора, иначе кнопка «Скачать» выглядела бы
      // как «ничего не произошло».
      const mmJob = (props.jobs || []).find(
        (entry: any) => entry && entry.kind === 'mmproj' && entry.status === 'running',
      ) || null
      const mmJobPercent = mmJob && mmJob.total > 0 ? Math.min(100, Math.round((mmJob.received / mmJob.total) * 100)) : 0
      // Железо могло ещё не определиться: тогда оценка VRAM/RAM — CPU-худший
      // случай, и показывать её как финальную нельзя.
      const memory = props.memory || null
      const limitsKnown = resources ? resources.limitsKnown !== false : true
      // `recommendFits === false` — не помещается даже минимальный контекст:
      // это сильнее общего `oomRisk`, рекомендация проблему не решает.
      const insufficient = Boolean(estimate && estimate.recommendFits === false)

      return h(
        'div',
        { style: s.card },

        /* a) заголовок и статус движка */
        h(
          'div',
          { style: s.row },
          h('div', { style: { ...s.cardTitle, flex: '1 1 auto' } }, t('mm.title')),
          h(MmPill, { c, tone: state.tone, label: t(state.key) }),
        ),
        h('div', { style: s.hint }, t('mm.subtitle')),

        /* e) готовность модальностей */
        h(
          'div',
          { style: s.row },
          h(MmPill, { c, tone: vision.tone, label: t(vision.key), title: projectorPath || undefined }),
        ),
        h('div', { style: s.row }, h(MmPill, { c, tone: 'muted', label: t('mm.audio.unsupported') })),

        /* b) настройки */
        h(
          'div',
          { style: s.grid },
          h(
            Field,
            { s, label: t('mm.enabled'), hint: t('mm.enabled.hint') },
            h(CheckboxLine, {
              s,
              checked: Boolean(mm.enabled),
              onChange: (value: boolean) => props.onToggle(value),
              text: t('mm.enabled.on'),
            }),
          ),
          h(
            Field,
            { s, label: t('mm.resourceMode'), hint: t('mm.resourceMode.hint') },
            h(Select, {
              s,
              c,
              value: mm.resourceMode === 'manual' ? 'manual' : 'auto',
              options: [
                { value: 'auto', label: t('mm.resourceMode.auto') },
                { value: 'manual', label: t('mm.resourceMode.manual') },
              ],
              onChange: (value: string) => props.onResourceMode(value),
            }),
          ),
          h(
            Field,
            { s, label: t('mm.engine.build'), hint: t('mm.engine.build.hint') },
            h(Select, {
              s,
              c,
              value: mm.serverBuild || 'auto',
              options: [
                { value: 'auto', label: t('mm.engine.build.auto') },
                { value: 'cuda13', label: t('mm.engine.build.cuda13') },
                { value: 'cuda12', label: t('mm.engine.build.cuda12') },
                { value: 'vulkan', label: t('mm.engine.build.vulkan') },
                { value: 'cpu', label: t('mm.engine.build.cpu') },
              ],
              onChange: (value: string) => props.onBuild(value),
            }),
          ),
          h(
            Field,
            { s, label: t('mm.imagesMax'), hint: t('mm.imagesMax.hint') },
            h(NumberField, {
              s,
              value: mm.imagesMax ?? 4,
              min: 1,
              max: 16,
              step: 1,
              disabled: !mm.enabled,
              onCommit: (value: number) => props.onImagesMax(value),
            }),
          ),
          h(
            Field,
            { s, label: t('mm.mmprojOnGpu'), hint: t('mm.mmprojOnGpu.hint') },
            h(CheckboxLine, {
              s,
              checked: Boolean(mm.mmprojOnGpu),
              onChange: (value: boolean) => props.onMmprojOnGpu(value),
              text: t('mm.mmprojOnGpu.on'),
            }),
          ),
        ),

        /* c) движок llama-server */
        h(
          'div',
          { style: s.picker },
          h(
            'div',
            { style: s.row },
            h('div', { style: { ...s.label, flex: '1 1 auto' } }, t('mm.section.engine')),
            h(MmPill, { c, tone: state.tone, label: t(state.key) }),
          ),
          h(
            'div',
            { style: s.row },
            h('div', { style: { ...s.mono, flex: '1 1 260px', wordBreak: 'break-all' as const } }, engine.dir || '—'),
            h('div', { style: s.cardMeta }, t('mm.engine.platform', { platform: engine.platform || '—' })),
          ),
          h(
            'div',
            { style: s.cardMeta },
            manifest
              ? t('mm.engine.installedAt', {
                  variant: t(`mm.engine.build.${manifest.variant || 'auto'}`),
                  size: formatBytes(manifest.size),
                })
              : t('mm.engine.selected', { variant: t(`mm.engine.build.${engine.variant || 'auto'}`) }),
          ),
          engine.cudaDlls && engine.cudaDlls.length
            ? h('div', { style: s.hint }, t('mm.engine.cudaDlls', { count: engine.cudaDlls.length }))
            : null,
          h(
            'div',
            { style: s.row },
            h(
              'button',
              {
                style: s.buttonPrimary,
                disabled: engineRunning || props.busy === 'mm-engine',
                onClick: () => props.onEngineInstall(),
              },
              engineRunning ? t('mm.engine.installing', { percent }) : t('mm.engine.install'),
            ),
            engineRunning
              ? h('button', { style: s.button, onClick: () => props.onEngineCancel() }, t('mm.engine.cancel'))
              : null,
            h(
              'button',
              {
                style: s.buttonDangerGhost,
                disabled: engineRunning || !engine.installed || props.busy === 'mm-engine-remove',
                onClick: () => props.onEngineRemove(),
              },
              props.busy === 'mm-engine-remove' ? t('mm.engine.removing') : t('mm.engine.remove'),
            ),
          ),
          job
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h(
                  'div',
                  { style: s.progress },
                  h('div', {
                    style: {
                      ...s.progressBar,
                      width: `${job.status === 'running' ? percent : 100}%`,
                      background: job.status === 'error' ? c.bad : job.status === 'cancelled' ? c.warn : c.accent,
                    },
                  }),
                ),
                h('div', { style: { ...s.cardMeta, color: job.status === 'error' ? c.bad : c.muted } }, stageText),
              )
            : null,
        ),

        /* d) проектор mmproj */
        h(
          'div',
          { style: s.picker },
          h(
            'div',
            { style: s.row },
            h('div', { style: { ...s.label, flex: '1 1 auto' } }, t('mm.section.projector')),
            projectorPath
              ? h(MmPill, { c, tone: 'ok', label: t('mm.proj.found') })
              : h(MmPill, { c, tone: 'muted', label: t('mm.proj.none') }),
          ),
          projectorPath
            ? h('div', { style: { ...s.mono, wordBreak: 'break-all' as const } }, projectorPath)
            : null,
          h(
            'div',
            { style: s.cardMeta },
            projectorPath
              ? t('mm.proj.meta', {
                  size: formatBytes(projectorSize),
                  mode: manualPath ? t('mm.proj.manual') : t('mm.proj.auto'),
                })
              : t('mm.proj.hint'),
          ),
          selection && selection.vision
            ? h(
                'div',
                { style: s.row },
                selection.vision ? h(MmPill, { c, tone: 'accent', label: t('mm.badge.vision') }) : null,
              )
            : null,
          selection && (selection.reasons || []).length
            ? h(
                'div',
                { style: { ...s.hint, color: c.warn } },
                ...selection.reasons.slice(0, 4).map((reason: string, index: number) =>
                  h('div', { key: index }, reason),
                ),
              )
            : null,

          h(
            Field,
            { s, label: t('mm.proj.path'), hint: t('mm.proj.path.hint') },
            h(
              'div',
              { style: s.row },
              h('input', {
                style: s.field,
                value: props.pathDraft,
                spellCheck: false,
                placeholder: t('mm.proj.path.placeholder'),
                onChange: (event: any) => props.onPathChange(event.target.value),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') props.onCheck(props.pathDraft)
                },
              }),
              h(
                'button',
                {
                  style: s.button,
                  disabled: !String(props.pathDraft || '').trim() || props.busy === 'mm-proj-check',
                  onClick: () => props.onCheck(props.pathDraft),
                },
                props.busy === 'mm-proj-check' ? t('mm.proj.checking') : t('mm.proj.check'),
              ),
              h('button', { style: s.button, onClick: () => props.onPick() }, t('mm.proj.pick')),
              h(
                'button',
                {
                  style: s.buttonPrimary,
                  disabled: !String(props.pathDraft || '').trim() || props.busy === 'mm-proj',
                  onClick: () => props.onSelect(String(props.pathDraft || '').trim()),
                },
                t('mm.proj.choose'),
              ),
              manualPath
                ? h(
                    'button',
                    { style: s.button, disabled: props.busy === 'mm-proj', onClick: () => props.onReset() },
                    t('mm.proj.reset'),
                  )
                : null,
            ),
          ),

          checked
            ? h(
                'div',
                { style: { ...s.hint, color: checked.ok ? (checked.compatible === false ? c.warn : c.ok) : c.bad } },
                checked.ok
                  ? t('mm.proj.checked', {
                      name: (checked.info && checked.info.name) || props.pathDraft || '—',
                      size: formatBytes(checked.info && checked.info.size),
                    })
                  : t('mm.proj.checkFailed', { error: checked.error || '—' }),
                ...(checked.ok ? checked.reasons || [] : []).map((reason: string, index: number) =>
                  h('div', { key: index }, reason),
                ),
              )
            : null,

          h(
            'div',
            { style: s.row },
            h(
              'button',
              { style: s.button, disabled: props.busy === 'mm-proj-scan', onClick: () => props.onScan() },
              props.busy === 'mm-proj-scan' ? t('mm.proj.scanning') : t('mm.proj.scan'),
            ),
            h('div', { style: s.cardMeta }, t('mm.proj.candidates', { count: candidates.length })),
          ),
          candidates.length
            ? h(
                'div',
                { style: { ...s.list, maxHeight: 240, overflow: 'auto' as const } },
                ...candidates.map((candidate: any) =>
                  h(
                    'div',
                    { key: candidate.path, style: s.row },
                    h(
                      'div',
                      { style: { flex: '1 1 240px', display: 'flex', flexDirection: 'column', gap: 2, minWidth: 160 } },
                      h('div', { style: { fontSize: 12 } }, candidate.name),
                      h(
                        'div',
                        { style: s.cardMeta },
                        `${formatBytes(candidate.size)} · ${candidate.compatible ? t('mm.proj.compatible') : t('mm.proj.incompatible')} · ${t('mm.proj.score', { score: candidate.score })}`,
                      ),
                      candidate.reasons && candidate.reasons.length
                        ? h('div', { style: s.hint }, candidate.reasons.join('; '))
                        : null,
                    ),
                    h(MmPill, { c, tone: candidate.hasVision ? 'accent' : 'muted', label: t('mm.badge.vision') }),
                    h(
                      'button',
                      {
                        style: s.buttonPrimary,
                        disabled: !candidate.compatible || props.busy === 'mm-proj',
                        onClick: () => props.onSelect(candidate.path),
                      },
                      t('mm.proj.choose'),
                    ),
                  ),
                ),
              )
            : projectors && projectors.ok
              ? h('div', { style: s.cardMeta }, t('mm.proj.noCandidates'))
              : null,

          /* Прогресс скачивания проектора: задача живёт в общем списке загрузок
             (`kind: 'mmproj'`), поэтому полоса обновляется вместе с /state. */
          mmJob
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h(
                  'div',
                  { style: s.progress },
                  h('div', { style: { ...s.progressBar, width: `${mmJobPercent}%` } }),
                ),
                h(
                  'div',
                  { style: s.cardMeta },
                  `${mmJob.file} · ${t('download.progress', {
                    received: formatBytes(mmJob.received),
                    total: mmJob.total ? formatBytes(mmJob.total) : '—',
                    percent: mmJobPercent,
                  })}`,
                ),
              )
            : null,
        ),

        /* f) ресурсы мультимодального запроса */
        h(
          'div',
          { style: s.picker },
          h(
            'div',
            { style: s.row },
            h('div', { style: { ...s.label, flex: '1 1 auto' } }, t('mm.section.resources')),
            // Пока железо не определено, оценка VRAM/RAM — CPU-худший случай:
            // это отдельная пилюля, а не «финальные» цифры.
            !limitsKnown ? h(MmPill, { c, tone: 'warn', label: t('mm.res.limitsUnknown.short') }) : null,
            limitsKnown && insufficient ? h(MmPill, { c, tone: 'bad', label: t('mm.res.insufficient') }) : null,
          ),
          memory && (memory.backend === 'llama-server' || memory.mode === 'server')
            ? h(
                'div',
                { style: s.cardMeta },
                t('mm.memory.engine', {
                  variant: (memory.server && memory.server.variant) || '—',
                }),
              )
            : null,
          resources && estimate
            ? h(
                React.Fragment,
                null,
                limitsKnown
                  ? h(
                      React.Fragment,
                      null,
                      h(Meter, {
                        s,
                        c,
                        total: estimate.vramAvailBytes,
                        used: estimate.vramBytes,
                        caption: t('mm.res.vram', {
                          need: formatGb(estimate.vramBytes),
                          avail: formatGb(estimate.vramAvailBytes),
                        }),
                      }),
                      h(Meter, {
                        s,
                        c,
                        total: estimate.ramAvailBytes,
                        used: estimate.ramBytes,
                        caption: t('mm.res.ram', {
                          need: formatGb(estimate.ramBytes),
                          avail: formatGb(estimate.ramAvailBytes),
                        }),
                      }),
                    )
                  : h('div', { style: { ...s.hint, color: c.warn } }, t('mm.res.limitsUnknown')),
                h(
                  'div',
                  { style: s.cardMeta },
                  t('mm.res.parts', {
                    kv: formatBytes(estimate.kvCacheBytes),
                    proj: formatBytes(estimate.mmprojBytes),
                    media: formatBytes(estimate.mediaBufferBytes),
                  }),
                ),
                h(
                  'div',
                  { style: s.cardMeta },
                  t('mm.res.projSplit', {
                    vram: formatBytes(estimate.mmprojVramBytes),
                    ram: formatBytes(estimate.mmprojRamBytes),
                  }),
                ),
                h(
                  'div',
                  { style: s.cardMeta },
                  t('mm.res.mediaTokens', { visual: estimate.visualTokens || 0 }),
                ),
                context
                  ? h(
                      React.Fragment,
                      null,
                      h(
                        'div',
                        { style: s.cardMeta },
                        t('mm.res.context', { total: context.total, capacity: context.capacity }),
                      ),
                      h(
                        'div',
                        { style: s.cardMeta },
                        t('mm.res.contextParts', {
                          system: context.system,
                          history: context.history,
                          current: context.current,
                          media: context.media,
                          reserved: context.reservedOutput,
                        }),
                      ),
                      limitsKnown
                        ? h(
                            'div',
                            { style: s.cardMeta },
                            t('mm.res.contextSizes', {
                              requested: resources.requestedContextSize,
                              actual: resources.contextSize,
                              recommended: resources.recommendedContextSize,
                            }),
                          )
                        : null,
                    )
                  : null,
                // «Недостаточно памяти» сильнее общего oomRisk: рекомендация не
                // спасает, если даже минимальный контекст не помещается.
                limitsKnown && insufficient
                  ? h('div', { style: { ...s.hint, color: c.bad } }, t('mm.res.insufficient.hint'))
                  : null,
                limitsKnown && !insufficient && estimate.oomRisk
                  ? h('div', { style: { ...s.hint, color: c.bad } }, t('mm.res.oom'))
                  : null,
                estimate.approximate ? h('div', { style: s.hint }, t('mm.res.approximate')) : null,
                h(
                  'div',
                  { style: s.row },
                  h(
                    'button',
                    {
                      style: s.button,
                      // Без определённого железа и при нехватке памяти рекомендация
                      // бессмысленна: кнопка не должна обещать решение.
                      disabled:
                        !limitsKnown ||
                        insufficient ||
                        !resources.recommendedContextSize ||
                        props.busy === 'save',
                      onClick: () => props.onApplyRecommended(),
                    },
                    t('mm.res.applyRecommended'),
                  ),
                  h(
                    'button',
                    {
                      style: s.buttonPrimary,
                      disabled: props.busy === 'mm-load' || props.busy === 'mm-unload',
                      onClick: () => props.onLoad(),
                    },
                    props.busy === 'mm-load' ? t('mm.res.loading') : t('mm.res.load'),
                  ),
                  h(
                    'button',
                    {
                      style: s.button,
                      disabled: props.busy === 'mm-unload' || !server.running,
                      onClick: () => props.onUnload(),
                    },
                    props.busy === 'mm-unload' ? t('mm.res.unloading') : t('mm.res.unload'),
                  ),
                ),
              )
            : h('div', { style: s.cardMeta }, t('mm.res.none')),

          /* g) измеренные сервером числа */
          server.running
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h('div', { style: s.label }, t('mm.server.title')),
                h(
                  'div',
                  { style: s.cardMeta },
                  t('mm.server.running', { pid: server.pid || '—', port: server.port || '—' }),
                ),
                h('div', { style: s.cardMeta }, t('mm.server.variant', { variant: server.variant || '—' })),
                typeof server.layersTotal === 'number'
                  ? h(
                      'div',
                      { style: s.cardMeta },
                      t('mm.server.layers', { offloaded: server.layersOffloaded ?? '—', total: server.layersTotal }),
                    )
                  : null,
                h(
                  'div',
                  { style: s.cardMeta },
                  t('mm.server.buffers', {
                    model: server.modelBufferMiB ?? '—',
                    kv: server.kvCacheMiB ?? '—',
                    compute: server.computeBufferMiB ?? '—',
                    media: server.mediaBufferMiB ?? '—',
                    host: server.hostModelMiB ?? '—',
                  }),
                ),
                // Точный расход VRAM из логов: `vramUsedMiB` уже включает
                // проектор, а объём устройства приходит из строки старта.
                server.deviceTotalMiB != null
                  ? h(
                      'div',
                      { style: s.cardMeta },
                      t('mm.server.measured', {
                        used: formatMiB(server.vramUsedMiB),
                        total: formatMiB(server.deviceTotalMiB),
                        free: formatMiB(server.deviceFreeMiB),
                      }),
                    )
                  : h(
                      'div',
                      { style: s.cardMeta },
                      t('mm.server.vram', { size: formatMiB(server.vramUsedMiB) }),
                    ),
                server.mmprojMiB != null
                  ? h(
                      'div',
                      { style: s.cardMeta },
                      t('mm.server.mmproj', { size: formatMiB(server.mmprojMiB) }),
                    )
                  : null,
                server.mmprojPath
                  ? h('div', { style: { ...s.mono, wordBreak: 'break-all' as const } }, server.mmprojPath)
                  : null,
              )
            : h('div', { style: s.cardMeta }, t('mm.server.stopped')),
        ),

        /* инлайн-пикер файла проектора */
        picker
          ? h(
              'div',
              { style: s.picker },
              h(
                'div',
                { style: s.row },
                h(
                  'div',
                  { style: { ...s.mono, flex: '1 1 240px', wordBreak: 'break-all' as const } },
                  picker.data ? picker.data.path : t('picker.reading'),
                ),
                h(
                  'button',
                  {
                    style: s.button,
                    disabled: !picker.data || !picker.data.parent,
                    onClick: () => props.onNavigate(picker.data && picker.data.parent),
                  },
                  t('btn.up'),
                ),
                h('button', { style: s.button, onClick: () => props.onClosePicker() }, t('common.close')),
              ),
              picker.data && picker.data.drives && picker.data.drives.length
                ? h(
                    'div',
                    { style: s.row },
                    ...picker.data.drives.map((drive: string) =>
                      h('button', { key: drive, style: s.buttonGhost, onClick: () => props.onNavigate(drive) }, drive),
                    ),
                  )
                : null,
              h(
                'div',
                { style: { ...s.list, maxHeight: 200, overflow: 'auto' as const } },
                ...((picker.data && picker.data.dirs) || []).map((dir: any) =>
                  h(
                    'div',
                    {
                      key: dir.path,
                      style: { ...s.row, cursor: 'pointer', padding: '2px 0' },
                      onClick: () => props.onNavigate(dir.path),
                    },
                    h('span', { style: s.cardMeta }, '📁'),
                    h('span', { style: { fontSize: 12 } }, dir.name),
                  ),
                ),
                ...((picker.data && picker.data.files) || []).map((file: any) =>
                  h(
                    'div',
                    { key: file.name, style: { ...s.row, cursor: 'pointer', padding: '2px 0' } },
                    h('span', { style: s.cardMeta }, '📄'),
                    h('span', { style: { fontSize: 12, flex: '1 1 auto' } }, file.name),
                    h('span', { style: s.cardMeta }, formatBytes(file.size)),
                    h(
                      'button',
                      {
                        style: s.buttonPrimary,
                        onClick: () =>
                          props.onPickFile(picker.data ? joinPath(picker.data.path, file.name) : file.name),
                      },
                      t('mm.proj.pickFile'),
                    ),
                  ),
                ),
                picker.data && !(picker.data.dirs || []).length && !(picker.data.files || []).length
                  ? h('div', { style: s.cardMeta }, t('mm.pick.empty'))
                  : null,
              ),
            )
          : null,
      )
    }

    /* ------------------------------------------------------- главный экран */

    function SettingsCard(props: any): any {
      const dark = useDark()
      const c = React.useMemo(() => palette(dark), [dark])
      const s = React.useMemo(() => makeStyles(c), [c])

      const dshLocale = useDshLocale(props.getLocale)

      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const [picker, setPicker] = React.useState(null)
      const [modelsDraft, setModelsDraft] = React.useState('')
      const [cacheDraft, setCacheDraft] = React.useState('')
      const [cudaDraft, setCudaDraft] = React.useState('')
      const [cudaScan, setCudaScan] = React.useState(null)
      const [cudaWarn, setCudaWarn] = React.useState(null)
      // Мультимодальность: ручной путь к проектору, ответ mmproj/info и список
      // кандидатов. Остальное (движок, сервер, ресурсы) приходит в /state.
      const [mmProjPath, setMmProjPath] = React.useState('')
      const [mmProjInfo, setMmProjInfo] = React.useState(null)
      const [mmProjList, setMmProjList] = React.useState(null)
      const [query, setQuery] = React.useState('')
      const [search, setSearch] = React.useState(null)
      // Фильтры поиска по HF: границы в миллиардах параметров и сортировка.
      // Пустая строка = граница не задана (поле очищено пользователем).
      const [minB, setMinB] = React.useState('')
      const [maxB, setMaxB] = React.useState('')
      const [sort, setSort] = React.useState('trending')
      const [estimates, setEstimates] = React.useState({})
      const [quantChoice, setQuantChoice] = React.useState({})
      const [modal, setModal] = React.useState(null)
      const [planPreview, setPlanPreview] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      // Подтверждение удаления: модель, по карточке которой нажали «Удалить».
      const [deleteTarget, setDeleteTarget] = React.useState(null)
      const [deleting, setDeleting] = React.useState(false)
      // Ошибка удаления показывается внутри модального окна: оверлей закрывает
      // страницу, и общая плашка ошибки осталась бы незамеченной.
      const [deleteError, setDeleteError] = React.useState(null)
      // Вкладка «Настройки» / «Документация» и состояние загруженного markdown.
      const [tab, setTab] = React.useState('settings')
      const [docs, setDocs] = React.useState({ loading: false, error: null, markdown: '', path: '' })
      const [docsNonce, setDocsNonce] = React.useState(0)
      // Дисклеймер: окно показывается до принятия условий и блокирует действия.
      const [disclaimerOpen, setDisclaimerOpen] = React.useState(false)
      const [disclaimerBusy, setDisclaimerBusy] = React.useState(false)

      const lang = resolveLang(data ? data.settings.uiLang : 'auto', dshLocale)
      const t = React.useCallback((key: string, vars?: any) => translate(lang, key, vars), [lang])
      // Единицы размера на карточках следуют языку карточки: formatBytes()
      // живёт вне React-дерева, поэтому язык передаём через модульную переменную.
      unitsLang = lang

      // Принятие проверяется по версии текста: сервер отдаёт актуальную
      // редакцию, а старый accept не должен разблокировать новую.
      const disclaimerVersion = Number((data && data.disclaimer && data.disclaimer.version) || 1)
      const disclaimerAccepted = Boolean(
        data &&
          data.settings &&
          data.settings.disclaimerAccepted &&
          Number(data.settings.disclaimerVersion || 0) >= disclaimerVersion,
      )

      // Язык карточки (settings.uiLang) влияет только на её собственный текст.
      // Заголовок вкладки в левом меню берётся из сервиса locale DSH напрямую:
      // на английском интерфейсе он всегда «Local GGUF».

      const load = React.useCallback(async () => {
        try {
          const next = await getJson('state')
          // Защита от гонки: фоновый /state, начатый до нажатия «Принять»,
          // может вернуться уже после сохранения и принести старый флаг.
          // Локально принятое согласие не откатываем назад.
          setData((current: any) => {
            const currentAccepted = Boolean(current && current.settings && current.settings.disclaimerAccepted)
            const nextAccepted = Boolean(next && next.settings && next.settings.disclaimerAccepted)
            if (!currentAccepted || nextAccepted) return next
            return {
              ...next,
              settings: {
                ...next.settings,
                disclaimerAccepted: true,
                disclaimerVersion: current.settings.disclaimerVersion,
                disclaimerAcceptedAt: current.settings.disclaimerAcceptedAt,
              },
              disclaimer: {
                ...(next.disclaimer || {}),
                accepted: true,
                acceptedAt: current.settings.disclaimerAcceptedAt || null,
              },
            }
          })
          setError(null)
          setModelsDraft(next.settings.modelsDir)
          setCacheDraft(next.settings.cacheDir)
          if (next.cuda) setCudaDraft(next.cuda.dir || '')
        } catch (failure) {
          setError(message(failure))
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      // Модалка дисклеймера открывается при первом же успешном ответе /state,
      // если текущая редакция ещё не принята. Зависимости — загруженность и
      // факт принятия: закрытие кнопкой «Позже» не переоткрывает окно на
      // каждом фоновом опросе /state.
      const loaded = Boolean(data)
      React.useEffect(() => {
        if (!loaded) return
        setDisclaimerOpen(!disclaimerAccepted)
      }, [loaded, disclaimerAccepted])

      // Документация читается с диска при открытии вкладки и при смене языка:
      // правка docs/DETAIL.md видна сразу, без пересборки плагина.
      React.useEffect(() => {
        if (tab !== 'docs') return undefined
        let cancelled = false
        setDocs({ loading: true, error: null, markdown: '', path: '' })
        void (async () => {
          try {
            const result = await getJson(`docs?lang=${encodeURIComponent(lang)}`)
            if (cancelled) return
            if (!result || !result.ok) throw new Error((result && result.error) || 'docs')
            setDocs({
              loading: false,
              error: null,
              markdown: String(result.markdown || ''),
              path: String(result.path || ''),
            })
          } catch (failure) {
            if (!cancelled) setDocs({ loading: false, error: message(failure), markdown: '', path: '' })
          }
        })()
        return () => {
          cancelled = true
        }
      }, [tab, lang, docsNonce])

      // Первичная автопроверка идёт в фоне на сервере: пока hardware нет,
      // подтягиваем состояние, иначе панель останется пустой до нажатия кнопки.
      const missingHardware = data ? !data.hardware : false
      React.useEffect(() => {
        if (!missingHardware) return undefined
        let attempts = 0
        const timer = setInterval(() => {
          attempts += 1
          void load()
          if (attempts >= 8) clearInterval(timer)
        }, 1200)
        return () => clearInterval(timer)
      }, [missingHardware, load])

      const running = data ? (data.downloads || []).filter((job: any) => job.status === 'running').length : 0
      React.useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => {
          void load()
        }, 1000)
        return () => clearInterval(timer)
      }, [running, load])

      // Установка CUDA идёт на сервере: опрашиваем состояние, пока задача жива,
      // чтобы прогресс-бар и статус GPU обновлялись без перезагрузки страницы.
      const cudaRunning = Boolean(data && data.cudaJob && data.cudaJob.status === 'running')
      React.useEffect(() => {
        if (!cudaRunning) return undefined
        const timer = setInterval(() => {
          void load()
        }, 900)
        return () => clearInterval(timer)
      }, [cudaRunning, load])

      const save = React.useCallback(async (patch: any): Promise<any> => {
        setBusy('save')
        try {
          const next = await postJson('settings', patch)
          setData(next)
          setError(null)
          if (patch.modelsDir !== undefined) setModelsDraft(next.settings.modelsDir)
          if (patch.cacheDir !== undefined) setCacheDraft(next.settings.cacheDir)
          return next
        } catch (failure) {
          setError(message(failure))
          return null
        } finally {
          setBusy(null)
        }
      }, [])

      /** Фиксирует принятие дисклеймера в локальном конфиге плагина. */
      const acceptDisclaimer = React.useCallback(async () => {
        setDisclaimerBusy(true)
        try {
          const next = await save({ disclaimerAccepted: true })
          if (next) {
            setDisclaimerOpen(false)
            setNotice(t('disclaimer.acceptedNotice'))
          }
        } finally {
          setDisclaimerBusy(false)
        }
      }, [save, t])

      const detect = React.useCallback(async () => {
        setBusy('detect')
        try {
          const next = await postJson('detect', {})
          setData(next)
          setError(null)
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [])

      const openPicker = React.useCallback(async (target: string, current: string) => {
        setPicker({ target, data: null })
        try {
          const next = await getJson(`browse?path=${encodeURIComponent(current || '')}`)
          setPicker({ target, data: next })
        } catch (failure) {
          setError(message(failure))
          setPicker(null)
        }
      }, [])

      const navigate = React.useCallback(async (target: string | null) => {
        if (!target) return
        try {
          const next = await getJson(`browse?path=${encodeURIComponent(target)}`)
          setPicker((current: any) => ({ target: current && current.target, data: next }))
        } catch (failure) {
          setError(message(failure))
        }
      }, [])

      const pick = React.useCallback(
        (target: string) => {
          const field = picker && picker.target
          setPicker(null)
          if (field === 'models') {
            setModelsDraft(target)
            void save({ modelsDir: target })
          } else if (field === 'cache') {
            setCacheDraft(target)
            void save({ cacheDir: target })
          } else if (field === 'cuda') {
            setCudaDraft(target)
            void save({ cudaTargetMode: 'custom', cudaRuntimeDir: target })
          } else if (field === 'mmproj') {
            // Пикер проектора только заполняет черновик: сохранение идёт через
            // mmproj/select, чтобы сервер проверил совместимость до записи.
            setMmProjPath(target)
            setMmProjInfo(null)
          }
        },
        [picker, save],
      )

      const installedFiles = React.useMemo(
        () => (data ? (data.models || []).map((model: any) => model.relative.replace(/\\/g, '/')) : []),
        [data],
      )

      const doDownload = React.useCallback(
        async (payload: any) => {
          // Скачивание весов блокируется до принятия дисклеймера — и в UI, и
          // на сервере (startDownload вернёт code = disclaimer-required).
          if (!disclaimerAccepted) {
            setDisclaimerOpen(true)
            setNotice(t('disclaimer.gate'))
            return
          }
          setBusy(`download:${payload.file}`)
          try {
            const result = await postJson('download', {
              repo: payload.repo,
              file: payload.file,
              quant: payload.quant,
              id: payload.id,
            })
            if (!result || !result.ok) {
              if (result && result.code === 'disclaimer-required') setDisclaimerOpen(true)
              if (result && result.search) window.open(result.search, '_blank', 'noopener')
              setError((result && result.error) || 'download failed')
            } else {
              setError(null)
              await load()
            }
          } catch (failure) {
            setError(message(failure))
          } finally {
            setBusy(null)
          }
        },
        [load, disclaimerAccepted, t],
      )

      const doSelect = React.useCallback(
        async (modelId: string) => {
          if (!disclaimerAccepted) {
            setDisclaimerOpen(true)
            setNotice(t('disclaimer.gate'))
            return
          }
          await save({ selectedModel: modelId })
        },
        [save, disclaimerAccepted, t],
      )

      /**
       * Удаление установленной модели.
       *
       * Сервер сам выгружает модель из воркера, удаляет файл (и опустевшую
       * подпапку), сбрасывает выбор и возвращает свежее состояние — отдельный
       * rescan после этого не нужен.
       */
      const doDelete = React.useCallback(async () => {
        const target = deleteTarget
        if (!target || deleting) return
        setDeleting(true)
        setDeleteError(null)
        try {
          const result = await postJson('delete', { id: target.id, file: target.relative })
          if (!result || !result.ok) {
            setDeleteError((result && result.error) || 'delete failed')
            return
          }
          if (result.state) setData(result.state)
          else await load()
          setDeleteTarget(null)
          setError(null)
          setNotice(t('delete.done', { size: formatBytes(result.freedBytes) }))
        } catch (failure) {
          setDeleteError(message(failure))
        } finally {
          setDeleting(false)
        }
      }, [deleteTarget, deleting, load, t])

      /**
       * Ручная выгрузка модели из VRAM.
       *
       * POST /unload полностью освобождает контекст и модель в воркере и сразу
       * возвращает свежее состояние, поэтому бейдж и счётчики памяти меняются
       * без отдельного перезапроса /state.
       */
      const doUnload = React.useCallback(async () => {
        setBusy('unload')
        try {
          const result = await postJson('unload', {})
          if (result && result.state) setData(result.state)
          else await load()
          setError(null)
          // Таймаут означает, что воркер ещё занят генерацией: не выдаём его
          // за «модели не было», а просто оставляем живой бейдж.
          if (result && result.unloaded) setNotice(t('notice.unloaded'))
          else if (!result || !result.timeout) setNotice(t('notice.unloadIdle'))
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [load, t])

      /**
       * Живой опрос состояния.
       *
       * /state читает VRAM/RAM заново при каждом запросе, поэтому панель
       * обновляет бейдж и счётчики без перезагрузки страницы. Заодно обновляем
       * мультимодальный блок (движок, сервер, проектор и ресурсы) и задачу CUDA:
       * прогресс установки и статус Vision меняются на сервере сами,
       * без действий пользователя. Настройки и черновики полей не трогаем.
       */
      const refreshMemory = React.useCallback(async () => {
        try {
          const next = await getJson('state')
          if (!next) return
          setData((current: any) => {
            if (!current) return next
            return {
              ...current,
              ...(next.memory ? { memory: next.memory } : {}),
              ...(next.multimodal ? { multimodal: next.multimodal } : {}),
              ...(next.cuda ? { cuda: next.cuda } : {}),
              ...(next.cudaJob !== undefined ? { cudaJob: next.cudaJob } : {}),
            }
          })
        } catch {
          /* опрос состояния не должен ломать панель настроек */
        }
      }, [])

      React.useEffect(() => {
        const timer = setInterval(() => {
          void refreshMemory()
        }, 3000)
        return () => clearInterval(timer)
      }, [refreshMemory])

      // Черновик пути проектора заполняется текущим ручным выбором модели:
      // «Проверить» и «Выбрать» работают сразу после открытия карточки. Пустое
      // поле пользователя не перезаписывается — эффект зависит только от
      // сохранённого выбора, а не от каждого рендера.
      const mmManualPath =
        data && data.settings && data.settings.mmprojMap && data.multimodal && data.multimodal.resources
          ? String(data.settings.mmprojMap[data.multimodal.resources.modelId] || '')
          : ''
      React.useEffect(() => {
        if (!mmManualPath) return
        setMmProjPath((current: string) => current || mmManualPath)
      }, [mmManualPath])

      // Кандидаты в проекторы подгружаются один раз на модель: без этого блок
      // «Проектор» выглядел бы пустым до нажатия «Найти проекторы». Это не
      // поллинг — запрос уходит только при смене модели, а сервер кэширует
      // разбор заголовков на минуту.
      const mmListModel =
        data && data.multimodal && data.multimodal.resources
          ? String(data.multimodal.resources.modelId || '')
          : ''
      React.useEffect(() => {
        if (!mmListModel) return undefined
        let cancelled = false
        void (async () => {
          try {
            const result = await getJson(`mmproj?model=${encodeURIComponent(mmListModel)}`)
            if (!cancelled) setMmProjList(result)
          } catch {
            /* список кандидатов не критичен: его можно запросить кнопкой */
          }
        })()
        return () => {
          cancelled = true
        }
      }, [mmListModel])

      /* ---- CUDA Runtime ---- */

      const cudaTarget = React.useCallback(() => {
        const cuda = data && data.cuda ? data.cuda : null
        return {
          mode: cuda && cuda.mode === 'custom' ? 'custom' : 'plugin',
          dir: cudaDraft || (cuda ? cuda.dir : ''),
          addToUserPath: Boolean(cuda && cuda.addToUserPath),
          // Набор DLL фиксируем в запросе: установка и скан идут ровно под тот
          // вариант, который выбран в выпадающем списке карточки.
          dllSet: cuda && (cuda.dllSet === 'cuda13' || cuda.dllSet === 'both') ? cuda.dllSet : 'cuda12',
        }
      }, [data, cudaDraft])

      const startCudaInstall = React.useCallback(async () => {
        setBusy('cuda')
        try {
          const result = await postJson('cuda/install', cudaTarget())
          if (result && result.ok) {
            setError(null)
            setCudaWarn(result.warn === 'system-drive' ? t('cuda.err.systemDrive') : null)
            await load()
            return
          }
          if (result && result.reason === 'no-space') {
            setCudaWarn(null)
            setError(
              t('cuda.err.noSpace', {
                drive: result.drive || '—',
                free: formatBytes(result.freeBytes),
                need: formatBytes(result.requiredBytes),
              }),
            )
            return
          }
          setError((result && result.error) || t('cuda.err.busy'))
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [cudaTarget, load, t])

      const cancelCuda = React.useCallback(async () => {
        try {
          await postJson('cuda/cancel', {})
          await load()
        } catch (failure) {
          setError(message(failure))
        }
      }, [load])

      const scanCuda = React.useCallback(async () => {
        setBusy('cuda-scan')
        try {
          const result = await postJson('cuda/scan', { dir: cudaDraft, dllSet: cudaTarget().dllSet })
          setCudaScan(result)
          setError(null)
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [cudaDraft, cudaTarget])

      const useCudaDir = React.useCallback(async (dir: string) => {
        setBusy('cuda-use')
        try {
          const result = await postJson('cuda/use', { dir })
          if (!result || !result.ok) {
            setError((result && result.error) || 'cuda')
            return
          }
          if (result.state) setData(result.state)
          setCudaDraft(dir)
          setCudaScan(null)
          setError(null)
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [])

      const setCudaMode = React.useCallback(
        (value: string) => {
          if (value === 'custom') {
            const current = data && data.cuda ? data.cuda : null
            void save({ cudaTargetMode: 'custom', cudaRuntimeDir: cudaDraft || (current ? current.dir : '') })
          } else {
            void save({ cudaTargetMode: 'plugin' })
          }
        },
        [save, data, cudaDraft],
      )

      /**
       * Выбор набора DLL сохраняется сразу: статус, свободное место и подпись
       * кнопки на карточке пересчитываются сервером под новый набор.
       */
      const setCudaDllSet = React.useCallback(
        (value: string) => {
          const next = value === 'cuda13' || value === 'both' ? value : 'cuda12'
          void save({ cudaDllSet: next })
        },
        [save],
      )

      const commitCudaDir = React.useCallback(() => {
        if (!cudaDraft) return
        void save({ cudaTargetMode: 'custom', cudaRuntimeDir: cudaDraft })
      }, [save, cudaDraft])

      const toggleCudaUserPath = React.useCallback(
        (value: boolean) => {
          void save({ cudaAddToUserPath: value })
        },
        [save],
      )

      /* ---- мультимодальность ---- */

      /**
       * Модель, к которой относятся проектор и расчёт ресурсов.
       *
       * Сервер уже выбрал модель для `/state` (`resources.modelId`), поэтому
       * ручной выбор проектора и «Проверить загрузку» идут ровно по ней же, а
       * не по первому попавшемуся файлу каталога.
       */
      const mmModelId = React.useCallback((): string => {
        const mmState = data && data.multimodal ? data.multimodal : null
        const resources = mmState && mmState.resources ? mmState.resources : null
        if (resources && resources.modelId) return String(resources.modelId)
        const selected = data && data.settings ? String(data.settings.selectedModel || '') : ''
        if (selected) return selected
        const first = data && data.models ? data.models[0] : null
        return first ? String(first.id) : ''
      }, [data])

      const setMmEnabled = React.useCallback(
        (value: boolean) => {
          void save({ multimodal: value })
        },
        [save],
      )

      const setMmResourceMode = React.useCallback(
        (value: string) => {
          void save({ resourceMode: value === 'manual' ? 'manual' : 'auto' })
        },
        [save],
      )

      const setMmBuild = React.useCallback(
        (value: string) => {
          void save({ mmServerBuild: value })
        },
        [save],
      )

      const setMmprojOnGpu = React.useCallback(
        (value: boolean) => {
          void save({ mmprojOnGpu: value })
        },
        [save],
      )

      const setMmImagesMax = React.useCallback(
        (value: number) => {
          void save({ imagesMax: value })
        },
        [save],
      )

      const changeMmProjPath = React.useCallback((value: string) => {
        setMmProjPath(value)
        setMmProjInfo(null)
      }, [])

      /** Установка `llama-server`: прогресс приходит в `engine.job` из /state. */
      const installEngine = React.useCallback(async () => {
        setBusy('mm-engine')
        try {
          const variant = data && data.multimodal ? data.multimodal.serverBuild : 'auto'
          const result = await postJson('multimodal/engine', { variant })
          if (!result || !result.ok) {
            if (result && result.code === 'disclaimer-required') setDisclaimerOpen(true)
            setError((result && result.error) || t('mm.engine.err.start'))
            return
          }
          setError(null)
          await load()
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [data, load, t])

      const cancelEngine = React.useCallback(async () => {
        try {
          const result = await postJson('multimodal/engine/cancel', {})
          if (result && result.ok === false) setError(result.error || t('mm.engine.err.cancel'))
          else setError(null)
          await load()
        } catch (failure) {
          setError(message(failure))
        }
      }, [load, t])

      const removeEngine = React.useCallback(async () => {
        setBusy('mm-engine-remove')
        try {
          const result = await postJson('multimodal/engine/remove', {})
          if (!result || !result.ok) {
            setError((result && result.error) || t('mm.engine.err.remove'))
            return
          }
          if (result.state) setData(result.state)
          else await load()
          setError(null)
          setNotice(t('mm.engine.removed'))
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [load, t])

      /** Сохранение ручного проектора (`path = ''` — сброс к автопоиску). */
      const selectProjector = React.useCallback(
        async (path: string) => {
          const modelId = mmModelId()
          if (!modelId) {
            setError(t('mm.proj.noModel'))
            return
          }
          setBusy('mm-proj')
          try {
            const result = await postJson('mmproj/select', { model: modelId, path })
            if (!result || !result.ok) {
              setError((result && result.error) || t('mm.proj.incompatible'))
              return
            }
            if (result.state) setData(result.state)
            else await load()
            // Сервер сбросил кэш решений: список кандидатов пересобирается, а не
            // пропадает — пользователь видит новый порядок и новый выбор.
            try {
              const list = await getJson(`mmproj?model=${encodeURIComponent(modelId)}`)
              setMmProjList(list)
            } catch {
              setMmProjList(null)
            }
            setError(null)
            setNotice(path ? t('mm.proj.selectedNotice') : t('mm.proj.resetNotice'))
          } catch (failure) {
            setError(message(failure))
          } finally {
            setBusy(null)
          }
        },
        [mmModelId, load, t],
      )

      /** Разбор одного файла проектора по запросу UI (размер, модальности, совместимость). */
      const checkProjector = React.useCallback(
        async (path: string) => {
          const file = String(path || '').trim()
          if (!file) return
          setBusy('mm-proj-check')
          try {
            const result = await postJson('mmproj/info', { path: file, model: mmModelId() })
            setMmProjInfo(result)
            if (!result || !result.ok) {
              setError((result && result.error) || t('mm.proj.checkFailed', { error: '—' }))
              return
            }
            setError(null)
            setNotice(
              t('mm.proj.checked', {
                name: (result.info && result.info.name) || file,
                size: formatBytes(result.info && result.info.size),
              }),
            )
          } catch (failure) {
            setError(message(failure))
          } finally {
            setBusy(null)
          }
        },
        [mmModelId, t],
      )

      /** Кандидаты в проекторы: GET mmproj отдаёт их вместе с причинами отказа. */
      const scanProjectors = React.useCallback(async () => {
        const modelId = mmModelId()
        if (!modelId) {
          setError(t('mm.proj.noModel'))
          return
        }
        setBusy('mm-proj-scan')
        try {
          const result = await getJson(`mmproj?model=${encodeURIComponent(modelId)}`)
          setMmProjList(result)
          setError(null)
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [mmModelId, t])

      /** Скачивание проектора из репозитория HF: прогресс идёт в общий список загрузок. */
      const downloadProjector = React.useCallback(
        async (repo: string, file: string, size: number) => {
          if (!disclaimerAccepted) {
            setDisclaimerOpen(true)
            setNotice(t('disclaimer.gate'))
            return
          }
          setBusy('mm-proj-download')
          try {
            const result = await postJson('mmproj/download', { repo, file, size })
            if (!result || !result.ok) {
              if (result && result.code === 'disclaimer-required') setDisclaimerOpen(true)
              setError((result && result.error) || 'download failed')
              return
            }
            setError(null)
            setNotice(t('mm.proj.downloadNotice', { file }))
            await load()
          } catch (failure) {
            setError(message(failure))
          } finally {
            setBusy(null)
          }
        },
        [disclaimerAccepted, load, t],
      )

      /** «Применить рекомендованный контекст»: рекомендованное значение из /state. */
      const applyRecommendedContext = React.useCallback(async () => {
        const mmState = data && data.multimodal ? data.multimodal : null
        const resources = mmState && mmState.resources ? mmState.resources : null
        const recommended = resources ? Number(resources.recommendedContextSize || 0) : 0
        if (!recommended) return
        const next = await save({ contextSize: recommended })
        if (next) setNotice(t('mm.res.applied', { value: recommended }))
      }, [data, save, t])

      /** Предзагрузка модели: «Ready» появляется только после ответа сервера. */
      const mmLoad = React.useCallback(async () => {
        const modelId = mmModelId()
        if (!modelId) {
          setError(t('mm.proj.noModel'))
          return
        }
        if (!disclaimerAccepted) {
          setDisclaimerOpen(true)
          setNotice(t('disclaimer.gate'))
          return
        }
        setBusy('mm-load')
        try {
          const result = await postJson('multimodal/load', { model: modelId })
          if (!result || !result.ok) {
            if (result && result.code === 'disclaimer-required') setDisclaimerOpen(true)
            setError((result && result.error) || 'load failed')
            return
          }
          if (result.state) setData(result.state)
          else await load()
          setError(null)
          setNotice(
            t('mm.res.loaded', {
              mode: result.mode === 'server' ? t('mm.res.serverMode') : t('mm.res.textMode'),
              context: result.contextSize || (result.state && result.state.settings && result.state.settings.contextSize) || '—',
            }),
          )
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [disclaimerAccepted, mmModelId, load, t])

      const mmUnload = React.useCallback(async () => {
        setBusy('mm-unload')
        try {
          const result = await postJson('multimodal/unload', {})
          if (result && result.state) setData(result.state)
          else await load()
          setError(null)
          setNotice(t('mm.res.unloaded'))
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [load, t])

      const runGuarded = React.useCallback((payload: any, estimate: any, run: (override?: any) => void) => {
        // Любое действие со скачиванием или запуском модели проходит через
        // эту точку: без принятого дисклеймера показываем окно и ничего не
        // запускаем.
        if (!disclaimerAccepted) {
          setPlanPreview(null)
          setDisclaimerOpen(true)
          setNotice(t('disclaimer.gate'))
          return
        }
        if (estimate && estimate.status === 'no') {
          setPlanPreview(null)
          setModal({ ...payload, estimate, run })
          return
        }
        run()
      }, [disclaimerAccepted, t])

      const closeModal = React.useCallback(() => {
        setModal(null)
        setPlanPreview(null)
      }, [])

      const forceModal = React.useCallback(() => {
        const current = modal
        setModal(null)
        setPlanPreview(null)
        if (current && current.run) current.run()
      }, [modal])

      const autoPlan = React.useCallback(async () => {
        const current = modal
        if (!current) return
        setBusy('plan')
        try {
          const result = await postJson('plan', {
            repo: current.repo,
            file: current.file,
            quant: current.quant,
            sizeBytes: current.sizeBytes,
            contextSize: current.estimate ? current.estimate.contextSize : undefined,
          })
          if (!result || !result.ok || !result.plan) {
            setError((result && result.error) || 'plan failed')
            return
          }
          const plan = result.plan
          setPlanPreview(plan)
          await save({
            contextSize: plan.contextSize,
            computeMode: plan.computeMode,
            gpuLayers: plan.gpuLayers,
          })
          if (current.cardKey && plan.quant) {
            setQuantChoice((prev: any) => ({ ...prev, [current.cardKey]: plan.quant }))
          }
          setNotice(
            t('notice.auto', {
              changes: (plan.changes || []).map((change: any) => describeChange(t, change)).join(' · '),
              quant: plan.quant,
              context: plan.contextSize,
              mode: t(`mode.${plan.computeMode}.label`),
              vram: formatGb(plan.estimate.vramBytes),
              ram: formatGb(plan.estimate.ramBytes),
            }),
          )
          setModal(null)
          if (current.run) current.run({ quant: plan.quant, contextSize: plan.contextSize })
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [modal, save, t])

      const ensureEstimates = React.useCallback(async (items: any[]) => {
        if (!items.length) return
        try {
          const result = await postJson('estimates', { items })
          if (!result || !result.ok) return
          setEstimates((prev: any) => {
            const next = { ...prev }
            ;(result.results || []).forEach((entry: any, index: number) => {
              const source = items[index]
              if (entry && entry.ok && source) next[keyOf(source.repo, source.file)] = entry.estimate
            })
            return next
          })
        } catch {
          /* оценка не критична */
        }
      }, [])

      /**
       * Поиск с фильтрами. `overrides` нужны кнопкам быстрых диапазонов и
       * селекту сортировки: они применяют значение сразу, не дожидаясь
       * следующего рендера, иначе запрос ушёл бы со старым состоянием.
       */
      const runSearch = React.useCallback(async (overrides: any = {}) => {
        const trimmed = query.trim()
        if (!trimmed) return
        const nextMin = overrides.minB !== undefined ? overrides.minB : minB
        const nextMax = overrides.maxB !== undefined ? overrides.maxB : maxB
        const nextSort = overrides.sort !== undefined ? overrides.sort : sort
        setBusy('search')
        setSearch(null)
        try {
          const params = new URLSearchParams()
          params.set('q', trimmed)
          const low = billionsOf(nextMin)
          const high = billionsOf(nextMax)
          if (low != null) params.set('min', String(low))
          if (high != null) params.set('max', String(high))
          params.set('sort', nextSort === 'downloads' ? 'downloads' : 'trending')
          const result = await getJson(`hf/search?${params.toString()}`)
          setSearch(result)
          setError(null)
          const items: any[] = []
          for (const item of result.items || []) {
            const quant = item.defaultQuant
            const option = (item.quants || []).find((entry: any) => entry.quant === quant) || (item.quants || [])[0]
            if (!option) continue
            setQuantChoice((prev: any) => (prev[item.repo] ? prev : { ...prev, [item.repo]: option.quant }))
            items.push({ repo: item.repo, file: option.name || option.file, sizeBytes: option.size, quant: option.quant })
          }
          await ensureEstimates(items)
        } catch (failure) {
          setError(message(failure))
        } finally {
          setBusy(null)
        }
      }, [query, minB, maxB, sort, ensureEstimates])

      const refreshEstimate = React.useCallback(
        async (repo: string, option: any) => {
          if (!option) return
          const key = keyOf(repo, option.file || option.name)
          if (estimates[key]) return
          await ensureEstimates([{ repo, file: option.file || option.name, sizeBytes: option.size, quant: option.quant }])
        },
        [estimates, ensureEstimates],
      )

      if (!data) {
        return h(
          'div',
          { style: s.root },
          // Плашка «AS IS» видна и до загрузки настроек: это постоянный
          // юридический дисклеймер, а не часть карточки с данными.
          h(AsIsBanner, { s, t, onOpen: () => setDisclaimerOpen(true) }),
          h('div', { style: s.header }, h('div', { style: s.title }, t('app.title'))),
          error ? h('div', { style: s.error }, error) : h('div', { style: s.cardMeta }, t('common.loading')),
        )
      }

      const settings = data.settings
      const hardware = data.hardware
      const presets = data.presets || []
      const computeModes = data.computeModes || []
      const currentPreset = presets.find((preset: any) => preset.id === settings.preset)
      const currentMode = computeModes.find((mode: any) => mode.id === settings.computeMode)
      const selectedModel = (data.models || []).find((model: any) => model.id === settings.selectedModel)

      const applyPreset = (id: string): void => {
        const preset = presets.find((entry: any) => entry.id === id)
        if (!preset) return
        void save({
          preset: id,
          computeMode: preset.computeMode,
          contextSize: preset.contextSize,
          gpuLayers: preset.gpuLayers,
          flashAttention: preset.flashAttention,
          kvCache: preset.kvCache,
          vramReserveMb: preset.vramReserveMb,
        })
      }

      const renderCard = (item: any, kind: string) => {
        const cardKey = kind === 'catalog' ? item.id : item.repo
        const quants = item.quants || []
        const choice = quantChoice[cardKey] || item.defaultQuant || (quants[0] && quants[0].quant)
        const option = quants.find((entry: any) => entry.quant === choice) || quants[0]
        const payload = {
          id: kind === 'catalog' ? item.id : undefined,
          repo: item.repo,
          file: option ? option.file || option.name : undefined,
          quant: option ? option.quant : undefined,
          sizeBytes: option ? option.size : 0,
          label: item.label,
          cardKey,
        }
        // Установленная копия того же файла: её `multimodal` (проектор и
        // модальности) показывается пилюлями прямо на карточке каталога.
        const installedModel = (data.models || []).find((model: any) =>
          quants.some((entry: any) => model.relative.replace(/\\/g, '/') === (entry.file || entry.name)),
        )
        return h(ModelCard, {
          key: cardKey,
          s,
          c,
          t,
          busy,
          item: {
            ...item,
            multimodal: item.multimodal || (installedModel ? installedModel.multimodal : null),
            quants: quants.map((entry: any) => ({
              ...entry,
              file: entry.file || entry.name,
              installed: entry.installed || installedFiles.indexOf(entry.file || entry.name) >= 0,
            })),
          },
          selectedQuant: choice,
          estimates,
          jobs: data.downloads || [],
          installedFiles,
          onQuantChange: (value: string) => {
            setQuantChoice((prev: any) => ({ ...prev, [cardKey]: value }))
            const next = quants.find((entry: any) => entry.quant === value)
            if (kind === 'hf' && next) void refreshEstimate(item.repo, next)
          },
          onDownloadProjector: (repo: string, file: string, size: number) => {
            void downloadProjector(repo, file, size)
          },
          onDownload: () => {
            const estimate = option ? option.estimate || estimates[keyOf(item.repo, option.file || option.name)] : null
            runGuarded(payload, estimate, (override?: any) => {
              void doDownload({ ...payload, ...(override || {}) })
            })
          },
          onSelect: () => {
            const estimate = option ? option.estimate || estimates[keyOf(item.repo, option.file || option.name)] : null
            runGuarded({ ...payload, kind: 'select' }, estimate, () => {
              const fileName = option ? option.file || option.name : ''
              const localModel = (data.models || []).find(
                (model: any) => model.relative.replace(/\\/g, '/') === fileName || model.name === item.label,
              )
              void doSelect((localModel && localModel.id) || item.id || item.repo)
            })
          },
        })
      }

      const languageOptions = [{ value: 'auto', label: t('lang.auto') }].concat(
        LANGS.map((entry: any) => ({ value: entry.id, label: entry.label })),
      )

      /* ---- фильтры поиска на HF: быстрые диапазоны и свободные границы ---- */

      const paramsPresets = [
        { id: 'small', min: null, max: 2, label: t('search.params.small'), hint: '' },
        { id: 'mid', min: 2, max: 5, label: t('search.params.mid'), hint: t('search.params.midHint') },
        { id: 'large', min: 6, max: 9, label: t('search.params.large'), hint: '' },
        { id: 'all', min: null, max: null, label: t('search.params.all'), hint: '' },
      ]
      const rangeLow = billionsOf(minB)
      const rangeHigh = billionsOf(maxB)
      const activePreset = paramsPresets.find(
        (preset: any) => (preset.min ?? null) === rangeLow && (preset.max ?? null) === rangeHigh,
      )

      const applyParamsPreset = (preset: any): void => {
        const nextMin = preset.min == null ? '' : String(preset.min)
        const nextMax = preset.max == null ? '' : String(preset.max)
        setMinB(nextMin)
        setMaxB(nextMax)
        // Если поиск уже выполнялся — сразу повторяем его с новым диапазоном.
        if (query.trim()) void runSearch({ minB: nextMin, maxB: nextMax })
      }

      /** Подпись диапазона для итоговой строки и пустого результата. */
      const rangeLabel = (low: any, high: any): string => {
        const from = billionsOf(low)
        const to = billionsOf(high)
        if (from != null && to != null) return t('search.params.range', { min: from, max: to })
        if (to != null) return t('search.params.upTo', { max: to })
        if (from != null) return t('search.params.from', { min: from })
        return ''
      }

      const sortOptions = [
        { value: 'trending', label: t('search.sort.trending') },
        { value: 'downloads', label: t('search.sort.downloads') },
      ]
      const searchRangeLabel = search ? rangeLabel(search.minB, search.maxB) : ''

      return h(
        'div',
        { style: s.root },

        /* --- постоянная плашка «AS IS» прямо над заголовком аддона --- */
        h(AsIsBanner, { s, t, onOpen: () => setDisclaimerOpen(true) }),

        h(
          'div',
          { style: s.headerRow },
          h(
            'div',
            { style: { flex: '1 1 260px', display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: s.title }, t('app.title')),
            h('div', { style: s.subtitle }, t('app.subtitle', { provider: data.provider })),
          ),
          h(
            'div',
            { style: { flex: '0 1 190px', minWidth: 160 } },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: s.label }, t('lang.label')),
              h(Select, {
                s,
                c,
                value: settings.uiLang,
                options: languageOptions,
                onChange: (value: string) => void save({ uiLang: value }),
              }),
            ),
          ),
        ),

        /* --- вкладки: настройки и документация --- */
        h(
          'div',
          { style: s.tabs },
          h(
            'button',
            { style: tab === 'settings' ? s.tabActive : s.tab, onClick: () => setTab('settings') },
            t('tabs.settings'),
          ),
          h(
            'button',
            { style: tab === 'docs' ? s.tabActive : s.tab, onClick: () => setTab('docs') },
            t('tabs.docs'),
          ),
        ),

        tab === 'docs'
          ? h(DocsPanel, {
              s,
              c,
              t,
              docs,
              onReload: () => setDocsNonce((value: number) => value + 1),
            })
          : null,

        tab === 'settings'
          ? h(
              React.Fragment,
              null,
              !disclaimerAccepted
                ? h(
                    'div',
                    { style: { ...s.card, borderColor: c.warn } },
                    h(
                      'div',
                      { style: s.row },
                      h(
                        'div',
                        { style: { ...s.cardMeta, flex: '1 1 260px', color: c.warn } },
                        t('disclaimer.gate'),
                      ),
                      h(
                        'button',
                        { style: s.buttonPrimary, onClick: () => setDisclaimerOpen(true) },
                        t('disclaimer.open'),
                      ),
                    ),
                  )
                : null,

        error ? h('div', { style: s.error }, error) : null,

        notice
          ? h(
              'div',
              { style: { ...s.card, borderColor: c.ok } },
              h(
                'div',
                { style: s.row },
                h('div', { style: { ...s.cardMeta, flex: '1 1 260px', color: c.ok } }, notice),
                h('button', { style: s.buttonGhost, onClick: () => setNotice(null) }, t('common.hide')),
              ),
            )
          : null,

        /* --- 1. железо, режим, ресурсы --- */
        h(
          'div',
          { style: s.section },
          h('div', { style: s.sectionTitle }, t('section.hardware')),
          h(
            'div',
            { style: s.grid },
            h(
              Field,
              { s, label: t('field.computeMode'), hint: currentMode ? t(currentMode.hintKey) : undefined },
              h(Select, {
                s,
                c,
                value: settings.computeMode,
                options: computeModes.map((mode: any) => ({ value: mode.id, label: t(mode.labelKey) })),
                onChange: (value: string) => void save({ computeMode: value }),
              }),
            ),
            h(
              Field,
              { s, label: t('field.preset'), hint: currentPreset ? t(currentPreset.summaryKey) : undefined },
              h(Select, {
                s,
                c,
                value: settings.preset,
                options: presets.map((preset: any) => ({ value: preset.id, label: t(preset.labelKey) })),
                onChange: applyPreset,
              }),
            ),
            h(
              Field,
              { s, label: t('field.profile'), hint: currentPreset ? `${t('field.quant')}: ${currentPreset.quant}` : undefined },
              h(
                'div',
                { style: { ...s.row, gap: 8 } },
                h(
                  'button',
                  { style: s.buttonPrimary, onClick: detect, disabled: busy === 'detect' },
                  busy === 'detect' ? t('btn.detecting') : t('btn.detect'),
                ),
                h('button', { style: s.button, onClick: () => void load() }, t('common.refresh')),
                h(
                  'button',
                  {
                    style: s.button,
                    onClick: () => void doUnload(),
                    disabled: busy === 'unload',
                    title: t('btn.unload'),
                  },
                  busy === 'unload' ? t('btn.unloading') : t('btn.unload'),
                ),
              ),
            ),
          ),
          h(HardwarePanel, { s, c, t, hardware, memory: data.memory, environment: data.environment }),

          h(CudaPanel, {
            s,
            c,
            t,
            cuda: data.cuda,
            job: data.cudaJob,
            dirDraft: cudaDraft,
            scan: cudaScan,
            warn: cudaWarn,
            busy,
            onModeChange: setCudaMode,
            onSetChange: setCudaDllSet,
            onDirChange: setCudaDraft,
            onDirCommit: commitCudaDir,
            onBrowse: () => void openPicker('cuda', cudaDraft),
            onToggleUserPath: toggleCudaUserPath,
            onInstall: startCudaInstall,
            onCancel: cancelCuda,
            onScan: scanCuda,
            onUse: useCudaDir,
          }),

          h(MultimodalPanel, {
            s,
            c,
            t,
            mm: data.multimodal,
            settings,
            modelId: mmModelId(),
            projectors: mmProjList,
            checked: mmProjInfo,
            pathDraft: mmProjPath,
            picker: picker && picker.target === 'mmproj' ? picker : null,
            jobs: data.downloads || [],
            memory: data.memory,
            busy,
            onToggle: setMmEnabled,
            onResourceMode: setMmResourceMode,
            onBuild: setMmBuild,
            onMmprojOnGpu: setMmprojOnGpu,
            onImagesMax: setMmImagesMax,
            onEngineInstall: installEngine,
            onEngineCancel: cancelEngine,
            onEngineRemove: removeEngine,
            onSelect: selectProjector,
            onReset: () => {
              // Сброс очищает и черновик: иначе в поле остался бы путь, который
              // сервер уже не использует.
              setMmProjPath('')
              setMmProjInfo(null)
              void selectProjector('')
            },
            onCheck: checkProjector,
            onScan: scanProjectors,
            onPathChange: changeMmProjPath,
            onPick: () => void openPicker('mmproj', settings.modelsDir),
            onPickFile: (target: string) => {
              pick(target)
              void checkProjector(target)
            },
            onNavigate: navigate,
            onClosePicker: () => setPicker(null),
            onApplyRecommended: applyRecommendedContext,
            onLoad: mmLoad,
            onUnload: mmUnload,
          }),

          selectedModel
            ? h(
                'div',
                { style: s.card },
                h('div', { style: s.row },
                  h('div', { style: { ...s.cardTitle, flex: '1 1 auto' } }, t('models.selected', { name: selectedModel.name })),
                  h(Badge, {
                    s,
                    c,
                    status: selectedModel.estimate ? selectedModel.estimate.status : 'tight',
                    label: selectedModel.estimate ? t(`status.${selectedModel.estimate.status}`) : '—',
                  }),
                ),
                h(EstimateView, { s, c, t, estimate: selectedModel.estimate }),
              )
            : h('div', { style: s.cardMeta }, t('models.notSelected')),
        ),

        /* --- 2. каталоги --- */
        h(
          'div',
          { style: s.section },
          h('div', { style: s.sectionTitle }, t('section.dirs')),
          h(Field, { s, label: t('field.modelsDir') },
            h('div', { style: s.row },
              h('input', {
                style: s.field,
                value: modelsDraft,
                spellCheck: false,
                onChange: (event: any) => setModelsDraft(event.target.value),
                onBlur: () => void save({ modelsDir: modelsDraft }),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') void save({ modelsDir: modelsDraft })
                },
              }),
              h('button', { style: s.button, onClick: () => void openPicker('models', modelsDraft) }, t('btn.browse')),
            ),
          ),
          h(Field, { s, label: t('field.cacheDir') },
            h('div', { style: s.row },
              h('input', {
                style: s.field,
                value: cacheDraft,
                spellCheck: false,
                onChange: (event: any) => setCacheDraft(event.target.value),
                onBlur: () => void save({ cacheDir: cacheDraft }),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') void save({ cacheDir: cacheDraft })
                },
              }),
              h('button', { style: s.button, onClick: () => void openPicker('cache', cacheDraft) }, t('btn.browse')),
            ),
          ),
          h('div', { style: s.hint }, t('dirs.envNote', { dir: settings.cacheDir })),
          // Пикер проектора рисуется в секции «Мультимодальность»: он выбирает
          // файл, а не каталог, и не должен появляться среди каталогов.
          picker && picker.target !== 'mmproj'
            ? h(
                'div',
                { style: s.picker },
                h(
                  'div',
                  { style: s.row },
                  h('div', { style: { ...s.mono, flex: '1 1 240px', wordBreak: 'break-all' } }, picker.data ? picker.data.path : t('picker.reading')),
                  h('button', { style: s.button, onClick: () => void navigate(picker.data && picker.data.parent), disabled: !picker.data || !picker.data.parent }, t('btn.up')),
                  h('button', { style: s.buttonPrimary, onClick: () => pick(picker.data ? picker.data.path : ''), disabled: !picker.data }, t('btn.pickFolder')),
                  h('button', { style: s.button, onClick: () => setPicker(null) }, t('common.close')),
                ),
                picker.data && picker.data.drives && picker.data.drives.length
                  ? h('div', { style: s.row }, ...picker.data.drives.map((drive: string) =>
                      h('button', { key: drive, style: s.buttonGhost, onClick: () => void navigate(drive) }, drive),
                    ))
                  : null,
                h(
                  'div',
                  { style: { ...s.list, maxHeight: 200, overflow: 'auto' } },
                  ...((picker.data && picker.data.dirs) || []).map((dir: any) =>
                    h(
                      'div',
                      { key: dir.path, style: { ...s.row, cursor: 'pointer', padding: '2px 0' }, onClick: () => void navigate(dir.path) },
                      h('span', { style: s.cardMeta }, '📁'),
                      h('span', { style: { fontSize: 12 } }, dir.name),
                    ),
                  ),
                  (picker.data && (picker.data.dirs || []).length === 0)
                    ? h('div', { style: s.cardMeta }, t('picker.noDirs'))
                    : null,
                ),
                picker.data && (picker.data.files || []).length
                  ? h('div', { style: s.cardMeta }, t('picker.gguf', { count: picker.data.files.length }))
                  : null,
              )
            : null,
        ),

        /* --- 3. параметры --- */
        h(
          'div',
          { style: s.section },
          h('div', { style: s.sectionTitle }, t('section.params')),
          h(
            'div',
            { style: s.grid },
            h(Field, { s, label: t('field.context') },
              h(NumberField, { s, value: settings.contextSize, min: 512, max: 262144, step: 512, onCommit: (value: number) => void save({ contextSize: value }) }),
            ),
            h(Field, { s, label: t('field.gpuLayers') },
              h(Select, {
                s,
                c,
                value: String(settings.gpuLayers),
                options: [
                  { value: 'auto', label: t('gpuLayers.auto') },
                  { value: '0', label: t('gpuLayers.cpu') },
                  { value: '10', label: '10' },
                  { value: '20', label: '20' },
                  { value: '30', label: '30' },
                  { value: '40', label: '40' },
                  { value: '60', label: '60' },
                  { value: '999', label: t('gpuLayers.all') },
                  ...(['auto', '0', '10', '20', '30', '40', '60', '999'].indexOf(String(settings.gpuLayers)) >= 0
                    ? []
                    : [{ value: String(settings.gpuLayers), label: String(settings.gpuLayers) }]),
                ],
                onChange: (value: string) => void save({ gpuLayers: value === 'auto' ? 'auto' : Number(value) }),
              }),
            ),
            h(Field, { s, label: t('field.kvCache') },
              h(Select, {
                s,
                c,
                value: settings.kvCache,
                options: [
                  { value: 'q8_0', label: t('kv.q8') },
                  { value: 'f16', label: t('kv.f16') },
                ],
                onChange: (value: string) => void save({ kvCache: value }),
              }),
            ),
            h(Field, { s, label: t('field.vramReserve'), hint: t('field.vramReserve.hint') },
              h(NumberField, { s, value: settings.vramReserveMb, min: 0, max: 16384, step: 128, onCommit: (value: number) => void save({ vramReserveMb: value }) }),
            ),
            h(Field, { s, label: t('field.threads'), hint: t('field.threads.hint') },
              h(NumberField, { s, value: settings.threads, min: 0, max: 512, onCommit: (value: number) => void save({ threads: value }) }),
            ),
            h(Field, { s, label: t('field.temperature') },
              h(NumberField, { s, value: settings.temperature, min: 0, max: 2, step: 0.05, onCommit: (value: number) => void save({ temperature: value }) }),
            ),
            h(Field, { s, label: t('field.maxTokens') },
              h(NumberField, { s, value: settings.maxTokens, min: 64, max: 32768, step: 64, onCommit: (value: number) => void save({ maxTokens: value }) }),
            ),
            h(Field, { s, label: t('field.repeatPenalty'), hint: t('field.repeatPenalty.hint') },
              h(NumberField, {
                s,
                value: settings.repeatPenalty ?? 1.12,
                min: 1,
                max: 2,
                step: 0.01,
                onCommit: (value: number) => void save({ repeatPenalty: value }),
              }),
            ),
          ),
          h(CheckboxLine, {
            s,
            checked: settings.flashAttention,
            onChange: (value: boolean) => void save({ flashAttention: value }),
            text: t('checkbox.flash'),
          }),
          h(CheckboxLine, {
            s,
            checked: settings.pythonHint,
            onChange: (value: boolean) => void save({ pythonHint: value }),
            text: t('checkbox.python'),
          }),
          h(CheckboxLine, {
            s,
            checked: settings.langLock !== false,
            onChange: (value: boolean) => void save({ langLock: value }),
            text: t('checkbox.langLock'),
          }),
        ),

        /* --- 4. каталог моделей --- */
        h(
          'div',
          { style: s.section },
          h('div', { style: s.sectionTitle }, t('section.catalog')),
          h('div', { style: s.hint }, t('models.into', { dir: settings.modelsDir })),
          ...(data.recommended || []).map((item: any) => renderCard(item, 'catalog')),
        ),

        /* --- 5. поиск на HF --- */
        h(
          'div',
          { style: s.section },
          h('div', { style: s.sectionTitle }, t('section.search')),
          h(
            'div',
            { style: { ...s.row, alignItems: 'stretch' } },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flex: '1 1 260px',
                  padding: '0 10px',
                  border: `1px solid ${c.fieldBorder}`,
                  borderRadius: 6,
                  background: c.field,
                },
              },
              h(
                'svg',
                { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: c.muted, strokeWidth: 2, strokeLinecap: 'round' },
                h('circle', { cx: 11, cy: 11, r: 7 }),
                h('line', { x1: 16.5, y1: 16.5, x2: 21, y2: 21 }),
              ),
              h('input', {
                style: { ...s.field, border: 'none', background: 'transparent', padding: '7px 0', flex: '1 1 auto' },
                placeholder: t('search.placeholder'),
                value: query,
                spellCheck: false,
                onChange: (event: any) => setQuery(event.target.value),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') void runSearch()
                },
              }),
            ),
            h('button', { style: s.buttonPrimary, onClick: () => void runSearch(), disabled: busy === 'search' }, busy === 'search' ? t('btn.searching') : t('btn.search')),
          ),
          /* Быстрые диапазоны параметров — как фильтр «Number of parameters» на HF. */
          h(
            'div',
            { style: { ...s.row, alignItems: 'center' } },
            h('div', { style: s.label }, t('search.params')),
            ...paramsPresets.map((preset: any) =>
              h(
                'button',
                {
                  key: preset.id,
                  style: activePreset && activePreset.id === preset.id ? s.buttonPrimary : s.button,
                  onClick: () => applyParamsPreset(preset),
                  title: preset.hint || undefined,
                },
                preset.hint ? `${preset.label} · ${preset.hint}` : preset.label,
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' } },
              h('input', {
                style: { ...s.field, width: 78 },
                type: 'number',
                min: 0,
                step: 0.5,
                inputMode: 'decimal',
                placeholder: t('search.params.min'),
                title: t('search.params.min'),
                value: minB,
                onChange: (event: any) => setMinB(event.target.value),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') void runSearch()
                },
              }),
              h('span', { style: s.cardMeta }, '–'),
              h('input', {
                style: { ...s.field, width: 78 },
                type: 'number',
                min: 0,
                step: 0.5,
                inputMode: 'decimal',
                placeholder: t('search.params.max'),
                title: t('search.params.max'),
                value: maxB,
                onChange: (event: any) => setMaxB(event.target.value),
                onKeyDown: (event: any) => {
                  if (event.key === 'Enter') void runSearch()
                },
              }),
              h(Select, {
                s,
                c,
                value: sort,
                options: sortOptions,
                onChange: (value: string) => {
                  const next = value === 'downloads' ? 'downloads' : 'trending'
                  setSort(next)
                  if (query.trim()) void runSearch({ sort: next })
                },
                style: { width: 142 },
              }),
            ),
          ),
          h('div', { style: s.hint }, t('search.filters.note')),
          search && (search.items || []).length === 0
            ? h(
                'div',
                { style: s.cardMeta },
                searchRangeLabel
                  ? t('search.empty.filtered', { query: search.query, range: searchRangeLabel })
                  : t('search.empty', { query: search.query }),
              )
            : null,
          search
            ? h(
                'div',
                { style: s.hint },
                [
                  t('search.summary', { count: (search.items || []).length }),
                  searchRangeLabel,
                  t(`search.sort.${search.sort === 'downloads' ? 'downloads' : 'trending'}`),
                ]
                  .filter((part) => Boolean(part))
                  .join(' · '),
              )
            : null,
          ...((search && search.items) || []).map((item: any) =>
            renderCard(
              {
                ...item,
                params: t('search.stats', { downloads: item.downloads, likes: item.likes }),
                paramsBadge: item.paramsLabel || null,
                quants: (item.quants || []).map((entry: any) => ({ quant: entry.quant, file: entry.name, size: entry.size })),
              },
              'hf',
            ),
          ),
        ),

        /* --- 6. установленные --- */
        h(
          'div',
          { style: s.section },
          h(
            'div',
            { style: s.row },
            h('div', { style: { ...s.sectionTitle, flex: '1 1 auto' } }, t('section.installed', { count: (data.models || []).length })),
            h(
              'button',
              {
                style: s.button,
                onClick: async () => {
                  setBusy('rescan')
                  try {
                    await postJson('rescan', {})
                    await load()
                  } catch (failure) {
                    setError(message(failure))
                  } finally {
                    setBusy(null)
                  }
                },
                disabled: busy === 'rescan',
              },
              busy === 'rescan' ? t('btn.rescanning') : t('btn.rescan'),
            ),
          ),
          (data.models || []).length === 0
            ? h('div', { style: s.cardMeta }, t('models.none'))
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                ...(data.models || []).map((model: any) =>
                  h(
                    'div',
                    { key: model.id, style: s.card },
                    h(
                      'div',
                      { style: { ...s.row, alignItems: 'flex-end' } },
                      h(
                        'div',
                        { style: { flex: '1 1 240px', minWidth: 160 } },
                        h('div', { style: s.cardTitle }, model.name),
                        h('div', { style: { ...s.mono, wordBreak: 'break-all' } }, model.relative),
                        h(MmBadges, { c, t, multimodal: model.multimodal }),
                      ),
                      h('div', { style: { ...s.cardMeta, ...s.mono, flex: '0 1 90px' } }, model.quant || '—'),
                      h('div', { style: { ...s.cardMeta, flex: '0 1 90px', textAlign: 'right' } }, formatBytes(model.size)),
                      model.estimate
                        ? h(Badge, { s, c, status: model.estimate.status, label: t(`status.${model.estimate.status}`) })
                        : null,
                      h(
                        'button',
                        {
                          style: settings.selectedModel === model.id ? s.button : s.buttonPrimary,
                          onClick: () => {
                            runGuarded(
                              {
                                ...model,
                                kind: 'select',
                                cardKey: model.id,
                                label: model.name,
                                file: model.relative,
                                quant: model.quant,
                                sizeBytes: model.size,
                              },
                              model.estimate,
                              () => {
                                void doSelect(model.id)
                              },
                            )
                          },
                        },
                        settings.selectedModel === model.id ? t('btn.selected') : t('btn.select'),
                      ),
                      h(
                        'button',
                        {
                          style: s.buttonDangerGhost,
                          title: t('delete.title'),
                          onClick: () => {
                            setDeleteError(null)
                            setDeleteTarget(model)
                          },
                        },
                        t('btn.delete'),
                      ),
                    ),
                    h(EstimateView, { s, c, t, estimate: model.estimate, compact: true }),
                  ),
                ),
              ),
          h('div', { style: s.hint }, t('footer', { pkg: data.packageDir, file: data.settingsFile })),
        ),

        deleteTarget
          ? h(DeleteModal, {
              s,
              c,
              t,
              model: deleteTarget,
              selected: settings.selectedModel === deleteTarget.id,
              busy: deleting,
              error: deleteError,
              onCancel: () => {
                if (deleting) return
                setDeleteTarget(null)
                setDeleteError(null)
              },
              onConfirm: () => void doDelete(),
            })
          : null,

        modal
          ? h(FitModal, {
              s,
              c,
              t,
              modal,
              plan: planPreview,
              busy,
              onCancel: closeModal,
              onPlan: () => void autoPlan(),
              onForce: forceModal,
            })
          : null,
            )
          : null,

        disclaimerOpen
          ? h(DisclaimerModal, {
              s,
              c,
              t,
              version: disclaimerVersion,
              busy: disclaimerBusy,
              onAccept: () => void acceptDisclaimer(),
              onLater: () => setDisclaimerOpen(false),
            })
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx: any) {
        const localeRef = { current: null as any }

        const setupLocale = (scope: any): void => {
          try {
            localeRef.current = scope.locale
          } catch {
            localeRef.current = null
          }
          const register = (): (() => void) => {
            const disposers: any[] = []
            for (const lang of ['ru', 'en', 'zh', 'es']) {
              try {
                disposers.push(scope.locale.register(NS, lang, DICT[lang]))
              } catch {
                /* язык уже зарегистрирован этим плагином */
              }
            }
            return () => {
              for (const dispose of disposers) {
                try {
                  dispose()
                } catch {
                  /* уже снят */
                }
              }
            }
          }
          try {
            scope.effect(register, 'local-node-llm: locale dictionaries')
          } catch {
            register()
          }

          /**
           * Активная локаль DSH уходит на сервер: название провайдера и
           * описания моделей в списке чата локализуются там, а сервер не видит
           * браузерную локаль. Подписка ловит смену языка — сервер
           * перерегистрирует адаптер, и список моделей обновляется без
           * перезагрузки страницы.
           */
          const report = (): (() => void) => {
            const runtime = scope.locale
            const send = (): void => {
              try {
                const snapshot =
                  runtime && typeof runtime.getLocale === 'function'
                    ? runtime.getLocale()
                    : runtime && typeof runtime.getSnapshot === 'function'
                      ? runtime.getSnapshot()
                      : null
                const active = snapshot && snapshot.active ? String(snapshot.active) : ''
                if (active) void postJson('lang', { lang: active }).catch(() => undefined)
              } catch {
                /* сервис locale ещё не отдал снимок */
              }
            }
            send()
            let off: any = null
            try {
              if (runtime && typeof runtime.subscribe === 'function') off = runtime.subscribe(send)
            } catch {
              off = null
            }
            return () => {
              try {
                if (off) off()
              } catch {
                /* уже отписан */
              }
            }
          }
          try {
            scope.effect(report, 'local-node-llm: report language')
          } catch {
            report()
          }
        }

        if (typeof ctx.inject === 'function') ctx.inject(['locale'], setupLocale)
        else if (ctx.locale) setupLocale(ctx)

        /**
         * Заголовок вкладки в левом меню настроек живёт в слоте DSH, а не в
         * React-дереве карточки, поэтому переводится через сервис locale DSH:
         * `ctx.locale.bind(NS)('nav.title')` читает активный язык в момент
         * вызова. На английском интерфейсе вкладка всегда называется
         * «Local GGUF» — независимо от того, что было выбрано в самой карточке
         * и что лежало в localStorage от прошлых версий плагина.
         *
         * `label` передаётся функцией: DSH вызывает её при каждом пересчёте
         * меню (`resolveSlotLabel`), а меню пересчитывается на смену языка.
         * Переопределение языка в карточке меняет только её текст.
         */
        const sectionLabel = (): string => {
          try {
            const runtime = localeRef.current
            if (runtime && typeof runtime.bind === 'function') {
              const text = String(runtime.bind(NS)('nav.title') ?? '')
              // Сервис вернул сам ключ — словарь ещё не зарегистрирован.
              if (text && text !== 'nav.title') return text
            }
          } catch {
            /* сервис locale ещё не поднялся */
          }
          // Резерв — английская подпись: она не должна зависеть от языка
          // прошлого рендера или сохранённого переопределения.
          return translate('en', 'nav.title')
        }

        // Стабильная ссылка: иначе useEffect подписки на locale перезапускается
        // на каждом рендере.
        const getLocale = (): any => localeRef.current

        let sectionDispose: any = null

        const registerSection = (): void => {
          sectionDispose = ctx.slots.register(
            {
              name: 'settings.section',
              id: 'local-node-llm',
              order: 25,
              label: () => sectionLabel(),
            },
            (slotProps: any) => h(SettingsCard, { ...slotProps, getLocale }),
          )
        }

        ctx.slots.inject('settings.section', () => {
          registerSection()
          return () => {
            const dispose = sectionDispose
            sectionDispose = null
            try {
              if (dispose) dispose()
            } catch {
              /* уже снят */
            }
          }
        })
      },
    }
  },
})
