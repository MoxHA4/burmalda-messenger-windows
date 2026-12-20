import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readFileSync} from 'node:fs'
async function load(file) {
  const {outputFiles} = await build({entryPoints:['src/lib/'+file+'.ts'], bundle:true, write:false, platform:'node', format:'esm'})
  return import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
}
test('group participants can answer or leave locally, separate from end for all',()=>{
  const view = readFileSync('src/CallPanel.tsx','utf8')
  for(const s of ['call.can_accept','calls.leave()', 'Завершить звонок для всех','Громкость голоса']) assert.ok(view.includes(s),s)
})
test('per-account listener preferences apply to the same person after rejoining',async()=>{
  const v=await load('callVolume'), saved=new Map()
  globalThis.localStorage={getItem:k=>saved.get(k),setItem:(k,x)=>saved.set(k,x)}
  const a='54cb9e60-1122-4354-abcd-000000000001', b='54cb9e60-1122-4354-abcd-000000000002'
  v.saveVolumes(a,v.withVolume({},b,.35))
  assert.equal(v.volumeFor(v.loadVolumes(a), b),.35)
  assert.equal(v.volumeFor(v.loadVolumes(b), b),1)
  assert.equal(v.volumeFor(v.toggleVolume(v.loadVolumes(a),b),b),0)
})
test('live share change applies to the existing track and RTP sender, fails after stop',async()=>{
  const {applyShareProfile}=await load('screenshareApply')
  let args, enc
  const input={track:{readyState:'live',applyConstraints:async c=>{args=c},getSettings:()=>({width:1920,height:1080,frameRate:30})},sender:{getParameters:()=>({encodings:[{}]}),setParameters:async p=>{enc=p.encodings[0]}},previous:{quality:'1080p',fps:30},profile:{quality:'720p',fps:15},active:()=>true}
  await applyShareProfile(input)
  assert.equal(args.height.max,720);assert.equal(enc.maxFramerate,15);assert.equal(enc.scaleResolutionDownBy,1.5)
  await assert.rejects(applyShareProfile({...input,active:()=>false}),{code:'aborted'})
})
