import {install,verify,rollback} from './desktop.mjs'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,appendFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

function fixture(t){
 const tmp=mkdtempSync(join(tmpdir(),'dsh-test-安装-'))
 t.after(()=>rmSync(tmp,{recursive:true,force:true}))
 const profile=join(tmp,'profiles','desktop')
 mkdirSync(profile,{recursive:true})
 const files={'package.json':JSON.stringify({name:'dsh-profile-desktop',dependencies:{other:'1.0'},dsh:{profile:{bundles:['other']}}}),
  'pnpm-lock.yaml':"lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      other:\n        specifier: '1.0'\n        version: '1.0'\n",
  'cordis.patch.yml':'# Keep existing config\n[]','cordis.yml':'[]','pnpm-workspace.yaml':'packages: [.]'}
 for(const [k,v] of Object.entries(files))writeFileSync(join(profile,k),v)
 return {opts:{profile,source:fileURLToPath(new URL('../',import.meta.url)),base:join(tmp,'backup')},check(){
  for(const [k,v] of Object.entries(files))assert.equal(readFileSync(join(profile,k),'utf8'),v)
  assert.equal(existsSync(join(profile,'node_modules','@local','neuro-memory')),false)
 }}
}
test('preserves existing bundle, verifies junction, idempotent and exact rollback',t=>{
 const {opts,check}=fixture(t)
 const release=install(opts,()=>{})
 assert.equal(verify(opts),join(release,'plugin'))
 assert.equal(install(opts,()=>{}),release)
 assert.deepEqual(JSON.parse(readFileSync(join(opts.profile,'package.json'))).dsh.profile.bundles,['other','@local/neuro-memory'])
 rollback(release,opts)
 check()
})
test('composition failure restores old profile',t=>{
 const {opts,check}=fixture(t)
 assert.throws(()=>install(opts,()=>{throw Error('invalid tree')}),/invalid tree/)
 check()
})
test('rollback does not overwrite later user edits',t=>{
 const {opts}=fixture(t)
 const release=install(opts,()=>{})
 appendFileSync(join(opts.profile,'package.json'),' ')
 assert.throws(()=>rollback(release,opts),/Profile changed/)
 verify(opts)
})
