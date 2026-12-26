# Pagamento por Pix (Mercado Pago)

Revendedores pagam por Pix e **a entrega é automática**:

- **Compra de licenças** (revendedor): escolhe duração + quantidade → QR Code → ao pagar, as licenças entram no estoque na hora.
- **Mensalidade** (parceiro de conteúdo / qualquer parceiro com fatura): botão "Pagar com Pix" na fatura → ao pagar, a fatura é quitada e, se a conta estava suspensa por atraso, é reativada.

O preço nunca vem do navegador: o servidor calcula (tabela de preços / saldo da fatura) e confere o valor pago direto na API do Mercado Pago.

## 1. Banco de dados
```bash
npm run db:migrate        # cria license_prices e pix_charges (migration 20261028000001)
```

## 2. Mercado Pago
1. Conta no Mercado Pago com **chave Pix cadastrada** (necessária para gerar cobranças Pix).
2. https://www.mercadopago.com.br/developers → *Suas integrações* → criar aplicação.
3. *Credenciais de produção* → copie o **Access Token**.
4. *Webhooks* → modo produção → URL `https://SEU-DOMINIO/api/v1/webhooks/pix/mercadopago` → evento **Pagamentos** → copie a **Chave secreta**.

## 3. `.env` do servidor
```
PIX_PROVIDER=mercadopago
MP_ACCESS_TOKEN=APP_USR-...
MP_WEBHOOK_SECRET=...
PUBLIC_BASE_URL=https://SEU-DOMINIO     # HTTPS e público (o Mercado Pago precisa alcançar o webhook)
PIX_EXPIRATION_MINUTES=60
```
Reinicie o servidor. Sem `PIX_PROVIDER` o Pix fica desligado (os revendedores não veem os botões).

## 4. Defina os preços (painel admin → Pix → Preços das licenças)
Preço de **1 licença** por duração (ex.: 1 mês R$ 15, 12 meses R$ 120). Dá para criar preços especiais para um revendedor (sobrepõem a tabela geral) ou esconder uma duração para ele.

## 5. Testar sem dinheiro
`PIX_PROVIDER=mock` (apenas desenvolvimento; recusado em produção): o admin vê o botão **Simular pagamento** em Pix → Cobranças.

## Segurança / robustez
- Webhook com assinatura HMAC (`x-signature`); mesmo assim o servidor **reconsulta o pagamento** na API do Mercado Pago antes de entregar.
- Entrega atômica e idempotente (webhook repetido, polling e conciliação não entregam duas vezes).
- Job a cada 2 min reconsulta Pix pendentes (se o webhook se perder) e expira os vencidos.
- Valor pago diferente do cobrado, fatura já quitada ou cadastro bloqueado → cobrança vai para **Em conferência** (painel admin), nada é entregue "no escuro".

## Pagamentos dos Admins à DeltaTV
Cada Admin abre **Financeiro → Pagar a DeltaTV**, digita o valor (R$ 1,00 a R$ 100.000,00) e recebe o QR Code e o copia e cola. O dinheiro cai no mesmo Mercado Pago configurado acima; não há webhook nem chave nova para cadastrar.

- O superadmin acompanha tudo em **Financeiro → Pagamentos dos Admins** (pagamentos, movimentações e total por Admin).
- Tabelas: `admin_payments` (estado do Pix) e `admin_payment_events` (extrato, só recebe inserções). Migration `20270121000033`.
- Confirmação por webhook, pela tela aberta e pela conferência a cada 2 min. O mesmo Pix nunca é registrado como pago duas vezes.
- Valor diferente do gerado fica **Em conferência** até o superadmin aceitar. Pix vencido e pago depois também é registrado. Devolução feita no Mercado Pago aparece como **Devolvido**.
- O pagamento só registra o valor: não renova, libera nem bloqueia nada na conta do Admin.

## Vendas dos Admins e a parte da DeltaTV
- **Superadmin → Financeiro → Vendas dos Admins**: quanto cada um vendeu, a regra de cada um (porcentagem ou valor fixo por venda), o que já pagou e o saldo.
- **Admin → Financeiro → Minhas vendas**: as próprias vendas, a parte da DeltaTV e o saldo; dali ele vai para "Pagar a DeltaTV".
- Entram sozinhas: pedidos pagos do Revenda Pro e cobranças pagas da rede recebidos pelo Admin. Venda por fora é lançada à mão.
- A regra nova vale dali em diante; dá para aplicar também às vendas desde uma data. O valor fixo nunca passa do valor da venda.
- Só o superadmin cancela uma venda (com motivo). Ela continua no histórico, mas sai do total e do saldo.
- Saldo = parte da DeltaTV − Pix confirmados do Admin. Tabelas `admin_sales` e `admin_share_rules`, migration `20270121000034`.

## Balanço financeiro (Admin e superadmin)

Tela **Financeiro → Balanço financeiro**. Junta todos os pagamentos do sistema: pedidos do Revenda Pro, Pix da plataforma,
cobranças da rede, pagamentos dos Admins, vendas por fora, licenças, faturas e white label.

- Rotas: `GET /admin/workspace/balance/*` (o Admin vê só a rede dele, pelo login) e `GET /admin/balance/*` (superadmin; com
  `?adminId=` vê o mesmo que aquele Admin). Partes: `statement` (extrato), `overview`, `months`, `payers`, `credits`, `export` e `admins`.
- `finance_entries` é o livro: uma cópia de cada pagamento, atualizada ao abrir a tela e de hora em hora. Não some quando a
  conta é apagada de vez na Lixeira: ficam nome, valor e data, sem e-mail.
- DeltaTV, Admins e revendas aparecem separados e nunca são somados, porque o mesmo dinheiro passa por mais de um degrau.
- Devolvido aparece no histórico e não conta no total. Cobrança aberta só entra depois de confirmada.
