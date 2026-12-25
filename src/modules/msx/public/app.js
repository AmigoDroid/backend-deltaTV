(function () {
  "use strict";
  /* DeltaTV MSX. Login/licença e catálogo pela API do DeltaTV (relay somente-leitura do painel Xtream, sem CORS no aparelho);
     a REPRODUÇÃO é direta no provedor: <video> nativo -> hls.js -> mpegts.js, com diagnóstico na tela. ES5 de propósito (navegadores de TV antigos). */
  var API = "/api/v1/msx", KEY = "deltatv-msx-session-v1", PAGE = 60;
  var $ = function (id) { return document.getElementById(id); };
  var S = { auth: load(), cfg: null, kind: "movie", screen: "login", pane: "home", cats: [], catId: null, rows: [], shown: 0, mem: {}, series: null, seasons: null, from: "cat", cands: [], ci: 0, req: 0, homeFocus: null, opener: null, back: null, item: null, favTab: "live" };

  /* ---------- tema da revenda (theme.js): versão conferida ao abrir, no aviso "theme" do canal e quando ele reconecta ---------- */
  var THEME = window.DTVTheme || { name: function () { return "Delta TV"; }, custom: function () { return false; }, check: function () { return Promise.resolve(false); }, paint: function () {} }, THEMED = { due: false, at: 0, t: null };
  function askTheme(v) { return call("/theme?v=" + encodeURIComponent(v), { base: CLIENT }); }
  function checkTheme(version) {
    /* com vídeo na tela espera sair dele: preparar a imagem de fundo pode travar uma TV fraca por um instante */
    if (S.screen === "player") { THEMED.due = true; return Promise.resolve(false); }
    THEMED.due = false; THEMED.at = Date.now(); return THEME.check(version, askTheme);
  }
  function themeSoon(ms) { clearTimeout(THEMED.t); THEMED.t = setTimeout(function () { if (logged()) checkTheme(null); }, ms); }

  /* ---------- utilidades ---------- */
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (_) { return null; } }
  function save(v) { S.auth = v; if (!v) S.failedSaved = false; try { if (v) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY); } catch (_) {} }
  /* ID do aparelho (gera o MAC virtual). Guardado no localStorage E num cookie (o cookie vale para http e https do mesmo
     endereço). Se a TV apagou tudo, o servidor reconhece a TV e devolve o MESMO ID (ver identity()): um MAC por TV. */
  var DID_KEY = "deltatv-msx-device-v1", DID_COOKIE = "dtv_msx_did", DID = null, IDSRC = "";
  function urlParam(k) { var m = new RegExp("[?&]" + k + "=([^&#]*)").exec(location.search || ""); try { return m ? decodeURIComponent(m[1]) : ""; } catch (_) { return ""; } }
  function storedId() {
    var v = null; try { v = localStorage.getItem(DID_KEY); } catch (_) {}
    if (!v) { var m = new RegExp("(?:^|;\\s*)" + DID_COOKIE + "=([^;]+)").exec(document.cookie || ""); if (m) try { v = decodeURIComponent(m[1]); } catch (_) {} }
    return v && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;
  }
  function keepId(v) {
    try { localStorage.setItem(DID_KEY, v); } catch (_) {}
    try { document.cookie = DID_COOKIE + "=" + encodeURIComponent(v) + "; max-age=315360000; path=/; SameSite=Lax"; } catch (_) {}
  }
  function deviceId() {
    if (DID) return DID;
    DID = storedId() || "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); });
    keepId(DID); return DID;
  }
  function identity() {
    var tz = ""; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (_) {}
    var fp = { screen: (screen.width || 0) + "x" + (screen.height || 0), tz: tz || String(new Date().getTimezoneOffset()), lang: String(navigator.language || "").slice(0, 20) };
    var known = storedId(), body = { tv: TV, fp: fp }; if (known) body.deviceId = known;
    /* aberto pelo menu do MSX: o plugin manda o ID do APARELHO (hash do MAC real / ID do sistema da TV) */
    var hw = urlParam("tvid"), hs = urlParam("tvsrc");
    if (hw && /^[A-Za-z0-9_.:-]{6,120}$/.test(hw)) { body.hw = hw; if (/^(mac|sys|msx)$/.test(hs)) body.hwSource = hs; }
    /* no máximo 8 s: sem resposta, segue com o ID guardado (a tela nunca fica presa em "Identificando") */
    var ask = api("/identity", { method: "POST", body: body }).then(function (d) {
      if (d && d.deviceId && /^[A-Za-z0-9-]{8,64}$/.test(d.deviceId)) {
        /* o aparelho já tinha outro ID ligado a ele: a sessão guardada era do ID antigo */
        if (known && d.deviceId !== known && S.auth) save(null);
        DID = d.deviceId; keepId(DID); IDSRC = d.source || "";
      } else deviceId();
    });
    var limit = new Promise(function (ok) { setTimeout(ok, 8000); });
    return Promise.race([ask, limit]).then(function () { deviceId(); }, function () { deviceId(); });
  }
  /* Samsung ou LG: o navegador da TV se identifica (Tizen = Samsung; webOS/NetCast = LG). Outros: "web". */
  function tvKind() {
    var ua = String(navigator.userAgent || "");
    if (/Tizen|SMART-TV.*Samsung|SamsungBrowser[^ ]* .*TV/i.test(ua)) return "samsung";
    if (/Web0S|webOS|NetCast|LG Browser|LGE ?Smart/i.test(ua)) return "lg";
    return "web";
  }
  var TV = tvKind(), TV_LABEL = { samsung: "Samsung (Tizen)", lg: "LG (webOS)", web: "Navegador / outro aparelho" }[TV];
  function uuid() { return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); }); }
  /* MAC virtual a partir do installationId ("samsungtv-83EE14BFB8C9" -> 83:EE:14:BF:B8:C9) */
  function macOf(inst) { var m = /-([A-F0-9]{12})$/.exec(String(inst || "")); return m ? m[1].match(/.{2}/g).join(":") : ""; }
  function h(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function notice(m) { var n = $("notice"); n.textContent = m; n.style.display = "block"; setTimeout(function () { n.style.display = "none"; }, 3200); }
  /* o MSX só fala HTTP: imagens vindas do provedor/TMDB são trazidas para http:// (se falharem, aparece o visual de reserva) */
  function http(u) { u = String(u || "").trim(); if (/^\/\//.test(u)) u = "http:" + u; return /^https?:\/\//i.test(u) ? u.replace(/^https:/i, "http:") : ""; }
  function initials(t) { var w = String(t || "").replace(/[^A-Za-zÀ-ÿ0-9 ]/g, " ").trim().split(/\s+/); return ((w[0] || "?").charAt(0) + (w.length > 1 ? w[1].charAt(0) : "")).toUpperCase(); }
  function ajax(method, url, body, headers) {
    return new Promise(function (ok, no) {
      var x = new XMLHttpRequest(); x.open(method, url, true); x.timeout = 45000;
      Object.keys(headers || {}).forEach(function (k) { x.setRequestHeader(k, headers[k]); });
      x.onload = function () { var d = null; try { d = JSON.parse(x.responseText); } catch (_) {} ok({ status: x.status, data: d }); };
      x.onerror = x.ontimeout = function () { no(new Error("Sem conexão.")); };
      x.send(body || null);
    });
  }

  /* ---------- API DeltaTV (login, sessão e conexão com o provedor) ---------- */
  function api(path, opt) {
    opt = opt || {}; var hd = { "Content-Type": "application/json" };
    if (S.auth && S.auth.accessToken) hd.Authorization = "Bearer " + S.auth.accessToken;
    return ajax(opt.method || "GET", API + path, opt.body ? JSON.stringify(opt.body) : null, hd).then(function (r) {
      if (r.status === 204) return null;
      if (r.status >= 400) { var e = new Error((r.data && r.data.message) || "Não foi possível concluir a operação."); e.status = r.status; throw e; }
      return r.data;
    });
  }
  var refreshing = null;
  function refresh() {
    if (!refreshing) refreshing = renew().then(function () { refreshing = null; }, function (e) { refreshing = null; throw e; });
    return refreshing;
  }
  function renew() {
    if (!S.auth || !S.auth.refreshToken) return Promise.reject(new Error("Sessão ausente"));
    return ajax("POST", API + "/session/refresh", JSON.stringify({ refreshToken: S.auth.refreshToken, installationId: S.auth.installationId }), { "Content-Type": "application/json" }).then(function (r) {
      if (r.status >= 400 || !r.data) { var e = new Error((r.data && r.data.message) || "Sessão expirada"); e.status = r.status; e.refresh = true; throw e; }
      S.auth.accessToken = r.data.tokens.accessToken; S.auth.refreshToken = r.data.tokens.refreshToken; save(S.auth);
    });
  }
  function authed(path) { return api(path).catch(function (e) { if (e.status !== 401) throw e; return refresh().then(function () { return api(path); }); }); }
  /* chamada autenticada a qualquer rota (base /api/v1/msx ou /api/v1/client), renovando a sessão no 401 */
  function call(path, opt) {
    opt = opt || {}; var base = opt.base || API;
    var go = function () {
      var hd = { "Content-Type": "application/json" }; if (S.auth && S.auth.accessToken) hd.Authorization = "Bearer " + S.auth.accessToken;
      return ajax(opt.method || "GET", base + path, opt.body ? JSON.stringify(opt.body) : null, hd).then(function (r) {
        if (r.status >= 400) { var e = new Error((r.data && r.data.message) || "Não foi possível concluir a operação."); e.status = r.status; e.code = r.data && r.data.code; throw e; }
        return r.data;
      });
    };
    return go().catch(function (e) { if (e.status !== 401 || !S.auth || !S.auth.refreshToken) throw e; return refresh().then(go); });
  }
  var CLIENT = "/api/v1/client";

  /* ---------- catálogo Xtream (via relay da API: painéis quase nunca liberam CORS para navegador) ---------- */
  function px(action, extra, tries) {
    tries = tries || 2;
    return authed("/api?action=" + action + (extra || "")).catch(function (e) {
      if (e.status && e.status < 500) throw e; /* 4xx não adianta repetir */
      if (tries > 1) return new Promise(function (ok) { setTimeout(ok, 500); }).then(function () { return px(action, extra, tries - 1); });
      throw new Error(e.status ? e.message : "Não foi possível consultar o servidor.");
    });
  }
  var ACT = { live: ["get_live_categories", "get_live_streams"], movie: ["get_vod_categories", "get_vod_streams"], series: ["get_series_categories", "get_series"] };
  function getCats(kind) {
    var k = "c" + kind; if (S.mem[k]) return Promise.resolve(S.mem[k]);
    return px(ACT[kind][0]).then(function (a) {
      var o = (Array.isArray(a) ? a : []).filter(function (c) { return c && c.category_id != null; }).map(function (c) { return { id: String(c.category_id), name: String(c.category_name || "") }; });
      return (S.mem[k] = o);
    });
  }
  /* item do catálogo; guarda também a pasta, o ano e a nota (usados nos recomendados) */
  function toItem(kind, x, cid) {
    var id = x && (kind === "series" ? x.series_id : x.stream_id); if (id == null) return null;
    var cat = x.category_id != null ? String(x.category_id) : (Array.isArray(x.category_ids) && x.category_ids.length ? String(x.category_ids[0]) : (cid || ""));
    var year = String(x.year || x.releaseDate || x.releasedate || x.release_date || "").match(/(19|20)\d\d/);
    return { kind: kind, id: String(id), title: String(x.name || ""), logo: kind === "series" ? x.cover : x.stream_icon,
      ext: kind === "movie" ? String(x.container_extension || "mp4").toLowerCase() : "", cat: cat, year: year ? year[0] : "", rating: parseFloat(x.rating) || 0 };
  }
  function toItems(kind, a, cid) { return (Array.isArray(a) ? a : []).map(function (x) { return toItem(kind, x, cid); }).filter(Boolean); }
  /* busca feita no servidor (a TV não baixa mais o catálogo inteiro): devolve no máximo 60 itens */
  function searchApi(kind, q, cid, limit) {
    return authed("/search?kind=" + kind + "&q=" + encodeURIComponent(q) + (cid ? "&category_id=" + encodeURIComponent(cid) : "") + (limit ? "&limit=" + limit : "")).then(function (r) { return toItems(kind, r && r.items); });
  }
  function getItems(kind, cid) {
    var k = "i" + kind + "_" + cid; if (S.mem[k]) return Promise.resolve(S.mem[k]);
    return px(ACT[kind][1], "&category_id=" + encodeURIComponent(cid)).then(function (a) { return (S.mem[k] = toItems(kind, a, cid)); });
  }
  /* mesmo tratamento do app Roku: tira série, numeração (T1E1, S01E02, 1x02) e qualidade do nome do episódio */
  function epName(raw, series, num) {
    var t = String(raw).replace(/\[[^\]]*\]|\.(mp4|mkv|avi|ts)$/gi, " ");
    if (t.indexOf(" ") < 0) t = t.replace(/[._]+/g, " ");
    t = t.replace(/\b(2160p|1080p|720p|480p|4k|uhd|fhd|hd|web-?dl|webrip|bluray|x26[45]|h26[45]|dublado|legendado|dual audio)\b/gi, " ");
    var name = String(series).replace(/\[[^\]]*\]|\((19|20)\d\d\)/g, "").trim().toLowerCase();
    var parts = t.split(/\(?(?:\b(?:S|T|Temp(?:orada)?)\s*\d{1,2}[\s._\-:|]*(?:E|EP|Epis[oó]dio)\s*\d{1,4}\b|\b\d{1,2}x\d{2,3}\b)\)?/i);
    var edges = /^[\s\-–:|._]+|[\s\-–:|._]+$/g;
    for (var i = parts.length - 1; i >= 0; i--) {
      var p = parts[i].replace(edges, "");
      if (name && p.toLowerCase().indexOf(name) === 0) p = p.slice(name.length);
      p = p.replace(/^\s*\((19|20)\d\d\)|\(\s*\)/g, " ").replace(/\s+/g, " ").replace(edges, "");
      if (p) return /^((e|ep|epis[oó]dio|episode)\.?\s*)?\d{1,4}$/i.test(p) ? "Episódio " + num : p;
    }
    return "Episódio " + num;
  }
  function getEpisodes(sid) {
    var k = "e" + sid; if (S.mem[k]) return Promise.resolve(S.mem[k]);
    return px("get_series_info", "&series_id=" + encodeURIComponent(sid)).then(function (d) {
      var flat = [], byId = {}, byNum = {}, eps = d && d.episodes;
      function add(list, fb) {
        if (!Array.isArray(list)) return;
        list.forEach(function (e) {
          if (!e || e.id == null) return;
          var inf = e.info || {}, season = e.season != null ? parseInt(e.season, 10) || 0 : fb, num = parseInt(e.episode_num, 10) || 0;
          var ep = { id: String(e.id), season: season, num: num, title: String(e.title || ""), ext: String(e.container_extension || "mp4").toLowerCase(),
            img: String(inf.movie_image || inf.cover_big || ""), dur: String(inf.duration || ""), plot: String(inf.plot || "") };
          /* mesmo episódio repetido pelo provedor: junta numa linha só, aproveitando a miniatura/dados de qualquer uma */
          var nk = season + "x" + num, at = byId.hasOwnProperty(ep.id) ? byId[ep.id] : (num > 0 && byNum.hasOwnProperty(nk) ? byNum[nk] : -1);
          if (at >= 0) { var kept = flat[at]; if (!kept.img) kept.img = ep.img; if (!kept.dur) kept.dur = ep.dur; if (!kept.plot) kept.plot = ep.plot; if (!kept.title) kept.title = ep.title; return; }
          flat.push(ep); byId[ep.id] = flat.length - 1; if (num > 0) byNum[nk] = flat.length - 1;
        });
      }
      if (Array.isArray(eps)) eps.forEach(function (g, i) { add(g, i + 1); });
      else if (eps && typeof eps === "object") Object.keys(eps).forEach(function (s) { add(eps[s], parseInt(s, 10) || 0); });
      flat.forEach(function (x) { x.title = epName(x.title, (d && d.info && d.info.name) || "", x.num); });
      return (S.mem[k] = flat);
    });
  }
  /* ---------- progresso dos episódios (por aparelho e conta): posição, duração e último episódio de cada série ---------- */
  function progKey() { var c = S.cfg || {}; return "deltatv-msx-prog-v1:" + c.baseUrl + ":" + c.username; }
  function progAll() { try { var o = JSON.parse(localStorage.getItem(progKey()) || "null"); return o && typeof o === "object" ? o : { ep: {}, last: {} }; } catch (_) { return { ep: {}, last: {} }; } }
  function progSave(o) { try { localStorage.setItem(progKey(), JSON.stringify(o)); } catch (_) {} }
  function progPut(ep, series, pos, dur) {
    var o = progAll(); o.ep = o.ep || {}; o.last = o.last || {};
    if (series.kind === "movie") {
      var p = dur > 0 ? Math.min(100, Math.round(pos / dur * 100)) : 0, key = "m" + series.id;
      o.ep[key] = { pos: Math.floor(pos), dur: Math.floor(dur || 0), pct: p >= 95 ? 100 : p, t: new Date().getTime() };
      if (p >= 95) delete o.last[key]; else o.last[key] = { movie: series.id, ext: series.ext, ep: key, title: series.title, logo: series.logo, t: new Date().getTime() };
      progSave(o); return;
    }
    var pct = dur > 0 ? Math.min(100, Math.round(pos / dur * 100)) : 0;
    o.ep[ep.id] = { pos: Math.floor(pos), dur: Math.floor(dur || 0), pct: pct >= 95 ? 100 : pct, t: new Date().getTime() };
    o.last[series.id] = { ep: ep.id, season: ep.season, num: ep.num, title: series.title, logo: series.logo, t: new Date().getTime() };
    progSave(o);
  }
  function progPct(o, ep) { var r = o.ep && o.ep[ep.id]; if (!r) return 0; return r.pct >= 100 ? 100 : (r.pct > 0 ? r.pct : (r.pos > 10 ? 1 : 0)); }

  /* a página aberta por https só consegue tocar provedor https (conteúdo misto); por http usa-se http */
  function streamBase() { var c = S.cfg; return (location.protocol === "https:" && /^https:/i.test(c.originalBaseUrl || "")) ? c.originalBaseUrl : c.baseUrl; }
  function kindOf(ext) { ext = String(ext || "").toLowerCase(); return ext === "m3u8" ? "hls" : ext === "ts" ? "ts" : "file"; }
  function streamUrl(section, id, ext) { var c = S.cfg; return streamBase() + "/" + section + "/" + encodeURIComponent(c.username) + "/" + encodeURIComponent(c.password) + "/" + id + "." + ext; }

  /* ---------- favoritos (salvos no aparelho, separados por conta; sem URLs nem senha) ---------- */
  function favKey() { var c = S.cfg || {}; return "deltatv-msx-fav-v1:" + c.baseUrl + ":" + c.username; }
  function favs() { try { var a = JSON.parse(localStorage.getItem(favKey()) || "[]"); return Array.isArray(a) ? a : []; } catch (_) { return []; } }
  function favIndex(list, it) { for (var i = 0; i < list.length; i++) if (list[i].kind === it.kind && list[i].id === it.id) return i; return -1; }
  function isFav(it) { return favIndex(favs(), it) >= 0; }
  function toggleFav(it) {
    var l = favs(), i = favIndex(l, it);
    if (i >= 0) l.splice(i, 1); else l.unshift({ kind: it.kind, id: it.id, title: it.title, logo: it.logo, ext: it.ext });
    try { localStorage.setItem(favKey(), JSON.stringify(l)); } catch (_) { notice("Não foi possível salvar o favorito."); return; }
    notice(i >= 0 ? "Removido dos favoritos" : "Adicionado aos favoritos"); paintFavs();
    if (S.screen === "cat" && S.kind === "fav" && !S.series) {
      var at = Array.prototype.indexOf.call($("grid").children, document.activeElement);
      showFavs(S.favTab); var g = $("grid").children; focusSoon(g[Math.min(Math.max(at, 0), g.length - 1)] || $("cats").querySelector(".on"));
    }
  }
  function paintFavs() {
    Array.prototype.forEach.call(document.querySelectorAll(".poster, .chan"), function (b) { if (b.item) b.classList.toggle("isfav", isFav(b.item)); });
    if (S.previewItem) $("pv-fav").textContent = isFav(S.previewItem) ? "★ Remover favorito" : "☆ Favoritar";
    if (S.item) $("player-fav").textContent = isFav(S.item) ? "★ Remover favorito" : "☆ Favoritar";
  }
  function favorable(b, it) { b.item = it; if (isFav(it)) b.classList.add("isfav"); }
  var FAV_TABS = [["live", "Canais"], ["movie", "Filmes"], ["series", "Séries"]];
  function showFavs(tab) {
    S.favTab = tab; var g = $("grid"); g.className = ""; var list = favs().filter(function (x) { return x.kind === tab; });
    g.innerHTML = ""; g.scrollTop = 0; list.forEach(function (it) { g.appendChild(poster(it)); });
    $("grid-title").textContent = FAV_TABS.filter(function (t) { return t[0] === tab; })[0][1];
    $("grid-count").textContent = list.length + (list.length === 1 ? " item" : " itens");
    $("cat-empty").textContent = list.length ? "" : "Nada aqui ainda. Em um canal, filme ou série, segure OK para favoritar.";
  }
  function openFavs() {
    if (!S.cfg) { notice("Conexão com o provedor indisponível."); return; }
    S.req++; S.kind = "fav"; S.series = null; S.seasons = null; S.catId = null; show("cat"); syncSearch();
    $("cat-title").textContent = "Favoritos"; $("cat-count").textContent = "";
    var box = $("cats"), all = favs(), first = FAV_TABS.filter(function (t) { return all.some(function (x) { return x.kind === t[0]; }); })[0] || FAV_TABS[0];
    box.innerHTML = "";
    FAV_TABS.forEach(function (t) { box.appendChild(catButton({ name: t[1] }, t === first, function (_c, b) { Array.prototype.forEach.call(box.children, function (x) { x.classList.remove("on"); }); b.classList.add("on"); showFavs(t[0]); })); });
    showFavs(first[0]); focusSoon($("grid").firstChild || box.querySelector(".on"));
  }

  /* ---------- telas ---------- */
  var SCREENS = ["login", "main", "cat", "live", "player"];
  function show(id) { if (id !== "player" && THEMED.due) themeSoon(400); if (S.screen === "main" && id !== "main") S.homeFocus = document.activeElement; S.screen = id; $("confirm").classList.add("hidden"); $("ov").classList.add("hidden"); SCREENS.forEach(function (n) { $(n).classList.toggle("hidden", n !== id); }); fit.w = 0; fit(); if (id !== "player" && id !== "login") setTimeout(pumpNotices, 800); }
  /* tela deitada: mesmo desenho 1280x720, esticado para a proporção real (sem faixas pretas).
     Tela em pé ou quase quadrada: layout "compact" com 480 de largura. */
  function fit() {
    var w = window.innerWidth, hh = window.innerHeight, st = $("stage"), compact = w / hh < 1.2;
    /* teclado virtual só diminui a altura: não troca o layout enquanto digita */
    if (fit.w === w && document.activeElement && document.activeElement.tagName === "INPUT") return;
    fit.w = w;
    var s = compact ? Math.min(w / 480, 1.6) : Math.min(w / 1280, hh / 720);
    st.classList.toggle("compact", compact);
    /* No player o palco NÃO é escalado: vídeo dentro de elemento com transform costuma sumir/travar em TVs (o vídeo usa camada própria).
       O palco fica em tamanho real e só o painel de controles é ampliado com zoom. */
    var pl = S.screen === "player";
    if (pl) { st.style.width = w + "px"; st.style.height = hh + "px"; st.style.transform = "none"; }
    else { st.style.width = w / s + "px"; st.style.height = hh / s + "px"; st.style.transform = "scale(" + s + ")"; }
    ["osd", "p-retry", "player-status", "player-error"].forEach(function (id) { var e = $(id); if (e) e.style.zoom = pl ? String(s) : ""; });
  }

  var ICON = {
    home: '<path d="M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10"/>', live: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
    movie: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5M16 4v5"/>', series: '<path d="M4 7h16v12H4zM8 3l4 4 4-4"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>'
  };
  function svg(name) { return '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICON[name] + "</svg>"; }
  ICON.search = '<circle cx="11" cy="11" r="7"/><path d="M16 16l5 5"/>';
  ICON.fav = '<path d="M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1L3.2 9.4l6.1-.8z"/>';
  /* menu lateral igual ao do Roku: Início, TV ao vivo, Filmes, Séries, Favoritos, Configurações */
  var MENU = [["home", "Início"], ["live", "TV ao vivo"], ["movie", "Filmes"], ["series", "Séries"], ["search", "Buscar"], ["fav", "Favoritos"], ["gear", "Configurações"]];
  function buildTiles() {
    var box = $("menu"); box.innerHTML = "";
    MENU.forEach(function (n) {
      var b = h("button", "mi f" + (n[0] === "home" ? " on" : "")); b.type = "button"; b.innerHTML = svg(n[0]) + "<span>" + n[1] + "</span>";
      b.onclick = function () { if (n[0] === "home") focusSoon(homeFirst()); else if (n[0] === "search") openSearch(); else if (n[0] === "fav") openFavs(); else if (n[0] === "gear") setPane("settings"); else openKind(n[0]); };
      box.appendChild(b);
    });
    sideFoot();
  }
  function sideFoot() { $("side-foot").textContent = THEME.name() + " v" + APPV + " • Não vendemos conteúdo"; }
  function setPane(p) {
    var wasMain = S.screen === "main", from = S.homeFocus;
    if (wasMain && S.pane === "home" && p !== "home") from = S.homeFocus = document.activeElement;
    S.req++; S.pane = p; if (p === "settings") listInfo(); if (!wasMain) show("main"); $("confirm").classList.add("hidden");
    $("home").classList.toggle("hidden", p !== "home"); $("settings").classList.toggle("hidden", p !== "settings");
    if (p === "home") { paintCont(); paintShelves(); }
    focusSoon(p === "home" ? (from && $("home").contains(from) ? from : homeFirst()) : $("st-menu").querySelector(".on") || $("st-menu").firstChild);
  }

  /* início: banner rotativo (botão Assistir/Continuar) + prateleiras "Continuar assistindo" e "Explorar" (igual ao Roku) */
  function homeFirst() { return document.querySelector("#shelves button") && visible(document.querySelector("#shelves button")) ? document.querySelector("#shelves button") : document.querySelector("#menu button"); }
  function contList() {
    var l = progAll().last || {}, out = [];
    Object.keys(l).forEach(function (id) { var r = l[id]; if (r && r.title) out.push(r.movie ? { kind: "movie", id: r.movie, ext: r.ext, title: r.title, logo: r.logo, ep: r.ep, t: r.t || 0 } : { kind: "series", id: id, title: r.title, logo: r.logo, ep: r.ep, season: r.season, num: r.num, t: r.t || 0 }); });
    out.sort(function (a, b) { return b.t - a.t; }); return out.slice(0, 10);
  }
  function paintCont() {
    if (!S.cfg) return;
    var list = contList(), box = $("cont"), o = progAll(); box.innerHTML = ""; $("cont-box").style.display = list.length ? "block" : "none";
    list.forEach(function (it) {
      var b = h("button", "wide f"), art = h("span", "art", initials(it.title)), bar = h("span", "epbar"), fill = h("i"), r = (o.ep || {})[it.ep], pct = r ? (r.pct >= 100 ? 100 : r.pct) : 0;
      b.type = "button"; logo(art, it.logo, function () {}); b.appendChild(art); b.appendChild(h("strong", "", it.title));
      b.appendChild(h("small", "", (it.kind === "movie" ? "Filme" : "T" + it.season + " • E" + it.num) + (pct >= 100 ? "  •  ASSISTIDO" : pct > 1 ? "  •  " + pct + "%" : "")));
      fill.style.width = pct + "%"; if (pct >= 100) fill.className = "done"; bar.appendChild(fill); bar.style.display = pct > 1 ? "block" : "none"; b.appendChild(bar);
      b.onclick = function () { if (it.kind === "movie") playLive.movie(it); else openFromHome(it); }; box.appendChild(b);
    });
  }
  /* abre uma série direto da Início; Voltar devolve para a Início */
  function openFromHome(s) {
    if (!S.cfg) { notice("Conexão com o provedor indisponível."); return; }
    S.req++; S.kind = "cont"; S.series = null; S.seasons = null; S.catId = null; show("cat"); syncSearch();
    ["cat-title", "cat-count", "grid-title", "grid-count", "cat-empty"].forEach(function (id) { $(id).textContent = ""; });
    $("cats").innerHTML = ""; $("grid").innerHTML = ""; openSeries({ kind: "series", id: s.id, title: s.title, logo: s.logo });
  }
  /* prateleiras da tela inicial do Roku: Eventos de hoje, TV ao vivo, Streamings e estúdios */
  var BRANDS = [["Netflix", /netflix/i, "#e8434f", "netflix"], ["Disney+", /disney/i, "#1673e6", "disney"], ["Prime Video", /prime|amazon/i, "#0aa5c2", "prime"], ["Max", /\bhbo\b|\bmax\b/i, "#5b35d5", "max"], ["Globoplay", /globoplay/i, "#f0522d", "globoplay"], ["Apple TV+", /apple/i, "#3a3f55", "appletv"], ["Paramount+", /paramount/i, "#1b5cff", "paramount"]];
  var TVS = [["SporTV", /sportv/i], ["ESPN", /espn/i], ["Premiere", /premiere(?![a-z])/i], ["TNT", /\btnt\b/i], ["CazéTV", /caz[eé] ?tv/i], ["Globo", /globo(?!play)/i], ["Band", /\bband\b/i], ["Record", /record/i], ["Combate", /combate/i]];
  function channelName(t) { for (var i = 0; i < TVS.length; i++) if (TVS[i][1].test(t)) return TVS[i][0]; return ""; }
  function shelf(id, title) {
    var w = $(id); if (!w) { w = h("div", "shelf"); w.id = id; $("shelves").insertBefore(w, $("sh-load")); }
    w.innerHTML = ""; w.appendChild(h("h3", "", title)); var r = h("div", "row"); w.appendChild(r); return r;
  }
  function tile(cls, title, color, on) { var b = h("button", "tile f " + cls); b.type = "button"; if (color) b.style.background = color; b.appendChild(h("strong", "", title)); b.onclick = on; return b; }
  function liveShelf(title, id, re, limit, make) {
    return getCats("live").then(function (cats) {
      var pick = cats.filter(function (c) { return re.test(c.name); }).slice(0, limit);
      return Promise.all(pick.map(function (c) { return getItems("live", c.id).then(function (l) { return { cat: c, list: l }; }, function () { return { cat: c, list: [] }; }); }));
    }).then(function (groups) { var els = []; groups.forEach(function (g) { g.list.forEach(function (it) { var e = make(it, g); if (e && els.length < 14) els.push(e); }); }); if (els.length) { var r = shelf(id, title); els.forEach(function (e) { r.appendChild(e); }); } });
  }
  /* "TV ao vivo" como no Roku: canais conhecidos procurados na lista inteira; Globo/SBT/Record da praça (Maranhão) primeiro */
  var OPEN = [[/\b(globo|mirante)\b(?! ?(news|play|filmes))/i, 3], [/\bsbt\b/i, 1], [/\brecord(?! ?news)/i, 1], [/\bband\b(?! ?(sports|news))/i, 1], [/rede ?tv/i, 1], [/globo ?news/i, 1], [/\bcnn\b/i, 1], [/sportv/i, 2], [/\bespn\b/i, 2], [/premiere(?![a-z])/i, 2]];
  var REGION = /mirante|maranh|\bma\b|s[aã]o lu[ií]s|imperatriz|balsas|bacabal|timon|cocais/i;
  function score(n) { return (REGION.test(n) ? 100 : 0) + (/fhd/i.test(n) ? 3 : /\bhd\b/i.test(n) ? 2 : 0) - (/4k|h265|hevc|\bsd\b|alt\b/i.test(n) ? 4 : 0); }
  function tvShelf() {
    var names = ["globo", "mirante", "sbt", "record", "band", "redetv", "cnn", "sportv", "espn", "premiere"];
    return Promise.all(names.map(function (n) { return searchApi("live", n, "", 150).catch(function () { return []; }); })).then(function (parts) {
      var all = [].concat.apply([], parts).map(function (it) { return { stream_id: it.id, name: it.title, stream_icon: it.logo }; });
      var found = OPEN.map(function () { return {}; });
      (Array.isArray(all) ? all : []).forEach(function (c) {
        if (!c || c.stream_id == null) return; var raw = String(c.name || "");
        for (var i = 0; i < OPEN.length; i++) if (OPEN[i][0].test(raw)) {
          var title = raw.replace(/\[[^\]]*\]|\b(4k|uhd|fhd|hd|sd|h265|hevc)\b/gi, " ").replace(/\s+/g, " ").replace(/^[\s|:\-]+|[\s|:\-]+$/g, ""), k = title.toLowerCase(), sc = score(raw);
          if (title && (!found[i][k] || found[i][k].sc < sc)) found[i][k] = { sc: sc, it: { kind: "live", id: String(c.stream_id), title: title, logo: c.stream_icon, ext: "" } };
          break;
        }
      });
      var list = [];
      found.forEach(function (g, i) { Object.keys(g).map(function (k) { return g[k]; }).sort(function (x, y) { return y.sc - x.sc || x.it.title.localeCompare(y.it.title, undefined, { numeric: true }); }).slice(0, OPEN[i][1]).forEach(function (x) { list.push(x.it); }); });
      if (!list.length) return;
      var row = shelf("sh-tv", "TV ao vivo");
      list.forEach(function (it) { var b = tile("tv", it.title, "", function () { playLive(it); }), art = h("span", "art", initials(it.title)); logo(art, it.logo, function () {}); b.appendChild(art); row.appendChild(b); });
    });
  }
  playLive.movie = function (it) { play(it.title, [cand("movie", it.id, it.ext || "mp4")], false, it); };
  function catShelves() {
    var kinds = [["movie", "Filmes"], ["series", "Séries"]];
    return Promise.all(kinds.map(function (k) { return getCats(k[0]); })).then(function (all) {
      var chain = Promise.resolve(), genres = [];
      kinds.forEach(function (k, i) {
        all[i].slice(0, 2).forEach(function (c, n) {
          chain = chain.then(function () { return getItems(k[0], c.id); }).then(function (list) {
            if (!list.length) return; var row = shelf("sh-" + k[0] + n, c.name + " · " + k[1]);
            list.slice(0, 14).forEach(function (it) { row.appendChild(poster(it)); });
          }).catch(function () {});
        });
        all[i].slice(2, 14).forEach(function (c) { genres.push(tile("genre", c.name, "", function () { openKind(k[0], c.id); })); });
      });
      return chain.then(function () { if (!genres.length) return; var row = shelf("sh-gen", "Explore por categoria"); genres.forEach(function (g) { row.appendChild(g); }); });
    });
  }
  /* eventos sem emissora: procura os dois times no guia (EPG) dos canais de esporte */
  function epgChannels() {
    var pend = Array.prototype.filter.call(document.querySelectorAll("#sh-ev .tile"), function (b) { return !b.querySelector(".ch"); });
    if (!pend.length) return;
    return Promise.all(["sportv", "espn", "premiere", "tnt"].map(function (n) { return searchApi("live", n, "", 8).catch(function () { return []; }); })).then(function (parts) {
      var chans = [].concat.apply([], parts).filter(function (c) { return /sportv|\bespn\b|premiere(?![a-z])|\btnt\b/i.test(c.title); }).slice(0, 14);
      return chans.reduce(function (chain, c) {
        return chain.then(function () { return px("get_short_epg", "&stream_id=" + c.id + "&limit=6"); }).then(function (d) {
          var text = plain(((d && d.epg_listings) || []).map(function (e) { return text64(e.title) + " " + text64(e.description); }).join(" "));
          pend.forEach(function (b) {
            if (b.querySelector(".ch")) return;
            var t = plain(b.querySelector("strong").textContent).split(" x "); if (t.length !== 2) return;
            if (t.every(function (n) { var w = n.trim().split(" ").filter(function (v) { return v.length > 3; }).pop() || n.trim(); return w && text.indexOf(w) >= 0; })) b.querySelector(".chips").appendChild(h("i", "ch", channelName(c.title)));
          });
        }).catch(function () {});
      }, Promise.resolve());
    });
  }
  function paintShelves() {
    if (!S.cfg) return; var key = S.cfg.baseUrl + S.cfg.username; if (paintShelves.key === key && Date.now() - paintShelves.at < 1800000) return;
    paintShelves.key = key; paintShelves.at = Date.now();
    var retry = function () { paintShelves.key = null; };
    Array.prototype.slice.call(document.querySelectorAll(".shelf")).forEach(function (e) { e.parentNode.removeChild(e); });
    var none = function () {};
    loading(true);
    liveShelf("Eventos de hoje · jogos e lutas", "sh-ev", /jogos|eventos|ppv|futebol|ufc|lutas/i, 4, function (it, g) {
      var m = it.title.match(/([A-Za-zÀ-ÿ0-9.' ]+?)\s+(?:x|vs\.?)\s+([A-Za-zÀ-ÿ0-9.' ]+)/i); if (!m) return null;
      var time = it.title.match(/\b([01]?\d|2[0-3])[:h]([0-5]\d)/), now = new Date(), diff = time ? now.getHours() * 60 + now.getMinutes() - (+time[1] * 60 + +time[2]) : null;
      if (diff !== null && diff > 150) return null;
      var b = tile("ev", m[1].replace(/^\s*\d+[h:]\d*\s*/, "").trim() + " x " + m[2].replace(/\s*\d{1,2}[h:]\d*.*$/, "").trim(), "", function () { playLive(it); });
      var ch = channelName(it.title) || channelName(g.cat.name), chips = h("span", "chips");
      if (diff !== null) chips.appendChild(h("i", diff >= 0 ? "live" : "", diff >= 0 ? "AO VIVO" : time[1] + ":" + time[2]));
      if (ch) chips.appendChild(h("i", "ch", ch));
      b.appendChild(chips); b.appendChild(h("small", "", g.cat.name)); return b;
    }).catch(none).then(function () {
      return tvShelf().catch(retry);
    }).catch(none).then(function () { return Promise.all([getCats("series"), getCats("movie")]); }).then(function (r) {
      var els = [];
      BRANDS.forEach(function (br) {
        ["series", "movie"].some(function (kind, i) { var c = r[i].filter(function (x) { return br[1].test(x.name); })[0]; if (!c) return false; var b = tile("br", br[0], br[2], function () { openKind(kind, c.id); }); b.appendChild(h("span", "chips", kind === "series" ? "SÉRIES" : "FILMES")); b.setAttribute("aria-label", br[0]); b.style.backgroundImage = "url(/img/plat-" + br[3] + ".jpg)"; b.style.backgroundSize = "cover"; b.style.backgroundPosition = "center"; b.style.backgroundRepeat = "no-repeat"; els.push(b); return true; });
      });
      if (els.length) { var row = shelf("sh-br", "Streamings e estúdios"); els.forEach(function (e) { row.appendChild(e); }); }
    }).catch(none).then(catShelves).catch(none).then(function () { loading(false); }).then(epgChannels).catch(none);
  }
  function buildHome() {
  }

  /* filmes / séries / ao vivo */
  function catButton(c, on, fn) { var b = h("button", "cat f" + (on ? " on" : ""), c.name); b.type = "button"; b.onclick = function () { fn(c, b); }; return b; }
  /* pesquisa dentro da aba (Ao vivo / Filmes / Séries): consulta o servidor e mostra o resultado no lugar da pasta; vazio volta à pasta */
  var QT = null;
  function qBox() { return S.kind === "live" ? $("live-q") : $("cat-q"); }
  function syncSearch() {
    var on = (S.screen === "cat" && !S.series && (S.kind === "movie" || S.kind === "series")) ;
    $("cat-q").classList.toggle("hidden", !on); $("live-q").classList.toggle("hidden", S.screen !== "live");
  }
  function runTabSearch(immediate) {
    clearTimeout(QT); var kind = S.kind, box = qBox(), q = box.value.trim(), live = kind === "live";
    if (kind !== "live" && kind !== "movie" && kind !== "series") return;
    var go = function () {
      var mine = ++S.sq, empty = live ? $("live-empty") : $("cat-empty"), host = live ? $("chans") : $("grid");
      if (q.length < 2) {
        if (q.length === 0 && S.searching) { S.searching = false; var cur = S.lastCat || (S.cats[0] && { id: S.cats[0].id, name: S.cats[0].name }); if (cur) loadCat(cur.id, cur.name); }
        else if (q.length) empty.textContent = "Digite pelo menos 2 letras.";
        return;
      }
      S.searching = true; S.catId = null; S.req++; var req = S.req;
      host.innerHTML = ""; host.className = ""; empty.textContent = "Procurando..."; if (!live) { $("grid-title").textContent = "Resultados para “" + q + "”"; $("grid-count").textContent = ""; }
      searchApi(kind, q, "", 150).then(function (rows) {
        if (mine !== S.sq || req !== S.req || S.kind !== kind) return;
        S.rows = rows; S.shown = 0; empty.textContent = rows.length ? "" : "Nada encontrado para “" + q + "”.";
        if (!live) $("grid-count").textContent = rows.length + (rows.length === 1 ? " item" : " itens"); else if (rows[0]) preview(rows[0]);
        more();
      }).catch(function (e) { if (mine === S.sq) empty.textContent = e.message || "Não foi possível pesquisar agora."; });
    };
    if (immediate) go(); else QT = setTimeout(go, 450);
  }
  ["cat-q", "live-q"].forEach(function (id) {
    var el = $(id);
    el.addEventListener("input", function () { runTabSearch(false); });
    el.addEventListener("keydown", function (e) { if (e.keyCode === 13) { e.preventDefault(); runTabSearch(true); var l = qBox() === $("live-q") ? $("chans") : $("grid"); setTimeout(function () { if (l.firstChild && l.firstChild.focus) { el.blur(); l.firstChild.focus(); } }, 400); } });
  });
  function openKind(kind, want) {
    if (!S.cfg) { notice("Conexão com o provedor indisponível."); return; }
    S.kind = kind; S.series = null; S.seasons = null; S.catId = null; S.searching = false; S.sq = (S.sq || 0) + 1; $("cat-q").value = $("live-q").value = ""; var req = ++S.req; S.previewItem = null; $("pv-art").innerHTML = ""; $("pv-name").textContent = ""; $("pv-play").onclick = null;
    var live = kind === "live"; show(live ? "live" : "cat"); syncSearch();
    var box = live ? $("lcats") : $("cats"), empty = live ? $("live-empty") : $("cat-empty");
    box.innerHTML = ""; empty.textContent = "Carregando..."; (live ? $("chans") : $("grid")).innerHTML = "";
    if (!live) { $("cat-title").textContent = kind === "movie" ? "Filmes" : "Séries"; $("grid-title").textContent = ""; $("grid-count").textContent = ""; }
    getCats(kind).then(function (cats) {
      if (req !== S.req) return;
      S.cats = cats; empty.textContent = cats.length ? "" : "Nenhuma categoria encontrada.";
      (live ? $("live-count") : $("cat-count")).textContent = cats.length + (cats.length === 1 ? " categoria" : " categorias");
      cats.forEach(function (c, i) { box.appendChild(catButton(c, i === 0, function (cc, b) { Array.prototype.forEach.call(box.children, function (x) { x.classList.remove("on"); }); b.classList.add("on"); qBox().value = ""; S.searching = false; S.sq++; loadCat(cc.id, cc.name); })); });
      var at = 0; cats.forEach(function (c, i) { if (c.id === want) at = i; });
      if (at) { box.firstChild.classList.remove("on"); box.children[at].classList.add("on"); }
      if (cats.length) { loadCat(cats[at].id, cats[at].name); focusSoon(box.children[at]); }
    }).catch(function (e) { if (req === S.req) empty.textContent = e.message; });
  }
  function loadCat(cid, name) {
    S.catId = cid; S.lastCat = { id: cid, name: name }; var req = S.req, live = S.kind === "live", empty = live ? $("live-empty") : $("cat-empty");
    (live ? $("chans") : $("grid")).innerHTML = ""; $("grid").className = ""; empty.textContent = "Carregando...";
    if (!live) { $("grid-title").textContent = name; $("grid-count").textContent = ""; }
    getItems(S.kind, cid).then(function (rows) {
      if (req !== S.req || S.catId !== cid) return; S.rows = rows; S.shown = 0; empty.textContent = rows.length ? "" : "Nenhum conteúdo nesta categoria.";
      if (!live) $("grid-count").textContent = rows.length + (rows.length === 1 ? " item" : " itens"); else if (rows[0]) preview(rows[0]);
      more();
    }).catch(function (e) { empty.textContent = e.message; });
  }
  function logo(box, src, ph) {
    var u = imgSrc(src); if (!u) { ph(); return; }
    var img = document.createElement("img"); img.alt = ""; img.setAttribute("referrerpolicy", "no-referrer"); img.onerror = function () { if (img.parentNode) img.parentNode.removeChild(img); ph(); }; img.src = u; box.appendChild(img);
  }
  function more() {
    var live = S.kind === "live", host = live ? $("chans") : $("grid"), old = host.querySelector(".more"); if (old) host.removeChild(old);
    S.rows.slice(S.shown, S.shown + PAGE).forEach(function (it) { host.appendChild(live ? chanRow(it) : poster(it)); }); S.shown += PAGE;
    if (S.shown < S.rows.length) { var b = h("button", "btn more f", "Carregar mais"); b.type = "button"; b.onclick = function () { more(); var n = host.children[S.shown - PAGE]; if (n) n.focus(); }; host.appendChild(b); }
  }
  /* ---------- detalhes e busca (telas do app Roku) ---------- */
  function openOv(cls) { var o = $("ov"); if (o.classList.contains("hidden")) openOv.from = document.activeElement; o.innerHTML = ""; o.className = cls; return o; }
  function closeOv() { $("ov").classList.add("hidden"); focusSoon(openOv.from); }
  function button(cls, txt, on) { var b = h("button", "btn f " + cls, txt); b.type = "button"; b.onclick = on; return b; }

  /* ---------- TMDB: capa, banner, sinopse, nota, elenco (o servidor faz a busca; o token do TMDB nunca vem para a TV) ---------- */
  var TM = { off: false, mem: {}, season: {} }; try { TM.off = localStorage.getItem("deltatv-msx-tmdb-off") === "1"; } catch (_) {}
  /* imagens do TMDB: http:// no app só-HTTP do MSX (igual ao resto das imagens); https:// se a própria página foi aberta por HTTPS */
  /* imagens do TMDB passam pelo servidor do app (mesmo endereço/protocolo da página): a TV não precisa falar HTTPS com image.tmdb.org */
  function imgSrc(u) {
    var m = String(u || "").match(/image\.tmdb\.org\/t\/p\/(w\d+)\/([A-Za-z0-9_-]+\.(?:jpg|png))$/);
    if (m) return API + "/tmdb/img/" + m[1] + "/" + m[2];
    return location.protocol === "https:" ? String(u || "") : http(u);
  }
  function cleanTitle(t) {
    return String(t || "").replace(/\[[^\]]*\]/g, " ").replace(/\.(mp4|mkv|avi|ts)$/i, " ")
      .replace(/\b(2160p|1080p|720p|480p|4k|uhd|fhd|hd|sd|web-?dl|webrip|blu-?ray|dublado|legendado|dual audio)\b/gi, " ")
      .replace(/\(\s*(19|20)\d\d\s*\)/g, " ").replace(/\s+/g, " ").replace(/^[\s:\-–|]+|[\s:\-–|]+$/g, "") || String(t || "");
  }
  function tmdbFind(kind, title) {
    if (TM.off) return Promise.resolve(null);
    var k = kind + "|" + plain(title); if (TM.mem.hasOwnProperty(k)) return Promise.resolve(TM.mem[k]);
    return authed("/tmdb/details?kind=" + kind + "&title=" + encodeURIComponent(String(title).slice(0, 200))).then(function (r) { return (TM.mem[k] = (r && r.details) || null); }, function (e) {
      if (e.status === 503) TM.off = true; /* TMDB não configurado no servidor: para de perguntar */
      return null;
    });
  }
  function fmtDur(min) { min = Math.round(min) || 0; if (!min) return ""; return min >= 60 ? Math.floor(min / 60) + "h" + (min % 60 ? " " + ("0" + min % 60).slice(-2) + "min" : "") : min + " min"; }
  /* campos úteis do painel Xtream (filme: get_vod_info, série: get_series_info) */
  function provInfo(d) {
    var i = (d && d.info) || {}, secs = parseInt(i.duration_secs, 10) || 0, run = parseInt(i.episode_run_time, 10) || 0;
    return { year: String(i.releasedate || i.releaseDate || i.release_date || "").slice(0, 4), genre: String(i.genre || ""), dur: secs ? Math.round(secs / 60) : run,
      rating: parseFloat(i.rating) > 0 ? String(parseFloat(i.rating)) : "", plot: String(i.plot || i.description || ""), director: String(i.director || ""), cast: String(i.cast || i.actors || ""),
      backdrop: [].concat(i.backdrop_path || [])[0] || "", cover: i.movie_image || i.cover || "" };
  }
  function lateImg(box, url, front) {
    var u = imgSrc(url); if (!u) return; var im = document.createElement("img"); im.alt = ""; im.setAttribute("referrerpolicy", "no-referrer");
    im.onload = function () { if (!box.parentNode) return; if (front) { Array.prototype.slice.call(box.querySelectorAll("img")).forEach(function (x) { box.removeChild(x); }); box.appendChild(im); } else box.insertBefore(im, box.firstChild); };
    im.src = u;
  }

  /* tela de informações (filme e série) no desenho do app Roku: banner à direita, capa, título, linha de dados, sinopse, créditos e botões */
  function openInfo(it) {
    var series = it.kind === "series", o = openOv("info"), name = cleanTitle(it.title), prov = null, tm = null, tmCtl = { done: false };
    o.style.backgroundImage = "";
    var bd = h("div", "ibd"), cover = h("span", "cover", initials(it.title)), box = h("div", "body"), kind = h("p", "kind", series ? "SÉRIE" : "FILME"), title = h("h1", "", name),
      meta = h("p", "meta"), tag = h("p", "tag"), plot = h("p", "plot"), dir = h("p", "cred"), cast = h("p", "cred"), acts = h("div", "acts"), credit = h("p", "tmdb", "Informações e imagens: TMDB"), rec = h("div", "recs"), recHd = h("h3", "", "Recomendados para você"), recName = h("span", "rn"), recRow = h("div", "rrow");
    function alive() { return bd.parentNode === $("ov") && !$("ov").classList.contains("hidden"); }
    var prog = progAll(), last = series ? (prog.last || {})[it.id] : null, mv = !series ? (prog.ep || {})["m" + it.id] : null, resume = series ? !!last : !!(mv && mv.pct > 1 && mv.pct < 100);
    var fav = button("", isFav(it) ? "★ Favorito" : "☆ Favoritar", function () { toggleFav(it); fav.textContent = isFav(it) ? "★ Favorito" : "☆ Favoritar"; });
    var go = button("primary", series ? (last ? "▶ Continuar T" + last.season + " • E" + last.num : "▶ Temporadas e episódios") : (resume ? "▶ Continuar (" + mv.pct + "%)" : "▶ Assistir"), function () {
      $("ov").classList.add("hidden"); if (openOv.from) openOv.from.focus();
      if (!series) play(it.title, [cand("movie", it.id, it.ext || "mp4")], false, it);
      else if (S.screen === "cat" && !S.series) openSeries(it); else openFromHome(it);
    });
    logo(cover, it.logo, function () {});
    acts.appendChild(go); acts.appendChild(fav); acts.appendChild(button("", "← Voltar", closeOv));
    [kind, title, meta, tag, plot, dir, cast].forEach(function (e) { box.appendChild(e); });
    recHd.appendChild(recName); rec.appendChild(recHd); rec.appendChild(recRow); rec.style.display = "none";
    o.appendChild(bd); o.appendChild(cover); o.appendChild(box); o.appendChild(acts); o.appendChild(credit); o.appendChild(rec); focusSoon(go);

    /* o TMDB, quando responde, tem prioridade; o painel do provedor só completa o que faltar (igual ao Roku) */
    function paint() {
      var p = prov || {}, t = tm || {}, parts = [], year = t.year || p.year, genre = (t.genres && t.genres.length ? t.genres.slice(0, 3).join(", ") : p.genre), dur = t.runtime || p.dur, rate = t.rating || p.rating;
      meta.innerHTML = "";
      function add(txt, cls) { if (!txt) return; var s = h("span", cls || "", txt); meta.appendChild(s); }
      if (t.age) add(t.age === "L" ? "Livre" : t.age, "age");
      if (year) parts.push(year); if (genre) parts.push(genre); if (series && t.seasons) parts.push(t.seasons + (t.seasons === 1 ? " temporada" : " temporadas")); if (dur) parts.push(fmtDur(dur) + (series ? " por ep." : ""));
      parts.forEach(function (x, n) { if (n || meta.firstChild) meta.appendChild(h("i", "sep", "•")); add(x); });
      if (rate) { if (meta.firstChild) meta.appendChild(h("i", "sep", "•")); add("★ " + rate, "rate"); }
      tag.textContent = t.tagline || ""; plot.textContent = t.overview || p.plot || (prov || tm ? "" : "Carregando detalhes...");
      var dn = t.director || p.director, cs = t.cast || p.cast;
      dir.innerHTML = cast.innerHTML = ""; if (dn) { dir.appendChild(h("b", "", (t.director ? t.directorLabel : "Direção") + ": ")); dir.appendChild(document.createTextNode(dn)); }
      if (cs) { cast.appendChild(h("b", "", "Elenco: ")); cast.appendChild(document.createTextNode(cs)); }
    }
    /* recomendados: primeiro os do TMDB que existem na lista, depois títulos parecidos de todas as pastas */
    var cats = [], shownRecs = "";
    function renderRecs() {
      if (!alive()) return;
      var list = recommend(it, tm, poolOf(it.kind), cats, 10), sig = list.map(function (x) { return x.id; }).join(",");
      if (sig === shownRecs) return; shownRecs = sig;
      var at = Array.prototype.indexOf.call(recRow.querySelectorAll(".poster"), document.activeElement);
      recRow.innerHTML = ""; recName.textContent = ""; rec.style.display = list.length ? "block" : "none";
      list.forEach(function (x, n) {
        var wrap = h("span", "rc"), b = poster(x);
        wrap.appendChild(h("i", "no", String(n + 1))); b.title = x.title; b.addEventListener("focus", function () { recName.textContent = cleanTitle(x.title); });
        wrap.appendChild(b); recRow.appendChild(wrap);
      });
      if (at >= 0) { var p = recRow.querySelectorAll(".poster"); if (p.length) p[Math.min(at, p.length - 1)].focus(); else go.focus(); }
    }
    function loadRecs() {
      getCats(it.kind).catch(function () { return []; }).then(function (c) {
        cats = c; renderRecs(); /* já mostra com o que está na memória */
        return it.cat ? getItems(it.kind, it.cat).then(renderRecs) : null; /* só a pasta do título (nada de baixar o catálogo todo) */
      }).catch(function () {});
    }
    var hasBanner = false;
    function banner(url, soft) {
      var u = imgSrc(String(url || "").replace("image.tmdb.org/t/p/w780/", "image.tmdb.org/t/p/w1280/")); if (!u || (hasBanner && soft)) return; var im = new Image();
      im.onload = function () { if (!alive() || (hasBanner && soft)) return; if (!soft) hasBanner = true; bd.style.backgroundImage = 'url("' + u.replace(/"/g, "%22") + '")'; bd.className = "ibd on" + (soft ? " soft" : ""); o.classList.add("hasbd"); };
      im.src = u;
    }
    paint();
    /* rota do painel desativada ou vazia: a tela continua funcionando só com o TMDB (e vice-versa) */
    var pv = series ? px("get_series_info", "&series_id=" + encodeURIComponent(it.id)) : px("get_vod_info", "&vod_id=" + encodeURIComponent(it.id));
    pv.then(function (d) { if (!alive()) return; prov = provInfo(d); if (prov.backdrop && !tmCtl.done) banner(prov.backdrop); if (prov.cover && !it.logo) lateImg(cover, prov.cover, true); paint(); }).catch(function () { paint(); });
    tmdbFind(it.kind, it.title).then(function (d) {
      tmCtl.done = true; if (!alive()) return;
      loadRecs();
      if (!d) { if (prov && prov.backdrop) banner(prov.backdrop); else if (prov && prov.cover) banner(prov.cover, true); else if (it.logo) banner(it.logo, true); return; }
      tm = d; paint(); credit.style.display = "block";
      if (d.backdrop) banner(d.backdrop); else if (prov && prov.backdrop) banner(prov.backdrop); else if (d.poster) banner(d.poster, true);
      if (d.poster) lateImg(cover, d.poster, true);
      renderRecs();
    });
  }
  /* todos os itens já carregados na memória de um tipo (categorias abertas e lista completa) */
  function poolOf(kind) {
    var seen = {}, out = []; Object.keys(S.mem).forEach(function (k) {
      if (k.indexOf("i" + kind + "_") === 0 || k === "all" + kind) S.mem[k].forEach(function (x) { if (x && !seen[x.id]) { seen[x.id] = 1; out.push(x); } });
    }); return out;
  }
  /* chave de comparação: sem acento, símbolos, qualidade/ano e (opcional) prefixo de idioma/país do provedor ("PT - ", "BR | ") */
  function baseName(t) {
    return cleanTitle(t).replace(/\(\s*(l|leg|dub|cam|nacional)\s*\)/gi, " ").replace(/\s*[\-–|]\s*(19|20)\d\d\s*$/, "").replace(/\s+/g, " ").trim();
  }
  function key(t, strip) { var c = baseName(t); if (strip) c = c.replace(/^[A-Za-z]{2,3}\s*[|:\-–]\s+/, ""); return plain(c).replace(/[^a-z0-9]/g, ""); }
  function yearFrom(x) { if (x.year) return +x.year; var m = String(x.title).match(/[(\[\-–|]\s*((19|20)\d\d)\s*[)\]]?\s*$|\(\s*((19|20)\d\d)\s*\)/); return m ? +(m[1] || m[3]) : 0; }
  /* "franquia": o nome antes de ":" / " - " e sem o número da continuação */
  function saga(t) {
    var c = baseName(t).replace(/^[A-Za-z]{2,3}\s*[|:\-–]\s+/, "").split(/\s*:\s*|\s+[\-–]\s+/)[0];
    var k = plain(c).replace(/\s+(\d{1,2}|ii|iii|iv|v|vi|vii|viii|ix)$/, "").replace(/[^a-z0-9]/g, "");
    return k.length >= 4 ? k : "";
  }
  var ADULT = /adult|xxx|\+\s*18|18\s*\+|er[oó]tic|porn/i, KIDS = /infantil|kids|crian|desenho|anima[cç]/i, HEAVY = /terror|horror|crime|guerra|suspense|policial/i;
  var GENRES = [[/a[cç][aã]o|action/, /a[cç][aã]o|action/], [/aventura/, /aventura|adventure/], [/anima/, /anima|infantil|kids|desenho/], [/com[eé]dia/, /com[eé]dia|comedy/],
    [/crime/, /crime|policial/], [/document/, /document/], [/drama/, /drama/], [/fam[ií]lia/, /fam[ií]lia|infantil|kids/], [/fantasia|fantasy/, /fantasia|fantasy/], [/terror|horror/, /terror|horror/],
    [/mist[eé]rio/, /mist[eé]rio|suspense/], [/romance/, /romance/], [/fic[cç][aã]o|sci-fi/, /fic[cç][aã]o|sci-?fi/], [/thriller|suspense/, /suspense|thriller/], [/guerra|war/, /guerra/], [/faroeste|western/, /faroeste|western/]];
  function mix(t) { var n = 0, i; for (i = 0; i < t.length; i++) n = (n * 31 + t.charCodeAt(i)) % 100003; return n / 100003; }

  /* recomendados do TMDB que existem na lista + completa com a própria lista (mesma franquia, gênero e pasta, de todas as pastas) */
  function recommend(it, tm, pool, cats, max) {
    var self = pool.filter(function (x) { return x.id === it.id; })[0] || it;
    var names = {}; (cats || []).forEach(function (c) { names[c.id] = c.name; });
    var myCat = self.cat ? names[self.cat] || "" : "", genres = plain(((tm && tm.genres) || []).join(" "));
    var adultOk = ADULT.test(myCat), kid = KIDS.test(myCat) || /anima|fam[ií]lia/.test(genres) || !!(tm && tm.age === "L");
    var idx = {}, out = [], used = {}, usedKey = {}, perCat = {};
    var safe = pool.filter(function (x) { var c = names[x.cat] || ""; return adultOk || !(ADULT.test(c) || ADULT.test(x.title)); });
    safe.forEach(function (x) { [key(x.title), key(x.title, true)].forEach(function (k, n) { if (k && !(n && k === key(x.title))) (idx["$" + k] || (idx["$" + k] = [])).push(x); }); });
    usedKey["$" + key(it.title, true)] = 1; used[it.id] = 1;
    if (tm && tm.title) usedKey["$" + key(tm.title, true)] = 1;
    function push(x, logoUrl) {
      var k = "$" + key(x.title, true); if (used[x.id] || usedKey[k] || out.length >= max) return false;
      used[x.id] = 1; usedKey[k] = 1; out.push({ kind: x.kind, id: x.id, title: x.title, ext: x.ext, logo: logoUrl || x.logo }); return true;
    }
    ((tm && tm.recs) || []).forEach(function (r) {
      var done = false;
      [r.title, r.original].forEach(function (n) {
        var list = n && idx["$" + key(n)]; if (done || !list) return;
        list.forEach(function (x) { var y = yearFrom(x); if (!done && !(r.year && y && Math.abs(y - r.year) > 1)) done = push(x, r.poster); }); /* ano diferente = refilmagem */
      });
    });
    if (out.length >= max) return out;

    var sagas = {}; [it.title, tm && tm.title].forEach(function (t) { var k = t ? saga(t) : ""; if (k) sagas["$" + k] = 1; });
    var wanted = GENRES.filter(function (g) { return g[0].test(genres); }).map(function (g) { return g[1]; });
    var year = +((tm && tm.year) || yearFrom(self) || 0), catScore = {};
    Object.keys(names).forEach(function (id) {
      var n = plain(names[id]), s = 0; wanted.forEach(function (re) { if (re.test(n)) s += 3; });
      catScore[id] = Math.min(s, 6);
    });
    var ranked = [];
    safe.forEach(function (x) {
      var c = names[x.cat] || "", isSaga = !!sagas["$" + saga(x.title)];
      var fit = (catScore[x.cat] || 0) + (self.cat && x.cat === self.cat ? 4 : 0);
      if (kid && !isSaga && (HEAVY.test(c) || !(KIDS.test(c) || /fam[ií]lia/i.test(c)))) return;
      if (!fit && !isSaga) return;
      var y = yearFrom(x), score = (isSaga ? 20 : 0) + fit + Math.min(x.rating || 0, 10) / 4 + (year && y && Math.abs(y - year) <= 4 ? 1.5 : 0) + (x.logo ? 0.5 : 0) + mix(it.id + ":" + x.id) * 1.5;
      ranked.push({ x: x, score: score, saga: isSaga });
    });
    ranked.sort(function (a, b) { return b.score - a.score; });
    var later = [];
    ranked.forEach(function (r) {
      var c = "$" + r.x.cat; if (!r.saga && (perCat[c] || 0) >= 4) { later.push(r); return; } /* no máximo 4 por pasta, para variar */
      if (push(r.x) && !r.saga) perCat[c] = (perCat[c] || 0) + 1;
    });
    later.forEach(function (r) { push(r.x); });
    return out;
  }
  function openSearch() {
    if (!S.cfg) { notice("Conexão com o provedor indisponível."); return; }
    var o = openOv("search"), input = h("input", "f"), out = h("div", "results"), run; o.style.backgroundImage = "";
    input.placeholder = "Nome do canal, filme ou série"; input.maxLength = 60;
    run = function () {
      var q = plain(input.value.trim()); if (q.length < 2) { out.textContent = input.value.trim() ? "Digite pelo menos 2 letras." : ""; return; }
      out.textContent = "Procurando...";
      var mine = ++run.n;
      Promise.all(["live", "movie", "series"].map(function (kind) { return searchApi(kind, q, "", 14).catch(function () { return null; }); })).then(function (r) {
        if (mine !== run.n || !o.parentNode) return;
        if (r.every(function (l) { return l === null; })) { out.textContent = "Não foi possível pesquisar agora. Tente de novo."; return; }
        r = r.map(function (l) { return l || []; });
        out.innerHTML = "";
        r.forEach(function (list, k) {
          var found = list.slice(0, 14); if (!found.length) return;
          var row = h("div", "row"); out.appendChild(h("h3", "", ["TV ao vivo", "Filmes", "Séries"][k])); out.appendChild(row);
          found.forEach(function (it) {
            var b = h("button", "tile res f"), a = h("span", "art", initials(it.title)); b.type = "button"; logo(a, it.logo, function () {}); b.appendChild(a); b.appendChild(h("strong", "", it.title));
            b.onclick = function () { if (it.kind === "movie" || it.kind === "series") openInfo(it); else { $("ov").classList.add("hidden"); if (openOv.from) openOv.from.focus(); playLive(it); } };
            row.appendChild(b);
          });
        });
        if (!out.firstChild) out.textContent = "Nada encontrado.";
      });
    };
    run.n = 0; var timer = null;
    /* pesquisa sozinha enquanto digita (sem botão Buscar: com cursor/ponteiro não dava para chegar nele) */
    input.addEventListener("input", function () { clearTimeout(timer); if (!input.value.trim()) { run.n++; out.textContent = ""; return; } timer = setTimeout(run, 450); });
    input.onkeydown = function (e) { if (e.keyCode === 13) { e.preventDefault(); clearTimeout(timer); run(); } };
    o.appendChild(h("h1", "", "Buscar")); o.appendChild(input); o.appendChild(button("", "← Voltar", closeOv)); o.appendChild(out); focusSoon(input);
  }
  function plain(t) { t = String(t).toLowerCase(); return t.normalize ? t.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : t; }
  function poster(it) {
    var b = h("button", "poster f"), art = h("span", "art"), ph = h("b", "", initials(it.title)); b.type = "button"; art.appendChild(ph); logo(art, it.logo, function () {});
    b.appendChild(art); b.appendChild(h("strong", "", it.title));
    b.onclick = function () { if (it.kind === "live") playLive(it); else openInfo(it); };
    favorable(b, it); return b;
  }
  function chanRow(it) {
    var b = h("button", "chan f"), lg = h("span", "lg", initials(it.title)); b.type = "button";
    logo(lg, it.logo, function () {}); b.appendChild(lg);
    var cn = S.searching && it.cat ? S.cats.filter(function (c) { return c.id === it.cat; })[0] : null;
    if (cn) { var w = h("span", "cw"); w.appendChild(h("span", "", it.title)); w.appendChild(h("small", "cn", cn.name)); b.appendChild(w); } else b.appendChild(h("span", "", it.title));
    b.onfocus = function () { preview(it); }; b.onclick = function () { playLive(it); }; favorable(b, it); return b;
  }
  function preview(it) {
    var art = $("pv-art"); art.innerHTML = ""; art.textContent = initials(it.title); logo(art, it.logo, function () {});
    $("pv-name").textContent = it.title; $("pv-play").onclick = function () { playLive(it); }; S.previewItem = it; paintFavs();
  }
  function cand(section, id, ext) { return { url: streamUrl(section, id, ext), kind: kindOf(ext) }; }
  function playLive(it) { play(it.title, [cand("live", it.id, "m3u8"), cand("live", it.id, "ts")], true, it, zapFor(it)); }
  function zapFor(it) {
    var cur = S.zap && S.screen === "player" ? S.zap.list : S.kind === "fav" ? favs().filter(function (x) { return x.kind === "live"; }) : (S.rows || []).slice();
    var at = -1; cur.forEach(function (x, i) { if (x.id === it.id) at = i; });
    return at < 0 ? null : { list: cur, at: at, open: function (i) { playLive(cur[i]); } };
  }

  /* séries: temporadas na lateral, episódios na grade */
  function openSeries(s) {
    var req = ++S.req, opener = document.activeElement;
    getEpisodes(s.id).then(function (eps) {
      if (req !== S.req || S.screen !== "cat") return;
      if (!eps.length) { notice("Nenhum episódio disponível."); return; }
      var nums = []; eps.forEach(function (e) { if (nums.indexOf(e.season) < 0) nums.push(e.season); }); nums.sort(function (a, b) { return a - b; });
      var kids = function (id) { return Array.prototype.slice.call($(id).childNodes); };
      S.back = { cats: kids("cats"), grid: kids("grid"), top: $("grid").scrollTop, opener: opener, text: ["cat-title", "cat-count", "grid-title", "grid-count"].map(function (id) { return [id, $(id).textContent]; }) };
      $("cat-empty").textContent = ""; S.series = s; S.seasons = nums; syncSearch(); $("cat-title").textContent = s.title; $("cat-count").textContent = nums.length + (nums.length === 1 ? " temporada" : " temporadas");
      var box = $("cats"); box.innerHTML = "";
      nums.forEach(function (n, i) { box.appendChild(catButton({ name: "Temporada " + n }, i === 0, function (_c, b) { Array.prototype.forEach.call(box.children, function (x) { x.classList.remove("on"); }); b.classList.add("on"); showEpisodes(s, eps, n); })); });
      showEpisodes(s, eps, nums[0]); focusSoon(box.firstChild);
    }).catch(function (e) { notice(e.message); });
  }
  function showEpisodes(s, eps, season) {
    var g = $("grid"); g.innerHTML = ""; g.className = "eps"; $("grid-title").textContent = s.title + " · Temporada " + season;
    var list = eps.filter(function (e) { return e.season === season; }).sort(function (a, b) { return a.num - b.num; });
    $("grid-count").textContent = list.length + (list.length === 1 ? " episódio" : " episódios");
    list.forEach(function (e) {
      var b = h("button", "poster ep f"), art = h("span", "art", "E" + (e.num || "")), bd = h("span", "epbadge"), bar = h("span", "epbar"), fill = h("i");
      b.type = "button"; bar.appendChild(fill); b.ep = e; b.badge = bd; b.fill = fill; b.bar = bar;
      if (e.img) logo(art, e.img, function () {});
      art.appendChild(bd); art.appendChild(bar); b.appendChild(art);
      b.appendChild(h("strong", "", (e.num ? e.num + ". " : "") + (e.title || "Episódio " + e.num)));
      b.appendChild(h("span", "epinfo", e.dur || ""));
      b.appendChild(h("span", "epplot", e.plot || ""));
      b.onclick = function () { playEpisode(s, list, list.indexOf(e)); }; g.appendChild(b);
    });
    paintEps(); showEpisodes.cur = season; tmdbEps(s, season);
    /* foco no episódio onde parou (ou no primeiro) */
    var last = (progAll().last || {})[s.id], f = g.firstChild;
    Array.prototype.forEach.call(g.children, function (b) { if (last && b.ep && b.ep.id === last.ep) f = b; });
    if (f) { f.focus(); if (f.scrollIntoView) f.scrollIntoView({ block: "nearest", inline: "nearest" }); }
  }
  /* completa cada episódio com o que o provedor não mandou: foto de cena, nome e sinopse do TMDB */
  function tmdbEps(s, season) {
    if (TM.off) return;
    tmdbFind("series", s.title).then(function (d) {
      if (!d || !d.tmdbId) return null; var k = d.tmdbId + "_" + season;
      if (TM.season[k]) return TM.season[k];
      return authed("/tmdb/season?id=" + encodeURIComponent(d.tmdbId) + "&season=" + season).then(function (r) { return (TM.season[k] = (r && r.episodes) || {}); });
    }).then(function (map) {
      if (!map || S.series !== s || showEpisodes.cur !== season) return;
      Array.prototype.forEach.call($("grid").children, function (b) {
        var e = b.ep, t = e && map[e.num]; if (!t) return;
        if (!e.img && t.still) { e.img = t.still; lateImg(b.querySelector(".art"), t.still, false); }
        if (/^Epis[oó]dio \d+$/.test(e.title) && t.name) { e.title = t.name; b.querySelector("strong").textContent = e.num + ". " + t.name; }
        var info = b.querySelector(".epinfo"), pl = b.querySelector(".epplot");
        if (info && !info.textContent && t.runtime) info.textContent = t.runtime + " min";
        if (pl && !pl.textContent && t.overview) pl.textContent = t.overview;
      });
    }).catch(function () {});
  }
  /* selos ASSISTIDO / PAROU AQUI / EM ANDAMENTO e barra de progresso em cada cartão da grade */
  function paintEps() {
    if (!S.series) return; var o = progAll(), last = (o.last || {})[S.series.id];
    Array.prototype.forEach.call($("grid").children, function (b) {
      if (!b.ep || !b.badge) return;
      var pct = progPct(o, b.ep), isLast = !!last && last.ep === b.ep.id, cap = "";
      if (pct >= 100) cap = "ASSISTIDO"; else { if (isLast) cap = "PAROU AQUI"; else if (pct > 0) cap = "EM ANDAMENTO"; if (pct > 1) cap += "  " + pct + "%"; }
      b.badge.textContent = cap; b.badge.className = "epbadge" + (cap ? " on" : "") + (pct >= 100 ? " done" : "");
      b.bar.style.display = pct > 1 ? "block" : "none"; b.fill.style.width = (pct > 100 ? 100 : pct) + "%"; b.fill.className = pct >= 100 ? "done" : "";
    });
  }
  function playEpisode(s, list, i) {
    var e = list[i], r = (progAll().ep || {})[e.id];
    S.epNext = { ep: e, series: s, at: (r && r.pct < 100 && r.pos > 10) ? r.pos : 0, saved: 0 };
    play(s.title, [cand("series", e.id, e.ext)], false, s, { list: list, at: i, open: function (n) { playEpisode(s, list, n); } }, "Temporada " + e.season + "  •  Episódio " + e.num + (e.title ? "  •  " + e.title : ""));
  }
  function leaveSeries() {
    if (S.kind === "cont") { S.req++; S.series = null; S.seasons = null; setPane("home"); return; }
    var b = S.back; S.req++; S.series = null; S.seasons = null; $("grid").className = ""; syncSearch();
    ["cats", "grid"].forEach(function (id) { var el = $(id); el.innerHTML = ""; b[id].forEach(function (n) { el.appendChild(n); }); });
    b.text.forEach(function (t) { $(t[0]).textContent = t[1]; });
    if (S.kind === "fav") { showFavs(S.favTab); focusSoon($("grid").firstChild || $("cats").querySelector(".on")); return; }
    paintFavs(); $("grid").scrollTop = b.top; focusSoon(b.opener);
  }

  /* player: tenta, em ordem, o motor nativo do aparelho, hls.js (HLS por MSE) e mpegts.js (TS por MSE).
     hls.js/mpegts.js leem o stream por XHR/fetch, então só funcionam se o provedor liberar CORS; o nativo não precisa. */
  var PL = { tok: 0, timer: null, hls: null, ts: null, q: [], log: [], live: false, blocked: false, idle: null };
  function nat(type) { try { return !!document.createElement("video").canPlayType(type); } catch (_) { return false; } }
  function hlsOk() { try { return !!(window.Hls && window.Hls.isSupported()); } catch (_) { return false; } }
  function tsOk() { try { return !!(window.mpegts && window.mpegts.isSupported()); } catch (_) { return false; } }
  function status(t) { $("player-status").textContent = t || ""; }
  function busy(on) { $("spin").classList.toggle("hidden", !on); }
  function killEngines() {
    clearTimeout(PL.timer); PL.timer = null;
    if (PL.hls) { try { PL.hls.destroy(); } catch (_) {} PL.hls = null; }
    if (PL.ts) { try { PL.ts.pause(); PL.ts.unload(); PL.ts.detachMediaElement(); PL.ts.destroy(); } catch (_) {} PL.ts = null; }
  }
  function buildQueue(cands) {
    var q = [];
    cands.forEach(function (c) {
      var N = { label: "nativo", run: runNative, url: c.url };
      if (c.kind === "hls") {
        var H = { label: "hls.js", run: runHls, url: c.url };
        if (hlsOk() && !(nat("application/vnd.apple.mpegurl") || nat("application/x-mpegURL"))) q.push(H, N); else { q.push(N); if (hlsOk()) q.push(H); }
      } else if (c.kind === "ts") {
        var T = { label: "mpegts.js", run: runTs, url: c.url };
        if (tsOk() && !nat("video/mp2t")) q.push(T, N); else { q.push(N); if (tsOk()) q.push(T); }
      } else q.push(N);
    });
    return q;
  }
  function runNative(a, v) { v.src = a.url; v.load(); startPlay(v); }
  function startPlay(v) { var p = v.play(); if (p && p.catch) p.catch(function (e) { if (e && e.name === "NotAllowedError") { PL.blocked = true; busy(false); showOsd(); status("Pressione OK para iniciar a reprodução."); } }); }
  function runHls(a, v, fail) {
    var h = new window.Hls({ lowLatencyMode: false, manifestLoadingMaxRetry: 1, levelLoadingMaxRetry: 2, fragLoadingMaxRetry: 3, maxBufferLength: 30, backBufferLength: 30 }), rec = false;
    PL.hls = h;
    h.on(window.Hls.Events.ERROR, function (_e, d) {
      if (!d || !d.fatal) return;
      if (d.type === window.Hls.ErrorTypes.MEDIA_ERROR && !rec) { rec = true; try { h.recoverMediaError(); } catch (_) {} return; }
      var code = d.response && d.response.code != null ? " HTTP " + d.response.code : "";
      fail(d.details + code + (/ManifestLoad|FragLoad|LevelLoad/.test(d.details || "") && d.response && d.response.code === 0 ? " (provedor sem CORS?)" : ""));
    });
    h.on(window.Hls.Events.MANIFEST_PARSED, function () { startPlay(v); });
    h.loadSource(a.url); h.attachMedia(v);
  }
  function runTs(a, v, fail) {
    var t = window.mpegts.createPlayer({ type: "mpegts", isLive: PL.live, url: a.url }, { enableWorker: false, lazyLoadMaxDuration: 40, liveBufferLatencyChasing: false });
    PL.ts = t;
    t.on(window.mpegts.Events.ERROR, function (type, detail) { fail(type + (detail ? "/" + detail : "")); });
    t.attachMediaElement(v); t.load(); startPlay(v);
  }
  function nextAttempt() {
    var v = $("video"), a = PL.q.shift(), tok;
    killEngines();
    if (!a) { giveUp(); return; }
    tok = ++PL.tok; PL.blocked = false;
    status("Carregando (" + a.label + ")..."); busy(true);
    function fail(why) { if (tok !== PL.tok) return; PL.log.push(a.label + ": " + why); nextAttempt(); }
    function good() { if (tok !== PL.tok) return; clearTimeout(PL.timer); status(""); busy(false); $("player-error").textContent = ""; $("p-retry").classList.add("hidden");
      v.onerror = function () { if (tok === PL.tok) failed("A reprodução foi interrompida."); }; }
    v.onplaying = good; v.ontimeupdate = function () { if (v.currentTime > 0) good(); };
    v.onerror = function () { var e = v.error; fail("erro do player" + (e ? " (código " + e.code + ")" : "")); };
    PL.timer = setTimeout(function () { if (PL.blocked) return; fail("sem imagem em " + (PL.live ? 12 : 25) + "s"); }, PL.live ? 12000 : 25000);
    try { a.run(a, v, fail); } catch (e) { fail("exceção " + (e && e.message)); }
  }
  function giveUp() {
    var all = PL.log.join(" | "), hint = "";
    if (location.protocol === "https:" && /^http:/i.test((S.cands[0] || {}).url || "")) hint = " A página está em HTTPS e o provedor em HTTP (conteúdo misto bloqueado): abra o app por http://.";
    else if (/sem CORS|HTTP 0/.test(all)) hint = " O provedor não libera acesso pelo navegador e o player nativo do aparelho não abriu este formato.";
    failed("Não foi possível reproduzir este conteúdo." + hint + (all ? " [" + all + "]" : ""));
  }
  function failed(msg) { status(""); busy(false); $("player-error").textContent = msg; $("p-retry").classList.remove("hidden"); showOsd(); focusSoon($("p-retry")); }
  /* zap = { list, at, open(i) }: canais da lista atual ou episódios da temporada */
  function play(title, cands, live, item, zap, sub) {
    if (S.screen !== "player") { S.req++; S.from = S.screen; S.opener = document.activeElement; }
    S.ep = S.epNext || null; S.epNext = null;
    if (!S.ep && !live && item && item.kind === "movie") { var key = "m" + item.id, r = (progAll().ep || {})[key]; S.ep = { ep: { id: key }, series: item, at: (r && r.pct < 100 && r.pos > 10) ? r.pos : 0, saved: 0 }; }
    S.item = item; S.cands = cands; S.zap = zap || null; PL.live = !!live; PL.log = []; PL.q = buildQueue(cands);
    $("player-title").textContent = title;
    $("osd-sub").textContent = (live ? "● AO VIVO" : sub || "Filme") + (live && zap ? "  •  Canal " + (zap.at + 1) + " de " + zap.list.length : "");
    var lg = $("osd-logo"); lg.innerHTML = ""; lg.textContent = initials(item.title); logo(lg, item.logo, function () {});
    $("player-error").textContent = ""; $("p-retry").classList.add("hidden"); show("player");
    ["p-rew", "p-fwd", "timeline"].forEach(function (id) { $(id).classList.toggle("hidden", !!live); });
    ["p-prev", "p-next"].forEach(function (id) { $(id).classList.toggle("hidden", !S.zap || S.zap.list.length < 2); });
    $("t-fill").style.width = "0"; $("t-cur").textContent = $("t-dur").textContent = "0:00"; paintPlay(false);
    paintFavs(); clock(); epg(live ? item.id : null); showOsd(); focusSoon($("p-play")); nextAttempt();
  }
  function zapBy(d) { var z = S.zap; if (!z || z.list.length < 2) return; stopPlayer(); z.open((z.at + d + z.list.length) % z.list.length); }
  function stopPlayer() {
    var v = $("video"); PL.tok++; PL.q = []; killEngines(); clearTimeout(PL.idle);
    v.onerror = v.onplaying = v.ontimeupdate = null; v.pause(); v.removeAttribute("src"); v.load(); status(""); busy(false); $("player-error").textContent = "";
  }
  function backPlayer() {
    stopPlayer(); show(S.from); var o = S.opener, it = S.item; S.item = null; PL.epg = null;
    if (S.kind === "fav" && !S.series) { showFavs(S.favTab); o = $("grid").firstChild || $("cats").querySelector(".on"); }
    else if (S.from === "live") { /* depois de trocar de canal, o foco volta no canal que estava passando */
      Array.prototype.forEach.call($("chans").children, function (b) { if (b.item && it && b.item.id === it.id) o = b; });
      if (it) preview(it);
    }
    S.ep = null; if (S.series) paintEps();
    focusSoon(o); if (o && o.scrollIntoView) o.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  /* painel de informações: some após 5s tocando; qualquer tecla, ponteiro ou toque traz de volta */
  function osdOn() { return !$("osd").classList.contains("off"); }
  function hideOsd() { clearTimeout(PL.idle); $("osd").classList.add("off"); var v = $("video"); try { v.focus(); } catch (_) {} /* mantém o foco no vídeo: sem foco algumas TVs deixam de entregar as teclas */ }
  function showOsd() {
    $("osd").classList.remove("off"); clearTimeout(PL.idle); clock();
    PL.idle = setTimeout(function () { var v = $("video"); if (S.screen === "player" && !v.paused && !$("player-error").textContent) hideOsd(); }, 5000);
  }
  function clock() { var d = new Date(); $("osd-clock").textContent = ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); }
  function mmss(t) { t = Math.floor(t || 0); var hh = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60); return (hh ? hh + ":" + ("0" + m).slice(-2) : m) + ":" + ("0" + t % 60).slice(-2); }
  function paintPlay(paused) { $("p-play").textContent = paused ? "▶ Reproduzir" : "❚❚ Pausar"; }
  function toggle() { var v = $("video"); if (v.paused) startPlay(v); else v.pause(); }
  function seek(d) { var v = $("video"); if (PL.live || !isFinite(v.duration) || !v.duration) return; v.currentTime = Math.max(0, Math.min(v.duration - 1, v.currentTime + d)); notice((d > 0 ? "+" : "−") + Math.abs(d) + "s"); }
  /* programação (EPG) do canal; se o provedor não tiver, a área fica vazia */
  function text64(s) { try { return decodeURIComponent(escape(window.atob(s || ""))); } catch (_) { return String(s || ""); } }
  function epg(id) {
    $("epg-now").textContent = $("epg-next").textContent = ""; PL.epg = id; if (id == null) return;
    px("get_short_epg", "&stream_id=" + encodeURIComponent(id) + "&limit=2").then(function (d) {
      if (PL.epg !== id) return; var l = (d && d.epg_listings) || [];
      if (l[0]) $("epg-now").textContent = "Agora: " + text64(l[0].title);
      if (l[1]) $("epg-next").textContent = "A seguir: " + text64(l[1].title);
    }).catch(function () {});
  }
  function bindPlayer() {
    var v = $("video");
    v.addEventListener("play", function () { paintPlay(false); if (S.screen === "player") showOsd(); });
    v.addEventListener("pause", function () { paintPlay(true); if (S.screen === "player") showOsd(); });
    v.addEventListener("waiting", function () { busy(true); });
    v.addEventListener("playing", function () { busy(false); });
    v.addEventListener("timeupdate", function () {
      var d = v.duration; if (PL.live || !isFinite(d) || !d) return;
      $("t-fill").style.width = (v.currentTime / d * 100) + "%"; $("t-cur").textContent = mmss(v.currentTime); $("t-dur").textContent = mmss(d);
      var c = S.ep; if (c && v.currentTime > 3 && Math.abs(v.currentTime - c.saved) >= 5) { c.saved = v.currentTime; progPut(c.ep, c.series, v.currentTime, d); }
    });
    v.addEventListener("loadedmetadata", function () {
      var c = S.ep; if (c && c.at > 0 && isFinite(v.duration) && c.at < v.duration - 30) { try { v.currentTime = c.at; notice("Continuando de " + mmss(c.at)); } catch (_) {} } if (c) c.at = 0;
    });
    v.addEventListener("ended", function () { var c = S.ep; if (c && v.duration) progPut(c.ep, c.series, v.duration, v.duration); showOsd(); });
    /* cursor/toque só MOSTRAM o painel (nunca escondem no clique: antes o clique logo após o movimento do cursor apagava o painel); some sozinho após 5s parado */
    var lastMove = 0;
    ["mousemove", "pointermove", "touchstart", "mousedown", "click", "wheel"].forEach(function (n) {
      $("player").addEventListener(n, function () { var t = new Date().getTime(); if (n === "mousemove" || n === "pointermove") { if (t - lastMove < 150) return; lastMove = t; } if (S.screen === "player") showOsd(); }, { passive: true });
    });
    $("p-play").onclick = function () { toggle(); showOsd(); };
    $("p-rew").onclick = function () { seek(-10); }; $("p-fwd").onclick = function () { seek(10); };
    $("p-prev").onclick = function () { zapBy(-1); }; $("p-next").onclick = function () { zapBy(1); };
    $("p-retry").onclick = function () { PL.log = []; PL.q = buildQueue(S.cands); $("player-error").textContent = ""; $("p-retry").classList.add("hidden"); focusSoon($("p-play")); nextAttempt(); };
  }
  /* controle remoto no player. Painel escondido: OK mostra; ←/→ pulam (filme/série); ↑/↓ trocam de canal. Painel visível: setas navegam. */
  function playerKey(e) {
    var k = e.keyCode, v = $("video"), on = osdOn(), dir = { 37: "left", 38: "up", 39: "right", 40: "down" }[k];
    function done() { e.preventDefault(); }
    if (k === 413 || k === 178) { done(); backPlayer(); return; }
    if (k === 415) { done(); startPlay(v); showOsd(); return; }
    if (k === 19) { done(); v.pause(); showOsd(); return; }
    if (k === 10252 || k === 179 || k === 32) { done(); toggle(); showOsd(); return; }
    if (k === 412 || k === 417) { done(); seek(k === 412 ? -30 : 30); showOsd(); return; }
    if (k === 427 || k === 33) { done(); zapBy(1); return; }
    if (k === 428 || k === 34) { done(); zapBy(-1); return; }
    if (k === 405) { done(); if (S.item) toggleFav(S.item); showOsd(); return; }
    var retry = !$("p-retry").classList.contains("hidden");
    if (!on && !retry) {
      done();
      if (PL.live && (k === 38 || k === 40)) { zapBy(k === 38 ? 1 : -1); return; }
      if (!PL.live && (k === 37 || k === 39)) seek(k === 37 ? -10 : 10);
      if (PL.blocked && k === 13) startPlay(v);
      showOsd(); focusSoon($("p-play")); return;
    }
    showOsd();
    if (dir) { done(); move(dir); }
    else if (k === 13 && !(document.activeElement && document.activeElement.tagName === "BUTTON")) { done(); toggle(); }
  }


  /* ---------- ativação pelo QR (igual Roku/Android) ---------- */
  var PR = { token: null, timer: null, t0: 0, busy: false, again: false, mac: "", inst: "", exp: 0 };
  function pairStart() {
    clearTimeout(PR.timer); if (!S.failedSaved) $("pair-status").textContent = "Gerando o QR..."; $("pair-spin").style.display = "";
    api("/register", { method: "POST", body: { deviceId: deviceId(), tv: TV } }).then(function (d) {
      if (S.screen !== "login" || (S.auth && S.auth.refreshToken && !S.failedSaved)) return;
      PR.mac = d.mac; PR.inst = d.installationId; $("pair-mac").textContent = d.mac;
      if (d.pairing) {
        PR.token = d.pairing.registrationToken; PR.exp = Date.parse(d.pairing.expiresAt) || 0; PR.t0 = new Date().getTime();
        $("pair-qr").src = d.pairing.qr; $("pair-spin").style.display = "none";
        if (S.failedSaved) { $("pair-status").textContent = S.failMsg || ""; }
        else { $("pair-status").textContent = "Aguardando a revenda liberar a lista..."; pairSchedule(); }
      } else { $("pair-spin").style.display = "none"; $("pair-status").textContent = S.failedSaved ? (S.failMsg || "") : "Esta TV já tem lista. Entre com seus dados ao lado."; }
      if (!(RT.ws && RT.authed)) rtRestart();
    }).catch(function (e) { $("pair-status").textContent = "Não foi possível gerar o QR (" + e.message + "). Tentando de novo..."; PR.timer = setTimeout(pairStart, 15000); });
  }
  function pairNext() { var el = new Date().getTime() - PR.t0; return el < 120000 ? 3000 : el < 300000 ? 5000 : el < 900000 ? 10000 : 30000; }
  function pairSchedule() { clearTimeout(PR.timer); PR.timer = setTimeout(pairPoll, pairNext()); }
  function pairStop() { clearTimeout(PR.timer); PR.token = null; }
  function pairPoll() {
    if (S.screen !== "login" || !PR.token || S.failedSaved) return;
    if (PR.busy) { PR.again = true; return; }
    if (PR.exp && new Date().getTime() > PR.exp - 5000) { pairStart(); return; }
    PR.busy = true;
    api("/register/status", { method: "POST", body: { deviceId: deviceId(), tv: TV, registrationToken: PR.token } }).then(function (d) {
      PR.busy = false;
      if (d && d.configured && d.tokens) {
        pairStop(); save({ accessToken: d.tokens.accessToken, refreshToken: d.tokens.refreshToken, installationId: d.installationId });
        $("pair-status").textContent = "Lista recebida! Abrindo..."; $("login-error").textContent = "";
        openMain().catch(startError); return;
      }
      if (PR.again) { PR.again = false; pairPoll(); return; }
      pairSchedule();
    }, function (e) {
      PR.busy = false;
      if (e.status === 403 || e.status === 409) {
        /* QR novo, mas sem laço: mais de 3 trocas no mesmo minuto esperam 20 s */
        var now = new Date().getTime(); PR.re = (PR.re || []).filter(function (t) { return now - t < 60000; }); PR.re.push(now);
        if (PR.re.length > 3) { clearTimeout(PR.timer); PR.timer = setTimeout(pairStart, 20000); return; }
        pairStart(); return;
      }
      pairSchedule();
    });
  }

  /* ---------- canal em tempo real pelo MAC (/ws/device), como Roku/Android ---------- */
  var RT = { ws: null, id: 0, fails: 0, timer: null, authed: false, http: false, launch: uuid(), beat: null, poll: null };
  function rtIdent() {
    if (S.auth && S.auth.installationId) return { mac: macOf(S.auth.installationId), inst: S.auth.installationId };
    return PR.mac ? { mac: PR.mac, inst: PR.inst } : null;
  }
  function rtRestart() { rtStop(); RT.fails = 0; rtStart(); }
  function rtStop() { RT.id++; clearTimeout(RT.timer); var w = RT.ws; RT.ws = null; RT.authed = false; if (w) { try { w.close(); } catch (_) {} } rtPaint("wait", "Servidor: aguardando o MAC..."); }
  /* indicador na tela do QR: verde = canal do MAC autenticado no WebSocket; amarelo = conectando; vermelho = sem WebSocket (HTTPS) */
  function rtPaint(kind, text) {
    RT.state = kind; var el = $("pair-rt"); if (!el) return;
    el.className = "pair-rt is-" + kind; el.lastChild.textContent = text;
  }
  function rtWhen() { var d = new Date(); return (d.getHours() < 10 ? "0" : "") + d.getHours() + ":" + (d.getMinutes() < 10 ? "0" : "") + d.getMinutes(); }
  function rtStart() {
    clearTimeout(RT.timer); var id = rtIdent(); if (!id || !id.mac) { rtPaint("wait", "Servidor: aguardando o MAC..."); return; }
    if (!window.WebSocket) { rtHttp(true); rtPaint("off", "TV sem WebSocket · consultando a cada minuto"); return; }
    rtPaint("wait", "Conectando ao WebSocket..." + (RT.fails ? " (tentativa " + (RT.fails + 1) + ")" : ""));
    var my = ++RT.id, ws;
    try { ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws/device"); } catch (_) { rtRetry(); return; }
    RT.ws = ws; RT.authed = false;
    ws.onopen = function () { if (my !== RT.id) return; rtPaint("wait", "WebSocket aberto · autenticando o MAC..."); ws.send(JSON.stringify({ type: "auth", mode: "device", token: "device", mac: id.mac, installationId: id.inst, build: "msx-" + APPV, launchId: RT.launch, model: TV })); };
    ws.onmessage = function (ev) { if (my !== RT.id) return; var m; try { m = JSON.parse(ev.data); } catch (_) { return; } rtMsg(m); };
    ws.onclose = ws.onerror = function () { if (my !== RT.id || RT.ws !== ws) return; RT.ws = null; RT.authed = false; try { ws.close(); } catch (_) {} rtRetry(); };
  }
  /* espera crescente; enquanto o canal não volta, comandos e avisos vêm pelo HTTPS (a cada minuto) */
  function rtRetry() {
    RT.fails++; rtHttp(true); clearTimeout(RT.timer);
    var p = RT.fails > 5 ? 60000 + Math.random() * 60000 : RT.fails > 2 ? 20000 + Math.random() * 20000 : 5000 + Math.random() * 10000;
    RT.timer = setTimeout(rtStart, p);
    rtPaint("off", "WebSocket sem conexão · nova tentativa em " + Math.round(p / 1000) + " s (falha " + RT.fails + ")");
  }
  function rtSend(o) { if (RT.ws && RT.authed) { try { RT.ws.send(JSON.stringify(o)); return true; } catch (_) {} } return false; }
  function rtHttp(on) {
    RT.http = on; clearInterval(RT.poll);
    if (on) RT.poll = setInterval(function () { if (logged() && Date.now() - THEMED.at > 600000) checkTheme(null); if (logged()) call("/commands").then(function (d) { (d && d.commands || []).forEach(runCmd); }).catch(function () {}); else if (S.screen === "login") pairPoll(); }, 60000);
  }
  function logged() { return !!(S.auth && S.auth.accessToken) && S.screen !== "login"; }
  function rtMsg(m) {
    if (m.type === "ready") {
      RT.authed = true; RT.fails = 0; rtHttp(false);
      rtPaint("on", "WebSocket conectado · canal do MAC ativo desde " + rtWhen());
      /* o canal caiu e voltou: um aviso de tema pode ter se perdido no meio */
      if (logged() && Date.now() - THEMED.at > 60000) themeSoon(3000 + Math.random() * 12000);
      clearInterval(RT.beat); RT.beat = setInterval(function () { rtSend({ type: "heartbeat" }); }, 45000);
      return;
    }
    if (m.type === "remote-commands") { (m.commands || []).forEach(runCmd); return; }
    if (m.type !== "check-status") return;
    var t = m.topic, targeted = m.scope === "targeted";
    if (t === "devices" || t === "activations" || t === "session" || t === "reconnect") {
      if (S.screen === "login") {
        /* lista guardada com erro (ex.: usuário recusado) e a revenda mexeu nela: tenta abrir de novo */
        if (S.failedSaved) { if (t !== "reconnect") { clearTimeout(RT.again); RT.again = setTimeout(resume, 1500); } return; }
        pairPoll(); return;
      }
      if (logged() && t !== "reconnect") sessionCheck();
      return;
    }
    if (/^dns-/.test(t) && S.screen === "login" && S.failedSaved) { clearTimeout(RT.again); RT.again = setTimeout(resume, 1500); return; }
    if (!logged()) return;
    if (t === "theme") { themeSoon(2000 + Math.random() * 10000); return; }
    if (t === "expiry-notice") { setTimeout(checkNotices, targeted ? 500 + Math.random() * 1100 : 3000 + Math.random() * 24000); return; }
    if (t === "renew-charge") { checkNotices(true); return; }
    if (/^dns-/.test(t)) { if (t === "dns-emergency" && m.message) showMsg("Atualização de servidor", m.message); connect().catch(function () {}); }
  }
  /* lista removida/bloqueada no painel: confere a sessão; se não vale mais, volta para a tela do QR */
  function sessionCheck() {
    call("/me").then(function () { connect().catch(function () {}); }, function (e) {
      if (S.removing || !S.auth) return; /* a própria TV apagou a lista: a mensagem certa vem do deleteList */
      if (e.status === 401 || e.status === 403) { save(null); toLogin("A lista desta TV foi removida ou bloqueada pela revenda."); }
    });
  }

  /* ---------- comandos remotos do painel ---------- */
  function ack(cmd, status, code, result) {
    var o = { type: "action", action: "ack", commandId: String(cmd.id), status: status };
    if (code) o.errorCode = code; if (result) o.result = result;
    if (!rtSend(o) && logged()) { var b = { status: status }; if (code) b.errorCode = code; if (result) b.result = result; call("/commands/" + cmd.id + "/ack", { method: "POST", body: b }).catch(function () {}); }
  }
  function runCmd(cmd) {
    var k = cmd && cmd.type, pl = cmd && cmd.payload || {};
    if (!cmd || !cmd.id) return;
    if (k === "show-message" || k === "test-expiry-notice") {
      var txt = String(pl.text || ""); if (!txt || txt.length > 180) { ack(cmd, "refused", "MESSAGE_INVALID"); return; }
      showMsg(k === "test-expiry-notice" ? "TESTE - Aviso de vencimento" : THEME.custom() ? "Mensagem " + THEME.name() : "Mensagem DeltaTV", txt); ack(cmd, "executed"); return;
    }
    if (k === "refresh-catalog" || k === "clear-cache") {
      S.mem = {}; if (paintShelves) paintShelves.key = null; TM.mem = {}; TM.season = {};
      if (!logged()) { ack(cmd, k === "clear-cache" ? "executed" : "refused", k === "clear-cache" ? null : "NO_SESSION"); return; }
      connect().then(function () { ack(cmd, "executed"); notice("Catálogo atualizado"); }, function () { ack(cmd, "failed", "EXECUTION_FAILED"); }); return;
    }
    if (k === "sync-access") { if (!logged()) { ack(cmd, "failed", "NO_SESSION"); return; } connect().then(function () { ack(cmd, "executed"); }, function () { ack(cmd, "failed", "EXECUTION_FAILED"); }); return; }
    if (k === "disconnect") { ack(cmd, "executed"); setTimeout(function () { save(null); rtStop(); toLogin("A revenda desconectou a lista desta TV."); }, 400); return; }
    if (k === "reset-app") { ack(cmd, "executed"); setTimeout(function () { try { localStorage.clear(); } catch (_) {} location.reload(); }, 600); return; }
    if (k === "ping" || k === "diagnose") {
      var t0 = new Date().getTime();
      call("/me").then(function () { ack(cmd, "executed", null, { rttMs: Math.min(30000, new Date().getTime() - t0) }); }, function () { ack(cmd, "failed", "EXECUTION_FAILED"); }); return;
    }
    ack(cmd, "refused", "UNKNOWN_COMMAND");
  }

  /* ---------- janela de avisos ---------- */
  var DLG = { onBack: null };
  function dlgOpen(o) {
    $("dlg-k").textContent = o.kicker || ""; $("dlg-t").textContent = o.title || ""; $("dlg-m").textContent = o.text || "";
    var body = $("dlg-body"); body.innerHTML = ""; if (o.body) body.appendChild(o.body);
    var bx = $("dlg-btns"); bx.innerHTML = ""; var first = null;
    (o.buttons || []).forEach(function (b) { var e = h("button", "btn f" + (b.primary ? " primary" : ""), b.label); e.type = "button"; e.onclick = b.fn; bx.appendChild(e); if (!first) first = e; });
    $("dlg-foot").textContent = o.foot || ""; DLG.onBack = o.onBack || dlgClose;
    if ($("dlg").classList.contains("hidden")) DLG.from = document.activeElement;
    $("dlg").classList.remove("hidden"); focusSoon(o.focus || first);
  }
  function dlgClose() { clearTimeout(RN.poll); clearInterval(RN.dots); RN.step = ""; $("dlg").classList.add("hidden"); focusSoon(DLG.from); setTimeout(pumpNotices, 500); }
  function dlgBack() { (DLG.onBack || dlgClose)(); }
  function dlgOpenNow() { return !$("dlg").classList.contains("hidden"); }
  var MSGQ = [];
  function showMsg(title, text) { MSGQ.push({ title: title, text: text }); pumpNotices(); }

  /* ---------- vencimento, renovação pela TV e "Cobrar na TV" ---------- */
  var NT = { offer: null, notice: null, busy: false };
  function seenKeys() { try { var a = JSON.parse(localStorage.getItem("deltatv-msx-seen") || "[]"); return Array.isArray(a) ? a : []; } catch (_) { return []; } }
  function seen(k) { return seenKeys().indexOf(k) >= 0; }
  function remember(k) { var a = seenKeys(); a.push(k); try { localStorage.setItem("deltatv-msx-seen", JSON.stringify(a.slice(-40))); } catch (_) {} }
  function usable(o) { return o && o.visible && o.key && (o.charge || (o.options && o.options.length)); }
  /* com a lista aberta, ou quando ela não abriu mas a TV continua com a conta (vencida: ainda pode pagar) */
  function canAsk() { return logged() || !!(S.failedSaved && S.auth && S.auth.accessToken); }
  function checkNotices(chargeOnly) {
    if (!canAsk() || NT.busy) return; NT.busy = true;
    call("/renew/offer?launchId=" + RT.launch, { base: CLIENT }).catch(function () { return null; }).then(function (o) {
      if (usable(o) && !seen(o.key) && (!chargeOnly || o.charge)) NT.offer = o;
      if (chargeOnly) return null;
      return call("/expiry-notice?launchId=" + RT.launch).catch(function () { return null; });
    }).then(function (n) {
      NT.busy = false;
      if (n && n.visible && n.noticeKey && n.message && !seen(n.noticeKey)) NT.notice = n;
      pumpNotices();
    });
  }
  /* um aviso por vez; nunca por cima do vídeo (a cobrança da revenda avisa para sair do vídeo) */
  function pumpNotices() {
    if (dlgOpenNow() || !canAsk() && !MSGQ.length) return;
    if (S.screen === "player") {
      if (!MSGQ.length && !NT.offer && !NT.notice) return;
      if (NT.offer && NT.offer.charge && !NT.toasted) { NT.toasted = true; notice("Sua revenda enviou a cobrança da renovação. Saia do vídeo para ver o QR."); }
      clearTimeout(pumpNotices.t); pumpNotices.t = setTimeout(pumpNotices, 5000); return;   // um só relógio, sem acumular
    }
    if (MSGQ.length) { var m = MSGQ.shift(); dlgOpen({ kicker: "AVISO", title: m.title, text: m.text, buttons: [{ label: "OK", primary: true, fn: dlgClose }] }); return; }
    if (NT.offer) {
      var o = NT.offer; NT.offer = null; NT.toasted = false; remember(o.key);
      if (NT.notice && NT.notice.noticeKey === o.key) NT.notice = null;
      renewOpen(o); return;
    }
    if (NT.notice) {
      var n = NT.notice; NT.notice = null; remember(n.noticeKey);
      dlgOpen({ kicker: "AVISO DE VENCIMENTO", title: n.title || "Seu pacote está perto de vencer", text: n.message, buttons: [{ label: "OK", primary: true, fn: dlgClose }] });
    }
  }
  var RN = { offer: null, step: "", poll: null, dots: null, id: "", polls: 0, charge: false };
  function renewOpen(o) {
    RN.offer = o; RN.charge = !!o.charge;
    if (o.charge) { renewPay(o.charge, true); return; }
    var first = o.options[0], cur = first && first.current ? " Seu plano atual: " + first.amount + " por mês." : "";
    RN.step = "ask";
    dlgOpen({ kicker: "RENOVAÇÃO DO PACOTE", title: o.title || "Deseja renovar seu pacote hoje?", text: (o.message || "") + cur + "\nVocê paga com Pix aqui na tela e a renovação é feita na hora.",
      buttons: [{ label: "Sim, renovar agora", primary: true, fn: renewPlans }, { label: "Agora não", fn: dlgClose }], foot: "OK confirma · VOLTAR fecha" });
  }
  function renewPlans() {
    RN.step = "plans"; clearTimeout(RN.poll); clearInterval(RN.dots);
    var box = h("div"), first = null;
    RN.offer.options.slice(0, 6).forEach(function (op) {
      var b = h("button", "plan f" + (op.current ? " cur" : "")); b.type = "button";
      b.appendChild(h("span", "", op.label)); b.appendChild(h("b", "", op.amount));
      b.onclick = function () { renewCreate(op.index); }; box.appendChild(b); if (!first) first = b;
    });
    dlgOpen({ kicker: "RENOVAÇÃO DO PACOTE", title: "Escolha o plano", text: "O primeiro é o valor do seu cadastro.", body: box, buttons: [], focus: first,
      foot: "OK pagar · VOLTAR voltar", onBack: function () { renewOpen(RN.offer); } });
  }
  function renewCreate(index) {
    RN.step = "wait";
    dlgOpen({ kicker: "RENOVAÇÃO DO PACOTE", title: "Gerando o pagamento", text: "Só um instante...", buttons: [] });
    call("/renew", { base: CLIENT, method: "POST", body: { option: index } }).then(function (c) { if (RN.step === "wait") renewPay(c, false); },
      function (e) { if (RN.step === "wait") renewError(e.message); });
  }
  function relPath(u) { return String(u || "").replace(/^https?:\/\/[^\/]+/i, ""); }
  function renewPay(c, fromReseller) {
    RN.step = "pay"; RN.id = c.id; RN.polls = 0;
    var wrap = h("div", "pay"), qw = h("div", "qrw"), img = h("img"); img.alt = "QR do pagamento"; img.src = relPath(c.qrUrl); qw.appendChild(img); wrap.appendChild(qw);
    var inf = h("div", "pinfo"); inf.appendChild(h("p", "pplan", "Plano: " + c.period)); inf.appendChild(h("p", "pamt", c.amount));
    inf.appendChild(h("p", "phint", c.hint || "")); var w = h("p", "pwait", "Aguardando o pagamento"); inf.appendChild(w); wrap.appendChild(inf);
    dlgOpen({ kicker: fromReseller ? "COBRANÇA DA SUA REVENDA" : "PAGAMENTO DA RENOVAÇÃO", title: fromReseller ? "Renove seu pacote com Pix" : c.provider === "infinitepay" ? "Pague para renovar" : "Pague com Pix para renovar",
      text: "", body: wrap, buttons: [{ label: "Fechar", fn: dlgClose }], foot: "VOLTAR fecha esta tela (se pagar depois, a renovação acontece do mesmo jeito)" });
    var d = 0; clearInterval(RN.dots); RN.dots = setInterval(function () { d = (d + 1) % 4; w.textContent = "Aguardando o pagamento" + new Array(d + 1).join("."); }, 600);
    clearTimeout(RN.poll); RN.poll = setTimeout(renewPoll, 4000);
  }
  function renewPoll() {
    if (RN.step !== "pay") return;
    if (++RN.polls > 600) { renewError(RN.charge ? "Esta cobrança foi encerrada. Se precisar, peça uma nova à sua revenda." : "O tempo para pagar este Pix acabou. Escolha o plano de novo para gerar outro."); return; }
    var id = RN.id;
    call("/renew/" + id, { base: CLIENT }).then(function (s) {
      if (RN.step !== "pay" || id !== RN.id) return;
      if (s.status === "paid") { renewDone(s); return; }
      if (s.status === "expired" || s.status === "failed") { renewError(RN.charge ? "Esta cobrança foi encerrada (venceu ou a revenda cancelou). Se precisar, peça uma nova à sua revenda." : "O tempo para pagar este Pix acabou. Escolha o plano de novo para gerar outro."); return; }
      RN.poll = setTimeout(renewPoll, 4000);
    }, function () { if (RN.step === "pay") RN.poll = setTimeout(renewPoll, 4000); });
  }
  function renewDone(s) {
    RN.step = "done"; clearInterval(RN.dots);
    dlgOpen({ kicker: "TUDO CERTO", title: "Pagamento recebido!", text: s.message || "Sua renovação foi feita. Obrigado!", buttons: [{ label: "Continuar", primary: true, fn: dlgClose }] });
    if (S.failedSaved) resume(); else connect().catch(function () {});
  }
  function renewError(msg) {
    RN.step = "error"; clearInterval(RN.dots); clearTimeout(RN.poll);
    var btns = RN.charge ? [{ label: "Fechar", primary: true, fn: dlgClose }] : [{ label: "Escolher o plano de novo", primary: true, fn: renewPlans }, { label: "Fechar", fn: dlgClose }];
    dlgOpen({ kicker: "RENOVAÇÃO DO PACOTE", title: "Não deu certo agora", text: msg || "Não foi possível falar com o servidor. Tente de novo em instantes ou fale com a sua revenda.", buttons: btns });
  }

  /* login / sessão */
  /* animação "carregando": abertura do app e montagem das prateleiras */
  function boot(on) { clearTimeout(boot.t); $("boot").classList.toggle("hidden", !on); if (on) boot.t = setTimeout(function () { boot(false); }, 30000); }
  function loading(on) {
    var e = $("sh-load"); if (e) e.parentNode.removeChild(e);
    if (on) { e = h("div", "shload"); e.id = "sh-load"; e.appendChild(h("i", "ring")); e.appendChild(h("span", "", "Carregando conteúdo...")); $("shelves").appendChild(e); }
  }
  function toLogin(msg) {
    boot(false); stopPlayer(); S.cfg = null; show("login"); $("login-error").textContent = msg || ""; focusSoon($("partner-code"));
    $("pair-tv").textContent = "TV: " + TV_LABEL + (/^(hardware|linked|hardware-new)$/.test(IDSRC) ? " · MAC fixo pelo aparelho" : "");
    if (!(S.auth && S.auth.refreshToken)) pairStart();
    else { $("pair-status").textContent = "Conectando à sua lista..."; $("pair-spin").style.display = ""; }
  }
  function connect() {
    return authed("/xtream").then(function (c) { S.cfg = c; S.mem = {}; }).then(function () { return authed("/me").then(function (me) { $("acc").textContent = me.playlistName || "Conta conectada"; }).catch(function () {}); });
  }
  function openMain() {
    boot(true); buildTiles(); buildHome();
    return connect().then(function () {
      /* tema novo: espera até 6 s para já abrir com ele; se demorar, abre com o atual e troca quando chegar */
      var limit = new Promise(function (ok) { setTimeout(ok, 6000); });
      return Promise.race([checkTheme(S.cfg.themeVersion == null ? undefined : S.cfg.themeVersion), limit]);
    }).then(function () { boot(false); setPane("home"); afterMain(); }, function (e) { boot(false); throw e; });
  }
  /* depois de abrir: canal em tempo real pelo MAC, marca da TV no painel e avisos (vencimento / renovação) */
  function afterMain() {
    pairStop(); rtRestart();
    call("/device", { method: "POST", body: { tv: TV } }).catch(function () {});
    clearTimeout(afterMain.t); afterMain.t = setTimeout(function () { checkNotices(); }, 3000);
    clearInterval(afterMain.i); afterMain.i = setInterval(function () { checkNotices(); }, 3600000);
  }
  /* só apaga a sessão se o servidor disser que o token não vale mais; falha do provedor/rede mantém salva */
  function startError(e) { boot(false);
    if (e.refresh && e.status === 401) save(null);
    toLogin(e.message);
    var saved = !!(S.auth && S.auth.refreshToken); $("retry").classList.toggle("hidden", !saved);
    /* não conectou com a lista guardada: mostra o motivo no lugar do QR e o botão "Tentar de novo" (sem gerar QR em
       laço: a revenda ainda pode reenviar pelo MAC, e "Apagar lista"/sair volta ao QR) */
    $("drop-list").classList.toggle("hidden", !saved);
    if (saved) {
      focusSoon($("retry")); $("pair-spin").style.display = "none";
      $("pair-status").textContent = "Não foi possível abrir a lista: " + (e && e.message || "erro desconhecido");
      /* o MAC continua na tela (a revenda corrige pelo MAC: "Trocar acesso") e o canal em tempo real fica ligado:
         quando a revenda corrigir, a TV tenta de novo sozinha */
      $("pair-mac").textContent = macOf(S.auth.installationId) || PR.mac || "--:--:--:--:--:--";
      S.failMsg = $("pair-status").textContent; S.failedSaved = true;
      pairStart(); /* o QR é só o MAC da TV: aparece sempre (sem ficar consultando o registro) */
      if (!(RT.ws && RT.authed)) rtRestart(); /* já conectado pelo MAC: só espera o aviso da revenda */
      setTimeout(function () { checkNotices(); }, 1500); /* lista vencida ou apagada: oferece pagar */
    }
  }
  /* "Apagar esta lista e mostrar o QR": apaga no servidor (como em Ajustes) e volta ao QR */
  function dropSaved() {
    $("pair-status").textContent = "Apagando a lista no servidor..."; S.removing = true;
    call("/list/remove", { method: "POST", body: {} }).then(function (r) {
      if (r && r.removed === false) { S.removing = false; $("pair-status").textContent = r.message || "A lista não pôde ser apagada no servidor."; return; }
      $("drop-list").classList.add("hidden"); $("retry").classList.add("hidden"); clearLocal();
    }, function (e) {
      if (e.status === 401 || e.status === 403 || e.status === 404) { $("drop-list").classList.add("hidden"); $("retry").classList.add("hidden"); clearLocal(); return; }
      S.removing = false; $("pair-status").textContent = "Não foi possível apagar agora (" + e.message + "). Tente de novo.";
    });
  }
  function resume() { if (!(S.auth && S.auth.refreshToken) || S.removing) return; S.failedSaved = false; $("retry").classList.add("hidden"); $("drop-list").classList.add("hidden"); $("login-error").textContent = "Conectando..."; refresh().then(openMain).then(function () { $("login-error").textContent = ""; }).catch(startError); }
  function doLogin() {
    $("login-error").textContent = "Conectando...";
    api("/login", { method: "POST", body: { code: $("partner-code").value.trim(), username: $("username").value.trim(), password: $("password").value, deviceId: deviceId(), tv: TV } }).then(function (d) {
      pairStop(); save({ accessToken: d.tokens.accessToken, refreshToken: d.tokens.refreshToken, installationId: d.installationId }); $("password").value = ""; $("login-error").textContent = "";
      return openMain();
    }).catch(startError);
  }
  function logout() { $("retry").classList.add("hidden"); api("/session/logout", { method: "POST" }).catch(function () {}).then(function () { save(null); toLogin(); }); }
  /* ---------- histórico: o Voltar de muitas TVs não manda tecla, só volta no histórico do navegador (e saía do app).
     Mantemos uma entrada por nível de tela (+1 de proteção); cada "voltar" do navegador sobe um nível dentro do app. */
  var NAVH = { d: (history.state && history.state.dtv) || 0, leaving: false, last: 0 };
  function depth() {
    if (S.screen === "login") return 0;
    if (S.screen === "main") return S.pane === "home" ? 0 : 1;
    if (S.screen === "player") return S.series ? 3 : 2;
    return S.series ? 2 : 1;
  }
  function guard() {
    if (NAVH.leaving) return;
    try { while (NAVH.d < depth() + 1) history.pushState({ dtv: ++NAVH.d }, ""); } catch (_) {}
  }
  /* alguns aparelhos mandam a tecla E voltam o histórico: conta um só */
  function back(source) {
    var now = Date.now(); if (NAVH.lastSource && NAVH.lastSource !== source && now - NAVH.last < 350) return;
    NAVH.last = now; NAVH.lastSource = source; goBack();
  }
  window.addEventListener("popstate", function (e) {
    if (NAVH.leaving) return;
    NAVH.d = (e.state && e.state.dtv) || 0; back("history"); guard();
  });
  function ask(title, msg, no, yes, action) {
    ask.from = document.activeElement; ask.action = action;
    $("confirm-t").textContent = title; $("confirm-msg").textContent = msg; $("stay").textContent = no; $("leave").textContent = yes;
    $("confirm").classList.remove("hidden"); focusSoon($("stay"));
  }
  function askExit() { ask("Sair do " + (THEME.custom() ? THEME.name() : "DeltaTV") + "?", "", "Continuar assistindo", "Sair", exitToMsx); }
  /* Configurações (mesmo formato do app Roku): menu à esquerda, cartão à direita. Nunca mostra a senha. */
  var ST = ["Minha conta", "Conteúdo", "Dispositivo", "TMDB", "Rede", "Sobre"], stAt = 0, stBuilt = false;
  function stShow(i) {
    stAt = i; Array.prototype.forEach.call($("st-menu").children, function (b, n) { b.classList.toggle("on", n === i); });
    ST.forEach(function (_t, n) { $("stp-" + n).classList.toggle("on", n === i); });
    if (i === 0) stAccount(); if (i === 1) stContent(); if (i === 2) stDevice(); if (i === 3) stTmdb();
  }
  function stBuild() {
    if (stBuilt) return; stBuilt = true; var box = $("st-menu"); box.innerHTML = "";
    ST.forEach(function (t, i) {
      var b = h("button", "cat f", t); b.type = "button";
      b.addEventListener("focus", function () { stShow(i); });
      b.onclick = function () { stShow(i); if (i === 4) stNet(); var f = $("stp-" + i).querySelector("button"); if (f) f.focus(); };
      box.appendChild(b);
    });
    $("abVer").textContent = "Versão " + APPV;
  }
  var APPV = "1.26.0";
  function listInfo() { stBuild(); stShow(stAt); }
  function dash(v) { return v == null || v === "" ? "Não informado" : String(v); }
  function stAccount() {
    var c = S.cfg, until = c && c.expiresAt ? new Date(c.expiresAt) : null;
    $("acStatus").textContent = "Consultando..."; $("acExp").textContent = ""; $("acDays").textContent = "";
    ["acInfo1", "acInfo2", "acInfo3"].forEach(function (id) { $(id).textContent = ""; });
    $("acHint").textContent = until && !isNaN(until) ? "Acesso ao app válido até " + until.toLocaleDateString("pt-BR") + "." : "";
    if (!c) { $("acStatus").textContent = "Sem conexão com o provedor"; return; }
    px("get_account_info").then(function (d) {
      var u = d && d.user_info; if (!u || S.pane !== "settings" || stAt !== 0) return;
      var exp = parseInt(u.exp_date, 10), days = exp ? Math.ceil((exp * 1000 - new Date().getTime()) / 86400000) : null, st = String(u.status || "");
      $("acStatus").textContent = /^active$/i.test(st) ? "Ativa" : dash(st);
      $("acExp").textContent = exp ? new Date(exp * 1000).toLocaleDateString("pt-BR") : "Sem vencimento";
      $("acDays").textContent = days == null ? "" : days < 0 ? "Vencida há " + (-days) + (days === -1 ? " dia" : " dias") : days === 0 ? "Vence hoje" : "Faltam " + days + (days === 1 ? " dia" : " dias");
      $("acInfo1").textContent = String(u.is_trial) === "1" ? "Tipo: período de teste" : "";
      $("acInfo2").textContent = "Telas ao mesmo tempo: " + dash(u.max_connections) + "  (em uso agora: " + (u.active_cons || 0) + ")";
      var cr = parseInt(u.created_at, 10); $("acInfo3").textContent = cr ? "Cliente desde: " + new Date(cr * 1000).toLocaleDateString("pt-BR") : "";
    }).catch(function () { if (stAt === 0) { $("acStatus").textContent = "Sem resposta do provedor"; $("acHint").textContent = "Tente de novo em instantes."; } });
  }
  function stContent() { $("del-list").classList.toggle("hidden", !S.cfg); $("actStatus").textContent = ""; }
  function stDevice() {
    var id = deviceId(); $("devId").textContent = id.slice(0, 8).toUpperCase();
    $("devTv").textContent = "TV: " + TV_LABEL;
    $("devMac").textContent = "MAC (para a revenda): " + (macOf(S.auth && S.auth.installationId) || PR.mac || "—") + ({ hardware: " · identificado pelo aparelho", linked: " · identificado pelo aparelho", "hardware-new": " · identificado pelo aparelho" }[IDSRC] || "");
    $("devRt").textContent = "Tempo real: " + (RT.authed ? "conectado pelo MAC" : RT.http ? "pelo HTTPS (a cada minuto)" : "conectando...");
    $("devScreen").textContent = "Tela: " + window.innerWidth + " x " + window.innerHeight;
    $("devBrowser").textContent = "Navegador: " + String(navigator.userAgent || "").slice(0, 90);
    var cn = navigator.connection; $("devNet").textContent = "Rede: " + (cn && cn.effectiveType ? cn.effectiveType + (cn.downlink ? " • ~" + cn.downlink + " Mbps" : "") : (navigator.onLine === false ? "Desconectado" : "Conectado"));
    $("devProto").textContent = "Endereço do app: " + location.protocol + "//" + location.host;
  }
  function stTmdb() { $("tmdbState").textContent = TM.off ? "Desativado" : "Ativado"; $("tmdb-toggle").textContent = TM.off ? "Ativar TMDB" : "Desativar TMDB"; }
  function stNet() {
    var t0 = new Date().getTime(); $("netServer").textContent = "Servidor DeltaTV: testando..."; $("netProv").textContent = "Provedor da lista: testando...";
    authed("/me").then(function () { $("netServer").textContent = "Servidor DeltaTV: OK (" + (new Date().getTime() - t0) + " ms)"; }, function (e) { $("netServer").textContent = "Servidor DeltaTV: falhou (" + e.message + ")"; });
    var t1 = new Date().getTime();
    px("get_account_info", "", 1).then(function () { $("netProv").textContent = "Provedor da lista: OK (" + (new Date().getTime() - t1) + " ms)"; }, function (e) { $("netProv").textContent = "Provedor da lista: sem resposta (" + e.message + ")"; });
  }
  function refreshLists() {
    S.mem = {}; paintShelves.key = null; $("actStatus").textContent = "Listas atualizadas. O catálogo será recarregado ao abrir cada aba."; notice("Listas atualizadas");
  }
  /* apaga a lista no servidor DeltaTV (como Android/Roku) e depois neste aparelho: favoritos, cache e sessão.
     Assim a TV volta ao QR sem a lista antiga e a revenda pode mandar outra. A conta no provedor IPTV não é alterada. */
  function deleteList() {
    $("actStatus").textContent = "Apagando a lista no servidor..."; S.removing = true;
    call("/list/remove", { method: "POST", body: {} }).then(function (r) {
      if (r && r.removed === false) { S.removing = false; $("actStatus").textContent = r.message || "A lista não pôde ser apagada no servidor."; return; }
      clearLocal();
    }, function (e) {
      if (e.status === 401 || e.status === 403 || e.status === 404) { clearLocal(); return; } /* já não existe no servidor */
      S.removing = false; $("actStatus").textContent = "Não foi possível apagar no servidor (" + e.message + "). Tente de novo.";
    });
  }
  function clearLocal() {
    try { localStorage.removeItem(favKey()); } catch (_) {}
    S.mem = {}; S.rows = []; S.previewItem = null; S.cfg = null; $("partner-code").value = $("username").value = $("password").value = "";
    clearTimeout(RT.again); S.failedSaved = false; save(null); toLogin("Lista apagada. Leia o QR para receber uma nova lista.");
    setTimeout(function () { S.removing = false; }, 3000);
  }
  function closeConfirm() { $("confirm").classList.add("hidden"); focusSoon(ask.from); }
  function exitToMsx() {
    var before = location.href, steps = NAVH.d + 1; NAVH.leaving = true; $("confirm").classList.add("hidden");
    if (history.length > steps) history.go(-steps);
    setTimeout(function () { if (location.href === before) { NAVH.leaving = false; NAVH.d = (history.state && history.state.dtv) || 0; try { window.close(); } catch (_) {} notice("Para sair, use o botão Início do controle."); focusSoon(null); } }, 900);
  }

  /* ---------- controle remoto ---------- */
  function visible(el) { return !el.disabled && el.offsetWidth > 0 && el.offsetHeight > 0; }
  function focusables() { var root = !$("dlg").classList.contains("hidden") ? $("dlg") : !$("confirm").classList.contains("hidden") ? $("confirm") : !$("ov").classList.contains("hidden") ? $("ov") : document; return Array.prototype.filter.call(root.querySelectorAll("button, input"), visible); }
  function focusSoon(el) { setTimeout(function () { if (el && visible(el)) el.focus(); else { var l = focusables(); if (l.length) l[0].focus(); } }, 60); }
  function move(dir) {
    var cur = document.activeElement, list = focusables(); if (!cur || list.indexOf(cur) < 0) { if (list.length) list[0].focus(); return; }
    var r = cur.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, best = null, bs = 1e12;
    list.forEach(function (el) {
      if (el === cur) return; var b = el.getBoundingClientRect(), dx = b.left + b.width / 2 - cx, dy = b.top + b.height / 2 - cy, main, cross;
      if (dir === "right") { if (dx <= 2) return; main = dx; cross = Math.abs(dy); } else if (dir === "left") { if (dx >= -2) return; main = -dx; cross = Math.abs(dy); }
      else if (dir === "down") { if (dy <= 2) return; main = dy; cross = Math.abs(dx); } else { if (dy >= -2) return; main = -dy; cross = Math.abs(dx); }
      if ((dir === "left" || dir === "right") && cross > Math.max(r.height, b.height) * 0.75) return;
      var sc = main + cross * 2.2; if (sc < bs) { bs = sc; best = el; }
    });
    if (best) { best.focus(); if (best.scrollIntoView) best.scrollIntoView({ block: "nearest" }); }
  }
  function goBack() {
    if (!$("dlg").classList.contains("hidden")) dlgBack();
    else if (!$("confirm").classList.contains("hidden")) closeConfirm();
    else if (!$("ov").classList.contains("hidden")) closeOv();
    else if (S.screen === "player") backPlayer();
    else if (S.screen === "cat") { if (S.series) leaveSeries(); else setPane("home"); }
    else if (S.screen === "live") setPane("home");
    else if (S.screen === "main" && S.pane !== "home") setPane("home");
    else askExit();
  }
  /* OK curto abre; OK segurado favorita */
  var HOLD = { el: null, timer: null };
  function holdStart(el) {
    if (HOLD.el) return;
    HOLD.el = el; HOLD.timer = setTimeout(function () { HOLD.timer = null; toggleFav(el.item); }, 700);
  }
  document.addEventListener("keyup", function (e) {
    if (e.keyCode !== 13 || !HOLD.el) return;
    var el = HOLD.el, short = HOLD.timer; HOLD.el = null; clearTimeout(HOLD.timer); HOLD.timer = null;
    if (short && el === document.activeElement) el.click();
    guard();
  });
  /* depois de um clique/OK a tela pode ter mudado: registra o novo nível */
  document.addEventListener("click", function () { setTimeout(guard, 0); });

  document.addEventListener("keydown", function (e) {
    var k = e.keyCode, tag = (document.activeElement && document.activeElement.tagName) || "";
    if (k === 8 && tag === "INPUT") return;
    if (k === 27 || k === 8 || k === 10009 || k === 461 || k === 166 || e.key === "XF86Back" || e.key === "GoBack" || e.key === "BrowserBack") { e.preventDefault(); back("key"); guard(); return; }
    guard();
    if (S.screen === "player" && $("dlg").classList.contains("hidden")) { playerKey(e); return; }
    if (k === 405 || k === 70 && tag !== "INPUT") { var it = (document.activeElement && document.activeElement.item) || (S.screen === "player" ? S.item : null); if (it) { e.preventDefault(); toggleFav(it); } return; }
    if (k === 13 && S.screen !== "player" && document.activeElement && document.activeElement.item) { e.preventDefault(); holdStart(document.activeElement); return; }
    var map = { 37: "left", 38: "up", 39: "right", 40: "down" }; if (!map[k]) return;
    if (tag === "INPUT" && (k === 37 || k === 39)) return;
    e.preventDefault(); move(map[k]);
  });

  $("login-form").addEventListener("submit", function (e) { e.preventDefault(); doLogin(); });
  $("ac-refresh").onclick = stAccount; $("refresh-list").onclick = refreshLists; $("net-test").onclick = stNet;
  $("tmdb-toggle").onclick = function () { TM.off = !TM.off; try { localStorage.setItem("deltatv-msx-tmdb-off", TM.off ? "1" : "0"); } catch (_) {} stTmdb(); };
  $("logout").onclick = logout; $("back-player").onclick = backPlayer; $("exit-msx").onclick = exitToMsx; $("exit-login").onclick = exitToMsx;
  $("live-home").onclick = function () { setPane("home"); };
  $("set-home").onclick = function () { setPane("home"); };
  $("stay").onclick = closeConfirm; $("leave").onclick = function () { $("confirm").classList.add("hidden"); ask.action(); };
  $("del-list").onclick = function () { ask("Apagar a lista atual?", "A lista será apagada desta TV e do servidor DeltaTV, junto com os favoritos. Depois é só ler o QR para receber outra lista.", "Não", "Sim, apagar", deleteList); };
  $("pv-fav").onclick = function () { if (S.previewItem) toggleFav(S.previewItem); };
  $("player-fav").onclick = function () { if (S.item) toggleFav(S.item); };
  $("cat-home").onclick = function () { if (S.series) leaveSeries(); else setPane("home"); };
  /* cursor (controle com ponteiro): passar o cursor sobre um botão dá o mesmo destaque do foco do controle */
  document.addEventListener("mouseover", function (e) {
    if (S.screen === "player") return;
    var el = e.target; while (el && el !== document.body && !(el.classList && el.classList.contains("f"))) el = el.parentElement;
    if (!el || el === document.body || el === document.activeElement || el.tagName === "INPUT" || (document.activeElement && document.activeElement.tagName === "INPUT")) return;
    if (!visible(el)) return;
    if ($("confirm").classList.contains("hidden") ? (!$("ov").classList.contains("hidden") && !$("ov").contains(el)) : !$("confirm").contains(el)) return;
    try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
  });
  window.addEventListener("resize", fit); fit();
  guard();
  bindPlayer();
  /* no toque, segurar o dedo favorita */
  document.addEventListener("contextmenu", function (e) { var el = e.target; while (el && !el.item) el = el.parentElement; if (el) { e.preventDefault(); toggleFav(el.item); } });
  $("retry").onclick = resume;
  $("drop-list").onclick = dropSaved;
  $("pair-status").textContent = "Identificando esta TV...";
  var started = false;
  function start() {
    if (started) return; started = true;
    try {
      if (S.auth && S.auth.refreshToken) { toLogin(); boot(true); resume(); }
      else toLogin();
    } catch (e) { started = false; deviceId(); try { save(null); toLogin(e && e.message); } catch (_) {} }
  }
  if (window.DTVTheme) { THEME.onpaint = sideFoot; THEME.paint(); }
  identity().then(start, start);
  setTimeout(start, 12000); /* segurança extra: qualquer falha inesperada não prende a tela */
})();
