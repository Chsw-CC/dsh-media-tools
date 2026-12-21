# dsh-media-tools

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的媒体读取插件：注册 `read_video` 与 `read_audio` 两个工具，让模型直接看到视频内容、读到音频内容，而不是止步于文件元数据。

[English](README.md) | 中文

## 为什么

DSH 随附的 `dsh-tool-fs` 能读文本文件与图片（`read_image`），但视频和音频对模型是不透明的。安装本插件后：

- `read_video`：用 ffprobe 探测视频，用 ffmpeg 抽取均匀分布（或调用指定时间戳）的 PNG 帧并保存为持久图像附件，模型因此真正“看见”视频。
- `read_audio`：用 ffprobe 返回时长、格式、编解码器、采样率与声道；部署配置了转写器命令时附带转写文本。

这是一个独立的社区组合包：不修改 DSH 内置的 `tool-fs`，只在宿主所需服务挂载时注册，若未来宿主版本已内置同名工具则自动让位。

## 依赖

| 依赖 | 说明 |
|---|---|
| DSH `>=0.3.0-rc.2 <0.4.0-0` | `engines.dsh` 声明，宿主会拒绝其他版本 |
| Node `>=22.13.0` | `engines.node` 声明 |
| 挂载的附件存储（`ctx.attachments`） | `read_video` 需要（帧作为 PNG 附件保存）；标准 Web/Desktop profile 已挂载 |
| 挂载的子进程运行时（`ctx.subprocess`） | 两个媒体工具都需要；标准 Web/Desktop profile 挂载本地运行时 |
| `ffmpeg` 与 `ffprobe` | 部署自备的系统工具；不在 `PATH` 时用 `ffmpegPath` / `ffprobePath` 指定 |
| 支持图像的路由模型 | `read_video` 返回图像块，与 `read_image` 一样拒绝纯文本路由；`read_audio` 纯文本，任意路由可用 |
| 可选：转写器命令 | 配置 `audioTranscribeCommand`（必要时配 `audioTranscribeArgs`）才返回转写；否则只返回元数据 |

## 安装

用常规插件管理器安装到 profile（包声明了 `dsh.bundle`，`dsh plugin` 会把它追加进 profile 的 bundle 列表）：

```sh
# 从 npm 安装
dsh plugin --profile desktop add dsh-media-tools

# 或直接从 GitHub 安装
dsh plugin --profile web add github:Chsw-CC/dsh-media-tools
```

重启应用 / 重新启动 profile。也可以不启动先验证层：

```sh
dsh --profile desktop --dump-config   # 能看到 "# == dsh-media-tools" 层
```

卸载：`dsh plugin --profile desktop remove dsh-media-tools`。

## 工具

### `read_video`

| 参数 | 类型 | 含义 |
|---|---|---|
| `file_path` | string，必填 | 由文件系统后端解析的路径（相对路径以 Session cwd 为基准） |
| `frames` | number | 抽取多少帧，在视频时长上均匀分布；给了 `timestamps` 时忽略。默认 `videoFrames`（3），上限 `videoMaxFrames`（8） |
| `timestamps` | number[] | 逐项秒数时间戳，每项一帧、按给定顺序；覆盖 `frames`。会钳制在流末之前 |

返回一个 `<type>video</type>` 信封（时长、尺寸、编解码器、每帧时间戳），随后是每帧一个 PNG 图像块。每帧提交为名为 `<file> frame <n>.png` 的持久附件（缩小到 `videoFrameMaxEdge`，不会放大）。

### `read_audio`

| 参数 | 类型 | 含义 |
|---|---|---|
| `file_path` | string，必填 | 由文件系统后端解析的路径 |

返回一个 `<type>audio</type>` 信封（时长、格式、编解码器、采样率、声道数），随后是转写文本（超过 `audioTranscriptMaxBytes` 截断并带注记）、空转写的 `transcript: (empty)`，或未配置转写器时的 `transcript: unavailable (this deployment does not transcribe audio)`。

### 错误

媒体失败抛出 `MediaError`（`HarnessError` 子类），错误码封闭：

| 错误码 | 含义 / 恢复 |
|---|---|
| `MEDIA_TOOL_MISSING` | 配置的 ffmpeg/ffprobe/转写器可执行文件找不到；安装它或把配置指向它 |
| `MEDIA_TIMEOUT` | 媒体子进程超过 `mediaTimeoutMs`；缩短输入或调高超时 |
| `VIDEO_UNSUPPORTED_FORMAT` | ffprobe 无法把文件解码为视频，或没有视频流（存在音频流时消息会指向 `read_audio`） |
| `VIDEO_EXTRACT_FAILED` | ffmpeg 抽帧失败，或帧超过 `videoFrameMaxBytes` |
| `AUDIO_UNSUPPORTED_FORMAT` | ffprobe 无法把文件解码为音频，或没有音频流（存在视频流时消息会指向 `read_video`） |
| `AUDIO_TRANSCRIBE_FAILED` | 配置的转写器非零退出 |

文件系统失败保留 `FsError` 错误码；缺少附件存储或模型路由无法解析抛出 `ToolContextUnavailableError`；被附件存储拒绝的帧保留其 `AttachmentError` 错误码并附上锐化后的恢复指令。

## 配置

所有键均可选；在 profile 的 `cordis.patch.yml` 的 `dsh-media-tools` 行上设置（或在插件页配置编辑器中修改）：

```yaml
- id: dsh-media-tools
  config:
    ffmpegPath: ffmpeg
    ffprobePath: ffprobe
    videoFrames: 3
    videoMaxFrames: 8
    videoFrameMaxEdge: 768
    videoFrameMaxBytes: 4194304
    audioTranscribeCommand: whisper
    audioTranscribeArgs: ['--file', '{input}']
    audioTranscriptMaxBytes: 262144
    mediaTimeoutMs: 60000
```

| 键 | 默认值 | 含义 |
|---|---|---|
| `readVideo` | `true` | 附件存储与子进程运行时均已挂载时注册 `read_video` |
| `readAudio` | `true` | 子进程运行时挂载时注册 `read_audio` |
| `ffmpegPath` | `ffmpeg` | 抽帧用 ffmpeg 的绝对路径或 PATH 名称 |
| `ffprobePath` | `ffprobe` | 媒体探测用 ffprobe 的绝对路径或 PATH 名称 |
| `videoFrames` | `3` | 调用既不给 `frames` 也不给 `timestamps` 时抽取的帧数 |
| `videoMaxFrames` | `8` | 最大可接受 `frames` 值或 `timestamps` 项数 |
| `videoFrameMaxEdge` | `768` | 抽取帧图像的最长边；不放大 |
| `videoFrameMaxBytes` | `4194304` | 单帧 PNG 保留的最大字节数 |
| `audioTranscribeCommand` | 未设置 | 音频转写器的绝对路径或 PATH 名称；未设置只返回元数据 |
| `audioTranscribeArgs` | `['{input}']` | 转写器参数；每个 `{input}` 替换为音频路径 |
| `audioTranscriptMaxBytes` | `262144` | 从转写器 stdout 保留的最大转写字节数 |
| `mediaProbeMaxBytes` | `1048576` | 单份 ffprobe JSON 文档保留的最大字节数 |
| `mediaStderrMaxBytes` | `65536` | 单个媒体子进程 stderr 保留的最大字节数 |
| `mediaTimeoutMs` | `60000` | 单次媒体子进程运行的墙钟预算（毫秒） |
| `mediaGraceMs` | `3000` | 媒体子进程被终止后的退出宽限（毫秒） |

所有预算在加载时校验为正整数；可执行文件设置为非空字符串。

## 限制

- **媒体工具运行在 Session 本机。** `read_video` 与 `read_audio` 通过 `ctx.subprocess` 在本地启动 ffmpeg/ffprobe（及转写器）；绑定到非本地 exec host 的调用无法探测或抽取只存在于那台主机上的文件。
- **视频帧走图像通道。** 与 `read_image` 一样，`read_video` 需要持久附件存储和支持图像的路由模型；每帧留在历史中，压缩前每次请求都会计费。
- **转写依赖部署配置。** 未配置 `audioTranscribeCommand` 时 `read_audio` 只返回元数据；在 `audioTranscriptMaxBytes` 处截断的转写在值上标记 `transcriptLossy`，并在信封中注记。
- **依赖外部可执行文件。** ffmpeg/ffprobe（及转写器）不随包分发；缺失时以 `MEDIA_TOOL_MISSING` 和恢复提示失败。
- **保留内置优先级。** 若运行中的宿主已注册 `read_video` 或 `read_audio`，插件对该工具只发警告并跳过自身副本，升级到内置媒体工具的 DSH 版本是安全的。

## 开发

```sh
npm install        # 安装 peer、esbuild、typescript 与测试宿主包
npm run build      # 用 esbuild 把 src/index.ts 打包为 lib/index.js（peer 外部化）
npm test           # node --test tests/*.test.mjs（真实宿主组合 + 真实 ffmpeg）
```

源码结构：

| 文件 | 职责 |
|---|---|
| `src/index.ts` | 插件入口：`name`、`inject`、`Config` schema、校验、条件注册 |
| `src/read-video.ts` | `read_video` 定义、`VideoReadValue`、格式化与渲染 |
| `src/read-audio.ts` | `read_audio` 定义、`AudioReadValue`、格式化与渲染 |
| `src/media.ts` | 子进程粘合：可执行文件解析、ffprobe 探测、抽帧、转写 |
| `src/media-error.ts` | `MediaError` 与封闭的 `MediaErrorCode` |
| `src/image-error.ts` | 复用 `read_image` 族的 `ImageInputError` 错误码 |
| `src/media-support.ts` | 图像路由门、附件引用构造、保存失败报告 |
| `src/media-files.ts` | 本地 `ctx.fs` 按 Session cwd 选择文件与常规文件校验 |
| `tests/harness.mjs` | 基于已发布 DSH 宿主服务的真实组合测试 harness |
| `tests/media.test.mjs` | 单元测试与真实宿主测试 |

## 状态与链接

本插件把向 DSH 上游提议的 `read_video` / `read_audio` 参考实现打包为社区插件：

- npm 包：<https://www.npmjs.com/package/dsh-media-tools>（最新 0.1.1；0.1.0 代码相同）
- RFC 讨论（上游）：<https://github.com/deepseek-ai/deepseek-harness/discussions/15629>
- 互补的原生音视频输入需求：<https://github.com/deepseek-ai/deepseek-harness/discussions/15620>
- 插件公告（上游 Show Your Plugins!）：<https://github.com/deepseek-ai/deepseek-harness/discussions/15667>
- 参考实现分支（fork）：<https://github.com/Chsw-CC/deepseek-harness/tree/feat/read-video-audio>

若未来 DSH 版本内置了 `read_video` / `read_audio`，请直接使用内置版——本插件会自动让位。

## 生态收录

已收录进社区目录 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)（经 [PR #23904](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/23904) 合并）；条目：`data/plugins/Chsw-CC__dsh-media-tools.yml`。该目录同时供 dshmarket 插件市场与 awesome-dsh-plugin.com 使用。条目的副本保留在 `contrib/awesome-dsh-plugin/` 供参考。

## 许可

MIT
