/* DeltaTV MSX - tema da revenda ("Personalizar Sistema"): nome, logo, imagem de fundo, cores, cursor e efeitos. ES5 (TVs antigas).
 *
 * Mesmo JSON do app Android (/api/v1/client/theme). A TV guarda tudo no localStorage (JSON, logo e o fundo já com os efeitos)
 * e só baixa de novo quando a versão muda. Sem tema (versão "0"), nada é trocado: vale o app.css como está.
 *
 * Cores: em vez de variáveis CSS (que TVs antigas não têm), a folha do tema é o PRÓPRIO app.css com as cores trocadas. Toda tela
 * segue o tema, inclusive as que forem criadas depois, desde que usem as cores já existentes no app.css (tabela em palette()). */
(function () {
  "use strict";
  var KEY = "deltatv-msx-theme-v1", FILES = /\/api\/v1\/app-theme\/files\/[a-f0-9]{24}\.(png|jpg|webp)$/;
  var T = load() || { version: "0", json: null }, sheet = null, busy = null;

  function load() { try { var o = JSON.parse(localStorage.getItem(KEY) || "null"); return o && typeof o.version === "string" ? o : null; } catch (_) { return null; } }
  function keep(o) { try { if (o.json) localStorage.setItem(KEY, JSON.stringify(o)); else localStorage.removeItem(KEY); } catch (_) { try { localStorage.removeItem(KEY); } catch (_e) {} } }

  /* ---------- cores ---------- */
  function rgb(x) { return [parseInt(x.slice(1, 3), 16), parseInt(x.slice(3, 5), 16), parseInt(x.slice(5, 7), 16)]; }
  function hex(a) { return "#" + a.map(function (v) { v = Math.max(0, Math.min(255, Math.round(v))); return (v < 16 ? "0" : "") + v.toString(16); }).join(""); }
  function mix(a, b, t) { var x = rgb(a), y = rgb(b); return hex([0, 1, 2].map(function (i) { return x[i] * (1 - t) + y[i] * t; })); }
  function rgba(c, a) { return "rgba(" + rgb(c).join(",") + "," + a + ")"; }
  function color(c, k) { return c && /^#[0-9a-fA-F]{6}$/.test(c[k] || "") ? c[k] : null; }

  /* cor do app.css -> cor do tema. Só entra na tabela o que muda: cor não escolhida pela revenda continua a original. */
  function palette(c) {
    var a = color(c, "accent"), b = color(c, "background"), p = color(c, "panel"), k = color(c, "card"), t = color(c, "text"), W = "#ffffff", m = {}, cur = color(c, "cursor") || a;
    var A = a || "#6b47e6", B = b || "#090b14", P = p || "#101321", K = k || "#141830", X = t || W;
    function set(list, v) { list.split(" ").forEach(function (o) { m[o] = v; }); }
    if (a) { set("#6b47e6", A); set("#7a58f0", mix(A, W, .12)); set("#b9a6ff #a99cff #6a84f5", mix(A, W, .52)); set("#8a6cff #7c6cff", mix(A, W, .25)); }
    if (a || b) { set("#3b2f7a", mix(A, B, .5)); set("#4a37a8", mix(A, B, .35)); }
    if (b) set("#090b14", B);
    if (p) { set("#101321", P); set("#1e2038 #2a2f5a", mix(P, X, .1)); }
    if (k) { set("#141830 #141833", K); set("#0b0d1a", mix(K, B, .6)); set("#252c43 #1d2150", mix(K, X, .1)); set("#44476a", mix(K, X, .25)); }
    if (t) { set("#c3c7d8", mix(X, B, .2)); set("#d5d8e8 #d9ddf0 #e4e6f2 #e9eaf5 #d6d9e8", mix(X, B, .1)); set("#7f879f #8d90b3 #9aa0bd #8a91bb #9aa1c2 #a8b4cf", mix(X, B, .4)); }
    return { map: m, any: !!(a || b || p || k || t || cur), accent: A, bg: b, panel: p, text: t, cursor: cur, B: B, P: P };
  }

  /* app.css com as cores do tema. O cursor (contorno do item em foco) é tratado antes: tem cor própria. */
  function recolor(css, c) {
    var q = palette(c), W = "#ffffff", cu = q.cursor;
    if (!q.any) return { css: "", q: q };
    if (cu) css = css
      .replace(/(0 0 0 [34]px|0 0 6px 2px) (#6b47e6|#b9a6ff)/g, "$1 " + cu)
      .replace(/0 0 0 3px #f1ecff/g, "0 0 0 3px " + mix(cu, W, .85)).replace(/18px 6px #a68cff/g, "18px 6px " + mix(cu, W, .35))
      .replace(/(input:focus|\.tabq:focus)\{border-color:#6b47e6\}/g, "$1{border-color:" + cu + "}");
    css = css.replace(/#[0-9a-f]{6}\b/g, function (x) { return q.map[x] || x; });
    if (q.bg) css = css.replace(/rgba\(9,11,20,([\d.]+)\)/g, function (_x, o) { return rgba(q.bg, o); });
    if (q.panel) css = css.replace(/rgba\((?:16,19,33|10,12,28),([\d.]+)\)/g, function (_x, o) { return rgba(q.panel, o); });
    if (q.text) css = css.replace(/([;{])color:#fff\b/g, "$1color:" + q.text);
    return { css: css, q: q };
  }

  /* fundo de todas as telas: a imagem da revenda ou, sem ela, a cor de fundo com um brilho da cor de destaque */
  function backdrop(q) {
    var g = T.json.effects && T.json.effects.gradient, clear = rgba(q.B, 0), dark = rgba(q.B, .9), over = "";
    if (T.bg) {
      if (g === "bottom") over = "linear-gradient(180deg," + clear + " 25%," + dark + "),";
      if (g === "left") over = "linear-gradient(90deg," + dark + "," + clear + " 80%),";
      if (g === "vignette") over = "radial-gradient(circle," + clear + " 45%," + dark + "),";
      return q.B + " " + over + 'url("' + T.bg + '") center/cover no-repeat';
    }
    if (!q.any) return "";
    return q.B + " radial-gradient(circle at 100% 0," + rgba(q.accent, .26) + "," + rgba(q.accent, 0) + " 48%),radial-gradient(circle at 0 100%," + rgba(q.accent, .2) + "," + rgba(q.accent, 0) + " 42%)";
  }
  function layers(v) { /* "cor camadas" -> a cor só pode ir na última camada do background */ var i = v.indexOf(" "); return "background:" + v.slice(i + 1) + ";background-color:" + v.slice(0, i); }

  function wide() { return !!(T.logo && T.lw > T.lh * 1.6); }
  function extras(q) {
    var out = "", back = backdrop(q);
    if (back) out += "#stage,#boot,#ov,#ov.search,#ov.info{" + layers(back) + "}#login,#home,#cat,#live{background:none}#ov.info.hasbd{background:" + q.B + "}";
    if (T.bg) out += "#side{background:" + rgba(q.P, .9) + "}";
    if (rebranded()) {
      /* até a página montar a marca, a arte do Delta não aparece */
      out += "#boot img,.login-copy .logo,#brand img,#brand span,#brand b{visibility:hidden}#boot .tl,.login-copy .tl,#brand .tl,#brand .tn{visibility:visible!important}" +
        /* logo em espaço de tamanho fixo: larga 3:1 ou quadrada; a imagem se ajusta inteira dentro dele */
        ".tl{display:inline-block;object-fit:contain;border-radius:0;box-shadow:none;vertical-align:middle}" +
        "#brand{left:30px;top:20px;width:204px;height:64px;line-height:64px;font-size:24px;overflow:hidden;text-overflow:ellipsis}" +
        "#brand .tl{width:56px;height:56px;margin:0 10px 0 0;vertical-align:middle;object-fit:contain}#brand .tl.w{width:180px;height:60px;margin:0;object-position:left center}" +
        "#boot .tl{width:200px;height:200px;border-radius:0}#boot .tl.w{width:420px;height:140px}#boot .tn{margin:0 0 26px;font-size:40px;font-weight:800;color:inherit}" +
        ".login-copy .logo.tl{width:150px;height:150px;border-radius:0;box-shadow:none;object-fit:contain}.login-copy .logo.tl.w{width:450px;height:150px;object-position:left center}" +
        ".login-copy .tn{display:block;height:150px;line-height:150px;font-size:46px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
        ".compact #brand{width:auto;height:52px;line-height:52px}.compact #brand .tl{width:44px;height:44px}.compact #brand .tl.w{width:132px;height:44px}" +
        ".compact .login-copy .logo.tl{width:90px;height:90px}.compact .login-copy .logo.tl.w{width:270px;height:90px}.compact .login-copy .tn{height:90px;line-height:90px;font-size:30px}";
    }
    return out;
  }

  /* ---------- aplicar ---------- */
  function appCss() { var l = document.querySelector('link[rel="stylesheet"]'); return l ? l.getAttribute("href") : "/app.css"; }
  function inject() {
    if (!T.json) { if (sheet) { sheet.parentNode.removeChild(sheet); sheet = null; } return; }
    if (!sheet) { sheet = document.createElement("style"); sheet.id = "theme-css"; document.head.appendChild(sheet); }
    var q = palette(T.json.colors); sheet.textContent = (T.css || "") + "\n" + extras(q);
    var meta = document.querySelector('meta[name="theme-color"]'); if (meta) meta.setAttribute("content", q.B);
  }
  function get(url) {
    return new Promise(function (ok, no) {
      var x = new XMLHttpRequest(); x.open("GET", url, true); x.timeout = 15000;
      x.onload = function () { if (x.status === 200) ok(x.responseText); else no(new Error("HTTP " + x.status)); }; x.onerror = x.ontimeout = function () { no(new Error("Sem conexão.")); }; x.send();
    });
  }
  /* gera a folha de cores (guardada junto do tema; refeita se o app.css for de outra versão) */
  function paintCss(o) {
    var href = appCss();
    if (!o.json || (o.css != null && o.cssOf === href)) return Promise.resolve(o);
    return get(href).then(function (css) { o.css = recolor(css, o.json.colors).css; o.cssOf = href; return o; });
  }

  function rebranded() { return !!(T.json && (T.json.appName || T.logo)); }
  function name() { return T.json && T.json.appName ? String(T.json.appName) : "Delta TV"; }
  function el(tag, cls, txt) { var e = document.createElement(tag); e.className = cls; if (txt) e.textContent = txt; return e; }
  function img(extra) { var i = el("img", (extra || "") + " tl" + (wide() ? " w" : "")); i.alt = name(); i.src = T.logo; return i; }

  /* troca a marca nas telas (e devolve a original quando o tema sai) */
  var originals = null;
  function paint() {
    var boot = document.getElementById("boot"), copy = document.querySelector(".login-copy"), brand = document.getElementById("brand"); if (!boot || !copy || !brand) return;
    if (!originals) originals = { boot: boot.querySelector("img"), copy: copy.querySelector(".logo"), brand: brand.innerHTML, title: document.title };
    var custom = rebranded(), label = T.json && T.json.appName;
    [boot, copy].forEach(function (box) { Array.prototype.slice.call(box.children).forEach(function (c) { if (/(^| )(tl|tn)( |$)/.test(c.className)) box.removeChild(c); }); });
    originals.boot.style.display = originals.copy.style.display = custom ? "none" : "";
    if (custom) {
      var showName = label && !wide();
      if (showName) boot.insertBefore(el("div", "tn", name()), boot.firstChild);
      if (T.logo) boot.insertBefore(img(), boot.firstChild);
      copy.insertBefore(T.logo ? img("logo") : el("span", "tn", name()), copy.firstChild);
      brand.innerHTML = ""; if (T.logo) brand.appendChild(img()); if (showName) brand.appendChild(el("span", "tn", name()));
    } else brand.innerHTML = originals.brand;
    document.title = label ? name() : originals.title;
    var about = document.getElementById("abTitle"); if (about) { about.textContent = name(); }
    var note = document.getElementById("abNote"); if (note) note.textContent = "O " + name() + " é apenas um reprodutor. Não fornecemos, não hospedamos e não vendemos conteúdo. Use somente listas que você tem direito de acessar.";
    if (api.onpaint) api.onpaint();
  }

  /* ---------- imagens ---------- */
  /* sempre pelo endereço da própria página: a TV antiga não precisa falar HTTPS com a API e o canvas pode ler a imagem */
  function picture(url) {
    var m = FILES.exec(String(url || "")); if (!m) return Promise.reject(new Error("Imagem do tema inválida."));
    return new Promise(function (ok, no) { var i = new Image(), t = setTimeout(function () { no(new Error("Imagem do tema demorou.")); }, 20000); i.onload = function () { clearTimeout(t); ok(i); }; i.onerror = function () { clearTimeout(t); no(new Error("Imagem do tema não abriu.")); }; i.src = m[0]; });
  }
  function canvas(i, side) {
    var k = Math.min(1, side / Math.max(i.width, i.height)), c = document.createElement("canvas"); c.width = Math.max(1, Math.round(i.width * k)); c.height = Math.max(1, Math.round(i.height * k));
    c.getContext("2d").drawImage(i, 0, 0, c.width, c.height); return c;
  }
  /* média móvel de cada linha, gravada deitada; três idas e voltas = desfoque suave (a mesma conta do Android) */
  function average(s, d, w, h, r) {
    var n = 2 * r + 1, x, y, i, o, ch;
    for (y = 0; y < h; y++) for (ch = 0; ch < 3; ch++) {
      var sum = 0, row = y * w;
      for (i = -r; i <= r; i++) sum += s[(row + Math.min(w - 1, Math.max(0, i))) * 4 + ch];
      for (x = 0; x < w; x++) {
        o = (x * h + y) * 4; d[o + ch] = sum / n; d[o + 3] = 255;
        sum += s[(row + Math.min(w - 1, x + r + 1)) * 4 + ch] - s[(row + Math.max(0, x - r)) * 4 + ch];
      }
    }
  }
  function clamp(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
  /* aplica os efeitos UMA vez e guarda o resultado: a TV só mostra uma imagem pronta */
  function effects(i, json) {
    var fx = json.effects || {}, c = json.colors || {}, blur = Math.max(0, Math.min(100, +fx.blur || 0)), radius = blur * .4;
    var cv = canvas(i, radius >= 2 ? 640 : 1280), g = cv.getContext("2d"), w = cv.width, h = cv.height, px = g.getImageData(0, 0, w, h), d = px.data, z, r;
    r = Math.round(radius * Math.max(w, h) / 1280);
    if (r >= 1) {
      var a = d, b = new Uint8ClampedArray(d.length);
      for (z = 0; z < 3; z++) { average(a, b, w, h, r); average(b, a, h, w, r); }
    }
    var s = (fx.saturation == null ? 100 : +fx.saturation) / 100, f = fx.filter; if (f === "pb" || f === "cor") s = 0;
    var tint = f === "cor" ? rgb(color(c, "accent") || "#6b47e6") : null, dim = Math.max(0, Math.min(90, fx.dim == null ? 45 : +fx.dim)) / 100, bg = rgb(color(c, "background") || "#090b14");
    for (z = 0; z < d.length; z += 4) {
      var R = d[z], G = d[z + 1], B = d[z + 2], l = R * .213 + G * .715 + B * .072;
      if (s !== 1) { R = clamp(l + (R - l) * s); G = clamp(l + (G - l) * s); B = clamp(l + (B - l) * s); }
      if (f === "sepia") { var x = R, y = G, v = B; R = clamp(x * .393 + y * .769 + v * .189); G = clamp(x * .349 + y * .686 + v * .168); B = clamp(x * .272 + y * .534 + v * .131); }
      if (tint) { R = R * tint[0] / 255; G = G * tint[1] / 255; B = B * tint[2] / 255; }
      d[z] = R + (bg[0] - R) * dim; d[z + 1] = G + (bg[1] - G) * dim; d[z + 2] = B + (bg[2] - B) * dim;
    }
    g.putImageData(px, 0, 0); return cv.toDataURL("image/jpeg", .86);
  }

  /* ---------- servidor ---------- */
  /* monta o tema inteiro antes de trocar: se a internet cair no meio, o anterior continua */
  function build(version, json) {
    var o = { version: version, json: json }, im = json && json.images || {};
    if (!json) return Promise.resolve(o);
    return Promise.resolve().then(function () { return im.logo ? picture(im.logo).then(function (i) { var c = canvas(i, 600); o.logo = c.toDataURL("image/png"); o.lw = c.width; o.lh = c.height; }) : null; })
      .then(function () { return im.background ? picture(im.background).then(function (i) { o.bg = effects(i, json); }) : null; })
      .then(function () { return paintCss(o); });
  }
  function use(o) { T = o; keep(o); inject(); paint(); }
  /* version: a que veio do servidor (null = pergunta). ask(v) consulta /client/theme?v=. Nunca rejeita: o tema não pode impedir o app de abrir. */
  function check(version, ask) {
    if (version === undefined || version === "" || (version !== null && version === T.version)) return Promise.resolve(false);
    if (busy) return busy;
    busy = ask(T.version).then(function (r) {
      if (!r || !r.version || r.unchanged || r.version === T.version) return false;
      return build(String(r.version), r.theme || null).then(function (o) { use(o); return true; });
    }).then(function (x) { busy = null; return x; }, function (e) { busy = null; if (window.console) console.warn("[tema]", e && e.message); return false; });
    return busy;
  }

  var api = window.DTVTheme = { name: name, custom: function () { return !!(T.json && T.json.appName); }, version: function () { return T.version; }, check: check, paint: paint, onpaint: null };
  inject();
  /* app.css mudou de versão desde que o tema foi guardado: refaz só a folha de cores */
  if (T.json && T.cssOf !== appCss()) paintCss(T).then(function (o) { keep(o); inject(); }, function () {});
})();
