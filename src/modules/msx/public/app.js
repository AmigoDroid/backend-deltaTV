(function () {
  "use strict";
  if (!window.Promise) {
    window.Promise = function (executor) {
      var self = this; self.state = 0; self.value = null; self.handlers = [];
      function settle(state, value) { if (self.state) return; if (state === 1 && value && typeof value.then === "function") { value.then(function (v) { settle(1, v); }, function (e) { settle(2, e); }); return; } self.state = state; self.value = value; setTimeout(run, 0); }
      function run() { while (self.handlers.length) { var h = self.handlers.shift(), fn = self.state === 1 ? h.ok : h.fail; if (!fn) { (self.state === 1 ? h.resolve : h.reject)(self.value); continue; } try { h.resolve(fn(self.value)); } catch (e) { h.reject(e); } } }
      self.then = function (ok, fail) { return new window.Promise(function (resolve, reject) { self.handlers.push({ ok: ok, fail: fail, resolve: resolve, reject: reject }); if (self.state) setTimeout(run, 0); }); };
      self.catch = function (fail) { return self.then(null, fail); };
      try { executor(function (v) { settle(1, v); }, function (e) { settle(2, e); }); } catch (e) { settle(2, e); }
    };
    window.Promise.resolve = function (v) { return new window.Promise(function (resolve) { resolve(v); }); };
    window.Promise.reject = function (e) { return new window.Promise(function (_resolve, reject) { reject(e); }); };
  }
  if (!window.fetch) {
    window.fetch = function (url, options) { return new window.Promise(function (resolve, reject) { var xhr = new XMLHttpRequest(); options = options || {}; xhr.open(options.method || "GET", url, true); var headers = options.headers || {}; Object.keys(headers).forEach(function (k) { xhr.setRequestHeader(k, headers[k]); }); xhr.onreadystatechange = function () { if (xhr.readyState !== 4) return; resolve({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, json: function () { try { return window.Promise.resolve(JSON.parse(xhr.responseText || "null")); } catch (e) { return window.Promise.reject(e); } } }); }; xhr.onerror = function () { reject(new Error("Falha de conexão com o DeltaTV.")); }; xhr.send(options.body || null); }); };
  }
  var API = "/api/v1/msx", KEY = "deltatv-msx-session-v1";
  var state = { auth: load(), kind: "live", groupId: null, cursor: null, level: "items", series: null };
  var $ = function (id) { return document.getElementById(id); };
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (_) { return null; } }
  function save(value) { state.auth = value; if (value) localStorage.setItem(KEY, JSON.stringify(value)); else localStorage.removeItem(KEY); }
  function deviceId() {
    var key = "deltatv-msx-device-v1", value = localStorage.getItem(key);
    if (value) return value;
    value = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16); });
    localStorage.setItem(key, value); return value;
  }
  function request(path, options) {
    options = options || {}; var headers = { "Content-Type": "application/json" };
    if (state.auth && state.auth.accessToken) headers.Authorization = "Bearer " + state.auth.accessToken;
    return fetch(API + path, { method: options.method || "GET", headers: headers, body: options.body ? JSON.stringify(options.body) : undefined }).then(function (res) {
      if (res.status === 204) return null;
      return res.json().catch(function () { return {}; }).then(function (data) { if (!res.ok) { var e = new Error(data.message || "Não foi possível concluir a operação."); e.status = res.status; throw e; } return data; });
    });
  }
  function refresh() {
    if (!state.auth || !state.auth.refreshToken) return Promise.reject(new Error("Sessão ausente"));
    return fetch(API + "/session/refresh", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: state.auth.refreshToken, installationId: state.auth.installationId }) })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || "Sessão expirada"); return d; }); })
      .then(function (d) { state.auth.accessToken = d.tokens.accessToken; state.auth.refreshToken = d.tokens.refreshToken; save(state.auth); });
  }
  function authorized(path) { return request(path).catch(function (e) { if (e.status !== 401 || !state.auth || !state.auth.refreshToken) throw e; return refresh().then(function () { return request(path); }); }); }
  function show(id) { ["login", "home", "player"].forEach(function (name) { var el = $(name); el.className = name === id ? el.className.replace(/\bhidden\b/g, "") : (el.className.indexOf("hidden") >= 0 ? el.className : el.className + " hidden"); }); }
  function notice(message) { var n = $("notice"); n.textContent = message; n.style.display = "block"; setTimeout(function () { n.style.display = "none"; }, 3200); }
  function safe(value) { return String(value == null ? "" : value).replace(/[&<>\"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[c]; }); }
  var ICONS = {
    live: '<svg class="art" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
    movie: '<svg class="art" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5M16 4v5"/></svg>',
    series: '<svg class="art" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16v12H4zM8 3l4 4 4-4"/></svg>'
  };
  var LABELS = { live: "AO VIVO", movie: "FILME", series: "SÉRIE" };
  function card(kind, title, sub, onclick) {
    var b = document.createElement("button"); b.type = "button"; b.className = "item item--tile item--" + kind;
    b.innerHTML = ICONS[kind] + "<strong>" + safe(title) + "</strong><small>" + safe(sub) + "</small>"; b.onclick = onclick; $("items").appendChild(b); return b;
  }
  /* imagem do item: aceita os nomes de campo mais comuns (srcImage do player web, logo/icon/cover do Xtream) */
  function imgOf(item) {
    if (!item) return "";
    var keys = ["srcImage", "image", "logo", "icon", "stream_icon", "cover", "poster", "thumbnail", "thumb"];
    for (var i = 0; i < keys.length; i++) { var v = item[keys[i]]; if (typeof v === "string" && /^(https?:)?\/\//i.test(v.trim())) return v.trim(); }
    return "";
  }
  function initials(title) { var w = String(title || "").replace(/[^A-Za-zÀ-ÿ0-9 ]/g, " ").trim().split(/\s+/); return ((w[0] || "?").charAt(0) + (w.length > 1 ? w[1].charAt(0) : "")).toUpperCase(); }
  /* card com logo (canais) ou pôster (filmes/séries), como no Player Web; sem imagem ou com falha mostra um visual de reserva */
  function media(kind, title, src, onclick, sub) {
    var b = document.createElement("button"); b.type = "button"; b.className = "item item--media item--" + kind;
    var thumb = document.createElement("span"); thumb.className = "thumb " + (src ? "loading" : "none");
    var ph = document.createElement("span"); ph.className = "ph"; ph.innerHTML = kind === "live" ? "<b>" + safe(initials(title)) + "</b>" : ICONS[kind]; thumb.appendChild(ph);
    if (src) {
      var img = document.createElement("img"); img.alt = ""; img.decoding = "async"; img.setAttribute("loading", "lazy"); img.setAttribute("referrerpolicy", "no-referrer");
      img.onload = function () { thumb.className = "thumb ok"; };
      img.onerror = function () { thumb.className = "thumb bad"; if (img.parentNode) img.parentNode.removeChild(img); };
      img.src = src; thumb.appendChild(img);
    }
    var play = document.createElement("span"); play.className = "play"; play.innerHTML = "&#9654;"; thumb.appendChild(play);
    var h = document.createElement("strong"); h.textContent = title || ""; h.title = title || "";
    b.appendChild(thumb); b.appendChild(h);
    if (sub) { var sm = document.createElement("small"); sm.textContent = sub; b.appendChild(sm); }
    b.onclick = onclick; $("items").appendChild(b); return b;
  }
  function gridFor(kind) { return kind === "live" ? "live" : "poster"; }
  function setGrid(mode) { $("items").className = "items items--" + mode; state.grid = mode; }
  function skeletons(n) {
    var box = $("items"), poster = state.grid !== "live"; box.innerHTML = "";
    for (var i = 0; i < n; i++) { var s = document.createElement("div"); s.className = "item item--media skeleton"; s.innerHTML = '<span class="thumb loading"></span><strong>&nbsp;</strong>'; box.appendChild(s); }
  }
  function setLevel(level, series) { state.level = level; state.series = series || null; $("back-level").className = level === "items" ? "btn btn-ghost btn-sm hidden" : "btn btn-ghost btn-sm"; }
  function setCount(n) { $("catalog-count").textContent = n ? n + (n === 1 ? " item" : " itens") : ""; }
  function titleFor(kind) { return kind === "live" ? "Canais" : kind === "movie" ? "Filmes" : "Séries"; }

  function login() {
    var body = { code: $("partner-code").value.trim(), username: $("username").value.trim(), password: $("password").value, deviceId: deviceId() };
    $("login-error").textContent = "Conectando...";
    fetch(API + "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.message || "Falha no login"); return d; }); }).then(function (d) {
      save({ accessToken: d.tokens.accessToken, refreshToken: d.tokens.refreshToken, installationId: d.installationId }); $("password").value = ""; $("login-error").textContent = ""; openHome();
    }).catch(function (e) { $("login-error").textContent = e.message; });
  }
  function openHome() {
    show("home"); setLevel("items");
    authorized("/me").then(function (me) { $("account-label").textContent = me.playlistName || "Conta conectada"; }).catch(failSession);
    loadGroups(); focusFirst();
  }
  function failSession(e) { save(null); show("login"); $("login-error").textContent = e.message || "Entre novamente."; focusFirst(); }
  function loadGroups() {
    setLevel("items"); $("groups").innerHTML = ""; setGrid(gridFor(state.kind)); skeletons(12); setCount(0); $("more").className = "btn btn-ghost hidden"; $("catalog-title").textContent = "Carregando categorias...";
    authorized("/catalog/groups?kind=" + encodeURIComponent(state.kind)).then(function (data) {
      var groups = data.groups || []; if (!groups.length) { $("items").innerHTML = ""; $("catalog-title").textContent = "Nenhuma categoria encontrada"; return; }
      groups.forEach(function (group, index) {
        var b = document.createElement("button"); b.type = "button"; b.className = "group" + (index === 0 ? " active" : ""); b.textContent = group.name;
        b.onclick = function () { Array.prototype.forEach.call($("groups").children, function (el) { el.classList.remove("active"); }); b.classList.add("active"); state.groupId = group.id; state.cursor = null; setLevel("items"); loadItems(false); };
        $("groups").appendChild(b);
      });
      state.groupId = groups[0].id; loadItems(false);
    }).catch(function (e) { $("items").innerHTML = ""; $("catalog-title").textContent = e.message; if (e.status === 401) failSession(e); });
  }
  function loadItems(append) {
    if (!state.groupId) return; var q = "kind=" + encodeURIComponent(state.kind) + "&groupId=" + encodeURIComponent(state.groupId) + "&pageSize=60";
    if (append && state.cursor) q += "&cursor=" + encodeURIComponent(state.cursor); else { setGrid(gridFor(state.kind)); skeletons(12); }
    $("catalog-title").textContent = "Carregando...";
    authorized("/catalog/items?" + q).then(function (data) {
      var rows = state.kind === "series" ? (data.series || []) : (data.items || []); state.cursor = data.nextCursor; if (!append) $("items").innerHTML = "";
      $("catalog-title").textContent = titleFor(state.kind); rows.forEach(addItem); $("more").className = state.cursor ? "btn btn-ghost" : "btn btn-ghost hidden";
      setCount($("items").children.length);
      if (!rows.length && !append) $("catalog-title").textContent = "Nenhum conteúdo nesta categoria";
    }).catch(function (e) { $("items").innerHTML = ""; $("catalog-title").textContent = e.message; if (e.status === 401) failSession(e); });
  }
  function addItem(item) {
    var kind = state.kind;
    media(kind, item.title, imgOf(item), function () { if (kind === "series") loadSeasons(item); else play(item.title, item.playUrl); });
  }
  function loadSeasons(series) {
    authorized("/catalog/series/" + encodeURIComponent(series.id) + "/seasons").then(function (data) {
      var seasons = data.seasons || []; if (!seasons.length) { notice("Nenhum episódio disponível."); return; }
      setLevel("seasons", series); setGrid("poster"); $("items").innerHTML = ""; $("more").className = "btn btn-ghost hidden"; $("catalog-title").textContent = series.title;
      seasons.forEach(function (s) { media("series", "Temporada " + s.season, imgOf(series), function () { loadEpisodes(series, s.season); }, s.episodeCount + " episódios"); });
      setCount(seasons.length); focusItems();
    }).catch(function (e) { notice(e.message); });
  }
  function loadEpisodes(series, season) {
    authorized("/catalog/series/" + encodeURIComponent(series.id) + "/episodes?season=" + encodeURIComponent(season) + "&pageSize=100").then(function (data) {
      setLevel("episodes", series); setGrid("tile"); $("items").innerHTML = ""; $("catalog-title").textContent = series.title + " · Temporada " + season;
      var eps = data.episodes || [];
      eps.forEach(function (ep) { card("series", ep.title, "EPISÓDIO " + (ep.episode || ""), function () { play(ep.title, ep.playUrl); }); });
      setCount(eps.length); focusItems();
    }).catch(function (e) { notice(e.message); });
  }
  function backLevel() {
    if (state.level === "episodes" && state.series) loadSeasons(state.series);
    else if (state.level === "seasons") { setLevel("items"); state.cursor = null; loadItems(false); }
  }
  function play(title, url) {
    if (!url) { notice("Endereço de reprodução indisponível."); return; }
    $("player-title").textContent = title; $("player-error").textContent = ""; show("player");
    var v = $("video"); v.src = url; v.load(); var p = v.play(); if (p && p.catch) p.catch(function () { $("player-error").textContent = "Pressione OK para iniciar a reprodução."; });
    $("back-player").focus();
  }
  function backPlayer() { var v = $("video"); v.pause(); v.removeAttribute("src"); v.load(); show("home"); focusItems(); }
  function logout() { refresh().catch(function () {}).then(function () { return request("/session/logout", { method: "POST" }).catch(function () {}); }).then(function () { save(null); backPlayer(); show("login"); focusFirst(); }); }
  function exitToMsx() { window.history.go(1 - window.history.length); }

  /* ---------- navegação por controle remoto (setas / OK / voltar) ---------- */
  function visible(el) { return !el.disabled && el.offsetWidth > 0 && el.offsetHeight > 0 && !el.classList.contains("skeleton"); }
  function focusables() { return Array.prototype.filter.call(document.querySelectorAll("button, input"), visible); }
  function focusFirst() { setTimeout(function () { var code = $("partner-code"), list = focusables(); if (visible(code)) code.focus(); else if (list.length) list[0].focus(); }, 60); }
  function focusItems() { setTimeout(function () { var first = $("items").querySelector(".item:not(.skeleton)"); if (first) first.focus(); }, 60); }
  function move(dir) {
    var cur = document.activeElement, list = focusables(); if (!cur || list.indexOf(cur) < 0) { if (list.length) list[0].focus(); return; }
    var r = cur.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, best = null, bestScore = 1e12;
    list.forEach(function (el) {
      if (el === cur) return; var b = el.getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2, dx = x - cx, dy = y - cy, main, cross;
      if (dir === "right") { if (dx <= 2) return; main = dx; cross = Math.abs(dy); }
      else if (dir === "left") { if (dx >= -2) return; main = -dx; cross = Math.abs(dy); }
      else if (dir === "down") { if (dy <= 2) return; main = dy; cross = Math.abs(dx); }
      else { if (dy >= -2) return; main = -dy; cross = Math.abs(dx); }
      if ((dir === "left" || dir === "right") && cross > Math.max(r.height, b.height) * 0.75) return;
      var score = main + cross * 2.2; if (score < bestScore) { bestScore = score; best = el; }
    });
    if (best) best.focus();
  }
  function goBack() {
    if (!$("player").className.match(/\bhidden\b/)) backPlayer();
    else if (!$("home").className.match(/\bhidden\b/) && state.level !== "items") backLevel();
    else if (!$("home").className.match(/\bhidden\b/) || !$("login").className.match(/\bhidden\b/)) exitToMsx();
  }
  document.addEventListener("keydown", function (e) {
    var k = e.keyCode, playing = !$("player").className.match(/\bhidden\b/), tag = (document.activeElement && document.activeElement.tagName) || "";
    if (k === 8 && tag === "INPUT") return;
    if (k === 27 || k === 8 || k === 10009 || k === 461 || k === 166) { e.preventDefault(); goBack(); return; }
    if (playing && document.activeElement && document.activeElement.id !== "back-player") return;
    var map = { 37: "left", 38: "up", 39: "right", 40: "down" }; if (!map[k]) return;
    if (tag === "INPUT" && (k === 37 || k === 39)) return;
    e.preventDefault(); move(map[k]);
  });

  $("login-form").addEventListener("submit", function (e) { e.preventDefault(); login(); });
  $("logout").onclick = logout; $("back-player").onclick = backPlayer; $("back-level").onclick = backLevel;
  $("exit-msx").onclick = exitToMsx; $("exit-msx-login").onclick = exitToMsx; $("more").onclick = function () { loadItems(true); };
  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (tab) { tab.onclick = function () { state.kind = tab.getAttribute("data-kind"); state.groupId = null; state.cursor = null; Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (x) { x.classList.toggle("active", x === tab); }); loadGroups(); }; });
  if (state.auth && state.auth.refreshToken) refresh().then(openHome).catch(function () { save(null); show("login"); focusFirst(); }); else { show("login"); focusFirst(); }
})();
