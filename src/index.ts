/**
 * dsh-media-tools — an independent DeepSeek Harness plugin that registers the
 * model-facing `read_video` and `read_audio` media reading tools over the
 * host's `ctx.tools`, `ctx.fs`, `ctx.attachments`, and `ctx.subprocess` seams.
 *
 * `read_video` probes a video file with ffprobe and extracts timestamped PNG
 * frames as durable image attachments (it needs a mounted attachment store and
 * a mounted subprocess runtime, and the calling route must declare image
 * input). `read_audio` probes an audio file with ffprobe and, when the
 * deployment configures a transcriber command, attaches its transcript (it
 * needs the subprocess runtime only).
 *
 * The plugin never overrides an existing `read_video` or `read_audio` tool: if
 * the running host already offers one, registration for that name is skipped
 * with a warning so a future built-in implementation keeps priority.
 * @module dsh-media-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { applyReadAudioTool } from './read-audio.ts'
import { applyReadVideoTool } from './read-video.ts'
import type { MediaToolConfig } from './media.ts'
import { MediaFileSelection } from './media-files.ts'

export { formatVideoReadOutput, videoReadContent, type VideoFrameValue, type VideoReadValue } from './read-video.ts'
export { formatAudioReadOutput, audioReadContent, type AudioReadValue } from './read-audio.ts'
export { evenFrameTimestamps, clampFrameTimestamp } from './media.ts'
export { MediaError, MEDIA_ERROR_CODES, type MediaErrorCode } from './media-error.ts'
export { ImageInputError, IMAGE_INPUT_ERROR_CODES, type ImageInputErrorCode } from './image-error.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'media-tools'

/** Services required by the media reading tools. */
export const inject = ['tools', 'fs', 'workingDirectory']

/** Plugin config (all optional — `Config` supplies the defaults). */
export interface Config {
  /** Register `read_video` while an attachment store and a subprocess runtime are mounted. Defaults to true. */
  readVideo?: boolean
  /** Register `read_audio` while a subprocess runtime is mounted. Defaults to true. */
  readAudio?: boolean
  /** Absolute path or PATH name of the ffmpeg executable used for frame extraction. Defaults to `ffmpeg`. */
  ffmpegPath?: string
  /** Absolute path or PATH name of the ffprobe executable used for media probing. Defaults to `ffprobe`. */
  ffprobePath?: string
  /** Frames `read_video` extracts when the call gives neither `frames` nor `timestamps`. Defaults to 3. */
  videoFrames?: number
  /** Largest accepted `frames` value or `timestamps` count. Defaults to 8. */
  videoMaxFrames?: number
  /** Longest edge of an extracted frame image; frames are never upscaled. Defaults to 768. */
  videoFrameMaxEdge?: number
  /** Maximum bytes retained for one extracted frame PNG. Defaults to 4 MiB. */
  videoFrameMaxBytes?: number
  /** Absolute path or PATH name of the audio transcriber; unset returns metadata only. */
  audioTranscribeCommand?: string
  /** Transcriber arguments; each `{input}` occurrence is replaced by the audio path. Defaults to `['{input}']`. */
  audioTranscribeArgs?: string[]
  /** Maximum transcript bytes retained from the transcriber's stdout. Defaults to 256 KiB. */
  audioTranscriptMaxBytes?: number
  /** Maximum bytes retained for one ffprobe JSON document. Defaults to 1 MiB. */
  mediaProbeMaxBytes?: number
  /** Maximum bytes retained for one media subprocess's stderr. Defaults to 64 KiB. */
  mediaStderrMaxBytes?: number
  /** Wall-clock budget for one media subprocess run, in milliseconds. Defaults to 60000. */
  mediaTimeoutMs?: number
  /** Time allowed for a media subprocess to exit after termination, in milliseconds. Defaults to 3000. */
  mediaGraceMs?: number
}

export const Config: z<Config> = z.object({
  readVideo: z.boolean().default(true),
  readAudio: z.boolean().default(true),
  ffmpegPath: z.string().default('ffmpeg'),
  ffprobePath: z.string().default('ffprobe'),
  videoFrames: z.number().default(3),
  videoMaxFrames: z.number().default(8),
  videoFrameMaxEdge: z.number().default(768),
  videoFrameMaxBytes: z.number().default(4194304),
  audioTranscribeCommand: z.string(),
  audioTranscribeArgs: z.array(z.string()).default(['{input}']),
  audioTranscriptMaxBytes: z.number().default(262144),
  mediaProbeMaxBytes: z.number().default(1048576),
  mediaStderrMaxBytes: z.number().default(65536),
  mediaTimeoutMs: z.number().default(60000),
  mediaGraceMs: z.number().default(3000),
})

/** Configuration after schemastery applied its defaults. */
type ParsedConfig = Required<Omit<Config, 'audioTranscribeCommand'>> & Pick<Config, 'audioTranscribeCommand'>

/** Configuration with the media switches decided. */
type ResolvedConfig = Required<Omit<Config, 'audioTranscribeCommand'>> & { audioTranscribeCommand: string | undefined }

/** Normalize the resolved config, keeping an unset transcriber explicitly undefined. */
function resolveConfig(config: ParsedConfig): ResolvedConfig {
  return { ...config, audioTranscribeCommand: config.audioTranscribeCommand }
}

/** Every media budget counts frames, bytes, or milliseconds — a positive integer. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`dsh-media-tools: ${name} must be a positive integer`)
  }
}

/** Media executable settings name a concrete program; an empty value would only fail confusingly at first use. */
function assertNonEmptyString(name: string, value: string): void {
  if (value.trim().length === 0) {
    throw new Error(`dsh-media-tools: ${name} must be a non-empty string`)
  }
}

/**
 * Register the enabled media tools; `read_video` requires both a mounted
 * attachment store and a mounted subprocess runtime, `read_audio` the latter.
 * @param ctx - the plugin context.
 * @param config - the parsed config; schemastery has already filled defaults.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config as ParsedConfig)
  assertPositiveInteger('videoFrames', resolved.videoFrames)
  assertPositiveInteger('videoMaxFrames', resolved.videoMaxFrames)
  assertPositiveInteger('videoFrameMaxEdge', resolved.videoFrameMaxEdge)
  assertPositiveInteger('videoFrameMaxBytes', resolved.videoFrameMaxBytes)
  assertPositiveInteger('audioTranscriptMaxBytes', resolved.audioTranscriptMaxBytes)
  assertPositiveInteger('mediaProbeMaxBytes', resolved.mediaProbeMaxBytes)
  assertPositiveInteger('mediaStderrMaxBytes', resolved.mediaStderrMaxBytes)
  assertPositiveInteger('mediaTimeoutMs', resolved.mediaTimeoutMs)
  assertPositiveInteger('mediaGraceMs', resolved.mediaGraceMs)
  assertNonEmptyString('ffmpegPath', resolved.ffmpegPath)
  assertNonEmptyString('ffprobePath', resolved.ffprobePath)
  if (resolved.audioTranscribeCommand !== undefined) {
    assertNonEmptyString('audioTranscribeCommand', resolved.audioTranscribeCommand)
    if (resolved.audioTranscribeArgs.length < 1) {
      throw new Error('dsh-media-tools: audioTranscribeArgs must not be empty when audioTranscribeCommand is set')
    }
  }
  const selection = new MediaFileSelection(ctx)
  const mediaConfig: MediaToolConfig = {
    ffmpegPath: resolved.ffmpegPath,
    ffprobePath: resolved.ffprobePath,
    videoFrames: resolved.videoFrames,
    videoMaxFrames: resolved.videoMaxFrames,
    videoFrameMaxEdge: resolved.videoFrameMaxEdge,
    videoFrameMaxBytes: resolved.videoFrameMaxBytes,
    audioTranscribeCommand: resolved.audioTranscribeCommand,
    audioTranscribeArgs: resolved.audioTranscribeArgs,
    audioTranscriptMaxBytes: resolved.audioTranscriptMaxBytes,
    mediaProbeMaxBytes: resolved.mediaProbeMaxBytes,
    mediaStderrMaxBytes: resolved.mediaStderrMaxBytes,
    mediaTimeoutMs: resolved.mediaTimeoutMs,
    mediaGraceMs: resolved.mediaGraceMs,
  }
  if (resolved.readVideo) {
    ctx.inject(['attachments', 'subprocess'], (videoCtx) => {
      if (videoCtx.tools.get('read_video') !== undefined) {
        videoCtx.logger?.warn?.('dsh-media-tools: the host already offers read_video; skipping the plugin copy')
        return
      }
      applyReadVideoTool(videoCtx, selection, mediaConfig)
    })
  }
  if (resolved.readAudio) {
    ctx.inject(['subprocess'], (audioCtx) => {
      if (audioCtx.tools.get('read_audio') !== undefined) {
        audioCtx.logger?.warn?.('dsh-media-tools: the host already offers read_audio; skipping the plugin copy')
        return
      }
      applyReadAudioTool(audioCtx, selection, mediaConfig)
    })
  }
}
