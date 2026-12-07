> **⚠️ Important / Disclaimer (AS IS):** The software is provided “AS IS”, without warranties of any kind. The authors are not liable for failures, data loss or hardware issues — everything you do is at your own risk. The full text is available in the **Disclaimer / As-Is Waiver** window on the Settings tab.

# Local GGUF — user guide

This plugin runs `.gguf` models inside the DSH process through `node-llama-cpp`
in a worker thread. No external server, Ollama or localhost endpoint is used.

## Quick start

1. Open **Settings → Local GGUF**.
2. Accept the **Disclaimer / As-Is Waiver** — downloads and model launches stay
   blocked until you do.
3. Pick a model folder on a data drive (for example `F:\models`).
4. Use **Search models on Hugging Face** or drop a `.gguf` file into the folder.
5. Download the quant you need and press **Select** on the model card.

## Multimodal input (Vision)

`node-llama-cpp@3.22.4` — the latest release — has no MTMD: its native addon
contains no `mtmd`/`clip` symbols and the public API exposes neither `mmproj` nor
images. For models with a compatible projector the plugin therefore downloads the
official `llama-server` from the llama.cpp releases (Vulkan/CUDA/CPU depending on
your hardware) and runs it as a separate process bound to `127.0.0.1` on a random
port. Plain text models keep the original in-process `node-llama-cpp` path.

- **Vision.** Images from DSH messages are read through `ctx.attachments`,
  base64-encoded and sent as OpenAI `image_url` content parts. Block order is
  preserved and several images per message are supported.
- **Projector.** Compatibility is verified from the GGUF header: projector family
  (`gemma4v`), projection dimension against the model's `embedding_length`, and
  the `clip.has_vision_encoder` flag. A file whose name merely contains `mmproj`
  is never attached blindly.
- **Resources.** The estimate accounts for weights (including the fact that Gemma
  3n/4 per-layer embedding tables stay in RAM), per-layer KV cache (shared KV and
  sliding-window head sizes), the projector, MTMD buffers, visual tokens, system
  prompt, history and the output reserve. After loading, the panel shows the real
  buffer sizes parsed from the `llama-server` log.

## Presets

| Preset | Condition | Quant | Context | Notes |
| --- | --- | --- | --- | --- |
| Potato (CPU) | No GPU or ≤ 4 GB VRAM | `Q4_K_M` | 8192 | `gpuLayers: 0`, flash attention off |
| 8 GB VRAM | 7–11.5 GB VRAM (RTX 5060 class) | `Q4_K_M` / `Q5_K_M` | 32768 | Flash attention, KV `q8_0`, 1536 MB reserve |
| 12+ GB VRAM | ≥ 11.5 GB VRAM | `Q4_K_M` / `Q6_K` | 65536 | Flash attention, KV `q8_0`, 1024 MB reserve |

The **Detect hardware** button asks the worker for the real GPU and applies the
matching preset. The backend ladder is **CUDA → Vulkan → CPU** with
`build: 'never'`: an incompatible prebuilt CUDA fails immediately instead of
hanging the worker.

## KV cache and context

- `q8_0` keeps the KV cache compact (roughly half of `f16`) and is the default
  for GPU presets. It requires **flash attention**; without it the estimator
  counts the cache as `f16`.
- `f16` is more precise but consumes more VRAM. Use it when quality matters more
  than context length.
- A larger context costs VRAM even before the first token: the estimator shows
  weights, KV cache and overhead separately.
- The plugin keeps one `LlamaChat` sequence alive between messages, so the
  system prompt and previous turns remain in the KV cache. `usage.cacheReadTokens`
  shows how many tokens were reused.

## VRAM and RAM

- **VRAM reserve** is the amount the estimator keeps for Windows and other
  applications. Increase it if the desktop stutters or another GPU app is open.
- **GPU layers** controls offloading. `auto` lets the engine decide; a lower
  number moves layers to RAM and is useful for models that do not fit.
- A model that does not fit triggers a warning dialog with the option to reduce
  the quant, change the context or force the download.
- **Unload** frees the model, context and KV cache without deleting the file.
- **Delete** first unloads the model (Windows keeps the file open otherwise),
  then removes the `.gguf` and any empty subfolder.

## Model search on Hugging Face

- The search always sends `filter=gguf`, so safetensors repositories are
  filtered out by the server.
- Parameter ranges are available as quick buttons (up to 2B, 2B–5B, 6B–9B) and
  as free min/max fields in billions. The range is sent to the API and checked
  again locally against `gguf.total`.
- Sorting: **Trending** uses `trendingScore`; **Downloads** uses `downloads`.
- The card shows the exact file size for every quant before downloading.

## CUDA 12 Runtime

The **CUDA 12 Runtime** panel installs `cudart64_12.dll`, `cublas64_12.dll` and
`cublasLt64_12.dll` from PyPI without pip, cmake or Visual Studio. The folder is
prepended to `process.env.PATH` inside the host process and inside the worker
before `node-llama-cpp` is initialised, so the DLLs are picked up immediately.
Use **Find existing DLLs** to point the plugin at an inference folder that
already contains them.

## Disclaimer

The plugin is provided **AS IS**, without warranties of any kind. Memory
allocation, context unloading and low-level CUDA/Vulkan interaction are performed
at your own risk. The full text is shown in the acceptance dialog and stored in
the local plugin config together with its revision.
