# App próprio do parceiro ligado a um código (pool de DNS + troca automática)

## O que muda

1. **Superadmin** autoriza o app pendente para o parceiro X (igual a hoje).
2. **Parceiro X**, no painel dele (Meus aplicativos → *Código do app*), escolhe **um código dele**.
   O app passa a usar o pool de DNS desse código, com o **mesmo monitor e o mesmo failover** das TVs legadas.
3. **Cliente final** digita só usuário e senha (ou usa o QR). Nenhum código aparece no app.
4. Quando o DNS em uso cai, o monitor (ciclo de 10 s) dispara o aviso que já existia; o app white-label agora
   **recebe** esse aviso (WSS no Roku OS 16+, long-poll nos antigos), pede a rota nova e retoma o vídeo.

App **sem** código vinculado: continua exatamente como antes (lista `white_label_app_servers`).

## Variáveis de ambiente

| Variável | Valor | Para quê |
|---|---|---|
| `WL_CODE_DNS_ENABLED` | `true` | Liga o caminho novo. **Padrão desligado** = comportamento antigo para todos os apps. |
| `PROVIDER_MONITOR_ENABLED` | `true` | Monitor de DNS (já existente). Sem ele não há failover automático, nem no legado. |
| `PROVIDER_MONITOR_INTERVAL_SECONDS` | `10` | Ciclo do monitor (mínimo 10). |
| `PROVIDER_SMART_RESOLVER` | diferente de `false` | Seleção por saúde/latência. |
| `PROVIDER_FAST_MONITOR` | diferente de `false` | Sondagem rápida já existente. |

## Instalação (VPS)

```bash
cd /var/www/backend-deltaTV
git pull                          # ou aplique o patch: git apply backend-deltaTV.patch
npm ci
npm run db:migrate                # cria partner_code_id + trigger + white_label_provider_routes
# .env: WL_CODE_DNS_ENABLED=true (deixe false até terminar o teste no aparelho)
pm2 reload all
```

Painéis: publicar o build novo de `painel_parceiro` (seletor *Código do app*) e de `painel-admin-DeltaTV`
(indicador somente leitura + correção do formulário de edição, que passaria a enviar campos novos).

App Roku: **exportar de novo** o app de cada parceiro (Super Admin ou painel → Exportar Roku) e publicar a nova build.
Apps antigos continuam funcionando, mas só os exportados com este template recebem o aviso e trocam de DNS sozinhos.

## Rotas novas

| Rota | Quem | O que faz |
|---|---|---|
| `GET /api/v1/partner/white-label/:id/code-options` | parceiro dono | Códigos ativos DELE, com nº de DNS, saúde e apps usando |
| `PATCH /api/v1/partner/white-label/:id/code` `{partnerCodeId\|null}` | parceiro dono | Liga/desliga o código. Código de outro parceiro → 422 `INVALID_APP_CODE` |
| `POST /api/v1/player-apps/:appKey/route` `{sessionToken, username, password, reportFailed?}` | app | Melhor DNS do pool, com a conta confirmada. 6/min por sessão |
| `POST /player-apps/:appKey/session` | app | Agora devolve `route {mode, providerId, baseUrl}` (rede de segurança) |
| `POST /player-apps/:appKey/activate` | app | Agora devolve `selectedProviderId` e `routeMode` |
| WSS `/ws/device` com `{type:"auth", mode:"wl", appKey, token}` | app | Peer somente-avisos |
| `GET /api/v1/client/heartbeat/realtime/poll?kind=wl&appKey=…` | app (Roku antigo) | Long-poll somente-avisos |

## Roteiro de teste no aparelho

1. Parceiro com plano que tenha failover e um código com **2 DNS** que autenticam a mesma conta.
2. Exporte o app, instale no Roku, faça login só com usuário e senha.
3. No painel do parceiro, vincule o código ao app. Em até 5 min (ou ao reabrir o app) ele passa a usar o pool.
4. Com um canal tocando, derrube o DNS atual (bloqueie no firewall). Cronometre: queda → vídeo voltando.
   Esperado: até ~10 s para o monitor marcar `down` + 1–4 s para a rota nova (WSS). Long-poll: + até 6 s.
5. Plano **sem** failover: derrubar o DNS **não** troca (igual ao legado).
6. Suspenda o app no Super Admin: o canal fecha em até 30 s e a sessão cai na próxima renovação.

## Rollback

1. `WL_CODE_DNS_ENABLED=false` + `pm2 reload all` → todos os apps voltam à lista própria na hora (sem perder dados).
2. Se precisar desfazer o banco: `npm run db:migrate:undo` (remove a coluna, o trigger e a tabela de rotas).

## Limites conhecidos (v1)

- Override de DNS por TV individual **não** vale para apps white-label (só emergência por código e regras do plano).
- Troca de código pelo parceiro: o app recebe aviso direto em até 30 s (WSS); no long-poll, na próxima renovação (≤ 5 min).
- O `appKey` não é segredo forte: a proteção é o app estar autorizado e a conta existir nos DNS do dono do app.
- Falha de reprodução detectada só pelo player (sem queda no monitor) ainda não pede troca de DNS (`reportFailed` existe na API
  e no app, mas o player não o dispara nesta versão).
