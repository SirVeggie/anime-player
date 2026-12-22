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
  db.exec(`CREATE TABLE episode_op_ed_segments(episode_id INTEGER,kind TEXT,status TEXT,start_sec REAL,end_sec REAL);
    INSERT INTO episode_op_ed_segments VALUES(1,'op','matched',10,99),(1,'ed','pending',1200,1290);
    CREATE TABLE root_folders(id INTEGER,path TEXT);
    CREATE TABLE categories(id INTEGER,name TEXT,sort_order INTEGER);
    INSERT INTO categories VALUES(1,'Completed',1),(2,'Ongoing',0);
    CREATE TABLE anime(id INTEGER,title TEXT,pending_delete INTEGER,category_id INTEGER,
      anilist_cover_path TEXT, custom_thumbnail_path TEXT, tracker_offset INTEGER, anilist_id INTEGER);
    CREATE TABLE episodes(id INTEGER,path TEXT,anime_id INTEGER,root_folder_id INTEGER,
      file_name TEXT,episode_number INTEGER,missing INTEGER,pending_delete INTEGER,watched INTEGER,position_seconds REAL,duration_seconds REAL,last_watched_at TEXT);
    INSERT INTO anime VALUES(1,'Show',0,2,'anilist-covers/1.png',NULL,48,77);`)
  db.prepare('INSERT INTO root_folders VALUES(1,?)').run(root)
  const add = db.prepare("INSERT INTO episodes VALUES(?,?,1,1,'file',49,?,?,0,82,1440,'2026-05-02 00:25:07')")
  add.run(1,source,0,0)
  add.run(2,outside,0,0)
  add.run(3,join(root,'link.mkv'),0,0)
  add.run(4,source,1,0)
  add.run(5,source,0,1)
  db.close()
  mkdirSync(join(dir,'anilist-covers'))
  const cover = Buffer.from('89504e470d0a1a0a','hex')
  writeFileSync(join(dir,'anilist-covers/1.png'),cover)
  const allow = []
  let finish, starts = 0
  const trashed = []
  const managers = []
  const server = createServer(libraryHandler(database,allow,async (_,id) => {
    assert.equal(id,1)
    starts++
    await new Promise(resolve => {finish = resolve})
  },managers,path=>trashed.push(path)))
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(() => server.close())
  const get = (path,options) => fetch('http://127.0.0.1:'+server.address().port+'/pc/'+path,options)
  assert.equal((await get('library')).status,403)
  allow.push('127.0.0.1')
  const browse = await (await get('browse')).json()
  assert.deepEqual(browse.categories,['Ongoing','Completed'])
  assert.equal(browse.files[0].number - browse.series[0].offset,1)
  assert.equal(browse.files[0].position,82)
  assert.equal(browse.series[0].category,'Ongoing')
  assert.ok(!JSON.stringify(browse).includes(dir))
  assert.deepEqual(browse.files[0].segments,[{kind:'op',start:10,end:99}])
  assert.match(browse.series[0].id,/^[0-9a-f-]{36}:1$/)
  assert.equal(browse.series[0].anilist,77)
  assert.equal(browse.files[0].seriesId,browse.series[0].id)
  assert.equal(browse.files[0].duration,1440)
  assert.equal(browse.files[0].played,Date.UTC(2026,4,2,0,25,7))
  assert.equal(browse.files[0].episodeId,browse.series[0].id+'#49')
  assert.equal((await (await get('browse')).json()).series[0].id,browse.series[0].id)
  const job = 'op-ed/' + browse.files[0].id
  const post = {method:'POST',headers:{'X-Anime-Action':'detect'}}
  assert.equal((await get(job,{method:'POST'})).status,403)
  assert.equal((await (await get(job)).json()).state,'idle')
  allow.pop()
  assert.equal((await get(job,post)).status,403)
  allow.push('127.0.0.1')
  assert.equal((await get(job,post)).status,403)
  managers.push('127.0.0.1')
  for(let i=0;i<2;i++) assert.equal((await (await get(job,post)).json()).state,'running')
  assert.equal(starts,1)
  finish()
  assert.equal((await (await get(job)).json()).state,'done')
  const poster = 'poster/' + browse.series[0].poster
  const image = await get(poster)
  assert.equal(image.headers.get('content-type'),'image/png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),cover)
  assert.equal((await get('poster/' + '0'.repeat(64))).status,404)
  allow.pop()
  assert.equal((await get(poster)).status,403)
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
  const removal = 'removal/' + results[0].id
  assert.equal((await get(removal)).status,409) // out-of-root files
  const setup = new DatabaseSync(database)
  setup.exec('DELETE FROM episodes WHERE id != 1')
  setup.close()
  const review = await (await get(removal)).json()
  assert.equal(review.count,1)
  const confirm = {method:'POST',headers:{'X-Anime-Action':'trash','X-Confirm-Series':review.token}}
  assert.equal((await get(removal,{method:'POST',headers:{'X-Anime-Action':'trash'}})).status,409)
  managers.pop()
  assert.equal((await get(removal,confirm)).status,403)
  managers.push('127.0.0.1')
  writeFileSync(source,'replacement')
  assert.equal((await get(removal,confirm)).status,409)
  assert.deepEqual(trashed,[])
  const next = 'removal/' + (await (await get('library')).json())[0].id
  confirm.headers['X-Confirm-Series'] = (await (await get(next)).json()).token
  assert.deepEqual(await (await get(next,confirm)).json(),{moved:1,count:1})
  assert.deepEqual(trashed,[source])
  assert.deepEqual(await (await get('library')).json(),[])
  assert.equal((await get(path+'0')).status,409)
})
