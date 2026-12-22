/* DeltaTV - plugin de interação do Media Station X (ES5).
 * O navegador comum não dá nenhum dado único da TV; o MSX dá ("info:extended"): MAC real da placa de rede, ID do sistema
 * da TV ou, sem eles, o ID da instalação do MSX. Com isso o plugin monta o ID do aparelho (o MSX faz um hash, o MAC real
 * não vai em texto) e abre o DeltaTV com ?tvid=...: um MAC virtual único e fixo para cada TV, mesmo que o navegador apague tudo. */
(function () {
  "use strict";
  var T = window.tvx || {}, IP = window.TVXInteractionPlugin || T.InteractionPlugin, PT = window.TVXPluginTools || T.PluginTools;
  var APP = "http://x.deltatv.com.br/";
  function src(info) {
    var s = info && info.system || {};
    return s.macAddress ? "mac" : s.deviceId ? "sys" : info && info.id ? "msx" : "";
  }
  function home(id, info) {
    var q = id ? "?tvid=" + encodeURIComponent(id) + "&tvsrc=" + src(info) : "";
    return {
      type: "list", headline: "DeltaTV",
      template: { type: "control", layout: "0,0,8,1", color: "msx-glass" },
      items: [
        { icon: "play-circle-outline", label: "Abrir DeltaTV", action: "link:" + APP + q },
        { icon: "info-outline", label: "Sobre o serviço", action: "content:https://x.deltatv.com.br/msx/about.json" }
      ]
    };
  }
  function Handler() {
    this.ready = function () {};
    this.handleRequest = function (dataId, data, callback) {
      if (dataId !== "home") { callback(); return; }
      IP.requestData("info:extended", function (d) {
        var id = null, info = d && d.info;
        try { if (!d.error && info && src(info)) id = IP.getDeviceId(d); } catch (_) { id = null; }
        callback(home(id, info));
      });
    };
  }
  if (!IP || !PT) return;
  PT.onReady(function () { IP.setupHandler(new Handler()); IP.init(); });
})();
