import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { libraryHandler } from './pc-library.mjs'

test('private catalog, chunk integrity, resume and stale files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anime-pc-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const root = join(dir, 'videos')
  mkdirSync(root)
  const source = join(root, 'episode.mkv')
  const outside = join(dir, 'outside.mkv')
  const data = Buffer.alloc(8*1024*1024+15, 42)
  writeFileSync(source, data)
  writeFileSync(outside, 'secret')
  symlinkSync(outside, join(root,'link.mkv'))
  const database = join(dir, 'test.db')
  const db = new DatabaseSync(database)
  db.exec(`CREATE TABLE root_folders(id INTEGER,path TEXT);
    CREATE TABLE anime(id INTEGER,title TEXT,pending_delete INTEGER);
    CREATE TABLE episodes(id INTEGER,path TEXT,anime_id INTEGER,root_folder_id INTEGER,
      file_name TEXT,episode_number INTEGER,missing INTEGER,pending_delete INTEGER);
    INSERT INTO anime VALUES(1,'Show',0);`)
  db.prepare('INSERT INTO root_folders VALUES(1,?)').run(root)
  const add = db.prepare("INSERT INTO episodes VALUES(?,?,1,1,'file',1,?,?)")
  add.run(1,source,0,0)
  add.run(2,outside,0,0)
  add.run(3,join(root,'link.mkv'),0,0)
  add.run(4,source,1,0)
  add.run(5,source,0,1)
  db.close()
  const allow = []
  const server = createServer(libraryHandler(database,allow))
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(() => server.close())
  const get = path => fetch('http://127.0.0.1:'+server.address().port+'/pc/'+path)
  assert.equal((await get('library')).status,403)
  allow.push('127.0.0.1')
  const results = await (await get('library')).json()
  assert.equal(results.length,1)
  assert.ok(!JSON.stringify(results).includes(dir))
  const path = 'episode/'+results[0].id+'/'
  const parts = []
  for (const offset of [0,8*1024*1024]) {
    const response = await get(path+offset)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(response.headers.get('x-chunk-sha256'),createHash('sha256').update(bytes).digest('hex'))
    parts.push(bytes)
  }
  assert.deepEqual(Buffer.concat(parts),data)
  assert.equal((await get(path+data.length)).status,409)
  assert.equal((await get(path+'-1')).status,404)
  writeFileSync(source,'replacement')
  assert.equal((await get(path+'0')).status,409)
})
