// ============ Setup ============
// Los recorridos no son <video>: el seek de un MP4 al ritmo del scroll va a
// tirones. Cada tramo es una secuencia de fotogramas WebP pintada en un
// <canvas> (ver tools/build-frames.py), en dos capas:
//   lo = todo el recorrido a media resolución; llega enseguida y garantiza que
//        el scroll sea fluido desde el primer segundo
//   hi = bloques a resolución completa, pedidos empezando por donde está el
//        usuario; sustituyen a "lo" en cuanto llegan
const FRAMES = "frames/v4/";
// Formato elegido en el <head> (AVIF si el navegador lo entiende, si no WebP)
const FMT_READY = window.__fmt || Promise.resolve("webp");
let FMT = "webp";

// "p": móvil en vertical, recorte central a resolución nativa (608x1080).
// "d": cualquier pantalla horizontal (1280x958). Misma regla que el <head>.
const TIER = document.documentElement.getAttribute("data-tier") ||
  (window.innerHeight > window.innerWidth * 1.4 ? "p" : "d");
// Fotogramas decodificados en memoria a la vez por tramo
const HI_CACHE = TIER === "p" ? 16 : 20;
const LO_CACHE = 24;
const MAX_DECODES = 3;   // decodificaciones simultáneas por tramo
const MAX_FETCHES = 3;   // descargas simultáneas en total (con la latencia del 4G, 2 dejaba huecos)
// Suavizado del recorrido respecto al scroll. Más alto = la imagen sigue al
// dedo más pegada (con 12 llegaba a ir 10 fotogramas por detrás en un gesto rápido)
const FOLLOW = 22;
// Solo se descarga en alta lo que el usuario tiene cerca (unos 10 s de recorrido
// por delante): quien no llega al final no gasta datos de más, y la cuenta de
// Vercel tiene un límite mensual de transferencia
const AHEAD = TIER === "p" ? 150 : 200;

const sections = ["s1", "s2", "s3"].map((key, i) => ({
  key,
  num: i + 1,
  el: document.getElementById(`scrub${i + 1}`),
  canvas: document.getElementById(`canvas${i + 1}`),
  meta: null,
  hi: { blobs: [], cache: new Map(), pending: new Set(), max: HI_CACHE },
  lo: { blobs: [], cache: new Map(), pending: new Set(), max: LO_CACHE },
  decoding: 0,
  packs: new Map(),   // pack -> "loading" | "done"
  wanted: i === 0,
  target: 0,
  current: 0,
  dir: 1,
  drawnKey: "",
  crop: null,
  rect: null,
  height: 0,
  pos: -1,
}));
sections.forEach((s) => { s.ctx = s.canvas.getContext("2d", { alpha: false }); });

const overlays = Array.from(document.querySelectorAll(".overlay")).map((el) => ({
  el,
  video: Number(el.dataset.video),
  from: parseFloat(el.dataset.from),
  to: parseFloat(el.dataset.to),
  last: el.classList.contains("hero-overlay") ? 1 : -1,
}));

function clamp01(v) { return Math.min(1, Math.max(0, v)); }

// ============ Decodificación ============
let useBitmap = "createImageBitmap" in window;
function decodeWithImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(); };
    img.src = url;
  });
}
function decode(blob) {
  if (!useBitmap) return decodeWithImage(blob);
  // Algún Safari entiende AVIF en <img> pero no en createImageBitmap: si falla
  // una vez, todo pasa a decodificarse por <img>
  return createImageBitmap(blob).catch(() => { useBitmap = false; return decodeWithImage(blob); });
}

// Índice más cercano a i que cumple has(), buscando como mucho `radius`
function nearest(has, i, n, radius = n) {
  for (let d = 0; d <= radius; d++) {
    if (i - d >= 0 && has(i - d)) return i - d;
    if (d && i + d < n && has(i + d)) return i + d;
  }
  return -1;
}

function requestDecode(sec, layer, i) {
  if (i < 0 || sec.decoding >= MAX_DECODES) return;
  if (layer.cache.has(i) || layer.pending.has(i) || !layer.blobs[i]) return;
  layer.pending.add(i);
  sec.decoding++;
  decode(layer.blobs[i]).then((bmp) => {
    layer.cache.set(i, bmp);
    // Expulsa los fotogramas más alejados de donde está el usuario
    while (layer.cache.size > layer.max) {
      let far = -1, farD = -1;
      for (const k of layer.cache.keys()) {
        const d = Math.abs(k - sec.current);
        if (d > farD) { farD = d; far = k; }
      }
      const old = layer.cache.get(far);
      if (old.close) old.close();
      layer.cache.delete(far);
    }
  }).catch(() => {}).finally(() => {
    layer.pending.delete(i);
    sec.decoding--;
  });
}

// ============ Pintado ============
const PORTRAIT_MOBILE = window.matchMedia("(max-width: 768px) and (orientation: portrait)");

// Recorte tipo object-fit: cover. El canvas tiene exactamente la resolución
// del recorte en alta, así nunca se pinta más de lo que el fotograma aporta.
function layout(sec) {
  if (!sec.meta) return;
  const cw = sec.canvas.clientWidth, ch = sec.canvas.clientHeight;
  if (!cw || !ch) return;
  sec.height = sec.el.offsetHeight;
  const { w, h } = sec.meta;
  const scale = Math.max(cw / w, ch / h);
  const sw = cw / scale, sh = ch / scale;
  const posY = TIER === "d" && PORTRAIT_MOBILE.matches ? 0.42 : 0.5;
  sec.crop = { sx: (w - sw) / 2, sy: (h - sh) * posY, sw, sh };
  sec.canvas.width = Math.round(sw);
  sec.canvas.height = Math.round(sh);
  sec.drawnKey = "";
}

function paint(sec, img, f) {
  const c = sec.crop;
  sec.ctx.drawImage(img, c.sx * f, c.sy * f, c.sw * f, c.sh * f, 0, 0, sec.canvas.width, sec.canvas.height);
  if (!sec.canvas.classList.contains("is-ready")) sec.canvas.classList.add("is-ready");
}

function render(sec) {
  const n = sec.meta.n;
  const want = Math.round(sec.current);
  const hi = sec.hi, lo = sec.lo;

  // 1) Decodificar por prioridad: el fotograma actual y unos pocos por
  //    delante en la dirección del scroll; en alta si ya está, si no en baja
  for (let k = 0; k <= 4; k++) {
    const j = want + k * sec.dir;
    if (j < 0 || j >= n) break;
    if (hi.blobs[j]) requestDecode(sec, hi, j);
    else requestDecode(sec, lo, nearest((x) => lo.blobs[x], j, n, 1));
  }
  // Aún no ha llegado nada cerca: prepara lo más próximo que haya
  if (!hi.blobs[want] && !lo.blobs[want] && !lo.blobs[want - 1] && !lo.blobs[want + 1]) {
    requestDecode(sec, hi, nearest((x) => hi.blobs[x], want, n));
  }

  // 2) Elegir qué pintar: alta exacta > alta a ±1 > baja a ±2 > lo más cercano
  let layer = null, idx = -1;
  if (hi.cache.has(want)) { layer = hi; idx = want; }
  if (!layer) { idx = nearest((x) => hi.cache.has(x), want, n, 1); if (idx >= 0) layer = hi; }
  if (!layer) { idx = nearest((x) => lo.cache.has(x), want, n, 2); if (idx >= 0) layer = lo; }
  if (!layer && !sec.drawnKey) {
    // Nada cerca aún (recién llegado): cualquier fotograma listo antes que negro
    idx = nearest((x) => hi.cache.has(x), want, n);
    if (idx >= 0) layer = hi;
    else { idx = nearest((x) => lo.cache.has(x), want, n); if (idx >= 0) layer = lo; }
  }
  if (!layer) return;

  const key = (layer === hi ? "h" : "l") + idx;
  if (key === sec.drawnKey) return;
  paint(sec, layer.cache.get(idx), layer === hi ? 1 : sec.meta.lo.w / sec.meta.w);
  sec.drawnKey = key;
}

// ============ Lenis: scroll suave con inercia ============
let lenis = null;
if (window.Lenis) {
  lenis = new Lenis({ lerp: 0.09, wheelMultiplier: 1 });
  window._lenis = lenis;
  document.querySelectorAll('a[href^="#"]').forEach((a) => {
    a.addEventListener("click", (e) => {
      const target = document.querySelector(a.getAttribute("href"));
      if (target) { e.preventDefault(); lenis.scrollTo(target, { duration: 1.4 }); }
    });
  });
}

// ============ Scrubbing ============
function sectionProgress(sec, vh) {
  const total = (sec.height || sec.el.offsetHeight) - vh;
  if (total <= 0) return 0;
  return clamp01(-sec.rect.top / total);
}

function updateOverlays(videoIndex, progress) {
  for (const ov of overlays) {
    if (ov.video !== videoIndex) continue;
    const span = ov.to - ov.from;
    const fadeZone = Math.min(0.06, span * 0.25);
    let opacity = 0;
    if (progress >= ov.from && progress <= ov.to) {
      // Un overlay que empieza en 0 debe nacer ya visible (es el hero)
      const inFade = ov.from <= 0 ? 1 : clamp01((progress - ov.from) / fadeZone);
      const outFade = clamp01((ov.to - progress) / fadeZone);
      opacity = Math.min(inFade, outFade);
    }
    const o = Math.round(opacity * 1000) / 1000;
    if (o === ov.last) continue; // no tocar el DOM si no cambia
    ov.last = o;
    ov.el.style.opacity = o;
    ov.el.style.setProperty("--dy", `${((1 - o) * 24).toFixed(1)}px`);
  }
}

let lastT = performance.now();
function frame(now) {
  if (lenis) lenis.raf(now);

  const dt = Math.min(0.05, Math.max(0, (now - lastT) / 1000)) || 0.016;
  lastT = now;
  const alpha = 1 - Math.exp(-dt * FOLLOW); // suavizado independiente del framerate
  const vh = window.innerHeight;

  // Primero todas las lecturas de layout y después todas las escrituras: si se
  // intercalan, cada lectura tras una escritura fuerza un recálculo de layout
  for (const sec of sections) sec.rect = sec.el.getBoundingClientRect();

  for (const sec of sections) {
    const rect = sec.rect;
    // Un tramo se empieza a descargar cuando el usuario se acerca (o lo ha
    // saltado con un ancla): quien no baja hasta allí no gasta esos datos.
    if (!sec.wanted && rect.top < vh * 3) { sec.wanted = true; pump(); }
    if (rect.bottom < -vh * 0.5 || rect.top > vh * 1.5) continue; // fuera de pantalla
    const p = sectionProgress(sec, vh);
    updateOverlays(sec.num, p);
    if (!sec.meta || !sec.crop) continue;

    sec.target = p * (sec.meta.n - 1);
    const delta = sec.target - sec.current;
    if (Math.abs(delta) > 0.01) sec.dir = delta > 0 ? 1 : -1;
    sec.current = Math.abs(delta) < 0.05 || !Number.isFinite(sec.current) ? sec.target : sec.current + delta * alpha;
    render(sec);
    // Al avanzar de bloque se reevalúa qué descargar
    const pos = Math.floor(sec.current / sec.meta.hi[0].idx.length);
    if (pos !== sec.pos) { sec.pos = pos; pump(); }
  }

  requestAnimationFrame(frame);
}

let resizeT;
window.addEventListener("resize", () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => sections.forEach(layout), 120);
});

// ============ Descargas ============
async function fetchPack(pack) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(pack.file);
      if (!res.ok) throw new Error(res.status);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
}

function storePack(layer, pack, buf) {
  let off = 0;
  pack.idx.forEach((frameIdx, k) => {
    const len = pack.len[k];
    layer.blobs[frameIdx] = new Blob([buf.subarray(off, off + len)], { type: `image/${FMT}` });
    off += len;
  });
}

// Orden de descarga, recalculado cada vez que queda un hueco libre:
//   1º el tramo donde está el usuario: capa baja (cubre todo enseguida), bloque
//      alto actual y bloques por delante; 2º los siguientes tramos, en el mismo
//      orden; 3º lo que queda por detrás.
function queueFor(sec, from) {
  const hiPacks = sec.meta.hi;
  const c = Math.min(hiPacks.length - 1, Math.max(0, Math.floor(from / hiPacks[0].idx.length) || 0));
  const ahead = [[sec.lo, sec.meta.lo], [sec.hi, hiPacks[c]]];
  for (let k = c + 1; k < hiPacks.length && hiPacks[k].idx[0] < from + AHEAD; k++) ahead.push([sec.hi, hiPacks[k]]);
  const behind = [];
  for (let k = c - 1; k >= 0 && hiPacks[k].idx[hiPacks[k].idx.length - 1] > from - AHEAD / 2; k--) behind.push([sec.hi, hiPacks[k]]);
  return { sec, ahead, behind };
}

function nextPack() {
  const vh = window.innerHeight;
  const live = sections.filter((s) => s.meta && s.wanted);
  const rectOf = (s) => s.rect || s.el.getBoundingClientRect();
  const active = live.filter((s) => { const r = rectOf(s); return r.top <= vh * 0.5 && r.bottom > vh * 0.5; });
  const below = live.filter((s) => rectOf(s).top > vh * 0.5).sort((a, b) => rectOf(a).top - rectOf(b).top);
  const above = live.filter((s) => rectOf(s).bottom <= vh * 0.5);

  const plan = [
    ...active.map((s) => queueFor(s, Math.round(s.current))),
    ...below.map((s) => queueFor(s, 0)),
    ...above.map((s) => queueFor(s, s.meta.n - 1)),
  ];
  const order = [];
  plan.forEach((q) => q.ahead.forEach((x) => order.push([q.sec, ...x])));
  plan.forEach((q) => q.behind.forEach((x) => order.push([q.sec, ...x])));
  return order.find(([sec, , pack]) => !sec.packs.has(pack));
}

let fetching = 0;
function pump() {
  // Hasta que no está la capa baja del primer tramo, va sola: con todo el ancho
  // de banda llega antes y el recorrido se mueve desde el primer segundo
  const s1 = sections[0];
  const slots = s1.meta && s1.packs.get(s1.meta.lo) === "done" ? MAX_FETCHES : 1;
  while (fetching < slots) {
    const next = nextPack();
    if (!next) return;
    const [sec, layer, pack] = next;
    sec.packs.set(pack, "loading");
    fetching++;
    fetchPack(pack)
      .then((buf) => { storePack(layer, pack, buf); sec.packs.set(pack, "done"); })
      // Sin conexión: se libera para reintentarlo más tarde; la web sigue con lo que tenga
      .catch(() => setTimeout(() => { sec.packs.delete(pack); pump(); }, 4000))
      .finally(() => { fetching--; pump(); });
  }
}

// ============ Arranque ============
function start([fmt, manifest]) {
  FMT = fmt;
  sections.forEach((sec) => {
    const m = manifest[FMT][TIER][sec.key];
    sec.meta = m;
    sec.hi.blobs = new Array(m.n);
    sec.lo.blobs = new Array(m.n);
    layout(sec);
  });
  pump();
}

(function loadManifest(attempt) {
  const manifest = fetch(FRAMES + "manifest.json")
    .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
  Promise.all([FMT_READY, manifest])
    .then(start)
    .catch(() => setTimeout(() => loadManifest(attempt + 1), Math.min(5000, 500 * (attempt + 1))));
})(0);

requestAnimationFrame(frame);

// ============ Carrusel de galería ============
const track = document.getElementById("carTrack");
const slides = track.children.length;
const dotsWrap = document.getElementById("carDots");
let index = 0;

for (let i = 0; i < slides; i++) {
  const dot = document.createElement("button");
  dot.className = "car-dot" + (i === 0 ? " active" : "");
  dot.setAttribute("aria-label", `Foto ${i + 1}`);
  dot.addEventListener("click", () => goTo(i));
  dotsWrap.appendChild(dot);
}

function goTo(i) {
  index = (i + slides) % slides;
  track.style.transform = `translateX(-${index * 100}%)`;
  dotsWrap.querySelectorAll(".car-dot").forEach((d, j) => {
    d.classList.toggle("active", j === index);
  });
}

document.getElementById("carPrev").addEventListener("click", () => goTo(index - 1));
document.getElementById("carNext").addEventListener("click", () => goTo(index + 1));

// Swipe táctil en el carrusel
const viewport = document.querySelector(".car-viewport");
let touchX = null;
viewport.addEventListener("touchstart", (e) => { touchX = e.touches[0].clientX; }, { passive: true });
viewport.addEventListener("touchend", (e) => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  if (Math.abs(dx) > 40) goTo(index + (dx < 0 ? 1 : -1));
  touchX = null;
}, { passive: true });
