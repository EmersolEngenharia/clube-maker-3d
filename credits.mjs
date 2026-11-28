import {randomUUID} from 'node:crypto';
import {isTeam,canFinance} from './permissions.mjs';

// Créditos da família: a mensalidade e as recargas entram como saldo em reais;
// cada impressão concluída sai do saldo. Créditos não vencem.
// O extrato é a soma de credit_entries; valores positivos entram, negativos saem.
export const creditKinds=['membership','topup','adjust','debit','refund','reversal'];
export const creditHeld=['queued','printing'];
const consumed=['ready','picked','completed'];
const money=n=>new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(n/100);
const number=id=>'#'+String(id).padStart(3,'0');
const now=()=>new Date().toISOString();

// Lançamento idempotente: a mesma origem (recibo, pedido, ajuste) nunca entra duas vezes.
export async function addCredit(db,{familyId,kind,cents,description,projectId=null,sourceKey,createdBy=null}){
 if(!creditKinds.includes(kind))throw new Error('Tipo de crédito inválido.');
 if(!Number.isInteger(cents)||cents===0)return false;
 const r=await db.run('INSERT INTO credit_entries(family_id,kind,cents,description,project_id,source_key,created_by,created) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO NOTHING',familyId,kind,cents,String(description).slice(0,200),projectId,sourceKey,createdBy,now());
 return Number(r?.changes??1)>0;
}

// O que um pedido ainda deve, descontado o que já foi pago em dinheiro (PIX avulso do modelo anterior).
const receivedSQL="SELECT COALESCE(SUM(cents),0) n FROM cash_entries WHERE voided_at IS NULL AND (source_key=? OR source_key LIKE ?)";

export function createCredits({db,fail,str,integer}){
 const one=(q,...a)=>db.one(q,...a),all=(q,...a)=>db.all(q,...a),run=(q,...a)=>db.run(q,...a);
 const received=async id=>Number((await one(receivedSQL,'project:'+id,'project:'+id+':part:%')).n);
 // Reservado: pedidos aprovados que ainda não terminaram. O valor só sai do saldo ao concluir.
 async function held(fid,exclude=null){
  const rows=await all("SELECT id,charge FROM projects WHERE family_id=? AND status IN ('queued','printing') AND exempt=0 AND paid=0 AND charge>0",fid);
  let n=0;for(const p of rows){if(p.id===exclude)continue;n+=Math.max(0,Number(p.charge)-await received(p.id));}
  return n;
 }
 async function balance(fid,{exclude=null}={}){
  const total=Number((await one('SELECT COALESCE(SUM(cents),0) n FROM credit_entries WHERE family_id=?',fid)).n),reserved=await held(fid,exclude);
  return {balance:total,held:reserved,available:total-reserved};
 }
 async function balances(){
  const totals=await all('SELECT family_id,COALESCE(SUM(cents),0) n FROM credit_entries GROUP BY family_id'),out=new Map();
  for(const f of await all('SELECT id FROM families')){const total=Number(totals.find(t=>t.family_id===f.id)?.n||0),reserved=await held(f.id);out.set(f.id,{balance:total,held:reserved,available:total-reserved});}
  return out;
 }
 // Aprovação e agendamento só seguem se o saldo disponível cobre o valor previsto.
 async function ensure(fid,cents,{exclude=null}={}){
  if(!(cents>0))return;
  const b=await balance(fid,{exclude});
  if(b.available<cents)fail(`Créditos insuficientes: este pedido custa ${money(cents)} e sua família tem ${money(Math.max(0,b.available))} disponíveis. Adicione ${money(cents-Math.max(0,b.available))} em Meus créditos para continuar.`,402);
 }
 // Deixa o débito do pedido igual ao valor devido: debita ao concluir, estorna ao isentar,
 // cancelar ou reduzir o valor. Pode ser chamado de novo sem repetir lançamentos.
 async function sync(id,u=null){
  const p=await one('SELECT * FROM projects WHERE id=?',id);if(!p)return null;
  const got=await received(id),due=consumed.includes(p.status)&&!Number(p.exempt)?Math.max(0,Number(p.charge)-got):0;
  const rows=await all('SELECT cents FROM credit_entries WHERE project_id=?',id),debited=-rows.reduce((n,r)=>n+Number(r.cents),0),delta=due-debited;
  if(delta!==0){
   const label=`pedido ${number(id)} "${p.name}"`;
   await addCredit(db,{familyId:p.family_id,kind:delta>0?'debit':'refund',cents:-delta,description:delta>0?(debited>0?`Ajuste do ${label}`:`Impressão do ${label}`):(due>0?`Ajuste do ${label}`:`Estorno do ${label}`),projectId:id,sourceKey:`project:${id}:${rows.length+1}`,createdBy:u?.id??null});
  }
  if(due>0&&!Number(p.paid))await run('UPDATE projects SET paid=1 WHERE id=?',id);
  // Isento depois do débito: o valor voltou aos créditos e o pedido deixa de constar como pago.
  else if(due===0&&Number(p.exempt)&&got===0&&Number(p.paid))await run('UPDATE projects SET paid=0 WHERE id=?',id);
  return {due,debited:due,...(await balance(p.family_id))};
 }
 async function statement(fid,limit=200){
  return (await all('SELECT id,kind,cents,description,project_id,created FROM credit_entries WHERE family_id=? ORDER BY created DESC,id DESC LIMIT ?',fid,limit)).map(e=>({id:e.id,kind:e.kind,cents:Number(e.cents),description:e.description,projectId:e.project_id,created:e.created}));
 }
 async function adjust(u,b){
  if(!canFinance(u))fail('Ação exclusiva do financeiro.',403);
  const fid=integer(b.familyId,'Família',1,2147483647);if(!(await one('SELECT id FROM families WHERE id=?',fid)))fail('Família não encontrada.',404);
  const cents=integer(b.cents,'Valor',-10000000,10000000);if(cents===0)fail('Informe um valor diferente de zero.');
  const reason=str(b.reason,'Motivo',200),key=typeof b.requestKey==='string'&&/^[A-Za-z0-9:_-]{8,100}$/.test(b.requestKey)?b.requestKey:randomUUID();
  const added=await addCredit(db,{familyId:fid,kind:'adjust',cents,description:reason,sourceKey:'adjust:'+key,createdBy:u.id});
  if(added)await run('INSERT INTO audit_log(user_id,action,target,created) VALUES(?,?,?,?)',u.id,cents>0?'credits.add':'credits.remove',`${fid}:${cents}`,now());
  return {ok:true,added,...(await balance(fid))};
 }
 async function view(u,fid){
  if(!u)fail('Entre na sua conta para continuar.',401);
  if(!isTeam(u)&&u.family_id!==fid)fail('Família não encontrada.',404);
  return {...(await balance(fid)),entries:await statement(fid)};
 }
 return {balance,balances,ensure,sync,statement,adjust,view,received};
}
