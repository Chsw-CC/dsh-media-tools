/**
 * Shared helpers the media tools take from the `read_image` family: the strict
 * image-capable-route gate, durable image-reference construction, and the
 * sharpened attachment-save failure report.
 * @module dsh-media-tools/src/media-support
 */

import type { Context } from '@deepseek-ai/cordis'
import { AttachmentError, type AttachmentId, type AttachmentStore, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { ImageInputError } from './image-error.ts'

/** Facts about one image-like read that a save-failure report names. */
export interface SaveFailureFacts {
  displayPath: string
  /** Lower-cased path extension; empty for an extension-less path. */
  extension: string
  mediaType: string
  /** Whether `mediaType` came from the file signature instead of the extension. */
  sniffed: boolean
}

/** The image facts a durable attachment reference carries. */
export interface ImageRefFacts {
  attachmentId: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  bytes: number
  width: number
  height: number
  name?: string
  /** Orientation-applied file dimensions before normalization; present only when storage reduced it. */
  originalDimensions?: {
    width: number
    height: number
  }
}

/**
 * Re-brand a structured image outcome into the durable attachment reference an
 * `ImageBlock` carries.
 * @param image - the image metadata from the output schema.
 * @returns the branded attachment reference.
 */
export function imageRefFromValue(image: ImageRefFacts): ImageAttachmentRef {
  return {
    attachmentId: image.attachmentId as AttachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...image.name === undefined ? {} : { name: image.name },
    ...image.originalDimensions === undefined ? {} : {
      originalDimensions: { ...image.originalDimensions },
    },
  }
}

/**
 * Enforce the strict image-capability gate for the calling route. Resolves the
 * session's latest routed provider/model (request header config, then agent
 * options) and requires the exact resolved route to declare `image` input explicitly.
 * @param ctx - the plugin context used to resolve the optional `llm` service.
 * @param exec - the tool-execution context supplying the calling agent.
 * @param requestedPath - the raw, not-yet-resolved path rendered in refusal messages.
 * @throws ToolContextUnavailableError when no Agent route or `llm` service is available.
 * @throws ImageInputError `MODEL_DOES_NOT_SUPPORT_IMAGES` when the route does not declare image input.
 */
export async function assertImageCapableRoute(ctx: Context, exec: ToolExecution, requestedPath: string): Promise<void> {
  const routed = exec.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec.agent?.options.provider
  const model = routed?.model ?? exec.agent?.options.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new ToolContextUnavailableError(`cannot read "${requestedPath}" as an image: the current model route could not be resolved`)
  }
  const active = await llm.resolveModelInfo(provider, model, exec.signal)
  if (active.inputModalities === undefined || !active.inputModalities.includes('image')) {
    throw new ImageInputError(
      `cannot read "${requestedPath}" as an image: model "${model}" does not declare image input; switch to an image-capable model to read images`,
      'MODEL_DOES_NOT_SUPPORT_IMAGES',
    )
  }
}

/**
 * Sharpen one attachment-store save failure into an actionable report, keeping
 * its `AttachmentError` code. Non-attachment errors pass through unchanged.
 * @param error - the caught save failure.
 * @param attachments - the mounted attachment store.
 * @param facts - the read facts the report names.
 * @returns the error to throw: the sharpened `AttachmentError`, or `error` itself.
 */
export function saveFailure(error: unknown, attachments: AttachmentStore, facts: SaveFailureFacts): unknown {
  if (!(error instanceof AttachmentError)) return error
  const detail = saveFailureDetail(error, attachments, facts)
  return detail === undefined
    ? error
    : new AttachmentError(`cannot read "${facts.displayPath}": ${detail}`, error.code, { cause: error })
}

/** Compile-time exhaustiveness check for closed unions. */
function assertNever(value: never): never {
  throw new Error(`unreachable value: ${String(value)}`)
}

/** The model-facing remedy for one attachment rejection, or undefined when the store message stands. */
function saveFailureDetail(error: AttachmentError, attachments: AttachmentStore, facts: SaveFailureFacts): string | undefined {
  const { extension, mediaType, sniffed } = facts
  // Size refusals stay recoverable tool errors: an oversized image must never
  // enter durable history, where it would ride every later model request past
  // provider-side dimension rejections.
  switch (error.code) {
    case 'IMAGE_DIMENSION_TOO_LARGE':
      return `at least one image side exceeds the ${attachments.imageLimits.maxImageDimension}px limit; downscale the image and read the smaller copy`
    case 'IMAGE_TOO_MANY_PIXELS':
      return `the image exceeds the ${attachments.imageLimits.maxImagePixels}-pixel decoded-size limit; downscale the image and read the smaller copy`
    case 'IMAGE_TOO_LARGE':
    case 'IMAGES_TOO_LARGE':
      return 'the image cannot be stored within the deployment\'s byte limits; downscale the image and read the smaller copy'
    case 'UNSUPPORTED_IMAGE_TYPE':
      return `${mediaType} images are not accepted by this deployment`
    case 'INVALID_IMAGE':
      return 'the bytes do not decode as a supported PNG/JPEG/WebP/GIF image; the file may be truncated or corrupt'
    case 'IMAGE_TYPE_MISMATCH':
      return sniffed
        ? `the file signature claims ${mediaType}, but the bytes decode as a different image format; the file may be corrupt`
        : `the ${extension} extension declares ${mediaType}, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`
    case 'ATTACHMENT_WRITE_FAILED':
      return /16-bit PNG/iu.test(error.message)
        ? 'the 16-bit PNG could not be converted to the normalized 8-bit sRGB form; convert it to an 8-bit PNG/JPEG/WebP and retry'
        : undefined
    case 'TOO_MANY_IMAGES':
    case 'INVALID_IMAGE_BASE64':
    case 'INVALID_FILE_BASE64':
    case 'INVALID_ATTACHMENT_REF':
    case 'ATTACHMENT_CORRUPT':
    case 'ATTACHMENT_NOT_FOUND':
    case 'ATTACHMENT_READ_FAILED':
    case 'IMAGE_REQUEST_TOO_LARGE':
    case 'ATTACHMENT_PROJECTION_UNSUPPORTED':
    case 'ATTACHMENT_FILES_UNSUPPORTED':
      return undefined
    default:
      return assertNever(error.code)
  }
}
