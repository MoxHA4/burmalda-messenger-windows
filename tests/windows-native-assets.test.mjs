import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import * as policy from '../scripts/windows-assets.mjs'

test('installer has exactly one fixed external Windows audio helper, checked before and after staging',()=>{
  assert.equal(policy.audioResource,'resources/burmalda-audio.exe')
  const build=readFileSync(new URL('../scripts/build-windows.mjs',import.meta.url),'utf8')
  const verify=readFileSync(new URL('../scripts/verify-windows-release.mjs',import.meta.url),'utf8')
  for(const name of ['audioSource','audioStaged']) assert.ok(build.includes(`assertHash(${name}, audioSha256`))
  assert.ok(verify.includes('fileSha256(path.join(STAGE, audioResource)) === audioSha256'))
  assert.ok(verify.includes('expectedStage = [') && verify.includes("'resources/app.asar', audioResource]"))
})
