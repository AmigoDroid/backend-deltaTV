# API de painel para o DeltaTV

Serve para Sigma e para qualquer outro painel. O servidor do DeltaTV chama a API direto, de servidor para servidor, com **um token só, que a sua API cria e entrega ao DeltaTV**. Em cada pedido ele diz em qual painel entrar e com qual conta: nome, endereço, usuário e senha, **que são de cada revenda**. Basta **uma rota** que recebe a ação desejada. Quem preferir uma rota para cada função pode usar a coluna "Rota separada".

## 1. O pedido

```
POST https://SUA-API/deltatv
Authorization: Bearer TOKEN-QUE-A-SUA-API-CRIOU
Content-Type: application/json
User-Agent: DeltaTV-Revenda/1.0

{
  "acao": "cliente_por_usuario",
  "painel": { "nome": "sigma", "url": "https://painel-da-revenda.com", "usuario": "revenda", "senha": "..." },
  "dados": { "username": "maria01" },
  "id_pedido": "uuid"
}
```

- São dois acessos diferentes. Não misture:
  - **`Authorization`** identifica o DeltaTV. **Quem cria o token é você, dono da API**: um só, longo e aleatório. Entregue ao DeltaTV, que guarda no servidor e manda igual em todos os pedidos. Nenhuma revenda o vê. O DeltaTV não gera token.
  - **`painel`** identifica a revenda. Muda de um pedido para outro, porque todas as revendas passam pelo mesmo token.
- HTTPS, sem redirecionamento, sem captcha e sem desafio da Cloudflare para o IP liberado.
- `painel.nome` diz qual é o sistema, para a API saber como entrar: `sigma`, `koffice`, `streaming-pro`... Vem sempre em minúsculas, sem acento e com hífen no lugar de espaços e pontos. Se a API não atende esse painel, responda `painel_desconhecido`.
- `painel.url`, `usuario` e `senha` dizem em qual endereço e com qual conta. A `url` pode ter caminho, como `http://painel.com:8080/AbCdEf`. A resposta só pode trazer os clientes dessa conta.
- **Confira a `url` antes de acessar:** recuse endereço interno (`localhost`, `127.x`, `10.x`, `172.16.x` a `172.31.x`, `192.168.x`, `169.254.x`), para ninguém usar a sua API para entrar na sua rede.
- A senha é da revenda: **não grave em log** e não devolva em nenhuma resposta. Se guardar sessão, use `nome` + `url` + `usuario` + `senha` como chave, para nunca misturar duas contas. Reaproveite a sessão: o DeltaTV pede até 4 páginas ao mesmo tempo, e um login por pedido pode travar a conta.
- Se limitar a quantidade de pedidos, limite **por conta de painel**, e não pelo token: um limite baixo no token pararia todas as revendas por causa de uma.
- Resposta em até 30 segundos nas consultas e 45 nas mudanças. Passou disso, o DeltaTV desiste e confere o cliente.

### `id_pedido`: o que evita cobrar duas vezes

Quando a revenda tenta de novo o **mesmo pagamento**, a renovação volta com o **mesmo `id_pedido`**. Guarde por pelo menos 30 dias os que foram executados:

- **Já executado:** não execute de novo. Devolva a primeira resposta.
- **Ainda executando:** responda `em_andamento`.
- **Recusado, com 429 ou nunca recebido:** execute normalmente.

### O que o DeltaTV já sabe e o que ele pergunta

O DeltaTV só tem o nome, a URL, o usuário e a senha do painel (cadastrados pela revenda), o **usuário do cliente** e os **meses pagos**. IDs, pacote, telas e vencimento estão no painel: ele pergunta à API antes de usar.

### Exemplo: a cliente maria01 pagou 1 mês

Todos os pedidos levam também `painel` e `id_pedido`, como acima.

**1. Procura a cliente**
```
{ "acao": "cliente_por_usuario", "dados": { "username": "maria01" } }
→ { "ok": true, "data": { "id": "123", "username": "maria01", "package_id": "45", "server_id": "7", "connections": 1, "expires_at": "2027-01-05T23:59:59-03:00", ... } }
```
**2. Busca os pacotes** (a lista vale por 5 minutos, então nem sempre há este pedido)
```
{ "acao": "pacotes", "dados": { "page": 1, "per_page": 100 } }
→ { "ok": true, "data": [ { "id": "45", "server_id": "7", "name": "Completo", "duration": 1, "duration_in": "MONTHS", ... } ], "meta": { "current_page": 1, "last_page": 1, "total": 1 } }
```
**3. Renova, com o que a API respondeu**
```
{ "acao": "renovar", "dados": { "id": "123", "package_id": "45", "connections": 1, "months": 1, "username": "maria01" } }
→ { "ok": true, "data": { "id": "123", "username": "maria01", "package_id": "45", "connections": 1, "expires_at": "2027-02-05T23:59:59-03:00", ... } }
```
**4. Confere.** Se a resposta não trouxer o vencimento novo, o DeltaTV pede `cliente` com o `id` e compara a data.

Os campos completos estão na parte 4.

## 2. A resposta

Deu certo (o `"ok": true` é obrigatório; sem ele, o DeltaTV não considera feito):
```
{ "ok": true, "data": { ... } }
```
Lista, com paginação obrigatória:
```
{ "ok": true, "data": [ ... ], "meta": { "current_page": 1, "last_page": 3, "total": 230 } }
```
Não deu certo:
```
{ "ok": false, "erro": "saldo_insuficiente", "mensagem": "Créditos insuficientes." }
```

| `erro` | HTTP | Quando usar |
|---|---|---|
| `login_invalido` | 401 | O painel recusou o usuário ou a senha **da revenda**. O DeltaTV espera 5 minutos antes de tentar de novo |
| `token_invalido` | 401 | O token que você entregou ao DeltaTV veio errado ou foi cancelado. Nunca use para a senha da revenda |
| `ip_bloqueado` | 403 | IP fora da lista liberada |
| `sem_permissao` | 403 | A conta não pode fazer isso |
| `saldo_insuficiente` | 402 | Falta crédito |
| `nao_encontrado` | 404 | O cliente não existe |
| `duplicado` | 409 | Usuário já existe, ou há mais de um igual |
| `dados_invalidos` | 422 | Campo errado |
| `painel_desconhecido` | 400 | A API não atende o painel de `painel.nome` |
| `acao_desconhecida` | 400 | Ação não disponível |
| `em_andamento` | 409 | Este `id_pedido` ainda está sendo executado |
| `limite` | 429 | Muitos pedidos. Mande o cabeçalho `Retry-After` em segundos |

Fora o `em_andamento`, use esses códigos **só quando nada foi executado**. Em erro interno ou dúvida, responda HTTP 500: o DeltaTV consulta o cliente antes de fazer qualquer outra coisa.

## 3. As ações

### Essenciais

| `acao` | `dados` | Devolve | Rota separada |
|---|---|---|---|
| `pacotes` | `page`, `per_page` | lista de pacotes | `GET /packages` |
| `clientes` | `page`, `per_page` (até 100) | lista de clientes | `GET /customers` |
| `cliente` | `id` | cliente | `GET /customers/{id}` |
| `cliente_por_usuario` | `username` (exato) | cliente | `GET /customers/by-username/{username}` |
| `renovar` | `id`, `package_id`, `connections`, `months`, `username` | cliente já com o vencimento novo | `POST /customers/{id}/renew` |
| `criar` | `server_id`, `package_id`, `username`, `password`, `connections`, `name`, `note`; opcionais `whatsapp` e `trial_hours` (em pacote de teste) | cliente | `POST /customers` |

`renovar` faz tudo de uma vez:
- Soma a duração do pacote ao vencimento atual, ou a hoje se o cliente já venceu ou está em teste.
- Se o `package_id` for diferente do atual, troca o pacote. Cliente em teste vira oficial.
- Desconta o crédito uma vez só.

### Opcionais

| `acao` | `dados` | Devolve | Rota separada |
|---|---|---|---|
| `conta` | nenhum | `{ "credits": 50, "expires_at": "2027-03-10T23:59:59-03:00", "acoes": ["clientes", "pacotes", ...] }` | `GET /me` |
| `dns` | nenhum | lista de `{ server_id, server_name, dns }` | `GET /me/dns` |
| `editar` | `id` e só o que mudou: `name`, `whatsapp`, `note` | cliente | `PUT /customers/{id}` |
| `trocar_pacote` | `id`, `package_id` | cliente | `PUT /customers/{id}/package` |
| `trocar_telas` | `id`, `connections` | cliente | `PUT /customers/{id}/connections` |
| `situacao` | `id`, `status`: `ACTIVE` ou `INACTIVE` | cliente | `PUT /customers/{id}/status` |
| `cortesia` | `id`, `days` | cliente com o vencimento novo | `POST /customers/{id}/courtesy-days` |
| `sincronizar` | `id` | cliente | `POST /customers/{id}/resync` |
| `apagar` | `id` | `{}` | `DELETE /customers/{id}` |

**`expires_at`** em `conta` é o vencimento da conta **da revenda** no painel. Se o painel não tiver isso, mande `null` ou deixe de fora.

**`acoes`** é a lista do que a sua API já faz. O DeltaTV esconde da tela os botões das outras. Sem ela, mostra todos.

**Mudanças** devolvem o cliente com o `id`. Sem `id`, ou com outro cliente, o DeltaTV consulta de novo para conferir. Por isso, `cliente` e `cliente_por_usuario` não podem vir de cache.

**Rotas separadas** ficam depois do endereço que você passar. Ex.: `https://SUA-API/deltatv/customers/123/renew`. Os dados de `GET` vão na URL, os outros no corpo, o `id_pedido` vai no cabeçalho `Idempotency-Key` e `painel` vai no cabeçalho `X-Painel`, como JSON em base64. A senha nunca vai na URL. Os códigos de erro são os mesmos.

## 4. Os campos

**Cliente**
```
{ "id": "123", "username": "maria01", "password": "abc123", "name": "Maria", "whatsapp": "5585999999999",
  "expires_at": "2027-02-01T23:59:59-03:00", "status": "ACTIVE", "is_trial": false,
  "package_id": "45", "package": "Completo", "server_id": "7", "server": "Servidor A",
  "connections": 1, "note": null, "m3u_url": "http://dns.exemplo.com/get.php?username=...", "deleted_at": null }
```
`id` e `username` são obrigatórios em toda linha. `expires_at` precisa ter o fuso (`-03:00` ou `Z`).

**Pacote**
```
{ "id": "45", "server_id": "7", "server": "Servidor A", "name": "Completo", "duration": 1, "duration_in": "MONTHS",
  "credits": 1, "connections": 1, "is_trial": false, "is_adult": false, "status": "ACTIVE" }
```
`credits` é obrigatório em pacote de teste: só com `0` o DeltaTV cria teste sozinho. `duration_in` aceita `MONTHS`, `DAYS`, `YEARS` ou `HOURS`. Em `DAYS`, use múltiplos de 30 (30 = 1 mês) ou 365 (1 ano); outros valores não servem para renovar por mês. `HOURS` é para teste.

## 5. O que enviar ao DeltaTV

1. Endereço completo da API.
2. O token que você criou para o DeltaTV, um só, por canal privado.
3. Confirmação do IP liberado.
4. Limite de pedidos por minuto, e se ele é por conta de painel.
5. Quais painéis a API atende, com o `nome` de cada um.
6. Quais ações opcionais estarão disponíveis.
