import test from 'node:test'
import assert from 'node:assert/strict'
import policy from '../electron/api-policy.cjs'
const u = '54cb9e60-1122-4354-abcd-000000000001'
const file = `/api/conversations/${u}/attachments/${u}`
const avatar = `/api/groups/${u}/avatar`
const examples = [
  [file, 'GET PUT'], [avatar, 'GET PUT DELETE'], ['/api/profile/avatar', 'PUT DELETE'],
  [`/api/users/${u}/avatar`, 'GET'], ['/api/profile','PATCH'], ['/api/blocks','GET'],
  [`/api/blocks/${u}`,'PUT DELETE'], [`/api/contacts/${u}`, 'PUT DELETE'], ['/api/inbox','GET'],
  [`/api/groups/${u}/messages`, 'GET POST'], [`/api/groups/${u}/members/${u}`, 'DELETE'],
  [`/api/groups/invitations/${u}/accept`, 'POST'], [`/api/calls/${u}/share/claim`,'POST'],
  [`/api/conversations/${u}/read`,'POST'], ['/api/auth/logout','POST'], ['/api/auth/me','GET'],
  ['/api/livekit/webhook',''], ['/api/admin',''], [file+'/x',''], [file.replace(u,'-'.repeat(36)), ''],
  ['/api/groups/invitations/all/decline',''], ['/api/group',''], ['/api/auth/verify',''],
]
test('method and path must both match', () => {
  for (const [path, methods] of examples) for (const method of ['GET','PUT','PATCH','DELETE','POST','OPTIONS']) {
    assert.equal(policy.apiAllowed(method,path), methods.split(' ').includes(method), method+' '+path)
  }
})
test('opaque uploads and raster avatars have separate limits', async () => {
  const read = (url, type, len, method='PUT') => policy.apiUpload(new Request('app://burmalda'+url,{method,headers:{'content-type':type},body:new Uint8Array(len)}),url)
  const bytes = 1024*1024+16
  assert.equal((await read(file,'application/octet-stream',bytes)).body.length, bytes)
  assert.equal((await read(file,'application/octet-stream',bytes+1)).status,413)
  assert.equal((await read(avatar,'image/svg+xml',2)).status,415)
  assert.equal((await read(avatar,'image/jpeg',150000)).type,'image/jpeg')
  assert.equal((await read('/api/profile','application/json',65537,'PATCH')).status,413)
  assert.equal((await read('/api/blocks/'+u,'text/plain',1)).status,413)
})
