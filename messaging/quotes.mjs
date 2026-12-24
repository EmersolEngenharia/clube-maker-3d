import {randomUUID} from 'node:crypto';
import {pricedQuote,quoteCostParts,extraItemsText} from '../domain.mjs';
// Uma mensagem só por família: junta todos os orçamentos que esperam aprovação, soma o que falta em créditos
// e leva um PIX pronto. O texto e o PIX são feitos na hora do envio, então o que já foi aprovado não entra.
const money=n=>new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(n/100);
const number=id=>'#'+String(id).padStart(3,'0');
const span=m=>{const h=Math.floor(m/60),r=Math.round(m%60);return h?h+' h'+(r?` ${r} min`:''):r+' min';};
export const QUOTE_WAIT_MIN=10,MIN_PIX=500;
const autoPix="purpose='credit' AND provider='asaas' AND request_key LIKE 'quotes:%' AND status IN ('pending','past_due')";
export function createQuoteNotices({db,quota,credits,billing,config,broadcasts,env=process.env}){
 const origin=env.PUBLIC_ORIGIN||'https://maker3d.emersol.ai',link=id=>`${origin}/?pedido=${id}`;
 // Os pedidos em aprovação dividem o mesmo saldo e as mesmas horas de presente, na ordem em que foram abertos.
 async function open(fid){
  const rows=await db.all("SELECT * FROM projects WHERE family_id=? AND status='approval' ORDER BY id",fid);let hours=rows.length?(await quota.balance(fid)).available:0;
  const items=rows.map(p=>{const q=pricedQuote({minutes:p.minutes,grams:p.grams,available:hours,extraRate:p.extra_rate,materialRate:p.material_rate,bonusMinutes:p.bonus_minutes,bonusCents:p.bonus_cents,extraItems:p.extra_items});hours=Math.max(0,hours-q.included);return {p,q};});
  const total=items.reduce((n,i)=>n+i.q.total,0),available=(await credits.balance(fid)).available;
  return {items,total,available,missing:total>0?Math.max(0,total-available):0};
 }
 function item({p,q}){
  const parts=quoteCostParts({...p,charge:q.total,included:q.included}),detail=[parts.hours>0?`${money(parts.hours)} de horas de impressão`:'',parts.material>0?`${money(parts.material)} de filamento`:'',parts.items>0?`${money(parts.items)} de itens adicionais`:''].filter(Boolean),listed=extraItemsText(p.extra_items),gifted=Number(p.bonus_minutes)>0||Number(p.bonus_cents)>0;
  return [`*${number(p.id)} "${p.name}": ${money(q.total)}*`,`${span(p.minutes)} de impressão, ${p.grams} g de ${p.material}${q.total>0&&detail.length?` (${detail.join(' + ')})`:''}.${gifted?' Já com a bonificação da equipe.':''}`,listed?`Itens adicionais: ${listed}.`:'',p.quote_note?`Recado da equipe: ${p.quote_note}`:'',`Conferir e aprovar: ${link(p.id)}`].filter(Boolean).join('\n');
 }
 function compose(o,pix=null,suggested=0){
  const many=o.items.length>1,lines=[many?`Olá, {nome}! Sua família tem ${o.items.length} orçamentos esperando aprovação:`:'Olá, {nome}! O orçamento do seu pedido está pronto:',...o.items.map(item)];
  if(o.missing>0){
   const least=Math.max(MIN_PIX,o.missing);
   lines.push(`${many?'Total':'Valor'}: ${money(o.total)}\nCréditos da família: ${money(o.available)}\n*Faltam ${money(o.missing)}*`);
   lines.push(`${suggested>least?`Sugerimos adicionar ${money(suggested)}: ${many?'cobre todos':'cobre este pedido'} e ainda sobram ${money(suggested+o.available-o.total)} para as próximas peças. Créditos não vencem.`:`Adicione pelo menos ${money(least)} para aprovar${many?' todos':''}. Créditos não vencem.`}${pix?`\nPIX de ${money(pix.amountCents)} pronto para pagar: ${pix.url}`:''}${pix&&!pix.auto?'':`\n${pix?'Prefere outro valor? Gere outro PIX aqui':'Gere o PIX aqui'}, a partir de ${money(least)}: ${origin}/?creditos=${pix?least:Math.max(suggested,least)}`}`);
   lines.push(`Assim que o pagamento cair, o valor entra sozinho nos créditos e vale para ${many?'todos os pedidos acima. Depois é só aprovar cada um':'o pedido. Depois é só aprovar'}.`);
  }else lines.push(o.total>0?`${many?'Total':'Valor'}: ${money(o.total)}. Seus créditos cobrem ${many?'todos':'o pedido'} (disponível agora: ${money(o.available)}). Ao aprovar, o valor fica reservado e o pedido entra na fila de impressão.`:'Sem valor a debitar dos créditos. Ao aprovar, o pedido entra na fila de impressão.');
  return lines.join('\n\n');
 }
 // Dentro da transação do orçamento: cada orçamento novo da mesma família reinicia a espera e troca o texto.
 async function queue(familyId,u){try{const o=await open(familyId);if(o.items.length)await broadcasts.queueQuotes({authorId:u.id,familyId,text:compose(o),waitMinutes:QUOTE_WAIT_MIN});}catch{console.error('Falha ao avisar a família sobre o orçamento.');}}
 async function payer(fid){return db.one("SELECT u.id,u.name,u.email,c.whatsapp,a.document,a.billing_enabled,a.special_condition FROM family_automation a JOIN users u ON u.id=a.primary_guardian_id AND u.family_id=a.family_id LEFT JOIN guardian_contacts c ON c.user_id=u.id WHERE a.family_id=?",fid);}
 // Só um PIX de créditos por família: aproveita o que já cobre a falta e troca o automático que ficou pequeno.
 async function pixFor(fid,missing,suggested){
  const {g,current}=await db.withRequest(async()=>({g:await payer(fid),current:await db.all("SELECT * FROM billing_contracts WHERE family_id=? AND purpose='credit' AND provider='asaas' AND status IN ('pending','past_due') ORDER BY created DESC",fid)}));
  const usable=current.find(c=>c.amount_cents>=missing&&c.checkout_url);if(usable)return {amountCents:usable.amount_cents,url:usable.checkout_url,auto:usable.request_key.startsWith('quotes:')};
  if(!billing.automatic||!g||!Number(g.billing_enabled)||Number(g.special_condition))return null;
  const u={id:g.id,name:g.name,email:g.email,family_id:fid,role:'guardian'};await dropAutomatic(fid,u);
  const c=await billing.create({familyId:fid,purpose:'credit',method:'pix_cash',amountCents:suggested,requestKey:'quotes:'+fid+':'+randomUUID(),fromQuotes:true,customer:{name:g.name,email:g.email,document:g.document||'',phone:g.whatsapp||''}},u);
  return c.status==='pending'&&c.checkoutUrl?{amountCents:c.amountCents,url:c.checkoutUrl,auto:true}:null;
 }
 async function dropAutomatic(fid,u){for(const c of await db.withRequest(()=>db.all(`SELECT id FROM billing_contracts WHERE family_id=? AND ${autoPix}`,fid)))await billing.cancel(c.id,u);}
 // A família (ou o financeiro) escolheu um valor: o PIX automático igual é reaproveitado, e o diferente dá lugar ao novo.
 async function chosen(fid,cents,u){
  const same=await db.withRequest(()=>db.one(`SELECT request_key FROM billing_contracts WHERE family_id=? AND amount_cents=? AND ${autoPix} ORDER BY created DESC LIMIT 1`,fid,cents));if(same)return same.request_key;
  await dropAutomatic(fid,u);return null;
 }
 // Chamado pela fila logo antes do envio, fora de transação. null = nada mais a avisar.
 async function prepare(familyId){
  const o=await db.withRequest(()=>open(familyId));if(!o.items.length)return null;if(!o.missing)return compose(o);
  const least=Math.max(MIN_PIX,o.missing),suggested=Math.max(Number((await db.withRequest(()=>config())).monthly)||0,least);
  let pix=null;try{pix=await pixFor(familyId,least,suggested);}catch{console.error('PIX do orçamento não gerado; a mensagem segue com o link do portal.');}
  return compose(o,pix,pix?.amountCents??suggested);
 }
 // Complemento da confirmação de pagamento: o saldo novo já vale para os orçamentos em aberto.
 async function afterPayment(familyId){
  const o=await open(familyId);if(!o.items.length)return '';const many=o.items.length>1,list=o.items.map(({p,q})=>`${number(p.id)} "${p.name}" (${money(q.total)}): ${link(p.id)}`).join('\n');
  return o.missing>0?`\n\nPara aprovar ${many?'todos os orçamentos em aberto':'o orçamento em aberto'} ainda faltam ${money(o.missing)}:\n${list}\nAdicionar créditos: ${origin}/?creditos=${Math.max(MIN_PIX,o.missing)}`:`\n\nO saldo já cobre ${many?`seus ${o.items.length} orçamentos em aberto`:'seu orçamento em aberto'} (${money(o.total)}). Falta só aprovar:\n${list}`;
 }
 return {open,queue,prepare,chosen,afterPayment};
}
