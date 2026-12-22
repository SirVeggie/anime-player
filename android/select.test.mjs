import test from 'node:test'
import assert from 'node:assert/strict'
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
test('starts at the first episode of an untouched series and the last of a finished one', () => {
  assert.equal(ids(remaining(series().map(e => ({...e,watched:false})),false)).length,12)
  assert.deepEqual(ids(remaining(series().map(e => ({...e,watched:true})),false)),[12])
  assert.deepEqual(remaining([],false),[])
})
