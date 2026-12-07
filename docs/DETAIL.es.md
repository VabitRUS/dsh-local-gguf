> **⚠️ Importante / Disclaimer (AS IS):** El software se proporciona «TAL CUAL» (AS IS) sin garantías de ningún tipo. Los autores no se hacen responsables de fallos, pérdida de datos ni daños en el hardware: todo se hace bajo su propio riesgo. El texto completo está en la ventana **Descargo de responsabilidad / As-Is Waiver** de la pestaña Ajustes.

# GGUF Local — guía de usuario

Este plugin ejecuta modelos `.gguf` dentro del proceso de DSH mediante
`node-llama-cpp` en un worker thread. No utiliza servidor externo, Ollama ni
endpoints localhost.

## Inicio rápido

1. Abra **Ajustes → GGUF Local**.
2. Acepte el **Descargo de responsabilidad / As-Is Waiver**: la descarga y el
   inicio de modelos permanecen bloqueados hasta entonces.
3. Elija una carpeta de modelos en un disco de datos (por ejemplo `F:\models`).
4. Use **Buscar modelos en Hugging Face** o copie un archivo `.gguf` a la carpeta.
5. Descargue la cuantización necesaria y pulse **Seleccionar** en la tarjeta.

## Entrada multimodal (visión)

`node-llama-cpp@3.22.4`, la última versión publicada, no incluye MTMD: su addon
nativo no contiene ningún símbolo `mtmd`/`clip` y la API pública no expone
`mmproj` ni imágenes. Por eso, cuando el modelo tiene un proyector compatible, el
plugin descarga el `llama-server` oficial de las releases de llama.cpp
(Vulkan/CUDA/CPU según el hardware) y lo ejecuta como proceso aparte, escuchando
solo en `127.0.0.1` con un puerto aleatorio. Los modelos de texto siguen usando la
ruta original dentro del proceso con `node-llama-cpp`.

- **Visión.** Las imágenes de los mensajes de DSH se leen mediante
  `ctx.attachments`, se codifican en base64 y se envían como partes `image_url`
  de OpenAI. Se conserva el orden y se admiten varias imágenes por mensaje.
- **Proyector.** La compatibilidad se comprueba en la cabecera GGUF: familia del
  proyector (`gemma4v`), dimensión de proyección frente a `embedding_length` del
  modelo y el indicador `clip.has_vision_encoder`. Un archivo que solo tenga
  `mmproj` en el nombre nunca se conecta a ciegas.
- **Recursos.** El cálculo incluye pesos (las tablas de embeddings por capa de
  Gemma 3n/4 permanecen en RAM), caché KV por capa (KV compartida y tamaño de
  cabeza con ventana deslizante), proyector, búferes MTMD, tokens visuales,
  prompt de sistema, historial y reserva de respuesta. Tras cargar, el panel
  muestra los tamaños reales de búfer leídos del log de `llama-server`.

## Presets

| Preset | Condición | Cuantización | Contexto | Notas |
| --- | --- | --- | --- | --- |
| Patata (CPU) | Sin GPU o ≤ 4 GB de VRAM | `Q4_K_M` | 8192 | `gpuLayers: 0`, flash attention desactivado |
| 8 GB VRAM | 7–11,5 GB de VRAM (RTX 5060 y similares) | `Q4_K_M` / `Q5_K_M` | 32768 | Flash attention, KV `q8_0`, reserva de 1536 MB |
| 12+ GB VRAM | ≥ 11,5 GB de VRAM | `Q4_K_M` / `Q6_K` | 65536 | Flash attention, KV `q8_0`, reserva de 1024 MB |

El botón **Detectar hardware** consulta la GPU real al worker y aplica el preset
correspondiente. La escalera de backends es **CUDA → Vulkan → CPU** con
`build: 'never'`: un CUDA precompilado incompatible falla de inmediato en lugar
de bloquear el worker.

## Caché KV y contexto

- `q8_0` mantiene la caché KV compacta (aproximadamente la mitad que `f16`) y es
  el valor predeterminado de los presets GPU. Requiere **flash attention**; sin
  él, el estimador cuenta la caché como `f16`.
- `f16` es más preciso pero consume más VRAM. Úselo cuando la calidad importe más
  que la longitud del contexto.
- Un contexto mayor consume VRAM incluso antes del primer token: el estimador
  muestra por separado pesos, caché KV y sobrecarga.
- El plugin mantiene una misma secuencia `LlamaChat` entre mensajes, por lo que
  el prompt del sistema y los turnos anteriores permanecen en la caché KV.
  `usage.cacheReadTokens` indica cuántos tokens se reutilizaron.

## VRAM y RAM

- La **reserva de VRAM** es la cantidad que el estimador deja para Windows y
  otras aplicaciones. Auméntela si el escritorio se ralentiza o hay otra app GPU.
- **Capas GPU** controla la descarga de capas. `auto` deja decidir al motor; un
  valor menor mueve capas a la RAM y ayuda con modelos que no caben.
- Si un modelo no cabe, aparece un aviso con la opción de bajar la cuantización,
  cambiar el contexto o forzar la descarga.
- **Descargar de memoria** libera el modelo, el contexto y la caché KV sin borrar
  el archivo.
- **Eliminar** primero descarga el modelo (Windows mantiene el archivo abierto) y
  después borra el `.gguf` y la subcarpeta vacía.

## Búsqueda de modelos en Hugging Face

- La búsqueda siempre envía `filter=gguf`, por lo que el servidor descarta los
  repositorios safetensors.
- Los rangos de parámetros están disponibles como botones rápidos (hasta 2B,
  2B–5B, 6B–9B) y como campos mínimo/máximo libres en miles de millones. El
  rango se envía a la API y se vuelve a comprobar localmente con `gguf.total`.
- Ordenación: **Trending** usa `trendingScore`; **Downloads** usa `downloads`.
- La tarjeta muestra el tamaño exacto de cada cuantización antes de descargar.

## CUDA 12 Runtime

El panel **CUDA 12 Runtime** instala `cudart64_12.dll`, `cublas64_12.dll` y
`cublasLt64_12.dll` desde PyPI sin pip, cmake ni Visual Studio. La carpeta se
antepone a `process.env.PATH` dentro del proceso anfitrión y del worker antes de
inicializar `node-llama-cpp`, por lo que las DLL se detectan de inmediato. Si una
carpeta de inferencia ya contiene estas DLL, use **Buscar DLL existentes**.

## Descargo de responsabilidad

El plugin se proporciona **TAL CUAL** (AS IS), sin garantías de ningún tipo. La
asignación de memoria, la descarga de contexto y la interacción de bajo nivel con
CUDA/Vulkan se realizan bajo su propio riesgo. El texto completo se muestra en el
diálogo de aceptación y se guarda en la configuración local del plugin junto con
su revisión.
