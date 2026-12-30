/**
 * Endereço IP de cada DNS, guardado entre as sondagens (uma a cada 4 s).
 * Por quê: a consulta de nome do sistema usa só 4 vagas no processo inteiro. Poucos domínios que não respondem ocupavam todas,
 * a consulta dos outros esperava na fila mais de 2 s e o monitor marcava queda em DNS que estava perfeito.
 *  - resposta de até 1 min: usa na hora; até 10 min: usa na hora e atualiza por trás;
 *  - domínio que não existe mais (ENOTFOUND) apaga o guardado: aí a queda é de verdade;
 *  - consulta sem resposta: usa o último endereço conhecido; sem nenhum, falha e só tenta de novo depois de 4, 8, 16, 32 e 60 s;
 *  - sondagem que falhou (`failed`): a próxima confere o endereço, porque o DNS pode ter mudado de IP.
 */
const FRESH = 60_000, STALE = 600_000, RECHECK_WAIT = 800;
const GONE = new Set(["ENOTFOUND", "ENODATA"]);

export function addressBook(lookup, { now = Date.now, max = 2000 } = {}) {
  const hosts = new Map();
  const entryOf = (host) => {
    let e = hosts.get(host);
    if (!e) { if (hosts.size >= max) hosts.delete(hosts.keys().next().value); hosts.set(host, (e = { rows: null, at: 0, task: null, error: null, tries: 0, retryAt: 0, doubt: false })); }
    return e;
  };
  const refresh = (host, e) => {
    if (e.task) return e.task;
    e.task = new Promise((resolve, reject) => lookup(host, { all: true }, (err, rows) => (err ? reject(err) : resolve(rows))))
      .then((rows) => { if (!rows?.length) throw new Error("DNS sem endereço"); Object.assign(e, { rows, at: now(), error: null, tries: 0, retryAt: 0, doubt: false }); return rows; })
      .catch((err) => {
        // Bloqueio de endereço interno (safeLookup) também não pode continuar valendo pelo guardado.
        if (GONE.has(err?.code) || err?.status) e.rows = null;
        e.tries += 1; e.error = err; e.retryAt = now() + (GONE.has(err?.code) ? 500 : Math.min(60_000, 4000 * 2 ** (e.tries - 1)));
        throw err;
      }).finally(() => { e.task = null; });
    e.task.catch(() => {}); // quem precisar do erro espera pela tarefa
    return e.task;
  };
  return {
    async get(host) {
      const e = entryOf(host), age = now() - e.at;
      if (!e.rows || age >= STALE) {
        if (!e.task && e.error && now() < e.retryAt) throw e.error;
        return refresh(host, e);
      }
      if (age < FRESH && !e.doubt) return e.rows;
      const task = e.task || (now() >= e.retryAt ? refresh(host, e) : null);
      if (!e.doubt || !task) return e.rows;
      // Falhou agora há pouco: dá um tempo curto para o endereço novo chegar.
      let timer; const known = e.rows;
      const wait = new Promise((resolve) => { timer = setTimeout(() => resolve(known), RECHECK_WAIT); });
      return Promise.race([task.catch((err) => { if (!e.rows) throw err; return known; }), wait]).finally(() => clearTimeout(timer));
    },
    failed(host) { const e = hosts.get(host); if (e) e.doubt = true; },
  };
}
