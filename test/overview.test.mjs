import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {monthlyUsage} from '../domain.mjs';

const ops=readFileSync(new URL('../public/operations.js',import.meta.url),'utf8');
const start=ops.indexOf('function ovData('),source=ops.slice(start,ops.indexOf('\n}',start)+2);
const ovData=data=>new Function('state','ovColors','extraItemsCost',source+'\nreturn ovData();')({data},['#000'],()=>0);
const base={period:'2026-12',extra_rate:500,material_rate:12000,grams:100,included:0,used:0,bonus_minutes:0,bonus_cents:0};

test('horas do painel contam as impressões pagas com créditos, as de presente e as da fila',()=>{
 const projects=[
  {...base,id:1,family_id:1,status:'completed',minutes:180,actual_minutes:200,actual_grams:90},
  {...base,id:2,family_id:1,status:'ready',minutes:60,actual_minutes:60,actual_grams:90,included:60,used:60},
  {...base,id:3,family_id:1,status:'queued',minutes:240},
  {...base,id:4,family_id:2,status:'printing',minutes:120,included:120},
  {...base,id:5,family_id:2,status:'approval',minutes:500,period:null},
  {...base,id:6,family_id:2,status:'completed',minutes:300,actual_minutes:300,period:'2026-11'}
 ];
 const families=[1,2].map(id=>({id,name:'Família '+id,balance:monthlyUsage(projects.filter(p=>p.family_id===id),0,'2026-12')}));
 const d=ovData({projects,families}),of=id=>d.fam.find(f=>f.id===id);
 assert.deepEqual([of(1).used,of(1).held],[260,240]);
 assert.deepEqual([of(2).used,of(2).held],[0,120]);
 assert.deepEqual([d.used,d.held],[260,360]);
});
