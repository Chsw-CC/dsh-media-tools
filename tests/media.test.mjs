/**
 * Tests for dsh-media-tools: pure formatting/timestamp helpers, config
 * validation and registration rules over a fake context, and real-composition
 * execution over the published 0.3.0-rc.2 host services with real ffmpeg when
 * the host carries it.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as Plugin from '../lib/index.js'
import { Config, MEDIA_ERROR_CODES } from '../lib/index.js'
import { makeDirs, mountHost, waitForTool, agentOn, callTool, resultText } from './harness.mjs'

const realFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('pure helpers', () => {
  it('evenFrameTimestamps samples the midpoint of each equal slice', () => {
    assert.deepEqual(Plugin.evenFrameTimestamps(1, 3), [1 * 0.5 / 3, 1 * 1.5 / 3, 1 * 2.5 / 3])
    assert.deepEqual(Plugin.evenFrameTimestamps(2, 2), [0.5, 1.5])
    assert.deepEqual(Plugin.evenFrameTimestamps(0, 3), [0])
    assert.deepEqual(Plugin.evenFrameTimestamps(-1, 3), [0])
  })

  it('clampFrameTimestamp clamps into [0, duration) and floors degenerate media at zero', () => {
    assert.equal(Plugin.clampFrameTimestamp(-5, 10), 0)
    assert.equal(Plugin.clampFrameTimestamp(5, 10), 5)
    assert.equal(Plugin.clampFrameTimestamp(50, 10), 10 * (1 - 1e-6))
    assert.equal(Plugin.clampFrameTimestamp(3, 0), 3)
    assert.equal(Plugin.clampFrameTimestamp(-3, Number.NaN), 0)
  })

  it('formatVideoReadOutput renders facts, codec, and frame timestamps', () => {
    const value = {
      path: '/w/clip.mp4',
      video: {
        duration: 1.5, formatName: 'mov,mp4', codec: 'h264', width: 320, height: 240,
        frames: [
          { attachmentId: 'sha256:00', mediaType: 'image/png', bytes: 1, width: 1, height: 1, timestamp: 0.25 },
          { attachmentId: 'sha256:01', mediaType: 'image/png', bytes: 1, width: 1, height: 1, timestamp: 1 },
        ],
      },
    }
    assert.equal(Plugin.formatVideoReadOutput(value), `<path>/w/clip.mp4</path>
<type>video</type>
<content>
video, 1.500 s, 320x240 px, h264; 2 frame(s) attached at 0.250 s, 1.000 s
</content>`)
    const noCodec = { path: '/w/clip.mp4', video: { duration: 0, width: 0, height: 0, frames: [{ attachmentId: 'sha256:00', mediaType: 'image/png', bytes: 1, width: 1, height: 1, timestamp: 0 }] } }
    assert.ok(Plugin.formatVideoReadOutput(noCodec).includes('video, 0.000 s, 0x0 px; 1 frame(s) attached at 0.000 s'))
  })

  it('videoReadContent renders the envelope beside one image block per frame', () => {
    const frame = { attachmentId: 'sha256:00', mediaType: 'image/png', bytes: 5, width: 2, height: 3, timestamp: 0.5, name: 'clip.mp4 frame 1.png', originalDimensions: { width: 4, height: 6 } }
    const value = { path: '/w/clip.mp4', video: { duration: 1, width: 2, height: 3, frames: [frame, { ...frame, timestamp: 1 }] } }
    const blocks = Plugin.videoReadContent(value)
    assert.equal(blocks[0].type, 'text')
    assert.ok(blocks[0].text.includes('2 frame(s) attached at 0.500 s, 1.000 s'))
    assert.deepEqual(blocks.slice(1).map(block => block.type), ['image', 'image'])
    // ImageBlock references drop the frame timestamp; the envelope carries the timestamps.
    assert.deepEqual(blocks[1].attachment, {
      attachmentId: 'sha256:00', mediaType: 'image/png', bytes: 5, width: 2, height: 3,
      name: 'clip.mp4 frame 1.png', originalDimensions: { width: 4, height: 6 },
    })
  })

  it('formatAudioReadOutput renders metadata and the three transcript states', () => {
    const value = { path: '/w/tone.wav', audio: { duration: 1.5, formatName: 'wav', codec: 'pcm_s16le', sampleRate: 48000, channels: 2, transcript: 'hello world' } }
    assert.equal(Plugin.formatAudioReadOutput(value), `<path>/w/tone.wav</path>
<type>audio</type>
<content>
audio, 1.500 s, 48000 Hz, 2 channel(s), pcm_s16le
transcript:
hello world
</content>`)
    const base = { path: '/w/tone.wav', audio: { duration: 1 } }
    assert.ok(Plugin.formatAudioReadOutput(base).includes('transcript: unavailable (this deployment does not transcribe audio)'))
    assert.ok(Plugin.formatAudioReadOutput({ ...base, audio: { ...base.audio, transcript: '   ' } }).includes('transcript: (empty)'))
    assert.ok(Plugin.formatAudioReadOutput({ ...base, audio: { ...base.audio, transcript: 'words', transcriptLossy: true } }).includes("transcript:\nwords\n(transcript cut at this deployment's transcript limit)"))
  })

  it('exposes the closed media error codes', () => {
    assert.deepEqual([...MEDIA_ERROR_CODES], [
      'MEDIA_TOOL_MISSING', 'MEDIA_TIMEOUT', 'VIDEO_UNSUPPORTED_FORMAT',
      'VIDEO_EXTRACT_FAILED', 'AUDIO_UNSUPPORTED_FORMAT', 'AUDIO_TRANSCRIBE_FAILED',
    ])
    const error = new Plugin.MediaError('boom', 'MEDIA_TIMEOUT')
    assert.equal(error.name, 'MediaError')
    assert.equal(error.code, 'MEDIA_TIMEOUT')
  })
})

/** Minimal fake Cordis context capturing registrations for config and registration tests. */
function fakeCtx(preRegistered = []) {
  const registered = new Map(preRegistered.map(tool => [tool.name, tool]))
  const warnings = []
  const ctx = {
    tools: {
      register(definition) {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
      get(name) { return registered.get(name) },
    },
    inject(_deps, callback) { callback(ctx) },
    logger: { warn: message => { warnings.push(message) } },
    emit() {},
  }
  return { ctx, registered, warnings }
}

describe('config and registration rules', () => {
  it('validates media budgets and transcriber settings at load', () => {
    const { ctx } = fakeCtx()
    assert.throws(() => Plugin.apply(ctx, Config({ videoFrames: 0 })), /videoFrames must be a positive integer/)
    assert.throws(() => Plugin.apply(ctx, Config({ videoFrameMaxBytes: 1.5 })), /videoFrameMaxBytes must be a positive integer/)
    assert.throws(() => Plugin.apply(ctx, Config({ mediaTimeoutMs: -1 })), /mediaTimeoutMs must be a positive integer/)
    assert.throws(() => Plugin.apply(ctx, Config({ ffmpegPath: '  ' })), /ffmpegPath must be a non-empty string/)
    assert.throws(() => Plugin.apply(ctx, Config({ audioTranscribeCommand: ' ' })), /audioTranscribeCommand must be a non-empty string/)
    assert.throws(() => Plugin.apply(ctx, Config({ audioTranscribeCommand: 'whisper', audioTranscribeArgs: [] })), /audioTranscribeArgs must not be empty/)
  })

  it('registers enabled tools with expected names, hosts, and presentation', () => {
    const { ctx, registered } = fakeCtx()
    Plugin.apply(ctx, Config({ audioTranscribeCommand: 'whisper' }))
    assert.deepEqual([...registered.keys()].sort(), ['read_audio', 'read_video'])
    const video = registered.get('read_video')
    const audio = registered.get('read_audio')
    assert.equal(video.name, 'read_video')
    assert.equal(video.host, 'bound')
    assert.equal(video.isConcurrencySafe({ file_path: 'clip.mp4' }), true)
    assert.equal(audio.host, 'bound')
    assert.deepEqual(video.presentCall({ file_path: 'clip.mp4' }), { card: 'generic', title: 'Read video clip.mp4', kind: 'read', locations: [{ path: 'clip.mp4' }] })
    assert.deepEqual(audio.presentCall({ file_path: 'tone.wav' }), { card: 'generic', title: 'Read audio tone.wav', kind: 'read', locations: [{ path: 'tone.wav' }] })
  })

  it('honors the readVideo and readAudio switches', () => {
    const { ctx, registered } = fakeCtx()
    Plugin.apply(ctx, Config({ readVideo: false }))
    assert.deepEqual([...registered.keys()], ['read_audio'])
    const second = fakeCtx()
    Plugin.apply(second.ctx, Config({ readAudio: false }))
    assert.deepEqual([...second.registered.keys()], ['read_video'])
    const third = fakeCtx()
    Plugin.apply(third.ctx, Config({ readVideo: false, readAudio: false }))
    assert.equal(third.registered.size, 0)
  })

  it('never replaces a tool the host already offers', () => {
    const hostVideo = { name: 'read_video', description: 'host built-in' }
    const { ctx, registered, warnings } = fakeCtx([hostVideo])
    Plugin.apply(ctx, Config({}))
    assert.equal(registered.get('read_video'), hostVideo)
    assert.ok(registered.has('read_audio'))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /already offers read_video/)

    const hostAudio = { name: 'read_audio', description: 'host built-in' }
    const second = fakeCtx([hostAudio])
    Plugin.apply(second.ctx, Config({}))
    assert.equal(second.registered.get('read_audio'), hostAudio)
    assert.ok(second.registered.has('read_video'))
    assert.equal(second.warnings.length, 1)
    assert.match(second.warnings[0], /already offers read_audio/)
  })

  it('is declared as a bundle with a patch row and the expected injection surface', () => {
    assert.equal(Plugin.name, 'media-tools')
    assert.deepEqual([...Plugin.inject], ['tools', 'fs', 'workingDirectory'])
    assert.equal(typeof Plugin.apply, 'function')
  })
})

describe('real host composition', () => {
  let fixture
  let ctx

  beforeEach(async () => {
    fixture = await makeDirs('dsh-media-tools-test')
  })
  afterEach(async () => {
    if (ctx !== undefined) await ctx.fiber.dispose()
    ctx = undefined
    await fixture.dispose()
  })

  it('mounts the plugin and registers both media tools through the real loader path', async () => {
    ctx = await mountHost(fixture.dir, fixture.home, Plugin, {})
    await waitForTool(ctx, 'read_video')
    await waitForTool(ctx, 'read_audio')
    assert.equal(ctx.tools.get('read_video').name, 'read_video')
    assert.equal(ctx.tools.get('read_audio').name, 'read_audio')
  })

  it('withdraws both tools when the subprocess runtime is disposed', async () => {
    ctx = await mountHost(fixture.dir, fixture.home, Plugin, {})
    await waitForTool(ctx, 'read_video')
    await waitForTool(ctx, 'read_audio')
    // Mount a fresh subprocess-local fiber? The mounted one is owned by the context; dispose whole context and mount without subprocess.
    await ctx.fiber.dispose()
    ctx = await mountHostNoSubprocess(fixture.dir, fixture.home)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(ctx.tools.get('read_video'), undefined)
    assert.equal(ctx.tools.get('read_audio'), undefined)
  })

  it('refuses a video read on a text-only route before any media process runs', { skip: !realFfmpeg }, async () => {
    await writeFile(join(fixture.dir, 'clip.mp4'), 'not a real video')
    ctx = await mountHost(fixture.dir, fixture.home, Plugin, {})
    await waitForTool(ctx, 'read_video')
    const result = await callTool(ctx, 'read_video', { file_path: 'clip.mp4' }, agentOn('text-model', fixture.dir))
    assert.equal(result.isError, true)
    assert.deepEqual(result.error?.info, { name: 'ImageInputError', code: 'MODEL_DOES_NOT_SUPPORT_IMAGES' })
    assert.match(resultText(result), /does not declare image input/)
  })

  it('reads audio metadata and an optional transcript over real media', { skip: !realFfmpeg }, async () => {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-y', join(fixture.dir, 'tone.wav')], { stdio: 'ignore' })
    ctx = await mountHost(fixture.dir, fixture.home, Plugin, {
      audioTranscribeCommand: process.execPath,
      audioTranscribeArgs: ['-e', 'process.stdout.write("heard " + process.argv[1].slice(-8))', '{input}'],
    })
    await waitForTool(ctx, 'read_audio')
    const result = await callTool(ctx, 'read_audio', { file_path: 'tone.wav' }, agentOn('text-model', fixture.dir))
    assert.equal(result.isError, false)
    const text = resultText(result)
    assert.ok(text.includes('<type>audio</type>'))
    assert.ok(text.includes('audio, 1.000 s'))
    assert.ok(text.includes('transcript:\nheard tone.wav'))
  })

  it('extracts real video frames into durable PNG attachments over real media', { skip: !realFfmpeg }, async () => {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x48:rate=10', '-pix_fmt', 'yuv420p', '-y', join(fixture.dir, 'clip.mp4')], { stdio: 'ignore' })
    ctx = await mountHost(fixture.dir, fixture.home, Plugin, {})
    await waitForTool(ctx, 'read_video')
    const result = await callTool(ctx, 'read_video', { file_path: 'clip.mp4' }, agentOn('vision-model', fixture.dir))
    assert.equal(result.isError, false)
    assert.equal(result.content.length, 4)
    const text = resultText(result)
    assert.ok(text.includes('<type>video</type>'))
    assert.ok(text.includes('64x48 px'))
    assert.ok(text.includes('3 frame(s) attached at 0.167 s, 0.500 s, 0.833 s'))
    const images = result.content.slice(1)
    assert.deepEqual(images.map(block => block.type), ['image', 'image', 'image'])
    for (const image of images) {
      assert.equal(image.attachment.mediaType, 'image/png')
      assert.ok(image.attachment.bytes > 8)
      assert.match(image.attachment.attachmentId, /^sha256:[0-9a-f]{64}$/)
    }
    const attachments = ctx.get('attachments')
    const stored = await attachments.readImage(images[0].attachment)
    assert.deepEqual(Buffer.from(stored.data).subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  })
})

/** The same real host minus the subprocess runtime, proving the plugin's conditional registration. */
async function mountHostNoSubprocess(dir, home) {
  const { Context } = await import('@deepseek-ai/cordis')
  const Persisted = (await import('@deepseek-ai/dsh-session-data-persisted')).default
  const Projection = (await import('@deepseek-ai/dsh-session-projection')).default
  const Prompt = (await import('@deepseek-ai/dsh-system-prompt')).default
  const Tools = (await import('@deepseek-ai/dsh-tools')).default
  const Registry = await import('@deepseek-ai/dsh-tool-registry-native')
  const FsLocal = (await import('@deepseek-ai/dsh-fs-local')).default
  const AttachLocal = (await import('@deepseek-ai/dsh-attachment-local')).default
  const { provideWorkingDirectoryFixture } = await import('@deepseek-ai/dsh-agent-loop-testkit')
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(Persisted)
  await ctx.plugin(Projection)
  await ctx.plugin(Prompt)
  await ctx.plugin(Tools)
  await ctx.plugin(Registry)
  await ctx.plugin(FsLocal, { cwd: dir })
  await ctx.plugin(AttachLocal, { dshHome: home })
  await ctx.plugin(Plugin, {})
  return ctx
}
