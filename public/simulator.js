// Simulador de orçamento: tempo + filamento = custo bruto; a pessoa escolhe o preço de venda e gera a imagem.
// Independe de projeto ou pedido, e nada é salvo. Valores padrão em centavos; o orçamento da equipe usa as Configurações.
const simulatorDefaults={hour:500,kilo:15000};
const simulatorNumber=(v,max)=>Math.min(max,Math.max(0,Number(String(v??'').replace(',','.'))||0));
const simulatorBlank=()=>({name:'',q:'1',h:'',m:'',g:'',sale:'',hour:(simulatorDefaults.hour/100).toFixed(2),kilo:(simulatorDefaults.kilo/100).toFixed(2)});
const simulatorState=()=>state.simulator??=simulatorBlank();
function simulatorCalc(s){
 const minutes=Math.round(simulatorNumber(s.h,1000)*60+simulatorNumber(s.m,60000)),grams=simulatorNumber(s.g,100000),quantity=Math.max(1,Math.floor(simulatorNumber(s.q??1,1000)));
 const hour=Math.round(simulatorNumber(s.hour,10000)*100),kilo=Math.round(simulatorNumber(s.kilo,100000)*100);
 const time=Math.round(minutes*hour/60),filament=Math.round(grams*kilo/1000),total=time+filament,sale=Math.round(simulatorNumber(s.sale,1000000)*100);
 return {minutes,grams,quantity,hour,kilo,time,filament,total,sale,profit:sale-total};
}
function simulatorTime(minutes){const h=Math.floor(minutes/60),m=minutes%60;return h?`${h} h${m?` ${m} min`:''}`:`${m} min`;}
const simulatorQuote=()=>{const s=simulatorState(),r=simulatorCalc(s);return {name:s.name.trim(),price:r.sale,quantity:r.quantity,chip:'Feito em impressão 3D'};};
function simulatorField(label,name,unit,attrs,help=''){return `<label>${label}<span class="pricing-unit"><input name="${name}" type="number" inputmode="decimal" min="0" value="${esc(simulatorState()[name])}" ${attrs}><em>${unit}</em></span>${help?`<span class="field-help">${help}</span>`:''}</label>`;}
const simulatorTimeFields=()=>simulatorField('Horas','h','h','max="1000" step="any" placeholder="0"')+simulatorField('Minutos','m','min','max="60000" step="1" placeholder="0"');
const simulatorWeight=()=>simulatorField('Peso','g','g','max="100000" step="any" placeholder="0"');
const simulatorKilo=()=>simulatorField('Custo do filamento','kilo','R$/kg','max="100000" step="0.01"');
function simulatorCostHtml(){
 const r=simulatorCalc(simulatorState()),row=(label,note,value)=>`<div><span>${label}<small>${note}</small></span><strong>${money(value)}</strong></div>`;
 return `<div class="summary">${row('Tempo de impressão',`${simulatorTime(r.minutes)} × ${money(r.hour)} por hora`,r.time)}${row('Filamento',`${r.grams.toLocaleString('pt-BR')} g × ${money(r.kilo)} por kg`,r.filament)}<div class="total"><span>Custo bruto</span><strong>${money(r.total)}</strong></div></div>`;
}
function simulatorProfitHtml(){
 const r=simulatorCalc(simulatorState());
 if(!r.sale)return '<p class="field-help">Digite por quanto você quer vender.</p>';
 if(r.profit<0)return `<p class="extra-alert">Abaixo do custo: você perde ${money(-r.profit)} por peça.</p>`;
 return `<p class="simulator-profit">Seu lucro: <strong>${money(r.profit)}</strong> por peça${r.quantity>1?` · ${money(r.profit*r.quantity)} em ${r.quantity} peças`:''}</p>`;
}
function simulatorImageHtml(){
 const q=simulatorQuote();
 return `<div class="quote"><div class="quote-top"><img src="${asset('brand-icon.svg')}" alt="" width="40" height="40"><div><b>Clube Maker 3D</b><small>EMERSOL · ORÇAMENTO</small></div></div><div class="quote-media">${pricingPhotoHtml()}</div><div class="quote-body"><h3>${esc(q.name||'Sua peça')}</h3><span class="quote-chip">${icon('cube')} ${q.chip}</span><div class="quote-price">${money(q.price)}<small>por peça</small></div>${q.quantity>1?`<div class="quote-total">${q.quantity} peças · total <b>${money(q.price*q.quantity)}</b></div>`:''}</div></div>
 <div class="quote-actions">${btn(icon('share')+' Compartilhar','simulator-share','')}${btn(icon('download')+' Baixar imagem','simulator-download','secondary small')}${btn(icon('file')+' Texto','simulator-copy','secondary small')}${btn('Recomeçar','simulator-reset','secondary small')}</div><p class="field-help">O cliente vê só o preço de venda. O custo não aparece na imagem.</p>`;
}
function simulatorPage(){
 return `${header('QUANTO CUSTA E POR QUANTO VENDER?','Simulador de orçamento','Descubra o custo, escolha o preço e gere a imagem. Não precisa criar um projeto.',btn(icon('video')+' Ver como usar','simulator-video','secondary'))}
 <div class="grid two simulator-page"><form class="simulator-form" autocomplete="off">
 <section class="card"><h2>1. A peça</h2><div class="simulator-fields wide-first"><label>Nome da peça<input name="name" maxlength="80" value="${esc(simulatorState().name)}" placeholder="Ex.: chaveiro com nome"></label>${simulatorField('Quantidade','q','un.','max="1000" step="1"')}</div></section>
 <section class="card"><h2>2. O custo de cada peça</h2><div class="simulator-fields">${simulatorTimeFields()}${simulatorWeight()}</div><p class="field-help">Pode usar só os minutos: 150 min é o mesmo que 2 h 30 min. O tempo e o peso aparecem no MakerWorld ou no fatiador.</p><div class="simulator-fields two">${simulatorKilo()}${simulatorField('Hora da impressora','hour','R$/h','max="10000" step="0.01"')}</div><div data-simulator="cost" aria-live="polite">${simulatorCostHtml()}</div></section>
 <section class="card"><h2>3. Seu preço de venda</h2>${simulatorField('Por quanto você quer vender cada peça?','sale','R$','max="1000000" step="0.01" placeholder="0,00"')}<div class="row simulator-chips"><span class="field-help">Sugestões:</span>${[[2,'Dobro do custo'],[3,'Triplo'],[4,'4 vezes']].map(([n,l])=>`<button type="button" class="btn secondary small" data-action="simulator-times" data-value="${n}">${l}</button>`).join('')}</div><div data-simulator="profit" aria-live="polite">${simulatorProfitHtml()}</div></section>
 </form><aside><section class="card simulator-image" data-simulator="image">${simulatorImageHtml()}</section></aside></div>`;
}
// Atalho no topo da tela inicial: já calcula o custo e leva os números para a página do simulador.
function simulatorCard(){
 return `<section class="card simulator" id="simulator"><div class="simulator-lead"><h2>Simulador de orçamento</h2><p class="muted">Veja o custo da peça, escolha o preço de venda e gere a imagem.</p></div><form class="simulator-form" autocomplete="off"><div class="simulator-fields four">${simulatorTimeFields()}${simulatorWeight()}${simulatorKilo()}</div></form><div class="simulator-foot"><span>Custo bruto <strong data-simulator="total" aria-live="polite">${money(simulatorCalc(simulatorState()).total)}</strong></span>${btn('Definir preço e gerar imagem '+icon('arrow'),'simulator-open')}</div></section>`;
}
function simulatorRefresh(){
 const parts={cost:simulatorCostHtml,profit:simulatorProfitHtml,image:simulatorImageHtml,total:()=>money(simulatorCalc(simulatorState()).total)};
 for(const el of document.querySelectorAll('[data-simulator]'))el.innerHTML=parts[el.dataset.simulator]();
}
document.addEventListener('input',e=>{if(!e.target.closest?.('.simulator-form')||!e.target.name)return;simulatorState()[e.target.name]=e.target.value;simulatorRefresh();});
document.addEventListener('submit',e=>{if(e.target.matches('.simulator-form')){e.preventDefault();e.stopImmediatePropagation();}},true);

// Descoberta "Como pedir seu orçamento": vídeo (scripts/video-orcamento) e o passo a passo por escrito.
const quoteLessonIndex=4,quoteSteps=[
 ['Crie um projeto','Toque em <b>Criar projeto</b> e escolha: uma ideia, um arquivo 3D (STL ou 3MF) ou o link de uma peça da internet.'],
 ['Conte os detalhes','Diga para que serve, o tamanho, a cor e a quantidade. Não sabe? Escolha <b>Quero ajuda</b>.'],
 ['Envie para avaliação','Confira tudo e toque em <b>Enviar para avaliação</b>. Pedir o orçamento não custa nada.'],
 ['A equipe faz a conta','Você recebe a proposta dentro do projeto. Se faltar alguma informação, a equipe pergunta por lá.'],
 ['O responsável aprova','Ele abre o projeto e toca em <b>Conferir e aprovar orçamento</b>. O valor fica reservado nos créditos e a peça entra na fila.']];
const quoteQuestions=[
 ['O valor pode mudar depois?','Pode diminuir, se a peça gastar menos. No orçamento feito pela equipe, nunca passa do valor aprovado. Se a família agendar sozinha na Agenda da impressora, vale o consumo real.'],
 ['E se a máquina falhar?','Nada sai dos créditos. Uma nova tentativa passa por um novo orçamento.'],
 ['Não gostei do orçamento. E agora?','Toque em <b>Pedir alteração</b> e conte o que quer mudar. Uma peça menor costuma sair mais barata.'],
 ['Faltam créditos. O que eu faço?','O responsável toca em <b>Adicionar créditos</b>, paga por PIX e volta para aprovar. Os créditos não vencem.'],
 ['O que mais pode entrar na conta?','O peso já inclui os suportes e as perdas previstas. Itens como argola de chaveiro aparecem em uma linha separada.']];
function quoteLessonHtml(){
 const s={h:2,m:0,g:40,hour:simulatorDefaults.hour/100,kilo:simulatorDefaults.kilo/100},r=simulatorCalc(s),team=teamUser();
 return `<article class="lesson quote-lesson"><h3>${lessons[quoteLessonIndex].title}</h3>
 <video controls playsinline preload="none" poster="/como-pedir-orcamento.jpg" width="1920" height="1080" aria-label="Vídeo: como pedir seu orçamento em cinco passos"><source src="/como-pedir-orcamento.mp4" type="video/mp4"><track kind="captions" src="/como-pedir-orcamento.vtt" srclang="pt-BR" label="Português"></video>
 <h4>Passo a passo</h4><ol class="quote-steps">${quoteSteps.map(([t,d])=>`<li><strong>${t}</strong><span>${d}</span></li>`).join('')}</ol>
 <h4>Como a conta é feita</h4><p>Tempo de impressão mais filamento. Veja um exemplo de peça com ${simulatorTime(r.minutes)} e ${r.grams} g:</p>
 <div class="summary"><div><span>2 h × ${money(r.hour)} por hora</span><strong>${money(r.time)}</strong></div><div><span>40 g × ${money(r.kilo)} por kg</span><strong>${money(r.filament)}</strong></div><div class="total"><span>Total</span><strong>${money(r.total)}</strong></div></div>
 <h4>Dúvidas comuns</h4>${quoteQuestions.map(([q,a])=>`<details><summary>${q}</summary><p>${a}</p></details>`).join('')}
 <div class="activity"><strong>Agora é com você</strong><p>${lessons[quoteLessonIndex].activity}</p></div>
 <div class="row section">${team?btn('Entendi!','close'):btn('Criar projeto '+icon('arrow'),'lesson-new')+btn('Abrir o simulador','simulator-open','secondary')}</div></article>`;
}
async function simulatorAction(action,target){
 if(action==='simulator-video'){modal('Como usar o simulador',`<video class="simulator-video" controls playsinline preload="none" poster="/como-usar-o-simulador.jpg" width="1080" height="1920" aria-label="Vídeo: como usar o simulador em cinco passos"><source src="/como-usar-o-simulador.mp4" type="video/mp4"><track kind="captions" src="/como-usar-o-simulador.vtt" srclang="pt-BR" label="Português"></video>`);$('#dialog video').play().catch(()=>{});return true;}
 if(action==='lesson-new'){close();await act('new',target);return true;}
 if(action==='simulator-open'){if($('#dialog').open)close();await goTo('simulator');return true;}
 if(action==='simulator-reset'){state.simulator=simulatorBlank();if(state.pricingPhoto)URL.revokeObjectURL(state.pricingPhoto);state.pricingPhoto=null;render();return true;}
 if(action==='simulator-times'){
  const cost=simulatorCalc(simulatorState()).total;if(!cost){toast('Digite antes o tempo e o peso da peça.');return true;}
  const input=$('.simulator-form [name=sale]');input.value=simulatorState().sale=(cost*Number(target.dataset.value)/100).toFixed(2);simulatorRefresh();return true;
 }
 if(['simulator-share','simulator-download','simulator-copy'].includes(action)){
  const q=simulatorQuote();if(!q.price){toast('Digite o preço de venda para gerar o orçamento.');$('.simulator-form [name=sale]')?.focus();return true;}
  if(action==='simulator-share')await pricingShare(q);else if(action==='simulator-copy')await pricingCopy(q);else{pricingDownload(await pricingImage(q),q);toast('Imagem do orçamento baixada.');}
  return true;
 }
 return false;
}
// Fechar a janela para o vídeo; sem isso o áudio continuaria tocando.
document.addEventListener('close',e=>{if(e.target.id==='dialog')e.target.querySelector('video')?.pause();},true);
