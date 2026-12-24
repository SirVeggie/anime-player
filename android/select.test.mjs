import test from 'node:test'
import assert from 'node:assert/strict'
import { unify, mergeCopies, streamSource, withCache } from './ui/unify.ts'
import { remaining, currentIndex } from './ui/select.ts'
import { sortSeries, continueWith, SORTS } from './ui/sort.ts'

const series = (edit = {}) => Array.from({length:12}, (_, i) => ({id:String(i+1), watched:i < 5, position:0, updated:0, ...edit[i+1]}))
const ids = list => list.map(e => Number(e.id))

test('remaining ignores earlier gaps and starts at the current episode', () => {
  const list = series({2:{watched:false}, 6:{position:300}, 9:{watched:true}})
  const missing = e => e.id !== '7'
  assert.deepEqual(ids(remaining(list,false).filter(missing)),[6,8,9,10,11,12])
  assert.deepEqual(ids(remaining(list,true).filter(missing)),[6,8,10,11,12])
})
test('the last played episode on this device wins, including rewatches', () => {
  assert.deepEqual(ids(remaining(series({3:{watched:false,position:90,updated:5}, 6:{updated:2}}),true)),[3,6,7,8,9,10,11,12])
  assert.equal(currentIndex(series({5:{updated:9}})),5)
  assert.equal(currentIndex(series({1:{updated:9}})),5)
})
test('starts at the first episode of an untouched or finished series', () => {
  assert.equal(ids(remaining(series().map(e => ({...e,watched:false})),false)).length,12)
  assert.deepEqual(ids(remaining(series().map(e => ({...e,watched:true})),false)).length,12)
  assert.deepEqual(remaining([],false),[])
})

const file = (n, extra) => ({id:n+'-f', episodeId:'lib:1#'+n, seriesId:'lib:1', series:'Sousou no Frieren', name:`Frieren - ${n}.mkv`, number:n, size:1, duration:1440, ...extra})
const local = (id, extra) => ({id, series:'Frieren', title:'Episode 1', folder:'sd', position:0, duration:0, updated:0, available:true, ...extra})

test('local copies, the PC catalog and drives become one episode', () => {
  const eps = unify([local('a',{pcId:'1-f',pcSeries:'Sousou no Frieren'}), local('b',{key:'lib:1#1',folder:'usb',series:'Sousou no Frieren',available:false}), local('extra',{title:'Extra'})],
    [file(1),file(2,{watched:true})], [{series:'Sousou no Frieren',category:'Ongoing',offset:0}])
  assert.ok(eps.every(e => e.series === 'Sousou no Frieren'))
  const rows = mergeCopies(eps)
  assert.deepEqual(rows.map(e => e.id),['a','extra','remote-2-f'])
  assert.equal(rows[0].copies.length,2)
  assert.equal(rows[0].localSeries,'Frieren')
  assert.equal(rows[2].available,false)
  assert.equal(rows[2].position,1440)
})
test('seasons whose files share a parsed name follow their own PC series', () => {
  const eps = unify([local('a',{pcId:'1-f',pcSeries:'Frieren'}), local('b',{pcId:'9-f',pcSeries:'Frieren S2'})],
    [file(1,{series:'Frieren'}),file(9,{series:'Frieren S2',episodeId:'lib:2#9'}),file(10,{series:'Frieren S2',episodeId:'lib:2#10'})], [])
  assert.deepEqual(eps.map(e => e.series),['Frieren','Frieren S2','Frieren S2'])
})
test('the device that played last decides where to continue', () => {
  const resume = (ep, f) => { const [row] = mergeCopies(unify([local('a',{pcId:'1-f',...ep})],[file(1,f)],[])); return [row.position,row.start] }
  assert.deepEqual(resume({position:100,updated:5},{position:700,played:9}),[700,700])
  assert.deepEqual(resume({position:100,updated:9},{position:700,played:5}),[100,undefined])
  assert.deepEqual(resume({},{position:700}),[700,700])
  assert.deepEqual(resume({position:100,updated:5},{}),[100,undefined])
})
test('two files with one number in the same folder stay separate', () => {
  assert.equal(mergeCopies([local('a',{key:'k'}),local('b',{key:'k'}),local('c',{key:'k',folder:'usb'})]).length,2)
})
test('the library sorts like the desktop grid', () => {
  const show = (title, episodes, watched, updated, added) => ({title, episodes:Array(episodes), watched, updated, added})
  const list = [show('b',12,12,9,1), show('A',3,1,5,0), show('c',24,2,0,3), show('D',12,6,0,2)]
  const sorted = Object.fromEntries(SORTS.map(([sort]) => [sort, sortSeries(list,sort).map(s => s.title).join('')]))
  assert.deepEqual(sorted,{title:'AbcD', recent:'cDbA', watched:'bAcD', episodes:'cbDA', remaining:'cDAb', progress:'DAcb'})
})
test('continue watching has one episode per series, the last played', () => {
  // Each episode as [when it played, position, watched].
  const show = (...list) => {
    const episodes = list.map(([updated, position = 0, watched = false], i) => ({id:String(i+1), updated, position, watched}))
    return {episodes, next:episodes[currentIndex(episodes)], updated:Math.max(...episodes.map(e => e.updated))}
  }
  const pick = (list, matches = () => true) => continueWith(list, matches, e => e.position > 0 && !e.watched, e => e.watched).map(f => f.ep.id + '@' + f.at)
  assert.deepEqual(pick([show([3,90],[8,90],[5,90]), show([0],[0]), show([9,90],[1,90])]),['1@9','2@8'])
  // Finished one and stopped there: the next one, also when an older one was left halfway.
  assert.deepEqual(pick([show([4,0,true],[7,0,true],[0]), show([2,90],[6,0,true],[0])]),['3@7','3@6'])
  // Nothing follows, or it is filtered out.
  assert.deepEqual(pick([show([4,0,true],[7,0,true])]),[])
  assert.deepEqual(pick([show([2,90],[7,0,true])]),['1@2'])
  assert.deepEqual(pick([show([0],[7,0,true])]),[])
  assert.deepEqual(pick([show([7,0,true],[0])], e => e.id !== '2'),[])
})
test('the title of the PC is shown, and dropped with its setting', () => {
  const local = {id:'pc-1', pcId:'1', series:'Raw', displayTitle:'Old', title:'', position:0, duration:0, updated:0}
  const shown = details => unify([local],[],details)[0].displayTitle
  assert.equal(shown([]),'Old')
  assert.equal(shown([{series:'Raw'}]),undefined)
  assert.equal(shown([{series:'Raw',displayTitle:'New'}]),'New')
})
test('stream only when online and no connected copy can play', () => {
  const [pc] = unify([], [file(1, {position:220, played:4})], [])
  assert.equal(streamSource(pc, true), '1-f')
  assert.equal(pc.start, 220)
  assert.equal(streamSource(pc, false), undefined)
  const [copy] = unify([local('a',{pcId:'1-f'})], [file(1)], [])
  assert.equal(streamSource(copy,true), undefined)
  assert.equal(streamSource({...copy,available:false},true), '1-f')
})
test('stream progress survives refreshed catalog and an offline reset', () => {
  const remote = file(1, {position:700, played:4})
  const resume = position => unify([], [remote], [], {'lib:1#1':{position, duration:1440, changedAt:5}})[0]
  assert.equal(resume(120).position,120)
  assert.equal(resume(0).updated,0)
  assert.equal(resume(0).position,0)
})
test('cached video plays offline, partial caches never masquerade as complete or permanent', () => {
  const view = (cached, complete = []) => unify([], withCache([file(1, {size:500})], {cached,complete,quality:480}), [])[0]
  assert.equal(streamSource(view({'1-f.0':300}),false),undefined)
  const full = view({'1-f.0':500})
  assert.equal(full.remote.quality,0)
  assert.equal(full.available,false)
  assert.equal(streamSource(full,false),'1-f')
  const reduced = view({'1-f.480':10},['1-f.480'])
  assert.equal(reduced.remote.quality,480)
  assert.equal(streamSource(reduced,false),'1-f')
})
test('a picked category wins over the PC catalog, and synced watched marks count', () => {
  const f = {id:'1-f', episodeId:'lib:1#1', series:'Show', number:1, name:'1.mkv', size:1}
  const [ep] = unify([], [f], [{series:'Show', category:'Ongoing'}], {'lib:1#1':{position:0, duration:0, watched:true, changedAt:7}}, {Show:'Later'})
  assert.equal(ep.category,'Later')
  assert.equal(ep.watched,true)
  assert.equal(ep.updated,7)
  assert.equal(unify([], [f], [{series:'Show', category:'Ongoing'}])[0].category,'Ongoing')
})
