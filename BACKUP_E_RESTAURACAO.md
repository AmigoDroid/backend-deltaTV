# Backup e restauração

Painel do admin → **Configurações → Backup e restauração** (só o superadmin vê).

## Ligar
1. Crie a senha do backup e anote fora da VPS. Sem ela ninguém abre o arquivo.
2. O primeiro backup é feito na hora. Depois, um por dia, a partir das 4h. Ficam os 7 últimos automáticos e os 5 últimos manuais.
3. O backup da madrugada vai anexado para o e-mail do superadmin. Precisa do envio de e-mail configurado (`SMTP_HOST` e `MAIL_FROM` no `.env`). Toque em **Enviar por e-mail** em um backup da lista para ver se chega.
4. **Google Drive** (não precisa de conta no Google Cloud): em **Cópias fora desta VPS → Google Drive → Ligar**, siga os passos da tela. Se faltar permissão, o painel mostra o botão **Dar permissão**; marque todas as caixinhas e clique em **Conferir**. Abrir o endereço do script no navegador também mostra o que falta. Com mais de uma conta Google aberta, o pedido de permissão não aparece ou dá "Não foi possível abrir o arquivo": faça numa janela anônima, só com a conta dona do script, executando a função `autorizar` no editor. Um script na sua conta Google recebe o arquivo e guarda na pasta "Backups DeltaTV", com uma pasta por dia, por 30 dias. O arquivo vai inteiro. Com o Drive ligado, todo backup novo segue para lá sozinho, inclusive o feito na hora, e **sai da VPS** assim que o Drive confirma que chegou. Se o envio falhar, o arquivo fica na VPS. O código do script tem uma chave secreta: não mande para ninguém.
5. Por e-mail, backup grande vai em partes. Para restaurar, selecione todas juntas.

Se nenhum dos dois estiver ligado, baixe um arquivo de vez em quando: os que ficam só na VPS se perdem com ela.

## Restaurar em outra VPS
1. Instale o DeltaTV na VPS nova como na atual: PostgreSQL da mesma versão ou mais novo, backend (`npm ci`, `.env`, `npm run db:migrate`, `npm run db:seed`, PM2), Nginx, certificados e painéis.
2. Entre no painel do admin com a conta criada no `db:seed` e abra **Backup e restauração → Enviar arquivo de backup**.
3. Digite a senha do backup, confira os números e escolha:
   - **Ser o principal**: desligue antes o servidor antigo (`pm2 stop DeltaTV-Server` nele).
   - **Só testar o backup**: não manda mensagem, não renova e não cobra. Para valer depois, **Ligar automações** na mesma tela.
4. Entre de novo com a conta do servidor antigo e aponte o DNS para a VPS nova.

Antes de trocar, o sistema guarda uma cópia de como estava. Se algo falhar, volta sozinho ao que era.

## O que vai no arquivo
- Vai: o banco inteiro, as imagens, as chaves do sistema e as demais configurações do `.env` que faltarem na VPS nova. Os arquivos dos apps da loja vão se você marcar a opção.
- Não vai: conversas do DeltaChat, a conexão do WhatsApp (Evolution), Nginx, certificados, e o que aconteceu depois da hora do backup. Confira os pagamentos recebidos nesse intervalo.

## Sem conseguir entrar no painel
```bash
pm2 stop DeltaTV-Server
npm run backup:restaurar -- /caminho/arquivo.dtvbackup     # acrescente --teste para um servidor de teste
pm2 start DeltaTV-Server
```

Se o backup veio em partes: `cat *-parte*de*.dtvbackup > inteiro.dtvbackup` e use o `inteiro.dtvbackup`.

Pasta dos arquivos: `~/backups-deltatv` do usuário que roda o backend (ou `BACKUP_DIR` no `.env`).
