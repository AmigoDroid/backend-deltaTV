/* Thread do espeak-ng: recebe { id, voz, linhas } e devolve os fonemas, uma saída por linha. */
import { parentPort } from "node:worker_threads";
import espeakNg from "espeak-ng";

async function ler(voz, linhas) {
  const e = await espeakNg({ arguments: ["--phonout", "saida", "-q", "--ipa", "-v", voz, "-f", "entrada"], preRun: [(m) => m.FS.writeFile("entrada", `${linhas.join("\n\n")}\n`)], print() {}, printErr() {} });
  return e.FS.readFile("saida", { encoding: "utf8" }).split("\n").map((l) => l.trim()).filter(Boolean);
}
parentPort.on("message", async ({ id, voz, linhas }) => {
  try {
    let saida = await ler(voz, linhas);
    // Uma linha pode render mais de uma saída (texto muito longo): aí vai uma por vez.
    if (saida.length !== linhas.length) { saida = []; for (const l of linhas) saida.push((await ler(voz, [l])).join(" ")); }
    parentPort.postMessage({ id, saida });
  } catch (e) { parentPort.postMessage({ id, erro: String(e?.message || e).slice(0, 300) }); }
});
