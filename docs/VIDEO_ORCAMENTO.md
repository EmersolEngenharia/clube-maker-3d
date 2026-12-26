# Vídeo "Como pedir seu orçamento" e simulador

- **Aprender › Como pedir seu orçamento**: vídeo, passo a passo, exemplo da conta e dúvidas comuns (`public/simulator.js`).
- **Início (famílias)**: simulador de orçamento. Padrão: R$ 5,00 por hora e R$ 150,00 por kg de filamento
  (`simulatorDefaults`, em centavos). O usuário pode mudar os valores na tela; nada é salvo.
  O orçamento da equipe continua usando a hora e o filamento de *Configurações do clube*. Ao mudar um, confira o outro.

## Refazer o vídeo

Preços, textos ou telas mudaram? Edite em `scripts/video-orcamento/`:

| Arquivo | O que tem |
| --- | --- |
| `roteiro.json` | falas, voz e trilha |
| `cena.html` | desenho e animação; `q('cena','trecho')` amarra o movimento à palavra falada |
| `narrar.mjs` | gera os áudios que faltam em `work/` (consome créditos do ElevenLabs) |
| `gerar.mjs` | monta `public/como-pedir-orcamento.mp4`, `.vtt` e `.jpg` |

```sh
ELEVENLABS_API_KEY=... node scripts/video-orcamento/narrar.mjs
node scripts/video-orcamento/gerar.mjs 5 30 60   # quadros de conferência em work/video-orcamento/
node scripts/video-orcamento/gerar.mjs           # vídeo completo; leva alguns minutos
```

`gerar.mjs` precisa de ffmpeg, Playwright e da fonte Inter instalada. O MP4 fica fora do gzip/brotli e aceita
`Range` (`sendMedia` em `server.mjs`), que o Safari exige para tocar.
