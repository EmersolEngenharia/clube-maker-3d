// Monta o vídeo "Como pedir seu orçamento": desenha cena.html quadro a quadro no Chromium e junta com a narração.
// Uso: node scripts/video-orcamento/gerar.mjs            → public/como-pedir-orcamento.{mp4,vtt,jpg}
//      node scripts/video-orcamento/gerar.mjs 12.5 40    → só quadros de conferência em work/video-orcamento/
// VIDEO=video-simulador usa o roteiro e a cena daquela pasta ("saida", "largura" e "altura" ficam no roteiro).
// Precisa de ffmpeg, Playwright, da fonte Inter e dos áudios de narrar.mjs.
import {readFileSync,writeFileSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'playwright');
const video=process.env.VIDEO||'video-orcamento',dir=join(import.meta.dirname,'..',video),raiz=join(dir,'../..'),work=join(raiz,'work',video),FPS=30,ANTES=.55,DEPOIS=.55;
const {cenas:roteiro,largura=1920,altura=1080,saida:destino='public/como-pedir-orcamento'}=JSON.parse(readFileSync(join(dir,'roteiro.json'),'utf8')),saida=join(raiz,destino);let pos=0;
const cenas=roteiro.map((c,i)=>{const a=JSON.parse(readFileSync(join(work,c.id+'.json'),'utf8'));if(a.texto!==c.texto)throw new Error('Rode narrar.mjs: a fala mudou em '+c.id);const s={id:c.id,texto:c.texto,inicio:a.inicio,fim:a.fim,fala:ANTES,comeco:pos,dur:Math.ceil((ANTES+a.fim.at(-1)+(i===roteiro.length-1?2:DEPOIS))*FPS)/FPS};pos+=s.dur;return s;});
const total=Math.round(pos*FPS);
async function pagina(b){const p=await b.newPage({viewport:{width:largura,height:altura}});p.on('pageerror',e=>{throw e;});await p.goto(pathToFileURL(join(dir,'cena.html')).href);await p.evaluate(c=>montar(c),cenas);await p.evaluate(()=>document.fonts.ready);return p;}
const foto=async(p,t,q=93)=>{await p.evaluate(t=>quadro(t),t);return p.screenshot({type:'jpeg',quality:q});};
const b=await chromium.launch();
const pedidos=process.argv.slice(2).map(Number);
if(pedidos.length){const p=await pagina(b);for(const t of pedidos)writeFileSync(join(work,`q-${t}.jpg`),await foto(p,t,80));await b.close();console.log('duração',pos.toFixed(2),cenas.map(c=>c.id+'@'+c.comeco.toFixed(1)).join(' '));process.exit();}

const N=Number(process.env.PARTES||4),t0=Date.now();
const partes=await Promise.all(Array.from({length:N},async(_,n)=>{const de=Math.floor(total*n/N),ate=Math.floor(total*(n+1)/N),arq=join(work,`parte${n}.mp4`),p=await pagina(b);
 const ff=spawn('ffmpeg',['-y','-loglevel','error','-f','image2pipe','-framerate',String(FPS),'-c:v','mjpeg','-i','-','-vf','scale=in_range=full:out_range=tv,format=yuv420p','-c:v','libx264','-preset','medium','-crf','23','-tune','animation','-threads','1',arq],{stdio:['pipe','inherit','inherit']});
 for(let f=de;f<ate;f++)if(!ff.stdin.write(await foto(p,f/FPS)))await once(ff.stdin,'drain');
 ff.stdin.end();const [c]=await once(ff,'exit');if(c)throw new Error('ffmpeg '+c);return arq;}));
{const p=await pagina(b);writeFileSync(saida+'.jpg',await foto(p,cenas[0].comeco+cenas[0].dur-.6,82));}
await b.close();console.log(total,'quadros em',((Date.now()-t0)/1000).toFixed(0)+'s');

// Legendas: frases curtas, com os tempos da própria narração.
const hora=s=>new Date(Math.round(s*1000)).toISOString().slice(11,23);let vtt='WEBVTT\n';
for(const c of cenas){let i=0;for(const trecho of c.texto.match(/.{1,58}(?:[,.:?!](?=\s|$)|$)|.{1,58}(?=\s)/g)){const de=c.texto.indexOf(trecho.trim(),i),ate=de+trecho.trim().length-1;vtt+=`\n${hora(c.comeco+c.fala+c.inicio[de])} --> ${hora(c.comeco+c.fala+c.fim[ate]+.15)}\n${trecho.trim()}\n`;i=ate+1;}}
writeFileSync(saida+'.vtt',vtt);
writeFileSync(join(work,'partes.txt'),partes.map(p=>`file '${p}'`).join('\n'));
// A trilha baixa sozinha enquanto há fala (sidechain) e some no fim.
const falas=cenas.map((c,i)=>`[${i+1}:a]aresample=48000,adelay=${Math.round((c.comeco+c.fala)*1000)}:all=1[f${i}]`).join(';'),m=cenas.length+1;
execFileSync('ffmpeg',['-y','-loglevel','error','-f','concat','-safe','0','-i',join(work,'partes.txt'),...cenas.flatMap(c=>['-i',join(work,c.id+'.mp3')]),'-stream_loop','1','-i',join(work,'trilha.mp3'),'-filter_complex',
 `${falas};${cenas.map((_,i)=>`[f${i}]`).join('')}amix=inputs=${cenas.length}:normalize=0,apad=whole_dur=${pos},asplit[voz][chave];[${m}:a]aresample=48000,volume=0.22,atrim=0:${pos},afade=t=in:d=1,afade=t=out:st=${pos-2}:d=2[mus];[mus][chave]sidechaincompress=threshold=0.03:ratio=5:attack=60:release=500[bx];[voz][bx]amix=inputs=2:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]`,
 '-map','0:v','-map','[a]','-c:v','copy','-c:a','aac','-b:a','128k','-t',String(pos),'-movflags','+faststart',saida+'.mp4']);
console.log('pronto',pos.toFixed(1)+'s');
