# Personalizar Sistema (tema dos aplicativos)

Cada revenda do Revenda Pro define nome, logo, imagem de fundo, cores e efeitos do app dos clientes dela.
Quem não tem tema usa o da revenda de cima mais próxima; sem nenhum, o visual padrão.

## Instalação
1. Backup do banco. `npm run db:migrate` (migração `20270121000031`: só cria duas tabelas; `20270121000032`: duas colunas) e reinicie a API.
2. Imagens: `<backend>/storage/app-themes`, ou outra pasta em `APP_THEME_DIR`. Inclua no backup.
3. Publique o painel Revenda Pro. Depois, o app 0.63 na loja. Versões antigas do app ignoram o tema.

Ordem importante: servidor antes do painel e do app.

## Painel (`/api/v1/revenda-pro/app-theme`)
| Rota | Para quê |
|---|---|
| GET / | Tema atual, de quem vem e padrões |
| POST /images/logo · /images/background | Envia a imagem (corpo cru, `application/octet-stream`, até 2 MB) e devolve `name` e `url` |
| PUT / | Salva: `appName`, `logo`, `background` (nomes devolvidos acima), `colors`, `effects` |
| DELETE / | Volta ao padrão |
| POST /restore | Troca o tema atual pelo anterior (guardado por 30 dias) |

## Limpeza das imagens
Uma vez por dia (e 2 min depois de a API iniciar), o servidor apaga as imagens enviadas há mais de 1 dia que não estão no tema atual
nem no anterior ainda restaurável. Precisa de `ENABLE_SCHEDULER=true` (padrão).

## Aplicativos (`/api/v1/client`, com o token do aparelho)
- `GET /xtream` traz `themeVersion`. Diferente da guardada: chame `/theme`. Campo `null` ou ausente: não mexa no tema.
- `GET /theme?v=<versão guardada>`: `{ version, unchanged: true }` ou `{ version, unchanged: false, theme }`. `theme: null` = visual padrão.
- MSX (Samsung e LG): já usa este tema (`src/modules/msx/public/theme.js`, versão 1.26).
- Canal em tempo real: aviso com `topic: "theme"` = consulte `/theme`, com espera sorteada.

```json
{
  "schema": 1,
  "version": "1a2b3c4d-7",
  "appName": "Minha TV",
  "images": { "logo": "https://.../api/v1/app-theme/files/....png", "background": "https://.../....jpg" },
  "colors": { "accent": "#0E7490", "background": null, "panel": null, "card": null, "text": null, "cursor": "#EDB417" },
  "effects": { "blur": 30, "dim": 45, "saturation": 100, "filter": "none", "gradient": "bottom" }
}
```
`null` = padrão do app; `cursor` (contorno do item escolhido) `null` ou ausente = segue o destaque. `blur` 0–100 (desvio = blur × 0,4 px numa imagem de 1280 px), `dim` 0–90 (% da cor de fundo por cima),
`saturation` 0–200, `filter` `none|pb|sepia|cor`, `gradient` `none|bottom|left|vignette`. Ordem: desfoque, saturação, filtro, escurecer, degradê.
