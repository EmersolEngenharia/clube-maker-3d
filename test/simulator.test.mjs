import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

const file=name=>readFileSync(new URL('../public/'+name,import.meta.url));
const {calc,time,defaults}=new Function('document','state',file('simulator.js').toString('utf8')+'\nreturn {calc:simulatorCalc,time:simulatorTime,defaults:simulatorDefaults};')({addEventListener(){}},{});
const values={hour:'5.00',kilo:'150.00'};

test('simulador soma tempo e filamento com os valores padrão do clube',()=>{
 assert.deepEqual(defaults,{hour:500,kilo:15000});
 const r=calc({h:'2',m:'',g:'40',...values});assert.deepEqual([r.time,r.filament,r.total],[1000,600,1600]);
 assert.equal(calc({h:'',m:'150',g:'0',...values}).total,calc({h:'2',m:'30',g:'',...values}).total);
 assert.equal(calc({h:'2,5',m:'',g:'',...values}).minutes,150);
 assert.equal(calc({h:'-3',m:'abc',g:'-10',...values}).total,0);
 const v=calc({h:'2',g:'40',q:'3',sale:'40',...values});assert.deepEqual([v.quantity,v.sale,v.profit],[3,4000,2400]);
 assert.equal(calc({h:'2',g:'40',sale:'10',...values}).profit,-600,'preço livre, mesmo abaixo do custo');
 assert.deepEqual([time(0),time(45),time(120),time(150)],['0 min','45 min','2 h','2 h 30 min']);
});

test('vídeo do orçamento é servido por partes, com capa e legenda',async t=>{
 const data=await mkdtemp(join(tmpdir(),'maker-video-')),port='3251',site=`http://127.0.0.1:${port}`,url=site+'/como-pedir-orcamento';
 const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url),env:{...process.env,DATA_DIR:data,PORT:port,HOST:'127.0.0.1',ASAAS_API_KEY:'',ASAAS_WEBHOOK_TOKEN:''},stdio:['ignore','pipe','pipe']});
 t.after(async()=>{if(child.exitCode===null){child.kill();await once(child,'exit');}await rm(data,{recursive:true,force:true});});
 await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw new Error('Servidor não iniciou.');})]);
 const video=file('como-pedir-orcamento.mp4'),get=range=>fetch(url+'.mp4',{headers:range?{Range:range}:{}});
 const full=await get();assert.equal(full.status,200);assert.equal(full.headers.get('content-type'),'video/mp4');assert.equal((await full.arrayBuffer()).byteLength,video.length);
 const first=await get('bytes=0-1');assert.equal(first.status,206);assert.equal(first.headers.get('content-range'),`bytes 0-1/${video.length}`);assert.equal((await first.arrayBuffer()).byteLength,2);
 const last=await get('bytes=-5');assert.deepEqual(Buffer.from(await last.arrayBuffer()),video.subarray(-5));
 assert.equal((await get(`bytes=${video.length}-`)).status,416);
 for(const [ext,type] of [['mp4','video/mp4'],['jpg','image/jpeg'],['vtt','text/vtt']]){const r=await fetch(`${site}/como-usar-o-simulador.${ext}`);assert.equal(r.status,200);assert.ok(r.headers.get('content-type').startsWith(type));assert.deepEqual(Buffer.from(await r.arrayBuffer()),file('como-usar-o-simulador.'+ext));}
 assert.equal((await fetch(url+'.jpg')).headers.get('content-type'),'image/jpeg');
 const vtt=await fetch(url+'.vtt');assert.match(vtt.headers.get('content-type'),/text\/vtt/);assert.match(await vtt.text(),/^WEBVTT/);
});
