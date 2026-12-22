import test from 'node:test'
import assert from 'node:assert/strict'
import { unify, mergeCopies } from './ui/unify.ts'
import { remaining, currentIndex } from './ui/select.ts'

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
