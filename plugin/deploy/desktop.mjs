import fs from 'node:fs'
import {resolve,join,relative,dirname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'
import {homedir,tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'

const name='@local/neuro-memory'
const read=p=>fs.readFileSync(p,'utf8')
const sha=buf=>createHash('sha256').update(buf).digest('hex')
const hash=p=>sha(fs.readFileSync(p))
const slash=p=>p.replaceAll('\\','/')
const assets=['index.js','client.js','package.json','cordis.patch.yml','icon.svg','locale/en.json','locale/zh.json']
const defaults=()=>({
 profile:resolve(process.env.DSH_HOME||join(homedir(),'.dsh'),'profiles','desktop'),
 source:resolve(dirname(fileURLToPath(import.meta.url)),'..'),
 base:resolve(process.env.LOCALAPPDATA,'AgentNeuroCodex','desktop-bundles')
})
function replace(path,data,previous){
 const tmp=path+'.'+randomUUID()+'.tmp'
 fs.writeFileSync(tmp,data,{flag:'wx',flush:true})
 try{
  if(hash(path)!==previous)throw Error('Concurrent edit: '+path)
  fs.renameSync(tmp,path)
 }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
}
function assertTarget(p){
 const pkg=JSON.parse(read(join(p,'package.json')))
 assert.equal(pkg.name,name)
 assert.equal(pkg.dsh.bundle.patch,'./cordis.patch.yml')
 assert.equal(pkg.exports['./client'],'./client.js')
 assert.match(read(join(p,'client.js')),/sidebar\.panellist/)
 assert.match(read(join(p,'index.js')),/neuro-memory\/snapshot/)
}
export function verify({profile}){
 const pkg=JSON.parse(read(join(profile,'package.json')))
 const dep=pkg.dependencies[name]
 assert.ok(dep?.startsWith('link:'))
 assert.equal(pkg.dsh.profile.bundles.filter(v=>v===name).length,1)
 const link=join(profile,'node_modules',name)
 assert.equal(fs.realpathSync(link),fs.realpathSync(dep.slice(5)))
 assertTarget(link)
 assert.ok(read(join(profile,'pnpm-lock.yaml')).includes("      '"+name+"':"))
 return fs.realpathSync(link)
}
export function verifyDesktop({profile}){
 const root=process.env.DSH_INSTALL||join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness')
 const exe=join(root,'DeepSeek Harness.exe')
 const cli=join(root,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
 // The desktop profile is owned by Electron. Compose only a disposable
 // copy, without booting the desktop or running any installed bundles.
 const home=fs.mkdtempSync(join(tmpdir(),'neuro-compose-'))
 const copy=join(home,'profiles','neuro-check'),modules=join(copy,'node_modules')
 try{
  fs.mkdirSync(copy,{recursive:true})
  for(const file of ['package.json','cordis.yml','cordis.patch.yml'])
   fs.copyFileSync(join(profile,file),join(copy,file))
  fs.symlinkSync(join(profile,'node_modules'),modules,'junction')
  const result=spawnSync(exe,['--expose-internals',cli,'--profile','neuro-check','--dump-config'],{
   cwd:copy,env:{...process.env,DSH_HOME:home,ELECTRON_RUN_AS_NODE:'1'},
   windowsHide:true,timeout:60000,encoding:'utf8',maxBuffer:16*1024*1024})
  if(result.status!==0||!result.stdout.includes(name)||!result.stdout.includes('id: neuro-memory'))
    throw Error('DSH isolated composition failed: '+result.status+' (configuration output withheld)')
 }finally{
  if(fs.lstatSync(modules,{throwIfNoEntry:false})?.isSymbolicLink())fs.unlinkSync(modules)
  fs.rmSync(home,{recursive:true,force:true,maxRetries:3})
 }
}
export function rollback(dir,expected){
 const m=JSON.parse(read(join(dir,'deployment.json')))
 assert.equal(m.profile,expected.profile)
 assert.equal(dirname(resolve(dir)),resolve(expected.base))
 const link=join(m.profile,'node_modules',name)
 assert.ok(fs.lstatSync(link).isSymbolicLink())
 assert.equal(fs.realpathSync(link),fs.realpathSync(join(dir,'plugin')))
 for(const f of Object.keys(m.updated)){
  assert.ok(['package.json','pnpm-lock.yaml'].includes(f))
  assert.equal(hash(join(dir,f)),m.original[f])
  assert.equal(hash(join(m.profile,f)),m.updated[f],'Profile changed, automatic rollback refused')
 }
 for(const f of ['package.json','pnpm-lock.yaml'])
  replace(join(m.profile,f),fs.readFileSync(join(dir,f)),m.updated[f])
 fs.unlinkSync(link)
}
export function install(opts,validate=verifyDesktop){
 const {profile,source,base}=opts
 assertTarget(source)
 const packagePath=join(profile,'package.json'),lockPath=join(profile,'pnpm-lock.yaml')
 const pkg=JSON.parse(read(packagePath)),lock=read(lockPath)
 assert.equal(pkg.name,'dsh-profile-desktop')
 const link=join(profile,'node_modules',name)
 const dep=pkg.dependencies[name]
 if(dep){
  const current=verify(opts)
  if(!assets.every(f=>hash(join(current,f))===hash(join(source,f))))throw Error('Existing version differs; rollback before replacing')
  validate(opts);return dirname(current)
 }
 assert.ok(!pkg.dsh.profile.bundles.includes(name)&&!fs.lstatSync(link,{throwIfNoEntry:false})&&!lock.includes(name))
 assert.match(lock,/^  \.\:\r?\n    dependencies:\r?$/m)
 const dir=join(base,new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8))
 const target=join(dir,'plugin')
 fs.mkdirSync(join(target,'locale'),{recursive:true})
 const original={}
 for(const f of ['package.json','pnpm-lock.yaml','cordis.patch.yml','cordis.yml','pnpm-workspace.yaml']){
  fs.copyFileSync(join(profile,f),join(dir,f),fs.constants.COPYFILE_EXCL)
  original[f]=hash(join(dir,f));assert.equal(original[f],hash(join(profile,f)))
 }
 assert.deepEqual(JSON.parse(read(join(dir,'package.json'))),pkg)
 assert.equal(read(join(dir,'pnpm-lock.yaml')),lock)
 for(const f of assets){
  fs.copyFileSync(join(source,f),join(target,f),fs.constants.COPYFILE_EXCL)
  assert.equal(hash(join(source,f)),hash(join(target,f)))
 }
 assertTarget(target)
 const spec='link:'+slash(target),version='link:'+slash(relative(profile,target))
 pkg.dependencies[name]=spec;pkg.dsh.profile.bundles.push(name)
 const patch="      '"+name+"':\n        specifier: "+JSON.stringify(spec)+"\n        version: "+JSON.stringify(version)+"\n"
 const files={'package.json':JSON.stringify(pkg,null,2)+'\n','pnpm-lock.yaml':lock.replace(/^    dependencies:\r?\n/m,x=>x+patch)}
 const updated=Object.fromEntries(Object.entries(files).map(([k,v])=>[k,sha(v)]))
 fs.writeFileSync(join(dir,'deployment.json'),JSON.stringify({profile,original,updated},null,2),{flag:'wx'})
 fs.mkdirSync(dirname(link),{recursive:true})
 fs.symlinkSync(target,link,'junction')
 const done=[]
 try{
  for(const f of ['pnpm-lock.yaml','package.json']){
   replace(join(profile,f),files[f],original[f]);done.push(f)
  }
  verify(opts);validate(opts)
 }catch(error){
  for(const f of done.reverse())replace(join(profile,f),fs.readFileSync(join(dir,f)),updated[f])
  fs.unlinkSync(link)
  throw error
 }
 return dir
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const opts=defaults(),action=process.argv[2]
 if(action==='install')console.log('Backup and release:',install(opts))
 else if(action==='verify'){const target=verify(opts);verifyDesktop(opts);console.log('Desktop composition verified:',target)}
 else if(action==='rollback'&&process.argv[3])rollback(resolve(process.argv[3]),opts)
 else throw Error('Use install, verify, or rollback <backup-directory>')
}
