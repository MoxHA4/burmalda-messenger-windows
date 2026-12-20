import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import * as policy from '../scripts/windows-assets.mjs'

test('Windows renderer is pinned and Linux assets outside the patch stay pinned',()=>{
  const html=readFileSync(new URL('../dist/index.html',import.meta.url),'utf8')
  assert.equal(typeof policy.windowsAssetHash,'function')
  for(const name of ['dist/index.html', ...Array.from(html.matchAll(/(?:src|href)="\.\/(assets\/[^"/]+)"/g), m=>'dist/'+m[1])]){
    const expected=policy.windowsAssetHash(name)
    assert.match(expected,/^[0-9a-f]{64}$/)
    assert.equal(createHash('sha256').update(readFileSync(new URL('../'+name,import.meta.url))).digest('hex'),expected)
  }
  assert.equal(policy.windowsAssetHash('dist/unknown.js'),undefined)
})
