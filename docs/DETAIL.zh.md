> **⚠️ 重要 / 免责声明（AS IS）：** 本软件按「原样」（AS IS）提供，不附带任何形式的担保。作者不对故障、数据丢失或硬件损坏承担责任——一切操作均由您自行承担风险。完整文本见「设置」标签页中的 **免责声明 / As-Is Waiver** 窗口。

# 本地 GGUF — 使用指南

本插件通过 `node-llama-cpp` 在 worker 线程中于 DSH 进程内运行 `.gguf` 模型，
不使用外部服务器、Ollama 或 localhost 端点。

## 快速开始

1. 打开 **设置 → 本地 GGUF**。
2. 接受 **免责声明 / As-Is Waiver**——在确认之前，模型下载与启动将被阻止。
3. 选择数据盘上的模型目录（例如 `F:\models`）。
4. 使用 **Hugging Face 模型搜索**，或直接把 `.gguf` 文件放入该目录。
5. 下载所需量化版本，然后在模型卡片上点击 **选择**。

## 多模态输入（视觉）

`node-llama-cpp@3.22.4`（npm 上的最新版本）不支持 MTMD：其原生插件中没有任何
`mtmd`/`clip` 符号，公开 API 也没有 `mmproj` 或图像输入。因此，当模型旁边存在
兼容的投影器时，插件会从 llama.cpp 官方发布页下载 `llama-server`（根据硬件选择
Vulkan/CUDA/CPU 构建），并以独立进程运行，只监听 `127.0.0.1` 的随机端口。普通
文本模型仍走原有的 `node-llama-cpp` 进程内路径。

- **视觉**：DSH 消息中的图像通过 `ctx.attachments` 读取、以 base64 编码，并作为
  OpenAI 的 `image_url` 内容块发送；文本与图像的顺序保持不变，一条消息可包含多张图像。
- **投影器**：按 GGUF 头部校验兼容性：投影器家族（`gemma4v`）、投影维度与模型的
  `embedding_length`、以及 `clip.has_vision_encoder` 标志。仅名字里带 `mmproj`
  的文件不会被盲目加载。
- **资源估算**：计入权重（Gemma 3n/4 的逐层嵌入表留在内存中）、逐层 KV 缓存
  （共享 KV 与滑动窗口头维度）、投影器、MTMD 缓冲、视觉 token、系统提示、
  历史与回答预留。加载后，面板显示从 `llama-server` 日志解析出的真实缓冲区大小。

## 预设

| 预设 | 适用条件 | 量化 | 上下文 | 说明 |
| --- | --- | --- | --- | --- |
| 土豆（CPU） | 无 GPU 或显存 ≤ 4 GB | `Q4_K_M` | 8192 | `gpuLayers: 0`，关闭 flash attention |
| 8 GB 显存 | 显存 7–11.5 GB（RTX 5060 级别） | `Q4_K_M` / `Q5_K_M` | 32768 | flash attention，KV `q8_0`，预留 1536 MB |
| 12+ GB 显存 | 显存 ≥ 11.5 GB | `Q4_K_M` / `Q6_K` | 65536 | flash attention，KV `q8_0`，预留 1024 MB |

**检测硬件** 按钮会向 worker 查询真实 GPU 并套用匹配的预设。后端按
**CUDA → Vulkan → CPU** 的顺序尝试，且使用 `build: 'never'`：不兼容的
预编译 CUDA 会立即失败，不会卡住 worker。

## KV 缓存与上下文

- `q8_0` 让 KV 缓存更紧凑（约为 `f16` 的一半），是 GPU 预设的默认值。它需要
  开启 **flash attention**；否则估算器会按 `f16` 计算缓存。
- `f16` 精度更高，但占用更多显存。当质量比上下文长度更重要时使用。
- 上下文越大，首个 token 之前的显存占用也越高：估算器会分别显示权重、
  KV 缓存和额外开销。
- 插件在消息之间复用同一条 `LlamaChat` 序列，系统提示和之前的对话会保留在
  KV 缓存中。`usage.cacheReadTokens` 显示复用了多少 token。

## 显存与内存

- **显存预留** 是估算器留给 Windows 和其他程序的容量。桌面卡顿或同时运行
  其他 GPU 程序时，请调高该值。
- **GPU 层数** 控制卸载到 GPU 的层数。`auto` 交给引擎决定；降低数值会把层
  移到内存，适合放不下的模型。
- 模型放不下时会弹出警告，可选择降低量化、调整上下文或强制下载。
- **卸载** 会释放模型、上下文和 KV 缓存，但不会删除文件。
- **删除** 会先卸载模型（否则 Windows 会占用文件），再删除 `.gguf` 和空的
  子目录。

## Hugging Face 模型搜索

- 搜索始终发送 `filter=gguf`，safetensors 仓库由服务器过滤。
- 参数量范围提供快捷按钮（2B 以下、2B–5B、6B–9B）以及自定义最小/最大值
  （单位：十亿）。范围会传给 API，并在本地按 `gguf.total` 再次校验。
- 排序：**Trending** 使用 `trendingScore`；**Downloads** 使用 `downloads`。
- 下载前，卡片会显示每个量化版本的精确文件大小。

## CUDA 12 Runtime

**CUDA 12 Runtime** 面板会从 PyPI 安装 `cudart64_12.dll`、`cublas64_12.dll`
和 `cublasLt64_12.dll`，无需 pip、cmake 或 Visual Studio。该目录会在
`node-llama-cpp` 初始化之前被加入宿主进程和 worker 的 `process.env.PATH`
最前面，因此 DLL 会立即生效。若推理目录中已有这些 DLL，可使用
**查找现有 DLL** 直接指向该目录。

## 免责声明

本插件按 **“现状”（AS IS）** 提供，不附带任何保证。内存分配、上下文卸载
以及与 CUDA/Vulkan 的底层交互均由用户自行承担风险。完整文本会在接受对话框中
显示，并与版本号一起保存在本地插件配置中。
