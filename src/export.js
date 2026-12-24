/**
 * Host half of the Session "export as file path" capability.
 *
 * The browser cannot write arbitrary files, so the Client half hands this route
 * a Session id. The Host reads ONE `sessionQuery.readSession` snapshot, formats
 * it with the shipped `formatSessionMarkdown`, and collects the image references
 * from that same snapshot, so transcript and media can never disagree about
 * which occurrence belongs to which attachment. A Host whose installed formatter
 * cannot be loaded keeps the legacy contract: a Client that already fetched
 * `/api/session.markdown` sends the text along and references come from a fresh
 * read. The route materializes a self-contained directory under `~/.dsh/exports`:
 *
 *   <session>/transcript.md     the shipped Markdown transcript, with every
 *                               image label rewritten to a relative link
 *   <session>/media/<id>.<ext>  the referenced image bytes, read from the
 *                               attachment store
 *   <session>/.session-path-export.json
 *                               this plugin's ownership marker; pruning only
 *                               ever deletes directories that carry it
 *
 * It answers with the absolute directory path that the Client copies to the
 * clipboard, so another agent can open the directory and see the images.
 *
 * Everything that touches one export root is serialized through a per-root
 * promise chain: two concurrent exports of the same Session used to write the
 * same temp path (one 200 pointing at a mixed file, one 500), and a startup
 * prune could stat a directory, then delete it after a fresh export refreshed
 * the very same directory. Neither can interleave any more.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** Plugin row name. */
export const name = 'session-path-export'

/** The route needs Connection to register an authenticated browser route. */
export const inject = ['connection']

/** Absolute registration path of the write-and-reveal route. */
const EXPORT_FILE_PATH = '/api/session.export-file'

/** Machine code a Client uses to retry with its own transcript (legacy Host path). */
const FORMATTER_UNAVAILABLE_CODE = 'markdown-formatter-unavailable'

/** Shipped package that owns the official Markdown formatter. */
const FORMATTER_PACKAGE = '@deepseek-ai/dsh-session-log-export'

/** Hard ceiling for one transcript body (bytes) to keep the route bounded. */
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024

/** Default lifetime of one exported directory before it is pruned. */
const DEFAULT_RETENTION_DAYS = 3

/** Milliseconds in one day. */
const DAY_MS = 24 * 60 * 60 * 1000

/** File extension per accepted raster media type (mirrors the shipped zip export). */
const MEDIA_TYPE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Filename of the transcript inside one export directory. */
const TRANSCRIPT_NAME = 'transcript.md'

/** Ownership marker: only a directory carrying this file is pruned. */
const MARKER_NAME = '.session-path-export.json'

/** Append-only request log inside the export root (never blocks an export). */
const EXPORT_LOG_NAME = '.export-log.jsonl'

/**
 * In-process serialization chain per export root.
 *
 * The Host is one process, so a Map of promise tails is the whole lock. Each
 * task waits for the previous one (a failed task does not poison the chain),
 * and the tail is dropped once it settles so abandoned roots do not leak.
 * @type {Map<string, Promise<void>>}
 */
const rootLocks = new Map()

/**
 * Run one task after every earlier task on the same export root settled.
 * @param root - absolute export root.
 * @param task - work to run while holding the root.
 * @returns the task's result.
 */
function withRootLock(root, task) {
  const previous = rootLocks.get(root) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => {}, () => {})
  rootLocks.set(root, tail)
  void tail.then(() => {
    if (rootLocks.get(root) === tail) rootLocks.delete(root)
  })
  return run
}

/** Coerce whatever the attachment store hands back into writable bytes. */
function toBytes(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  return value
}

/** Record one export attempt so a client-side failure can be diagnosed later. */
async function appendExportLog(outDir, entry) {
  try {
    await fs.mkdir(outDir, { recursive: true })
    await fs.appendFile(path.join(outDir, EXPORT_LOG_NAME), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    /* diagnostics must never fail the export */
  }
}

/** Session id characters kept verbatim in the filename. */
function safeFileStem(sessionId) {
  const stem = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
  // `.` / `..` survive the character filter and would escape the export root;
  // an all-dot stem has the same problem on Windows and is not a useful name.
  if (stem === '' || /^\.+$/.test(stem)) return 'session'
  return stem
}

/** JSON response helper. */
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Message of an arbitrary rejection, for reports that never throw. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Settled loader for the shipped formatter; a failure is retried on the next export. */
let shippedFormatter

/**
 * Load the shipped Markdown formatter from the DSH installation.
 *
 * A linked profile plugin may import a bare `@deepseek-ai/*` name only when its
 * own package.json declares it in `peerDependencies`; `dsh-app-boot` then routes
 * the request to the installation's copy. Keeping this a lazy import with a
 * fallback means a checkout/Host without that package still exports through the
 * legacy browser-transcript contract instead of failing to load the plugin.
 * @returns {Promise<Function>} `formatSessionMarkdown`.
 */
function loadShippedMarkdownFormatter() {
  if (shippedFormatter === undefined) {
    shippedFormatter = import(FORMATTER_PACKAGE)
      .then((module) => {
        if (typeof module.formatSessionMarkdown !== 'function') {
          throw new Error(`${FORMATTER_PACKAGE} does not export formatSessionMarkdown`)
        }
        return module.formatSessionMarkdown
      })
      .catch((error) => {
        shippedFormatter = undefined
        throw error
      })
  }
  return shippedFormatter
}

/** The label the shipped Markdown formatter prints for one image reference. */
function labelName(name) {
  const normalized = name?.replace(/\s+/gu, ' ').replace(/\]/gu, '\\]').trim() ?? ''
  return normalized === '' ? 'attachment' : normalized
}

/** Exactly the string `formatSessionMarkdown` writes for one image block. */
function imageLabel(ref) {
  return `[Image: ${labelName(ref.name)} (${String(ref.width)}×${String(ref.height)}, ${String(ref.bytes)} bytes)]`
}

/**
 * Collect every image reference the shipped Markdown formatter will render,
 * in transcript order, from one event stream.
 *
 * This deliberately mirrors `collectTurns` in `dsh-session-log-export`: only
 * `user/message`, `assistant/message` and `tool/result` events with a top-level
 * `surfaceOp === 'append'` are rendered, and only direct `content` blocks of
 * type `image` become `[Image: …]` labels. A deep walk would also count images
 * in replaced events, tool arguments and other metadata the transcript never
 * prints, and every surplus reference shifts the one-slot-per-occurrence map
 * onto the wrong file.
 *
 * @param events - the Session's logical events in seq order.
 * @returns the image references, duplicates included (one per occurrence).
 */
function collectImageRefs(events) {
  const refs = []
  /**
   * @param content - a rendered message's content blocks.
   * @returns nothing; appends to `refs`.
   */
  const collect = (content) => {
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block === null || typeof block !== 'object' || block.type !== 'image') continue
      const ref = block.attachment
      if (typeof ref === 'object' && ref !== null && typeof ref.attachmentId === 'string') refs.push(ref)
    }
  }
  for (const event of events) {
    if (event?.surfaceOp !== 'append') continue
    switch (event.type) {
      case 'user/message':
        if (event.data?.source?.kind === 'user') collect(event.data.content)
        break
      case 'assistant/message':
        collect(event.data?.message?.content)
        break
      case 'tool/result':
        collect(event.data?.message?.content)
        break
      default:
        break
    }
  }
  return refs
}

/**
 * Build the transcript and its image references from ONE Session snapshot.
 *
 * This mirrors the shipped `sessionMarkdownResponse`: same `readSession`, same
 * optional `sessionPersistence.stat` metadata path, same `formatSessionMarkdown`.
 * Both outputs below read `snapshot.events`, so a later append can no longer
 * shift the reference queue against a transcript captured earlier.
 * @param ctx - Host context carrying session-query (and optionally session-persistence).
 * @param sessionId - Session to export.
 * @param signal - request abort signal for path metadata lookup.
 * @param formatSessionMarkdown - the shipped formatter.
 * @returns {Promise<{markdown: string, refs: object[]}>} transcript and references, same snapshot.
 */
async function readSnapshotTranscript(ctx, sessionId, signal, formatSessionMarkdown) {
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') {
    throw new Error('missing session-query service')
  }
  const snapshot = await sessionQuery.readSession(sessionId)
  let sourcePath
  try {
    const metadata = await ctx.get('sessionPersistence')?.stat?.(sessionId, { signal })
    sourcePath = metadata?.location?.path
  } catch {
    /* The metadata block is optional in the transcript; never fail the export for it. */
  }
  return {
    markdown: formatSessionMarkdown(snapshot.events, sourcePath),
    refs: collectImageRefs(snapshot.events),
  }
}

/**
 * Mark every line that the shipped formatter would render as code.
 *
 * The same fence and indented-code rules as `scanMarkdown` in
 * `dsh-session-log-export`; image labels inside a fence are model/tool output,
 * not attachments, so they are counted (to keep the occurrence queue aligned)
 * but never rewritten.
 * @param lines - transcript lines.
 * @returns one boolean per line.
 */
function codeLineFlags(lines) {
  const flags = []
  let fence
  let indented = false
  for (const line of lines) {
    if (fence !== undefined) {
      flags.push(true)
      if (new RegExp(`^ {0,3}${fence.character}{${String(fence.length)},}\\s*$`, 'u').test(line)) fence = undefined
      continue
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    if (opening !== null) {
      const marker = String(opening[1])
      const info = String(opening[2])
      if (!(marker.startsWith('`') && info.includes('`'))) {
        fence = { character: marker.slice(0, 1), length: marker.length }
        flags.push(true)
        indented = false
        continue
      }
    }
    if (/^(?: {4}|\t)/u.test(line)) {
      indented = true
      flags.push(true)
      continue
    }
    flags.push(indented && line.trim() === '')
    if (line.trim() !== '') indented = false
  }
  return flags
}

/**
 * Alt text of one exact label, re-escaped for a Markdown link label.
 *
 * The label text carries the formatter's `\]`; the link's alt text needs that
 * escape back, and every backslash too, or a name ending in `\` would escape
 * the closing bracket. Other characters stay literal, exactly like `labelName`.
 */
function altTextOf(label) {
  return label
    .slice('[Image: '.length, label.lastIndexOf(' ('))
    .replace(/\\\]/gu, ']')
    .replace(/[\\\]]/gu, '\\$&')
}

/**
 * Rewrite one transcript line, consuming exactly one queue slot per label
 * occurrence (whether or not the occurrence is rewritten).
 * @param line - one line without its newline.
 * @param code - whether the formatter renders this line as code.
 * @param labels - every label text, in no particular order.
 * @param links - label text to the queue of relative media paths (or `null`).
 * @returns the rewritten line.
 */
function rewriteLine(line, code, labels, links) {
  if (!line.includes('[Image: ')) return line
  const occurrences = []
  for (const label of labels) {
    let from = 0
    for (;;) {
      const at = line.indexOf(label, from)
      if (at < 0) break
      occurrences.push({ at, label })
      from = at + label.length
    }
  }
  if (occurrences.length === 0) return line
  occurrences.sort((left, right) => left.at - right.at)
  // A blockquote prefix is how the formatter renders a user message; the label
  // must be the whole line (after that prefix) to be an attachment label rather
  // than the model or the person quoting the label text in prose.
  const prefix = /^(?: {0,3}> ?)+/u.exec(line)?.[0] ?? ''
  const body = line.slice(prefix.length)
  const exact = !code
    && occurrences.length === 1
    && occurrences[0].at === prefix.length
    && body.trimEnd() === occurrences[0].label
  let out = ''
  let cursor = 0
  for (const occurrence of occurrences) {
    const queue = links.get(occurrence.label)
    // One slot per occurrence. When the transcript holds more copies of a label
    // than the event stream accounted for, the surplus occurrence stays text:
    // borrowing the last slot would point two occurrences at one attachment.
    const relative = queue.shift()
    out += line.slice(cursor, occurrence.at)
    out += exact && typeof relative === 'string'
      ? `![${altTextOf(occurrence.label)}](${relative})`
      : occurrence.label
    cursor = occurrence.at + occurrence.label.length
  }
  return out + line.slice(cursor)
}

/**
 * Rewrite each image label into a relative Markdown link.
 *
 * Replacement is by exact label text, one occurrence at a time, so an export
 * never depends on the transcript's segment ordering staying stable: a label
 * the transcript does not contain is simply left alone.
 *
 * Only a line that consists of one image label (optionally inside a user-message
 * blockquote) is rewritten; labels quoted in prose or rendered inside a code
 * fence keep their text. Both still consume a queue slot, because the queue is
 * keyed by occurrence order — skipping one would shift every later occurrence
 * onto the previous image's file.
 *
 * @param markdown - the shipped transcript text.
 * @param links - label text to the queue of relative media paths (or `null`).
 * @returns the rewritten transcript.
 */
function rewriteImageLabels(markdown, links) {
  if (links.size === 0) return markdown
  const labels = [...links.keys()]
  const lines = markdown.split('\n')
  const code = codeLineFlags(lines)
  for (let index = 0; index < lines.length; index += 1) {
    lines[index] = rewriteLine(lines[index], code[index], labels, links)
  }
  return lines.join('\n')
}

/**
 * Delete exported sessions older than the retention window.
 *
 * Only *this plugin's own* exports are candidates, and that is narrower than "a
 * directory under the export root": the README promises a custom `outDir` never
 * loses unrelated entries, and a bare "contains transcript.md" sweep breaks
 * that promise the moment someone points `outDir` at a folder they also use for
 * something else — a four-day-old note folder holding a `transcript.md` would
 * simply vanish at startup.
 *
 * So an entry qualifies only when it is a **directory** carrying this plugin's
 * own marker file. A stray file, an unrelated folder, and a half-written export
 * that never produced a transcript are all left alone; a failed export that did
 * write the marker is cleaned up like any other expired export.
 *
 * Callers hold the root lock, so a stat here cannot race a fresh export into the
 * same directory.
 *
 * @param outDir - export root.
 * @param retentionDays - days to keep; non-positive disables pruning.
 * @param keep - absolute path of the fresh export.
 * @returns how many entries were removed.
 */
async function pruneOldExports(outDir, retentionDays, keep = '') {
  if (!(retentionDays > 0)) return 0
  let entries
  try {
    entries = await fs.readdir(outDir, { withFileTypes: true })
  } catch {
    return 0
  }
  const cutoff = Date.now() - retentionDays * DAY_MS
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const target = path.resolve(outDir, entry.name)
    if (keep !== '' && target === path.resolve(keep)) continue
    try {
      // The marker is what makes this directory an export of ours.
      const marker = await fs.stat(path.join(target, MARKER_NAME))
      if (!marker.isFile()) continue
      const stat = await fs.stat(target)
      if (stat.mtimeMs > cutoff) continue
      await fs.rm(target, { recursive: true, force: true })
      removed += 1
    } catch {
      /* not an export of ours, or it vanished mid-scan — either way, leave it */
    }
  }
  return removed
}

/**
 * Pick the directory one export may write into.
 *
 * A directory that does not exist, is empty, or already carries our marker is
 * reused, so exporting the same Session twice updates the same folder. A
 * non-empty directory without our marker belongs to the person (a custom
 * `outDir` may contain anything), and taking it over would let a later prune
 * delete their files; such a collision gets a unique sibling instead.
 * @param outDir - export root.
 * @param stem - sanitized Session id.
 * @returns the chosen absolute directory and whether it already existed.
 */
async function resolveExportDir(outDir, stem) {
  const plain = path.resolve(outDir, stem)
  try {
    const stat = await fs.stat(plain)
    if (!stat.isDirectory()) return { dir: `${plain}-${randomUUID().slice(0, 8)}`, exists: false }
    const entries = await fs.readdir(plain)
    if (entries.includes(MARKER_NAME) || entries.length === 0) return { dir: plain, exists: true }
    return { dir: `${plain}-${randomUUID().slice(0, 8)}`, exists: false }
  } catch {
    return { dir: plain, exists: false }
  }
}

/**
 * Copy every referenced image into `<dir>/media` and report the label mapping.
 * Best-effort: a missing service or an unreadable attachment never fails the
 * export, it only leaves that label as text.
 * @param refs - references already collected from the transcript's snapshot;
 *   omitted by the legacy browser-transcript path, which reads the session here.
 * @returns number of images written and the label-to-link map.
 */
async function materializeImages({ ctx, sessionId, dir, signal, refs: providedRefs }) {
  const links = new Map()
  const failures = []
  const sessionQuery = ctx.get('sessionQuery')
  const attachments = ctx.get('attachments')
  if (attachments === undefined || (providedRefs === undefined && sessionQuery === undefined)) {
    failures.push('sessionQuery/attachments service unavailable')
    return { links, written: 0, failures }
  }
  let refs = providedRefs
  if (refs === undefined) {
    try {
      const snapshot = await sessionQuery.readSession(sessionId)
      refs = collectImageRefs(snapshot.events)
    } catch (error) {
      failures.push(`readSession: ${error instanceof Error ? error.message : String(error)}`)
      return { links, written: 0, failures }
    }
  }

  const copied = new Map()
  let written = 0
  const mediaDir = path.join(dir, 'media')
  for (const ref of refs) {
    const id = String(ref.attachmentId)
    let relative = copied.get(id)
    if (relative === undefined) {
      const extension = MEDIA_TYPE_EXTENSIONS[ref.mediaType]
      if (extension === undefined) {
        if (failures.length < 5) failures.push(`${id}: unsupported mediaType ${String(ref.mediaType)}`)
        relative = null
      } else {
        const file = `${safeFileStem(id)}.${extension}`
        try {
          const stored = await attachments.readImage(ref, signal)
          const bytes = stored?.data
          if (bytes === undefined) throw new Error('readImage returned no data')
          await fs.mkdir(mediaDir, { recursive: true })
          await fs.writeFile(path.join(mediaDir, file), toBytes(bytes))
          relative = `media/${file}`
          written += 1
        } catch (error) {
          if (failures.length < 5) failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
          relative = null
        }
      }
      // Cached even when the read failed: retrying the same attachment once per
      // occurrence would multiply the failure report and change nothing.
      copied.set(id, relative)
    }
    const label = imageLabel(ref)
    const queue = links.get(label)
    // One slot per occurrence, in transcript order. Pushing the failure itself
    // is what keeps the *next* occurrence pointing at its own file: the label
    // text cannot distinguish two same-named, same-sized images, so only the
    // position in this queue can.
    if (queue === undefined) links.set(label, [relative])
    else queue.push(relative)
  }
  return { links, written, failures }
}

/**
 * Register the export-to-directory route.
 * @param ctx - Host context carrying Connection, Session query and Attachments.
 * @param config - optional row configuration (`outDir`, `retentionDays`).
 * @param options - optional integration seam: `loadMarkdownFormatter` replaces
 *   the shipped-formatter loader (embedded Hosts without the package, tests).
 */
export function apply(ctx, config = {}, options = {}) {
  const configured = typeof config?.outDir === 'string' ? config.outDir.trim() : ''
  const outDir = configured === '' ? path.join(os.homedir(), '.dsh', 'exports') : path.resolve(configured)
  const retentionDays =
    typeof config?.retentionDays === 'number' && Number.isFinite(config.retentionDays)
      ? config.retentionDays
      : DEFAULT_RETENTION_DAYS
  const loadFormatter = typeof options?.loadMarkdownFormatter === 'function'
    ? options.loadMarkdownFormatter
    : loadShippedMarkdownFormatter

  /* Drop whatever aged out while the app was closed. Serialized with exports. */
  void withRootLock(outDir, () => pruneOldExports(outDir, retentionDays)).catch(() => {})

  /**
   * Write one export directory and answer with its absolute path.
   * @param request - browser request carrying `{ sessionId }` (preferred) or
   *   the legacy `{ sessionId, markdown }` transcript.
   * @returns the JSON response.
   */
  async function exportFile(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse({ error: 'invalid JSON body' }, 400)
    }
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
    const suppliedMarkdown = typeof body?.markdown === 'string' ? body.markdown : ''
    if (sessionId === '') return jsonResponse({ error: 'missing sessionId' }, 400)

    // Resolve the authoritative transcript BEFORE touching the export root: a
    // failure here must not leave a half-written directory behind. One snapshot
    // supplies both the Markdown text and the image-reference queue.
    let formatSessionMarkdown
    try {
      formatSessionMarkdown = await loadFormatter()
    } catch {
      formatSessionMarkdown = undefined
    }
    let snapshot
    let snapshotFailure
    if (typeof formatSessionMarkdown === 'function') {
      try {
        snapshot = await readSnapshotTranscript(ctx, sessionId, request.signal, formatSessionMarkdown)
      } catch (error) {
        snapshotFailure = error
      }
    }
    // A supplied transcript is only a legacy fallback: when the Host could read
    // the Session it is authoritative, even if the browser sent a stale text.
    const markdown = snapshot?.markdown ?? suppliedMarkdown
    if (markdown === '') {
      if (snapshotFailure !== undefined) {
        const notFound = typeof snapshotFailure === 'object' && snapshotFailure !== null
          && snapshotFailure.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
        return jsonResponse({
          error: notFound
            ? 'session not found'
            : `cannot read the conversation for the export: ${messageOf(snapshotFailure)}`,
        }, notFound ? 404 : 500)
      }
      return jsonResponse({
        error: 'the Host cannot format the transcript itself; retry with the markdown transcript',
        code: FORMATTER_UNAVAILABLE_CODE,
      }, 501)
    }
    const bytes = Buffer.byteLength(markdown, 'utf8')
    if (bytes > MAX_TRANSCRIPT_BYTES) return jsonResponse({ error: 'transcript too large' }, 413)

    const stem = safeFileStem(sessionId)
    const started = Date.now()
    try {
      return await withRootLock(outDir, async () => {
        await fs.mkdir(outDir, { recursive: true })
        const resolved = await resolveExportDir(outDir, stem)
        const dir = resolved.dir
        const relative = path.relative(path.resolve(outDir), dir)
        // `.`/`..` are neutralized by safeFileStem; this is the structural
        // guarantee that no future name change can write outside the root.
        if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
          throw new Error('refusing to export outside the export root')
        }
        const transcript = path.join(dir, TRANSCRIPT_NAME)
        let media = { links: new Map(), written: 0, failures: [] }
        let temporary
        try {
          await fs.mkdir(dir, { recursive: true })
          await fs.writeFile(
            path.join(dir, MARKER_NAME),
            `${JSON.stringify({ version: 1, sessionId, startedAt: new Date(started).toISOString() })}\n`,
            'utf8',
          )
          // The snapshot path already holds this transcript's references; only
          // the legacy path asks materializeImages to read the Session again.
          media = await materializeImages({
            ctx,
            sessionId,
            dir,
            signal: request.signal,
            refs: snapshot?.refs,
          })
          const text = rewriteImageLabels(markdown, media.links)
          // Unique per request: two exports of one Session are serialized, but a
          // leftover temp file from a killed process must never be reused.
          temporary = `${transcript}.${randomUUID()}.tmp`
          await fs.writeFile(temporary, text, 'utf8')
          await fs.rename(temporary, transcript)
          temporary = undefined
        } catch (error) {
          if (temporary !== undefined) await fs.rm(temporary, { force: true }).catch(() => {})
          // A directory this export created (marker + no transcript) has no
          // value; remove it now instead of waiting for retention. A directory
          // that already existed keeps whatever earlier export it held.
          if (!resolved.exists) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
          throw error
        }
        /* Every export sweeps the folder, so stale transcripts never pile up. */
        const pruned = await pruneOldExports(outDir, retentionDays, dir)
        const elapsed = Date.now() - started
        await appendExportLog(outDir, {
          at: new Date().toISOString(),
          sessionId,
          markdownBytes: bytes,
          media: media.written,
          mediaFailures: media.failures,
          pruned,
          ms: elapsed,
          path: dir,
        })
        return jsonResponse({
          path: dir,
          transcript,
          media: media.written,
          mediaFailures: media.failures.length,
          bytes,
          pruned,
          retentionDays,
          ms: elapsed,
        })
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await appendExportLog(outDir, {
        at: new Date().toISOString(),
        sessionId,
        markdownBytes: bytes,
        ms: Date.now() - started,
        error: message,
      })
      return jsonResponse({ error: `cannot write export: ${message}` }, 500)
    }
  }

  const connection = Reflect.get(ctx, 'connection')
  if (connection === undefined) throw new Error('session-path-export requires the connection service')
  connection.fetch.register({
    path: EXPORT_FILE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: exportFile,
  })
}
