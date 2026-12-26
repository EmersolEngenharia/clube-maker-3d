import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../public/features.js',import.meta.url),'utf8');
const start=source.indexOf('function batteryHtml('),end=source.indexOf('\n}',start)+2;
const card=(credits,creditsStarted,guardian=true)=>new Function('state','money','icon','btn','hours','guardianUser',source.slice(start,end)+'\nreturn batteryHtml(null);')(
 {page:'home',data:{credits,creditsStarted,config:{extra:500}}},c=>`R$ ${c/100}`,()=>'',(label,action)=>`<button data-action="${action}">${label}</button>`,String,()=>guardian);
const zero={balance:0,held:0,available:0};

test('família sem nenhum lançamento recebe boas-vindas no lugar do aviso de saldo no fim',()=>{
 const html=card(zero,false);
 assert.match(html,/Boas-vindas/);assert.match(html,/credit-add-dialog/);assert.doesNotMatch(html,/estão no fim/);
 const learner=card(zero,false,false);
 assert.match(learner,/Peça ao responsável/);assert.doesNotMatch(learner,/credit-add-dialog/);
});

test('quem já teve créditos continua vendo os avisos de saldo',()=>{
 assert.match(card(zero,true),/estão no fim/);assert.doesNotMatch(card(zero,true),/Boas-vindas/);
 assert.match(card({balance:-100,held:0,available:-100},true),/ficou negativo/);
 assert.doesNotMatch(card({balance:9000,held:0,available:9000},true),/estão no fim|Boas-vindas/);
});
