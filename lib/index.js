// src/index.ts
import z from "@deepseek-ai/schemastery";

// src/read-audio.ts
import { defineTool, ToolArgsError } from "@deepseek-ai/dsh-tools";

// src/media-error.ts
import { HarnessError } from "@deepseek-ai/dsh-error";
var MEDIA_ERROR_CODES = [
  "MEDIA_TOOL_MISSING",
  "MEDIA_TIMEOUT",
  "VIDEO_UNSUPPORTED_FORMAT",
  "VIDEO_EXTRACT_FAILED",
  "AUDIO_UNSUPPORTED_FORMAT",
  "AUDIO_TRANSCRIBE_FAILED"
];
var MediaError = class extends HarnessError {
  code;
  /**
   * @param message - model-facing refusal naming the path and the safe next step.
   * @param code - stable failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message, code, options) {
    super(message, code, options);
    this.name = "MediaError";
    this.code = code;
  }
};

// src/media.ts
import { SubprocessError } from "@deepseek-ai/dsh-subprocess";
function evenFrameTimestamps(duration, count) {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  return Array.from({ length: count }, (_unused, index) => duration * (index + 0.5) / count);
}
function clampFrameTimestamp(timestamp, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, timestamp);
  return Math.min(Math.max(0, timestamp), duration * (1 - 1e-6));
}
async function resolveMediaExecutable(ctx, command, role, signal) {
  try {
    return await ctx.subprocess.resolveExecutable(command, void 0, signal);
  } catch (error) {
    throw toolMissing(error, role, command);
  }
}
async function probeMedia(ctx, config, probeExecutable, processPath, displayPath, unsupportedCode, signal) {
  const run = await runMedia(ctx, config, {
    argv: [probeExecutable, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-i", processPath],
    stdoutMaxBytes: config.mediaProbeMaxBytes,
    displayPath,
    role: "ffprobe",
    failureCode: unsupportedCode
  }, signal);
  if (run.outcome.exitCode !== 0) {
    throw new MediaError(
      `cannot read "${displayPath}": ffprobe cannot decode it as media (${stderrSummary(run.stderr)}); ` + unsupportedHint(unsupportedCode),
      unsupportedCode
    );
  }
  let document;
  try {
    document = JSON.parse(run.stdout);
  } catch (error) {
    throw new MediaError(
      `cannot read "${displayPath}": ffprobe produced unparseable metadata; the file may be corrupt`,
      unsupportedCode,
      { cause: error }
    );
  }
  const streams = document.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const parsed = [document.format?.duration, video?.duration, audio?.duration].map((candidate) => Number.parseFloat(candidate ?? "")).find((value) => Number.isFinite(value));
  return {
    duration: parsed === void 0 ? 0 : Math.max(0, parsed),
    formatName: document.format?.format_name,
    video: video === void 0 ? void 0 : { codec: video.codec_name, width: video.width ?? 0, height: video.height ?? 0 },
    audio: audio === void 0 ? void 0 : {
      codec: audio.codec_name,
      sampleRate: Number.parseInt(audio.sample_rate ?? "", 10) || void 0,
      channels: audio.channels
    }
  };
}
async function extractFramePng(ctx, config, ffmpegExecutable, processPath, displayPath, timestamp, signal) {
  const edge = config.videoFrameMaxEdge;
  const scale = `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`;
  const deadline = mediaDeadline(config.mediaTimeoutMs, signal);
  let handle;
  try {
    handle = ctx.subprocess.spawn({
      argv: [
        ffmpegExecutable,
        "-v",
        "error",
        "-nostdin",
        "-ss",
        formatTimestamp(timestamp),
        "-i",
        processPath,
        "-frames:v",
        "1",
        "-vf",
        scale,
        "-f",
        "image2pipe",
        "-c:v",
        "png",
        "pipe:1"
      ],
      cwd: process.cwd(),
      stdio: {
        stdin: "ignore",
        stdout: "pipe",
        stderr: { maxBytes: config.mediaStderrMaxBytes }
      },
      graceMs: config.mediaGraceMs,
      signal: deadline.signal
    });
  } catch (error) {
    deadline.dispose();
    throw spawnFailure(error, "ffmpeg", displayPath, "VIDEO_EXTRACT_FAILED");
  }
  const chunks = [];
  let bytes = 0;
  let oversize = false;
  try {
    if (handle.stdout === void 0) throw new MediaError("internal: ffmpeg stdout was not piped", "VIDEO_EXTRACT_FAILED");
    const source = handle.stdout;
    for await (const chunk of source) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > config.videoFrameMaxBytes) {
        oversize = true;
        handle.terminate();
        break;
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw spawnFailure(error, "ffmpeg", displayPath, "VIDEO_EXTRACT_FAILED");
  } finally {
    deadline.dispose();
  }
  const outcome = await settle(handle.done, "ffmpeg", displayPath, "VIDEO_EXTRACT_FAILED");
  if (deadline.timedOut) {
    throw new MediaError(
      `cannot read "${displayPath}": ffmpeg exceeded this deployment's ${config.mediaTimeoutMs} ms media timeout extracting the frame at ${formatTimestamp(timestamp)} s; use a shorter video or ask the operator to raise the timeout`,
      "MEDIA_TIMEOUT"
    );
  }
  if (oversize) {
    throw new MediaError(
      `cannot read "${displayPath}": the frame at ${formatTimestamp(timestamp)} s exceeds this deployment's ${config.videoFrameMaxBytes}-byte frame limit; ask the operator to raise the limit`,
      "VIDEO_EXTRACT_FAILED"
    );
  }
  if (outcome.exitCode !== 0 || chunks.length === 0) {
    throw new MediaError(
      `cannot read "${displayPath}": ffmpeg failed to extract the frame at ${formatTimestamp(timestamp)} s (${stderrTail(handle)}); the video may be corrupt or the timestamp outside its range`,
      "VIDEO_EXTRACT_FAILED"
    );
  }
  return Buffer.concat(chunks);
}
async function transcribeAudio(ctx, config, transcriberExecutable, processPath, displayPath, signal) {
  const argv = config.audioTranscribeArgs.map((part) => part.replaceAll("{input}", processPath));
  const run = await runMedia(ctx, config, {
    argv: [transcriberExecutable, ...argv],
    stdoutMaxBytes: config.audioTranscriptMaxBytes,
    displayPath,
    role: "audio transcriber",
    failureCode: "AUDIO_TRANSCRIBE_FAILED"
  }, signal);
  if (run.outcome.exitCode !== 0) {
    throw new MediaError(
      `cannot read "${displayPath}": this deployment's audio transcriber exited with code ${run.outcome.exitCode} (${stderrSummary(run.stderr)}); check the deployment's transcription setup`,
      "AUDIO_TRANSCRIBE_FAILED"
    );
  }
  return { text: run.stdout, lossy: run.stdoutLossy };
}
async function runMedia(ctx, config, spec, signal) {
  const deadline = mediaDeadline(config.mediaTimeoutMs, signal);
  let handle;
  try {
    handle = ctx.subprocess.spawn({
      argv: spec.argv,
      cwd: process.cwd(),
      stdio: {
        stdin: "ignore",
        stdout: { maxBytes: spec.stdoutMaxBytes },
        stderr: { maxBytes: config.mediaStderrMaxBytes }
      },
      graceMs: config.mediaGraceMs,
      signal: deadline.signal
    });
  } catch (error) {
    deadline.dispose();
    throw spawnFailure(error, spec.role, spec.displayPath, spec.failureCode);
  }
  let outcome;
  try {
    outcome = await settle(handle.done, spec.role, spec.displayPath, spec.failureCode);
  } finally {
    deadline.dispose();
  }
  if (deadline.timedOut) {
    throw new MediaError(
      `cannot read "${spec.displayPath}": ${spec.role} exceeded this deployment's ${config.mediaTimeoutMs} ms media timeout; use a smaller input or ask the operator to raise the timeout`,
      "MEDIA_TIMEOUT"
    );
  }
  const stdout = handle.collected.stdout?.readFrom(0);
  const stderr = handle.collected.stderr?.readFrom(0);
  return {
    outcome,
    stdout: stdout?.text ?? "",
    stdoutLossy: stdout?.lossy ?? false,
    stderr: stderr?.text ?? ""
  };
}
function mediaDeadline(timeoutMs, signal) {
  const controller = new AbortController();
  const state = { timedOut: false };
  const onAbort = () => {
    controller.abort(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    state.timedOut = true;
    controller.abort(new MediaError("media subprocess timed out", "MEDIA_TIMEOUT"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    get timedOut() {
      return state.timedOut;
    },
    dispose() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  };
}
async function settle(done, role, displayPath, failureCode) {
  try {
    return await done;
  } catch (error) {
    throw spawnFailure(error, role, displayPath, failureCode);
  }
}
function spawnFailure(error, role, displayPath, failureCode) {
  if (isMissingExecutable(error)) return toolMissing(error, role, role);
  return new MediaError(
    `cannot read "${displayPath}": ${role} failed to run (${errorSummary(error)}); check the media tool installation`,
    failureCode,
    { cause: error }
  );
}
function toolMissing(error, role, command) {
  return new MediaError(
    `cannot read media: this deployment's ${role} executable "${command}" was not found; install ${role} or ask the operator to point the deployment at it`,
    "MEDIA_TOOL_MISSING",
    { cause: error }
  );
}
function isMissingExecutable(error) {
  return error instanceof SubprocessError && (error.code === "SUBPROCESS_EXECUTABLE_NOT_FOUND" || error.code === "SUBPROCESS_SPAWN_NOT_FOUND");
}
function stderrTail(handle) {
  return stderrSummary(handle.collected.stderr?.readFrom(0).text ?? "");
}
function firstLine(text) {
  const end = text.indexOf("\n");
  return (end === -1 ? text : text.slice(0, end)).trim();
}
function stderrSummary(stderr) {
  const line = firstLine(stderr);
  return line.length === 0 ? "no diagnostics" : line.slice(0, 200);
}
function errorSummary(error) {
  return error instanceof Error ? firstLine(error.message).slice(0, 200) : "unknown error";
}
function unsupportedHint(unsupportedCode) {
  return unsupportedCode === "VIDEO_UNSUPPORTED_FORMAT" ? " read_video accepts video containers ffprobe can decode, e.g. MP4/MOV/WebM/MKV" : " read_audio accepts audio containers ffprobe can decode, e.g. MP3/WAV/M4A/OGG/FLAC";
}
function formatTimestamp(timestamp) {
  return timestamp.toFixed(3);
}

// src/media-files.ts
import { FsError } from "@deepseek-ai/dsh-fs";
var MediaFileSelection = class {
  /**
   * @param ctx - the plugin context supplying `ctx.fs` and `ctx.workingDirectory`.
   */
  constructor(ctx) {
    this.ctx = ctx;
  }
  /**
   * The local files of one call with the Session's working directory applied.
   * @param exec - the call; supplies the Agent and cancellation.
   * @returns the local filesystem and its resolution options.
   */
  async files(exec) {
    const cwd = exec.agent === void 0 ? void 0 : await this.ctx.workingDirectory.ensure(exec.agent, exec.signal);
    return {
      fs: this.ctx.fs,
      resolveOptions: { ...cwd !== void 0 ? { cwd } : {}, signal: exec.signal }
    };
  }
};
function requireRegularReadTarget(ctx, target, info, exec) {
  if (info === void 0) {
    ctx.emit("fs/observed", target, { kind: "absent" }, exec);
    throw new FsError(`cannot read "${target.displayPath}": not found`, "FS_NOT_FOUND");
  }
  if (info.type !== "file") {
    throw new FsError(`cannot read "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
  }
  return info;
}
async function resolveRegularReadTarget(ctx, files, exec, requestedPath) {
  const target = await files.fs.resolve(requestedPath, files.resolveOptions);
  const info = requireRegularReadTarget(ctx, target, await files.fs.stat(target, exec.signal), exec);
  return { target, info };
}

// src/read-audio.ts
var AUDIO_VALUE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    path: { type: "string", required: true, description: "Canonical absolute path in the filesystem execution world." },
    audio: {
      type: "object",
      additionalProperties: false,
      required: true,
      properties: {
        duration: { type: "number", required: true, description: "Container duration in seconds." },
        formatName: { type: "string", description: "Container format name reported by the prober." },
        codec: { type: "string", description: "Audio codec name." },
        sampleRate: { type: "integer", description: "Sample rate in Hz." },
        channels: { type: "integer", description: "Channel count." },
        transcript: { type: "string", description: "Transcript text; absent when this deployment does not transcribe audio." },
        transcriptLossy: { type: "boolean", description: "True when the transcript was cut at the deployment transcript limit." }
      }
    }
  }
};
function formatAudioReadOutput(value) {
  const { audio } = value;
  const facts = [`audio, ${audio.duration.toFixed(3)} s`];
  if (audio.sampleRate !== void 0) facts.push(`${audio.sampleRate} Hz`);
  if (audio.channels !== void 0) facts.push(`${audio.channels} channel(s)`);
  if (audio.codec !== void 0) facts.push(audio.codec);
  let transcript;
  if (audio.transcript === void 0) {
    transcript = "transcript: unavailable (this deployment does not transcribe audio)";
  } else if (audio.transcript.trim().length === 0) {
    transcript = "transcript: (empty)";
  } else {
    transcript = `transcript:
${audio.transcript}${audio.transcriptLossy ? "\n(transcript cut at this deployment's transcript limit)" : ""}`;
  }
  return `<path>${value.path}</path>
<type>audio</type>
<content>
${facts.join(", ")}
${transcript}
</content>`;
}
function audioReadContent(value) {
  return [{ type: "text", text: formatAudioReadOutput(value) }];
}
function applyReadAudioTool(ctx, selection, config) {
  ctx.tools.register(defineTool({
    name: "read_audio",
    description: "Read an audio file and return its metadata and, when this deployment transcribes audio, its transcript. Do not install audio libraries or attempt speech recognition yourself.",
    parameters: {
      file_path: { type: "string", required: true, description: "Path to the audio file, resolved by the filesystem backend." }
    },
    output: {
      schema: AUDIO_VALUE_SCHEMA,
      render: (_args, value) => audioReadContent(value),
      presentationMeta: (_args, value) => ({ path: value.path })
    },
    // Probing and transcription are read-only, so concurrent reads of the same
    // file cannot conflict.
    isConcurrencySafe: () => true,
    host: "bound",
    async execute(args, exec) {
      if (args.file_path.trim().length === 0) throw new ToolArgsError(["file_path must be a non-empty string"]);
      const ffprobe = await resolveMediaExecutable(ctx, config.ffprobePath, "ffprobe", exec.signal);
      const transcriber = config.audioTranscribeCommand === void 0 ? void 0 : await resolveMediaExecutable(ctx, config.audioTranscribeCommand, "audio transcriber", exec.signal);
      const files = await selection.files(exec);
      const { target, info } = await resolveRegularReadTarget(ctx, files, exec, args.file_path);
      const processPath = files.fs.processPath(target);
      const probe = await probeMedia(ctx, config, ffprobe, processPath, target.displayPath, "AUDIO_UNSUPPORTED_FORMAT", exec.signal);
      if (probe.audio === void 0) {
        throw new MediaError(
          `cannot read "${target.displayPath}" as audio: the file carries no audio stream${probe.video === void 0 ? "" : " (it carries a video stream; use read_video for video files)"}; read_audio accepts audio containers ffprobe can decode, e.g. MP3/WAV/M4A/OGG/FLAC`,
          "AUDIO_UNSUPPORTED_FORMAT"
        );
      }
      const transcript = transcriber === void 0 ? void 0 : await transcribeAudio(ctx, config, transcriber, processPath, target.displayPath, exec.signal);
      ctx.emit("fs/observed", target, { kind: "present", version: info.version }, exec);
      return {
        path: processPath,
        audio: {
          duration: probe.duration,
          ...probe.formatName === void 0 ? {} : { formatName: probe.formatName },
          ...probe.audio.codec === void 0 ? {} : { codec: probe.audio.codec },
          ...probe.audio.sampleRate === void 0 ? {} : { sampleRate: probe.audio.sampleRate },
          ...probe.audio.channels === void 0 ? {} : { channels: probe.audio.channels },
          ...transcript === void 0 ? {} : { transcript: transcript.text, ...transcript.lossy ? { transcriptLossy: true } : {} }
        }
      };
    },
    presentCall(args) {
      return { card: "generic", title: `Read audio ${args.file_path}`, kind: "read", locations: [{ path: args.file_path }] };
    }
  }));
}

// src/read-video.ts
import { basename } from "node:path";
import { defineTool as defineTool2, ToolArgsError as ToolArgsError2, ToolContextUnavailableError as ToolContextUnavailableError2 } from "@deepseek-ai/dsh-tools";

// src/image-error.ts
import { HarnessError as HarnessError2 } from "@deepseek-ai/dsh-error";
var IMAGE_INPUT_ERROR_CODES = [
  "MODEL_DOES_NOT_SUPPORT_IMAGES",
  "IMAGE_UNSUPPORTED_FORMAT"
];
var ImageInputError = class extends HarnessError2 {
  code;
  /**
   * @param message - model-facing refusal naming the path and the safe next step.
   * @param code - stable failure code.
   * @param options - standard `cause` chaining.
   */
  constructor(message, code, options) {
    super(message, code, options);
    this.name = "ImageInputError";
    this.code = code;
  }
};

// src/media-support.ts
import { AttachmentError } from "@deepseek-ai/dsh-attachment";
import { ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
function imageRefFromValue(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...image.name === void 0 ? {} : { name: image.name },
    ...image.originalDimensions === void 0 ? {} : {
      originalDimensions: { ...image.originalDimensions }
    }
  };
}
async function assertImageCapableRoute(ctx, exec, requestedPath) {
  const routed = exec.agent?.session.requestHeader()?.config;
  const provider = routed?.provider ?? exec.agent?.options.provider;
  const model = routed?.model ?? exec.agent?.options.model;
  const llm = ctx.get("llm");
  if (provider === void 0 || model === void 0 || llm === void 0) {
    throw new ToolContextUnavailableError(`cannot read "${requestedPath}" as an image: the current model route could not be resolved`);
  }
  const active = await llm.resolveModelInfo(provider, model, exec.signal);
  if (active.inputModalities === void 0 || !active.inputModalities.includes("image")) {
    throw new ImageInputError(
      `cannot read "${requestedPath}" as an image: model "${model}" does not declare image input; switch to an image-capable model to read images`,
      "MODEL_DOES_NOT_SUPPORT_IMAGES"
    );
  }
}
function saveFailure(error, attachments, facts) {
  if (!(error instanceof AttachmentError)) return error;
  const detail = saveFailureDetail(error, attachments, facts);
  return detail === void 0 ? error : new AttachmentError(`cannot read "${facts.displayPath}": ${detail}`, error.code, { cause: error });
}
function assertNever(value) {
  throw new Error(`unreachable value: ${String(value)}`);
}
function saveFailureDetail(error, attachments, facts) {
  const { extension, mediaType, sniffed } = facts;
  switch (error.code) {
    case "IMAGE_DIMENSION_TOO_LARGE":
      return `at least one image side exceeds the ${attachments.imageLimits.maxImageDimension}px limit; downscale the image and read the smaller copy`;
    case "IMAGE_TOO_MANY_PIXELS":
      return `the image exceeds the ${attachments.imageLimits.maxImagePixels}-pixel decoded-size limit; downscale the image and read the smaller copy`;
    case "IMAGE_TOO_LARGE":
    case "IMAGES_TOO_LARGE":
      return "the image cannot be stored within the deployment's byte limits; downscale the image and read the smaller copy";
    case "UNSUPPORTED_IMAGE_TYPE":
      return `${mediaType} images are not accepted by this deployment`;
    case "INVALID_IMAGE":
      return "the bytes do not decode as a supported PNG/JPEG/WebP/GIF image; the file may be truncated or corrupt";
    case "IMAGE_TYPE_MISMATCH":
      return sniffed ? `the file signature claims ${mediaType}, but the bytes decode as a different image format; the file may be corrupt` : `the ${extension} extension declares ${mediaType}, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`;
    case "ATTACHMENT_WRITE_FAILED":
      return /16-bit PNG/iu.test(error.message) ? "the 16-bit PNG could not be converted to the normalized 8-bit sRGB form; convert it to an 8-bit PNG/JPEG/WebP and retry" : void 0;
    case "TOO_MANY_IMAGES":
    case "INVALID_IMAGE_BASE64":
    case "INVALID_FILE_BASE64":
    case "INVALID_ATTACHMENT_REF":
    case "ATTACHMENT_CORRUPT":
    case "ATTACHMENT_NOT_FOUND":
    case "ATTACHMENT_READ_FAILED":
    case "IMAGE_REQUEST_TOO_LARGE":
    case "ATTACHMENT_PROJECTION_UNSUPPORTED":
    case "ATTACHMENT_FILES_UNSUPPORTED":
      return void 0;
    default:
      return assertNever(error.code);
  }
}

// src/read-video.ts
var FRAME_VALUE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    attachmentId: { type: "string", required: true, description: "Durable attachment reference of the frame image." },
    mediaType: { type: "string", required: true, enum: ["image/png"], description: "Frame image media type." },
    bytes: { type: "integer", required: true, description: "Frame image size in bytes." },
    width: { type: "integer", required: true, description: "Frame image width in pixels." },
    height: { type: "integer", required: true, description: "Frame image height in pixels." },
    timestamp: { type: "number", required: true, description: "Frame timestamp in seconds." },
    name: { type: "string", description: "Frame file name hint." },
    originalDimensions: {
      type: "object",
      additionalProperties: false,
      description: "Orientation-applied file dimensions before storage reduced them.",
      properties: {
        width: { type: "integer", required: true, description: "Original frame width in pixels." },
        height: { type: "integer", required: true, description: "Original frame height in pixels." }
      }
    }
  }
};
var VIDEO_VALUE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    path: { type: "string", required: true, description: "Canonical absolute path in the filesystem execution world." },
    video: {
      type: "object",
      additionalProperties: false,
      required: true,
      properties: {
        duration: { type: "number", required: true, description: "Container duration in seconds." },
        formatName: { type: "string", description: "Container format name reported by the prober." },
        codec: { type: "string", description: "Video codec name." },
        width: { type: "integer", required: true, description: "Video stream width in pixels." },
        height: { type: "integer", required: true, description: "Video stream height in pixels." },
        frames: { type: "array", required: true, items: FRAME_VALUE_SCHEMA, description: "Extracted frames in timestamp order." }
      }
    }
  }
};
function formatVideoReadOutput(value) {
  const { video } = value;
  const timestamps = video.frames.map((frame) => `${frame.timestamp.toFixed(3)} s`).join(", ");
  const codec = video.codec === void 0 ? "" : `, ${video.codec}`;
  return `<path>${value.path}</path>
<type>video</type>
<content>
video, ${video.duration.toFixed(3)} s, ${video.width}x${video.height} px${codec}; ${video.frames.length} frame(s) attached at ${timestamps}
</content>`;
}
function videoReadContent(value) {
  return [
    { type: "text", text: formatVideoReadOutput(value) },
    ...value.video.frames.map((frame) => ({ type: "image", attachment: imageRefFromValue(frame) }))
  ];
}
function applyReadVideoTool(ctx, selection, config) {
  ctx.tools.register(defineTool2({
    name: "read_video",
    description: "Read a video file and return its metadata plus evenly spaced frames as images, so you can see what the video shows. Frames are downscaled automatically; do not install video libraries or extract frames manually.",
    parameters: {
      file_path: { type: "string", required: true, description: "Path to the video file, resolved by the filesystem backend." },
      frames: { type: "number", description: "How many frames to extract, spread evenly across the video. Ignored when timestamps is given." },
      timestamps: { type: "array", items: { type: "number" }, description: "Frame timestamps in seconds, one frame per entry in the given order. Overrides frames." }
    },
    output: {
      schema: VIDEO_VALUE_SCHEMA,
      render: (_args, value) => videoReadContent(value),
      presentationMeta: (_args, value) => ({ path: value.path })
    },
    // Probing and frame extraction are read-only and content-addressed
    // attachment writes are idempotent, so concurrent reads of the same file
    // cannot conflict.
    isConcurrencySafe: () => true,
    host: "bound",
    async execute(args, exec) {
      const issues = [];
      if (args.file_path.trim().length === 0) issues.push("file_path must be a non-empty string");
      if (args.frames !== void 0 && (!Number.isInteger(args.frames) || args.frames < 1 || args.frames > config.videoMaxFrames)) {
        issues.push(`frames must be an integer between 1 and ${config.videoMaxFrames}`);
      }
      if (args.timestamps !== void 0) {
        if (args.timestamps.length < 1 || args.timestamps.length > config.videoMaxFrames) {
          issues.push(`timestamps must contain between 1 and ${config.videoMaxFrames} entries`);
        } else if (args.timestamps.some((timestamp) => timestamp < 0)) {
          issues.push("timestamps must contain non-negative finite seconds");
        }
      }
      if (issues.length > 0) throw new ToolArgsError2(issues);
      await assertImageCapableRoute(ctx, exec, args.file_path);
      const attachments = ctx.get("attachments");
      if (attachments === void 0) {
        throw new ToolContextUnavailableError2(`cannot read "${args.file_path}" as video frames: no attachment store is mounted`);
      }
      if (!attachments.imageLimits.mediaTypes.includes("image/png")) {
        throw new ImageInputError(`cannot read "${args.file_path}" as video frames: this deployment does not accept image/png frames`, "IMAGE_UNSUPPORTED_FORMAT");
      }
      const ffprobe = await resolveMediaExecutable(ctx, config.ffprobePath, "ffprobe", exec.signal);
      const ffmpeg = await resolveMediaExecutable(ctx, config.ffmpegPath, "ffmpeg", exec.signal);
      const files = await selection.files(exec);
      const { target, info } = await resolveRegularReadTarget(ctx, files, exec, args.file_path);
      const processPath = files.fs.processPath(target);
      const probe = await probeMedia(ctx, config, ffprobe, processPath, target.displayPath, "VIDEO_UNSUPPORTED_FORMAT", exec.signal);
      if (probe.video === void 0) {
        throw new MediaError(
          `cannot read "${target.displayPath}" as a video: the file carries no video stream${probe.audio === void 0 ? "" : " (it carries an audio stream; use read_audio for audio files)"}; read_video accepts video containers ffprobe can decode, e.g. MP4/MOV/WebM/MKV`,
          "VIDEO_UNSUPPORTED_FORMAT"
        );
      }
      const timestamps = args.timestamps !== void 0 ? args.timestamps.map((timestamp) => clampFrameTimestamp(timestamp, probe.duration)) : evenFrameTimestamps(probe.duration, args.frames ?? config.videoFrames);
      const displayBase = basename(target.displayPath);
      const frames = [];
      for (const [index, timestamp] of timestamps.entries()) {
        const data = await extractFramePng(ctx, config, ffmpeg, processPath, target.displayPath, timestamp, exec.signal);
        let ref;
        try {
          ref = await attachments.saveImage({ data, mediaType: "image/png", name: `${displayBase} frame ${index + 1}.png` });
        } catch (error) {
          throw saveFailure(error, attachments, { displayPath: target.displayPath, extension: ".png", mediaType: "image/png", sniffed: true });
        }
        frames.push({
          attachmentId: ref.attachmentId,
          mediaType: "image/png",
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          timestamp,
          ...ref.name === void 0 ? {} : { name: ref.name },
          ...ref.originalDimensions === void 0 ? {} : { originalDimensions: { ...ref.originalDimensions } }
        });
      }
      ctx.emit("fs/observed", target, { kind: "present", version: info.version }, exec);
      return {
        path: processPath,
        video: {
          duration: probe.duration,
          ...probe.formatName === void 0 ? {} : { formatName: probe.formatName },
          ...probe.video.codec === void 0 ? {} : { codec: probe.video.codec },
          width: probe.video.width,
          height: probe.video.height,
          frames
        }
      };
    },
    presentCall(args) {
      return { card: "generic", title: `Read video ${args.file_path}`, kind: "read", locations: [{ path: args.file_path }] };
    }
  }));
}

// src/index.ts
var name = "media-tools";
var inject = ["tools", "fs", "workingDirectory"];
var Config = z.object({
  readVideo: z.boolean().default(true),
  readAudio: z.boolean().default(true),
  ffmpegPath: z.string().default("ffmpeg"),
  ffprobePath: z.string().default("ffprobe"),
  videoFrames: z.number().default(3),
  videoMaxFrames: z.number().default(8),
  videoFrameMaxEdge: z.number().default(768),
  videoFrameMaxBytes: z.number().default(4194304),
  audioTranscribeCommand: z.string(),
  audioTranscribeArgs: z.array(z.string()).default(["{input}"]),
  audioTranscriptMaxBytes: z.number().default(262144),
  mediaProbeMaxBytes: z.number().default(1048576),
  mediaStderrMaxBytes: z.number().default(65536),
  mediaTimeoutMs: z.number().default(6e4),
  mediaGraceMs: z.number().default(3e3)
});
function resolveConfig(config) {
  return { ...config, audioTranscribeCommand: config.audioTranscribeCommand };
}
function assertPositiveInteger(name2, value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`dsh-media-tools: ${name2} must be a positive integer`);
  }
}
function assertNonEmptyString(name2, value) {
  if (value.trim().length === 0) {
    throw new Error(`dsh-media-tools: ${name2} must be a non-empty string`);
  }
}
function apply(ctx, config) {
  const resolved = resolveConfig(config);
  assertPositiveInteger("videoFrames", resolved.videoFrames);
  assertPositiveInteger("videoMaxFrames", resolved.videoMaxFrames);
  assertPositiveInteger("videoFrameMaxEdge", resolved.videoFrameMaxEdge);
  assertPositiveInteger("videoFrameMaxBytes", resolved.videoFrameMaxBytes);
  assertPositiveInteger("audioTranscriptMaxBytes", resolved.audioTranscriptMaxBytes);
  assertPositiveInteger("mediaProbeMaxBytes", resolved.mediaProbeMaxBytes);
  assertPositiveInteger("mediaStderrMaxBytes", resolved.mediaStderrMaxBytes);
  assertPositiveInteger("mediaTimeoutMs", resolved.mediaTimeoutMs);
  assertPositiveInteger("mediaGraceMs", resolved.mediaGraceMs);
  assertNonEmptyString("ffmpegPath", resolved.ffmpegPath);
  assertNonEmptyString("ffprobePath", resolved.ffprobePath);
  if (resolved.audioTranscribeCommand !== void 0) {
    assertNonEmptyString("audioTranscribeCommand", resolved.audioTranscribeCommand);
    if (resolved.audioTranscribeArgs.length < 1) {
      throw new Error("dsh-media-tools: audioTranscribeArgs must not be empty when audioTranscribeCommand is set");
    }
  }
  const selection = new MediaFileSelection(ctx);
  const mediaConfig = {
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
    mediaGraceMs: resolved.mediaGraceMs
  };
  if (resolved.readVideo) {
    ctx.inject(["attachments", "subprocess"], (videoCtx) => {
      if (videoCtx.tools.get("read_video") !== void 0) {
        videoCtx.logger?.warn?.("dsh-media-tools: the host already offers read_video; skipping the plugin copy");
        return;
      }
      applyReadVideoTool(videoCtx, selection, mediaConfig);
    });
  }
  if (resolved.readAudio) {
    ctx.inject(["subprocess"], (audioCtx) => {
      if (audioCtx.tools.get("read_audio") !== void 0) {
        audioCtx.logger?.warn?.("dsh-media-tools: the host already offers read_audio; skipping the plugin copy");
        return;
      }
      applyReadAudioTool(audioCtx, selection, mediaConfig);
    });
  }
}
export {
  Config,
  IMAGE_INPUT_ERROR_CODES,
  ImageInputError,
  MEDIA_ERROR_CODES,
  MediaError,
  apply,
  audioReadContent,
  clampFrameTimestamp,
  evenFrameTimestamps,
  formatAudioReadOutput,
  formatVideoReadOutput,
  inject,
  name,
  videoReadContent
};
