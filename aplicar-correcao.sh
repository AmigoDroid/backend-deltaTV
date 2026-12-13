#!/bin/bash
# Rode na raiz do backend (ex.: /var/www/backend-deltaTV) depois de extrair este zip por cima.
set -e
echo "Removendo arquivos do MSX que foram parar em src/ por engano..."
rm -f src/app.css src/index.html src/LEIA-ME-MSX-v1.1.md
rm -f -- "et --hard ORIG_HEAD"
grep -q "export function createApp" src/app.js && echo "OK: src/app.js exporta createApp" || { echo "ERRO: src/app.js ainda sem createApp"; exit 1; }
grep -q "const actor = peer" src/realtime/device-channel.js && echo "OK: device-channel.js corrigido" || { echo "ERRO: device-channel.js sem a correção"; exit 1; }
node --check src/app.js && node --check src/server.js && node --check src/realtime/device-channel.js && echo "OK: sintaxe"
pm2 flush
pm2 restart all
sleep 5
pm2 logs DeltaTV-Server --err --lines 30 --nostream
