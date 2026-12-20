import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import api from '../electron/windows-audio.cjs'
const A = { pid: 72, serial:'1001', appKey:'a'.repeat(64), app:'film.exe' }
const B = { pid: 73, serial:'1002', appKey:'b'.repeat(64), app:'sound.exe' }
const one = {liveAll:false, liveApp:A.appKey, sources:[A]}
const all = {liveAll:true, sources:[]}
function fixture(rows=[A,B]) {
  const state={rows, frames:[], ended:[], jobs:[], events:new Map(), virtualMs:0}
  const backend=api.createWindowsAudio?.({
    ready:()=>true, discover:async()=>state.rows,
    launch:row=>{
      const p=Object.assign(new EventEmitter(),{row,stdout:new EventEmitter(),killed:false,kill(){this.killed=true}})
      state.jobs.push(p)
      queueMicrotask(()=>{p.stdout.emit('data',Buffer.from('BM'));p.stdout.emit('data',Buffer.from(state.bad?'XX':'A1'))})
      return p
    },
    every:(f,ms)=>{ state.events.set(ms,f); return ms }, cancel:id=>state.events.delete(id),
    now:()=>state.virtualMs,
  }) ?? api.windowsAudioBackend
  state.backend=backend
  state.capture=backend.createCapture({ownPids:()=>[777],onChunk:(frame,seq)=>state.frames.push([frame,seq]),onEnded:r=>state.ended.push(r)})
  state.tick=()=>{ state.virtualMs+=20; state.events.get(20)?.() }
  state.refresh=()=>state.events.get(500)?.()
  return state
}
test('only verified, non-own playback is listed; no capture before start', async()=>{
 const s=fixture([A,B,{...A,pid:777}]); const listing=await s.capture.list()
 assert.equal(listing.available,true); assert.deepEqual(listing.streams,[A,B]);assert.equal(s.jobs.length,0)
 s.rows=[{...A,serial:123}];assert.equal((await s.capture.list()).available,false)
 s.rows=[A,{...A,appKey:B.appKey}];assert.equal((await s.capture.list()).available,false)
})

function feed(job,n) {
 const b=Buffer.alloc(3840);b.writeInt16LE(n);b.writeInt16LE(-n,2)
 job.stdout.emit('data',b.subarray(0,3)); job.stdout.emit('data',b.subarray(3))
}
test('single: verify initial process lifetime, assemble split frames, reject late output',async()=>{
 const s=fixture();const meta=await s.capture.start(one)
 assert.equal(meta.frameBytes,3840);assert.deepEqual(s.jobs.map(x=>x.row),[A])
 feed(s.jobs[0],1100);s.tick();assert.equal(s.frames[0][0].readInt16LE(0),1100);assert.equal(s.frames[0][0].readInt16LE(2),-1100)
 await s.capture.stop();feed(s.jobs[0],2000);s.tick();assert.equal(s.frames.length,1);assert.equal(s.jobs[0].killed,true)
 const stale=fixture([{...A,serial:'1004'}]);await assert.rejects(stale.capture.start(one),{code:'selection-expired'});assert.equal(stale.jobs.length,0)
 const broken=fixture();broken.bad=true;await assert.rejects(broken.capture.start(one),{code:'invalid-stream'});assert.equal(broken.frames.length,0);assert.equal(broken.jobs[0].killed,true)
})

test('all: silent start, late sources, saturating sum, return to silence, no own audio',async()=>{
 const s=fixture([]);await s.capture.start(all);s.tick();assert.equal(s.frames[0][0].readInt16LE(0),0)
 s.rows=[A,B,{...A,pid:777}];await s.refresh();assert.equal(s.jobs.length,2)
 feed(s.jobs[0],25000);feed(s.jobs[1],20000);s.tick();const mixed=s.frames.at(-1)[0]
 assert.equal(mixed.readInt16LE(0),32767);assert.equal(mixed.readInt16LE(2),-32768)
 s.rows=[];await s.refresh();s.tick();assert.ok(s.jobs.every(j=>j.killed));assert.equal(s.frames.at(-1)[0].readInt16LE(0),0)
 s.rows=[B];await s.refresh();assert.equal(s.jobs.at(-1).row.pid,B.pid);await s.capture.stop()
})
test('single: follow same app, not filename; losing a process does not substitute other apps',async()=>{
 const s=fixture();await s.capture.start(one);const second={...A,pid:74,serial:'1044'}
 s.rows=[A,{...B,app:A.app},second];await s.refresh();assert.deepEqual(s.jobs.map(j=>j.row.pid),[A.pid,74]);
 s.jobs[0].emit('exit',0);feed(s.jobs[1],2200);s.tick();assert.equal(s.frames[0][0].readInt16LE(0),2200)
 s.rows=[B,second];await s.refresh();assert.equal(s.jobs.length,2);s.rows=null;await s.refresh();assert.deepEqual(s.ended,['discovery-failed']);assert.ok(s.jobs[1].killed)
})
test('no reactivation after stop interrupts discovery',async()=>{
 const s=fixture([]);await s.capture.start(all);let done;s.rows=new Promise(resolve=>{done=resolve});const pending=s.refresh();await s.capture.stop();done([A]);await pending;assert.equal(s.jobs.length,0);assert.equal(s.events.size,0)
})

import {createRequire} from 'node:module'
const {createShareRuntime}=createRequire(import.meta.url)('../electron/share-runtime.cjs')
test('source-bound share policy: display grants all eligible apps dynamically, never via a renderer selector',async()=>{
 const s=fixture();const sent=[]
 const window={isDestroyed:()=>false,isVisible:()=>true,webContents:{id:5,isDestroyed:()=>false,send:(...event)=>sent.push(event)}}
 const rt=createShareRuntime({window, rendererOrigin:'app://burmalda',getCall:async()=>({state:'active',self_state:'joined'}),audioBackend:s.backend,sourceProvider:async()=>[{id:'screen:0:0',name:'Screen',thumbnail:null}]})
 const frame={parent:null,url:'app://burmalda/index.html',origin:'app://burmalda'}
 assert.ok(await rt.begin('11111111-1111-4111-8111-111111111111',frame));const src=await rt.listSources(frame)
 const list=await rt.listAudio();assert.equal(list.sourceBound,true);assert.equal(list.bindable,false);assert.deepEqual(list.streams,[]);assert.equal('allToken' in list,false)
 assert.equal((await rt.startAudio({mode:'source',tokens:[]})).ok,false)
 assert.ok(rt.selectSource(src.sources[0].token));assert.ok(await rt.handleDisplayRequest({frame,securityOrigin:frame.origin,userGesture:true,videoRequested:true,audioRequested:false}))
 assert.equal((await rt.startAudio({mode:'single',tokens:['app']})).ok,false);assert.equal((await rt.startAudio({mode:'all',tokens:['all']})).ok,false);assert.equal(s.jobs.length,0)
 assert.equal((await rt.startAudio({mode:'source',tokens:[]})).ok,true);assert.equal(s.jobs.length,2);feed(s.jobs[0],1729);s.tick()
 const chunks=()=>sent.filter(([event])=>event==='share:audio-chunk');assert.equal(chunks().length,1);assert.equal(chunks()[0][1].pcm.length,3840)
 await rt.stopAudio();assert.ok(rt.status().videoStarted);feed(s.jobs[0],99);s.tick();assert.equal(chunks().length,1);await rt.stop()
})
