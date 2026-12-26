// Simulador de orçamento da tela inicial: tempo de impressão + gramas de filamento.
// Valores em centavos. São o padrão do simulador; o orçamento da equipe usa os valores das Configurações do clube.
const simulatorDefaults={hour:500,kilo:15000};
const simulatorNumber=(v,max)=>Math.min(max,Math.max(0,Number(String(v??'').replace(',','.'))||0));
const simulatorState=()=>state.simulator??={h:'',m:'',g:'',hour:(simulatorDefaults.hour/100).toFixed(2),kilo:(simulatorDefaults.kilo/100).toFixed(2)};
function simulatorCalc(s){
 const minutes=Math.round(simulatorNumber(s.h,1000)*60+simulatorNumber(s.m,60000)),grams=simulatorNumber(s.g,100000);
 const hour=Math.round(simulatorNumber(s.hour,10000)*100),kilo=Math.round(simulatorNumber(s.kilo,100000)*100);
 const time=Math.round(minutes*hour/60),filament=Math.round(grams*kilo/1000);
 return {minutes,grams,hour,kilo,time,filament,total:time+filament};
}
function simulatorTime(minutes){const h=Math.floor(minutes/60),m=minutes%60;return h?`${h} h${m?` ${m} min`:''}`:`${m} min`;}
function simulatorResultHtml(){
 const r=simulatorCalc(simulatorState()),c=state.data?.credits,left=(c?.available??0)-r.total;
 const row=(label,note,value)=>`<div><span>${label}<small>${note}</small></span><strong>${money(value)}</strong></div>`;
 return `<div class="summary">${row('Tempo de impressão',`${simulatorTime(r.minutes)} × ${money(r.hour)} por hora`,r.time)}${row('Filamento',`${r.grams.toLocaleString('pt-BR')} g × ${money(r.kilo)} por kg`,r.filament)}<div class="total"><span>Valor estimado</span><strong>${money(r.total)}</strong></div></div>${c&&r.total?`<p class="field-help">${left<0?`Faltam ${money(-left)} em créditos para esta peça.`:`Seus créditos cobrem esta peça. Sobrariam ${money(left)}.`}</p>`:''}`;
}
function simulatorCard(){
 const s=simulatorState();
 const field=(label,name,unit,attrs)=>`<label>${label}<span class="pricing-unit"><input name="${name}" type="number" inputmode="decimal" min="0" value="${esc(s[name])}" ${attrs}><em>${unit}</em></span></label>`;
 return `<section class="card section simulator" id="simulator"><div class="section-head"><div><h2>Simulador de orçamento</h2><p class="muted">Digite o tempo e o peso da peça para ver quanto ela deve custar.</p></div></div><form id="simulator-form" class="simulator-form" autocomplete="off"><div class="simulator-fields">${field('Horas','h','h','max="1000" step="any" placeholder="0"')}${field('Minutos','m','min','max="60000" step="1" placeholder="0"')}${field('Filamento','g','g','max="100000" step="any" placeholder="0"')}</div><p class="field-help">Pode usar só os minutos: 150 min é o mesmo que 2 h 30 min. O tempo e o peso aparecem na página da peça no MakerWorld ou no fatiador.</p><details><summary>Mudar os valores da hora e do filamento</summary><div class="simulator-fields two">${field('Hora de impressão','hour','R$/h','max="10000" step="0.01"')}${field('Filamento','kilo','R$/kg','max="100000" step="0.01"')}</div></details></form><div id="simulator-result" aria-live="polite">${simulatorResultHtml()}</div><div class="row spread simulator-foot"><small>Estimativa. O valor que vale é o do orçamento da equipe.</small><button type="button" class="text-btn" data-lesson="${quoteLessonIndex}">Como pedir um orçamento ${icon('arrow')}</button></div></section>`;
}
document.addEventListener('input',e=>{
 const form=e.target.closest?.('#simulator-form');if(!form)return;
 simulatorState()[e.target.name]=e.target.value;const box=document.querySelector('#simulator-result');if(box)box.innerHTML=simulatorResultHtml();
});
document.addEventListener('submit',e=>{if(e.target.id==='simulator-form'){e.preventDefault();e.stopImmediatePropagation();}},true);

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
 if(action==='lesson-new'){close();await act('new',target);return true;}
 if(action==='simulator-open'){close();if(state.page!=='home')await goTo('home');document.querySelector('#simulator')?.scrollIntoView({block:'center'});document.querySelector('#simulator-form [name=h]')?.focus({preventScroll:true});return true;}
 return false;
}
// Fechar a janela para o vídeo; sem isso o áudio continuaria tocando.
document.addEventListener('close',e=>{if(e.target.id==='dialog')e.target.querySelector('video')?.pause();},true);
