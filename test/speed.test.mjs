import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

const publicFile=name=>readFileSync(new URL('../public/'+name,import.meta.url),'utf8');

// Leituras agrupadas e sessão em memória (25/12/2026): mais rápidas, com os mesmos números e o mesmo controle de acesso.
test('leituras agrupadas batem entre telas e a sessão em memória não segura acesso',async t=>{
 const data=await mkdtemp(join(tmpdir(),'maker-speed-')),port='3247',base='http://127.0.0.1:'+port,pass='Testing123!';
 const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,DATA_DIR:data,PORT:port,HOST:'127.0.0.1',MODEL_LOOKUP:'off',ASAAS_API_KEY:'',ASAAS_WEBHOOK_TOKEN:''},stdio:['ignore','pipe','pipe']});
 t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}await rm(data,{recursive:true,force:true});});
 await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw new Error('Servidor não iniciou.');})]);
 function client(cookie=''){const call=async(path,b,status=200)=>{const r=await fetch(base+'/api'+path,{method:b===undefined?'GET':'POST',headers:{...(b===undefined?{}:{'Content-Type':'application/json'}),Cookie:cookie},body:b===undefined?undefined:JSON.stringify(b)});const set=r.headers.get('set-cookie');if(set)cookie=set.split(';')[0];const out=await r.json();assert.equal(r.status,status,path+': '+JSON.stringify(out));return out;};call.cookie=()=>cookie;return call;}
 const admin=client();await admin('/setup',{name:'Equipe',email:'admin@speed.test',password:pass});
 const guardians=[];
 for(let i=0;i<3;i++){
  const f=await admin('/families',{name:'Família '+i,plan:'monthly'}),inv=await admin('/invites',{familyId:f.id,role:'guardian'}),g=client();
  await g('/register',{token:inv.token,name:'Responsável '+i,email:`g${i}@speed.test`,password:pass});await g('/participants',{name:'Criança '+i});guardians.push({f,g});
 }

 await t.test('créditos do painel da equipe são os mesmos que cada família vê',async()=>{
  const families=(await admin('/dashboard')).families;assert.equal(families.length,3);
  for(const {f,g} of guardians){
   const own=await g('/billing/credits'),panel=families.find(x=>x.id===f.id).credits,dash=(await g('/dashboard')).credits;
   assert.deepEqual({balance:panel.balance,held:panel.held,available:panel.available},{balance:own.balance,held:own.held,available:own.available});
   assert.deepEqual(dash,{balance:own.balance,held:own.held,available:own.available});
  }
 });
 await t.test('a sessão já traz os dependentes do responsável, iguais aos da rota própria',async()=>{
  const {g}=guardians[0];assert.deepEqual((await g('/session')).accounts,(await g('/family-accounts')).accounts);
  assert.equal((await admin('/session')).accounts,undefined);
 });
 await t.test('pedido de outra família continua escondido na leitura agrupada',async()=>{
  const p=await guardians[0].g('/projects',{name:'Só meu',description:'Peça',participant:'Criança 0',kind:'idea',size:'Pequeno',color:'Azul',quantity:1});
  assert.equal((await guardians[0].g('/projects/'+p.id)).name,'Só meu');
  await guardians[1].g('/projects/'+p.id,undefined,404);await client()('/projects/'+p.id,undefined,401);
 });
 await t.test('mudança de nome e saída valem na leitura seguinte',async()=>{
  const {g}=guardians[2],me=(await g('/session')).user;await g('/session');
  await g('/profile',{name:'Nome novo',whatsapp:'64999990002',theme:'space',avatar:'rocket',experience:'guided'});
  assert.equal((await g('/session')).user.name,'Nome novo');
  await g('/team',undefined,403);
  const copy=client(g.cookie());await copy('/dashboard');await g('/logout',{});
  await copy('/dashboard',undefined,401);assert.equal((await copy('/session')).user,null);assert.ok(me.id);
 });
 await t.test('arquivos novos da interface são servidos com endereço versionado',async()=>{
  const html=await(await fetch(base+'/')).text();
  for(const name of ['navigation.js','mobile.css']){
   const url=html.match(new RegExp(`/${name.replace('.','\\.')}\\?v=[0-9a-f]+`))?.[0];assert.ok(url,name);
   const r=await fetch(base+url);assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/immutable/);assert.equal(await r.text(),publicFile(name));
  }
 });
});

test('a interface não usa estilo embutido, que a política de segurança do site bloqueia',()=>{
 for(const name of readdirSync(new URL('../public/',import.meta.url)).filter(n=>n.endsWith('.js')))assert.doesNotMatch(publicFile(name),/ style="/,name);
});
