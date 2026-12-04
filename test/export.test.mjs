import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../src/export.js'

const DAY = 24 * 60 * 60 * 1000

/** A throwaway export root. */
function makeOutDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spe-'))
}

/**
 * Boot the Host half over a throwaway directory.
 *
 * `attachments.readImage` is the only service this half really depends on, and
 * the tests steer it per attachment id: either the bytes to hand back, or the
 * error to throw.
 */
function boot({ outDir, retentionDays, events = [], readImage } = {}) {
  const routes = new Map()
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route.fetch)
          return () => routes.delete(route.path)
        },
      },
    },
    get(name) {
      if (name === 'sessionQuery') return { readSession: async () => ({ events }) }
      if (name === 'attachments') return { readImage }
      return undefined
    },
  }
  apply(ctx, { outDir, retentionDays })
  return routes
}

/** Write the ownership marker this plugin's prune requires. */
function markExport(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, '.session-path-export.json'), '{"version":1}\n')
}

/** One image block shaped exactly like the Session event stream's. */
function imageEvent(attachmentId, { name = 'shot.png', width = 10, height = 10, bytes = 100, mediaType = 'image/png' } = {}) {
  return {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'image',
            attachment: { attachmentId, name, width, height, bytes, mediaType },
          },
        ],
      },
    },
  }
}

/** Drive the one registered route. */
async function exportVia(routes, body) {
  const handler = routes.get('/api/session.export-file')
  assert.ok(handler !== undefined, 'the export route is registered')
  const response = await handler({
    json: async () => body,
    signal: undefined,
  })
  return { status: response.status, body: await response.json() }
}

/** Age one path so the retention window treats it as old. */
function makeOld(target, days = 4) {
  const when = new Date(Date.now() - days * DAY)
  fs.utimesSync(target, when, when)
}

test('prune: a stray file in the export root is left alone, however old it is', async () => {
  const outDir = makeOutDir()
  // 报告里的原样复现：导出根目录里躺着一份四天前的普通文本文件。
  const note = path.join(outDir, 'notes.txt')
  fs.writeFileSync(note, 'not an export')
  makeOld(note)

  boot({ outDir, retentionDays: 3 })
  // `apply` prunes without awaiting; give the microtask queue a turn.
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(fs.existsSync(note), true, 'the plugin must only delete what it wrote itself')
})

test('prune: an unrelated directory in the export root is left alone', async () => {
  const outDir = makeOutDir()
  const other = path.join(outDir, 'my-own-folder')
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(other, 'keep.txt'), 'mine')
  makeOld(other)

  boot({ outDir, retentionDays: 3 })
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(fs.existsSync(path.join(other, 'keep.txt')), true)
})

test('prune: an old export of ours is still swept away', async () => {
  const outDir = makeOutDir()
  const old = path.join(outDir, 'session-old')
  markExport(old)
  fs.mkdirSync(path.join(old, 'media'), { recursive: true })
  fs.writeFileSync(path.join(old, 'transcript.md'), '# gone')
  makeOld(old)

  boot({ outDir, retentionDays: 3 })
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(fs.existsSync(old), false, 'the retention promise still holds for real exports')
})

test('prune: an old directory with a transcript.md but no marker is left alone', async () => {
  const outDir = makeOutDir()
  // 报告里的原样复现：用户自己的笔记目录里恰好有一个 transcript.md。
  const notes = path.join(outDir, '我的会话笔记')
  fs.mkdirSync(notes, { recursive: true })
  fs.writeFileSync(path.join(notes, 'transcript.md'), 'my own notes')
  fs.writeFileSync(path.join(notes, '待办.txt'), 'not an export')
  makeOld(notes)

  boot({ outDir, retentionDays: 3 })
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(fs.existsSync(path.join(notes, '待办.txt')), true, 'only a marked export may be deleted')
  assert.equal(fs.existsSync(path.join(notes, 'transcript.md')), true)
})

test('prune: a fresh export of ours is kept', async () => {
  const outDir = makeOutDir()
  const fresh = path.join(outDir, 'session-fresh')
  markExport(fresh)
  fs.writeFileSync(path.join(fresh, 'transcript.md'), '# here')

  boot({ outDir, retentionDays: 3 })
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(fs.existsSync(path.join(fresh, 'transcript.md')), true)
})

test('prune: retentionDays <= 0 disables pruning entirely', async () => {
  const outDir = makeOutDir()
  const old = path.join(outDir, 'session-old')
  markExport(old)
  fs.writeFileSync(path.join(old, 'transcript.md'), '# gone')
  makeOld(old)

  boot({ outDir, retentionDays: 0 })
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(fs.existsSync(old), true)
})

test('images: two identical labels with a failed first attachment never share one file', async () => {
  const outDir = makeOutDir()
  const bytesOf = { 'att-good': Buffer.from('second image bytes') }
  const readImage = async (ref) => {
    const bytes = bytesOf[ref.attachmentId]
    if (bytes === undefined) throw new Error('attachment is gone')
    return { data: bytes }
  }
  // 两张同名、同尺寸、同字节数的图片：渲染出来的标签一模一样，
  // 只有出现顺序能区分它们。
  const events = [
    imageEvent('att-missing'),
    imageEvent('att-good'),
  ]
  const routes = boot({ outDir, retentionDays: 3, events, readImage })

  // 官方 Markdown 里两处标签逐字相同。
  const label = '[Image: shot.png (10×10, 100 bytes)]'
  const markdown = `第一张\n\n${label}\n\n第二张\n\n${label}\n`
  const result = await exportVia(routes, { sessionId: 'session-x', markdown })

  assert.equal(result.status, 200)
  assert.equal(result.body.media, 1, 'only the readable attachment was written')
  assert.equal(result.body.mediaFailures, 1, 'the failed one is reported, not hidden')

  const text = fs.readFileSync(path.join(outDir, 'session-x', 'transcript.md'), 'utf8')
  const links = [...text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/gu)].map((match) => match[1])
  assert.equal(links.length, 1, 'the failed occurrence must not become a link')
  assert.deepEqual(links, ['media/att-good.png'], 'the surviving link belongs to the second image')

  // 明说不许把两处都指到同一张图上：第一处保持纯文本，正文一个字都不丢。
  assert.match(text, /^第一张\n\n\[Image: shot\.png \(10×10, 100 bytes\)\]\n\n第二张/m)
})

test('images: a readable pair still links each occurrence in order', async () => {
  const outDir = makeOutDir()
  const bytesOf = {
    'att-a': Buffer.from('aaa'),
    'att-b': Buffer.from('bbb'),
  }
  const events = [imageEvent('att-a'), imageEvent('att-b')]
  const routes = boot({
    outDir,
    retentionDays: 3,
    events,
    readImage: async (ref) => ({ data: bytesOf[ref.attachmentId] }),
  })

  const label = '[Image: shot.png (10×10, 100 bytes)]'
  const result = await exportVia(routes, { sessionId: 'session-y', markdown: `${label}\n\n${label}\n` })
  assert.equal(result.body.media, 2)

  const text = fs.readFileSync(path.join(outDir, 'session-y', 'transcript.md'), 'utf8')
  assert.match(text, /!\[shot\.png\]\(media\/att-a\.png\)\n\n!\[shot\.png\]\(media\/att-b\.png\)/)
})

test('images: a missing attachment service never fails the export', async () => {
  const outDir = makeOutDir()
  const routes = boot({ outDir, retentionDays: 3, events: [imageEvent('att-a')], readImage: undefined })
  const result = await exportVia(routes, { sessionId: 'session-z', markdown: 'hello\n' })
  assert.equal(result.status, 200)
  assert.equal(result.body.media, 0)
  assert.equal(fs.readFileSync(path.join(outDir, 'session-z', 'transcript.md'), 'utf8'), 'hello\n')
})

test('route: an empty transcript or a missing Session id is refused', async () => {
  const outDir = makeOutDir()
  const routes = boot({ outDir, retentionDays: 3, events: [] })
  assert.equal((await exportVia(routes, { sessionId: '', markdown: 'x' })).status, 400)
  assert.equal((await exportVia(routes, { sessionId: 's', markdown: '' })).status, 400)
})

test('route: a session id of ".." cannot write outside the export root', async () => {
  const outDir = makeOutDir()
  const routes = boot({ outDir, retentionDays: 3, events: [] })
  const result = await exportVia(routes, { sessionId: '..', markdown: 'traversal\n' })
  assert.equal(result.status, 200)
  const resolved = path.resolve(result.body.path)
  assert.equal(path.dirname(resolved), path.resolve(outDir), 'the export directory is a direct child of the root')
  assert.equal(fs.existsSync(path.join(outDir, 'session', 'transcript.md')), true)
  assert.equal(fs.existsSync(path.join(path.dirname(outDir), 'transcript.md')), false)
})

test('route: two concurrent exports of one session never interleave their bytes', async () => {
  const outDir = makeOutDir()
  const readImage = async (ref) => {
    // Hold the route long enough that the old implementation's two writers
    // overlapped; the per-root lock must serialize them instead.
    await new Promise((resolve) => setTimeout(resolve, 5))
    return { data: Buffer.from(ref.attachmentId) }
  }
  const events = [imageEvent('att-a')]
  const routes = boot({ outDir, retentionDays: 3, events, readImage })
  const handler = routes.get('/api/session.export-file')
  const first = handler({ json: async () => ({ sessionId: 'session-race', markdown: 'A'.repeat(200000) + '\n' }), signal: undefined })
  const second = handler({ json: async () => ({ sessionId: 'session-race', markdown: 'B'.repeat(200000) + '\n' }), signal: undefined })
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.status, 200)
  assert.equal(two.status, 200)
  const text = fs.readFileSync(path.join(outDir, 'session-race', 'transcript.md'), 'utf8')
  assert.ok(text === 'A'.repeat(200000) + '\n' || text === 'B'.repeat(200000) + '\n', 'the transcript is exactly one whole body')
  assert.equal(text.includes('\u0000'), false)
  assert.deepEqual(fs.readdirSync(path.join(outDir, 'session-race')).filter((name) => name.endsWith('.tmp')), [])
})

test('route: an export directory that collides with a user directory gets a unique sibling', async () => {
  const outDir = makeOutDir()
  const mine = path.join(outDir, 'session-taken')
  fs.mkdirSync(mine, { recursive: true })
  fs.writeFileSync(path.join(mine, 'keep.txt'), 'mine')
  const routes = boot({ outDir, retentionDays: 3, events: [] })
  const result = await exportVia(routes, { sessionId: 'session-taken', markdown: 'new export\n' })
  assert.equal(result.status, 200)
  assert.notEqual(path.resolve(result.body.path), path.resolve(mine), 'the user directory is not taken over')
  assert.equal(fs.readFileSync(path.join(mine, 'keep.txt'), 'utf8'), 'mine')
  assert.equal(fs.readFileSync(path.join(result.body.path, 'transcript.md'), 'utf8'), 'new export\n')
})

test('images: a label quoted inline in prose keeps its text but still consumes its slot', async () => {
  const outDir = makeOutDir()
  const events = [imageEvent('att-a'), imageEvent('att-b')]
  const routes = boot({
    outDir,
    retentionDays: 3,
    events,
    readImage: async (ref) => ({ data: Buffer.from(ref.attachmentId) }),
  })
  const label = '[Image: shot.png (10×10, 100 bytes)]'
  const markdown = `正文里提到 ${label} 这一种写法\n\n${label}\n`
  await exportVia(routes, { sessionId: 'session-inline', markdown })
  const text = fs.readFileSync(path.join(outDir, 'session-inline', 'transcript.md'), 'utf8')
  assert.match(text, /^正文里提到 \[Image: shot\.png \(10×10, 100 bytes\)\] 这一种写法\n\n!\[shot\.png\]\(media\/att-b\.png\)\n$/u)
})

test('images: a label inside a code fence stays text but still consumes its slot', async () => {
  const outDir = makeOutDir()
  const events = [imageEvent('att-a'), imageEvent('att-b')]
  const routes = boot({
    outDir,
    retentionDays: 3,
    events,
    readImage: async (ref) => ({ data: Buffer.from(ref.attachmentId) }),
  })
  const label = '[Image: shot.png (10×10, 100 bytes)]'
  const markdown = `\`\`\`text\n${label}\n\`\`\`\n\n${label}\n`
  await exportVia(routes, { sessionId: 'session-fence', markdown })
  const text = fs.readFileSync(path.join(outDir, 'session-fence', 'transcript.md'), 'utf8')
  assert.match(text, /^```text\n\[Image: shot\.png \(10×10, 100 bytes\)\]\n```\n\n!\[shot\.png\]\(media\/att-b\.png\)\n$/u)
})

test('export: the output directory carries the ownership marker', async () => {
  const outDir = makeOutDir()
  const routes = boot({ outDir, retentionDays: 3, events: [] })
  const result = await exportVia(routes, { sessionId: 'session-marker', markdown: 'hello\n' })
  assert.equal(result.status, 200)
  const marker = JSON.parse(fs.readFileSync(path.join(result.body.path, '.session-path-export.json'), 'utf8'))
  assert.equal(marker.sessionId, 'session-marker')
})