# dsh-media-tools

Model-facing media reading for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): adds the `read_video` and `read_audio` tools so a model can see video content and hear audio content instead of stopping at file metadata.

English | [中文](README.zh.md)

## Why

DSH's shipped `dsh-tool-fs` can read text files and images (`read_image`), but video and audio stay opaque. With this plugin installed:

- `read_video` probes a video with ffprobe and extracts evenly spaced (or explicitly timestamped) PNG frames as durable image attachments, so the model actually sees what the video shows.
- `read_audio` probes an audio file and returns duration, format, codec, sample rate and channels; when the deployment configures a transcriber command, it also returns the transcript.

It is an independent community bundle: it never edits DSH's built-in `tool-fs`, registers only while the host services it needs are mounted, and skips itself if a future host version already ships a tool with the same name.

## Requirements

| Requirement | Notes |
|---|---|
| DSH `>=0.3.0-rc.2 <0.4.0-0` | Declared in `engines.dsh`; the host refuses other releases |
| Node `>=22.13.0` | Declared in `engines.node` |
| A mounted attachment store (`ctx.attachments`) | Required by `read_video` (frames become PNG attachments); a stock Web/Desktop profile mounts one |
| A mounted subprocess runtime (`ctx.subprocess`) | Required by both media tools; a stock Web/Desktop profile mounts the local runtime |
| `ffmpeg` and `ffprobe` | Deployment-installed system tools; set `ffmpegPath` / `ffprobePath` when not on `PATH` |
| An image-capable routed model | `read_video` sends image blocks, so it refuses a text-only route like `read_image`; `read_audio` is text-only and works on any route |
| Optional: a transcriber command | Set `audioTranscribeCommand` (and `audioTranscribeArgs` when needed) to get transcripts; otherwise `read_audio` returns metadata only |

## Install

Install into a profile with the normal plugin manager (the bundle declares `dsh.bundle`, so `dsh plugin` appends it to the profile's bundle list):

```sh
# from npm
dsh plugin --profile desktop add dsh-media-tools

# or directly from GitHub
dsh plugin --profile web add github:Chsw-CC/dsh-media-tools
```

Restart the app / boot the profile again. Verify the layer without booting:

```sh
dsh --profile desktop --dump-config   # shows a "# == dsh-media-tools" layer
```

Uninstall with `dsh plugin --profile desktop remove dsh-media-tools`.

## Tools

### `read_video`

| Argument | Type | Meaning |
|---|---|---|
| `file_path` | string, required | Path resolved by the filesystem backend (Session cwd for relative paths) |
| `frames` | number | How many frames to extract, spread evenly across the video; ignored when `timestamps` is given. Defaults to `videoFrames` (3), max `videoMaxFrames` (8) |
| `timestamps` | number[] | Frame timestamps in seconds, one frame per entry in the given order; overrides `frames`. Clamped below end-of-stream |

Returns a `<type>video</type>` envelope (duration, dimensions, codec, one timestamp per extracted frame) plus one PNG image block per frame. Each frame is committed as a durable attachment named `<file> frame <n>.png` (downscaled to `videoFrameMaxEdge`, never upscaled).

### `read_audio`

| Argument | Type | Meaning |
|---|---|---|
| `file_path` | string, required | Path resolved by the filesystem backend |

Returns a `<type>audio</type>` envelope with duration, format, codec, sample rate and channels, followed by the transcript (cut at `audioTranscriptMaxBytes` with a note when lossy), `transcript: (empty)` for an empty transcript, or `transcript: unavailable (this deployment does not transcribe audio)` when no transcriber is configured.

### Errors

Media failures throw `MediaError` (a `HarnessError`) with a closed code:

| Code | Meaning / recovery |
|---|---|
| `MEDIA_TOOL_MISSING` | The configured ffmpeg/ffprobe/transcriber executable was not found; install it or point the config at it |
| `MEDIA_TIMEOUT` | A media subprocess exceeded `mediaTimeoutMs`; shorten the input or raise the timeout |
| `VIDEO_UNSUPPORTED_FORMAT` | ffprobe cannot decode the file as video, or it carries no video stream (the message points to `read_audio` when an audio stream is present) |
| `VIDEO_EXTRACT_FAILED` | ffmpeg failed to extract a frame, or the frame exceeded `videoFrameMaxBytes` |
| `AUDIO_UNSUPPORTED_FORMAT` | ffprobe cannot decode the file as audio, or it carries no audio stream (the message points to `read_video` when a video stream is present) |
| `AUDIO_TRANSCRIBE_FAILED` | The configured transcriber exited non-zero |

Filesystem failures keep `FsError` codes; a missing attachment store or unresolved model route throws `ToolContextUnavailableError`; a frame refused by the attachment store keeps its `AttachmentError` code with the sharpened remedy.

## Configuration

All keys are optional; set them on the `dsh-media-tools` row in the profile's `cordis.patch.yml` (or through the Plugins page config editor):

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

| Key | Default | Meaning |
|---|---|---|
| `readVideo` | `true` | Register `read_video` while an attachment store and a subprocess runtime are mounted |
| `readAudio` | `true` | Register `read_audio` while a subprocess runtime is mounted |
| `ffmpegPath` | `ffmpeg` | Absolute path or PATH name of the ffmpeg executable used for frame extraction |
| `ffprobePath` | `ffprobe` | Absolute path or PATH name of the ffprobe executable used for media probing |
| `videoFrames` | `3` | Frames extracted when the call gives neither `frames` nor `timestamps` |
| `videoMaxFrames` | `8` | Largest accepted `frames` value or `timestamps` count |
| `videoFrameMaxEdge` | `768` | Longest edge of an extracted frame image; frames are never upscaled |
| `videoFrameMaxBytes` | `4194304` | Maximum bytes retained for one extracted frame PNG |
| `audioTranscribeCommand` | unset | Absolute path or PATH name of the audio transcriber; unset returns metadata only |
| `audioTranscribeArgs` | `['{input}']` | Transcriber arguments; each `{input}` occurrence is replaced by the audio path |
| `audioTranscriptMaxBytes` | `262144` | Maximum transcript bytes retained from the transcriber's stdout |
| `mediaProbeMaxBytes` | `1048576` | Maximum bytes retained for one ffprobe JSON document |
| `mediaStderrMaxBytes` | `65536` | Maximum bytes retained for one media subprocess's stderr |
| `mediaTimeoutMs` | `60000` | Wall-clock budget for one media subprocess run, in milliseconds |
| `mediaGraceMs` | `3000` | Time allowed for a media subprocess to exit after termination |

All budgets are validated at load as positive integers; executable settings must be non-empty strings.

## Limitations

- **Media tooling runs on the Session's machine.** `read_video` and `read_audio` spawn ffmpeg/ffprobe (and the transcriber) locally through `ctx.subprocess`; a call bound to a non-local exec host cannot probe or extract files that live only on that host.
- **Video frames ride the image channel.** `read_video` needs a durable attachment store and an image-capable routed model, exactly like `read_image`. Every extracted frame stays in history and is billed on later requests until compaction.
- **Transcripts are deployment-configured.** Without `audioTranscribeCommand`, `read_audio` returns metadata only. A transcript cut at `audioTranscriptMaxBytes` is flagged `transcriptLossy` in the value and noted in the envelope.
- **External executables are required.** ffmpeg/ffprobe (and the transcriber) are not bundled; missing tools fail with `MEDIA_TOOL_MISSING` and a recovery hint.
- **Built-in priority is preserved.** If the running host already registers `read_video` or `read_audio`, this plugin skips its own copy for that tool with a warning, so upgrading to a DSH release with native media tools is safe.

## Development

```sh
npm install        # installs peers, esbuild, typescript and the test host packages
npm run build      # bundles src/index.ts -> lib/index.js (esbuild, peers external)
npm test           # node --test tests/*.test.mjs (real host composition + real ffmpeg when present)
```

Source layout:

| File | Role |
|---|---|
| `src/index.ts` | Plugin entry: `name`, `inject`, `Config` schema, validation, conditional registration |
| `src/read-video.ts` | `read_video` definition, `VideoReadValue`, formatting, rendering |
| `src/read-audio.ts` | `read_audio` definition, `AudioReadValue`, formatting, rendering |
| `src/media.ts` | Subprocess glue: executable resolution, ffprobe probing, frame extraction, transcription |
| `src/media-error.ts` | `MediaError` and the closed `MediaErrorCode` union |
| `src/image-error.ts` | `ImageInputError` codes reused from the `read_image` family |
| `src/media-support.ts` | Image route gate, attachment-reference builder, save-failure report |
| `src/media-files.ts` | Local `ctx.fs` selection in the Session cwd and regular-file check |
| `tests/harness.mjs` | Real-composition harness over the published DSH host services |
| `tests/media.test.mjs` | Unit and real-host tests |

## Status and links

This plugin packages the `read_video` / `read_audio` reference implementation proposed to upstream DSH:

- npm package: <https://www.npmjs.com/package/dsh-media-tools> (latest 0.1.1; 0.1.0 carries the same code)
- RFC discussion (upstream): <https://github.com/deepseek-ai/deepseek-harness/discussions/15629>
- Native audio/video request it complements: <https://github.com/deepseek-ai/deepseek-harness/discussions/15620>
- Plugin announcement (upstream Show Your Plugins!): <https://github.com/deepseek-ai/deepseek-harness/discussions/15667>
- Reference implementation branch (fork): <https://github.com/Chsw-CC/deepseek-harness/tree/feat/read-video-audio>

If a future DSH release ships native `read_video` / `read_audio`, install that instead — this plugin then steps aside automatically.

## Ecosystem listing

Listed in the curated [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) catalog (merged via [PR #23904](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/23904)); entry: `data/plugins/Chsw-CC__dsh-media-tools.yml`. The same catalog also feeds the dshmarket plugin market and awesome-dsh-plugin.com. A copy of the entry is kept in `contrib/awesome-dsh-plugin/` for reference.

## License

MIT
