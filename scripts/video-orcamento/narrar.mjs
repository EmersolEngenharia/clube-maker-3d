// Gera a narração (com o tempo de cada letra) e a trilha em work/video-orcamento/. Consome créditos do ElevenLabs.
// Uso: ELEVENLABS_API_KEY=... node scripts/video-orcamento/narrar.mjs   (só refaz o que ainda não existe)
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
// VIDEO=video-simulador usa o roteiro daquela pasta.
const video=process.env.VIDEO||'video-orcamento',dir=join(import.meta.dirname,'..',video),out=join(dir,'../../work',video),r=JSON.parse(readFileSync(join(dir,'roteiro.json'),'utf8'));
mkdirSync(out,{recursive:true});
async function post(path,body){const res=await fetch('https://api.elevenlabs.io'+path,{method:'POST',headers:{'Content-Type':'application/json','xi-api-key':process.env.ELEVENLABS_API_KEY||''},body:JSON.stringify(body)});if(!res.ok)throw new Error(`${path}: ${res.status} ${await res.text()}`);return res;}
for(const [i,c] of r.cenas.entries()){
 const base=join(out,c.id);if(existsSync(base+'.json')&&JSON.parse(readFileSync(base+'.json','utf8')).texto===c.texto)continue;
 const d=await(await post(`/v1/text-to-speech/${r.voz}/with-timestamps?output_format=mp3_44100_128`,{text:c.texto,model_id:r.modelo,language_code:undefined,previous_text:r.cenas[i-1]?.texto,next_text:r.cenas[i+1]?.texto,voice_settings:{stability:.5,similarity_boost:.8,style:.15,speed:1}})).json();
 writeFileSync(base+'.mp3',Buffer.from(d.audio_base64,'base64'));
 writeFileSync(base+'.json',JSON.stringify({texto:c.texto,inicio:d.alignment.character_start_times_seconds,fim:d.alignment.character_end_times_seconds}));
 console.log(c.id,d.alignment.character_end_times_seconds.at(-1).toFixed(1)+'s');
}
if(!existsSync(join(out,'trilha.mp3'))){const m=await post('/v1/music?output_format=mp3_44100_128',{prompt:r.trilha,music_length_ms:80000,force_instrumental:true});writeFileSync(join(out,'trilha.mp3'),Buffer.from(await m.arrayBuffer()));console.log('trilha ok');}
