# Vídeo "Como pedir seu orçamento" e simulador

- **Aprender › Como pedir seu orçamento**: vídeo, passo a passo, exemplo da conta e dúvidas comuns (`public/simulator.js`).
- **Simulador de orçamento** (menu de famílias e equipe, com atalho no topo do Início): custo bruto = tempo × hora + peso
  × filamento; o preço de venda é livre e a imagem sai sem o custo. Não cria projeto e nada é salvo.
  Padrão: R$ 5,00 por hora e R$ 150,00 por kg (`simulatorDefaults`, em centavos), editáveis na tela.
  O orçamento da equipe continua usando *Configurações do clube*. A *Calculadora de preço* segue à parte, com as regras
  dela (reserva de 20% e lucro mínimo de 100%); as duas usam a mesma imagem (`pricing.js`).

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

## Vídeo vertical do simulador (9:16)

"Como usar o simulador", 1080×1920, com a mesma voz, trilha e estilo. As telas são as do portal, fotografadas no tamanho
de um celular com banco temporário e dados fictícios; se o simulador mudar, rode de novo. Fica em `scripts/video-simulador/`.

```sh
export VIDEO=video-simulador
NODE_USE_ENV_PROXY=1 ELEVENLABS_API_KEY=... node scripts/video-orcamento/narrar.mjs   # só as falas que mudaram
node scripts/video-simulador/telas.mjs                  # fotografa o simulador
node scripts/video-orcamento/gerar.mjs 15 47 74         # quadros de conferência em work/video-simulador/
node scripts/video-orcamento/gerar.mjs                  # public/como-usar-o-simulador.{mp4,vtt,jpg}
```

No portal, abre pelo botão **Ver como usar**, na página do simulador (o botão não aparece nas telas fotografadas).
